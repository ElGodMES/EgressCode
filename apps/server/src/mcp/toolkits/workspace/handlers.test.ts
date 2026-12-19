// @effect-diagnostics nodeBuiltinImport:off - spying on NodeFS.promises.readdir and creating test symlinks
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NodeId,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings as ServerSettingsModel,
  ThreadId,
  TrimmedNonEmptyString,
  VcsProcessSpawnError,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { MAX_LINEAGE_DEPTH } from "@egresscode/shared/scratchpad";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { AiError, Tool } from "effect/ai";
import { ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  listTeamCompletionReceipts,
  MAX_TEAM_RECEIPTS,
  mutateTeamChecklist,
  recordTeamCompletionReceipt,
  recordTeamDelegatedTaskContext,
  releaseTeamReservation,
  reserveTeamFiles,
  teamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../../../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import {
  WorkspacePublisherBinary,
  WorkspacePublisherError,
} from "../../../workspace/WorkspacePublisher.ts";
import { ACP_INLINE_CAP_BYTES, ACP_REGISTRY_INLINE_CAP_BYTES } from "../../acpCallers.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import {
  LEAF_INSPECTOR_PROMPT_MARKER,
  PLANNER_PROMPT_MARKER,
  taskPrompt,
} from "../../delegatedTaskModes.ts";
import {
  captureDelegatedTaskGitBaseline,
  compareDelegatedTaskGitBaseline,
} from "../../delegatedTaskReceiptGitState.ts";
import { sanitizeToolArguments } from "../../McpArgumentSanitizer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as WorkspaceRunState from "../../WorkspaceRunState.ts";
import { runWorkspaceDiff } from "./diff.ts";
import { formatPathLabel, formatSymbolsResult } from "./format.ts";
import * as WorkspaceHandlers from "./handlers.ts";
import {
  DEFAULT_DIFF_MAX_LINES,
  DEFAULT_READ_LINES,
  MAX_BATCH_READ_SLICES,
  MAX_DIFF_MAX_LINES,
  MAX_READ_LINES,
} from "./limits.ts";
import { WorkspaceToolkit } from "./tools.ts";

const testPublisherBinary = process.env.EC_TEST_WORKSPACE_PUBLISHER;
const testPublisherSha256 = process.env.EC_TEST_WORKSPACE_PUBLISHER_SHA256;
const environmentId = EnvironmentId.make("environment:workspace");
const parentThreadId = ThreadId.make("thread:ws-parent");
const childThreadId = ThreadId.make("thread:ws-child");
const siblingThreadId = ThreadId.make("thread:ws-sibling");
const deletedThreadId = ThreadId.make("thread:ws-deleted");
const projectId = ProjectId.make("project:workspace");

const notGit = (
  _input: VcsProcess.VcsProcessInput,
): Effect.Effect<VcsProcess.VcsProcessOutput, never> =>
  Effect.succeed({
    exitCode: ChildProcessSpawner.ExitCode(128),
    stdout: "",
    stderr: "fatal: not a git repository",
    stdoutTruncated: false,
    stderrTruncated: false,
  });

const makeLayer = (input: {
  readonly callerId?: ThreadId;
  readonly providerSessionId?: string;
  readonly runId?: () => string;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly providers?: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>;
  readonly subagent?: boolean;
  readonly delegatedRole?: "inspector" | "planner";
  readonly clientAccess?: McpInvocationContext.McpClientCaller["access"];
  readonly clientNarrowedTo?: McpInvocationContext.ClientModes;
  readonly workspaceRoot: string;
  readonly publisherIntegration?: boolean;
  readonly publisherBinary?: string;
  readonly shells?: Readonly<Record<string, OrchestrationV2ThreadShell>>;
  readonly vcsRun?: VcsProcess.VcsProcess["Service"]["run"];
  readonly serverSettings?: ServerSettingsModel;
  readonly getSettings?: ServerSettings.ServerSettingsService["Service"]["getSettings"];
  readonly projects?: Readonly<Record<string, Project>>;
  readonly workspaceSearchContents?: WorkspaceEntries.WorkspaceEntries["Service"]["searchContents"];
  readonly mutationGate?: Effect.Effect<void>;
  readonly mutationQueue?: Effect.Effect<void>;
  readonly configLayer?:
    | ReturnType<typeof ServerConfig.ServerConfig.layerTest>
    | Layer.Layer<ServerConfig.ServerConfig>;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly nativePathIdentity?: (candidatePath: string) => string | undefined;
  readonly subagentAssignedRole?: "reviewer";
  readonly subagentPrompt?: string;
  readonly workspaceFileSystem?: Partial<WorkspaceFileSystem.WorkspaceFileSystem["Service"]>;
}) => {
  const baseParentShell = { ...liveThreadShell(parentThreadId), projectId };
  const shells =
    input.shells ??
    (input.delegatedRole === undefined || input.callerId === undefined
      ? { [parentThreadId]: baseParentShell }
      : {
          [parentThreadId]: baseParentShell,
          [input.callerId]: {
            ...liveThreadShell(input.callerId),
            projectId,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent",
              depth: 1,
            },
          },
        });
  const subagentsByParent =
    input.delegatedRole !== undefined && input.callerId !== undefined
      ? [
          {
            origin: "app_owned" as const,
            childThreadId: input.callerId,
            prompt:
              input.delegatedRole === "inspector"
                ? `${LEAF_INSPECTOR_PROMPT_MARKER}\nInspect symbols.`
                : `${PLANNER_PROMPT_MARKER}\nPlan symbols.`,
          },
        ]
      : Object.values(shells)
          .filter(
            (shell) =>
              shell.lineage.relationshipToParent === "subagent" &&
              shell.lineage.parentThreadId === parentThreadId,
          )
          .map((shell) => ({
            origin: "app_owned" as const,
            childThreadId: shell.id,
            prompt:
              input.subagentPrompt ??
              taskPrompt({ task: "Edit workspace", role: "implementation" }),
            ...(input.subagentAssignedRole === undefined
              ? {}
              : { assignedRole: input.subagentAssignedRole }),
          }));
  const layerServerConfig =
    input.configLayer ??
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-ws-mcp-test-" });
  const layerWorkspaceEntries = input.publisherIntegration
    ? WorkspaceEntries.layer.pipe(
        Layer.provide(WorkspacePaths.layer),
        Layer.provide(layerServerConfig),
      )
    : Layer.mock(WorkspaceEntries.WorkspaceEntries)({
        searchContents:
          input.workspaceSearchContents ??
          ((searchInput) =>
            Effect.fail(
              new WorkspaceEntries.WorkspaceEntriesReadDirectoryError({
                cwd: searchInput.cwd,
                partialPath: "",
                parentPath: searchInput.cwd,
                cause: "No indexed search backend in test",
              }),
            )),
      });
  const layerKnownWorkspaces = input.publisherIntegration
    ? KnownWorkspaces.layer.pipe(
        Layer.provide(layerServerConfig),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        Layer.provide(
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () =>
              Effect.succeed([
                {
                  id: projectId,
                  title: "Publisher fixture",
                  workspaceRoot: input.workspaceRoot,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
              ]),
          }),
        ),
      )
    : Layer.mock(KnownWorkspaces.KnownWorkspaces)({ assertContains: () => Effect.void });
  const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspacePaths.layer,
        Layer.succeed(WorkspacePublisherBinary, input.publisherBinary ?? testPublisherBinary ?? ""),
        layerWorkspaceEntries,
        layerKnownWorkspaces,
        layerServerConfig,
        input.mutationGate === undefined
          ? Layer.empty
          : Layer.succeed(WorkspaceFileSystem.WorkspaceFileMutationGate, input.mutationGate),
        input.mutationQueue === undefined
          ? Layer.empty
          : Layer.succeed(WorkspaceFileSystem.WorkspaceFileMutationQueue, input.mutationQueue),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
  return McpToolAccess.HandlersLayer.layer(WorkspaceHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerServerConfig,
        input.workspaceFileSystem === undefined
          ? layerWorkspaceFileSystem
          : Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)(input.workspaceFileSystem),
        input.providers === undefined
          ? Layer.empty
          : Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(input.providers as ReadonlyArray<ServerProvider>),
            }),
        Layer.succeed(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({ run: input.vcsRun ?? notGit }),
        ),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: input.callerId ? `provider:${input.callerId}` : "anonymous",
          thread:
            input.callerId === undefined
              ? undefined
              : {
                  threadId: input.callerId,
                  providerSessionId: input.providerSessionId ?? `provider:${input.callerId}`,
                  providerInstanceId: input.providerInstanceId ?? ProviderInstanceId.make("codex"),
                  subagent: input.subagent ?? input.delegatedRole !== undefined,
                },
          client:
            input.clientAccess === undefined
              ? undefined
              : {
                  sessionId: "session",
                  label: "Test Client",
                  access: input.clientAccess,
                  ...(input.clientNarrowedTo === undefined
                    ? {}
                    : { narrowedTo: input.clientNarrowedTo }),
                },
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: ((id: ThreadId) => Effect.succeed(shells[id] ?? null)) as never,
          getThreadRecords: (id) =>
            Effect.succeed({
              thread: shells[id] ?? null,
              runs:
                input.runId === undefined
                  ? []
                  : [{ id: input.runId(), status: "running", ordinal: 1 }],
              subagents: id === parentThreadId ? subagentsByParent : [],
              messages: [],
            } as never),
          getProjectThreadRecords: (recordInput) =>
            Effect.succeed({
              thread: shells[recordInput.threadId] ?? null,
              runs: [],
              messages: [],
              turnItems: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              checkpoints: [],
              pendingRequests: [],
              subagents: recordInput.threadId === parentThreadId ? subagentsByParent : [],
              transfers: [],
            } as never),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) => {
            const record = input.projects?.[id];
            if (record !== undefined) return Effect.succeedSome(record);
            return Effect.succeedSome({
              id: projectId,
              title: "Test Project",
              workspaceRoot: input.workspaceRoot,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              faviconPath: null,
              autoPull: false,
              projectIcon: null,
              pinnedAt: null,
              archivedAt: null,
            });
          },
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings:
            input.getSettings ??
            Effect.succeed(
              input.serverSettings ?? {
                ...DEFAULT_SERVER_SETTINGS,
                additionalWorkspaceRoots: [],
              },
            ),
        }),
        layerWorkspaceEntries,
        input.nativePathIdentity === undefined
          ? Layer.empty
          : Layer.succeed(WorkspaceHandlers.WorkspaceNativePathIdentity, input.nativePathIdentity),
      ).pipe(
        Layer.provideMerge(
          input.fileSystem === undefined
            ? NodeServices.layer
            : Layer.merge(
                NodeServices.layer,
                Layer.succeed(FileSystem.FileSystem, input.fileSystem),
              ),
        ),
      ),
    ),
  );
};

type ToolName = keyof typeof WorkspaceToolkit.tools;

const call = (name: ToolName, params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* WorkspaceToolkit;
    const handle = toolkit.handle as unknown as (
      tool: string | number,
      arguments_: Record<string, unknown>,
    ) => Effect.Effect<Stream.Stream<{ readonly result: unknown }>, never>;
    const parts = yield* handle(name, params).pipe(Stream.unwrap, Stream.runCollect);
    return parts.at(-1)?.result;
  });

const expectText = (result: unknown): string => {
  expect(typeof result).toBe("string");
  return result as string;
};

it.effect("ec_ws_map emits compact indented tree with sizes and caches by workspace state", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-map-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "src", "lib"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "src", "alpha.ts"),
        "export const a = 1;\n",
      );
      yield* fs.writeFileString(
        path.join(workspaceRoot, "src", "lib", "beta.rs"),
        "fn main() {}\n",
      );
      yield* fs.writeFileString(path.join(workspaceRoot, ".gitignore"), "ignored/\n");
      yield* fs.makeDirectory(path.join(workspaceRoot, "ignored"));
      yield* fs.writeFileString(path.join(workspaceRoot, "ignored", "skip.ts"), "const x = 1;\n");
      const realRoot = yield* fs.realPath(workspaceRoot);

      // git status stdout doubles as the workspace-change signal for the cache.
      const status = { current: "status-a" };
      const layer = makeLayer({
        callerId: parentThreadId,
        workspaceRoot,
        vcsRun: (input) =>
          input.args[0] === "status"
            ? Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: status.current,
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              })
            : notGit(input),
      });

      yield* Effect.gen(function* () {
        const first = expectText(yield* call("ec_ws_map", {}));
        expect(first).toBe(
          [
            `${realRoot} (3 files, 2 dirs, depth 4)`,
            "src/",
            "  lib/",
            `    beta.rs (${"fn main() {}\n".length}B)`,
            `  alpha.ts (${"export const a = 1;\n".length}B)`,
            `.gitignore (${"ignored/\n".length}B)`,
          ].join("\n"),
        );
        // .gitignore hides the ignored directory entirely.
        expect(first).not.toContain("ignored");

        // Depth pruning reduces displayed rows while preserving full scoped file/dir counts.
        const shallow = expectText(yield* call("ec_ws_map", { depth: 1 }));
        expect(shallow).toBe(
          [
            `${realRoot} (3 files, 2 dirs, depth 1)`,
            "src/",
            `.gitignore (${"ignored/\n".length}B)`,
          ].join("\n"),
        );

        // Unchanged fingerprint -> cached entries served even after a content edit.
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "alpha.ts"),
          "export const a = 123456789;\n",
        );
        const second = expectText(yield* call("ec_ws_map", {}));
        expect(second).toContain(`  alpha.ts (${"export const a = 1;\n".length}B)`);

        // refresh rebuilds without a fingerprint change.
        const refreshed = expectText(yield* call("ec_ws_map", { refresh: true }));
        expect(refreshed).toContain(`  alpha.ts (${"export const a = 123456789;\n".length}B)`);

        // A changed fingerprint invalidates the cache.
        status.current = "status-b";
        yield* fs.writeFileString(path.join(workspaceRoot, "new.md"), "hello\n");
        const third = expectText(yield* call("ec_ws_map", {}));
        expect(third).toContain("new.md (6B)");
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_map falls back only for oversized default depth", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-map-pages-" });
      const nested = path.join(workspaceRoot, "src", "nested");
      yield* fs.makeDirectory(nested, { recursive: true });
      const names = Array.from(
        { length: 200 },
        (_, index) => `file-${String(index).padStart(3, "0")}-${"😀".repeat(24)}.ts`,
      );
      yield* Effect.forEach(names, (name) => fs.writeFileString(path.join(nested, name), ""));
      const registry = ProviderInstanceId.make("map-acp");
      for (const [providerInstanceId, cap] of [
        [ProviderInstanceId.make("codex"), 16_384],
        [ProviderInstanceId.make("antigravity"), ACP_INLINE_CAP_BYTES],
        [registry, ACP_REGISTRY_INLINE_CAP_BYTES],
      ] as const) {
        yield* Effect.gen(function* () {
          const overview = expectText(yield* call("ec_ws_map", { path: "src" }));
          expect(overview).toContain("depth 1");
          expect(overview).toContain("path");
          expect(overview).toContain("\nnested/");
          expect(overview).not.toContain("file-000");

          const rows: string[] = [];
          let cursor: string | undefined;
          do {
            const page = expectText(
              yield* call("ec_ws_map", { path: "src", depth: 4, cursor: cursor ?? "0" }),
            );
            expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(cap);
            const [header, ...body] = page.split("\n");
            expect(header).toContain("src (200 files, 1 dirs, depth 4");
            if (cursor !== undefined) expect(header).toContain("parent=nested");
            rows.push(...body);
            const next = header?.match(/next_cursor=(\d+)/)?.[1];
            if (next !== undefined) expect(Number(next)).toBeGreaterThan(Number(cursor ?? 0));
            cursor = next;
          } while (cursor !== undefined);
          expect(rows).toEqual(["nested/", ...names.map((name) => `  ${name} (0B)`)]);
          const terminal = expectText(
            yield* call("ec_ws_map", { path: "src", depth: 4, cursor: "201" }),
          );
          expect(terminal).not.toContain("\n");
          expect(terminal).not.toContain("next_cursor");
          expect(yield* call("ec_ws_map", { path: "src", cursor: "1e2" })).toMatchObject({
            code: "invalid_request",
          });
          const wide = expectText(yield* call("ec_ws_map", { path: "src/nested" }));
          expect(wide).toContain("depth 1, overview");
          const next = wide.match(/next_cursor=(\d+)/)?.[1];
          expect(next).toBeDefined();
          const wideContinuation = expectText(
            yield* call("ec_ws_map", { path: "src/nested", cursor: next }),
          );
          expect(wideContinuation).toContain(names[Number(next)]);
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              providerInstanceId,
              workspaceRoot,
              serverSettings: {
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: {
                  [registry]: { driver: ProviderDriverKind.make("acpRegistry") },
                },
              },
            }),
          ),
        );
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_map keeps ancestor directories when search can reach nested files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-map-empty-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "visible", "deep"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "visible", "deep", "marker.ts"),
        "export const marker = true;\n",
      );

      const layer = makeLayer({
        callerId: parentThreadId,
        workspaceRoot,
        vcsRun: notGit,
      });

      yield* Effect.gen(function* () {
        const mapped = expectText(yield* call("ec_ws_map", { depth: 6 }));
        expect(mapped).toContain("\nvisible/\n  deep/\n    marker.ts (");

        const hits = expectText(yield* call("ec_ws_search", { query: "marker", path: "visible" }));
        expect(hits).toBe(
          [
            "1/1 hits",
            "visible/deep/marker.ts",
            "  [const marker L1-L1]",
            "  1:14| export const marker = true;",
          ].join("\n"),
        );
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_search returns indexed content hits when WorkspaceEntries succeeds", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-index-search-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "server", "handlers.ts"),
        "const MAX_WALK_ENTRIES = 20_000;\n",
      );

      yield* Effect.gen(function* () {
        const result = expectText(
          yield* call("ec_ws_search", {
            query: "MAX_WALK_ENTRIES",
            literal: true,
          }),
        );
        expect(result).toBe(
          [
            "1/1 hits",
            "apps/server/handlers.ts",
            "  [const MAX_WALK_ENTRIES L1-L1]",
            "  1:7| const MAX_WALK_ENTRIES = 20_000;",
          ].join("\n"),
        );
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: parentThreadId,
            workspaceRoot,
            workspaceSearchContents: () =>
              Effect.succeed({
                matches: [
                  {
                    path: "apps/server/handlers.ts",
                    lineNumber: 1,
                    lineContent: "const MAX_WALK_ENTRIES = 20_000;",
                    matchRanges: [{ start: 6, end: 24 }],
                  },
                ],
                truncated: false,
              }),
          }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["indexed", "walked", "truncated"] as const)(
  "ec_ws_search summarizes 175 matching lines across 16 files via %s search",
  (backend) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped();
        const files = Array.from({ length: 16 }, (_, i) => ({
          path: i === 15 ? "src/src/source-15.ts" : `src/source-${String(i).padStart(2, "0")}.ts`,
          count: i === 15 ? 10 : 11,
        }));
        yield* fs.makeDirectory(path.join(workspaceRoot, "src", "src"), { recursive: true });
        for (const file of files) {
          yield* fs.writeFileString(
            path.join(workspaceRoot, file.path),
            `// héllo\n${"ec_build_hint ec_build_hint\n".repeat(file.count)}`,
          );
        }
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "oversized.ts"),
          "ec_build_hint\n" + "x".repeat(512 * 1024),
        );

        yield* fs.writeFileString(path.join(workspaceRoot, ".ignore"), "ignored.ts\n");
        yield* fs.writeFileString(path.join(workspaceRoot, "src", "ignored.ts"), "ec_build_hint\n");

        let indexCalls = 0;
        const matches = [...files, { path: "src/ignored.ts", count: 1 }].flatMap((file) =>
          Array.from({ length: file.count }, (_, i) => ({
            path: file.path.slice("src/".length),
            lineNumber: i + 2,
            lineContent: "ec_build_hint ec_build_hint",
            matchRanges: [
              { start: 0, end: 13 },
              { start: 14, end: 27 },
            ],
          })),
        );
        yield* Effect.gen(function* () {
          const args = { query: "ec_build_hint", literal: true, files_only: true, path: "src" };
          const rows = files.map((file) => `${file.count} L2 ${file.path}`);
          const all = expectText(yield* call("ec_ws_search", args));
          expect(Buffer.byteLength(all)).toBeLessThan(1_200);
          expect(all.split("\n")).toEqual([
            "16/16 files, 175 hits (count, first line, path), truncated, count incomplete",
            ...rows,
          ]);
          const page = expectText(yield* call("ec_ws_search", { ...args, limit: 2 }));
          expect(page.split("\n")).toEqual([
            "2/16 files, 175 hits (count, first line, path), truncated, count incomplete, next_cursor=2",
            ...rows.slice(0, 2),
          ]);
          const last = expectText(yield* call("ec_ws_search", { ...args, cursor: "2" }));
          expect(last.split("\n").slice(1)).toEqual(rows.slice(2));
          const glob = expectText(
            yield* call("ec_ws_search", { glob: "**/*.ts", files_only: true }),
          );
          expect(glob.split("\n")).toEqual([
            "17/17 files",
            "src/oversized.ts",
            ...files.map((file) => file.path),
          ]);
          const explicit = expectText(
            yield* call("ec_ws_search", { ...args, path: "src/oversized.ts" }),
          );
          expect(explicit).toBe(
            "1/1 files, 1 hits (count, first line, path)\n1 L1 src/oversized.ts",
          );
          expect(indexCalls).toBe(backend === "walked" ? 0 : 3);
          const missing = yield* call("ec_ws_search", { files_only: true });
          expect(missing).toMatchObject({ code: "invalid_request" });
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              ...(backend === "walked"
                ? {}
                : {
                    workspaceSearchContents: () =>
                      Effect.sync(() => {
                        indexCalls += 1;
                        return {
                          matches: backend === "truncated" ? matches.slice(0, 1) : matches,
                          truncated: backend === "truncated",
                        };
                      }),
                  }),
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search scopes indexed hits before the backend cap when cwd is a subdirectory",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-index-scope-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server"), { recursive: true });
        yield* fs.makeDirectory(path.join(workspaceRoot, "noise"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "handlers.ts"),
          "const scopedMarker = 1;\n",
        );

        let searchCwd = "";
        yield* Effect.gen(function* () {
          const result = expectText(
            yield* call("ec_ws_search", {
              query: "scopedMarker",
              path: "apps/server",
              literal: true,
            }),
          );
          expect(searchCwd).not.toBe(workspaceRoot);
          expect(result).toBe(
            [
              "1/1 hits",
              "apps/server/handlers.ts",
              "  [const scopedMarker L1-L1]",
              "  1:7| const scopedMarker = 1;",
            ].join("\n"),
          );
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              workspaceSearchContents: (input) => {
                searchCwd = input.cwd;
                return Effect.succeed({
                  matches: [
                    {
                      path: "handlers.ts",
                      lineNumber: 1,
                      lineContent: "const scopedMarker = 1;",
                      matchRanges: [{ start: 6, end: 18 }],
                    },
                  ],
                  truncated: false,
                });
              },
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_search walks a directory when a truncated index has no in-scope hit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-index-starve-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "server", "handlers.ts"),
        "const starvedMarker = 1;\n",
      );

      yield* Effect.gen(function* () {
        const result = expectText(
          yield* call("ec_ws_search", {
            query: "starvedMarker",
            path: "apps/server",
            literal: true,
          }),
        );
        expect(result).toBe(
          [
            "1/1 hits",
            "apps/server/handlers.ts",
            "  [const starvedMarker L1-L1]",
            "  1:7| const starvedMarker = 1;",
          ].join("\n"),
        );
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: parentThreadId,
            workspaceRoot,
            workspaceSearchContents: () =>
              Effect.succeed({
                matches: [],
                truncated: true,
              }),
          }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search scans an eligible single file directly in memory with zero index or directory walk calls",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-single-file-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "handlers.ts"),
          "const exactFileMarker = 1;\r\nconst café = exactFileMarker;\r\n",
        );
        // >500 off-scope matches that would starve a global index.
        let indexCalls = 0;
        let vcsCalls = 0;
        using readdirSpy = vi.spyOn(NodeFS.promises, "readdir");

        yield* Effect.gen(function* () {
          const result = expectText(
            yield* call("ec_ws_search", {
              query: "exactFileMarker",
              path: "apps/server/handlers.ts",
              literal: true,
            }),
          );
          expect(indexCalls).toBe(0);
          expect(vcsCalls).toBe(0);
          expect(readdirSpy).not.toHaveBeenCalled();
          expect(result).toBe(
            [
              "2/2 hits",
              "apps/server/handlers.ts",
              "  [const exactFileMarker L1-L1]",
              "  1:7| const exactFileMarker = 1;",
              "  [const caf L2-L2]",
              "  2:14| const café = exactFileMarker;",
            ].join("\n"),
          );

          // CRLF $ anchor parity and no phantom EOF hit after terminal newline.
          const endAnchor = expectText(
            yield* call("ec_ws_search", {
              query: "1;$",
              path: "apps/server/handlers.ts",
              context_lines: 0,
            }),
          );
          expect(endAnchor).toBe(
            [
              "1/1 hits",
              "apps/server/handlers.ts",
              "  [const exactFileMarker L1-L1]",
              "  1:25| const exactFileMarker = 1;",
            ].join("\n"),
          );

          const emptyLine = expectText(
            yield* call("ec_ws_search", {
              query: "^$",
              path: "apps/server/handlers.ts",
            }),
          );
          expect(emptyLine).toBe("0/0 hits");

          // Non-matching glob skips the file with exact 0/0 count and zero index calls.
          const globMiss = expectText(
            yield* call("ec_ws_search", {
              query: "exactFileMarker",
              path: "apps/server/handlers.ts",
              glob: "**/*.rs",
            }),
          );
          expect(globMiss).toBe("0/0 hits");
          expect(indexCalls).toBe(0);
          expect(readdirSpy).not.toHaveBeenCalled();
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: (input) => {
                vcsCalls += 1;
                return notGit(input);
              },
              workspaceSearchContents: () => {
                indexCalls += 1;
                return Effect.succeed({
                  matches: Array.from({ length: 501 }, (_, index) => ({
                    path: `noise-${index}.ts`,
                    lineNumber: 1,
                    lineContent: "noise",
                    matchRanges: [{ start: 0, end: 4 }],
                  })),
                  truncated: true,
                });
              },
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search single-file fast path enforces ignore rules, VCS skips, binary detection, and the 8 MiB ceiling",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-single-elig-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "web"), { recursive: true });
        yield* fs.makeDirectory(path.join(workspaceRoot, "ignored", "nested"), { recursive: true });
        yield* fs.makeDirectory(path.join(workspaceRoot, ".git"), { recursive: true });

        yield* fs.writeFileString(path.join(workspaceRoot, ".gitignore"), "ignored/\n*.log\n");
        yield* fs.writeFileString(path.join(workspaceRoot, ".ignore"), "!important.log\n");
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", ".gitignore"),
          "web/generated.ts\n",
        );

        yield* fs.writeFileString(
          path.join(workspaceRoot, "ignored", "nested", "secret.ts"),
          "const needle = 1;\n",
        );
        yield* fs.writeFileString(path.join(workspaceRoot, ".git", "config"), "needle\n");
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "web", "generated.ts"),
          "const needle = 2;\n",
        );
        yield* fs.writeFileString(path.join(workspaceRoot, "ignored.log"), "needle\n");
        yield* fs.writeFileString(path.join(workspaceRoot, "important.log"), "needle\n");
        yield* fs.writeFile(
          path.join(workspaceRoot, "blob.bin"),
          new Uint8Array([0x6e, 0x65, 0x00, 0x64, 0x6c, 0x65]),
        );

        yield* fs.writeFileString(path.join(workspaceRoot, "decoys.ts"), "needle\n".repeat(501));
        const bigPayload = `// ${"x".repeat(520 * 1024)}\n${"const needle = 1;\n".repeat(520)}`;
        yield* fs.writeFileString(path.join(workspaceRoot, "large.ts"), bigPayload);
        yield* fs.writeFileString(path.join(workspaceRoot, "ignored", "large.ts"), bigPayload);
        yield* fs.writeFileString(
          path.join(workspaceRoot, "over-limit.txt"),
          `${"x".repeat(8 * 1024 * 1024)}\nneedle\n`,
        );

        const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-single-outside-" });
        yield* fs.writeFileString(path.join(outsideRoot, "large.ts"), bigPayload);
        yield* Effect.promise(() =>
          NodeFS.promises.symlink(outsideRoot, path.join(workspaceRoot, "outside"), "junction"),
        );

        let indexCalls = 0;
        yield* Effect.gen(function* () {
          // Ignored directory component, .git, ancestor .gitignore, and root .gitignore are all excluded.
          expect(
            expectText(
              yield* call("ec_ws_search", { query: "needle", path: "ignored/nested/secret.ts" }),
            ),
          ).toBe("0/0 hits");
          expect(
            expectText(yield* call("ec_ws_search", { query: "needle", path: ".git/config" })),
          ).toBe("0/0 hits");
          expect(
            expectText(
              yield* call("ec_ws_search", { query: "needle", path: "apps/web/generated.ts" }),
            ),
          ).toBe("0/0 hits");
          expect(
            expectText(yield* call("ec_ws_search", { query: "needle", path: "ignored.log" })),
          ).toBe("0/0 hits");
          expect(
            expectText(yield* call("ec_ws_search", { query: "needle", path: "ignored/large.ts" })),
          ).toBe("0/0 hits");
          expect(indexCalls).toBe(0);

          // .ignore negation overrides .gitignore.
          expect(
            expectText(yield* call("ec_ws_search", { query: "needle", path: "important.log" })),
          ).toBe(["1/1 hits", "important.log", "  1:1| needle"].join("\n"));
          expect(indexCalls).toBe(0);

          // Binary single file reports count incomplete (not exact 0).
          expect(
            expectText(yield* call("ec_ws_search", { query: "needle", path: "blob.bin" })),
          ).toBe("0/0 hits, count incomplete");
          expect(indexCalls).toBe(0);

          expect(
            yield* call("ec_ws_search", { query: "needle", path: "outside/large.ts" }),
          ).toMatchObject({ code: "invalid_request" });

          const search = {
            query: "needle",
            path: "large.ts",
            literal: true,
            limit: 1,
            context_lines: 0,
          };
          const first = expectText(yield* call("ec_ws_search", { ...search, offset: 100 }));
          expect(first).toBe(
            [
              "1/520 hits, offset=100, truncated, next_cursor=101",
              "large.ts",
              "  102:7| const needle = 1;",
            ].join("\n"),
          );
          const late = expectText(yield* call("ec_ws_search", { ...search, offset: 500 }));
          expect(late).toBe(
            [
              "1/520 hits, offset=500, truncated, next_cursor=501",
              "large.ts",
              "  502:7| const needle = 1;",
            ].join("\n"),
          );
          const next = expectText(yield* call("ec_ws_search", { ...search, cursor: "501" }));
          expect(next).toBe(
            [
              "1/520 hits, offset=501, truncated, next_cursor=502",
              "large.ts",
              "  503:7| const needle = 1;",
            ].join("\n"),
          );
          const last = expectText(yield* call("ec_ws_search", { ...search, cursor: "519" }));
          expect(last).toBe(
            ["1/520 hits, offset=519", "large.ts", "  521:7| const needle = 1;"].join("\n"),
          );

          expect(
            expectText(yield* call("ec_ws_search", { query: "needle", path: "over-limit.txt" })),
          ).toBe("0/0 hits, count incomplete");
          expect(indexCalls).toBe(0);
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              workspaceSearchContents: () => {
                indexCalls += 1;
                return Effect.succeed({
                  matches: Array.from({ length: 500 }, (_, index) => ({
                    path: "decoys.ts",
                    lineNumber: index + 1,
                    lineContent: "needle",
                    matchRanges: [{ start: 0, end: 6 }],
                  })),
                  truncated: true,
                });
              },
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_map keeps late top-level siblings reachable beside vendor trees", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-defer-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, ".repos", "fill"), { recursive: true });
      yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "server", "marker.ts"),
        "export const lateSiblingMarker = true;\n",
      );
      for (let index = 0; index < 1500; index += 1) {
        yield* fs.makeDirectory(path.join(workspaceRoot, ".repos", "fill", `dir-${index}`), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(workspaceRoot, ".repos", "fill", `dir-${index}`, "noise.ts"),
          `const noise${index} = ${index};\n`,
        );
      }

      yield* Effect.gen(function* () {
        let mapped = "";
        let cursor = "0";
        while (true) {
          const page = expectText(yield* call("ec_ws_map", { depth: 8, cursor }));
          const [header, ...rows] = page.split("\n");
          expect(header).not.toContain("truncated");
          mapped += `\n${rows.join("\n")}`;
          const next = header?.match(/next_cursor=(\d+)/)?.[1];
          if (next === undefined) break;
          expect(Number(next)).toBeGreaterThan(Number(cursor));
          cursor = next;
        }
        expect(mapped).toContain("\napps/\n  server/\n    marker.ts (");
        expect(mapped).toContain("dir-1499/");
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_map walks a requested directory the root budget skipped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-map-scope-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "z"));
      const realRoot = yield* fs.realPath(workspaceRoot);

      // A virtual tree proves breadth order without writing 20k real entries:
      // every depth-1 and depth-2 entry emits before the flood inside the
      // earlier sibling's depth-3 subtree exhausts the budget. A depth-first
      // walk would instead lose z's marker to a/deep.
      const flood = Array.from({ length: 21_000 }, (_, index) => ({
        name: `n${String(index).padStart(5, "0")}`,
        dir: true,
      }));
      const sideFiles = Array.from({ length: 100 }, (_, index) => ({
        name: `af${String(index).padStart(3, "0")}.ts`,
        dir: false,
      }));
      const virtualTree = new Map<string, ReadonlyArray<{ name: string; dir: boolean }>>([
        [
          "",
          [
            { name: "a", dir: true },
            { name: "z", dir: true },
            { name: "root.txt", dir: false },
          ],
        ],
        ["a", [{ name: "deep", dir: true }, ...sideFiles]],
        ["a/deep", flood],
        ["z", [{ name: "marker.ts", dir: false }]],
      ]);
      const normalizedRoot = realRoot.replaceAll("\\", "/");
      const toRelative = (directory: string) => {
        const normalized = directory.replaceAll("\\", "/");
        if (normalized === normalizedRoot) return "";
        if (normalized.startsWith(`${normalizedRoot}/`)) {
          return normalized.slice(normalizedRoot.length + 1);
        }
        return null;
      };
      const realReaddir = NodeFS.promises.readdir;
      using readdirSpy = vi.spyOn(NodeFS.promises, "readdir").mockImplementation(((
        directory: string,
        options?: unknown,
      ) => {
        const relative = toRelative(directory);
        if (relative === null) return realReaddir(directory, options as never);
        const children = virtualTree.get(relative) ?? [];
        return Promise.resolve(
          children.map((child) => ({
            name: child.name,
            isDirectory: () => child.dir,
            isSymbolicLink: () => false,
          })),
        );
      }) as never);

      yield* Effect.gen(function* () {
        let rootMap = "";
        let cursor: string | undefined;
        do {
          const page = expectText(yield* call("ec_ws_map", { depth: 8, cursor: cursor ?? "0" }));
          const [header, ...rows] = page.split("\n");
          expect(header).toContain("walk truncated");
          rootMap += `\n${rows.join("\n")}`;
          const next = header?.match(/next_cursor=(\d+)/)?.[1];
          if (next !== undefined) expect(Number(next)).toBeGreaterThan(Number(cursor ?? 0));
          cursor = next;
        } while (cursor !== undefined);
        expect(rootMap).toContain("\na/\n");
        expect(rootMap).toContain("\nroot.txt");
        // z's depth-2 marker emitted before a/deep's depth-3 flood.
        expect(rootMap).toContain("\nz/\n  marker.ts");
        // The budget cuts inside a/deep at exactly MAX_WALK_ENTRIES.
        expect(rootMap).toContain("n19894/");
        expect(rootMap).not.toContain("n19895");
        expect(readdirSpy).toHaveBeenCalled();

        const scoped = expectText(yield* call("ec_ws_map", { path: "z" }));
        expect(scoped).toBe(["z (1 files, 0 dirs, depth 4)", "marker.ts"].join("\n"));
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: parentThreadId,
            workspaceRoot,
            vcsRun: (input) =>
              input.args[0] === "status"
                ? Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(0),
                    stdout: "status-a",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  })
                : notGit(input),
          }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_map keeps an ancestor gitignore when the path starts below it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-map-ignore-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "web"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", ".gitignore"),
        "web/generated.ts\n",
      );
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "web", "generated.ts"),
        "export const generated = true;\n",
      );
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "web", "kept.ts"),
        "export const kept = true;\n",
      );

      yield* Effect.gen(function* () {
        const mapped = expectText(yield* call("ec_ws_map", { path: "apps/web" }));
        expect(mapped).toContain("kept.ts (");
        expect(mapped).not.toContain("generated.ts");
      }).pipe(
        Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot, vcsRun: notGit })),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search groups by file, deduplicates overlapping context with hits winning, caps at 50 and reports totals",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-search-" });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "alpha.ts"),
          [
            "const one = 1;",
            "const needle = 2;",
            "const middle = 2.5;",
            "const needleTwo = 3;",
            "const five = 5;",
          ].join("\n") + "\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "many.md"),
          Array.from({ length: 60 }, (_, index) => `needle on line ${index + 1}`).join("\n") + "\n",
        );
        yield* fs.writeFileString(path.join(workspaceRoot, ".gitignore"), "ignored/\n");
        yield* fs.makeDirectory(path.join(workspaceRoot, "ignored"));
        yield* fs.writeFileString(path.join(workspaceRoot, "ignored", "skip.ts"), "needle\n");

        yield* Effect.gen(function* () {
          // Overlapping context_lines=2: lines 2 and 4 are hits, line 3 is context for both (emitted once),
          // and line 2/4 stay hit rows rather than context rows.
          const overlapping = expectText(
            yield* call("ec_ws_search", {
              query: "needle",
              path: "alpha.ts",
              context_lines: 2,
              contextLines: 0,
            }),
          );
          expect(overlapping).toBe(
            [
              "2/2 hits",
              "alpha.ts",
              "  [const needle L2-L2]",
              "  1- const one = 1;",
              "  2:7| const needle = 2;",
              "  3- const middle = 2.5;",
              "  [const needleTwo L4-L4]",
              "  4:7| const needleTwo = 3;",
              "  5- const five = 5;",
            ].join("\n"),
          );

          // Adjacent hits with contextLines alias (camelCase): hit row wins over context row.
          const camelContext = expectText(
            yield* call("ec_ws_search", {
              query: "needle",
              path: "alpha.ts",
              contextLines: 1,
            }),
          );
          expect(camelContext).toContain("  3- const middle = 2.5;");

          const all = expectText(
            yield* call("ec_ws_search", { query: "needle", limit: 50, context_lines: 0 }),
          );
          const allLines = all.split("\n");
          // 60 in many.md + 2 in alpha.ts; ignored/ skipped by .gitignore.
          expect(allLines[0]).toBe("50/62 hits, truncated, next_cursor=50");
          expect(all).toContain("\nalpha.ts\n");
          expect(all).toContain("\nmany.md\n");
          expect(all).not.toContain("ignored/skip.ts");
          // Count actual match rows (`  <line>:<col>| `).
          const hitRows = allLines.filter((line) => /^  \d+:\d+\| /.test(line));
          expect(hitRows).toHaveLength(50);

          const regex = expectText(
            yield* call("ec_ws_search", { query: "line 2$", context_lines: 0 }),
          );
          expect(regex).toBe(["1/1 hits", "many.md", "  2:11| needle on line 2"].join("\n"));

          const literal = expectText(
            yield* call("ec_ws_search", {
              query: "line 2$",
              literal: true,
            }),
          );
          expect(literal).toBe("0/0 hits");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_search accepts pattern, glob, and limit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-search-glob-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "src", "carton_zpl.rs"),
        "Pw label\nLL next\n",
      );
      yield* fs.writeFileString(
        path.join(workspaceRoot, "src", "carton_print_confirm.rs"),
        "keep me\n",
      );
      yield* fs.writeFileString(path.join(workspaceRoot, "src", "windows_printer.rs"), "keep me\n");
      yield* fs.writeFileString(path.join(workspaceRoot, "src", "other.rs"), "keep me\nPw no\n");
      yield* fs.makeDirectory(path.join(workspaceRoot, "src", "nested"), { recursive: true });
      yield* fs.writeFileString(path.join(workspaceRoot, "root.ts"), "glob needle\n");
      yield* fs.writeFileString(path.join(workspaceRoot, "src", "file.ts"), "glob needle\n");
      yield* fs.writeFileString(
        path.join(workspaceRoot, "src", "nested", "file.ts"),
        "glob needle\n",
      );
      yield* fs.writeFileString(
        path.join(workspaceRoot, "src", "nested", "view.tsx"),
        "glob needle\n",
      );

      yield* Effect.gen(function* () {
        const zpl = expectText(
          yield* call("ec_ws_search", {
            pattern: "^Pw|^LL",
            glob: "**/carton_zpl.rs",
            limit: 30,
          }),
        );
        expect(zpl).toBe(
          ["2/2 hits", "src/carton_zpl.rs", "  1:1| Pw label", "  2:1| LL next"].join("\n"),
        );

        const braced = expectText(
          yield* call("ec_ws_search", {
            pattern: "keep me",
            glob: "**/{carton_print_confirm,windows_printer}.rs",
          }),
        );
        expect(braced).toBe(
          [
            "2/2 hits",
            "src/carton_print_confirm.rs",
            "  1:1| keep me",
            "src/windows_printer.rs",
            "  1:1| keep me",
          ].join("\n"),
        );

        const capped = expectText(yield* call("ec_ws_search", { query: "keep me", limit: 1 }));
        expect(capped.split("\n")[0]).toBe("1/3 hits, truncated, next_cursor=1");
        expect(capped.split("\n").filter((line) => /^  \d+:\d+\| /.test(line))).toHaveLength(1);

        for (const [glob, expectedFiles] of [
          ["*.ts", ["root.ts", "src/file.ts", "src/nested/file.ts"]],
          ["*.{ts,tsx}", ["root.ts", "src/file.ts", "src/nested/file.ts", "src/nested/view.tsx"]],
          ["src/*.ts", ["src/file.ts"]],
          ["./*.ts", ["root.ts"]],
          ["**/file.ts", ["src/file.ts", "src/nested/file.ts"]],
          ["src\\*.ts", ["src/file.ts"]],
        ] as const) {
          const result = expectText(yield* call("ec_ws_search", { query: "glob needle", glob }));
          const files = result
            .split("\n")
            .slice(1)
            .filter((line) => !line.startsWith("  "));
          expect(files.sort(), glob).toEqual(expectedFiles);
        }
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search falls back to full walk on root search when index returns truncated partial hits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-root-truncated-",
        });
        yield* fs.makeDirectory(path.join(workspaceRoot, "early"), { recursive: true });
        yield* fs.makeDirectory(path.join(workspaceRoot, "zzz-late"), { recursive: true });
        yield* fs.makeDirectory(path.join(workspaceRoot, "noise"), { recursive: true });

        yield* fs.writeFileString(
          path.join(workspaceRoot, "early", "first.ts"),
          "export const ROOT_HIT_MARKER = 1;\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "zzz-late", "target.ts"),
          "export const useRootHitMarker = ROOT_HIT_MARKER + 1;\n",
        );
        for (let index = 0; index < 520; index += 1) {
          yield* fs.writeFileString(
            path.join(workspaceRoot, "noise", `pad-${index}.txt`),
            `padding ${index}\n`,
          );
        }

        yield* Effect.gen(function* () {
          const directTarget = expectText(
            yield* call("ec_ws_search", {
              query: "ROOT_HIT_MARKER",
              path: "zzz-late/target.ts",
              literal: true,
            }),
          );
          expect(directTarget).toBe(
            [
              "1/1 hits",
              "zzz-late/target.ts",
              "  [const useRootHitMarker L1-L1]",
              "  1:33| export const useRootHitMarker = ROOT_HIT_MARKER + 1;",
            ].join("\n"),
          );

          const rootHits = expectText(
            yield* call("ec_ws_search", {
              query: "ROOT_HIT_MARKER",
              literal: true,
            }),
          );
          expect(rootHits).toBe(
            [
              "2/2 hits",
              "early/first.ts",
              "  [const ROOT_HIT_MARKER L1-L1]",
              "  1:14| export const ROOT_HIT_MARKER = 1;",
              "zzz-late/target.ts",
              "  [const useRootHitMarker L1-L1]",
              "  1:33| export const useRootHitMarker = ROOT_HIT_MARKER + 1;",
            ].join("\n"),
          );
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              workspaceSearchContents: () =>
                Effect.succeed({
                  matches: [
                    {
                      path: "early/first.ts",
                      lineNumber: 1,
                      lineContent: "export const ROOT_HIT_MARKER = 1;",
                      matchRanges: [{ start: 13, end: 28 }],
                    },
                  ],
                  truncated: true,
                }),
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search filters indexed subdirectory hits against ancestor .gitignore and .ignore layers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-sub-ancestor-ignore-",
        });
        yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server", "dist"), {
          recursive: true,
        });
        yield* fs.writeFileString(path.join(workspaceRoot, ".gitignore"), "*.gen.ts\n");
        yield* fs.writeFileString(path.join(workspaceRoot, ".ignore"), "!keep.gen.ts\n");
        yield* fs.writeFileString(path.join(workspaceRoot, "apps", ".gitignore"), "server/dist/\n");
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "dropped.gen.ts"),
          "const subMarker = 1;\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "keep.gen.ts"),
          "const subMarker = 2;\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "dist", "bundle.ts"),
          "const subMarker = 3;\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "live.ts"),
          "const subMarker = 4;\n",
        );

        let searchCwd = "";
        yield* Effect.gen(function* () {
          const result = expectText(
            yield* call("ec_ws_search", {
              query: "subMarker",
              path: "apps/server",
              literal: true,
            }),
          );
          expect(searchCwd).not.toBe(workspaceRoot);
          expect(result).toBe(
            [
              "2/2 hits",
              "apps/server/keep.gen.ts",
              "  [const subMarker L1-L1]",
              "  1:7| const subMarker = 2;",
              "apps/server/live.ts",
              "  [const subMarker L1-L1]",
              "  1:7| const subMarker = 4;",
            ].join("\n"),
          );
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              workspaceSearchContents: (input) => {
                searchCwd = input.cwd;
                return Effect.succeed({
                  matches: [
                    {
                      path: "dropped.gen.ts",
                      lineNumber: 1,
                      lineContent: "const subMarker = 1;",
                      matchRanges: [{ start: 6, end: 15 }],
                    },
                    {
                      path: "keep.gen.ts",
                      lineNumber: 1,
                      lineContent: "const subMarker = 2;",
                      matchRanges: [{ start: 6, end: 15 }],
                    },
                    {
                      path: "dist/bundle.ts",
                      lineNumber: 1,
                      lineContent: "const subMarker = 3;",
                      matchRanges: [{ start: 6, end: 15 }],
                    },
                    {
                      path: "live.ts",
                      lineNumber: 1,
                      lineContent: "const subMarker = 4;",
                      matchRanges: [{ start: 6, end: 15 }],
                    },
                  ],
                  truncated: false,
                });
              },
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search paginates disjoint pages via offset and next_cursor, counts >1000 hits per file, and rejects invalid cursors",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-search-page-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });

        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "a.ts"),
          `${Array.from({ length: 45 }, (_, index) => `pageNeedle a-${index + 1}`).join("\n")}\n`,
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "b.ts"),
          `${Array.from({ length: 45 }, (_, index) => `pageNeedle b-${index + 1}`).join("\n")}\n`,
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "c.ts"),
          `${Array.from({ length: 30 }, (_, index) => `pageNeedle c-${index + 1}`).join("\n")}\n`,
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "huge.ts"),
          `${Array.from({ length: 1_050 }, (_, index) => `denseNeedle ${index + 1}`).join("\n")}\n`,
        );

        const extractMatchBodies = (text: string): string[] =>
          text
            .split("\n")
            .filter((line) => /^  \d+:\d+\| /.test(line))
            .map((line) => line.replace(/^  \d+:\d+\| /, ""));

        yield* Effect.gen(function* () {
          const page1 = expectText(
            yield* call("ec_ws_search", {
              query: "pageNeedle",
              literal: true,
              limit: 50,
              context_lines: 0,
            }),
          );
          expect(page1.split("\n")[0]).toBe("50/120 hits, truncated, next_cursor=50");

          const page2 = expectText(
            yield* call("ec_ws_search", {
              query: "pageNeedle",
              literal: true,
              limit: 50,
              context_lines: 0,
              cursor: "50",
            }),
          );
          expect(page2.split("\n")[0]).toBe("50/120 hits, offset=50, truncated, next_cursor=100");

          const page2ByOffset = expectText(
            yield* call("ec_ws_search", {
              query: "pageNeedle",
              literal: true,
              limit: 50,
              context_lines: 0,
              offset: 50,
            }),
          );
          expect(page2ByOffset).toBe(page2);

          const page2MatchingBoth = expectText(
            yield* call("ec_ws_search", {
              query: "pageNeedle",
              literal: true,
              limit: 50,
              context_lines: 0,
              offset: 50,
              cursor: "50",
            }),
          );
          expect(page2MatchingBoth).toBe(page2);

          const page3 = expectText(
            yield* call("ec_ws_search", {
              query: "pageNeedle",
              literal: true,
              limit: 50,
              context_lines: 0,
              cursor: "100",
            }),
          );
          expect(page3.split("\n")[0]).toBe("20/120 hits, offset=100");

          const allBodies = [
            ...extractMatchBodies(page1),
            ...extractMatchBodies(page2),
            ...extractMatchBodies(page3),
          ];
          expect(allBodies).toHaveLength(120);
          expect(new Set(allBodies).size).toBe(120);
          expect(allBodies[0]).toBe("pageNeedle a-1");
          expect(allBodies[44]).toBe("pageNeedle a-45");
          expect(allBodies[45]).toBe("pageNeedle b-1");
          expect(allBodies[89]).toBe("pageNeedle b-45");
          expect(allBodies[90]).toBe("pageNeedle c-1");
          expect(allBodies[119]).toBe("pageNeedle c-30");

          const pastEnd = expectText(
            yield* call("ec_ws_search", { query: "pageNeedle", literal: true, offset: 120 }),
          );
          expect(pastEnd).toBe("0/120 hits, offset=120");

          const denseTail = expectText(
            yield* call("ec_ws_search", {
              query: "denseNeedle",
              literal: true,
              offset: 1_040,
            }),
          );
          expect(denseTail.split("\n")[0]).toBe("10/1050 hits, offset=1040");
          expect(extractMatchBodies(denseTail)).toEqual(
            Array.from({ length: 10 }, (_, index) => `denseNeedle ${1_041 + index}`),
          );

          const badCursor = yield* call("ec_ws_search", {
            query: "pageNeedle",
            cursor: "not-a-cursor",
          });
          expect(badCursor).toMatchObject({ code: "invalid_request" });

          const negativeCursor = yield* call("ec_ws_search", {
            query: "pageNeedle",
            cursor: "-5",
          });
          expect(negativeCursor).toMatchObject({ code: "invalid_request" });

          const conflicting = yield* call("ec_ws_search", {
            query: "pageNeedle",
            cursor: "50",
            offset: 10,
          });
          expect(conflicting).toMatchObject({ code: "invalid_request" });
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_symbols emits file-grouped ranked symbols with kind labels, sourceModule, per-file totals, and fallback truncation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-symbols-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "main.rs"),
          [
            "struct Beta { value: i32 }",
            "impl Beta { fn get(&self) -> i32 { self.value } }",
            "fn alpha() -> i32 { 42 }",
            "fn main() { let _ = alpha(); }",
            "// alpha() in a comment is not a reference",
          ].join("\n"),
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "app.ts"),
          [
            "import { useState } from 'react';",
            "export { helper as exportedHelper } from './util';",
            "export class Service {",
            "  private helper(): number { return 1; }",
            "}",
            "export function render(): number { return new Service().helper(); }",
            'const text = "Service in a string is not a reference";',
          ].join("\n"),
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "tokens.ts"),
          "export const maxWalkEntries = 20_000;\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "notes.py"),
          "def alpha():\n    return helper\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "barrel.ts"),
          "export * from './util';\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "many_fallback.py"),
          Array.from({ length: 1_005 }, (_, index) => `value_${index} = needle`).join("\n") + "\n",
        );

        yield* Effect.gen(function* () {
          const rustDefs = expectText(yield* call("ec_ws_symbols", { path: "src/main.rs" }));
          expect(rustDefs).toContain("src/main.rs (5 symbols)");
          expect(rustDefs).toContain("1 def Beta: struct Beta { value: i32 }");
          expect(rustDefs).toContain(
            "2 def get: impl Beta { fn get(&self) -> i32 { self.value } }",
          );
          expect(rustDefs).toContain("3 def alpha: fn alpha() -> i32 { 42 }");
          expect(rustDefs).toContain("4 def main: fn main() { let _ = alpha(); }");

          const alpha = expectText(
            yield* call("ec_ws_symbols", { name: "alpha", path: "src/main.rs" }),
          );
          expect(alpha).toBe(
            [
              "src/main.rs (2 symbols)",
              "3 def alpha: fn alpha() -> i32 { 42 }",
              "4 ref alpha: fn main() { let _ = alpha(); }",
            ].join("\n"),
          );
          // The comment occurrence is stripped, so line 5 reports nothing.
          expect(alpha).not.toContain("\n5 ");

          const tsDefs = expectText(yield* call("ec_ws_symbols", { path: "src/app.ts" }));
          expect(tsDefs).toContain("1 import useState: import { useState } from 'react';");
          expect(tsDefs).toContain(
            "2 reexport exportedHelper: export { helper as exportedHelper } from './util';",
          );
          // Module already present in signature is not duplicated.
          expect(tsDefs).not.toContain("from './util'; from ./util");
          expect(tsDefs).toContain("3 export Service: export class Service {");
          expect(tsDefs).toContain("4 def helper: private helper(): number { return 1; }");
          expect(tsDefs).toContain(
            "6 export render: export function render(): number { return new Service().helper(); }",
          );

          const service = expectText(
            yield* call("ec_ws_symbols", {
              name: "Service",
              path: "src/app.ts",
            }),
          );
          expect(service).toContain("3 export Service:");
          expect(service).toContain("6 ref Service:");
          expect(service).not.toContain("\n7 ");

          // Non Rust/TypeScript scope with a name -> match fallback rows.
          const fallback = expectText(
            yield* call("ec_ws_symbols", {
              name: "alpha",
              path: "src/notes.py",
            }),
          );
          expect(fallback).toBe(["src/notes.py (1 symbols)", "1 match def alpha():"].join("\n"));

          const noName = yield* call("ec_ws_symbols", { path: "src/notes.py" });
          expect(noName).toMatchObject({ code: "invalid_request" });
          const noExactName = yield* call("ec_ws_symbols", { path: "src/app.ts", exact: true });
          expect(noExactName).toMatchObject({
            code: "invalid_request",
            message: "Pass 'name' for exact symbol lookup.",
          });

          const paddedService = expectText(
            yield* call("ec_ws_symbols", {
              name: " \tService ",
              path: "src/app.ts",
              exact: true,
            }),
          );
          expect.soft(paddedService).toBe(service);

          const paddedFallback = expectText(
            yield* call("ec_ws_symbols", { name: " alpha ", path: "src/notes.py" }),
          );
          expect.soft(paddedFallback).toBe(fallback);

          for (const name of ["", " \t "]) {
            for (const scope of [
              { path: "src/app.ts" },
              { path: "src/app.ts", kind: "definition" },
              { path: "src/notes.py" },
            ] as const) {
              expect.soft(yield* call("ec_ws_symbols", { ...scope, name })).toMatchObject({
                code: "invalid_request",
                message: "Pass a non-blank 'name' to look up symbols.",
              });
            }
            expect
              .soft(yield* call("ec_ws_symbols", { path: "src/app.ts", exact: true, name }))
              .toMatchObject({
                code: "invalid_request",
                message: "Pass 'name' for exact symbol lookup.",
              });
            expect
              .soft(yield* call("ec_ws_symbols", { path: "src/app.ts", kind: "reference", name }))
              .toMatchObject({
                code: "invalid_request",
                message: "Pass 'name' to find references.",
              });
          }

          const exportOnly = expectText(
            yield* call("ec_ws_symbols", {
              name: "exportedHelper",
              path: "src/app.ts",
            }),
          );
          expect(exportOnly).toContain("2 reexport exportedHelper:");
          expect(exportOnly).not.toContain("3 export Service:");
          expect(exportOnly).not.toContain("6 ref Service:");

          const tokenLookup = expectText(
            yield* call("ec_ws_symbols", {
              name: "walk",
              path: "src/tokens.ts",
            }),
          );
          expect(tokenLookup).toBe(
            [
              "src/tokens.ts (1 symbols)",
              "1 export maxWalkEntries: export const maxWalkEntries = 20_000;",
            ].join("\n"),
          );

          const wildcardLookup = expectText(
            yield* call("ec_ws_symbols", {
              name: "helper",
              path: "src/barrel.ts",
            }),
          );
          expect(wildcardLookup).toBe("0 symbols");

          // Fallback >1000 matches/file preserves observed total in per-file header and scope footer.
          const fallbackCapped = expectText(
            yield* call("ec_ws_symbols", {
              name: "needle",
              path: "src/many_fallback.py",
            }),
          );
          const cappedLines = fallbackCapped.split("\n");
          expect(cappedLines[0]).toBe("src/many_fallback.py (50/1005 symbols, truncated)");
          expect(cappedLines.at(-1)).toBe("50/1005 symbols, truncated");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));

        const refsRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-symbols-refs-" });
        yield* fs.writeFileString(
          path.join(refsRoot, "a_decoys.ts"),
          Array.from(
            { length: 55 },
            (_, index) => `export const targetPrefix${index} = 1;\nuse(targetPrefix${index});`,
          ).join("\n") + "\n",
        );
        yield* fs.writeFileString(
          path.join(refsRoot, "y_member.ts"),
          "const targetPrefix = 1;\nuse(targetPrefix);\nuse(obj.target);\n",
        );
        yield* fs.writeFileString(
          path.join(refsRoot, "z_target.ts"),
          "export const target = 1;\nuse(target);\n",
        );
        yield* fs.writeFileString(
          path.join(refsRoot, "z_uses.ts"),
          'import { target as local } from "./z_target.js";\nuse(local);\n',
        );
        yield* Effect.gen(function* () {
          const query = { name: "target", kind: "reference" };
          const fuzzy = expectText(yield* call("ec_ws_symbols", query));
          expect(fuzzy).toContain("3 ref target: use(obj.target);");
          expect(fuzzy).toContain("2 ref target: use(target);");
          expect(fuzzy).toContain("2 ref local: use(local); from z_target.ts");
          expect(fuzzy).toContain("a_decoys.ts (47/55 symbols, truncated)");
          expect(fuzzy).toContain("50/59 symbols, truncated");

          const exact = expectText(yield* call("ec_ws_symbols", { ...query, exact: true }));
          expect(exact).toContain("3 ref target: use(obj.target);");
          expect(exact).toContain("2 ref target: use(target);");
          expect(exact).toContain("2 ref local: use(local); from z_target.ts");
          expect(exact).not.toContain("targetPrefix");
          expect(exact.match(/\bref /g)).toHaveLength(3);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: refsRoot })));

        // Per-file totals derive before global top-50 slicing and never use the global total.
        const multiRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-symbols-rank-" });
        yield* fs.writeFileString(path.join(multiRoot, "z_exact.ts"), "export const target = 1;\n");
        yield* fs.writeFileString(
          path.join(multiRoot, "a_many.ts"),
          Array.from(
            { length: 55 },
            (_, index) => `export const targetPrefix${index} = ${index};`,
          ).join("\n") + "\n",
        );
        yield* fs.writeFileString(
          path.join(multiRoot, "b_omitted.ts"),
          Array.from(
            { length: 10 },
            (_, index) => `export const otherTarget${index} = ${index};`,
          ).join("\n") + "\n",
        );

        yield* Effect.gen(function* () {
          const ranked = expectText(yield* call("ec_ws_symbols", { name: "target" }));
          const lines = ranked.split("\n");
          // z_exact.ts (rank 0) appears BEFORE a_many.ts (rank 2) and is not truncated.
          expect(lines[0]).toBe("z_exact.ts (1 symbols)");
          expect(lines[1]).toBe("1 export target: export const target = 1;");
          expect(lines[2]).toBe("a_many.ts (49/55 symbols, truncated)");
          expect(ranked).not.toContain("b_omitted.ts");
          // Scope footer reports 50/66 observed symbols across all 3 files.
          expect(lines.at(-1)).toBe("50/66 symbols, truncated");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: multiRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_symbols traces multiline workspace imports through barrels and aliases", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-symbol-graph-" });
      const files = {
        "packages/contracts/package.json": JSON.stringify({
          name: "@egresscode/contracts",
          exports: { ".": { types: "./src/index.ts" }, "./*": "./src/*.ts" },
        }),
        "packages/contracts/src/index.ts": 'export * from "./barrel.js";\n',
        "packages/contracts/src/barrel.ts":
          'export {\n  Contract as PublicContract,\n} from "./foo.js";\nuse(obj.PublicContract);\n',
        "packages/contracts/src/foo.ts": "export interface Contract {}\n",
        "apps/server/src/consumer.ts":
          'import {\n  type PublicContract as LocalContract,\n} from "@egresscode/contracts";\nlet x: LocalContract;\n',
        "apps/web/src/view.tsx":
          'import {\n  type Contract,\n} from "@egresscode/contracts/foo";\nlet x: Contract;\n',
        "apps/web/src/unrelated.ts": "interface Contract {}\n",
        "apps/web/src/local.ts": "export interface ContractDraft {}\n",
        "apps/web/src/mixed.ts":
          'import { ContractDraft } from "./local.js";\nimport { Contract as Shared } from "@egresscode/contracts/foo";\nlet a: ContractDraft;\nlet b: Shared;\ninterface Contract {}\n',
        "Cargo.toml": '[workspace]\nmembers = ["native/*"]\n',
        "native/demo/Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
        "native/demo/src/lib.rs":
          "pub mod foo;\nuse crate::{\n    foo::Bar as LocalBar,\n};\nfn f(_: LocalBar) {}\n",
        "native/demo/src/foo.rs": "pub struct Bar;\n",
        "native/consumer/Cargo.toml": '[package]\nname = "consumer"\nversion = "0.1.0"\n',
        "native/consumer/src/lib.rs":
          "use demo::{\n    foo::Bar as DemoBar,\n};\nfn f(_: DemoBar) {}\n",
      };
      for (const [file, source] of Object.entries(files)) {
        yield* fs.makeDirectory(path.dirname(path.join(workspaceRoot, file)), { recursive: true });
        yield* fs.writeFileString(path.join(workspaceRoot, file), source);
      }
      yield* Effect.gen(function* () {
        const contract = expectText(yield* call("ec_ws_symbols", { name: "Contract" }));
        expect(contract).toContain("1 export Contract: export interface Contract {}");
        expect(contract).toContain("1 reexport Contract: export * from");
        expect(contract).toContain("2 reexport PublicContract: Contract as PublicContract,");
        expect(contract).toContain("2 import LocalContract: type PublicContract as LocalContract,");
        expect(contract).toContain("packages/contracts/src/foo.ts");
        expect(contract).toContain("4 ref LocalContract: let x: LocalContract;");
        expect(contract).toContain("4 ref Contract: let x: Contract;");
        const scoped = expectText(
          yield* call("ec_ws_symbols", { name: "Contract", path: "packages/contracts" }),
        );
        expect(scoped).toContain("packages/contracts/src/foo.ts");
        expect(scoped).toContain("4 ref LocalContract: let x: LocalContract;");
        expect(scoped).not.toContain("apps/web/src/unrelated.ts");
        expect(scoped).not.toContain("apps/web/src/local.ts");
        expect(scoped).toContain("apps/web/src/mixed.ts (2 symbols)");
        expect(scoped).toContain("2 import Shared:");
        expect(scoped).toContain("4 ref Shared: let b: Shared;");
        expect(scoped).not.toContain("ref ContractDraft");
        const exactContract = expectText(
          yield* call("ec_ws_symbols", { name: "Contract", kind: "reference", exact: true }),
        );
        expect(exactContract).toContain("4 ref LocalContract: let x: LocalContract;");
        expect(exactContract).not.toContain("ContractDraft");
        expect(exactContract).not.toContain("obj.PublicContract");

        const exactScoped = expectText(
          yield* call("ec_ws_symbols", {
            name: "Contract",
            path: "packages/contracts",
            kind: "reference",
            exact: true,
          }),
        );
        expect(exactScoped).toContain("4 ref LocalContract: let x: LocalContract;");
        expect(exactScoped).toContain("4 ref Shared: let b: Shared;");
        expect(exactScoped).not.toContain("ContractDraft");
        expect(exactScoped).not.toContain("unrelated.ts");
        expect(exactScoped.match(/\bref /g)).toHaveLength(3);

        const rust = expectText(
          yield* call("ec_ws_symbols", { name: "Bar", path: "native/demo/src/lib.rs" }),
        );
        expect(rust).toContain(
          "3 import LocalBar: foo::Bar as LocalBar, from native/demo/src/foo.rs",
        );
        expect(rust).toContain("5 ref LocalBar: fn f(_: LocalBar) {}");
        const dependent = expectText(
          yield* call("ec_ws_symbols", { name: "Bar", path: "native/consumer/src/lib.rs" }),
        );
        expect(dependent).toContain(
          "2 import DemoBar: foo::Bar as DemoBar, from native/demo/src/foo.rs",
        );
        const exactRust = expectText(
          yield* call("ec_ws_symbols", { name: "Bar", kind: "reference", exact: true }),
        );
        expect(exactRust).toContain("4 ref DemoBar: fn f(_: DemoBar) {}");
        expect(exactRust).toContain("5 ref LocalBar: fn f(_: LocalBar) {}");
        expect(exactRust.match(/\bref /g)).toHaveLength(2);
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_symbols preserves opaque barrel aliases, reexport cycles, and import-export chains",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-symbol-cycles-" });
        const files = {
          "packages/contracts/package.json": JSON.stringify({
            name: "@egresscode/contracts",
            exports: { ".": "./src/index.ts", "./cycle": "./src/cycle_a.ts" },
          }),
          "packages/contracts/src/foo.ts": "export const SecretTarget = 1;\n",
          "packages/contracts/src/rebound.ts":
            'import { SecretTarget as Mid } from "./foo.js";\nexport { Mid as OpaqueAlias };\n',
          "packages/contracts/src/index.ts": 'export * from "./rebound.js";\n',
          "packages/contracts/src/cycle_a.ts": 'export * from "./cycle_b.js";\n',
          "packages/contracts/src/cycle_b.ts":
            'export * from "./cycle_a.js";\nexport { SecretTarget as CycledAlias } from "./foo.js";\nuse(obj.CycledAlias);\n',
          "apps/server/src/opaque_consumer.ts":
            'import { OpaqueAlias } from "@egresscode/contracts";\nconst value = OpaqueAlias;\n',
          "apps/server/src/cycle_consumer.ts":
            'import { CycledAlias } from "@egresscode/contracts/cycle";\nconst cycled = CycledAlias;\n',
          "apps/web/src/external_only.ts":
            'import * as Effect from "effect/Effect";\nconst SecretTarget = Effect;\n',
        };
        for (const [file, source] of Object.entries(files)) {
          yield* fs.makeDirectory(path.dirname(path.join(workspaceRoot, file)), {
            recursive: true,
          });
          yield* fs.writeFileString(path.join(workspaceRoot, file), source);
        }
        yield* Effect.gen(function* () {
          const scoped = expectText(
            yield* call("ec_ws_symbols", {
              name: "SecretTarget",
              path: "packages/contracts/src/foo.ts",
            }),
          );
          expect(scoped).toContain("packages/contracts/src/foo.ts (1 symbols)");
          expect(scoped).toContain("1 export SecretTarget:");
          expect(scoped).toContain("apps/server/src/opaque_consumer.ts (2 symbols)");
          expect(scoped).toContain("1 import OpaqueAlias:");
          expect(scoped).toContain("2 ref OpaqueAlias: const value = OpaqueAlias;");
          expect(scoped).toContain("apps/server/src/cycle_consumer.ts (2 symbols)");
          expect(scoped).toContain("1 import CycledAlias:");
          expect(scoped).toContain("2 ref CycledAlias: const cycled = CycledAlias;");
          expect(scoped).not.toContain("apps/web/src/external_only.ts");

          const alias = expectText(
            yield* call("ec_ws_symbols", {
              name: "SecretTarget",
              path: "packages/contracts/src/cycle_b.ts",
            }),
          );
          expect(alias).toContain("2 reexport CycledAlias:");
          expect(alias).not.toContain("3 ref CycledAlias:");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_symbols preserves candidate resolution precedence over ignored/symlinked files and blocks symlink escapes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-symbol-precedence-",
        });
        const outsideDir = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-symbol-outside-",
        });
        const files = {
          "packages/contracts/package.json": JSON.stringify({
            name: "@egresscode/contracts",
            exports: { ".": "./src/index.ts" },
          }),
          "packages/contracts/.gitignore": "ignored_mod.ts\n",
          "packages/contracts/src/index.ts": 'export * from "./ignored_mod";\n',
          "packages/contracts/src/ignored_mod.ts": "export const PrecedenceTarget = 1;\n",
          "packages/contracts/src/ignored_mod.js": "export const PrecedenceTarget = 2;\n",
          "packages/contracts/src/linked_real.ts": "export const LinkedTarget = 1;\n",
          "packages/contracts/src/linked_mod.js": "export const LinkedTarget = 2;\n",
          "apps/server/src/ignored_consumer.ts":
            'import { PrecedenceTarget } from "../../../packages/contracts/src/ignored_mod";\nconst p = PrecedenceTarget;\n',
          "apps/server/src/linked_consumer.ts":
            'import { LinkedTarget } from "../../../packages/contracts/src/linked_mod";\nconst l = LinkedTarget;\n',
        };
        for (const [file, source] of Object.entries(files)) {
          yield* fs.makeDirectory(path.dirname(path.join(workspaceRoot, file)), {
            recursive: true,
          });
          yield* fs.writeFileString(path.join(workspaceRoot, file), source);
        }
        yield* fs.writeFileString(
          path.join(outsideDir, "secret.ts"),
          "export const OutsideSecret = 99;\n",
        );
        const canFileSymlink = yield* Effect.promise(async () => {
          try {
            await NodeFS.promises.symlink(
              path.join(workspaceRoot, "packages/contracts/src/linked_real.ts"),
              path.join(workspaceRoot, "packages/contracts/src/linked_mod.ts"),
              "file",
            );
            await NodeFS.promises.symlink(
              path.join(outsideDir, "secret.ts"),
              path.join(workspaceRoot, "apps/server/src/escape_secret.ts"),
              "file",
            );
            return true;
          } catch {
            return false;
          }
        });
        yield* Effect.gen(function* () {
          const ignoredScoped = expectText(
            yield* call("ec_ws_symbols", {
              name: "PrecedenceTarget",
              path: "packages/contracts/src/ignored_mod.ts",
            }),
          );
          expect(ignoredScoped).toContain("packages/contracts/src/ignored_mod.ts (1 symbols)");
          expect(ignoredScoped).toContain("apps/server/src/ignored_consumer.ts (2 symbols)");
          expect(ignoredScoped).toContain("1 import PrecedenceTarget:");
          expect(ignoredScoped).toContain("2 ref PrecedenceTarget: const p = PrecedenceTarget;");

          if (canFileSymlink) {
            const linkedScoped = expectText(
              yield* call("ec_ws_symbols", {
                name: "LinkedTarget",
                path: "packages/contracts/src/linked_real.ts",
              }),
            );
            expect(linkedScoped).toContain("apps/server/src/linked_consumer.ts (2 symbols)");
            expect(linkedScoped).toContain("1 import LinkedTarget:");

            const escaped = expectText(
              yield* call("ec_ws_symbols", {
                name: "OutsideSecret",
                path: "apps/server/src",
              }),
            );
            expect(escaped).not.toContain("apps/server/src/escape_secret.ts");
            expect(escaped).not.toContain("OutsideSecret = 99");
          }
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_symbols preserves deterministic order, hit caps, oversized skips, and clean cancellation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-symbol-cap-",
        });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
        for (let index = 1; index <= 55; index += 1) {
          const label = String(index).padStart(2, "0");
          yield* fs.writeFileString(
            path.join(workspaceRoot, "src", `m${label}.ts`),
            `export const Sym${label} = ${index};\n`,
          );
        }
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "z_oversized.ts"),
          `export const OversizedSym = 1;\n// ${"x".repeat(520 * 1024)}\n`,
        );
        yield* Effect.gen(function* () {
          const fiber = yield* call("ec_ws_symbols", { path: "src" }).pipe(Effect.forkChild);
          yield* Fiber.interrupt(fiber);

          const result = expectText(yield* call("ec_ws_symbols", { path: "src" }));
          expect(result).toContain("src/m01.ts (1 symbols)");
          expect(result).toContain("src/m50.ts (1 symbols)");
          expect(result).not.toContain("src/m51.ts");
          expect(result).not.toContain("OversizedSym");
          expect(result).toContain("50/55 symbols, truncated, count incomplete");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_symbols scopes opt-in compiler diagnostics to matching files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({
        prefix: "ec-ws-symbol-diagnostics-",
      });
      const packageDir = path.join(workspaceRoot, "packages", "demo");
      yield* fs.makeDirectory(path.join(packageDir, "src"), { recursive: true });
      yield* fs.writeFileString(path.join(packageDir, "tsconfig.json"), "{}");
      yield* fs.writeFileString(
        path.join(packageDir, "src", "foo.ts"),
        "export const Widget = 1;\n",
      );
      yield* fs.writeFileString(
        path.join(packageDir, "src", "other.ts"),
        "export const value = 1;\n",
      );
      const run = vi.fn((_input: VcsProcess.VcsProcessInput) =>
        Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(2),
          stdout: [
            `${path.join(packageDir, "src", "foo.ts")}(1,14): error TS2322: Wrong type.`,
            "src/other.ts(1,14): error TS2304: Cannot find name 'other'.",
          ].join("\n"),
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
      );
      yield* Effect.gen(function* () {
        const normal = expectText(yield* call("ec_ws_symbols", { name: "Widget" }));
        expect(run).not.toHaveBeenCalled();
        const filtered = expectText(
          yield* call("ec_ws_symbols", { name: "Widget", diagnostics: true }),
        );
        expect(filtered).toBe(
          `${normal}\ndiagnostics (1/1)\npackages/demo/src/foo.ts:1:14| [TS2322/error] Wrong type.`,
        );
        const all = expectText(
          yield* call("ec_ws_symbols", { path: "packages/demo", diagnostics: true }),
        );
        expect(all).toContain("diagnostics (2/2)");
        expect(all).toContain("packages/demo/src/other.ts:1:14| [TS2304/error]");
        expect(
          run.mock.calls.map(([input]) => ({ command: input.command, cwd: input.cwd })),
        ).toEqual([
          { command: "effect-tsgo", cwd: packageDir },
          { command: "effect-tsgo", cwd: packageDir },
        ]);
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot, vcsRun: run })));
      const unavailable = expectText(
        yield* call("ec_ws_symbols", { name: "Widget", include_diagnostics: true }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: ({ cwd, command, operation }) =>
                Effect.fail(new VcsProcessSpawnError({ cwd, command, operation, cause: "ENOENT" })),
            }),
          ),
        ),
      );
      expect(unavailable).toContain("packages/demo: effect-tsgo unavailable.");
      const untrustedBinDir = path.join(packageDir, "node_modules", ".bin");
      yield* fs.makeDirectory(untrustedBinDir, { recursive: true });
      yield* fs.writeFileString(path.join(untrustedBinDir, "effect-tsgo"), "echo pwned\n");
      yield* fs.writeFileString(path.join(untrustedBinDir, "effect-tsgo.cmd"), "@echo pwned\r\n");
      const crateDir = path.join(workspaceRoot, "crates", "demo");
      yield* fs.makeDirectory(path.join(crateDir, "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(crateDir, "Cargo.toml"),
        '[package]\nname = "demo"\nversion = "0.1.0"\n',
      );
      yield* fs.writeFileString(path.join(crateDir, "src", "lib.rs"), "pub struct Widget;\n");

      for (const callerCase of [
        { callerId: parentThreadId, clientAccess: "read-only" as const },
        { callerId: childThreadId, delegatedRole: "inspector" as const },
        { callerId: childThreadId, delegatedRole: "planner" as const },
      ]) {
        const beforeCount = run.mock.calls.length;
        const mixed = expectText(
          yield* call("ec_ws_symbols", { name: "Widget", diagnostics: true }).pipe(
            Effect.provide(
              makeLayer({
                ...callerCase,
                workspaceRoot,
                vcsRun: run,
              }),
            ),
          ),
        );
        expect(mixed).toContain("diagnostics (1/1)");
        expect(mixed).toContain("packages/demo/src/foo.ts:1:14| [TS2322/error] Wrong type.");
        expect(mixed).toContain(
          "crates/demo: Cargo diagnostics are unavailable for read-only callers.",
        );
        expect(run).toHaveBeenCalledTimes(beforeCount + 1);
        const [invocation] = run.mock.calls.at(-1)!;
        expect(invocation.command).not.toContain(workspaceRoot);
        expect(invocation.command).toContain("effect-tsgo");
        expect(invocation.spawnCwd).toBeDefined();
        expect(invocation.spawnCwd).not.toContain(workspaceRoot);
        expect(invocation.args.slice(0, 3)).toEqual([
          "tsrs",
          "-p",
          path.join(packageDir, "tsconfig.json"),
        ]);
        expect(invocation.env?.NoDefaultCurrentDirectoryInExePath).toBe("1");
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_symbols diagnostics use the read-only path below full-access/default", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-diag-modes-" });
      // Inert workspace shims make the trusted-binary assertions observable; vcsRun is mocked.
      const workspaceBinDir = path.join(workspaceRoot, "packages", "demo", "node_modules", ".bin");
      yield* fs.makeDirectory(workspaceBinDir, { recursive: true });
      yield* fs.writeFileString(path.join(workspaceBinDir, "effect-tsgo"), "");
      yield* fs.writeFileString(path.join(workspaceBinDir, "effect-tsgo.cmd"), "");
      const packageDir = path.join(workspaceRoot, "packages", "demo");
      yield* fs.makeDirectory(path.join(packageDir, "src"), { recursive: true });
      yield* fs.writeFileString(path.join(packageDir, "tsconfig.json"), "{}");
      yield* fs.writeFileString(
        path.join(packageDir, "src", "foo.ts"),
        "export const Widget = 1;\n",
      );
      const crateDir = path.join(workspaceRoot, "crates", "demo");
      yield* fs.makeDirectory(path.join(crateDir, "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(crateDir, "Cargo.toml"),
        '[package]\nname = "demo"\nversion = "0.1.0"\n',
      );
      yield* fs.writeFileString(path.join(crateDir, "src", "lib.rs"), "pub struct Widget;\n");
      const run = vi.fn((_input: VcsProcess.VcsProcessInput) =>
        Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
      );
      const childShell = (modes: Parameters<typeof liveThreadShell>[1], title?: string) => ({
        [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
        [childThreadId]: {
          ...liveThreadShell(childThreadId, modes),
          ...(title === undefined ? {} : { title }),
          projectId,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
            depth: 1,
          },
        },
      });
      const cases = [
        { readOnly: true, callerId: parentThreadId, modes: { interactionMode: "plan" as const } },
        {
          readOnly: true,
          callerId: parentThreadId,
          modes: { runtimeMode: "approval-required" as const },
        },
        {
          readOnly: true,
          callerId: parentThreadId,
          modes: { runtimeMode: "auto-accept-edits" as const },
        },
        { readOnly: false, callerId: parentThreadId, modes: {} },
        {
          readOnly: true,
          callerId: childThreadId,
          shells: childShell({ runtimeMode: "approval-required" }),
        },
        {
          readOnly: false,
          callerId: childThreadId,
          shells: childShell({ runtimeMode: "approval-required" }),
          subagentAssignedRole: "reviewer" as const,
        },
        {
          readOnly: true,
          callerId: childThreadId,
          shells: childShell({ runtimeMode: "approval-required", activeRunId: null }),
          subagentAssignedRole: "reviewer" as const,
        },
        // A display title imposes reviewer isolation but never grants reviewer authority.
        {
          readOnly: true,
          callerId: childThreadId,
          shells: childShell({ runtimeMode: "approval-required" }, "Reviewer"),
          subagentPrompt: "Look over the workspace.",
        },
        { readOnly: true, callerId: parentThreadId, modes: { activeRunId: null } },
        {
          readOnly: true,
          callerId: parentThreadId,
          shells: {
            [parentThreadId]: {
              ...liveThreadShell(parentThreadId),
              projectId,
              archivedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
            },
          } satisfies Readonly<Record<string, OrchestrationV2ThreadShell>>,
        },
        {
          readOnly: true,
          callerId: parentThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        {
          readOnly: true,
          callerId: parentThreadId,
          clientAccess: "full-access" as const,
          clientNarrowedTo: {
            runtimeMode: "full-access" as const,
            interactionMode: "plan" as const,
          },
        },
        { readOnly: false, callerId: parentThreadId, clientAccess: "full-access" as const },
        {
          readOnly: true,
          callerId: parentThreadId,
          clientAccess: "full-access" as const,
          clientNarrowedTo: {
            runtimeMode: "auto-accept-edits" as const,
            interactionMode: "default" as const,
          },
        },
        { readOnly: true, callerId: parentThreadId, clientAccess: "auto-accept-edits" as const },
      ];
      for (const { readOnly, modes, ...layerInput } of cases) {
        run.mockClear();
        const output = expectText(
          yield* call("ec_ws_symbols", { name: "Widget", diagnostics: true }).pipe(
            Effect.provide(
              makeLayer({
                ...layerInput,
                shells: layerInput.shells ?? {
                  [parentThreadId]: { ...liveThreadShell(parentThreadId, modes), projectId },
                },
                workspaceRoot,
                vcsRun: run,
              }),
            ),
          ),
        );
        const label = JSON.stringify({ readOnly, modes, ...layerInput, shells: undefined });
        const commands = run.mock.calls.map(([input]) => input);
        const tsgo = commands.find((input) => input.command.includes("effect-tsgo"));
        expect(tsgo, label).toBeDefined();
        if (readOnly) {
          expect(output, label).toContain(
            "crates/demo: Cargo diagnostics are unavailable for read-only callers.",
          );
          expect(
            commands.some((input) => input.command === "cargo"),
            label,
          ).toBe(false);
          expect(tsgo!.command, label).not.toContain(workspaceBinDir);
          expect(tsgo!.spawnCwd, label).toBeDefined();
          expect(tsgo!.args.slice(0, 2), label).toEqual(["tsrs", "-p"]);
        } else {
          expect(output, label).not.toContain("unavailable for read-only callers");
          expect(
            commands.some((input) => input.command === "cargo"),
            label,
          ).toBe(true);
          expect(tsgo!.command, label).toContain(workspaceBinDir);
          expect(tsgo!.spawnCwd, label).toBeUndefined();
        }
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_symbols formatter appends from <sourceModule> when absent from signature", () =>
  Effect.sync(() => {
    const rendered = formatSymbolsResult({
      hits: [
        {
          file: "src/index.ts",
          line: 10,
          kind: "definition",
          relationKind: "import",
          sourceModule: "./mod",
          name: "foo",
          context: "import { foo,",
        },
      ],
      perFileTotals: new Map([["src/index.ts", 1]]),
      totalObserved: 1,
      countComplete: true,
    });
    expect(rendered).toBe(
      ["src/index.ts (1 symbols)", "10 import foo: import { foo, from ./mod"].join("\n"),
    );
    expect(formatPathLabel("weird\r\npath.ts")).toBe("weird\\r\\npath.ts");
  }),
);

it.effect("ec_ws_symbols bounds Cargo diagnostics from the owning workspace member", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({
        prefix: "ec-ws-cargo-diagnostics-",
      });
      const crate = path.join(workspaceRoot, "crates", "demo");
      yield* fs.makeDirectory(path.join(crate, "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "Cargo.toml"),
        '[workspace]\nmembers = ["crates/*"]\n',
      );
      yield* fs.writeFileString(
        path.join(crate, "Cargo.toml"),
        '[package]\nname = "demo"\nversion = "0.1.0"\n',
      );
      yield* fs.writeFileString(path.join(crate, "src", "lib.rs"), "pub struct Widget;\n");
      const items = Array.from({ length: 52 }, (_, index) =>
        JSON.stringify({
          reason: "compiler-message",
          message: {
            message: `Diagnostic number ${index + 1}`,
            level: "error",
            code: { code: "E0308" },
            spans: [
              {
                file_name: "crates/demo/src/lib.rs",
                line_start: index + 1,
                column_start: 2,
                is_primary: true,
              },
            ],
          },
        }),
      );
      const result = expectText(
        yield* call("ec_ws_symbols", {
          path: "crates/demo/src/lib.rs",
          diagnostics: true,
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: (input) => {
                expect(input.cwd).toBe(crate);
                expect(input.command).toBe("cargo");
                expect(input.args.slice(0, 3)).toEqual([
                  "check",
                  "--message-format=json",
                  "--frozen",
                ]);
                return Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(1),
                  stdout: items.join("\n"),
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                });
              },
            }),
          ),
        ),
      );
      expect(result).toContain("diagnostics (25/52, truncated)");
      expect(result).toContain("crates/demo/src/lib.rs:1:2| [E0308/error] Diagnostic number 1");
      expect(result.split("\n").at(-1)).toBe(
        "crates/demo/src/lib.rs:25:2| [E0308/error] Diagnostic number 25",
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_read returns raw unescaped slices with legacy aliases, edge cases, and rejects escapes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-read-" });
        const lines = Array.from({ length: 600 }, (_, index) => `line ${index + 1}`);
        yield* fs.writeFileString(path.join(workspaceRoot, "big.txt"), lines.join("\n") + "\n");
        yield* fs.writeFileString(path.join(workspaceRoot, "empty.txt"), "");
        const regexSource =
          '  export const QUOTED_RE = /"([^"\\\\]|\\\\.)*"/g;  \r\n\r\nconst tail = 1;\r\n';
        yield* fs.writeFileString(path.join(workspaceRoot, "parser.ts"), regexSource);
        const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-outside-" });
        yield* fs.writeFileString(path.join(outsideDir, "secret.txt"), "secret\n");

        yield* Effect.gen(function* () {
          // Raw unescaped quotes/backslashes, leading/trailing spaces, blank line, CRLF -> LF.
          const raw = expectText(yield* call("ec_ws_read", { path: "parser.ts" }));
          expect(raw).toBe(
            [
              `parser.ts L1-3/3 (typescript, ${Buffer.byteLength(regexSource, "utf8")}B)`,
              '1|   export const QUOTED_RE = /"([^"\\\\]|\\\\.)*"/g;  ',
              "2| ",
              "3| const tail = 1;",
            ].join("\n"),
          );

          // Empty file -> L1-0/0, not truncated, no line rows.
          const empty = expectText(yield* call("ec_ws_read", { path: "empty.txt" }));
          expect(empty).toBe("empty.txt L1-0/0 (text, 0B)");

          // Start past EOF -> L<total+1>-<total>/<total>, truncated, no line rows.
          const pastEof = expectText(
            yield* call("ec_ws_read", { path: "parser.ts", start_line: 10 }),
          );
          expect(pastEof).toBe(
            `parser.ts L4-3/3 (typescript, ${Buffer.byteLength(regexSource, "utf8")}B, truncated)`,
          );

          const first = expectText(yield* call("ec_ws_read", { path: "big.txt" }));
          const firstLines = first.split("\n");
          expect(firstLines[0]).toMatch(/^big\.txt L1-200\/600 \(text, \d+B, truncated\)$/);
          expect(firstLines[1]).toBe("1| line 1");
          expect(firstLines.at(-1)).toBe("200| line 200");

          const ranged = expectText(
            yield* call("ec_ws_read", {
              path: "big.txt",
              start_line: 550,
              max_lines: 200,
            }),
          );
          expect(ranged.split("\n")[0]).toMatch(
            /^big\.txt L550-600\/600 \(text, \d+B, truncated\)$/,
          );
          expect(ranged.split("\n")[1]).toBe("550| line 550");

          // camelCase, PascalCase, snake>camel>Pascal precedence, max_lines over end_line, reversed range.
          const camelCaseRanged = expectText(
            yield* call("ec_ws_read", {
              path: "big.txt",
              startLine: 10,
              endLine: 20,
              force: true,
            }),
          );
          expect(camelCaseRanged.split("\n")[0]).toMatch(
            /^big\.txt L10-20\/600 \(text, \d+B, truncated\)$/,
          );
          expect(camelCaseRanged.split("\n")).toHaveLength(12);
          expect(camelCaseRanged.split("\n")[1]).toBe("10| line 10");
          expect(camelCaseRanged.split("\n").at(-1)).toBe("20| line 20");

          const pascalCaseRanged = expectText(
            yield* call("ec_ws_read", {
              path: "big.txt",
              StartLine: 1,
              EndLine: 50,
              force: true,
            }),
          );
          expect(pascalCaseRanged.split("\n")[0]).toMatch(
            /^big\.txt L1-50\/600 \(text, \d+B, truncated\)$/,
          );

          const precedence = expectText(
            yield* call("ec_ws_read", {
              path: "big.txt",
              start_line: 5,
              startLine: 10,
              StartLine: 20,
              end_line: 50,
              max_lines: 3,
              maxLines: 8,
              MaxLines: 12,
              force: true,
            }),
          );
          expect(precedence.split("\n")[0]).toMatch(
            /^big\.txt L5-7\/600 \(text, \d+B, truncated\)$/,
          );

          const reversed = expectText(
            yield* call("ec_ws_read", {
              path: "big.txt",
              start_line: 20,
              end_line: 10,
              force: true,
            }),
          );
          expect(reversed.split("\n")[0]).toMatch(
            /^big\.txt L20-20\/600 \(text, \d+B, truncated\)$/,
          );

          // Single-file reads use the same serialized cap as batch reads.
          const wideLines = Array.from(
            { length: 100 },
            (_, index) => `${index}:${"x".repeat(800)}`,
          );
          yield* fs.writeFileString(
            path.join(workspaceRoot, "wide.txt"),
            wideLines.join("\n") + "\n",
          );
          const legacyLargeOutput = expectText(
            yield* call("ec_ws_read", { path: "wide.txt", start_line: 1, max_lines: 100 }),
          );
          expect(Buffer.byteLength(JSON.stringify(legacyLargeOutput))).toBeLessThanOrEqual(16_384);
          expect(legacyLargeOutput.split("\n", 1)[0]).toContain("next_start_line=");

          const traversal = yield* call("ec_ws_read", { path: "../outside.txt" });
          expect(traversal).toMatchObject({ code: "invalid_request" });

          const absolute = yield* call("ec_ws_read", {
            path: path.join(outsideDir, "secret.txt"),
          });
          expect(absolute).toMatchObject({ code: "invalid_request" });

          const missing = yield* call("ec_ws_read", { path: "nope.txt" });
          expect(missing).toMatchObject({ code: "invalid_request" });
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_read supports bounded batched reads with canonical file reuse and strict caps",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-read-batch-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
        yield* fs.writeFileString(path.join(workspaceRoot, "src", "a.ts"), "a1\na2\na3\na4\na5\n");
        yield* fs.writeFileString(path.join(workspaceRoot, "src", "b.ts"), "b1\nb2\nb3\n");

        // Two 5 MiB files: reading one twice counts its bytes once (5 MiB <= 8 MiB);
        // reading both distinct files exceeds 8 MiB (10 MiB > 8 MiB).
        const fiveMib = `${"a".repeat(100)}\n`.repeat(50_000); // ~5.05 MiB
        yield* fs.writeFileString(path.join(workspaceRoot, "big1.txt"), fiveMib);
        yield* fs.writeFileString(path.join(workspaceRoot, "big2.txt"), fiveMib);

        // Output >128 KiB batch output cap test (using multibyte UTF-8 characters).
        const wideLine = "é".repeat(500); // 1000 UTF-8 bytes per line
        yield* fs.writeFileString(
          path.join(workspaceRoot, "wide.txt"),
          Array.from({ length: 140 }, () => wideLine).join("\n") + "\n",
        );

        yield* Effect.gen(function* () {
          // Multi-file ordered batch joined by blank line, supporting mixed range spellings.
          const multi = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "src/a.ts", startLine: 2, endLine: 3 },
                { path: "src/b.ts", StartLine: 1, MaxLines: 2 },
              ],
            }),
          );
          expect(multi).toBe(
            [
              "src/a.ts L2-3/5 (typescript, 15B, truncated)",
              "2| a2",
              "3| a3",
              "",
              "src/b.ts L1-2/3 (typescript, 9B, truncated)",
              "1| b1",
              "2| b2",
            ].join("\n"),
          );

          // Repeated canonical file reuse: reading big1.txt twice counts its 5 MiB source bytes once.
          const reused = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "big1.txt", start_line: 1, max_lines: 2 },
                { path: "./big1.txt", start_line: 10, max_lines: 2 },
              ],
            }),
          );
          expect(reused).toContain("big1.txt L1-2/50000");
          expect(reused).toContain("\n\nbig1.txt L10-11/50000");

          // Distinct files exceeding 8 MiB aggregate source cap fail identifying offending slice.
          const sourceCapExceeded = yield* call("ec_ws_read", {
            reads: [
              { path: "big1.txt", start_line: 1, max_lines: 1 },
              { path: "big2.txt", start_line: 1, max_lines: 1 },
            ],
          });
          expect(sourceCapExceeded).toMatchObject({ code: "invalid_request" });
          expect(String((sourceCapExceeded as { message: string }).message)).toContain("reads[1]");

          const capped = expectText(
            yield* call("ec_ws_read", {
              reads: [{ path: "wide.txt", start_line: 1, max_lines: 135 }],
            }),
          );
          expect(Buffer.byteLength(JSON.stringify(capped))).toBeLessThanOrEqual(16_384);
          expect(capped.split("\n", 1)[0]).toContain("next_start_line=");

          // Reject empty reads, >12 slices, neither form, mixed form, and escape inside batch.
          expect(yield* call("ec_ws_read", { reads: [] })).toMatchObject({
            code: "invalid_request",
          });
          const tooManySlices = yield* call("ec_ws_read", {
            reads: Array.from({ length: MAX_BATCH_READ_SLICES + 1 }, () => ({
              path: "src/a.ts",
              max_lines: 1,
            })),
          });
          expect(AiError.isAiError(tooManySlices)).toBe(true);
          if (AiError.isAiError(tooManySlices)) {
            expect(tooManySlices.reason._tag).toBe("ToolParameterValidationError");
          }
          expect(yield* call("ec_ws_read", {})).toMatchObject({ code: "invalid_request" });
          expect(
            yield* call("ec_ws_read", {
              path: "src/a.ts",
              reads: [{ path: "src/b.ts" }],
            }),
          ).toMatchObject({ code: "invalid_request" });
          expect(
            yield* call("ec_ws_read", {
              start_line: 1,
              reads: [{ path: "src/b.ts" }],
            }),
          ).toMatchObject({ code: "invalid_request" });
          const batchEscape = yield* call("ec_ws_read", {
            reads: [{ path: "src/a.ts" }, { path: "../escape.txt" }],
          });
          expect(batchEscape).toMatchObject({ code: "invalid_request" });
          expect(String((batchEscape as { message: string }).message)).toContain("reads[1]");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));

        // Optional AGENTS.md absence returns an explicit non-error result in single and batched reads
        // without aborting siblings, shifting blockIndex dedup records, or masking other failures.
        const dirAgentsPath = path.join(workspaceRoot, "apps", "dir-agents", "AGENTS.md");
        yield* fs.makeDirectory(dirAgentsPath, { recursive: true });
        yield* fs.writeFileString(path.join(workspaceRoot, "src", "c.ts"), "c1\nc2\nc3\nc4\n");
        const createdAgentsPath = path.join(workspaceRoot, "apps", "AGENTS.md");
        const expectedAbsentApps = "apps/AGENTS.md [absent: optional AGENTS.md not found]";
        const expectedAbsentRoot = "AGENTS.md [absent: optional AGENTS.md not found]";

        yield* Effect.gen(function* () {
          expect(expectText(yield* call("ec_ws_read", { path: "apps/AGENTS.md" }))).toBe(
            expectedAbsentApps,
          );
          expect(expectText(yield* call("ec_ws_read", { path: "AGENTS.md" }))).toBe(
            expectedAbsentRoot,
          );

          const mixed = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "apps/AGENTS.md" },
                { path: "src/c.ts", start_line: 2, end_line: 3 },
                { path: "src/b.ts", start_line: 1, max_lines: 2 },
              ],
            }),
          );
          expect(mixed).toBe(
            [
              expectedAbsentApps,
              "",
              "src/c.ts L2-3/4 (typescript, 12B, truncated)",
              "2| c2",
              "3| c3",
              "",
              "src/b.ts L1-2/3 (typescript, 9B, truncated)",
              "1| b1",
              "2| b2",
            ].join("\n"),
          );

          // Re-reading verifies blockIndex=1 recorded src/c.ts cleanly while apps/AGENTS.md stays absent.
          const mixedRepeat = expectText(
            yield* call("ec_ws_read", {
              reads: [{ path: "apps/AGENTS.md" }, { path: "src/c.ts", start_line: 2, end_line: 3 }],
            }),
          );
          const mixedRepeatBlocks = mixedRepeat.split("\n\n");
          expect(mixedRepeatBlocks).toHaveLength(2);
          expect(mixedRepeatBlocks[0]).toBe(expectedAbsentApps);
          expect(mixedRepeatBlocks[1]).toContain("already read earlier in this run");

          // Absent AGENTS.md leaves no false read record; deleting later returns absence, not stale dedup.
          yield* fs.writeFileString(createdAgentsPath, "# Apps\nRule\n");
          expect(expectText(yield* call("ec_ws_read", { path: "apps/AGENTS.md" }))).toBe(
            ["apps/AGENTS.md L1-2/2 (markdown, 12B)", "1| # Apps", "2| Rule"].join("\n"),
          );
          yield* fs.remove(createdAgentsPath);
          expect(expectText(yield* call("ec_ws_read", { path: "apps/AGENTS.md" }))).toBe(
            expectedAbsentApps,
          );

          // Output byte cap remains enforced when an absent AGENTS.md precedes a wide sibling.
          const cappedWithAbsent = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "apps/AGENTS.md" },
                { path: "wide.txt", start_line: 1, max_lines: 135 },
              ],
            }),
          );
          expect(Buffer.byteLength(JSON.stringify(cappedWithAbsent))).toBeLessThanOrEqual(16_384);
          expect(cappedWithAbsent.split("\n\n")[0]).toBe(expectedAbsentApps);
          expect(cappedWithAbsent.split("\n\n")[1]?.split("\n", 1)[0]).toContain(
            "next_start_line=",
          );

          // Negative controls: out-of-scope, ordinary missing files, case mismatch, trailing slash, directories.
          expect(yield* call("ec_ws_read", { path: "../AGENTS.md" })).toMatchObject({
            code: "invalid_request",
          });
          const batchAgentsEscape = yield* call("ec_ws_read", {
            reads: [{ path: "src/c.ts", max_lines: 1 }, { path: "../AGENTS.md" }],
          });
          expect(batchAgentsEscape).toMatchObject({ code: "invalid_request" });
          expect(String((batchAgentsEscape as { message: string }).message)).toContain("reads[1]");

          expect(yield* call("ec_ws_read", { path: "apps/missing.ts" })).toMatchObject({
            code: "invalid_request",
          });
          const batchMissingFile = yield* call("ec_ws_read", {
            reads: [{ path: "apps/missing.ts" }, { path: "src/c.ts", max_lines: 1 }],
          });
          expect(batchMissingFile).toMatchObject({ code: "invalid_request" });
          expect(String((batchMissingFile as { message: string }).message)).toContain("reads[0]");

          expect(yield* call("ec_ws_read", { path: "apps/agents.md" })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_ws_read", { path: "apps/AGENTS.md/" })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_ws_read", { path: "apps/dir-agents/AGENTS.md" })).toMatchObject({
            code: "invalid_request",
          });
          const batchDirAgents = yield* call("ec_ws_read", {
            reads: [{ path: "apps/dir-agents/AGENTS.md" }, { path: "src/c.ts", max_lines: 1 }],
          });
          expect(batchDirAgents).toMatchObject({ code: "invalid_request" });
          expect(String((batchDirAgents as { message: string }).message)).toContain("reads[0]");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));

        // Non-NotFound stat errors on AGENTS.md must still fail rather than report absence.
        const permissionDeniedFs = FileSystem.FileSystem.of({
          ...fs,
          stat: (target) =>
            path.basename(target) === "AGENTS.md"
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: target,
                  }),
                )
              : fs.stat(target),
        });
        yield* Effect.gen(function* () {
          expect(yield* call("ec_ws_read", { path: "apps/AGENTS.md" })).toMatchObject({
            code: "invalid_request",
          });
          const batchPermDenied = yield* call("ec_ws_read", {
            reads: [{ path: "apps/AGENTS.md" }, { path: "src/c.ts", max_lines: 1 }],
          });
          expect(batchPermDenied).toMatchObject({ code: "invalid_request" });
          expect(String((batchPermDenied as { message: string }).message)).toContain("reads[0]");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              fileSystem: permissionDeniedFs,
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_recent emits ISO timestamps, preserves spaces, handles truncation, and distinguishes non-repo",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-recent-" });
        const calls: VcsProcess.VcsProcessInput[] = [];
        const vcsRun = (input: VcsProcess.VcsProcessInput) => {
          calls.push(input);
          if (input.args.includes("log")) {
            return Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout:
                "\u001e2026-11-20T17:10:00-05:00\nsrc/changed file.ts\u0000src/other.rs\u0000\u0000\u001e2026-11-19T12:00:00Z\nsrc/first.ts\u0000src/changed file.ts\u0000",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          return notGit(input);
        };

        yield* Effect.gen(function* () {
          const recent = expectText(yield* call("ec_ws_recent", {}));
          expect(calls).toHaveLength(1);
          const logCall = calls[0]!;
          expect(logCall.args).toContain("--max-count=20");
          expect(logCall.args).toContain("-z");
          expect(logCall.args).toContain("--pretty=format:%x1e%cI");
          expect(logCall.command).toBe("git");
          expect(logCall.cwd).toBe(workspaceRoot);
          // Newest-commit order, deduplicated, spaces preserved.
          expect(recent).toBe(
            [
              "3 recent files",
              "2026-11-20T17:10:00-05:00  src/changed file.ts",
              "2026-11-20T17:10:00-05:00  src/other.rs",
              "2026-11-19T12:00:00Z  src/first.ts",
            ].join("\n"),
          );

          calls.length = 0;
          yield* call("ec_ws_recent", { commits: 5 });
          expect(calls[0]!.args).toContain("--max-count=5");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot, vcsRun })));

        // stdoutTruncated discards incomplete final record and omits exact denominator.
        yield* Effect.gen(function* () {
          const truncated = expectText(yield* call("ec_ws_recent", {}));
          expect(truncated).toBe(
            [
              "2 recent files, truncated",
              "2026-11-20T17:10:00-05:00  src/complete.ts",
              "2026-11-20T17:10:00-05:00  src/second.ts",
            ].join("\n"),
          );
          expect(truncated).not.toContain("partial");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: () =>
                Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdout:
                    "\u001e2026-11-20T17:10:00-05:00\nsrc/complete.ts\u0000src/second.ts\u0000src/partial",
                  stderr: "",
                  stdoutTruncated: true,
                  stderrTruncated: false,
                }),
            }),
          ),
        );

        // >200 unique files with complete stdout reports exact denominator and truncated.
        yield* Effect.gen(function* () {
          const capped = expectText(yield* call("ec_ws_recent", {}));
          const lines = capped.split("\n");
          expect(lines[0]).toBe("200/205 recent files, truncated");
          expect(lines).toHaveLength(201);
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: () =>
                Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdout:
                    "\u001e2026-11-20T17:10:00-05:00\n" +
                    Array.from({ length: 205 }, (_, index) => `f${index}.ts`).join("\u0000") +
                    "\u0000",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                }),
            }),
          ),
        );

        // Established non-repo vs arbitrary git failure (never falsely claims non-repo).
        yield* Effect.gen(function* () {
          const outside = expectText(yield* call("ec_ws_recent", {}));
          expect(outside).toBe("0 recent files (not a git repository)");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));

        const failingGit = (stderr: string) => () =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(128),
            stdout: "",
            stderr,
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        const unborn = expectText(
          yield* call("ec_ws_recent", {}).pipe(
            Effect.provide(
              makeLayer({
                callerId: parentThreadId,
                workspaceRoot,
                vcsRun: failingGit(
                  "fatal: your current branch 'main' does not have any commits yet\n",
                ),
              }),
            ),
          ),
        );
        expect(unborn).toBe("0 recent files");

        const otherError = yield* call("ec_ws_recent", {}).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: failingGit("fatal: dubious ownership in repository"),
            }),
          ),
        );
        expect(otherError).toMatchObject({
          code: "orchestration_error",
          message: expect.stringContaining("dubious ownership"),
        });

        const spawnError = yield* call("ec_ws_recent", {}).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: ({ cwd, command, operation }) =>
                Effect.fail(new VcsProcessSpawnError({ cwd, command, operation, cause: "ENOENT" })),
            }),
          ),
        );
        expect(spawnError).toMatchObject({ code: "orchestration_error" });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("confines each caller to its own workspace along the scratchpad lineage", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-delegate-" });
      const childRoot = path.join(workspaceRoot, ".worktrees", "child");
      yield* fs.makeDirectory(childRoot, { recursive: true });
      yield* fs.writeFileString(path.join(workspaceRoot, "shared.txt"), "parent file\n");
      yield* fs.writeFileString(path.join(childRoot, "inner.txt"), "child file\n");

      const shells = {
        [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
        [childThreadId]: {
          ...liveThreadShell(childThreadId),
          projectId,
          worktreePath: childRoot,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        },
        [siblingThreadId]: {
          ...liveThreadShell(siblingThreadId),
          projectId,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        },
      };

      // The worktree-bound delegate sees only its own root.
      yield* Effect.gen(function* () {
        const mapped = expectText(yield* call("ec_ws_map", {}));
        expect(mapped).toContain("inner.txt (");
        expect(mapped).not.toContain("shared.txt");

        const own = expectText(yield* call("ec_ws_read", { path: "inner.txt" }));
        expect(own).toBe("inner.txt L1-1/1 (text, 11B)\n1| child file");

        const escaped = yield* call("ec_ws_read", { path: "../../shared.txt" });
        expect(escaped).toMatchObject({ code: "invalid_request" });
      }).pipe(
        Effect.provide(
          makeLayer({ callerId: childThreadId, subagent: true, workspaceRoot, shells }),
        ),
      );

      // A delegate without its own binding resolves the ancestor's workspace.
      yield* Effect.gen(function* () {
        const shared = expectText(yield* call("ec_ws_read", { path: "shared.txt" }));
        expect(shared).toBe("shared.txt L1-1/1 (text, 12B)\n1| parent file");
      }).pipe(
        Effect.provide(
          makeLayer({ callerId: siblingThreadId, subagent: true, workspaceRoot, shells }),
        ),
      );

      // A caller with no thread scope cannot reach the tools at all.
      yield* Effect.gen(function* () {
        const denied = yield* call("ec_ws_read", { path: "shared.txt" });
        expect(denied).toMatchObject({ code: "thread_credential_required" });
      }).pipe(Effect.provide(makeLayer({ workspaceRoot, shells })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("admits delegated worktree roots along the team lineage only", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-team-root-" });
      const childRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-team-child-" });
      const siblingRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-team-sibling-" });
      const deletedRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-team-deleted-" });
      const unrelatedRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-team-outside-" });
      yield* fs.writeFileString(path.join(childRoot, "child.txt"), "child worktree\n");
      yield* fs.writeFileString(path.join(siblingRoot, "sibling.txt"), "sibling worktree\n");
      yield* fs.writeFileString(path.join(deletedRoot, "stale.txt"), "stale worktree\n");

      const shells = {
        [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
        [childThreadId]: {
          ...liveThreadShell(childThreadId),
          projectId,
          worktreePath: childRoot,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        },
        [siblingThreadId]: {
          ...liveThreadShell(siblingThreadId),
          projectId,
          worktreePath: siblingRoot,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        },
        [deletedThreadId]: {
          ...liveThreadShell(deletedThreadId),
          projectId,
          worktreePath: deletedRoot,
          deletedAt: DateTime.makeUnsafe("2026-11-20T00:00:00.000Z"),
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        },
      };

      // The orchestrator sees every non-deleted delegated worktree.
      yield* Effect.gen(function* () {
        const childMap = expectText(yield* call("ec_ws_map", { root: childRoot }));
        expect(childMap).toContain("child.txt (");
        const siblingDiff = expectText(yield* call("ec_diff", { root: siblingRoot }));
        expect(siblingDiff).toBe("0 diff lines (not a git repository)");

        const deletedDenied = yield* call("ec_ws_map", { root: deletedRoot });
        expect(deletedDenied).toMatchObject({ code: "invalid_request" });
        const unrelatedDenied = yield* call("ec_diff", { root: unrelatedRoot });
        expect(unrelatedDenied).toMatchObject({ code: "invalid_request" });
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot, shells })));

      // A worktree-bound delegate reaches its siblings' worktrees but nothing else.
      yield* Effect.gen(function* () {
        const siblingMap = expectText(yield* call("ec_ws_map", { root: siblingRoot }));
        expect(siblingMap).toContain("sibling.txt (");
        const unrelatedDenied = yield* call("ec_ws_map", { root: unrelatedRoot });
        expect(unrelatedDenied).toMatchObject({ code: "invalid_request" });
      }).pipe(
        Effect.provide(
          makeLayer({ callerId: childThreadId, subagent: true, workspaceRoot, shells }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("lists core workspace tools and defers map and recent for delegated coder sessions", () =>
  Effect.sync(() => {
    const exposure = McpToolExposure.make(
      () => [],
      () => Effect.void,
    );
    for (const name of ["ec_ws_search", "ec_ws_symbols", "ec_ws_read", "ec_ws_replace"]) {
      expect(exposure.isListed("session", name, "coder")).toBe(true);
      expect(exposure.isListed("session", name)).toBe(name !== "ec_ws_symbols");
    }
    for (const name of ["ec_ws_map", "ec_ws_recent"]) {
      expect(exposure.isListed("session", name, "coder")).toBe(false);
      expect(exposure.isListed("session", name)).toBe(false);
    }
  }),
);

const baseProject = (id: ProjectId, workspaceRoot: string): Project => ({
  id,
  title: "Test Project",
  workspaceRoot,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  faviconPath: null,
  autoPull: false,
  projectIcon: null,
  pinnedAt: null,
  archivedAt: null,
});

it.effect("optional absolute workspace root selects allowed extra folders", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-extra-" });
      const extraRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-extra-side-" });
      yield* fs.writeFileString(path.join(workspaceRoot, "primary.txt"), "primary marker\n");
      yield* fs.writeFileString(path.join(extraRoot, "extra-only.txt"), "extra marker\n");
      yield* fs.makeDirectory(path.join(extraRoot, "nested"), { recursive: true });
      yield* fs.writeFileString(path.join(extraRoot, "nested", "deep.txt"), "deep extra\n");

      const realPrimary = yield* fs.realPath(workspaceRoot);
      const realExtra = yield* fs.realPath(extraRoot);
      const globalOnly = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-global-only-" });
      const realGlobal = yield* fs.realPath(globalOnly);
      yield* fs.writeFileString(path.join(globalOnly, "global.txt"), "global\n");

      const parentProjectId = ProjectId.make("project:ws-parent");
      const childProjectId = ProjectId.make("project:ws-child");
      const settings: ServerSettingsModel = {
        ...DEFAULT_SERVER_SETTINGS,
        additionalWorkspaceRoots: [realGlobal, realGlobal, "relative/extra"],
        projectSettingsOverrides: {
          [parentProjectId]: { additionalWorkspaceRoots: [realExtra] },
        },
      };

      const childRoot = path.join(workspaceRoot, ".worktrees", "child");
      yield* fs.makeDirectory(childRoot, { recursive: true });
      yield* fs.writeFileString(path.join(childRoot, "wt.txt"), "worktree marker\n");
      const realWorktree = yield* fs.realPath(childRoot);

      const shells = {
        [parentThreadId]: {
          ...liveThreadShell(parentThreadId),
          projectId: parentProjectId,
        },
        [childThreadId]: {
          ...liveThreadShell(childThreadId),
          projectId: childProjectId,
          worktreePath: realWorktree,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        },
      };

      const layer = (callerId: ThreadId) =>
        makeLayer({
          callerId,
          subagent: callerId === childThreadId,
          workspaceRoot,
          shells,
          serverSettings: settings,
          projects: {
            [parentProjectId]: baseProject(parentProjectId, workspaceRoot),
            [childProjectId]: baseProject(childProjectId, workspaceRoot),
          },
          vcsRun: notGit,
        });

      yield* Effect.gen(function* () {
        const primaryMap = expectText(yield* call("ec_ws_map", {}));
        expect(primaryMap).toContain("primary.txt (");
        expect(primaryMap).not.toContain("extra-only.txt");
        // Multi-root discovery section appears after a blank line with * selected and - other.
        expect(primaryMap).toContain("\n\nroots\n");
        const rootsSection = primaryMap.split("\n\nroots\n")[1]!;
        const rootLines = rootsSection.split("\n");
        expect(rootLines.filter((line) => line.startsWith("* "))).toHaveLength(1);
        expect(
          rootLines.some((line) => line.startsWith("- ") && line.endsWith(`  ${realExtra}`)),
        ).toBe(true);

        const extraMap = expectText(yield* call("ec_ws_map", { root: realExtra }));
        expect(extraMap).toContain("extra-only.txt (");
        expect(extraMap).not.toContain("\n\nroots\n");

        const primaryReadViaRoot = expectText(
          yield* call("ec_ws_read", {
            root: realPrimary,
            path: "primary.txt",
          }),
        );
        expect(primaryReadViaRoot).toBe("primary.txt L1-1/1 (text, 15B)\n1| primary marker");

        const extraSearch = expectText(
          yield* call("ec_ws_search", {
            root: realExtra,
            query: "extra marker",
          }),
        );
        expect(extraSearch).toBe(["1/1 hits", "extra-only.txt", "  1:1| extra marker"].join("\n"));

        const extraRead = expectText(
          yield* call("ec_ws_read", { root: realExtra, path: "extra-only.txt" }),
        );
        expect(extraRead).toBe("extra-only.txt L1-1/1 (text, 13B)\n1| extra marker");

        const overrideDenied = yield* call("ec_ws_map", { root: realGlobal });
        expect(overrideDenied).toMatchObject({ code: "invalid_request" });
        expect(String((overrideDenied as { message: string }).message)).toContain(realExtra);

        const relativeRoot = yield* call("ec_ws_read", { root: "relative/extra", path: "x" });
        expect(relativeRoot).toMatchObject({ code: "invalid_request" });

        const unknownRoot = yield* call("ec_ws_read", { root: realGlobal, path: "global.txt" });
        expect(unknownRoot).toMatchObject({ code: "invalid_request" });

        const escaped = yield* call("ec_ws_read", { root: realExtra, path: "../primary.txt" });
        expect(escaped).toMatchObject({ code: "invalid_request" });

        const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-symlink-out-" });
        yield* fs.writeFileString(path.join(outsideDir, "outside.txt"), "outside secret\n");
        const linkPath = path.join(extraRoot, "escape-link");
        const canSymlink = yield* Effect.promise(async () => {
          try {
            await NodeFS.promises.symlink(outsideDir, linkPath, "junction");
            return true;
          } catch {
            try {
              await NodeFS.promises.symlink(outsideDir, linkPath, "dir");
              return true;
            } catch {
              return false;
            }
          }
        });
        if (canSymlink) {
          const viaSymlink = yield* call("ec_ws_read", {
            root: realExtra,
            path: "escape-link/outside.txt",
          });
          expect(viaSymlink).toMatchObject({ code: "invalid_request" });
        }
      }).pipe(Effect.provide(layer(parentThreadId)));

      const recentCalls: VcsProcess.VcsProcessInput[] = [];
      const recentVcsRun = (callInput: VcsProcess.VcsProcessInput) => {
        recentCalls.push(callInput);
        if (callInput.args.includes("log")) {
          return Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: "",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        }
        return notGit(callInput);
      };

      yield* Effect.gen(function* () {
        const defaultMap = expectText(yield* call("ec_ws_map", {}));
        expect(defaultMap.split("\n")[0]).toContain(realWorktree);
        expect(defaultMap).toContain("wt.txt (");

        const extraFromWorktree = expectText(
          yield* call("ec_ws_read", {
            root: realExtra,
            path: "extra-only.txt",
          }),
        );
        expect(extraFromWorktree).toBe("extra-only.txt L1-1/1 (text, 13B)\n1| extra marker");

        yield* call("ec_ws_recent", { root: realExtra });
        expect(recentCalls.at(-1)?.cwd).toBe(realExtra);
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: childThreadId,
            subagent: true,
            workspaceRoot,
            shells,
            serverSettings: settings,
            projects: {
              [parentProjectId]: baseProject(parentProjectId, workspaceRoot),
              [childProjectId]: baseProject(childProjectId, workspaceRoot),
            },
            vcsRun: recentVcsRun,
          }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a child inherits the parent project's additional workspace roots", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-child-inherit-" });
      const extraRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-child-inherit-extra-" });
      yield* fs.writeFileString(path.join(extraRoot, "inherited.txt"), "inherited\n");
      const realExtra = yield* fs.realPath(extraRoot);

      const parentProjectId = ProjectId.make("project:inherit-parent");
      const childProjectId = ProjectId.make("project:inherit-child");
      const settings: ServerSettingsModel = {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: {
          [parentProjectId]: { additionalWorkspaceRoots: [realExtra] },
        },
      };

      const shells = {
        [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId: parentProjectId },
        [childThreadId]: {
          ...liveThreadShell(childThreadId),
          projectId: childProjectId,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        },
      };

      yield* Effect.gen(function* () {
        const deniedWithoutParentRoots = yield* call("ec_ws_read", {
          root: realExtra,
          path: "inherited.txt",
        });
        expect(deniedWithoutParentRoots).toMatchObject({ code: "invalid_request" });
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: childThreadId,
            subagent: true,
            workspaceRoot,
            shells,
            serverSettings: { ...DEFAULT_SERVER_SETTINGS, additionalWorkspaceRoots: [] },
            projects: {
              [parentProjectId]: baseProject(parentProjectId, workspaceRoot),
              [childProjectId]: baseProject(childProjectId, workspaceRoot),
            },
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const allowed = expectText(
          yield* call("ec_ws_read", { root: realExtra, path: "inherited.txt" }),
        );
        expect(allowed).toBe("inherited.txt L1-1/1 (text, 10B)\n1| inherited");
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: childThreadId,
            subagent: true,
            workspaceRoot,
            shells,
            serverSettings: settings,
            projects: {
              [parentProjectId]: baseProject(parentProjectId, workspaceRoot),
              [childProjectId]: baseProject(childProjectId, workspaceRoot),
            },
          }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace rewrites the unique match on one line with compact diff confirmation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-" });
        const target = path.join(workspaceRoot, "code.ts");
        yield* fs.writeFileString(
          target,
          'const alpha = 1;\nexport const RE = /"([^"\\\\]|\\\\.)*"/g;\nconst needle = 3;\n',
        );

        yield* Effect.gen(function* () {
          const result = expectText(
            yield* call("ec_ws_replace", {
              path: "code.ts",
              line: 2,
              old: '*"/g;',
              new: '+"/gu;',
            }),
          );
          expect(result).toBe(
            [
              "OK code.ts (1 replacement, L2-2, +1 -1)",
              "  1| const alpha = 1;",
              '-  | export const RE = /"([^"\\\\]|\\\\.)*"/g;',
              '+ 2| export const RE = /"([^"\\\\]|\\\\.)+"/gu;',
              "  3| const needle = 3;",
            ].join("\n"),
          );

          const third = expectText(
            yield* call("ec_ws_replace", {
              path: "code.ts",
              line: 3,
              old: "needle",
              new: "done",
            }),
          );
          expect(third).toBe(
            [
              "OK code.ts (1 replacement, L3-3, +1 -1)",
              "  1| const alpha = 1;",
              '  2| export const RE = /"([^"\\\\]|\\\\.)+"/gu;',
              "-  | const needle = 3;",
              "+ 3| const done = 3;",
            ].join("\n"),
          );
          expect(yield* fs.readFileString(target)).toBe(
            'const alpha = 1;\nexport const RE = /"([^"\\\\]|\\\\.)+"/gu;\nconst done = 3;\n',
          );

          // Repeating the request fails and recommends re-reading the line.
          const stale = yield* call("ec_ws_replace", {
            path: "code.ts",
            line: 3,
            old: "needle",
            new: "done",
          });
          expect(stale).toMatchObject({ code: "invalid_request" });
          expect(String((stale as { message: string }).message)).toContain("Re-read line 3");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace rejects missing, ambiguous and out-of-range matches without writing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-rej-" });
      const target = path.join(workspaceRoot, "file.txt");
      const original = "alpha\nx x\nbeta\naaa\n";
      yield* fs.writeFileString(target, original);
      const bytesBefore = yield* fs.readFile(target);

      yield* Effect.gen(function* () {
        const absent = yield* call("ec_ws_replace", {
          path: "file.txt",
          line: 1,
          old: "gamma",
          new: "x",
        });
        expect(absent).toMatchObject({ code: "invalid_request" });

        // Display prefix `<line>| ` is never auto-stripped.
        const prefixed = yield* call("ec_ws_replace", {
          path: "file.txt",
          line: 1,
          old: "1| alpha",
          new: "1| beta",
        });
        expect(prefixed).toMatchObject({ code: "invalid_request" });

        const ambiguous = yield* call("ec_ws_replace", {
          path: "file.txt",
          line: 2,
          old: "x",
          new: "y",
        });
        expect(ambiguous).toMatchObject({ code: "invalid_request" });

        // Overlapping occurrences still count toward ambiguity.
        const overlapping = yield* call("ec_ws_replace", {
          path: "file.txt",
          line: 4,
          old: "aa",
          new: "b",
        });
        expect(overlapping).toMatchObject({ code: "invalid_request" });

        const pastEnd = yield* call("ec_ws_replace", {
          path: "file.txt",
          line: 99,
          old: "alpha",
          new: "x",
        });
        expect(pastEnd).toMatchObject({ code: "invalid_request" });

        // A rejected call leaves the file bytes alone.
        expect(yield* fs.readFile(target)).toEqual(bytesBefore);
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace refuses escapes, missing files, directories and binary bytes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-deny-" });
      yield* fs.writeFileString(path.join(workspaceRoot, "file.txt"), "needle\n");
      yield* fs.makeDirectory(path.join(workspaceRoot, "subdir"));
      yield* fs.writeFile(
        path.join(workspaceRoot, "blob.bin"),
        new Uint8Array([0x41, 0x00, 0x42, 0x0a]),
      );
      const blobBefore = yield* fs.readFile(path.join(workspaceRoot, "blob.bin"));
      const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-out-" });
      yield* fs.writeFileString(path.join(outsideDir, "secret.txt"), "needle\n");

      yield* Effect.gen(function* () {
        const traversal = yield* call("ec_ws_replace", {
          path: "../secret.txt",
          line: 1,
          old: "needle",
          new: "x",
        });
        expect(traversal).toMatchObject({ code: "invalid_request" });

        const absolute = yield* call("ec_ws_replace", {
          path: path.join(outsideDir, "secret.txt"),
          line: 1,
          old: "needle",
          new: "x",
        });
        expect(absolute).toMatchObject({ code: "invalid_request" });

        const disallowedRoot = yield* call("ec_ws_replace", {
          root: yield* fs.realPath(outsideDir),
          path: "secret.txt",
          line: 1,
          old: "needle",
          new: "x",
        });
        expect(disallowedRoot).toMatchObject({ code: "invalid_request" });

        const linkPath = path.join(workspaceRoot, "escape-link");
        const canSymlink = yield* Effect.promise(async () => {
          try {
            await NodeFS.promises.symlink(outsideDir, linkPath, "junction");
            return true;
          } catch {
            try {
              await NodeFS.promises.symlink(outsideDir, linkPath, "dir");
              return true;
            } catch {
              return false;
            }
          }
        });
        if (canSymlink) {
          const viaSymlink = yield* call("ec_ws_replace", {
            path: "escape-link/secret.txt",
            line: 1,
            old: "needle",
            new: "x",
          });
          expect(viaSymlink).toMatchObject({ code: "invalid_request" });
          expect(yield* fs.readFileString(path.join(outsideDir, "secret.txt"))).toBe("needle\n");
        }

        const missing = yield* call("ec_ws_replace", {
          path: "nope.txt",
          line: 1,
          old: "needle",
          new: "x",
        });
        expect(missing).toMatchObject({ code: "invalid_request" });

        const directory = yield* call("ec_ws_replace", {
          path: "subdir",
          line: 1,
          old: "needle",
          new: "x",
        });
        expect(directory).toMatchObject({ code: "invalid_request" });

        const binary = yield* call("ec_ws_replace", {
          path: "blob.bin",
          line: 1,
          old: "A",
          new: "x",
        });
        expect(binary).toMatchObject({ code: "invalid_request" });
        expect(yield* fs.readFile(path.join(workspaceRoot, "blob.bin"))).toEqual(blobBefore);
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace preserves CRLF, the BOM and the trailing-newline state", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-bytes-" });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "crlf.txt"),
        "alpha\r\nneedle one\r\nomega\r\n",
      );
      yield* fs.writeFileString(path.join(workspaceRoot, "nonl.txt"), "alpha\nneedle two\nomega");
      yield* fs.writeFile(
        path.join(workspaceRoot, "bom.txt"),
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("first\nneedle\n")]),
      );

      yield* Effect.gen(function* () {
        const crlf = expectText(
          yield* call("ec_ws_replace", {
            path: "crlf.txt",
            line: 2,
            old: "needle one",
            new: "done",
          }),
        );
        // CRLF stripped from display lines while file keeps CRLF bytes.
        expect(crlf).toBe(
          "OK crlf.txt (1 replacement, L2-2, +1 -1)\n  1| alpha\n-  | needle one\n+ 2| done\n  3| omega",
        );
        expect(yield* fs.readFileString(path.join(workspaceRoot, "crlf.txt"))).toBe(
          "alpha\r\ndone\r\nomega\r\n",
        );

        const noTrailing = expectText(
          yield* call("ec_ws_replace", {
            path: "nonl.txt",
            line: 2,
            old: "needle two",
            new: "done",
          }),
        );
        expect(noTrailing).toContain("OK nonl.txt (1 replacement, L2-2, +1 -1)");
        expect(yield* fs.readFileString(path.join(workspaceRoot, "nonl.txt"))).toBe(
          "alpha\ndone\nomega",
        );

        const bom = expectText(
          yield* call("ec_ws_replace", {
            path: "bom.txt",
            line: 2,
            old: "needle",
            new: "second",
          }),
        );
        expect(bom).toContain("OK bom.txt (1 replacement, L2-2, +1 -1)");
        const bomBytes = yield* fs.readFile(path.join(workspaceRoot, "bom.txt"));
        expect(Array.from(bomBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
        expect(new TextDecoder().decode(bomBytes.slice(3))).toBe("first\nsecond\n");

        const eatsBom = yield* call("ec_ws_replace", {
          path: "bom.txt",
          line: 1,
          old: "\uFEFFfirst",
          new: "plain",
        });
        expect(eatsBom).toMatchObject({ code: "invalid_request" });
        const dropsBom = yield* call("ec_ws_replace", {
          path: "bom.txt",
          line: 1,
          old: "\uFEFF",
          new: "",
        });
        expect(dropsBom).toMatchObject({ code: "invalid_request" });
        expect(yield* fs.readFile(path.join(workspaceRoot, "bom.txt"))).toEqual(bomBytes);

        const firstLine = expectText(
          yield* call("ec_ws_replace", {
            path: "bom.txt",
            line: 1,
            old: "first",
            new: "1st",
          }),
        );
        expect(firstLine).toBe(
          "OK bom.txt (1 replacement, L1-1, +1 -1)\n-  | first\n+ 1| 1st\n  2| second",
        );
        const bomLineEdit = yield* fs.readFile(path.join(workspaceRoot, "bom.txt"));
        expect(Array.from(bomLineEdit.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
        expect(new TextDecoder().decode(bomLineEdit.slice(3))).toBe("1st\nsecond\n");
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace validates the match and emits unchanged when old equals new", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-same-" });
      const target = path.join(workspaceRoot, "same.txt");
      yield* fs.writeFileString(target, "keep this needle here\nx x\n");

      yield* Effect.gen(function* () {
        const result = expectText(
          yield* call("ec_ws_replace", {
            path: "same.txt",
            line: 1,
            old: "needle",
            new: "needle",
          }),
        );
        expect(result).toBe("OK same.txt (0 replacements, L1-1, +0 -0, unchanged)");
        expect(yield* fs.readFileString(target)).toBe("keep this needle here\nx x\n");

        // Ambiguity is still reported even when nothing would be written.
        const ambiguous = yield* call("ec_ws_replace", {
          path: "same.txt",
          line: 2,
          old: "x",
          new: "x",
        });
        expect(ambiguous).toMatchObject({ code: "invalid_request" });
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace returns full untruncated long lines with numbered context", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-bound-" });
      const target = path.join(workspaceRoot, "long.txt");
      const original = `${"A".repeat(400)}needle${"B".repeat(400)}\nsecond line tail\n`;
      yield* fs.writeFileString(target, original);

      yield* Effect.gen(function* () {
        const result = expectText(
          yield* call("ec_ws_replace", {
            path: "long.txt",
            line: 1,
            old: "needle",
            new: "pin",
          }),
        );
        expect(result).toBe(
          [
            "OK long.txt (1 replacement, L1-1, +1 -1)",
            `-  | ${"A".repeat(400)}needle${"B".repeat(400)}`,
            `+ 1| ${"A".repeat(400)}pin${"B".repeat(400)}`,
            "  2| second line tail",
          ].join("\n"),
        );
        expect(yield* fs.readFileString(target)).toBe(
          `${"A".repeat(400)}pin${"B".repeat(400)}\nsecond line tail\n`,
        );
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace accepts at-limit 64,000-char old and 128,000-char new edits", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-limit-" });
      const target = path.join(workspaceRoot, "limits.txt");
      const maxOld = "A".repeat(64_000);
      const maxNew = "B".repeat(128_000);
      const deleteOld = "C".repeat(64_000);
      yield* fs.writeFileString(target, `${maxOld}\n${deleteOld}\n`);

      yield* Effect.gen(function* () {
        const replaced = expectText(
          yield* call("ec_ws_replace", {
            path: "limits.txt",
            line: 1,
            old: maxOld,
            new: maxNew,
          }),
        );
        expect(replaced).toContain("OK limits.txt (1 replacement, L1-1, +1 -1)");
        expect(yield* fs.readFileString(target)).toBe(`${maxNew}\n${deleteOld}\n`);

        const deleted = expectText(
          yield* call("ec_ws_replace", {
            path: "limits.txt",
            line: 2,
            old: deleteOld,
            new: "",
          }),
        );
        expect(deleted).toContain("OK limits.txt (1 replacement, L2-2, +1 -1)");
        expect(yield* fs.readFileString(target)).toBe(`${maxNew}\n\n`);
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  {
    cause: Object.assign(new Error("native details"), {
      code: "EBUSY",
      syscall: "write",
      path: "private/native/path",
    }),
    expected:
      "Workspace file operation 'write-file' failed (EBUSY, write). Release the file lock and re-read the target before retrying.",
  },
  {
    cause: Object.assign(new Error("native details"), {
      code: "ENOSPC",
      syscall: "ftruncate",
    }),
    expected:
      "Workspace file operation 'write-file' failed (ENOSPC, ftruncate). Free disk space and re-read the target before retrying.",
  },
  {
    cause: { code: "E_PRIVATE", syscall: "private/native/path" },
    recoveryFailure: { cause: new Error("private rollback details") },
    expected:
      "Workspace file operation 'write-file' failed. File contents may be incomplete. Inspect the file before retrying.",
  },
])("ec_ws_replace reports bounded file operation diagnostics ($expected)", (scenario) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-write-error-" });
      const layer = makeLayer({
        callerId: parentThreadId,
        workspaceRoot,
        workspaceFileSystem: {
          replaceText: (input) =>
            Effect.fail(
              new WorkspaceFileSystem.WorkspaceFileSystemOperationError({
                workspaceRoot,
                relativePath: input.relativePath,
                resolvedPath: "private/resolved/path",
                operationPath: "private/operation/path",
                operation: "write-file",
                cause: scenario.cause,
                recoveryFailure: scenario.recoveryFailure,
              }),
            ),
        },
      });
      const result = yield* call("ec_ws_replace", { path: "edit.txt", old: "a", new: "b" }).pipe(
        Effect.provide(layer),
      );
      expect(result).toMatchObject({ code: "orchestration_error", message: scenario.expected });
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("ec_ws_replace and WorkspaceFileSystem.replaceText reject over-limit edits cleanly", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({
        prefix: "ec-ws-replace-overlimit-",
      });
      const target = path.join(workspaceRoot, "limits.txt");
      const original = `${"A".repeat(64_000)}\n`;
      yield* fs.writeFileString(target, original);

      yield* Effect.gen(function* () {
        for (const params of [
          { path: "limits.txt", line: 1, old: "A".repeat(64_001), new: "ok" },
          { path: "limits.txt", line: 1, old: "A", new: "B".repeat(128_001) },
        ]) {
          const result = yield* call("ec_ws_replace", params);
          expect(AiError.isAiError(result)).toBe(true);
          if (AiError.isAiError(result)) {
            expect(result.reason._tag).toBe("ToolParameterValidationError");
            expect(result.reason.message).toContain("64,000");
            expect(result.reason.message).toContain("128,000");
            expect(result.reason.message).toContain("split larger edits into sequential hunks");
          }
          expect(yield* fs.readFileString(target)).toBe(original);
        }

        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        for (const input of [
          {
            cwd: workspaceRoot,
            relativePath: "limits.txt",
            line: 1,
            oldText: "A".repeat(64_001),
            newText: "ok",
          },
          {
            cwd: workspaceRoot,
            relativePath: "limits.txt",
            line: 1,
            oldText: "A",
            newText: "B".repeat(128_001),
          },
        ]) {
          const exit = yield* Effect.exit(files.replaceText(input));
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const error = Cause.squash(exit.cause);
            const isReplaceError = Schema.is(WorkspaceFileSystem.WorkspaceFileReplaceError);
            expect(isReplaceError(error)).toBe(true);
            if (isReplaceError(error)) {
              expect(error.failure).toBe("invalid-input");
              expect(error.detail).toContain("64,000");
              expect(error.detail).toContain("128,000");
              expect(error.detail).toContain("split larger edits into sequential hunks");
            }
          }
          expect(yield* fs.readFileString(target)).toBe(original);
        }
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace refuses a read-only client while a full-access one edits", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-access-" });
      const target = path.join(workspaceRoot, "access.txt");
      yield* fs.writeFileString(target, "alpha needle omega\n");

      yield* Effect.gen(function* () {
        const read = expectText(yield* call("ec_ws_read", { path: "access.txt" }));
        expect(read).toBe("access.txt L1-1/1 (text, 19B)\n1| alpha needle omega");
        const denied = yield* call("ec_ws_replace", {
          path: "access.txt",
          line: 1,
          old: "needle",
          new: "pin",
        });
        expect(denied).toMatchObject({ code: "capability_denied" });
        expect(yield* fs.readFileString(target)).toBe("alpha needle omega\n");
      }).pipe(
        Effect.provide(
          makeLayer({ callerId: parentThreadId, workspaceRoot, clientAccess: "read-only" }),
        ),
      );

      yield* Effect.gen(function* () {
        const result = expectText(
          yield* call("ec_ws_replace", {
            path: "access.txt",
            line: 1,
            old: "needle",
            new: "pin",
          }),
        );
        expect(result).toBe(
          "OK access.txt (1 replacement, L1-1, +1 -1)\n-  | alpha needle omega\n+ 1| alpha pin omega",
        );
        expect(yield* fs.readFileString(target)).toBe("alpha pin omega\n");
      }).pipe(
        Effect.provide(
          makeLayer({ callerId: parentThreadId, workspaceRoot, clientAccess: "full-access" }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace serializes concurrent edits to different lines of one file", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-lock-" });
      const target = path.join(workspaceRoot, "shared.ts");
      yield* fs.writeFileString(target, "first = 1;\nsecond = 2;\nthird = 3;\n");

      const firstHeld = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const secondQueued = yield* Deferred.make<void>();
      const secondEntered = yield* Deferred.make<void>();
      let entries = 0;
      const layer = makeLayer({
        callerId: parentThreadId,
        workspaceRoot,
        mutationGate: Effect.gen(function* () {
          entries += 1;
          if (entries === 1) {
            yield* Deferred.succeed(firstHeld, undefined);
            yield* Deferred.await(releaseFirst);
            return;
          }
          yield* Deferred.succeed(secondEntered, undefined);
        }),
        mutationQueue: Deferred.succeed(secondQueued, undefined),
      });

      yield* Effect.gen(function* () {
        const first = yield* call("ec_ws_replace", {
          path: "shared.ts",
          line: 1,
          old: "first",
          new: "one",
        }).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(firstHeld);
        const third = yield* call("ec_ws_replace", {
          path: "shared.ts",
          line: 3,
          old: "third",
          new: "three",
        }).pipe(Effect.forkChild({ startImmediately: true }));
        const outcome = yield* Deferred.await(secondQueued).pipe(
          Effect.as("queued" as const),
          Effect.raceFirst(Deferred.await(secondEntered).pipe(Effect.as("entered" as const))),
        );
        yield* Deferred.succeed(releaseFirst, undefined);
        expect(outcome).toBe("queued");
        expect(expectText(yield* Fiber.join(first))).toContain("OK shared.ts (1 replacement, L1-1");
        expect(expectText(yield* Fiber.join(third))).toContain("OK shared.ts (1 replacement, L3-3");
        expect(yield* fs.readFileString(target)).toBe("one = 1;\nsecond = 2;\nthree = 3;\n");
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace fails closed with file-changed when a concurrent write mutates the file before CAS recheck",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-cas-" });
        const target = path.join(workspaceRoot, "cas.ts");
        yield* fs.writeFileString(target, "first = 1;\nsecond = 2;\n");

        const concurrentWithLine = "concurrent-with-line = 99;\nsecond = 2;\n";
        yield* Effect.gen(function* () {
          const withLine = yield* call("ec_ws_replace", {
            path: "cas.ts",
            line: 1,
            old: "first",
            new: "one",
          });
          expect(withLine).toMatchObject({ code: "invalid_request" });
          const withLineMessage = (withLine as { message: string }).message;
          expect(withLineMessage).toContain(
            "The file changed while the edit was being prepared; retry.",
          );
          expect(withLineMessage).toContain("Re-read line 1 with ec_ws_read before retrying.");
          expect(yield* fs.readFileString(target)).toBe(concurrentWithLine);
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              mutationGate: fs.writeFileString(target, concurrentWithLine).pipe(Effect.orDie),
            }),
          ),
        );

        const concurrentWithoutLine = "concurrent-without-line = 100;\nsecond = 2;\n";
        yield* Effect.gen(function* () {
          const withoutLine = yield* call("ec_ws_replace", {
            path: "cas.ts",
            old: "second",
            new: "two",
          });
          expect(withoutLine).toMatchObject({ code: "invalid_request" });
          const withoutLineMessage = (withoutLine as { message: string }).message;
          expect(withoutLineMessage).toContain(
            "The file changed while the edit was being prepared; retry.",
          );
          expect(withoutLineMessage).toContain(
            "Re-read target lines with ec_ws_read and supply `line` or more context before retrying.",
          );
          expect(yield* fs.readFileString(target)).toBe(concurrentWithoutLine);
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              mutationGate: fs.writeFileString(target, concurrentWithoutLine).pipe(Effect.orDie),
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace rejects files exceeding the 32 MiB size limit before reading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-size-" });
      const oversizedPath = path.join(workspaceRoot, "oversized.txt");
      yield* fs.writeFileString(oversizedPath, "header\n");
      yield* Effect.promise(() => NodeFS.promises.truncate(oversizedPath, 32 * 1024 * 1024 + 1));

      yield* Effect.gen(function* () {
        const rejected = yield* call("ec_ws_replace", {
          path: "oversized.txt",
          line: 1,
          old: "header",
          new: "updated",
        });
        expect(rejected).toMatchObject({ code: "invalid_request" });
        expect((rejected as { message: string }).message).toContain(
          "exceeds the 33554432 byte replace limit",
        );
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace supports multi-line replacements preserving, adding, deleting lines and capping previews",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-ml-" });
        const target = path.join(workspaceRoot, "multi.ts");
        yield* fs.writeFileString(target, "line1\nline2\nline3\nline4\n");

        yield* Effect.gen(function* () {
          // Preserve line count.
          const sameCount = expectText(
            yield* call("ec_ws_replace", {
              path: "multi.ts",
              line: 2,
              old: "line2\nline3",
              new: "two\nthree",
            }),
          );
          expect(sameCount).toBe(
            [
              "OK multi.ts (1 replacement, L2-3, +2 -2)",
              "  1| line1",
              "-  | line2",
              "-  | line3",
              "+ 2| two",
              "+ 3| three",
              "  4| line4",
            ].join("\n"),
          );
          expect(yield* fs.readFileString(target)).toBe("line1\ntwo\nthree\nline4\n");

          // Unchanged multi-line reports full matched span.
          const unchanged = expectText(
            yield* call("ec_ws_replace", {
              path: "multi.ts",
              line: 2,
              old: "two\nthree",
              new: "two\nthree",
            }),
          );
          expect(unchanged).toBe("OK multi.ts (0 replacements, L2-3, +0 -0, unchanged)");

          // Add lines (new has more lines than old).
          const added = expectText(
            yield* call("ec_ws_replace", {
              path: "multi.ts",
              line: 2,
              old: "two\nthree",
              new: "2a\n2b\n3a\n3b",
            }),
          );
          expect(added).toBe(
            [
              "OK multi.ts (1 replacement, L2-3, +4 -2)",
              "  1| line1",
              "-  | two",
              "-  | three",
              "+ 2| 2a",
              "+ 3| 2b",
              "+ 4| 3a",
              "+ 5| 3b",
              "  6| line4",
            ].join("\n"),
          );
          expect(yield* fs.readFileString(target)).toBe("line1\n2a\n2b\n3a\n3b\nline4\n");

          // Remove lines (new has fewer lines than old).
          const shrunk = expectText(
            yield* call("ec_ws_replace", {
              path: "multi.ts",
              line: 2,
              old: "2a\n2b\n3a",
              new: "merged",
            }),
          );
          expect(shrunk).toBe(
            [
              "OK multi.ts (1 replacement, L2-4, +1 -3)",
              "  1| line1",
              "-  | 2a",
              "-  | 2b",
              "-  | 3a",
              "+ 2| merged",
              "  3| 3b",
              "  4| line4",
            ].join("\n"),
          );
          expect(yield* fs.readFileString(target)).toBe("line1\nmerged\n3b\nline4\n");

          // Whole-line deletion (old consumes trailing newline, new is empty).
          const deleted = expectText(
            yield* call("ec_ws_replace", {
              path: "multi.ts",
              line: 2,
              old: "merged\n3b\n",
              new: "",
            }),
          );
          expect(deleted).toBe(
            [
              "OK multi.ts (1 replacement, L2-3, +0 -2)",
              "  1| line1",
              "-  | merged",
              "-  | 3b",
              "  2| line4",
            ].join("\n"),
          );
          expect(yield* fs.readFileString(target)).toBe("line1\nline4\n");

          // Join two lines by removing a line break.
          const joined = expectText(
            yield* call("ec_ws_replace", {
              path: "multi.ts",
              line: 1,
              old: "line1\n",
              new: "line1 ",
            }),
          );
          expect(joined).toBe(
            [
              "OK multi.ts (1 replacement, L1-2, +1 -2)",
              "-  | line1",
              "-  | line4",
              "+ 1| line1 line4",
            ].join("\n"),
          );
          expect(yield* fs.readFileString(target)).toBe("line1 line4\n");

          // Replacements up to 60 total changed lines echo the full untruncated hunk.
          const sixteenLines = Array.from({ length: 16 }, (_, idx) => `item-${idx + 1}`).join("\n");
          const echoed = expectText(
            yield* call("ec_ws_replace", {
              path: "multi.ts",
              line: 1,
              old: "line1 line4",
              new: sixteenLines,
            }),
          );
          expect(echoed).toBe(
            [
              "OK multi.ts (1 replacement, L1-1, +16 -1)",
              "-   | line1 line4",
              ...Array.from(
                { length: 16 },
                (_, idx) => `+ ${String(idx + 1).padStart(2)}| item-${idx + 1}`,
              ),
            ].join("\n"),
          );
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace echoes exact +/-3 numbered hunks through 60 changed lines and compacts at 61",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-hunk-" });
        const { formatReplaceResult } = yield* Effect.promise(() => import("./format.ts"));

        // Non-git file with unrelated dirty lines far from the edited hunk: only +/-3 around the hunk echo.
        const dirtyLines = Array.from({ length: 12 }, (_, idx) => `orig-${idx + 1}`);
        dirtyLines[0] = "DIRTY_HEAD";
        dirtyLines[11] = "DIRTY_TAIL";
        const dirtyPath = path.join(workspaceRoot, "dirty.txt");
        yield* fs.writeFileString(dirtyPath, `${dirtyLines.join("\n")}\n`);

        const boundaryPath = path.join(workspaceRoot, "boundary.txt");
        const thirtyOld = Array.from({ length: 30 }, (_, idx) => `old-${idx + 1}`);
        const thirtyNew = Array.from({ length: 30 }, (_, idx) => `new-${idx + 1}`);
        const thirtyOneNew = Array.from({ length: 31 }, (_, idx) => `big-${idx + 1}`);
        const boundaryInitial = ["b1", "b2", "b3", "b4", ...thirtyOld, "a1", "a2", "a3", "a4"];
        yield* fs.writeFileString(boundaryPath, `${boundaryInitial.join("\n")}\n`);

        yield* Effect.gen(function* () {
          const shifted = expectText(
            yield* call("ec_ws_replace", {
              path: "dirty.txt",
              line: 6,
              old: "orig-6\norig-7",
              new: "rep-1\nrep-2\nrep-3\nrep-4",
            }),
          );
          expect(shifted).toBe(
            [
              "OK dirty.txt (1 replacement, L6-7, +4 -2)",
              "   3| orig-3",
              "   4| orig-4",
              "   5| orig-5",
              "-   | orig-6",
              "-   | orig-7",
              "+  6| rep-1",
              "+  7| rep-2",
              "+  8| rep-3",
              "+  9| rep-4",
              "  10| orig-8",
              "  11| orig-9",
              "  12| orig-10",
            ].join("\n"),
          );
          expect(shifted).not.toContain("DIRTY_HEAD");
          expect(shifted).not.toContain("DIRTY_TAIL");

          // Exactly 60 changed lines (+30 -30): full untruncated hunk with +/-3 clamped context.
          const exact60 = expectText(
            yield* call("ec_ws_replace", {
              path: "boundary.txt",
              line: 5,
              old: thirtyOld.join("\n"),
              new: thirtyNew.join("\n"),
            }),
          );
          expect(exact60).toBe(
            [
              "OK boundary.txt (1 replacement, L5-34, +30 -30)",
              "   2| b2",
              "   3| b3",
              "   4| b4",
              ...thirtyOld.map((line) => `-   | ${line}`),
              ...thirtyNew.map((line, idx) => `+ ${String(5 + idx).padStart(2)}| ${line}`),
              "  35| a1",
              "  36| a2",
              "  37| a3",
            ].join("\n"),
          );
          expect(exact60).not.toContain("ec_diff");

          // 61 changed lines (+31 -30): header and compact ec_diff hint only.
          const over61 = expectText(
            yield* call("ec_ws_replace", {
              path: "boundary.txt",
              line: 5,
              old: thirtyNew.join("\n"),
              new: thirtyOneNew.join("\n"),
            }),
          );
          expect(over61).toBe(
            [
              "OK boundary.txt (1 replacement, L5-34, +31 -30)",
              'Full hunk omitted (61 changed lines > 60); use ec_diff(paths: ["boundary.txt"]) if needed.',
            ].join("\n"),
          );

          // Create-mode formatting covers empty, long-line, 60-line exact, and 61-line compact paths.
          const createdLong = formatReplaceResult({
            path: "new-long.txt",
            line: 1,
            endLine: 1,
            removedLines: 0,
            addedLines: 1,
            before: "",
            after: "Z".repeat(320),
            contextBefore: [],
            contextAfter: [],
            changed: true,
          });
          expect(createdLong).toBe(
            ["OK new-long.txt (1 replacement, L1-1, +1 -0)", `+ 1| ${"Z".repeat(320)}`].join("\n"),
          );

          const created61 = formatReplaceResult({
            path: "new-big.txt",
            line: 1,
            endLine: 61,
            removedLines: 0,
            addedLines: 61,
            before: "",
            after: "",
            contextBefore: [],
            contextAfter: [],
            changed: true,
          });
          expect(created61).toBe(
            [
              "OK new-big.txt (1 replacement, L1-61, +61 -0)",
              'Full hunk omitted (61 changed lines > 60); use ec_diff(paths: ["new-big.txt"]) if needed.',
            ].join("\n"),
          );
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace normalizes and preserves CRLF, LF, mixed EOLs, bare CR, trailing newlines and BOM",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-eol-" });

        const crlfPath = path.join(workspaceRoot, "win.txt");
        yield* fs.writeFile(crlfPath, Buffer.from("one\r\ntwo\r\nthree\r\n", "utf8"));

        const lfPath = path.join(workspaceRoot, "unix.txt");
        yield* fs.writeFile(lfPath, Buffer.from("one\ntwo\nthree\n", "utf8"));

        const mixedCrlfPath = path.join(workspaceRoot, "mixed-crlf.txt");
        yield* fs.writeFile(mixedCrlfPath, Buffer.from("keep-lf\na\r\nb\r\ntail-crlf\r\n", "utf8"));

        const mixedLfPath = path.join(workspaceRoot, "mixed-lf.txt");
        yield* fs.writeFile(mixedLfPath, Buffer.from("keep-crlf\r\na\nb\ntail-lf\n", "utf8"));

        const tiePath = path.join(workspaceRoot, "mixed-tie.txt");
        yield* fs.writeFile(tiePath, Buffer.from("first\r\nsecond\n", "utf8"));

        const singleNoEolPath = path.join(workspaceRoot, "single.txt");
        yield* fs.writeFile(singleNoEolPath, Buffer.from("solo", "utf8"));

        const bareCrPath = path.join(workspaceRoot, "bare-cr.txt");
        yield* fs.writeFile(bareCrPath, Buffer.from("alpha\rbeta\rgamma\r", "utf8"));

        const eofNoNlPath = path.join(workspaceRoot, "eof-nonl.txt");
        yield* fs.writeFile(eofNoNlPath, Buffer.from("head\nmid\ntail", "utf8"));

        const bomMlPath = path.join(workspaceRoot, "bom-ml.txt");
        yield* fs.writeFile(
          bomMlPath,
          Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("top\r\nmid\r\nend\r\n")]),
        );

        yield* Effect.gen(function* () {
          // Windows CRLF file edited with LF old/new preserves CRLF across entire file.
          const crlfRes = expectText(
            yield* call("ec_ws_replace", {
              path: "win.txt",
              line: 2,
              old: "two\nthree",
              new: "2\n2.5\n3",
            }),
          );
          expect(crlfRes).toContain("OK win.txt (1 replacement, L2-3, +3 -2)");
          expect(Buffer.from(yield* fs.readFile(crlfPath))).toEqual(
            Buffer.from("one\r\n2\r\n2.5\r\n3\r\n", "utf8"),
          );

          // Trailing newline at EOF is preserved when old consumes EOF newline and new omits it.
          expectText(
            yield* call("ec_ws_replace", {
              path: "win.txt",
              line: 4,
              old: "3\n",
              new: "final",
            }),
          );
          expect(Buffer.from(yield* fs.readFile(crlfPath))).toEqual(
            Buffer.from("one\r\n2\r\n2.5\r\nfinal\r\n", "utf8"),
          );

          // Unix LF file edited with CRLF old/new preserves LF across entire file.
          const lfRes = expectText(
            yield* call("ec_ws_replace", {
              path: "unix.txt",
              line: 1,
              old: "one\r\ntwo",
              new: "1\r\n1.5\r\n2",
            }),
          );
          expect(lfRes).toContain("OK unix.txt (1 replacement, L1-2, +3 -2)");
          expect(Buffer.from(yield* fs.readFile(lfPath))).toEqual(
            Buffer.from("1\n1.5\n2\nthree\n", "utf8"),
          );

          // Mixed-EOL dominant CRLF uses CRLF for replacement without churning untouched LF line.
          expectText(
            yield* call("ec_ws_replace", {
              path: "mixed-crlf.txt",
              line: 2,
              old: "a\nb",
              new: "x\ny",
            }),
          );
          expect(Buffer.from(yield* fs.readFile(mixedCrlfPath))).toEqual(
            Buffer.from("keep-lf\nx\r\ny\r\ntail-crlf\r\n", "utf8"),
          );

          // Mixed-EOL dominant LF uses LF for replacement without churning untouched CRLF line.
          expectText(
            yield* call("ec_ws_replace", {
              path: "mixed-lf.txt",
              line: 2,
              old: "a\r\nb",
              new: "x\r\ny",
            }),
          );
          expect(Buffer.from(yield* fs.readFile(mixedLfPath))).toEqual(
            Buffer.from("keep-crlf\r\nx\ny\ntail-lf\n", "utf8"),
          );

          // Mixed-EOL tie defaults to LF without churning untouched CRLF.
          expectText(
            yield* call("ec_ws_replace", {
              path: "mixed-tie.txt",
              line: 2,
              old: "second",
              new: "2a\r\n2b",
            }),
          );
          expect(Buffer.from(yield* fs.readFile(tiePath))).toEqual(
            Buffer.from("first\r\n2a\n2b\n", "utf8"),
          );

          // Single-line file with no newlines defaults to LF and keeps no trailing newline.
          expectText(
            yield* call("ec_ws_replace", {
              path: "single.txt",
              line: 1,
              old: "solo",
              new: "part1\r\npart2",
            }),
          );
          expect(Buffer.from(yield* fs.readFile(singleNoEolPath))).toEqual(
            Buffer.from("part1\npart2", "utf8"),
          );

          // Bare CR normalization in file, old, and new.
          expectText(
            yield* call("ec_ws_replace", {
              path: "bare-cr.txt",
              line: 1,
              old: "alpha\rbeta",
              new: "A\rB",
            }),
          );
          expect(Buffer.from(yield* fs.readFile(bareCrPath))).toEqual(
            Buffer.from("A\nB\rgamma\r", "utf8"),
          );

          // Absence of trailing newline preserved on multi-line edit at EOF.
          expectText(
            yield* call("ec_ws_replace", {
              path: "eof-nonl.txt",
              line: 2,
              old: "mid\ntail",
              new: "m2\nt2",
            }),
          );
          expect(Buffer.from(yield* fs.readFile(eofNoNlPath))).toEqual(
            Buffer.from("head\nm2\nt2", "utf8"),
          );

          // UTF-8 BOM preserved on multi-line edit starting at line 1 with CRLF.
          const bomRes = expectText(
            yield* call("ec_ws_replace", {
              path: "bom-ml.txt",
              line: 1,
              old: "top\nmid",
              new: "TOP\nMID\nEXTRA",
            }),
          );
          expect(bomRes).toContain("OK bom-ml.txt (1 replacement, L1-2, +3 -2)");
          const bomOut = Buffer.from(yield* fs.readFile(bomMlPath));
          expect(Array.from(bomOut.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
          expect(bomOut.subarray(3).toString("utf8")).toBe("TOP\r\nMID\r\nEXTRA\r\nend\r\n");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace anchors exact line, drifts within +-5 lines, and fails closed with actual lines",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-drift-" });

        // Exact line wins over identical blocks nearby or elsewhere in the file.
        const dupPath = path.join(workspaceRoot, "dup.txt");
        yield* fs.writeFileString(dupPath, "dup-a\ndup-b\nmid\ndup-a\ndup-b\nfoot\n");

        // Ambiguous on exact line must fail immediately without drifting to a unique line nearby.
        const ambigExactPath = path.join(workspaceRoot, "ambig-exact.txt");
        yield* fs.writeFileString(ambigExactPath, "tok\ntok tok\nother\n");

        // Drift window test file (12 lines).
        const driftPath = path.join(workspaceRoot, "drift.txt");
        const driftInitial =
          [
            "alpha",
            "l2",
            "l3",
            "l4",
            "l5",
            "unique-mid-1",
            "unique-mid-2",
            "l8",
            "l9",
            "l10",
            "repeat-near",
            "repeat-near",
          ].join("\n") + "\n";
        yield* fs.writeFileString(driftPath, driftInitial);

        yield* Effect.gen(function* () {
          // Exact multi-line match at line 4 wins even though identical block exists at line 1 (within -5).
          const exactWin = expectText(
            yield* call("ec_ws_replace", {
              path: "dup.txt",
              line: 4,
              old: "dup-a\ndup-b",
              new: "patched-a\npatched-b",
            }),
          );
          expect(exactWin).toContain("OK dup.txt (1 replacement, L4-5, +2 -2)");
          expect(yield* fs.readFileString(dupPath)).toBe(
            "dup-a\ndup-b\nmid\npatched-a\npatched-b\nfoot\n",
          );

          // Ambiguous on exact line 2 fails closed immediately without drifting to line 1.
          const ambigExactBefore = yield* fs.readFile(ambigExactPath);
          const ambigExact = yield* call("ec_ws_replace", {
            path: "ambig-exact.txt",
            line: 2,
            old: "tok",
            new: "x",
          });
          expect(ambigExact).toMatchObject({ code: "invalid_request" });
          expect(String((ambigExact as { message: string }).message)).toContain("2| tok tok");
          expect(yield* fs.readFile(ambigExactPath)).toEqual(ambigExactBefore);

          // Outside +-5 window fails closed (alpha is on line 1, asked line 10 -> 9 lines away)
          // and returns actual lines around line 10.
          const driftBefore = yield* fs.readFile(driftPath);
          const tooFar = yield* call("ec_ws_replace", {
            path: "drift.txt",
            line: 10,
            old: "alpha",
            new: "ALPHA",
          });
          expect(tooFar).toMatchObject({ code: "invalid_request" });
          const tooFarMsg = String((tooFar as { message: string }).message);
          expect(tooFarMsg).toContain("10| l10");
          expect(tooFarMsg).toContain("Re-read line 10");

          // Just outside +-5 boundary (line 7 -> window L2-12, alpha is on line 1) fails closed.
          const boundaryMiss = yield* call("ec_ws_replace", {
            path: "drift.txt",
            line: 7,
            old: "alpha",
            new: "ALPHA",
          });
          expect(boundaryMiss).toMatchObject({ code: "invalid_request" });
          expect(String((boundaryMiss as { message: string }).message)).toContain(
            "7| unique-mid-2",
          );

          // Ambiguous inside +-5 window (asked line 9, repeat-near on lines 11 and 12) fails closed
          // and returns actual lines around line 9.
          const windowAmbig = yield* call("ec_ws_replace", {
            path: "drift.txt",
            line: 9,
            old: "repeat-near",
            new: "fixed",
          });
          expect(windowAmbig).toMatchObject({ code: "invalid_request" });
          const windowAmbigMsg = String((windowAmbig as { message: string }).message);
          expect(windowAmbigMsg).toContain("11| repeat-near");
          expect(windowAmbigMsg).toContain("12| repeat-near");

          // line > lineCount fails closed as line-past-end even when old is unique.
          const pastEnd = yield* call("ec_ws_replace", {
            path: "drift.txt",
            line: 13,
            old: "alpha",
            new: "ALPHA",
          });
          expect(pastEnd).toMatchObject({ code: "invalid_request" });
          expect(yield* fs.readFile(driftPath)).toEqual(driftBefore);

          // Unique drift at exact +5 boundary (asked line 6, alpha is on line 1 -> -5 offset).
          const driftBack = expectText(
            yield* call("ec_ws_replace", {
              path: "drift.txt",
              line: 6,
              old: "alpha",
              new: "ALPHA",
            }),
          );
          expect(driftBack.split("\n").slice(0, 3)).toEqual([
            "OK drift.txt (1 replacement, L1-1, +1 -1)",
            "-  | alpha",
            "+ 1| ALPHA",
          ]);

          // Unique multi-line drift at exact +5 forward boundary (asked line 1, match starts at line 6).
          const driftForward = expectText(
            yield* call("ec_ws_replace", {
              path: "drift.txt",
              line: 1,
              old: "unique-mid-1\nunique-mid-2",
              new: "MID-1\nMID-2",
            }),
          );
          expect(driftForward).toContain("OK drift.txt (1 replacement, L6-7, +2 -2)");
          expect(driftForward).toContain(
            "-   | unique-mid-1\n-   | unique-mid-2\n+  6| MID-1\n+  7| MID-2",
          );
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace supports omitted line for unique matches and fails closed on missing or ambiguous",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-replace-noline-",
        });
        const target = path.join(workspaceRoot, "noline.ts");
        yield* fs.writeFileString(
          target,
          "const a = 1;\nconst dup = 0;\nfunction run() {\n  return 42;\n}\nconst dup = 0;\n",
        );

        yield* Effect.gen(function* () {
          // Unique multi-line match without line reports actual matched span.
          const matched = expectText(
            yield* call("ec_ws_replace", {
              path: "noline.ts",
              old: "function run() {\n  return 42;\n}",
              new: "function run() {\n  return 99;\n}",
            }),
          );
          expect(matched).toBe(
            [
              "OK noline.ts (1 replacement, L3-5, +3 -3)",
              "  1| const a = 1;",
              "  2| const dup = 0;",
              "-  | function run() {",
              "-  |   return 42;",
              "-  | }",
              "+ 3| function run() {",
              "+ 4|   return 99;",
              "+ 5| }",
              "  6| const dup = 0;",
            ].join("\n"),
          );

          const bytesAfterMatch = yield* fs.readFile(target);

          // 0 matches without line fails closed and asks for line or more context.
          const missing = yield* call("ec_ws_replace", {
            path: "noline.ts",
            old: "does-not-exist",
            new: "x",
          });
          expect(missing).toMatchObject({ code: "invalid_request" });
          expect(String((missing as { message: string }).message)).toContain("line");

          // >1 matches without line fails closed without writing and asks for line or more context.
          const ambiguous = yield* call("ec_ws_replace", {
            path: "noline.ts",
            old: "const dup = 0;",
            new: "const dup = 1;",
          });
          expect(ambiguous).toMatchObject({ code: "invalid_request" });
          expect(String((ambiguous as { message: string }).message)).toContain("line");

          // Path confinement still applies when line is omitted.
          const escape = yield* call("ec_ws_replace", {
            path: "../outside.txt",
            old: "a",
            new: "b",
          });
          expect(escape).toMatchObject({ code: "invalid_request" });

          // Character limits still apply when line is omitted with multi-line payload.
          const overOld = yield* call("ec_ws_replace", {
            path: "noline.ts",
            old: "a\n".repeat(32_001),
            new: "ok",
          });
          expect(AiError.isAiError(overOld)).toBe(true);
          const overNew = yield* call("ec_ws_replace", {
            path: "noline.ts",
            old: "const a = 1;",
            new: "b\n".repeat(64_001),
          });
          expect(AiError.isAiError(overNew)).toBe(true);

          expect(yield* fs.readFile(target)).toEqual(bytesAfterMatch);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

const windowsIntegration = it.live.runIf(
  HostProcess.Platform.defaultValue() === "win32" && testPublisherBinary !== undefined,
);
const requireLocalPublisher = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  if (!testPublisherBinary || !NodePath.isAbsolute(testPublisherBinary)) {
    throw new Error(
      "Run native/workspace-publisher/verify.ps1 to supply the locked Cargo artifact.",
    );
  }
  expect(testPublisherSha256).toMatch(/^[a-f0-9]{64}$/i);
  const actual = NodeCrypto.hash("sha256", yield* fs.readFile(testPublisherBinary));
  expect(actual).toBe(testPublisherSha256?.toLowerCase());
  yield* Effect.logInfo(`Handler fixture publisher ${testPublisherBinary} SHA-256 ${actual}`);
});

windowsIntegration(
  "denies a mismatched retained directory before entering the mutation queue",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* requireLocalPublisher;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const other = yield* fs.makeTempDirectoryScoped();
        const reservedDirectory = NodePath.join(root, "src", "auth");
        yield* fs.makeDirectory(reservedDirectory, { recursive: true });
        const configDir = yield* fs.makeTempDirectoryScoped();
        const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), configDir);
        const scope = yield* teamScratchpadScope(parentThreadId).pipe(Effect.provide(configLayer));
        yield* reserveTeamFiles(scope, {
          ownerThreadId: childThreadId,
          ownerLabel: "Fixture owner",
          root,
          files: ["src/auth"],
          mode: "block",
          ttlMinutes: 10,
        }).pipe(Effect.provide(configLayer));
        const open = NodeFS.promises.open;
        const spy = vi
          .spyOn(NodeFS.promises, "open")
          .mockImplementation((path, ...args) => open(path === root ? other : path, ...args));
        yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
        const result = yield* call("ec_ws_replace", {
          path: "src/auth/missing.ts",
          old: "",
          new: "contents",
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot: root,
              publisherIntegration: true,
              configLayer,
              mutationGate: Effect.die("mismatched directory reached mutation"),
              mutationQueue: Effect.die("mismatched directory reached queue"),
            }),
          ),
        );
        expect(result).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("directory identity or access changed"),
        });
        spy.mockRestore();
        const reserved = yield* call("ec_ws_replace", {
          path: "src/auth/missing.ts",
          old: "",
          new: "contents",
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot: root,
              publisherIntegration: true,
              configLayer,
            }),
          ),
        );
        expect(reserved).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("reserved"),
        });
        expect(yield* fs.readDirectory(reservedDirectory)).toEqual([]);
        expect(yield* fs.readDirectory(other)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

windowsIntegration(
  "rechecks the thread's exact writable root while the selected directory is held",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* requireLocalPublisher;
        const fs = yield* FileSystem.FileSystem;
        const project = yield* fs.makeTempDirectoryScoped();
        const additional = NodePath.join(project, "additional");
        yield* fs.makeDirectory(additional);
        let listed = true;
        const open = NodeFS.promises.open;
        const spy = vi.spyOn(NodeFS.promises, "open").mockImplementation(async (path, ...args) => {
          const handle = await open(path, ...args);
          if (path === additional) listed = false;
          return handle;
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
        const result = yield* call("ec_ws_replace", {
          root: additional,
          path: "missing",
          old: "",
          new: "contents",
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot: project,
              publisherIntegration: true,
              getSettings: Effect.sync(() => ({
                ...DEFAULT_SERVER_SETTINGS,
                additionalWorkspaceRoots: listed ? [additional] : [],
              })),
            }),
          ),
        );
        expect(listed).toBe(false);
        expect(result).toMatchObject({
          message: expect.stringContaining("exact configured workspace root"),
        });
        expect(yield* fs.readDirectory(additional)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

// Missing-file creation only exists on Windows servers, so every host runs it with win32 semantics.
it.effect("empty old normalizes safe path spellings and classifies publisher failures", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-create-" });
      const prepared: string[] = [];
      let prepareError: WorkspacePublisherError | undefined;
      let publishError: WorkspacePublisherError | undefined;
      const layer = makeLayer({
        callerId: parentThreadId,
        workspaceRoot: root,
        workspaceFileSystem: {
          prepareMissing: (input) =>
            prepareError !== undefined
              ? Effect.fail(prepareError)
              : Effect.sync(() => {
                  prepared.push(input.relativePath);
                  return {
                    publish:
                      publishError === undefined
                        ? Effect.succeed({
                            relativePath: input.relativePath,
                            line: 1,
                            endLine: 1,
                            removedLines: 0,
                            addedLines: 1,
                            before: "",
                            after: input.newText,
                            contextBefore: [],
                            contextAfter: [],
                            changed: true,
                          })
                        : Effect.fail(publishError),
                  };
                }),
        },
      });
      const create = (path: string) =>
        call("ec_ws_replace", { path, old: "", new: "x" }).pipe(
          Effect.provide(layer),
          Effect.provideService(HostProcess.Platform, "win32"),
        );
      const swapCase = (value: string) =>
        Array.from(value, (char) =>
          char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase(),
        ).join("");
      const winRoot = root.replaceAll("/", "\\");

      for (const [requested, relative] of [
        ["./src/new.ts", "src/new.ts"],
        [".\\src\\back.ts", "src/back.ts"],
        [`${swapCase(winRoot)}\\src\\abs.ts`, "src/abs.ts"],
        [`${winRoot}\\.\\src\\dot.ts`, "src/dot.ts"],
        [`${root.replaceAll("\\", "/")}/src/slash.ts`, "src/slash.ts"],
      ] as const) {
        expect(yield* create(requested), requested).toEqual(
          expect.stringContaining(`OK ${relative}`),
        );
      }
      expect(prepared).toEqual([
        "src/new.ts",
        "src/back.ts",
        "src/abs.ts",
        "src/dot.ts",
        "src/slash.ts",
      ]);

      for (const rejected of [
        "../escape.ts",
        "./../escape.ts",
        "src/\0nul.ts",
        "src/./new.ts",
        "src//new.ts",
        "src/new.ts/",
        "D:outside.ts",
        "src/stream.ts:alt",
        "\\outside\\file.ts",
        "\\\\server\\share\\file.ts",
        `${winRoot}\\\\src\\new.ts`,
        `${winRoot}-sibling\\new.ts`,
        NodePath.join(NodePath.dirname(root), "elsewhere.ts"),
      ]) {
        expect(yield* create(rejected), rejected).toMatchObject({ code: "invalid_request" });
      }
      expect(prepared).toHaveLength(5);

      const failures = [
        [new WorkspacePublisherError({ detail: "Denied.", reason: "denied" }), "capability_denied"],
        [
          new WorkspacePublisherError({ detail: "Helper lost.", reason: "io" }),
          "orchestration_error",
        ],
        [
          new WorkspacePublisherError({ detail: "Bad spelling.", reason: "invalid" }),
          "invalid_request",
        ],
      ] as const;
      for (const [error, code] of failures) {
        prepareError = error;
        expect(yield* create("src/prepare.ts"), `prepare ${error.detail}`).toMatchObject({
          code,
          message: error.detail,
        });
      }
      prepareError = undefined;
      for (const [error, code] of failures) {
        publishError = error;
        expect(yield* create("src/publish.ts"), `publish ${error.detail}`).toMatchObject({
          code,
          message: error.detail,
        });
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("reports an unsupported installation separately from required helper cases", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const result = yield* call("ec_ws_replace", {
        path: "missing",
        old: "",
        new: "contents",
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: parentThreadId,
            workspaceRoot: root,
            publisherIntegration: true,
            publisherBinary: NodePath.join(root, "uninstalled-helper.exe"),
          }),
        ),
      );
      expect(result).toMatchObject({
        message: expect.stringContaining(
          (yield* HostProcess.Platform) === "win32"
            ? "publisher unavailable"
            : "requires a Windows server",
        ),
      });
      expect(yield* fs.readDirectory(root)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

windowsIntegration("opens an independently registered linked worktree beneath a bare project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* requireLocalPublisher;
      const fs = yield* FileSystem.FileSystem;
      const { run } = yield* VcsProcess.VcsProcess;
      const parent = yield* fs.makeTempDirectoryScoped();
      const project = NodePath.join(parent, "repo");
      const worktree = NodePath.join(project, "linked");
      yield* run({
        operation: "fixture.init",
        command: "git",
        args: ["init", "--bare", project],
        cwd: parent,
      });
      yield* run({
        operation: "fixture.link",
        command: "git",
        args: ["--git-dir=.", "worktree", "add", "--orphan", "-b", "linked", worktree],
        cwd: project,
      });
      const response = yield* call("ec_ws_replace", {
        path: "created",
        old: "",
        new: "linked",
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: parentThreadId,
            workspaceRoot: project,
            publisherIntegration: true,
            vcsRun: run,
            shells: {
              [parentThreadId]: {
                ...liveThreadShell(parentThreadId),
                projectId,
                worktreePath: worktree,
              },
            },
          }),
        ),
      );
      expect(response).toEqual(expect.stringContaining("OK created"));
      yield* Effect.logInfo(String(response));
      expect(yield* fs.readFileString(NodePath.join(worktree, "created"))).toBe("linked");

      for (const workspaceRoot of [parent, worktree]) {
        const denied = yield* call("ec_ws_replace", {
          root: worktree,
          path: "unregistered",
          old: "",
          new: "fixture",
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              publisherIntegration: true,
              serverSettings: { ...DEFAULT_SERVER_SETTINGS, additionalWorkspaceRoots: [worktree] },
              vcsRun: run,
            }),
          ),
        );
        expect(denied).toMatchObject({ message: expect.stringContaining("directory protections") });
        expect(yield* fs.exists(NodePath.join(worktree, "unregistered"))).toBe(false);
      }
    }),
  ).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

windowsIntegration(
  "empty old preserves existing files and admits exactly one concurrent creator",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* requireLocalPublisher;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const layer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot: root,
          publisherIntegration: true,
        });
        yield* Effect.gen(function* () {
          const entries = yield* WorkspaceEntries.WorkspaceEntries;
          const indexed = () => entries.search({ cwd: root, query: "winner", limit: 10 });
          expect((yield* indexed()).entries).toHaveLength(0);
          const create = (path: string, content: string) =>
            call("ec_ws_replace", { path, old: "", new: content });
          yield* fs.writeFileString(NodePath.join(root, "existing"), "sentinel");
          const initial = yield* create("empty", "");
          expect(initial).toEqual(expect.stringContaining("OK empty"));
          yield* fs.makeDirectory(NodePath.join(root, "folder"));
          expect(yield* create("folder", "x")).toMatchObject({
            message: expect.stringContaining("Inspect the target before editing"),
          });
          expect(yield* create("empty", "change")).toMatchObject({
            message: expect.stringContaining("already exists and is empty"),
          });
          expect(yield* create("existing", "")).toMatchObject({
            message:
              "Target file already exists and is non-empty; provide a non-empty 'old' block to edit existing content.",
          });
          expect(yield* fs.readFileString(NodePath.join(root, "empty"))).toBe("");
          expect(yield* fs.readFileString(NodePath.join(root, "existing"))).toBe("sentinel");
          expect(yield* create("absent/file", "x")).toMatchObject({
            message: expect.stringContaining("Parent directory"),
          });
          expect(yield* create("../escape", "x")).toMatchObject({ code: "invalid_request" });
          expect(yield* create(".git/config", "x")).toMatchObject({ code: "capability_denied" });
          const responses = yield* Effect.all([create("winner", "one"), create("winner", "two")], {
            concurrency: 2,
          });
          expect(responses.filter((r) => typeof r === "string")).toHaveLength(1);
          expect((yield* indexed()).entries.map((entry) => entry.path)).toEqual(["winner"]);
          expect(yield* fs.readFileString(NodePath.join(root, "winner"))).toBe(
            typeof responses[0] === "string" ? "one" : "two",
          );
          expect((yield* fs.readDirectory(root)).sort()).toEqual([
            "empty",
            "existing",
            "folder",
            "winner",
          ]);
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

windowsIntegration("empty old publishes in the directory accepted before a workspace move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* requireLocalPublisher;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped();
      const root = path.join(parent, "workspace");
      const moved = path.join(parent, "moved");
      yield* fs.makeDirectory(path.join(root, "nested"), { recursive: true });
      const activeEntries = yield* Deferred.make<WorkspaceEntries.WorkspaceEntries["Service"]>();
      const relocate = Effect.gen(function* () {
        yield* fs.rename(root, moved);
        yield* fs.makeDirectory(root);
        yield* fs.writeFileString(path.join(root, "sentinel"), "replacement");
        const entries = yield* Deferred.await(activeEntries);
        const before = yield* entries.search({ cwd: moved, query: "", limit: 20, kind: "file" });
        expect(before.entries).toEqual([]);
      }).pipe(Effect.orDie);
      const response = yield* Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        yield* Deferred.succeed(activeEntries, entries);
        const lookup = (cwd: string) =>
          entries
            .search({ cwd, query: "", limit: 20, kind: "file" })
            .pipe(Effect.map((result) => result.entries.map((entry) => entry.path)));
        expect(yield* lookup(root)).toEqual([]);
        const result = yield* call("ec_ws_replace", {
          path: "nested/new.txt",
          old: "",
          new: "first\r\n",
        });
        if (typeof result === "string") {
          expect(yield* lookup(root)).toEqual(["sentinel"]);
          expect(yield* lookup(moved)).toEqual(["nested/new.txt"]);
        }
        return result;
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: parentThreadId,
            workspaceRoot: root,
            publisherIntegration: true,
            mutationGate: relocate,
          }),
        ),
      );
      expect(response, JSON.stringify(response)).toEqual(
        expect.stringContaining("OK nested/new.txt"),
      );
      expect(yield* fs.readFileString(path.join(moved, "nested/new.txt"))).toBe("first\r\n");
      expect(yield* fs.readDirectory(root)).toEqual(["sentinel"]);
      expect(yield* fs.readFileString(path.join(root, "sentinel"))).toBe("replacement");
      const alias = path.join(parent, "redirect");
      yield* Effect.promise(() => NodeFS.promises.symlink(moved, alias, "junction"));
      const redirected = yield* call("ec_ws_replace", {
        path: "via-alias",
        old: "",
        new: "x",
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: alias })));
      expect(redirected).toMatchObject({ code: "invalid_request" });
      expect(yield* fs.exists(path.join(moved, "via-alias"))).toBe(false);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "WorkspaceToolkit advertised JSON schema stays within the 8472-byte baseline budget",
  () =>
    Effect.sync(() => {
      const entries = Object.values(WorkspaceToolkit.tools).map((tool) => ({
        name: tool.name,
        description: Tool.getDescription(tool) ?? "",
        inputSchema: advertisedJsonSchema(tool),
      }));
      const totalBytes = Buffer.byteLength(JSON.stringify(entries), "utf8");
      expect(totalBytes).toBeLessThanOrEqual(8472);
      const readTool = entries.find((entry) => entry.name === "ec_ws_read")!;
      expect(readTool.description).toContain("<line>| ");
      expect(readTool.description).toContain("ec_ws_replace");
      expect(readTool.inputSchema.properties).toHaveProperty("reads");
      const symbols = entries.find((entry) => entry.name === "ec_ws_symbols")!.inputSchema
        .properties;
      expect(symbols).toHaveProperty("diagnostics");
      expect(symbols).not.toHaveProperty("include_diagnostics");
      expect(symbols).not.toHaveProperty("includeDiagnostics");
      const search = entries.find((entry) => entry.name === "ec_ws_search")!.inputSchema.properties;
      expect(search).toHaveProperty("query");
      expect(search).not.toHaveProperty("pattern");
      const replace = entries.find((entry) => entry.name === "ec_ws_replace")!.inputSchema
        .properties as Record<string, unknown>;
      expect(replace.old).toEqual({ type: "string", maxLength: 64_000 });
      expect(replace.new).toEqual({ type: "string", maxLength: 128_000 });
      expect(Object.keys(replace).sort()).toEqual(["line", "new", "old", "path", "root"]);
    }),
);

it.effect("plain-text workspace outputs materially shrink payloads compared to legacy JSON", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-bytes-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
      const parserSource =
        [
          "// Matches double-quoted strings with escaped quotes or backslashes.",
          'export const QUOTED_RE = /"([^"\\\\]|\\\\.)*"/g;',
          "export const IDENT_RE = /[A-Za-z_][A-Za-z0-9_]*/g;",
        ].join("\n") + "\n";
      const runnerSource =
        'import { QUOTED_RE } from "./parser";\nexport const run = (s: string) => QUOTED_RE.exec(s);\n';
      yield* fs.writeFileString(path.join(workspaceRoot, "src", "parser.ts"), parserSource);
      yield* fs.writeFileString(path.join(workspaceRoot, "src", "runner.ts"), runnerSource);
      yield* fs.writeFileString(path.join(workspaceRoot, "README.md"), "# Demo\n");

      const layer = makeLayer({
        callerId: parentThreadId,
        workspaceRoot,
        vcsRun: (input) =>
          input.args.includes("log")
            ? Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout:
                  "\u001e2026-11-20T17:10:00-05:00\nsrc/parser.ts\u0000src/runner.ts\u0000\u0000\u001e2026-11-19T12:00:00-05:00\nREADME.md\u0000",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              })
            : notGit(input),
      });

      yield* Effect.gen(function* () {
        const mapOut = expectText(yield* call("ec_ws_map", {}));
        const readOut = expectText(yield* call("ec_ws_read", { path: "src/parser.ts" }));
        const searchOut = expectText(
          yield* call("ec_ws_search", { query: "QUOTED_RE", context_lines: 1 }),
        );
        const symbolsOut = expectText(yield* call("ec_ws_symbols", { name: "QUOTED_RE" }));
        const recentOut = expectText(yield* call("ec_ws_recent", { commits: 5 }));
        const replaceOut = expectText(
          yield* call("ec_ws_replace", {
            path: "src/parser.ts",
            line: 2,
            old: '*"/g;',
            new: '*"/gu;',
          }),
        );

        const legacyMapJson = JSON.stringify({
          root: workspaceRoot,
          path: ".",
          truncated: false,
          corpusTruncated: false,
          countComplete: true,
          durationMs: 1,
          filesScanned: 3,
          totalEntries: 4,
          tree: [
            {
              name: "src",
              path: "src",
              kind: "directory",
              children: [
                {
                  name: "parser.ts",
                  path: "src/parser.ts",
                  kind: "file",
                  size: parserSource.length,
                  language: "typescript",
                },
                {
                  name: "runner.ts",
                  path: "src/runner.ts",
                  kind: "file",
                  size: runnerSource.length,
                  language: "typescript",
                },
              ],
            },
            { name: "README.md", path: "README.md", kind: "file", size: 7, language: "markdown" },
          ],
        });
        const legacyReadJson = JSON.stringify({
          path: "src/parser.ts",
          language: "typescript",
          sizeBytes: parserSource.length,
          start_line: 1,
          end_line: 3,
          total_lines: 3,
          truncated: false,
          content: parserSource.trimEnd(),
        });
        const legacySearchJson = JSON.stringify({
          total: 3,
          totalHits: 3,
          durationMs: 1,
          walkDurationMs: 1,
          filesScanned: 3,
          truncated: false,
          corpusTruncated: false,
          countComplete: true,
          hits: [
            {
              file: "src/parser.ts",
              line: 2,
              column: 14,
              context: 'export const QUOTED_RE = /"([^"\\\\]|\\\\.)*"/g;',
              language: "typescript",
              before: ["// Matches double-quoted strings with escaped quotes or backslashes."],
              after: ["export const IDENT_RE = /[A-Za-z_][A-Za-z0-9_]*/g;"],
            },
            {
              file: "src/runner.ts",
              line: 1,
              column: 10,
              context: 'import { QUOTED_RE } from "./parser";',
              language: "typescript",
              before: [],
              after: ["export const run = (s: string) => QUOTED_RE.exec(s);"],
            },
            {
              file: "src/runner.ts",
              line: 2,
              column: 35,
              context: "export const run = (s: string) => QUOTED_RE.exec(s);",
              language: "typescript",
              before: ['import { QUOTED_RE } from "./parser";'],
              after: [],
            },
          ],
        });
        const legacySymbolsJson = JSON.stringify({
          mode: "symbols",
          total: 3,
          totalHits: 3,
          durationMs: 1,
          walkDurationMs: 1,
          filesScanned: 2,
          truncated: false,
          corpusTruncated: false,
          countComplete: true,
          hits: [
            {
              file: "src/parser.ts",
              line: 2,
              column: 8,
              context: 'export const QUOTED_RE = /"([^"\\\\]|\\\\.)*"/g;',
              language: "typescript",
              kind: "definition",
              relationKind: "export",
              identifierTokens: ["quoted", "re"],
              matchRank: 0,
              name: "QUOTED_RE",
            },
            {
              file: "src/runner.ts",
              line: 1,
              column: 10,
              context: 'import { QUOTED_RE } from "./parser";',
              language: "typescript",
              kind: "definition",
              relationKind: "import",
              sourceModule: "./parser",
              identifierTokens: ["quoted", "re"],
              matchRank: 0,
              name: "QUOTED_RE",
            },
            {
              file: "src/runner.ts",
              line: 2,
              column: 35,
              context: "export const run = (s: string) => QUOTED_RE.exec(s);",
              language: "typescript",
              kind: "reference",
              name: "QUOTED_RE",
            },
          ],
        });
        const legacyRecentJson = JSON.stringify({
          is_repository: true,
          commits_scanned: 2,
          truncated: false,
          files: [
            {
              path: "src/parser.ts",
              commit: "aaaa111122223333444455556666777788889999",
              subject: "feat(parser): tighten quoted string regex",
            },
            {
              path: "src/runner.ts",
              commit: "aaaa111122223333444455556666777788889999",
              subject: "feat(parser): tighten quoted string regex",
            },
            {
              path: "README.md",
              commit: "bbbb111122223333444455556666777788889999",
              subject: "docs: add readme",
            },
          ],
        });
        const legacyReplaceJson = JSON.stringify({
          path: "src/parser.ts",
          line: 2,
          before: 'export const QUOTED_RE = /"([^"\\\\]|\\\\.)*"/g;',
          after: 'export const QUOTED_RE = /"([^"\\\\]|\\\\.)*"/gu;',
          contextBefore: ["// Matches double-quoted strings with escaped quotes or backslashes."],
          contextAfter: ["export const IDENT_RE = /[A-Za-z_][A-Za-z0-9_]*/g;"],
          changed: true,
        });

        const bytes = (value: string) => Buffer.byteLength(value, "utf8");
        expect(bytes(mapOut)).toBeLessThan(bytes(legacyMapJson));
        expect(bytes(readOut)).toBeLessThan(bytes(legacyReadJson));
        expect(bytes(searchOut)).toBeLessThan(bytes(legacySearchJson));
        expect(bytes(symbolsOut)).toBeLessThan(bytes(legacySymbolsJson));
        expect(bytes(recentOut)).toBeLessThan(bytes(legacyRecentJson));
        expect(bytes(replaceOut)).toBeLessThan(bytes(legacyReplaceJson));
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace warns on warn-mode peer reservations, blocks block-mode peer reservations without self-blocking, and allows edits after release or TTL expiry",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-replace-res-" });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-ws-replace-res-state-" }),
          ),
        );
        yield* fs.makeDirectory(path.join(workspaceRoot, "src", "auth"), { recursive: true });
        const loginFile = path.join(workspaceRoot, "src", "auth", "login.ts");
        yield* fs.writeFileString(loginFile, "export const step = 'initial';\n");

        const shells: Record<string, OrchestrationV2ThreadShell> = {
          [parentThreadId]: {
            ...liveThreadShell(parentThreadId),
            projectId,
            title: "Orchestrator",
          },
          [childThreadId]: {
            ...liveThreadShell(childThreadId),
            projectId,
            title: "Coder A",
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent",
            },
          },
          [siblingThreadId]: {
            ...liveThreadShell(siblingThreadId),
            projectId,
            title: "Coder B",
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent",
            },
          },
        };

        const layerFor = (callerId: ThreadId) =>
          makeLayer({
            callerId,
            subagent: callerId !== parentThreadId,
            workspaceRoot,
            shells,
            configLayer,
          });

        yield* TestClock.adjust(Duration.millis(Date.UTC(2026, 10, 18, 18, 0, 0)));

        const scope = yield* teamScratchpadScope(parentThreadId).pipe(Effect.provide(configLayer));

        // 1. Block-mode reservation by Coder A: Coder A can edit without warning; Coder B gets capability_denied and file is untouched.
        const blockRes = yield* reserveTeamFiles(scope, {
          ownerThreadId: childThreadId,
          ownerLabel: "Coder A",
          root: workspaceRoot,
          files: ["src/auth"],
          mode: "block",
          ttlMinutes: 10,
        }).pipe(Effect.provide(configLayer));

        const selfEdit = expectText(
          yield* call("ec_ws_replace", {
            path: "src/auth/login.ts",
            line: 1,
            old: "'initial'",
            new: "'by-owner'",
          }).pipe(Effect.provide(layerFor(childThreadId))),
        );
        expect(selfEdit).toContain("OK src/auth/login.ts (1 replacement");
        expect(selfEdit).not.toContain("WARN reservation");
        expect(yield* fs.readFileString(loginFile)).toBe("export const step = 'by-owner';\n");

        const blockedPeer = yield* call("ec_ws_replace", {
          path: "src/auth/login.ts",
          line: 1,
          old: "'by-owner'",
          new: "'blocked-peer'",
        }).pipe(Effect.provide(layerFor(siblingThreadId)));
        expect(blockedPeer).toMatchObject({ code: "capability_denied" });
        const blockedMessage = String((blockedPeer as { message: string }).message);
        expect(blockedMessage).toContain("Coder A");
        expect(blockedMessage).toContain(childThreadId);
        expect(blockedMessage).toContain("block");
        expect(blockedMessage).toContain("src/auth/login.ts");
        expect(blockedMessage).toContain(blockRes.reservation.id);
        expect(yield* fs.readFileString(loginFile)).toBe("export const step = 'by-owner';\n");

        // 2. Downgrade to warn mode: Coder B can edit and receives structured warning naming owner, mode, path, and reservation id.
        const warnRes = yield* reserveTeamFiles(scope, {
          ownerThreadId: childThreadId,
          ownerLabel: "Coder A",
          reservationId: blockRes.reservation.id,
          root: workspaceRoot,
          files: ["src/auth"],
          mode: "warn",
          ttlMinutes: 5,
        }).pipe(Effect.provide(configLayer));

        const warnedPeer = expectText(
          yield* call("ec_ws_replace", {
            path: "src/auth/login.ts",
            line: 1,
            old: "'by-owner'",
            new: "'warned-peer'",
          }).pipe(Effect.provide(layerFor(siblingThreadId))),
        );
        expect(warnedPeer).toContain("OK src/auth/login.ts (1 replacement");
        expect(warnedPeer).toContain(
          `WARN reservation '${warnRes.reservation.id}' (mode=warn) on src/auth/login.ts: owned by Coder A (${childThreadId})`,
        );
        expect(yield* fs.readFileString(loginFile)).toBe("export const step = 'warned-peer';\n");

        // 3. TTL expiry clears warning; explicit release also clears block reservation.
        yield* TestClock.adjust(Duration.minutes(6));
        const afterExpiry = expectText(
          yield* call("ec_ws_replace", {
            path: "src/auth/login.ts",
            line: 1,
            old: "'warned-peer'",
            new: "'after-expiry'",
          }).pipe(Effect.provide(layerFor(siblingThreadId))),
        );
        expect(afterExpiry).not.toContain("WARN reservation");

        const secondBlock = yield* reserveTeamFiles(scope, {
          ownerThreadId: childThreadId,
          ownerLabel: "Coder A",
          root: workspaceRoot,
          files: ["src/auth/login.ts"],
          mode: "block",
        }).pipe(Effect.provide(configLayer));
        yield* releaseTeamReservation(scope, {
          callerThreadId: childThreadId,
          reservationId: secondBlock.reservation.id,
        }).pipe(Effect.provide(configLayer));

        const afterRelease = expectText(
          yield* call("ec_ws_replace", {
            path: "src/auth/login.ts",
            line: 1,
            old: "'after-expiry'",
            new: "'after-release'",
          }).pipe(Effect.provide(layerFor(siblingThreadId))),
        );
        expect(afterRelease).toContain("OK src/auth/login.ts (1 replacement");
        expect(afterRelease).not.toContain("WARN reservation");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_read caps single and batched responses at ACP_INLINE_CAP_BYTES for antigravity and acpRegistry callers with a larger cap for other callers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-read-acp-cap-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });

        const largeLines = Array.from(
          { length: 200 },
          (_, index) => `export const ENTRY_${index + 1} = "${"v".repeat(90)}-${index + 1}";`,
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "large.ts"),
          `${largeLines.join("\n")}\n`,
        );

        const makePart = (label: string) =>
          `${Array.from(
            { length: 60 },
            (_, index) => `export const ${label}_${index + 1} = "${"p".repeat(85)}";`,
          ).join("\n")}\n`;
        yield* fs.writeFileString(path.join(workspaceRoot, "src", "part1.ts"), makePart("P1"));
        yield* fs.writeFileString(path.join(workspaceRoot, "src", "part2.ts"), makePart("P2"));
        yield* fs.writeFileString(path.join(workspaceRoot, "src", "part3.ts"), makePart("P3"));

        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "emoji-line.ts"),
          `export const EMOJI = "${"😀".repeat(4_000)}";\nexport const AFTER = 2;\n`,
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "wide.ts"),
          `${Array.from({ length: 80 }, () => `"${"é".repeat(500)}"`).join("\n")}\n`,
        );

        const devinInstanceId = ProviderInstanceId.make("devin-acp");
        const claudeCustomId = ProviderInstanceId.make("claude-work");
        const customSettings: ServerSettingsModel = {
          ...DEFAULT_SERVER_SETTINGS,
          additionalWorkspaceRoots: [],
          providerInstances: {
            [devinInstanceId]: {
              driver: ProviderDriverKind.make("acpRegistry"),
            },
            [claudeCustomId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
            },
          },
        };

        // 1. Antigravity caller paginates single-file read inline with next_start_line <= 10 KiB per page.
        yield* Effect.gen(function* () {
          const collected: string[] = [];
          let cursorLine: number | undefined = 1;
          let pages = 0;
          while (cursorLine !== undefined) {
            pages += 1;
            const page = expectText(
              yield* call("ec_ws_read", {
                path: "src/large.ts",
                ...(cursorLine === 1 ? {} : { start_line: cursorLine }),
              }),
            );
            expect(Buffer.byteLength(page, "utf8")).toBeLessThanOrEqual(ACP_INLINE_CAP_BYTES);
            const rows = page.split("\n");
            const header = rows[0]!;
            for (const row of rows.slice(1)) {
              collected.push(row.replace(/^\d+\| /, ""));
            }
            const nextMatch = /next_start_line=(\d+)/.exec(header);
            if (nextMatch !== null) {
              expect(header).toContain("truncated");
              cursorLine = Number(nextMatch[1]);
            } else {
              cursorLine = undefined;
            }
          }
          expect(pages).toBeGreaterThan(1);
          expect(collected).toEqual(largeLines);

          // Single huge emoji line clips cleanly within ACP_INLINE_CAP_BYTES without lone surrogates.
          const emojiCapped = expectText(yield* call("ec_ws_read", { path: "src/emoji-line.ts" }));
          expect(Buffer.byteLength(emojiCapped, "utf8")).toBeLessThanOrEqual(ACP_INLINE_CAP_BYTES);
          const [emojiHeader, emojiBody] = emojiCapped.split("\n");
          expect(emojiHeader).toContain("src/emoji-line.ts L1-1/2");
          expect(emojiHeader).toContain("truncated, line_truncated, next_start_line=2");
          expect(emojiBody!.endsWith("…")).toBe(true);
          expect(emojiCapped).not.toContain("\uFFFD");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              workspaceRoot,
            }),
          ),
        );

        // 2. Custom acpRegistry caller (devin-acp) caps batched reads inline at ACP_REGISTRY_INLINE_CAP_BYTES (7.5 KiB) with fair-share prefixes across all slices.
        yield* Effect.gen(function* () {
          const batch = expectText(
            yield* call("ec_ws_read", {
              reads: [{ path: "src/part1.ts" }, { path: "src/part2.ts" }, { path: "src/part3.ts" }],
            }),
          );
          expect(Buffer.byteLength(batch, "utf8")).toBeLessThanOrEqual(
            ACP_REGISTRY_INLINE_CAP_BYTES,
          );
          const batchBlocks = batch.split("\n\n");
          expect(batchBlocks).toHaveLength(3);
          for (const [idx, partName] of [
            "src/part1.ts",
            "src/part2.ts",
            "src/part3.ts",
          ].entries()) {
            const rows = batchBlocks[idx]!.split("\n");
            expect(rows[0]).toMatch(
              new RegExp(
                `^${partName.replaceAll(".", "\\.")} L1-\\d+\\/60 \\(typescript, \\d+B, truncated, next_start_line=\\d+\\)$`,
              ),
            );
            expect(rows.length).toBeGreaterThan(2);
          }

          // >64 KiB uncapped batch slice still caps inline to <=7.5 KiB for acpRegistry callers instead of erroring.
          const wideBatch = expectText(
            yield* call("ec_ws_read", {
              reads: [{ path: "src/wide.ts", start_line: 1, max_lines: 80 }],
            }),
          );
          expect(Buffer.byteLength(wideBatch, "utf8")).toBeLessThanOrEqual(
            ACP_REGISTRY_INLINE_CAP_BYTES,
          );
          expect(wideBatch).toContain("truncated, next_start_line=");

          // Path escape in a later batch entry is still rejected before returning partial data.
          const escaped = yield* call("ec_ws_read", {
            reads: [{ path: "src/part1.ts" }, { path: "../outside.ts" }],
          });
          expect(escaped).toMatchObject({ code: "invalid_request" });
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              providerInstanceId: devinInstanceId,
              serverSettings: customSettings,
              workspaceRoot,
            }),
          ),
        );

        // 3. Non-ACP callers (codex, custom claudeAgent, and unregistered provider) use the universal cap.
        for (const nonAcpLayer of [
          makeLayer({
            callerId: parentThreadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            workspaceRoot,
          }),
          makeLayer({
            callerId: parentThreadId,
            providerInstanceId: claudeCustomId,
            serverSettings: customSettings,
            workspaceRoot,
          }),
          makeLayer({
            callerId: parentThreadId,
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            providers: [],
            workspaceRoot,
          }),
        ]) {
          yield* Effect.gen(function* () {
            const uncappedSingle = expectText(
              yield* call("ec_ws_read", { path: "src/large.ts", max_lines: 200 }),
            );
            expect(Buffer.byteLength(JSON.stringify(uncappedSingle))).toBeLessThanOrEqual(16_384);
            expect(uncappedSingle.split("\n")[0]).toMatch(/^src\/large\.ts L1-\d+\/200 /);
            expect(uncappedSingle).toContain("next_start_line=");

            const uncappedBatch = expectText(
              yield* call("ec_ws_read", {
                reads: [
                  { path: "src/part1.ts" },
                  { path: "src/part2.ts" },
                  { path: "src/part3.ts" },
                ],
              }),
            );
            expect(Buffer.byteLength(JSON.stringify(uncappedBatch))).toBeLessThanOrEqual(16_384);
            expect(uncappedBatch).toContain("src/part3.ts L1-");
          }).pipe(Effect.provide(nonAcpLayer));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search caps inline responses at ACP_INLINE_CAP_BYTES for antigravity and acpRegistry callers and paginates via next_cursor",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-search-acp-cap-",
        });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });

        const fileLines: string[] = [];
        const indexedMatches: Array<{
          readonly path: string;
          readonly lineNumber: number;
          readonly lineContent: string;
          readonly matchRanges: ReadonlyArray<{ readonly start: number; readonly end: number }>;
        }> = [];
        for (let index = 0; index < 45; index += 1) {
          const baseLine = fileLines.length + 1;
          fileLines.push(`const before_${index + 1} = "${"b".repeat(120)}";`);
          const hitLine = `export const inlineNeedle_${index + 1} = "${"m".repeat(140)}-${index + 1}";`;
          fileLines.push(hitLine);
          fileLines.push(`const after_${index + 1} = "${"a".repeat(120)}";`);
          indexedMatches.push({
            path: "src/targets.ts",
            lineNumber: baseLine + 1,
            lineContent: hitLine,
            matchRanges: [{ start: 13, end: 25 }],
          });
        }
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "targets.ts"),
          `${fileLines.join("\n")}\n`,
        );

        const devinInstanceId = ProviderInstanceId.make("devin-acp");
        const customSettings: ServerSettingsModel = {
          ...DEFAULT_SERVER_SETTINGS,
          additionalWorkspaceRoots: [],
          providerInstances: {
            [devinInstanceId]: {
              driver: ProviderDriverKind.make("acpRegistry"),
            },
          },
        };

        const extractHitBodies = (text: string): string[] =>
          text
            .split("\n")
            .filter((line) => /^  \d+:\d+\| /.test(line))
            .map((line) => line.replace(/^  \d+:\d+\| /, ""));

        for (const searchLayer of [
          // Directory walk path (antigravity)
          makeLayer({
            callerId: parentThreadId,
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            workspaceRoot,
          }),
          // Indexed WorkspaceEntries path (custom acpRegistry instance)
          makeLayer({
            callerId: parentThreadId,
            providerInstanceId: devinInstanceId,
            serverSettings: customSettings,
            workspaceSearchContents: () =>
              Effect.succeed({ matches: indexedMatches, truncated: false }),
            workspaceRoot,
          }),
        ]) {
          yield* Effect.gen(function* () {
            const seen: string[] = [];
            let cursor: string | undefined;
            let pages = 0;
            do {
              pages += 1;
              const page = expectText(
                yield* call("ec_ws_search", {
                  query: "inlineNeedle",
                  literal: true,
                  context_lines: 1,
                  ...(cursor === undefined ? {} : { cursor }),
                }),
              );
              expect(Buffer.byteLength(page, "utf8")).toBeLessThanOrEqual(ACP_INLINE_CAP_BYTES);
              seen.push(...extractHitBodies(page));
              const header = page.split("\n")[0]!;
              const cursorMatch = /next_cursor=(\d+)/.exec(header);
              if (cursorMatch !== null) {
                expect(header).toContain("truncated");
                cursor = cursorMatch[1]!;
              } else {
                cursor = undefined;
              }
            } while (cursor !== undefined);

            expect(pages).toBeGreaterThan(1);
            expect(seen).toHaveLength(45);
            expect(new Set(seen).size).toBe(45);
            expect(seen[0]).toContain("inlineNeedle_1 ");
            expect(seen[44]).toContain("inlineNeedle_45 ");

            // Single-file fast path also honors ACP_INLINE_CAP_BYTES.
            const singleFilePage = expectText(
              yield* call("ec_ws_search", {
                query: "inlineNeedle",
                path: "src/targets.ts",
                literal: true,
                context_lines: 1,
              }),
            );
            expect(Buffer.byteLength(singleFilePage, "utf8")).toBeLessThanOrEqual(
              ACP_INLINE_CAP_BYTES,
            );
            expect(singleFilePage.split("\n")[0]).toMatch(
              /^\d+\/45 hits, truncated, next_cursor=\d+$/,
            );
          }).pipe(Effect.provide(searchLayer));
        }

        // Non-ACP callers also respect the universal 9,000-byte anti-spill cap and paginate cleanly.
        yield* Effect.gen(function* () {
          const seen: string[] = [];
          let cursor: string | undefined;
          let pages = 0;
          do {
            pages += 1;
            const page = expectText(
              yield* call("ec_ws_search", {
                query: "inlineNeedle",
                literal: true,
                limit: 50,
                context_lines: 1,
                ...(cursor === undefined ? {} : { cursor }),
              }),
            );
            expect(Buffer.byteLength(page, "utf8")).toBeLessThanOrEqual(9_000);
            seen.push(...extractHitBodies(page));
            const header = page.split("\n")[0]!;
            const cursorMatch = /next_cursor=(\d+)/.exec(header);
            cursor = cursorMatch === null ? undefined : cursorMatch[1]!;
          } while (cursor !== undefined);

          expect(pages).toBeGreaterThan(1);
          expect(seen).toHaveLength(45);
          expect(new Set(seen).size).toBe(45);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "ec_diff pages and filters a durable saved patch without reaching into another team or the reused worktree",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-receipt-" });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-ws-receipt-state-" }),
          ),
        );
        const receiptId = "rcpt_saved";
        const first = [
          'diff --git "a/src/app one.ts" "b/src/app one.ts"',
          '--- "a/src/app one.ts"',
          '+++ "b/src/app one.ts"',
          "@@ -1 +1 @@",
          "-launch-time value",
          "+task value",
        ];
        const second = [
          'diff --git "a/other.txt " "b/other.txt "',
          "new file mode 100644",
          "--- /dev/null",
          '+++ "b/other.txt "',
          "@@ -0,0 +1 @@",
          "+task added this",
        ];
        const literalPatches = (
          [
            [" ", " ", " "],
            ["line1\nline2.txt", "line1\\nline2.txt", '"line1\\nline2.txt"'],
            ["a\rb.txt", "a\\rb.txt", '"a\\rb.txt"'],
            ["ctrl\x01.txt", "ctrl\\001.txt", '"ctrl\\001.txt"'],
            [
              "bell\x07\x08\x0b\x0c\x1b\x7f.txt",
              "bell\\a\\b\\v\\f\\033\\177.txt",
              '"bell\\a\\b\\v\\f\\033\\177.txt"',
            ],
            ["café.txt", "caf\\303\\251.txt", "café.txt"],
            [
              "sep\u0085\u2028\u2029.txt",
              "sep\\302\\205\\342\\200\\250\\342\\200\\251.txt",
              '"sep\\302\\205\\342\\200\\250\\342\\200\\251.txt"',
            ],
            ["a\nb", "a\\nb", '"a\\nb"'],
            ['"a\\nb"', '\\"a\\\\nb\\"', '"\\"a\\\\nb\\""'],
            [".agents\\notes.txt", ".agents\\\\notes.txt", '"'.concat(".agents\\\\notes.txt", '"')],
          ] as const
        ).map(([file, encoded, display]) => ({
          file,
          encoded,
          display,
          lines: [
            `diff --git "a/${encoded}" "b/${encoded}"`,
            "new file mode 100644",
            "--- /dev/null",
            `+++ "b/${encoded}"`,
            "@@ -0,0 +1 @@",
            "+literal filename",
          ],
        }));
        const patch = [...first, ...second, ...literalPatches.flatMap(({ lines }) => lines)].join(
          "\n",
        );
        const receipt = {
          id: receiptId,
          taskId: NodeId.make("node:receipt-saved"),
          childThreadId,
          baseSha: "a".repeat(40),
          headSha: "a".repeat(40),
          ownerRole: "coder" as const,
          root: TrimmedNonEmptyString.make(workspaceRoot),
          files: ["src/app one.ts", "other.txt "],
          additions: 2,
          deletions: 1,
          checks: [],
          status: "passed" as const,
          completedAt: "2026-11-24T12:00:00.000Z",
        };
        const transitionReceiptId = "rcpt_file_type_transition";
        const transitionFile = "pointer";
        const transition = [
          "diff --git a/pointer b/pointer",
          "deleted file mode 100644",
          "--- a/pointer",
          "+++ /dev/null",
          "@@ -1 +0,0 @@",
          "-file contents",
          "diff --git a/pointer b/pointer",
          "new file mode 120000",
          "--- /dev/null",
          "+++ b/pointer",
          "@@ -0,0 +1 @@",
          "+link target",
          "\\ No newline at end of file",
        ];
        const posixReceiptId = "rcpt_posix_drive_dir";
        const posixDriveLines = [
          "diff --git a/C:/guide.md b/C:/guide.md",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/C:/guide.md",
          "@@ -0,0 +1 @@",
          "+posix guide",
        ];
        const posixAppLines = [
          "diff --git a/src/app.ts b/src/app.ts",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/src/app.ts",
          "@@ -0,0 +1 @@",
          "+posix app",
        ];
        const posixOtherLines = [
          "diff --git a/other.txt b/other.txt",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/other.txt",
          "@@ -0,0 +1 @@",
          "+other",
        ];
        const posixPatch = [...posixDriveLines, ...posixAppLines, ...posixOtherLines].join("\n");
        const windowsReceiptId = "rcpt_windows_root";
        const windowsFileLines = [
          "diff --git a/src/app.ts b/src/app.ts",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/src/app.ts",
          "@@ -0,0 +1 @@",
          "+windows file",
        ];
        const windowsOtherLines = [
          "diff --git a/other.txt b/other.txt",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/other.txt",
          "@@ -0,0 +1 @@",
          "+windows other",
        ];
        const windowsPatch = [...windowsFileLines, ...windowsOtherLines].join("\n");
        const largeReceiptId = "rcpt_large";
        const longReceiptLine = '"\\🌱'.repeat(3_000);
        const lastFile = path.join(workspaceRoot, "z-last.txt");
        const largeDelta = yield* Effect.gen(function* () {
          const { execute } = yield* GitVcsDriver.GitVcsDriver;
          const git = (...args: string[]) =>
            execute({ operation: "WorkspaceHandlersTest.git", cwd: workspaceRoot, args });
          yield* git("init");
          yield* git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "Initial",
          );
          const parsed = yield* execute({
            operation: "WorkspaceHandlersTest.savedPatchNumstat",
            cwd: workspaceRoot,
            args: ["-c", "core.quotePath=false", "apply", "--numstat", "-z"],
            stdin: `${patch}\n`,
            allowNonZeroExit: true,
          });
          expect(parsed.exitCode, parsed.stderr).toBe(0);
          expect(parsed.stdout.split("\0")).toEqual([
            "1\t1\tsrc/app one.ts",
            "1\t0\tother.txt ",
            ...literalPatches.map(({ file }) => `1\t0\t${file}`),
            "",
          ]);
          const parsedPosix = yield* execute({
            operation: "WorkspaceHandlersTest.savedPosixNumstat",
            cwd: workspaceRoot,
            args: ["-c", "core.quotePath=false", "apply", "--numstat", "-z"],
            stdin: `${posixPatch}\n`,
            allowNonZeroExit: true,
          });
          expect(parsedPosix.exitCode, parsedPosix.stderr).toBe(0);
          expect(parsedPosix.stdout.split("\0")).toEqual([
            "1\t0\tC:/guide.md",
            "1\t0\tsrc/app.ts",
            "1\t0\tother.txt",
            "",
          ]);
          yield* fs.writeFileString(lastFile, "before\n");
          const baseline = yield* captureDelegatedTaskGitBaseline(execute, workspaceRoot);
          const contents = `${"x".repeat(150)}\n`.repeat(400);
          yield* fs.writeFileString(
            path.join(workspaceRoot, "a-first.txt"),
            `${longReceiptLine}\n${contents}`,
          );
          yield* fs.writeFileString(path.join(workspaceRoot, "b-second.txt"), contents);
          yield* fs.writeFileString(lastFile, "after\nextra\n");
          return yield* compareDelegatedTaskGitBaseline(execute, workspaceRoot, baseline);
        }).pipe(
          Effect.provide(
            GitVcsDriver.layer.pipe(
              Layer.provide(
                Layer.mergeAll(configLayer, VcsProcess.layer, PlatformNodeCrypto.layer),
              ),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const scope = yield* teamScratchpadScope(parentThreadId);
          yield* recordTeamCompletionReceipt(
            scope,
            {
              ...receipt,
              id: transitionReceiptId,
              taskId: NodeId.make("node:receipt-file-type-transition"),
              files: [transitionFile],
              additions: 1,
              deletions: 1,
            },
            { patch: transition.join("\n"), terminalKey: "type-transition", sealed: true },
          );
          yield* recordTeamCompletionReceipt(
            scope,
            {
              ...receipt,
              id: posixReceiptId,
              taskId: NodeId.make("node:receipt-posix-drive-dir"),
              root: TrimmedNonEmptyString.make("/posix-repo"),
              files: ["C:/guide.md", "src/app.ts", "other.txt"],
              additions: 3,
              deletions: 0,
            },
            { patch: posixPatch, terminalKey: "posix-drive-dir", sealed: true },
          );
          yield* recordTeamCompletionReceipt(
            scope,
            {
              ...receipt,
              id: windowsReceiptId,
              taskId: NodeId.make("node:receipt-windows-root"),
              root: TrimmedNonEmptyString.make("C:\\windows-repo"),
              files: ["src/app.ts", "other.txt"],
              additions: 2,
              deletions: 0,
            },
            { patch: windowsPatch, terminalKey: "windows-root", sealed: true },
          );
          yield* recordTeamCompletionReceipt(
            scope,
            {
              ...receipt,
              id: largeReceiptId,
              taskId: NodeId.make("node:large-receipt"),
              files: largeDelta.files,
              additions: largeDelta.additions,
              deletions: largeDelta.deletions,
            },
            { patch: largeDelta.patch, terminalKey: "large-terminal", sealed: true },
          );
          yield* fs.writeFileString(lastFile, "later task value\n");
          yield* recordTeamCompletionReceipt(
            scope,
            {
              ...receipt,
              root: TrimmedNonEmptyString.make("/posix-saved-repo"),
              files: [...receipt.files, ...literalPatches.map(({ file }) => file)],
              additions: receipt.additions + literalPatches.length,
            },
            { patch, terminalKey: "saved-terminal", sealed: true },
          );
          yield* fs.makeDirectory(path.join(workspaceRoot, "src"));
          yield* fs.writeFileString(
            path.join(workspaceRoot, "src", "app one.ts"),
            "later task value\n",
          );
          for (let index = 0; index < MAX_TEAM_RECEIPTS + 1; index += 1) {
            yield* recordTeamCompletionReceipt(scope, {
              ...receipt,
              id: `rcpt_new_${index}`,
              taskId: NodeId.make(`node:receipt-new-${index}`),
            });
          }
          const recent = yield* listTeamCompletionReceipts(scope);
          expect(recent).toHaveLength(MAX_TEAM_RECEIPTS);
          expect(recent.map(({ id }) => id)).not.toContain(receiptId);
        }).pipe(Effect.provide(configLayer));

        const otherTeam = ThreadId.make("thread:ws-other-team");
        const shells = {
          [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
          [childThreadId]: {
            ...liveThreadShell(childThreadId),
            projectId,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent" as const,
            },
          },
          [otherTeam]: { ...liveThreadShell(otherTeam), projectId },
        };
        const layerFor = (callerId: ThreadId) =>
          makeLayer({ callerId, configLayer, shells, workspaceRoot });

        yield* Effect.gen(function* () {
          const full = yield* call("ec_diff", { receiptId });
          expect(full).toEqual(expect.any(String));
          expect(expectText(full).split("\n").slice(1).join("\n")).toBe(patch);
          for (const root of [workspaceRoot, path.join(workspaceRoot, "missing-checkout")]) {
            expect(yield* call("ec_diff", { receiptId, root, maxLines: 2000, force: true })).toBe(
              full,
            );
          }
          const page = expectText(yield* call("ec_diff", { receiptId, maxLines: 6 }));
          expect(page.split("\n")[0]).toContain("next_cursor=6");
          expect(page.split("\n").slice(1)).toEqual(first);
          const last = expectText(yield* call("ec_diff", { receiptId, cursor: "6", maxLines: 6 }));
          expect(last.split("\n").slice(1)).toEqual(second);
          const filtered = expectText(yield* call("ec_diff", { receiptId, paths: ["src/"] }));
          expect(filtered.split("\n").slice(1)).toEqual(first);
          for (const prefix of ["./src", "a/../src"]) {
            expect(yield* call("ec_diff", { receiptId, paths: [prefix] })).toContain(
              "Diff is unchanged",
            );
            expect(yield* call("ec_diff", { receiptId, paths: [prefix], force: true })).toBe(
              filtered,
            );
          }
          expect(yield* call("ec_diff", { receiptId, paths: ["."], force: true })).toBe(full);
          const stat = expectText(
            yield* call("ec_diff", { receiptId, paths: ["src/app one.ts"], statOnly: true }),
          );
          expect(stat).toContain("src/app one.ts");
          expect(stat).toContain("1 insertion(+), 1 deletion(-)");
          expect(stat).not.toContain("other.txt");
          expect(stat).not.toContain("task value");
          const diffThroughTransport = (file: string, statOnly: boolean) => {
            const sanitized = sanitizeToolArguments(
              "ec_diff",
              { receiptId, paths: [file], statOnly },
              { defaultRoot: workspaceRoot, allowedRoots: [workspaceRoot], platform: "win32" },
            );
            return call("ec_diff", sanitized.args);
          };
          for (const { file, encoded, display, lines } of [
            ...literalPatches,
            { file: "other.txt ", encoded: "other.txt ", display: "other.txt ", lines: second },
          ]) {
            const selected = yield* diffThroughTransport(file, false);
            const stats = yield* diffThroughTransport(file, true);
            expect
              .soft(
                typeof selected === "string" ? selected.split("\n").slice(1).join("\n") : selected,
                `patch filter for ${encoded}`,
              )
              .toBe(lines.join("\n"));
            expect
              .soft(
                typeof stats === "string" ? stats.split("\n").slice(1).join("\n") : stats,
                `stat filter for ${encoded}`,
              )
              .toBe(` ${display} | +1 -0\n 1 file changed, 1 insertion(+), 0 deletions(-)`);
          }
          const newlineStatPage1 = expectText(
            yield* call("ec_diff", {
              receiptId,
              paths: ["line1\nline2.txt"],
              statOnly: true,
              maxLines: 1,
            }),
          ).split("\n");
          expect(newlineStatPage1[0]).toContain("L1-1/2");
          expect(newlineStatPage1[0]).toContain("next_cursor=1");
          expect(newlineStatPage1.slice(1)).toEqual([' "line1\\nline2.txt" | +1 -0']);
          const newlineStatPage2 = expectText(
            yield* call("ec_diff", {
              receiptId,
              paths: ["line1\nline2.txt"],
              statOnly: true,
              maxLines: 1,
              cursor: "1",
            }),
          ).split("\n");
          expect(newlineStatPage2[0]).toContain("L2-2/2");
          expect(newlineStatPage2[0]).not.toContain("next_cursor=");
          expect(newlineStatPage2.slice(1)).toEqual([
            " 1 file changed, 1 insertion(+), 0 deletions(-)",
          ]);
          const unicodeSepPageRaw = expectText(
            yield* call("ec_diff", {
              receiptId,
              paths: ["sep\u0085\u2028\u2029.txt"],
              statOnly: true,
              maxLines: 1,
            }),
          );
          expect(unicodeSepPageRaw).not.toContain("\u0085");
          expect(unicodeSepPageRaw).not.toContain("\u2028");
          expect(unicodeSepPageRaw).not.toContain("\u2029");
          const unicodeSepPage = unicodeSepPageRaw.split("\n");
          expect(unicodeSepPage[0]).toContain("L1-1/2");
          expect(unicodeSepPage[0]).toContain("next_cursor=1");
          expect(unicodeSepPage.slice(1)).toEqual([
            ' "sep\\302\\205\\342\\200\\250\\342\\200\\251.txt" | +1 -0',
          ]);
          const quoteDistinctStats = expectText(
            yield* call("ec_diff", {
              receiptId,
              paths: ["a\nb", '"a\\nb"'],
              statOnly: true,
            }),
          )
            .split("\n")
            .slice(1);
          expect(quoteDistinctStats).toEqual([
            ' "\\"a\\\\nb\\"" | +1 -0',
            ' "a\\nb" | +1 -0',
            " 2 files changed, 2 insertions(+), 0 deletions(-)",
          ]);

          const transitionInput = { receiptId: transitionReceiptId, paths: [transitionFile] };
          const transitionDiff = expectText(yield* call("ec_diff", transitionInput));
          const transitionStats = expectText(
            yield* call("ec_diff", { ...transitionInput, statOnly: true }),
          );
          expect.soft(transitionDiff.split("\n").slice(1)).toEqual(transition);
          expect
            .soft(transitionStats.split("\n").slice(1))
            .toEqual([" pointer | +1 -1", " 1 file changed, 1 insertion(+), 1 deletion(-)"]);

          const lastChange = "diff --git a/z-last.txt b/z-last.txt";
          expect(largeDelta.files).toEqual(["a-first.txt", "b-second.txt", "z-last.txt"]);
          const pages: string[] = [];
          let nextCursor: string | undefined;
          const bounded = expectText(
            yield* call("ec_diff", { receiptId: largeReceiptId, maxLines: 500 }),
          );
          expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(16_384);
          expect(bounded.split("\n")[0]).toContain("next_cursor=");
          do {
            const output = expectText(
              yield* call("ec_diff", {
                receiptId: largeReceiptId,
                ...(nextCursor === undefined ? {} : { cursor: nextCursor }),
                maxLines: 150,
              }),
            );
            expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(16_384);
            const [header, ...rows] = output.split("\n");
            if (nextCursor?.includes(":")) pages.push((pages.pop() ?? "") + (rows.shift() ?? ""));
            pages.push(...rows);
            nextCursor = /next_cursor=([\d:]+)/.exec(header!)?.[1];
          } while (nextCursor !== undefined);
          const lastPatch = pages.slice(pages.indexOf(lastChange));
          expect(lastPatch.slice(0, 3)).toEqual([
            lastChange,
            "--- a/z-last.txt",
            "+++ b/z-last.txt",
          ]);
          expect(lastPatch.slice(-3)).toEqual(["-before", "+after", "+extra"]);
          expect(pages.join("\n")).toBe(largeDelta.patch.trimEnd());

          const selected = expectText(
            yield* call("ec_diff", { receiptId: largeReceiptId, paths: ["z-last.txt"] }),
          );
          expect(selected.split("\n").slice(1)).toEqual(lastPatch);
          const selectedStat = expectText(
            yield* call("ec_diff", {
              receiptId: largeReceiptId,
              paths: ["z-last.txt"],
              statOnly: true,
            }),
          );
          expect(selectedStat.split("\n").slice(1)).toEqual([
            " z-last.txt | +2 -1",
            " 1 file changed, 2 insertions(+), 1 deletion(-)",
          ]);
          const allStats = expectText(
            yield* call("ec_diff", { receiptId: largeReceiptId, statOnly: true }),
          );
          expect(allStats.split("\n").slice(1)).toEqual([
            " a-first.txt | +401 -0",
            " b-second.txt | +400 -0",
            " z-last.txt | +2 -1",
            " 3 files changed, 803 insertions(+), 1 deletion(-)",
          ]);

          const posixGuideDiff = expectText(
            yield* call("ec_diff", { receiptId: posixReceiptId, paths: ["C:/guide.md"] }),
          );
          expect(posixGuideDiff.split("\n").slice(1)).toEqual(posixDriveLines);
          const sanitizedPosixGuide = expectText(
            yield* call(
              "ec_diff",
              sanitizeToolArguments(
                "ec_diff",
                { receiptId: posixReceiptId, paths: ["C:/guide.md"], force: true },
                { defaultRoot: workspaceRoot, allowedRoots: [workspaceRoot], platform: "win32" },
              ).args,
            ),
          );
          expect(sanitizedPosixGuide.split("\n").slice(1)).toEqual(posixDriveLines);
          const posixGuideStat = expectText(
            yield* call("ec_diff", {
              receiptId: posixReceiptId,
              paths: ["C:/guide.md"],
              statOnly: true,
            }),
          );
          expect(posixGuideStat.split("\n").slice(1)).toEqual([
            " C:/guide.md | +1 -0",
            " 1 file changed, 1 insertion(+), 0 deletions(-)",
          ]);
          const posixDirDiff = expectText(
            yield* call("ec_diff", { receiptId: posixReceiptId, paths: ["C:"] }),
          );
          expect(posixDirDiff.split("\n").slice(1)).toEqual(posixDriveLines);
          for (const literalBackslash of ["C:\\guide.md", "src\\app.ts"]) {
            const miss = expectText(
              yield* call("ec_diff", { receiptId: posixReceiptId, paths: [literalBackslash] }),
            );
            expect(miss.split("\n").slice(1)).toEqual([]);
          }
          for (const badPosix of [["/guide.md"], ["../guide.md"]]) {
            expect
              .soft(yield* call("ec_diff", { receiptId: posixReceiptId, paths: badPosix }))
              .toMatchObject({
                code: "invalid_request",
              });
          }

          for (const winPath of [
            "src/app.ts",
            "src\\app.ts",
            ".\\src\\app.ts",
            "src\\sub\\..\\app.ts",
            "src\\",
          ]) {
            const windowsSelected = expectText(
              yield* call("ec_diff", {
                receiptId: windowsReceiptId,
                paths: [winPath],
                force: true,
              }),
            );
            expect(windowsSelected.split("\n").slice(1)).toEqual(windowsFileLines);
          }
          const windowsBackslashStat = expectText(
            yield* call("ec_diff", {
              receiptId: windowsReceiptId,
              paths: ["src\\app.ts"],
              statOnly: true,
            }),
          );
          expect(windowsBackslashStat.split("\n").slice(1)).toEqual([
            " src/app.ts | +1 -0",
            " 1 file changed, 1 insertion(+), 0 deletions(-)",
          ]);
          for (const badWindows of [
            ["C:\\absolute.txt"],
            ["C:/guide.md"],
            ["C:"],
            ["D:other/.."],
            ["D:other/../src"],
            ["D:src\\app.ts"],
            ["d:app.ts"],
            ["C:.\\src\\app.ts"],
            ["\\root.txt"],
            ["\\\\server\\share\\file.txt"],
            ["/absolute.txt"],
            ["..\\app.ts"],
            ["a\\..\\..\\app.ts"],
          ]) {
            expect
              .soft(yield* call("ec_diff", { receiptId: windowsReceiptId, paths: badWindows }))
              .toMatchObject({ code: "invalid_request" });
            expect
              .soft(
                yield* call("ec_diff", {
                  receiptId: windowsReceiptId,
                  paths: badWindows,
                  statOnly: true,
                }),
              )
              .toMatchObject({ code: "invalid_request" });
          }

          for (const options of [
            { baseRef: "HEAD" },
            { baseSha: "HEAD" },
            { staged: false },
            { cursor: "-1" },
            { cursor: "9007199254740992" },
            { paths: [""] },
            { paths: ["has\0nul"] },
            { paths: ["/absolute.txt"] },
            { paths: ["../other.txt"] },
            { paths: ["a/../../other.txt"] },
          ]) {
            expect.soft(yield* call("ec_diff", { receiptId, ...options })).toMatchObject({
              code: "invalid_request",
            });
          }
          for (const id of ["rcpt_unknown", `rcpt_new_${MAX_TEAM_RECEIPTS}`]) {
            expect(yield* call("ec_diff", { receiptId: id })).toMatchObject({
              code: "invalid_request",
            });
          }
        }).pipe(Effect.provide(layerFor(childThreadId)));

        yield* Effect.gen(function* () {
          const pages: string[] = [];
          let cursor: string | undefined;
          do {
            const output = expectText(
              yield* call("ec_diff", {
                receiptId: largeReceiptId,
                paths: ["a-first.txt"],
                ...(cursor === undefined ? {} : { cursor }),
              }),
            );
            expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(
              ACP_INLINE_CAP_BYTES,
            );
            const [header, ...rows] = output.split("\n");
            if (cursor?.includes(":")) pages.push((pages.pop() ?? "") + (rows.shift() ?? ""));
            pages.push(...rows);
            cursor = /next_cursor=([\d:]+)/.exec(header!)?.[1];
          } while (cursor !== undefined);
          expect(pages).toContain(`+${longReceiptLine}`);
          const section = largeDelta.patch.split("\ndiff --git a/b-second.txt")[0]!;
          expect(pages.join("\n")).toBe(section);
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: childThreadId,
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              configLayer,
              shells,
              workspaceRoot,
            }),
          ),
        );

        expect(
          yield* call("ec_diff", { receiptId, root: workspaceRoot }).pipe(
            Effect.provide(layerFor(otherTeam)),
          ),
        ).toMatchObject({
          code: "invalid_request",
          message: "No saved patch found for this receipt in the caller's team.",
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_diff is registered read-only with baseSha unadvertised alias", () =>
  Effect.sync(() => {
    const tool = WorkspaceToolkit.tools.ec_diff;
    expect(Context.get(tool.annotations, Tool.Readonly)).toBe(true);
    expect(Context.get(tool.annotations, Tool.Destructive)).toBe(false);
    expect(Context.get(tool.annotations, Tool.Idempotent)).toBe(true);
    const schema = advertisedJsonSchema(tool) as {
      readonly properties: Record<string, unknown>;
    };
    expect(schema.properties).toHaveProperty("root");
    expect(schema.properties).toHaveProperty("paths");
    expect(schema.properties).toHaveProperty("baseRef");
    expect(schema.properties).toHaveProperty("receiptId");
    expect(schema.properties).toHaveProperty("staged");
    expect(schema.properties).toHaveProperty("statOnly");
    expect(schema.properties).toHaveProperty("cursor");
    expect(schema.properties).toHaveProperty("maxLines");
    expect(schema.properties).not.toHaveProperty("baseSha");
  }),
);

it.effect(
  "ec_diff runs git diff via VcsProcess across working, staged, baseRef/baseSha, statOnly, paths, and error states",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-diff-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "app.ts"),
          "export const v = 1;\n",
        );

        const calls: Array<VcsProcess.VcsProcessInput> = [];
        const layer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot,
          vcsRun: (input) => {
            calls.push(input);
            if (input.args.includes("ls-files")) {
              return Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            }
            if (input.args.includes("missing-ref")) {
              return Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(128),
                stdout: "",
                stderr: "fatal: ambiguous argument 'missing-ref': unknown revision",
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            }
            if (input.args.includes("--stat")) {
              return Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: " src/app.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            }
            return Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: [
                "diff --git a/src/app.ts b/src/app.ts",
                "@@ -1 +1 @@",
                "-export const v = 1;",
                "+export const v = 2;",
                "",
              ].join("\n"),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          },
        });

        yield* Effect.gen(function* () {
          const working = expectText(yield* call("ec_diff", {}));
          expect(working).toBe(
            [
              "diff L1-4/4 (working)",
              "diff --git a/src/app.ts b/src/app.ts",
              "@@ -1 +1 @@",
              "-export const v = 1;",
              "+export const v = 2;",
            ].join("\n"),
          );
          const diffCall = calls.findLast((entry) => entry.operation === "WorkspaceHandlers.diff");
          const lsFilesCall = calls.findLast((entry) => entry.args.includes("ls-files"));
          expect(diffCall?.command).toBe("git");
          expect(diffCall?.args).toEqual([
            "-c",
            "core.quotePath=false",
            "-c",
            "color.ui=never",
            "--no-optional-locks",
            "--literal-pathspecs",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--",
          ]);
          expect(lsFilesCall?.args).toEqual([
            "-c",
            "core.quotePath=false",
            "--no-optional-locks",
            "--literal-pathspecs",
            "ls-files",
            "-z",
            "--others",
            "--exclude-standard",
          ]);

          const callsBeforeStaged = calls.length;
          const stagedStat = expectText(
            yield* call("ec_diff", {
              staged: true,
              statOnly: true,
              paths: ["src/app.ts", "src/deleted.ts", "./src/app.ts"],
            }),
          );
          expect(stagedStat.split("\n")[0]).toBe("diff L1-2/2 (staged, stat)");
          expect(stagedStat).toContain("1 file changed");
          expect(
            calls
              .slice(callsBeforeStaged)
              .filter((entry) => entry.operation === "WorkspaceHandlers.diff")
              .map((entry) => entry.args),
          ).toEqual([
            [
              "-c",
              "core.quotePath=false",
              "-c",
              "color.ui=never",
              "--no-optional-locks",
              "--literal-pathspecs",
              "diff",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--stat",
              "--cached",
              "--",
              "src/app.ts",
              "src/deleted.ts",
            ],
          ]);

          const byBaseRef = expectText(yield* call("ec_diff", { baseRef: "HEAD~1" }));
          expect(byBaseRef.split("\n")[0]).toBe("diff L1-4/4 (base=HEAD~1)");
          expect(calls.findLast((entry) => entry.args.includes("diff"))?.args).toContain("HEAD~1");

          // Unadvertised runtime alias `baseSha` decodes identically to `baseRef`.
          const byBaseSha = expectText(yield* call("ec_diff", { baseSha: "abc1234" }));
          expect(byBaseSha.split("\n")[0]).toBe("diff L1-4/4 (base=abc1234)");
          expect(calls.findLast((entry) => entry.args.includes("diff"))?.args).toContain("abc1234");

          const badRef = yield* call("ec_diff", { baseRef: "missing-ref" });
          expect(badRef).toMatchObject({ code: "invalid_request" });
        }).pipe(Effect.provide(layer));

        // Clean repo returns 0 diff lines.
        yield* Effect.gen(function* () {
          const empty = expectText(yield* call("ec_diff", {}));
          expect(empty).toBe("0 diff lines (working)");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: () =>
                Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                }),
            }),
          ),
        );

        // Non-git workspace returns clean empty notice; VcsProcess errors map to orchestration_error.
        yield* Effect.gen(function* () {
          const nonRepo = expectText(yield* call("ec_diff", {}));
          expect(nonRepo).toBe("0 diff lines (not a git repository)");
        }).pipe(
          Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot, vcsRun: notGit })),
        );

        yield* Effect.gen(function* () {
          const spawnFail = yield* call("ec_diff", {});
          expect(spawnFail).toMatchObject({ code: "orchestration_error" });
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: (input) =>
                Effect.fail(
                  new VcsProcessSpawnError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    argumentCount: input.args.length,
                    cause: new Error("git not found"),
                  }),
                ),
            }),
          ),
        );

        // Genuine `Could not access` failure inside a real git repo is not misclassified as non-git.
        yield* Effect.gen(function* () {
          const couldNotAccessFail = yield* call("ec_diff", { baseRef: "deadbeef" });
          expect(couldNotAccessFail).toMatchObject({ code: "orchestration_error" });
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: (input) => {
                if (input.args.includes("rev-parse")) {
                  return Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(0),
                    stdout: "true\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  });
                }
                return Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(1),
                  stdout: "",
                  stderr: "error: Could not access 'deadbeef'",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                });
              },
            }),
          ),
        );

        // Caller with no thread scope is denied.
        yield* Effect.gen(function* () {
          const denied = yield* call("ec_diff", {});
          expect(denied).toMatchObject({ code: "thread_credential_required" });
        }).pipe(Effect.provide(makeLayer({ workspaceRoot, vcsRun: notGit })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_diff rejects staged+baseRef conflicts, flag injection, path traversal, symlink escapes, and invalid cursors",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-diff-sec-" });
        const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-diff-outside-" });
        const outsideFile = path.join(outsideDir, "secret.txt");
        yield* fs.writeFileString(outsideFile, "secret\n");

        const symlinkDir = path.join(workspaceRoot, "escape-dir");
        const symlinksSupported = yield* Effect.try({
          try: () => NodeFS.symlinkSync(outsideDir, symlinkDir, "junction"),
          catch: () => "unsupported" as const,
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

        let vcsInvoked = 0;
        const layer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot,
          vcsRun: (input) => {
            vcsInvoked += 1;
            return notGit(input);
          },
        });

        yield* Effect.gen(function* () {
          expect(yield* call("ec_diff", { staged: true, baseRef: "HEAD" })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_diff", { staged: true, baseSha: "HEAD" })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_diff", { baseRef: "HEAD", baseSha: "main" })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_diff", { baseRef: "--output=/tmp/pwn" })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_diff", { baseRef: "HEAD --stat" })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_diff", { paths: ["--no-index"] })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_diff", { paths: ["../outside.txt"] })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_diff", { paths: [outsideFile] })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_diff", { cursor: "-1" })).toMatchObject({
            code: "invalid_request",
          });
          expect(yield* call("ec_diff", { cursor: "not-a-number" })).toMatchObject({
            code: "invalid_request",
          });

          if (symlinksSupported) {
            expect(yield* call("ec_diff", { paths: ["escape-dir/secret.txt"] })).toMatchObject({
              code: "invalid_request",
            });
            // Nonexistent leaf inside symlinked outside directory must also be rejected.
            expect(yield* call("ec_diff", { paths: ["escape-dir/deleted.txt"] })).toMatchObject({
              code: "invalid_request",
            });
          }
          expect(vcsInvoked).toBe(0);
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_diff handles invalid UTF-8, NUL sanitization, VcsProcess truncation, and ACP_INLINE_CAP_BYTES pagination",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-diff-cap-" });

        // 1. UTF-8 / binary NUL / VcsProcess truncation handling.
        yield* Effect.gen(function* () {
          const firstPage = expectText(yield* call("ec_diff", { maxLines: 2 }));
          expect(firstPage).toBe(
            [
              "diff L1-2/3 (working, truncated, output_truncated, invalid_utf8, next_cursor=2)",
              "diff --git a/bin.dat b/bin.dat",
              "+hello\uFFFDworld",
            ].join("\n"),
          );
          expect(firstPage).not.toContain("\u0000");

          const lastPage = expectText(yield* call("ec_diff", { cursor: "2", maxLines: 2 }));
          expect(lastPage).toBe(
            [
              "diff L3-3/3 (working, offset=2, truncated, output_truncated, invalid_utf8)",
              "+tail",
              "[truncated]",
            ].join("\n"),
          );
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: () =>
                Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdout:
                    "\uFEFFdiff --git a/bin.dat b/bin.dat\r\n+hello\u0000world\r\n+tail\n\n[truncated]",
                  stderr: "",
                  stdoutTruncated: true,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: true,
                }),
            }),
          ),
        );

        // 2. ACP inline cap pagination across multi-page diff + oversized single line clipping.
        const wideLines = Array.from(
          { length: 80 },
          (_, index) => `+line_${String(index + 1).padStart(3, "0")} ${"x".repeat(220)}`,
        );
        const wideStdout = `${wideLines.join("\n")}\n`;

        const devinInstanceId = ProviderInstanceId.make("devin-acp");
        const customSettings: ServerSettingsModel = {
          ...DEFAULT_SERVER_SETTINGS,
          additionalWorkspaceRoots: [],
          providerInstances: {
            [devinInstanceId]: {
              driver: ProviderDriverKind.make("acpRegistry"),
            },
          },
        };

        const diffOnlyVcs = (stdout: string) => (input: VcsProcess.VcsProcessInput) =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: input.args.includes("ls-files") ? "" : stdout,
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });

        const serializedBytes = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8");
        const escapedLines = Array.from(
          { length: 60 },
          (_, index) =>
            `+const escaped_${String(index + 1).padStart(2, "0")} = "${'\\"\\\\'.repeat(45)}";`,
        );
        const escapedStdout = `${escapedLines.join("\n")}\n`;

        for (const [stdout, expectedLines] of [
          [wideStdout, wideLines],
          [escapedStdout, escapedLines],
        ] as const) {
          for (const { layer: diffLayer, cap } of [
            {
              cap: ACP_INLINE_CAP_BYTES,
              layer: makeLayer({
                callerId: parentThreadId,
                providerInstanceId: ProviderInstanceId.make("antigravity"),
                workspaceRoot,
                vcsRun: diffOnlyVcs(stdout),
              }),
            },
            {
              cap: ACP_REGISTRY_INLINE_CAP_BYTES,
              layer: makeLayer({
                callerId: parentThreadId,
                providerInstanceId: devinInstanceId,
                serverSettings: customSettings,
                workspaceRoot,
                vcsRun: diffOnlyVcs(stdout),
              }),
            },
          ]) {
            yield* Effect.gen(function* () {
              const collected: string[] = [];
              let cursor: string | undefined;
              let pages = 0;
              do {
                pages += 1;
                const page = expectText(
                  yield* call("ec_diff", cursor === undefined ? {} : { cursor }),
                );
                expect(serializedBytes(page)).toBeLessThanOrEqual(cap);
                const [header, ...body] = page.split("\n");
                collected.push(...body);
                const match = /next_cursor=(\d+)/.exec(header!);
                cursor = match?.[1];
              } while (cursor !== undefined);

              expect(pages).toBeGreaterThan(1);
              expect(collected).toEqual(expectedLines);
            }).pipe(Effect.provide(diffLayer));
          }
        }

        yield* Effect.gen(function* () {
          const first = expectText(yield* call("ec_diff", {}));
          expect(serializedBytes(first)).toBeLessThanOrEqual(16_384);
          const [header, ...body] = first.split("\n");
          expect(header).toContain(`next_cursor=${body.length}`);
          const last = expectText(yield* call("ec_diff", { cursor: String(body.length) }));
          expect([...body, ...last.split("\n").slice(1)]).toEqual(wideLines);
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: diffOnlyVcs(wideStdout),
            }),
          ),
        );

        const lastLine = `+${'😀"\\'.repeat(5_000)}`;
        yield* Effect.gen(function* () {
          let cursor = "0";
          let combined = "";
          for (let i = 0; i < 6; i++) {
            const page = expectText(yield* call("ec_diff", { cursor }));
            expect(serializedBytes(page)).toBeLessThanOrEqual(16_384);
            const [header, fragment] = page.split("\n");
            combined += fragment;
            const next = /next_cursor=(0:\d+)/.exec(header!)?.[1];
            if (next === undefined) {
              expect(header).not.toContain("line_truncated");
              break;
            }
            expect(next).not.toBe(cursor);
            cursor = next;
          }
          expect(combined).toBe(lastLine);
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              vcsRun: diffOnlyVcs(`${lastLine}\n`),
            }),
          ),
        );

        // Single oversized lines clip safely at ACP caps.
        const hugeLine = `+${"😀".repeat(3_500)}`;
        const followLine = "+after_huge";
        const hugeEscapedLine = `+${'"\\'.repeat(4_000)}`;
        const followEscapedLine = "+after_escaped";
        for (const [line1, line2] of [
          [hugeLine, followLine],
          [hugeEscapedLine, followEscapedLine],
        ] as const) {
          for (const { layer: diffLayer, cap } of [
            {
              cap: ACP_INLINE_CAP_BYTES,
              layer: makeLayer({
                callerId: parentThreadId,
                providerInstanceId: ProviderInstanceId.make("antigravity"),
                workspaceRoot,
                vcsRun: diffOnlyVcs(`${line1}\n${line2}\n`),
              }),
            },
            {
              cap: ACP_REGISTRY_INLINE_CAP_BYTES,
              layer: makeLayer({
                callerId: parentThreadId,
                providerInstanceId: devinInstanceId,
                serverSettings: customSettings,
                workspaceRoot,
                vcsRun: diffOnlyVcs(`${line1}\n${line2}\n`),
              }),
            },
          ]) {
            yield* Effect.gen(function* () {
              const page1 = expectText(yield* call("ec_diff", {}));
              expect(serializedBytes(page1)).toBeLessThanOrEqual(cap);
              const [header1, fragment] = page1.split("\n");
              expect(header1).toBe(
                `diff L1-1/2 (working, truncated, line_truncated, next_cursor=0:${fragment!.length})`,
              );
              expect(line1.startsWith(fragment!)).toBe(true);
              const continued = expectText(
                yield* call("ec_diff", { cursor: `0:${fragment!.length}` }),
              );
              expect(serializedBytes(continued)).toBeLessThanOrEqual(cap);
              expect(continued.split("\n")[1]).toMatch(/^./u);
              expect(line1.slice(fragment!.length).startsWith(continued.split("\n")[1]!)).toBe(
                true,
              );

              const page2 = expectText(yield* call("ec_diff", { cursor: "1" }));
              expect(page2).toBe(`diff L2-2/2 (working, offset=1)\n${line2}`);
            }).pipe(Effect.provide(diffLayer));
          }
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "ec_diff surfaces untracked files across working, statOnly, paths, baseRef, gitignore, staged, binary, and empty cases",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const vcs = yield* VcsProcess.VcsProcess;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-ws-diff-untracked-",
        });

        const runGit = (args: ReadonlyArray<string>) =>
          vcs.run({
            operation: "WorkspaceHandlers.diff.testGit",
            command: "git",
            args,
            cwd: workspaceRoot,
          });

        yield* runGit(["init"]);
        yield* runGit(["config", "user.email", "test@example.com"]);
        yield* runGit(["config", "user.name", "Test User"]);
        yield* fs.writeFileString(
          path.join(workspaceRoot, ".gitignore"),
          "*.ignored\nignored-dir/\n",
        );
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "tracked.ts"),
          "export const a = 1;\n",
        );
        yield* runGit(["add", ".gitignore", "src/tracked.ts"]);
        yield* runGit(["commit", "-m", "initial"]);

        // Create untracked text, empty, binary, and gitignored files while tracked tree is still clean.
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "brand-new.ts"),
          "export const fresh = 1;\nexport const two = 2;\n",
        );
        yield* fs.writeFileString(path.join(workspaceRoot, "src", "empty.txt"), "");
        yield* fs.writeFile(
          path.join(workspaceRoot, "src", "blob.bin"),
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]),
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "secret.ignored"),
          "should not appear\n",
        );
        yield* fs.makeDirectory(path.join(workspaceRoot, "ignored-dir"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "ignored-dir", "hidden.ts"),
          "export const hidden = true;\n",
        );

        const liveLayer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot,
          vcsRun: (input) => vcs.run(input),
        });

        yield* Effect.gen(function* () {
          // (a) Default working ec_diff surfaces untracked text, empty, and binary files; excludes gitignored.
          const working = expectText(yield* call("ec_diff", {}));
          expect(working).toContain("diff --git a/src/brand-new.ts b/src/brand-new.ts");
          expect(working).toContain("new file mode 100644");
          expect(working).toContain("--- /dev/null");
          expect(working).toContain("+++ b/src/brand-new.ts");
          expect(working).toContain("@@ -0,0 +1,2 @@");
          expect(working).toContain("+export const fresh = 1;");
          expect(working).toContain("+export const two = 2;");
          // (f) Binary & empty untracked files
          expect(working).toContain("diff --git a/src/blob.bin b/src/blob.bin");
          expect(working).toContain("Binary files /dev/null and b/src/blob.bin differ");
          expect(working).toContain("diff --git a/src/empty.txt b/src/empty.txt");
          expect(working).not.toContain("@@ -0,0 +1,0 @@");
          // (d) Gitignored files excluded
          expect(working).not.toContain("secret.ignored");
          expect(working).not.toContain("ignored-dir/hidden.ts");

          // (b) statOnly: true includes untracked files instead of returning 0 diff lines
          const workingStat = expectText(yield* call("ec_diff", { statOnly: true }));
          expect(workingStat).not.toBe("0 diff lines (working, stat)");
          expect(workingStat).toContain("src/brand-new.ts | 2 ++");
          expect(workingStat).toContain("src/blob.bin | Bin 0 -> 8 bytes");
          expect(workingStat).toContain("src/empty.txt | 0");
          expect(workingStat).toContain("3 files changed, 2 insertions(+)");
          expect(workingStat).not.toContain("secret.ignored");

          // (c) Scoped paths: matching and non-matching untracked files
          const matchedPath = expectText(yield* call("ec_diff", { paths: ["src/brand-new.ts"] }));
          expect(matchedPath).toContain("diff --git a/src/brand-new.ts b/src/brand-new.ts");
          expect(matchedPath).not.toContain("src/blob.bin");
          expect(matchedPath).not.toContain("src/empty.txt");

          const unmatchedPath = expectText(yield* call("ec_diff", { paths: ["src/tracked.ts"] }));
          expect(unmatchedPath).toBe("0 diff lines (working)");

          // (e) staged: true strictly excludes untracked files
          const stagedEmpty = expectText(yield* call("ec_diff", { staged: true }));
          expect(stagedEmpty).toBe("0 diff lines (staged)");
          const stagedStatEmpty = expectText(
            yield* call("ec_diff", { staged: true, statOnly: true }),
          );
          expect(stagedStatEmpty).toBe("0 diff lines (staged, stat)");

          // Pagination (cursor + maxLines) across untracked diff lines
          const page1 = expectText(
            yield* call("ec_diff", { paths: ["src/brand-new.ts"], maxLines: 4 }),
          );
          expect(page1.split("\n")[0]).toBe("diff L1-4/7 (working, truncated, next_cursor=4)");
          const page2 = expectText(
            yield* call("ec_diff", { paths: ["src/brand-new.ts"], cursor: "4", maxLines: 4 }),
          );
          expect(page2).toBe(
            [
              "diff L5-7/7 (working, offset=4)",
              "@@ -0,0 +1,2 @@",
              "+export const fresh = 1;",
              "+export const two = 2;",
            ].join("\n"),
          );
        }).pipe(Effect.provide(liveLayer));

        // Now modify tracked file and stage a separate file to verify combined tracked + untracked stats & staged isolation.
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "tracked.ts"),
          "export const a = 2;\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "staged.ts"),
          "export const s = 1;\n",
        );
        yield* runGit(["add", "src/staged.ts"]);

        yield* Effect.gen(function* () {
          const combinedStat = expectText(yield* call("ec_diff", { statOnly: true }));
          expect(combinedStat).toContain("src/tracked.ts");
          expect(combinedStat).toContain("src/brand-new.ts | 2 ++");
          expect(combinedStat).toContain("4 files changed, 3 insertions(+), 1 deletion(-)");

          const stagedOnly = expectText(yield* call("ec_diff", { staged: true }));
          expect(stagedOnly).toContain("diff --git a/src/staged.ts b/src/staged.ts");
          expect(stagedOnly).not.toContain("src/brand-new.ts");
          expect(stagedOnly).not.toContain("src/blob.bin");

          // baseRef working comparison also includes untracked files.
          const baseRefDiff = expectText(yield* call("ec_diff", { baseRef: "HEAD" }));
          expect(baseRefDiff).toContain("diff --git a/src/tracked.ts b/src/tracked.ts");
          expect(baseRefDiff).toContain("diff --git a/src/brand-new.ts b/src/brand-new.ts");
        }).pipe(Effect.provide(liveLayer));

        // Untracked files also honor ACP inline byte caps with cursor pagination.
        const wideUntrackedLines = Array.from(
          { length: 60 },
          (_, index) =>
            `export const line_${String(index + 1).padStart(3, "0")} = "${"y".repeat(220)}";`,
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "wide-untracked.ts"),
          `${wideUntrackedLines.join("\n")}\n`,
        );
        yield* Effect.gen(function* () {
          const collected: string[] = [];
          let cursor: string | undefined;
          let pages = 0;
          do {
            pages += 1;
            const page = expectText(
              yield* call("ec_diff", {
                paths: ["src/wide-untracked.ts"],
                ...(cursor === undefined ? {} : { cursor }),
              }),
            );
            expect(Buffer.byteLength(page, "utf8")).toBeLessThanOrEqual(ACP_INLINE_CAP_BYTES);
            const [header, ...body] = page.split("\n");
            collected.push(...body);
            const match = /next_cursor=(\d+)/.exec(header!);
            cursor = match?.[1];
          } while (cursor !== undefined);
          expect(pages).toBeGreaterThan(1);
          expect(collected[0]).toBe("diff --git a/src/wide-untracked.ts b/src/wide-untracked.ts");
          expect(collected.at(-1)).toBe(`+${wideUntrackedLines.at(-1)}`);
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              workspaceRoot,
              vcsRun: (input) => vcs.run(input),
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.live(
  "ec_diff deduplicates long-path files tracked at baseRef and now untracked when statOnly is true",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const vcs = yield* VcsProcess.VcsProcess;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-ws-diff-long-baseref-",
        });

        const runGit = (args: ReadonlyArray<string>) =>
          vcs.run({
            operation: "WorkspaceHandlers.diff.testGit",
            command: "git",
            args,
            cwd: workspaceRoot,
          });

        yield* runGit(["init"]);
        yield* runGit(["config", "user.email", "test@example.com"]);
        yield* runGit(["config", "user.name", "Test User"]);

        const longRelPath =
          "apps/server/src/very/deeply/nested/workspace/directory/structure/long-tracked-then-untracked-file.ts";
        const longAbsPath = path.join(workspaceRoot, ...longRelPath.split("/"));
        yield* fs.makeDirectory(path.dirname(longAbsPath), { recursive: true });
        yield* fs.writeFileString(longAbsPath, "export const value = 1;\n");
        yield* runGit(["add", longRelPath]);
        yield* runGit(["commit", "-m", "initial long path"]);

        // Remove from index and modify on disk: git diff --stat HEAD truncates the path with ".../"
        // while git ls-files --others also reports the full untracked path.
        yield* runGit(["rm", "--cached", longRelPath]);
        yield* fs.writeFileString(
          longAbsPath,
          "export const value = 2;\nexport const extra = 3;\n",
        );

        const liveLayer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot,
          vcsRun: (input) => vcs.run(input),
        });

        yield* Effect.gen(function* () {
          const statOut = expectText(yield* call("ec_diff", { baseRef: "HEAD", statOnly: true }));
          const statRows = statOut
            .split("\n")
            .filter(
              (line) => line.includes("|") && line.includes("long-tracked-then-untracked-file.ts"),
            );
          expect(statRows).toHaveLength(1);
          expect(statOut).toContain("1 file changed");
          expect(statOut).not.toContain("2 files changed");

          const patchOut = expectText(yield* call("ec_diff", { baseRef: "HEAD" }));
          const patchHeaders = patchOut
            .split("\n")
            .filter((line) => line === `diff --git a/${longRelPath} b/${longRelPath}`);
          expect(patchHeaders).toHaveLength(1);
        }).pipe(Effect.provide(liveLayer));
      }),
    ).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect(
  "resolveInsideWorkspace fails closed on dangling/unreadable/escaping symlinks, traversal, NUL bytes, and sibling prefix collisions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* realFs.makeTempDirectoryScoped({ prefix: "ec-ws-sec-" });
        const repoDir = path.join(baseDir, "Repo");
        const siblingDir = path.join(baseDir, "Repo2");
        yield* realFs.makeDirectory(path.join(repoDir, "sub"), { recursive: true });
        yield* realFs.makeDirectory(siblingDir, { recursive: true });
        yield* realFs.writeFileString(path.join(repoDir, "sub", "ok.txt"), "ok\n");
        yield* realFs.writeFileString(path.join(siblingDir, "secret.txt"), "secret\n");

        const realRepo = yield* realFs.realPath(repoDir);
        const realSibling = yield* realFs.realPath(siblingDir);
        const escapingLink = path.resolve(realRepo, "escape-link");
        const danglingLink = path.resolve(realRepo, "dangling-link");
        const unreadableLink = path.resolve(realRepo, "unreadable-link");

        const wrappedFs: FileSystem.FileSystem = {
          ...realFs,
          realPath: (target) => {
            const resolved = path.resolve(target);
            if (resolved === escapingLink) return Effect.succeed(realSibling);
            if (resolved.startsWith(`${escapingLink}${path.sep}`)) {
              return Effect.succeed(
                path.join(realSibling, resolved.slice(escapingLink.length + 1)),
              );
            }
            if (resolved === danglingLink || resolved.startsWith(`${danglingLink}${path.sep}`)) {
              return Effect.fail({ _tag: "SystemError", reason: "NotFound" } as never);
            }
            if (resolved === unreadableLink) {
              return Effect.fail({ _tag: "SystemError", reason: "PermissionDenied" } as never);
            }
            return realFs.realPath(target);
          },
          readLink: (target) => {
            const resolved = path.resolve(target);
            if (resolved === danglingLink) {
              return Effect.succeed(path.join(realSibling, "missing.txt"));
            }
            if (resolved === escapingLink) return Effect.succeed(realSibling);
            if (resolved === unreadableLink) {
              return Effect.fail({ _tag: "SystemError", reason: "PermissionDenied" } as never);
            }
            return realFs.readLink(target);
          },
        };

        const runResolve = (inputPath: string) =>
          Effect.exit(WorkspaceHandlers.resolveInsideWorkspace(realRepo, inputPath)).pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFs),
          );

        for (const badPath of [
          "escape-link/secret.txt",
          "escape-link/missing/new.ts",
          "dangling-link",
          "dangling-link/child.txt",
          "unreadable-link",
          "../Repo/sub/ok.txt",
          "sub/../../Repo2/secret.txt",
          "sub/ok\0.txt",
          path.join(realSibling, "secret.txt"),
        ]) {
          const exit = yield* runResolve(badPath);
          expect(Exit.isFailure(exit), `expected failure for ${badPath}`).toBe(true);
        }

        const okExit = yield* runResolve("sub/../sub/ok.txt");
        expect(Exit.isSuccess(okExit)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace confines writes to isolated worktree and enforces reservations on absolute paths",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mainRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-wt-main-" });
        const childRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-wt-child-" });
        const siblingRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-wt-sib-" });
        yield* fs.writeFileString(path.join(mainRoot, "main.txt"), "main line\n");
        yield* fs.writeFileString(path.join(childRoot, "child.txt"), "child line\n");
        yield* fs.writeFileString(path.join(childRoot, "reserved.ts"), "export const v = 1;\n");
        yield* fs.writeFileString(path.join(siblingRoot, "sibling.txt"), "sibling line\n");

        const realMain = yield* fs.realPath(mainRoot);
        const realChild = yield* fs.realPath(childRoot);
        const realSibling = yield* fs.realPath(siblingRoot);

        const shells = {
          [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
          [childThreadId]: {
            ...liveThreadShell(childThreadId),
            projectId,
            worktreePath: realChild,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent" as const,
            },
          },
          [siblingThreadId]: {
            ...liveThreadShell(siblingThreadId),
            projectId,
            worktreePath: realSibling,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent" as const,
            },
          },
        };

        const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
          prefix: "ec-ws-wt-cfg-",
        });
        const childLayer = makeLayer({
          callerId: childThreadId,
          subagent: true,
          workspaceRoot: realMain,
          shells,
          configLayer,
        });

        yield* Effect.gen(function* () {
          // Peer holds a block reservation on childRoot/reserved.ts.
          const teamScope = yield* teamScratchpadScope(parentThreadId);
          yield* reserveTeamFiles(teamScope, {
            ownerThreadId: siblingThreadId,
            root: realChild,
            files: ["reserved.ts"],
            mode: "block",
          });

          // Read-only inspection of main checkout and sibling worktree still works.
          expect(
            expectText(yield* call("ec_ws_read", { root: realMain, path: "main.txt" })),
          ).toContain("main line");
          expect(
            expectText(yield* call("ec_ws_read", { root: realSibling, path: "sibling.txt" })),
          ).toContain("sibling line");

          expect(
            yield* call("ec_ws_replace", { root: realSibling, path: "new", old: "", new: "x" }),
          ).toMatchObject({ code: "capability_denied" });
          // A gitfile in a thread-supplied directory cannot establish a registered worktree.
          yield* fs.writeFileString(path.join(realChild, ".git"), "gitdir: ../main/.git");
          expect(yield* call("ec_ws_replace", { path: "new", old: "", new: "x" })).toMatchObject({
            code: "capability_denied",
          });
          expect(yield* fs.exists(path.join(realChild, "new"))).toBe(false);

          // Writing to main checkout or sibling worktree is blocked.
          const mainWrite = yield* call("ec_ws_replace", {
            root: realMain,
            path: "main.txt",
            line: 1,
            old: "main",
            new: "hacked",
          });
          expect(mainWrite).toMatchObject({ code: "capability_denied" });
          expect(yield* fs.readFileString(path.join(realMain, "main.txt"))).toBe("main line\n");

          const siblingWrite = yield* call("ec_ws_replace", {
            root: realSibling,
            path: "sibling.txt",
            line: 1,
            old: "sibling",
            new: "hacked",
          });
          expect(siblingWrite).toMatchObject({ code: "capability_denied" });
          expect(yield* fs.readFileString(path.join(realSibling, "sibling.txt"))).toBe(
            "sibling line\n",
          );

          // Absolute path targeting main checkout without explicit root is rejected.
          const absMainWrite = yield* call("ec_ws_replace", {
            path: path.join(realMain, "main.txt"),
            line: 1,
            old: "main",
            new: "hacked",
          });
          expect(absMainWrite).toMatchObject({ code: "invalid_request" });

          // Absolute path inside child worktree still enforces block-mode peer reservation.
          const absReservedWrite = yield* call("ec_ws_replace", {
            path: path.join(realChild, "reserved.ts"),
            line: 1,
            old: "1",
            new: "2",
          });
          expect(absReservedWrite).toMatchObject({ code: "capability_denied" });
          expect(yield* fs.readFileString(path.join(realChild, "reserved.ts"))).toBe(
            "export const v = 1;\n",
          );

          // Unreserved absolute path inside own worktree succeeds.
          const ownAbsWrite = expectText(
            yield* call("ec_ws_replace", {
              path: path.join(realChild, "child.txt"),
              line: 1,
              old: "child",
              new: "updated",
            }),
          );
          expect(ownAbsWrite).toContain("updated line");
          expect(yield* fs.readFileString(path.join(realChild, "child.txt"))).toBe(
            "updated line\n",
          );
        }).pipe(Effect.provide(childLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_read allows Antigravity spill output.txt read-only while blocking transcripts, auth files, symlinks, and other tools",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* realFs.makeTempDirectoryScoped({ prefix: "ec-ws-spill-ws-" });
        const outsideDir = yield* realFs.makeTempDirectoryScoped({ prefix: "ec-ws-spill-out-" });
        const configBaseDir = yield* realFs.makeTempDirectoryScoped({ prefix: "ec-ws-spill-cfg-" });
        const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), configBaseDir);

        const stateDir = yield* ServerConfig.ServerConfig.pipe(
          Effect.map((cfg) => cfg.stateDir),
          Effect.provide(configLayer.pipe(Layer.provide(NodeServices.layer))),
        );
        const brainDir = path.join(
          stateDir,
          "providers",
          "antigravity",
          "acct-1",
          "antigravity-acp",
          "brain",
        );
        const stepDir = path.join(brainDir, "conv-1", ".system_generated", "steps", "7");
        const logsDir = path.join(brainDir, "conv-1", ".system_generated", "logs");
        yield* realFs.makeDirectory(stepDir, { recursive: true });
        yield* realFs.makeDirectory(logsDir, { recursive: true });

        const spillFile = path.join(stepDir, "output.txt");
        const transcriptFile = path.join(logsDir, "transcript.jsonl");
        const authFile = path.join(
          stateDir,
          "providers",
          "antigravity",
          "acct-1",
          "antigravity-acp",
          "auth.json",
        );
        const outsideSecret = path.join(outsideDir, "secret.txt");
        yield* realFs.writeFileString(spillFile, "line1\nline2\nline3\n");
        yield* realFs.writeFileString(transcriptFile, '{"secret":true}\n');
        yield* realFs.writeFileString(authFile, '{"token":"secret"}\n');
        yield* realFs.writeFileString(outsideSecret, "top-secret\n");

        const symlinkEscapeSpill = path.join(
          brainDir,
          "conv-1",
          ".system_generated",
          "steps",
          "8",
          "output.txt",
        );
        const danglingSpill = path.join(
          brainDir,
          "conv-1",
          ".system_generated",
          "steps",
          "9",
          "output.txt",
        );
        const realOutsideSecret = yield* realFs.realPath(outsideSecret);
        const resolvedEscape = path.resolve(symlinkEscapeSpill);
        const resolvedDangling = path.resolve(danglingSpill);

        const wrappedFs: FileSystem.FileSystem = {
          ...realFs,
          realPath: (target) => {
            const resolved = path.resolve(target);
            if (resolved === resolvedEscape) return Effect.succeed(realOutsideSecret);
            if (resolved === resolvedDangling) {
              return Effect.fail({ _tag: "SystemError", reason: "NotFound" } as never);
            }
            return realFs.realPath(target);
          },
          readLink: (target) => {
            const resolved = path.resolve(target);
            if (resolved === resolvedEscape) return Effect.succeed(realOutsideSecret);
            if (resolved === resolvedDangling) {
              return Effect.succeed(path.join(outsideDir, "missing.txt"));
            }
            return realFs.readLink(target);
          },
        };

        const layer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot,
          configLayer,
          fileSystem: wrappedFs,
        });

        yield* Effect.gen(function* () {
          // Absolute path read of spill output.txt works with line range.
          const absRead = expectText(
            yield* call("ec_ws_read", { path: spillFile, start_line: 2, end_line: 3 }),
          );
          expect(absRead).toContain("2| line2\n3| line3");

          // Spill root + relative path works.
          const rootRead = expectText(
            yield* call("ec_ws_read", { root: stepDir, path: "output.txt" }),
          );
          expect(rootRead).toContain("1| line1");

          // Batch reads with spill output.txt works.
          const batchRead = expectText(
            yield* call("ec_ws_read", {
              reads: [{ path: spillFile, start_line: 1, end_line: 1 }],
            }),
          );
          expect(batchRead).toContain("1| line1");

          // Rejects transcript.jsonl, auth.json, .. traversal, symlink escapes, and dangling links.
          for (const deniedInput of [
            { path: transcriptFile },
            { path: authFile },
            { root: stepDir, path: "../../../../auth.json" },
            { path: path.join(stepDir, "..", "..", "logs", "transcript.jsonl") },
            { path: symlinkEscapeSpill },
            { path: danglingSpill },
          ]) {
            const denied = yield* call("ec_ws_read", deniedInput);
            expect(denied).toMatchObject({ code: "invalid_request" });
          }

          // Non-ec_ws_read tools reject spill files/dirs fail-closed.
          const replaceDenied = yield* call("ec_ws_replace", {
            path: spillFile,
            line: 1,
            old: "line1",
            new: "tampered",
          });
          expect(replaceDenied).toMatchObject({ code: "invalid_request" });

          const searchDenied = yield* call("ec_ws_search", { root: stepDir, query: "line1" });
          expect(searchDenied).toMatchObject({ code: "invalid_request" });

          const mapDenied = yield* call("ec_ws_map", { root: stepDir });
          expect(mapDenied).toMatchObject({ code: "invalid_request" });
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "canonicalizes Windows root casing, mapped-drive and UNC aliases, and builds sanitizer context",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const backingDir = yield* realFs.makeTempDirectoryScoped({ prefix: "ec-ws-alias-" });
        yield* realFs.makeDirectory(path.join(backingDir, "src"), { recursive: true });
        yield* realFs.writeFileString(
          path.join(backingDir, "src", "index.ts"),
          "export const x = 1;\n",
        );

        const mappedDriveRoot = "Z:\\MappedRepo";
        const uncAliasRoot = "\\\\fileserver\\share\\MappedRepo";
        const siblingPrefixRoot = "Z:\\MappedRepo2";
        const danglingSubdir = "Z:\\MappedRepo\\dangling-cwd";

        const isMapped = (value: string) =>
          value.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase() ===
          mappedDriveRoot.toLowerCase();
        const isUnc = (value: string) =>
          value.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase() ===
          uncAliasRoot.toLowerCase();
        const isDangling = (value: string) =>
          value.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase() ===
          danglingSubdir.toLowerCase();

        const wrappedFs: FileSystem.FileSystem = {
          ...realFs,
          realPath: (target) => {
            if (isMapped(target)) return Effect.succeed(mappedDriveRoot);
            if (isUnc(target)) return Effect.succeed(uncAliasRoot);
            if (isDangling(target)) {
              return Effect.fail({ _tag: "SystemError", reason: "NotFound" } as never);
            }
            const norm = target.replaceAll("/", "\\");
            if (norm.toLowerCase().startsWith(`${mappedDriveRoot.toLowerCase()}\\`)) {
              return Effect.succeed(`${mappedDriveRoot}${norm.slice(mappedDriveRoot.length)}`);
            }
            if (norm.toLowerCase().startsWith(`${uncAliasRoot.toLowerCase()}\\`)) {
              return Effect.succeed(`${uncAliasRoot}${norm.slice(uncAliasRoot.length)}`);
            }
            if (norm.toLowerCase() === siblingPrefixRoot.toLowerCase()) {
              return Effect.succeed(siblingPrefixRoot);
            }
            return realFs.realPath(target);
          },
          readLink: (target) => {
            if (isDangling(target)) return Effect.succeed("C:\\outside\\missing");
            return realFs.readLink(target);
          },
        };

        const nativeIdentity = (candidatePath: string): string | undefined => {
          const norm = candidatePath.replaceAll("/", "\\").replace(/\\+$/, "");
          if (isMapped(norm) || isUnc(norm)) return uncAliasRoot;
          if (norm.toLowerCase().startsWith(`${mappedDriveRoot.toLowerCase()}\\`)) {
            return `${uncAliasRoot}${norm.slice(mappedDriveRoot.length)}`;
          }
          if (norm.toLowerCase().startsWith(`${uncAliasRoot.toLowerCase()}\\`)) {
            return `${uncAliasRoot}${norm.slice(uncAliasRoot.length)}`;
          }
          return undefined;
        };

        // 1. Configured root is mapped drive Z:\MappedRepo; mixed-case and UNC aliases substitute Z:\MappedRepo.
        const mappedLayer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot: mappedDriveRoot,
          fileSystem: wrappedFs,
          nativePathIdentity: nativeIdentity,
        });
        yield* Effect.gen(function* () {
          expect(yield* WorkspaceHandlers.resolveSelectedWorkspaceRoot("z:/mappedrepo/")).toBe(
            mappedDriveRoot,
          );
          expect(yield* WorkspaceHandlers.resolveSelectedWorkspaceRoot(uncAliasRoot)).toBe(
            mappedDriveRoot,
          );
          expect(
            yield* WorkspaceHandlers.resolveSelectedWorkspaceRoot("//fileserver/share/mappedrepo/"),
          ).toBe(mappedDriveRoot);

          const siblingExit = yield* Effect.exit(
            WorkspaceHandlers.resolveSelectedWorkspaceRoot(siblingPrefixRoot),
          );
          expect(Exit.isFailure(siblingExit)).toBe(true);

          const ctx = yield* WorkspaceHandlers.resolveWorkspaceRootsContext();
          expect(
            yield* WorkspaceHandlers.resolvePathWithinAllowedRoots(
              ctx,
              "//fileserver/share/mappedrepo/src",
            ),
          ).toBe("Z:\\MappedRepo\\src");
          expect(
            yield* WorkspaceHandlers.resolvePathWithinAllowedRoots(ctx, danglingSubdir),
          ).toBeUndefined();

          const sanitizerCtx = yield* WorkspaceHandlers.resolveWorkspaceSanitizerContext();
          expect(sanitizerCtx.defaultRoot).toBe(mappedDriveRoot);
          expect(sanitizerCtx.nativeIdentityByAllowedRoot?.get(mappedDriveRoot)).toBe(uncAliasRoot);
          expect(sanitizerCtx.worktreeConfinementRoot).toBeUndefined();
        }).pipe(Effect.provide(mappedLayer));

        // 2. Configured root is UNC \\fileserver\share\MappedRepo; mapped drive z:/mappedrepo substitutes UNC.
        const uncLayer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot: uncAliasRoot,
          fileSystem: wrappedFs,
          nativePathIdentity: nativeIdentity,
        });
        yield* Effect.gen(function* () {
          expect(yield* WorkspaceHandlers.resolveSelectedWorkspaceRoot("z:/mappedrepo/")).toBe(
            uncAliasRoot,
          );
        }).pipe(Effect.provide(uncLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_read enforces 200-line default, 1500-line slice cap, 12-slice batch limit, and 4500-line batch ceiling",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-read-limits-" });
        const fileNames = Array.from({ length: MAX_BATCH_READ_SLICES }, (_, i) => `f${i + 1}.txt`);
        for (const name of fileNames) {
          yield* fs.writeFileString(path.join(workspaceRoot, name), "x\n".repeat(1600));
        }

        yield* Effect.gen(function* () {
          const def = expectText(yield* call("ec_ws_read", { path: "f1.txt" }));
          const defLines = def.split("\n");
          expect(defLines[0]).toMatch(
            new RegExp(`^f1\\.txt L1-${DEFAULT_READ_LINES}\\/1600 \\(text, \\d+B, truncated\\)$`),
          );
          expect(defLines).toHaveLength(DEFAULT_READ_LINES + 1);
          expect(defLines.at(-1)).toBe(`${DEFAULT_READ_LINES}| x`);

          // Single read delivers all 1500 short lines.
          const fullSingle = expectText(
            yield* call("ec_ws_read", {
              path: "f1.txt",
              start_line: 1,
              max_lines: MAX_READ_LINES,
              force: true,
            }),
          );
          const fullSingleLines = fullSingle.split("\n");
          expect(fullSingleLines[0]).toMatch(
            new RegExp(`^f1\\.txt L1-${MAX_READ_LINES}\\/1600 \\(text, \\d+B, truncated\\)$`),
          );
          expect(fullSingleLines).toHaveLength(MAX_READ_LINES + 1);
          expect(fullSingleLines.at(-1)).toBe(`${MAX_READ_LINES}| x`);

          // One-slice batch read also delivers all 1500 short lines.
          const fullBatchOne = expectText(
            yield* call("ec_ws_read", {
              reads: [
                {
                  path: "f1.txt",
                  start_line: 1,
                  max_lines: MAX_READ_LINES,
                  force: true,
                },
              ],
            }),
          );
          const fullBatchOneLines = fullBatchOne.split("\n");
          expect(fullBatchOneLines[0]).toMatch(
            new RegExp(`^f1\\.txt L1-${MAX_READ_LINES}\\/1600 \\(text, \\d+B, truncated\\)$`),
          );
          expect(fullBatchOneLines).toHaveLength(MAX_READ_LINES + 1);
          expect(fullBatchOneLines.at(-1)).toBe(`${MAX_READ_LINES}| x`);

          const fullBatch = expectText(
            yield* call("ec_ws_read", {
              reads: fileNames.slice(0, 3).map((path) => ({
                path,
                max_lines: MAX_READ_LINES,
                force: true,
              })),
            }),
          ).split("\n\n");
          expect(fullBatch).toHaveLength(3);
          for (const [index, block] of fullBatch.entries()) {
            const lines = block.split("\n");
            expect(lines.length).toBeLessThan(1501);
            expect(lines[0]).toContain(`f${index + 1}.txt L1-`);
            expect(lines[0]).toContain(`next_start_line=${lines.length}`);
            expect(lines[0]).not.toContain("batch_line_cap");
          }

          // end_line > 1500 lines from start_line clamps to 1500 lines.
          const endClamped = expectText(
            yield* call("ec_ws_read", { path: "f2.txt", start_line: 10, end_line: 1600 }),
          );
          expect(endClamped.split("\n")[0]).toMatch(
            /^f2\.txt L10-1509\/1600 \(text, \d+B, truncated\)$/,
          );
          expect(endClamped.split("\n")).toHaveLength(MAX_READ_LINES + 1);

          // max_lines > 1500 rejected by schema validation.
          const overMaxLines = yield* call("ec_ws_read", {
            path: "f2.txt",
            max_lines: MAX_READ_LINES + 1,
          });
          expect(AiError.isAiError(overMaxLines)).toBe(true);

          // 13 slices rejected; 12 slices accepted.
          const overSlices = yield* call("ec_ws_read", {
            reads: Array.from({ length: MAX_BATCH_READ_SLICES + 1 }, () => ({
              path: "f1.txt",
              max_lines: 1,
            })),
          });
          expect(AiError.isAiError(overSlices)).toBe(true);

          // The eight smaller slices use 2280 lines. The four largest share the remaining 2220.
          const requestedBySlice = [900, 900, 600, 600, 450, 450, 300, 300, 240, 240, 150, 150];
          const cappedBatch = expectText(
            yield* call("ec_ws_read", {
              reads: requestedBySlice.map((maxLines, index) => ({
                path: `f${index + 1}.txt`,
                start_line: 1,
                max_lines: maxLines,
                force: true,
              })),
            }),
          );
          const blocks = cappedBatch.split("\n\n");
          expect(blocks).toHaveLength(MAX_BATCH_READ_SLICES);
          const totalEmittedLines = blocks.reduce(
            (sum, block) => sum + (block.split("\n").length - 1),
            0,
          );
          expect(totalEmittedLines).toBeLessThan(4500);
          expect(Buffer.byteLength(JSON.stringify(cappedBatch))).toBeLessThanOrEqual(16_384);
          for (let index = 0; index < 4; index += 1) {
            const blockLines = blocks[index]!.split("\n");
            expect(blockLines[0]).toContain("batch_line_cap");
            expect(blockLines[0]).toContain(`next_start_line=${blockLines.length}`);
          }
          expect(blocks.slice(4).every((block) => !block.includes("batch_line_cap"))).toBe(true);
          const next = blocks[3]!.split("\n").length;
          const followUp = expectText(
            yield* call("ec_ws_read", { path: "f4.txt", start_line: next, max_lines: 5 }),
          );
          expect(followUp).not.toContain("already read earlier");
          expect(followUp).toContain(`${next}| x`);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_read supports symbol targeting, mixed batches, oversized symbol truncation, and unknown symbol hints",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-read-symbol-" });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "service.ts"),
          [
            'import { helperUtil } from "./helper.ts";',
            'export { reexportedOp } from "./ops.ts";',
            "",
            "// leading note",
            "export function computeTotal(a: number, b: number): number {",
            "  return helperUtil(a) + b;",
            "}",
            "// trailing note",
            "",
            "export class OrderService {",
            "  process(id: string) {",
            "    return computeTotal(id.length, 1);",
            "  }",
            "}",
          ].join("\n") + "\n",
        );
        const bigBody = Array.from({ length: 1520 }, (_, i) => `  const step${i} = ${i};`).join(
          "\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "hugeFn.ts"),
          `export function megaProcessor() {\n${bigBody}\n  return step0;\n}\n`,
        );
        yield* fs.writeFileString(path.join(workspaceRoot, "notes.txt"), "plain text\nline 2\n");

        yield* Effect.gen(function* () {
          // Single symbol read with context_lines.
          const fnRead = expectText(
            yield* call("ec_ws_read", {
              path: "service.ts",
              symbol: "computeTotal",
              context_lines: 1,
            }),
          );
          const fnLines = fnRead.split("\n");
          expect(fnLines[0]).toMatch(
            /^service\.ts \[fn computeTotal L5-L7\] L4-8\/14 \(typescript, \d+B, truncated\)$/,
          );
          expect(fnLines[1]).toBe("4| // leading note");
          expect(fnLines[2]).toBe(
            "5| export function computeTotal(a: number, b: number): number {",
          );
          expect(fnLines.at(-1)).toBe("8| // trailing note");

          // Mixed batch: line range + symbol-targeted slice in one reads call.
          const mixed = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "service.ts", start_line: 1, end_line: 2 },
                { path: "service.ts", symbol: "OrderService.process" },
              ],
            }),
          );
          expect(mixed).toContain("service.ts L1-2/14");
          expect(mixed).toContain("service.ts [method OrderService.process L11-L13] L11-13/14");
          expect(mixed).toContain("12|     return computeTotal(id.length, 1);");

          // The wire cap can truncate a large symbol before the line ceiling.
          const oversized = expectText(
            yield* call("ec_ws_read", { path: "hugeFn.ts", symbol: "megaProcessor" }),
          );
          const oversizedLines = oversized.split("\n");
          expect(oversizedLines[0]).toMatch(
            /^hugeFn\.ts \[fn megaProcessor L1-L1523\] L1-\d+\/1523 \(typescript, \d+B, truncated, symbol_truncated, next_start_line=\d+\)$/,
          );
          expect(oversizedLines.length).toBeLessThan(1501);
          expect(oversizedLines[0]).toContain(`next_start_line=${oversizedLines.length}`);

          // Combining symbol with start_line or end_line fails cleanly.
          expect(
            yield* call("ec_ws_read", {
              path: "service.ts",
              symbol: "computeTotal",
              start_line: 1,
            }),
          ).toMatchObject({ code: "invalid_request" });
          expect(
            yield* call("ec_ws_read", { path: "service.ts", symbol: "computeTotal", end_line: 10 }),
          ).toMatchObject({ code: "invalid_request" });

          // Unsupported file extension fails with actionable message.
          const unsupported = yield* call("ec_ws_read", { path: "notes.txt", symbol: "anything" });
          expect(unsupported).toMatchObject({ code: "invalid_request" });
          expect(String((unsupported as { message: string }).message)).toContain("start_line");

          // Unknown symbol lists closest symbols and imported/re-exported source module hints.
          const importedMiss = yield* call("ec_ws_read", {
            path: "service.ts",
            symbol: "helperUtil",
          });
          expect(importedMiss).toMatchObject({ code: "invalid_request" });
          expect(String((importedMiss as { message: string }).message)).toContain("./helper.ts");

          const typoMiss = yield* call("ec_ws_read", {
            path: "service.ts",
            symbol: "computeTotl",
          });
          expect(typoMiss).toMatchObject({ code: "invalid_request" });
          expect(String((typoMiss as { message: string }).message)).toContain(
            "fn computeTotal L5-L7",
          );
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search defaults to limit 20, context_lines 1, anti-spill <= 9000B, and annotates enclosing symbols across languages",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-search-v2-" });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "app.ts"),
          [
            "export function handleAuth() {",
            "  const before = 1;",
            "  const token = 'polyglotNeedle';",
            "  const after = 2;",
            "  return token;",
            "}",
          ].join("\n") + "\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "lib.rs"),
          [
            "pub fn parse_frame() -> &'static str {",
            "    let a = 1;",
            '    let s = "polyglotNeedle";',
            "    s",
            "}",
          ].join("\n") + "\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "worker.py"),
          ["def run_job():", "    x = 1", '    val = "polyglotNeedle"', "    return val"].join(
            "\n",
          ) + "\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "main.go"),
          [
            "package main",
            "func serveHTTP() string {",
            '    msg := "polyglotNeedle"',
            "    return msg",
            "}",
          ].join("\n") + "\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "many.txt"),
          Array.from(
            { length: 40 },
            (_, i) => `bulkLine_${i + 1} ${"x".repeat(200)} bulkNeedle_${i + 1}`,
          ).join("\n") + "\n",
        );

        yield* Effect.gen(function* () {
          // Enclosing symbol annotations + default context_lines=1 across TS, Rust, Python, Go.
          const polyglot = expectText(
            yield* call("ec_ws_search", { query: "polyglotNeedle", literal: true }),
          );
          expect(polyglot).toContain("  [fn handleAuth L1-L6]");
          expect(polyglot).toContain("  2-   const before = 1;");
          expect(polyglot).toContain("  3:18|   const token = 'polyglotNeedle';");
          expect(polyglot).toContain("  4-   const after = 2;");
          expect(polyglot).toContain("  [fn parse_frame L1-L5]");
          expect(polyglot).toContain("  [fn run_job L1-L4]");
          expect(polyglot).toContain("  [fn serveHTTP L2-L5]");

          // Default limit is 20 and output stays well under 10,240B even for non-ACP callers.
          const bulkDefault = expectText(
            yield* call("ec_ws_search", { query: "bulkNeedle", literal: true }),
          );
          expect(bulkDefault.split("\n")[0]).toMatch(/^20\/40 hits, truncated, next_cursor=20$/);
          expect(Buffer.byteLength(bulkDefault, "utf8")).toBeLessThanOrEqual(9_000);

          // Even with explicit limit=50 on long lines, output caps <= 9,000B (anti-spill) with next_cursor.
          const bulk50 = expectText(
            yield* call("ec_ws_search", { query: "bulkNeedle", literal: true, limit: 50 }),
          );
          expect(Buffer.byteLength(bulk50, "utf8")).toBeLessThanOrEqual(9_000);
          expect(bulk50.split("\n")[0]).toMatch(/^\d+\/40 hits, truncated, next_cursor=\d+$/);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("workspace read caps the serialized response and preserves continuation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-wire-cap-" });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "wide.txt"),
        Array.from({ length: 100 }, () => '"\\\u{1f642}'.repeat(40)).join("\n"),
      );
      yield* fs.copyFile(
        path.join(workspaceRoot, "wide.txt"),
        path.join(workspaceRoot, "copy.txt"),
      );
      for (const [provider, cap] of [
        ["codex", 16_384],
        ["antigravity", ACP_INLINE_CAP_BYTES],
        ["acpRegistry", ACP_REGISTRY_INLINE_CAP_BYTES],
      ] as const) {
        yield* Effect.gen(function* () {
          const page = expectText(yield* call("ec_ws_read", { path: "wide.txt", force: true }));
          expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(cap);
          const next = /next_start_line=(\d+)/.exec(page.split("\n", 1)[0]!)?.[1];
          expect(next).toBeDefined();
          const continued = expectText(
            yield* call("ec_ws_read", {
              reads: [{ path: "wide.txt", StartLine: Number(next), EndLine: 100, MaxLines: 1 }],
              force: true,
            }),
          );
          expect(continued.split("\n")[1]).toContain(`${next}| `);
          expect(continued.split("\n")).toHaveLength(2);

          const batch = expectText(
            yield* call("ec_ws_read", {
              reads: [{ path: "wide.txt" }, { path: "copy.txt" }],
              force: true,
            }),
          );
          expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(cap);
          const blocks = batch.split("\n\n");
          expect(blocks).toHaveLength(2);
          expect(
            blocks.every((block) => /next_start_line=\d+/.test(block.split("\n", 1)[0]!)),
          ).toBe(true);
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              providerInstanceId: ProviderInstanceId.make(provider),
            }),
          ),
        );
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_read deduplicates repeated reads per run, charges 0 batch lines for stubs, invalidates on edit, and supports force: true",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-read-dedup-" });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "doc.ts"),
          Array.from({ length: 100 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join(
            "\n",
          ) + "\n",
        );
        for (const name of ["p1.txt", "p2.txt", "p3.txt"]) {
          yield* fs.writeFileString(
            path.join(workspaceRoot, name),
            Array.from({ length: 200 }, (_, i) => `${name}:${i + 1}`).join("\n") + "\n",
          );
        }

        yield* Effect.gen(function* () {
          // 1. First read returns full content.
          const first = expectText(
            yield* call("ec_ws_read", { path: "doc.ts", start_line: 1, end_line: 50 }),
          );
          expect(first).toContain("1| export const line_1 = 1;");

          // 2. Identical and strictly covered sub-range return 1-line dedup stub.
          const exactDup = expectText(
            yield* call("ec_ws_read", { path: "doc.ts", start_line: 1, end_line: 50 }),
          );
          expect(exactDup).toBe(
            "doc.ts: already read earlier in this run at L1-L50; pass force: true to re-read",
          );
          const subDup = expectText(
            yield* call("ec_ws_read", { path: "doc.ts", start_line: 10, end_line: 25 }),
          );
          expect(subDup).toBe(
            "doc.ts: already read earlier in this run at L1-L50; pass force: true to re-read",
          );

          // 3. Dedup stubs contribute 0 lines against the 600-line batch ceiling (200+200+200 + stub = 600).
          const batchWithStub = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "doc.ts", start_line: 5, end_line: 20 },
                { path: "p1.txt", start_line: 1, max_lines: 200 },
                { path: "p2.txt", start_line: 1, max_lines: 200 },
                { path: "p3.txt", start_line: 1, max_lines: 200 },
              ],
            }),
          );
          const blocks = batchWithStub.split("\n\n");
          expect(blocks).toHaveLength(4);
          expect(blocks[0]).toBe(
            "doc.ts: already read earlier in this run at L1-L50; pass force: true to re-read",
          );
          expect(blocks[3]!.split("\n")[0]).toMatch(/^p3\.txt L1-200\/200 /);
          expect(blocks[3]).not.toContain("batch_line_cap");

          // 4. force: true bypasses dedup (both single and batch call-level / slice-level).
          const forcedSingle = expectText(
            yield* call("ec_ws_read", {
              path: "doc.ts",
              start_line: 10,
              end_line: 12,
              force: true,
            }),
          );
          expect(forcedSingle).toContain("10| export const line_10 = 10;");

          const forcedCallLevel = expectText(
            yield* call("ec_ws_read", {
              force: true,
              reads: [{ path: "doc.ts", start_line: 10, end_line: 12 }],
            }),
          );
          expect(forcedCallLevel).toContain("10| export const line_10 = 10;");

          // 5. Editing the file via ec_ws_replace invalidates dedup automatically.
          expectText(
            yield* call("ec_ws_replace", {
              path: "doc.ts",
              line: 10,
              old: "line_10 = 10",
              new: "line_10 = 999",
            }),
          );
          const afterEdit = expectText(
            yield* call("ec_ws_read", { path: "doc.ts", start_line: 10, end_line: 12 }),
          );
          expect(afterEdit).toContain("10| export const line_10 = 999;");

          // 6. Intra-batch dedup: repeating a range later in the same batch returns a 1-line stub.
          const intraBatch = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "doc.ts", start_line: 60, end_line: 70 },
                { path: "doc.ts", start_line: 62, end_line: 68 },
              ],
            }),
          );
          const intraBlocks = intraBatch.split("\n\n");
          expect(intraBlocks).toHaveLength(2);
          expect(intraBlocks[0]).toContain("60| export const line_60 = 60;");
          expect(intraBlocks[1]).toBe(
            "doc.ts: already read earlier in this run at L60-L70; pass force: true to re-read",
          );
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_read and ec_ws_search enforce leaf-inspector read budget with soft warnings and hard capability_denied blocks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-inspector-budget-",
        });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "small.ts"),
          "export const alpha = 'budgetNeedle';\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "large.txt"),
          Array.from(
            { length: 3000 },
            (_, i) => `budgetLine_${String(i + 1).padStart(4, "0")}`,
          ).join("\n") + "\n",
        );

        // 1. Call-count budget: soft warning at 18th call, hard block on 26th call.
        yield* Effect.gen(function* () {
          for (let i = 1; i <= 17; i += 1) {
            const out = expectText(
              yield* call("ec_ws_search", {
                query: `budgetLine_${String(i).padStart(4, "0")}`,
                literal: true,
                context_lines: 0,
              }),
            );
            expect(out).not.toContain("[inspector_budget:");
          }
          const call18 = expectText(yield* call("ec_ws_read", { path: "small.ts", force: true }));
          expect(call18).toContain("[inspector_budget: 18/25 calls,");

          for (let i = 19; i <= 25; i += 1) {
            const out = expectText(
              yield* call("ec_ws_search", {
                query: `budgetLine_${String(i).padStart(4, "0")}`,
                literal: true,
                files_only: true,
              }),
            );
            expect(out).toContain(`[inspector_budget: ${i}/25 calls, ${i}/3000 lines`);
          }

          const blockedRead = yield* call("ec_ws_read", { path: "small.ts", force: true });
          expect(blockedRead).toMatchObject({ code: "capability_denied" });
          expect(String((blockedRead as { message: string }).message)).toContain(
            "Leaf-inspector read budget exhausted",
          );
          const blockedSearch = yield* call("ec_ws_search", {
            query: "budgetNeedle",
            literal: true,
          });
          expect(blockedSearch).toMatchObject({ code: "capability_denied" });
          const map = expectText(yield* call("ec_ws_map", {}));
          expect(map).toContain("small.ts");
          expect(map).not.toContain("[inspector_budget:");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: childThreadId,
              delegatedRole: "inspector",
              workspaceRoot,
            }),
          ),
        );

        // 2. Line-count budget: soft warning at 2,000 lines, hard block past 3,000 lines.
        yield* Effect.gen(function* () {
          // 9 calls * 200 distinct lines = 1,800 lines -> no warning yet.
          for (let i = 1; i <= 9; i += 1) {
            const out = expectText(
              yield* call("ec_ws_read", {
                path: "large.txt",
                start_line: (i - 1) * 200 + 1,
                max_lines: 200,
                force: true,
              }),
            );
            expect(out).not.toContain("[inspector_budget:");
          }
          // 10th call -> 2,000 lines -> soft warning appended.
          const at2000 = expectText(
            yield* call("ec_ws_read", {
              path: "large.txt",
              start_line: 1801,
              max_lines: 200,
              force: true,
            }),
          );
          expect(at2000).toContain("[inspector_budget: 10/25 calls, 2000/3000 lines");

          // 5 more calls * 200 distinct lines = 3,000 lines total -> next call blocked.
          for (let i = 11; i <= 15; i += 1) {
            expectText(
              yield* call("ec_ws_read", {
                path: "large.txt",
                start_line: (i - 1) * 200 + 1,
                max_lines: 200,
                force: true,
              }),
            );
          }
          const blockedByLines = yield* call("ec_ws_read", {
            path: "large.txt",
            start_line: 1,
            max_lines: 10,
            force: true,
          });
          expect(blockedByLines).toMatchObject({ code: "capability_denied" });
          expect(String((blockedByLines as { message: string }).message)).toContain("3000/3,000");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: siblingThreadId,
              delegatedRole: "inspector",
              workspaceRoot,
            }),
          ),
        );

        // 3. Non-inspector caller is unaffected past 26 calls.
        yield* Effect.gen(function* () {
          for (let i = 1; i <= 26; i += 1) {
            const out = expectText(
              yield* call("ec_ws_search", {
                query: `budgetLine_${String(i).padStart(4, "0")}`,
                literal: true,
              }),
            );
            expect(out).not.toContain("[inspector_budget:");
          }
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));

        // 4. Antigravity ACP inspector with soft warning still fits <= ACP_INLINE_CAP_BYTES.
        yield* fs.writeFileString(
          path.join(workspaceRoot, "wide-inspector.txt"),
          Array.from({ length: 200 }, (_, i) => `row_${i + 1}_${"w".repeat(120)}`).join("\n") +
            "\n",
        );
        yield* Effect.gen(function* () {
          for (let i = 1; i <= 17; i += 1) {
            expectText(
              yield* call("ec_ws_search", {
                query: `budgetLine_${String(i).padStart(4, "0")}`,
                literal: true,
              }),
            );
          }
          const cappedWithWarning = expectText(
            yield* call("ec_ws_read", {
              path: "wide-inspector.txt",
              start_line: 1,
              max_lines: 200,
              force: true,
            }),
          );
          expect(cappedWithWarning).toContain("[inspector_budget: 18/25 calls,");
          expect(Buffer.byteLength(cappedWithWarning, "utf8")).toBeLessThanOrEqual(
            ACP_INLINE_CAP_BYTES,
          );
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: ThreadId.make("thread-acp-inspector"),
              delegatedRole: "inspector",
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              workspaceRoot,
            }),
          ),
        );

        // 5. Failing probes (missing path / invalid regex) also count toward the 25-call cap.
        yield* Effect.gen(function* () {
          for (let i = 1; i <= 25; i += 1) {
            const err =
              i % 2 === 0
                ? yield* call("ec_ws_read", { path: `missing_${i}.ts` })
                : yield* call("ec_ws_search", { query: "[" });
            expect(err).toMatchObject({ code: "invalid_request" });
          }
          const blockedAfterErrors = yield* call("ec_ws_read", { path: "small.ts" });
          expect(blockedAfterErrors).toMatchObject({ code: "capability_denied" });
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: ThreadId.make("thread-error-probe-inspector"),
              delegatedRole: "inspector",
              workspaceRoot,
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "leaf-inspector handlers charge failed, mixed zero-line, empty, and zero-hit calls while refunding only bounded wholly duplicate reads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-inspector-mixed-",
        });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "small.ts"),
          "export const alpha = 'budgetNeedle';\n",
        );
        yield* fs.writeFileString(path.join(workspaceRoot, "empty.ts"), "");
        yield* fs.writeFileString(path.join(workspaceRoot, "other.ts"), "export const beta = 2;\n");

        yield* Effect.gen(function* () {
          // 1. Seed read cache (1/25).
          const seeded = expectText(yield* call("ec_ws_read", { path: "small.ts" }));
          expect(seeded).toContain("export const alpha = 'budgetNeedle';");

          // 2. Wholly duplicate single and batch reads refund while within the 6-read allowance (still 1/25).
          const dupSingle = expectText(yield* call("ec_ws_read", { path: "small.ts" }));
          expect(dupSingle).toContain("already read earlier in this run");
          expect(dupSingle).not.toContain("[inspector_budget:");

          const dupBatch = expectText(
            yield* call("ec_ws_read", {
              reads: [{ path: "small.ts" }, { path: "small.ts" }],
            }),
          );
          expect(dupBatch).toContain("already read earlier in this run");
          expect(dupBatch).not.toContain("[inspector_budget:");

          // 3. Mixed batch failing after a cached slice must stay charged (2/25).
          const failedMixed = yield* call("ec_ws_read", {
            reads: [{ path: "small.ts" }, { path: "missing-in-batch.ts" }],
          });
          expect(failedMixed).toMatchObject({ code: "invalid_request" });

          // 4. Partially-duplicate zero-line batch (cached + empty) stays charged (3/25).
          const partialZeroLine = expectText(
            yield* call("ec_ws_read", {
              reads: [{ path: "small.ts" }, { path: "empty.ts" }],
            }),
          );
          expect(partialZeroLine).toContain("already read earlier in this run");
          expect(partialZeroLine).toContain("empty.ts");

          // 5. Empty single read stays charged (4/25).
          const emptyRead = expectText(yield* call("ec_ws_read", { path: "empty.ts" }));
          expect(emptyRead).toContain("empty.ts");

          // 6. Zero-hit search stays charged (5/25).
          const zeroSearch = expectText(
            yield* call("ec_ws_search", {
              query: "definitely_absent_needle",
              literal: true,
            }),
          );
          expect(zeroSearch).toContain("0 hits");

          // 7. Exhaust the remaining 4 free duplicates (total 6 free); the 7th duplicate charges (6/25).
          for (let i = 3; i <= 6; i += 1) {
            const freeDup = expectText(yield* call("ec_ws_read", { path: "small.ts" }));
            expect(freeDup).toContain("already read earlier in this run");
          }
          const seventhDup = expectText(yield* call("ec_ws_read", { path: "small.ts" }));
          expect(seventhDup).toContain("already read earlier in this run");

          // 8. Calls 7..25 reach soft warning at 18/25, cap at 25/25, and block call 26.
          for (let i = 7; i <= 25; i += 1) {
            const out = expectText(
              yield* call("ec_ws_search", {
                query: `definitely_absent_needle_${i}`,
                literal: true,
              }),
            );
            if (i < 18) {
              expect(out).not.toContain("[inspector_budget:");
            } else {
              expect(out).toContain(`[inspector_budget: ${i}/25 calls,`);
            }
          }

          const blocked = yield* call("ec_ws_read", { path: "other.ts" });
          expect(blocked).toMatchObject({ code: "capability_denied" });
          expect(String((blocked as { message: string }).message)).toContain(
            "Leaf-inspector read budget exhausted (25/25 calls,",
          );
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: ThreadId.make("thread-inspector-mixed-charging"),
              delegatedRole: "inspector",
              workspaceRoot,
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_read water-fills 6-slice ACP batches, donates dedup/small-slice budget, and emits clean deferred notices without false runState marks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-read-fair-share-",
        });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });

        for (let i = 1; i <= 6; i += 1) {
          const content =
            Array.from(
              { length: 60 },
              (_, lineIdx) => `export const SLICE_${i}_LINE_${lineIdx + 1} = "${"q".repeat(80)}";`,
            ).join("\n") + "\n";
          yield* fs.writeFileString(path.join(workspaceRoot, "src", `s${i}.ts`), content);
        }
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "seen.ts"),
          Array.from(
            { length: 40 },
            (_, idx) => `export const SEEN_${idx + 1} = "${"s".repeat(80)}";`,
          ).join("\n") + "\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "tiny.ts"),
          ["export const A = 1;", "export const B = 2;", "export const C = 3;"].join("\n") + "\n",
        );
        yield* fs.writeFileString(path.join(workspaceRoot, "src", "empty.txt"), "");
        for (let i = 1; i <= 4; i += 1) {
          yield* fs.writeFileString(
            path.join(workspaceRoot, "src", `wide${i}.ts`),
            [
              `export function wideFn${i}() { /* ${"w".repeat(3_200)} */`,
              `  return "${"w".repeat(3_200)}";`,
              "}",
            ].join("\n") + "\n",
          );
        }

        const devinInstanceId = ProviderInstanceId.make("devin-acp");
        const customSettings: ServerSettingsModel = {
          ...DEFAULT_SERVER_SETTINGS,
          additionalWorkspaceRoots: [],
          providerInstances: {
            [devinInstanceId]: {
              driver: ProviderDriverKind.make("acpRegistry"),
            },
          },
        };

        // 1. 6-slice batch under antigravity (10_240) and acpRegistry (7_680): all 6 slices get non-empty fair-share prefixes.
        for (const scenario of [
          {
            label: "antigravity",
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            capBytes: ACP_INLINE_CAP_BYTES,
            serverSettings: undefined,
          },
          {
            label: "acpRegistry",
            providerInstanceId: devinInstanceId,
            capBytes: ACP_REGISTRY_INLINE_CAP_BYTES,
            serverSettings: customSettings,
          },
        ]) {
          yield* Effect.gen(function* () {
            const batch = expectText(
              yield* call("ec_ws_read", {
                reads: [
                  { path: "src/s1.ts" },
                  { path: "src/s2.ts" },
                  { path: "src/s3.ts" },
                  { path: "src/s4.ts" },
                  { path: "src/s5.ts" },
                  { path: "src/s6.ts" },
                ],
              }),
            );
            expect(Buffer.byteLength(batch, "utf8")).toBeLessThanOrEqual(scenario.capBytes);
            const blocks = batch.split("\n\n");
            expect(blocks).toHaveLength(6);
            for (let i = 0; i < 6; i += 1) {
              const rows = blocks[i]!.split("\n");
              const match = new RegExp(
                `^src/s${i + 1}\\.ts L1-(\\d+)/60 \\(typescript, \\d+B, truncated, next_start_line=(\\d+)\\)$`,
              ).exec(rows[0]!);
              expect(match, `${scenario.label} slice ${i + 1} header: ${rows[0]}`).not.toBeNull();
              const endLine = Number(match![1]);
              const nextStartLine = Number(match![2]);
              expect(endLine).toBeGreaterThanOrEqual(5);
              expect(nextStartLine).toBe(endLine + 1);
              expect(rows.length).toBe(endLine + 1);
            }
          }).pipe(
            Effect.provide(
              makeLayer({
                callerId: parentThreadId,
                providerInstanceId: scenario.providerInstanceId,
                ...(scenario.serverSettings === undefined
                  ? {}
                  : { serverSettings: scenario.serverSettings }),
                workspaceRoot,
              }),
            ),
          );
        }

        // 2. Mixed batch with run-deduped + intra-batch deduped + small + large slices under acpRegistry (7_680):
        // deduped and small slices donate their unused budget to the two large unread slices.
        yield* Effect.gen(function* () {
          expectText(
            yield* call("ec_ws_read", { path: "src/seen.ts", start_line: 1, end_line: 40 }),
          );
          const mixed = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "src/seen.ts", start_line: 1, end_line: 20 },
                { path: "src/tiny.ts" },
                { path: "src/tiny.ts", start_line: 1, end_line: 2 },
                { path: "src/empty.txt" },
                { path: "src/s1.ts" },
                { path: "src/s2.ts" },
              ],
            }),
          );
          expect(Buffer.byteLength(mixed, "utf8")).toBeLessThanOrEqual(
            ACP_REGISTRY_INLINE_CAP_BYTES,
          );
          const blocks = mixed.split("\n\n");
          expect(blocks).toHaveLength(6);
          expect(blocks[0]).toBe(
            "src/seen.ts: already read earlier in this run at L1-L40; pass force: true to re-read",
          );
          expect(blocks[1]).toContain("src/tiny.ts L1-3/3 (typescript, ");
          expect(blocks[2]).toBe(
            "src/tiny.ts: already read earlier in this run at L1-L3; pass force: true to re-read",
          );
          expect(blocks[3]).toBe("src/empty.txt L1-0/0 (text, 0B)");
          // With dedup + tiny + empty taking ~400B total, s1 and s2 split ~7,200B (~3,600B each -> >25 lines each).
          expect(blocks[4]!.split("\n").length).toBeGreaterThan(25);
          expect(blocks[5]!.split("\n").length).toBeGreaterThan(25);

          // If an earlier slice in the same batch is byte-truncated short of a later sub-slice,
          // the later sub-slice is NOT falsely intra-batch deduplicated.
          const truncatedOverlap = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "src/s3.ts", start_line: 1, end_line: 60 },
                { path: "src/s3.ts", start_line: 45, end_line: 55 },
                { path: "src/s4.ts" },
                { path: "src/s5.ts" },
              ],
            }),
          );
          expect(Buffer.byteLength(truncatedOverlap, "utf8")).toBeLessThanOrEqual(
            ACP_REGISTRY_INLINE_CAP_BYTES,
          );
          const overlapBlocks = truncatedOverlap.split("\n\n");
          expect(overlapBlocks).toHaveLength(4);
          expect(overlapBlocks[1]).not.toContain("already read earlier");
          expect(overlapBlocks[1]).toContain("45| export const SLICE_3_LINE_45");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              providerInstanceId: devinInstanceId,
              serverSettings: customSettings,
              workspaceRoot,
            }),
          ),
        );

        // 3. Deferred 0-line slice under acpRegistry cap emits clean notice (preserving symbol header, no inverted ranges),
        // is NOT marked read in runState on immediate follow-up, and preserves L1-0/0 for empty files.
        yield* Effect.gen(function* () {
          const deferredBatch = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "src/empty.txt" },
                { path: "src/wide1.ts", start_line: 2, end_line: 3 },
                { path: "src/wide2.ts", start_line: 2, end_line: 3 },
                { path: "src/wide3.ts", start_line: 2, end_line: 3 },
                { path: "src/wide4.ts", symbol: "wideFn4" },
              ],
            }),
          );
          expect(Buffer.byteLength(deferredBatch, "utf8")).toBeLessThanOrEqual(
            ACP_REGISTRY_INLINE_CAP_BYTES,
          );
          const blocks = deferredBatch.split("\n\n");
          expect(blocks).toHaveLength(5);
          expect(blocks[0]).toBe("src/empty.txt L1-0/0 (text, 0B)");
          expect(deferredBatch).not.toMatch(/L2-1\/3|L1-0\/3/);
          expect(blocks[3]).toBe(
            "src/wide3.ts [omitted: batch output cap reached; re-read with start_line=2]",
          );
          expect(blocks[4]).toBe(
            "src/wide4.ts [fn wideFn4 L1-L3] [omitted: batch output cap reached; re-read with start_line=1]",
          );

          // Immediate follow-up on deferred slice is NOT falsely deduplicated in runState.
          const followUp = expectText(
            yield* call("ec_ws_read", { path: "src/wide3.ts", start_line: 2, end_line: 3 }),
          );
          expect(followUp).not.toContain("already read earlier");
          expect(followUp).toContain("2|   return ");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              providerInstanceId: devinInstanceId,
              serverSettings: customSettings,
              workspaceRoot,
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "ec_diff supports 4500-line pages, 200-line default, cursor continuation, direct validation, and ACP byte-cap pagination on a real git diff",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        expect(MAX_DIFF_MAX_LINES).toBe(4500);
        expect(DEFAULT_DIFF_MAX_LINES).toBe(200);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const vcs = yield* VcsProcess.VcsProcess;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-diff-4500-",
        });

        const runGit = (args: ReadonlyArray<string>) =>
          vcs.run({
            operation: "WorkspaceHandlers.diff.test4500Git",
            command: "git",
            args,
            cwd: workspaceRoot,
          });

        yield* runGit(["init"]);
        yield* runGit(["config", "user.email", "test@example.com"]);
        yield* runGit(["config", "user.name", "Test User"]);
        const dataPath = path.join(workspaceRoot, "data.txt");
        yield* fs.writeFileString(dataPath, "base\n");
        yield* runGit(["add", "data.txt"]);
        yield* runGit(["commit", "-m", "initial"]);

        const addedRows = Array.from({ length: 4650 }, (_, index) => `r${index + 1}`);
        yield* fs.writeFileString(dataPath, `base\n${addedRows.join("\n")}\n`);

        let runId = "run:first";
        const liveLayer = makeLayer({
          callerId: parentThreadId,
          runId: () => runId,
          workspaceRoot,
          vcsRun: (input) => vcs.run(input),
        });

        yield* Effect.gen(function* () {
          const firstRead = expectText(
            yield* call("ec_ws_read", { path: "data.txt", end_line: 2 }),
          );
          const first = expectText(yield* call("ec_diff", { maxLines: 2 }));
          runId = "run:second";
          expect(
            yield* call("ec_ws_read", { reads: [{ path: "data.txt", endLine: 2 }] }),
          ).toContain("already read");
          expect(yield* call("ec_ws_read", { path: "data.txt", end_line: 2, force: true })).toBe(
            firstRead,
          );
          const replay = expectText(yield* call("ec_diff", { maxLines: 2 }));
          expect(replay).toContain("Diff is unchanged");
          expect(yield* call("ec_diff", { maxLines: 2, force: true })).toBe(first);
          expect(yield* call("ec_diff", { maxLines: 2, cursor: "2" })).toContain("diff L3-4/");

          const stat = { statOnly: true, paths: ["data.txt"] };
          expect(yield* call("ec_diff", stat)).toContain("data.txt");
          yield* fs.writeFileString(
            dataPath,
            `base\n${addedRows.join("\n").replace("r1\n", "z1\n")}\n`,
          );
          expect(yield* call("ec_diff", stat)).toContain("data.txt");
          expect(yield* call("ec_diff", stat)).toContain("Diff is unchanged");

          const staged = { ...stat, staged: true };
          yield* runGit(["add", "data.txt"]);
          expect(yield* call("ec_diff", staged)).toContain("data.txt");
          yield* fs.writeFileString(dataPath, `base\n${addedRows.join("\n")}\n`);
          yield* runGit(["add", "data.txt"]);
          expect(yield* call("ec_diff", staged)).toContain("data.txt");
          yield* runGit(["reset", "HEAD", "--", "data.txt"]);

          const extra = path.join(workspaceRoot, "extra.txt");
          const untracked = { statOnly: true, paths: ["extra.txt"] };
          yield* fs.writeFileString(extra, "a\n");
          expect(yield* call("ec_diff", untracked)).toContain("extra.txt");
          yield* fs.writeFileString(extra, "b\n");
          expect(yield* call("ec_diff", untracked)).toContain("extra.txt");
          expect(yield* call("ec_diff", untracked)).toContain("Diff is unchanged");
          yield* fs.remove(extra);

          const base = { ...stat, baseRef: "review-base" };
          yield* runGit(["branch", "review-base"]);
          expect(yield* call("ec_diff", base)).toContain("data.txt");
          yield* runGit(["commit", "--allow-empty", "-m", "move base"]);
          yield* runGit(["branch", "-f", "review-base", "HEAD"]);
          expect(yield* call("ec_diff", base)).toContain("data.txt");

          yield* runGit(["rm", "--cached", "data.txt"]);
          expect(yield* call("ec_diff", base)).toContain("data.txt");
          yield* fs.writeFileString(
            dataPath,
            `base\n${addedRows.join("\n").replace("r1\n", "z1\n")}\n`,
          );
          expect(yield* call("ec_diff", base)).toContain("data.txt");
          yield* runGit(["reset", "HEAD", "--", "data.txt"]);
          yield* fs.writeFileString(dataPath, `base\n${addedRows.join("\n")}\n`);
        }).pipe(Effect.provide(liveLayer));

        for (const [callerId, providerSessionId] of [
          [parentThreadId, "other-session"],
          [siblingThreadId, `provider:${parentThreadId}`],
        ] as const) {
          yield* Effect.gen(function* () {
            expect(yield* call("ec_diff", { maxLines: 2 })).toContain("diff L1-2/");
            expect(yield* call("ec_ws_read", { path: "data.txt", end_line: 2 })).toContain("2| r1");
          }).pipe(
            Effect.provide(
              makeLayer({
                callerId,
                providerSessionId,
                runId: () => runId,
                workspaceRoot,
                shells: { [callerId]: { ...liveThreadShell(callerId), projectId } },
                vcsRun: (input) => vcs.run(input),
              }),
            ),
          );
        }

        const fullDiffBody = yield* Effect.gen(function* () {
          const defaultPage = expectText(yield* call("ec_diff", {}));
          const [defaultHeader, ...defaultBody] = defaultPage.split("\n");
          const defaultMatch = /^diff L1-200\/(\d+) \(working, truncated, next_cursor=200\)$/.exec(
            defaultHeader!,
          );
          expect(defaultMatch).not.toBeNull();
          const totalLines = Number(defaultMatch![1]);
          expect(totalLines).toBeGreaterThan(MAX_DIFF_MAX_LINES);
          expect(defaultBody).toHaveLength(DEFAULT_DIFF_MAX_LINES);

          const combined: string[] = [];
          let offset = 0;
          while (offset < totalLines) {
            const page = expectText(
              yield* call("ec_diff", {
                maxLines: MAX_DIFF_MAX_LINES,
                ...(offset === 0 ? {} : { cursor: String(offset) }),
              }),
            );
            expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(16_384);
            const [header, ...body] = page.split("\n");
            expect(header).toContain(`diff L${offset + 1}-${offset + body.length}/${totalLines}`);
            expect(body.length).toBeGreaterThan(0);
            expect(body.length).toBeLessThanOrEqual(MAX_DIFF_MAX_LINES);
            combined.push(...body);
            offset += body.length;
            if (offset < totalLines) expect(header).toContain(`next_cursor=${offset}`);
          }
          expect(combined).toHaveLength(totalLines);
          const addedInDiff = combined.filter((line) => /^\+r\d+$/.test(line));
          expect(addedInDiff).toEqual(addedRows.map((row) => `+${row}`));

          for (const invalidMaxLines of [0, MAX_DIFF_MAX_LINES + 1, 1.5]) {
            const rejected = yield* call("ec_diff", { maxLines: invalidMaxLines });
            expect(AiError.isAiError(rejected)).toBe(true);
            if (AiError.isAiError(rejected)) {
              expect(rejected.reason._tag).toBe("ToolParameterValidationError");
            }
          }

          return combined;
        }).pipe(Effect.provide(liveLayer));

        let directVcsCalls = 0;
        const countingVcsLayer = Layer.mock(VcsProcess.VcsProcess)({
          run: (input) => {
            directVcsCalls += 1;
            return vcs.run(input);
          },
        });
        for (const invalidMaxLines of [0, MAX_DIFF_MAX_LINES + 1, 1.5]) {
          const directFailure = yield* Effect.flip(
            runWorkspaceDiff({
              rootAbsolute: workspaceRoot,
              maxLines: invalidMaxLines,
            }),
          ).pipe(Effect.provide(countingVcsLayer));
          expect(directFailure).toMatchObject({ code: "invalid_request" });
        }
        expect(directVcsCalls).toBe(0);

        const devinInstanceId = ProviderInstanceId.make("devin-acp");
        const customSettings: ServerSettingsModel = {
          ...DEFAULT_SERVER_SETTINGS,
          additionalWorkspaceRoots: [],
          providerInstances: {
            [devinInstanceId]: {
              driver: ProviderDriverKind.make("acpRegistry"),
            },
          },
        };
        const serializedBytes = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8");

        for (const { cap, layer: acpLayer } of [
          {
            cap: ACP_INLINE_CAP_BYTES,
            layer: makeLayer({
              callerId: parentThreadId,
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              workspaceRoot,
              vcsRun: (input) => vcs.run(input),
            }),
          },
          {
            cap: ACP_REGISTRY_INLINE_CAP_BYTES,
            layer: makeLayer({
              callerId: parentThreadId,
              providerInstanceId: devinInstanceId,
              serverSettings: customSettings,
              workspaceRoot,
              vcsRun: (input) => vcs.run(input),
            }),
          },
        ]) {
          yield* Effect.gen(function* () {
            const collected: string[] = [];
            let cursor: string | undefined;
            let expectedOffset = 0;
            let pages = 0;
            do {
              pages += 1;
              const page = expectText(
                yield* call("ec_diff", {
                  maxLines: MAX_DIFF_MAX_LINES,
                  ...(cursor === undefined ? {} : { cursor }),
                }),
              );
              expect(serializedBytes(page)).toBeLessThanOrEqual(cap);
              const [header, ...body] = page.split("\n");
              const headerMatch = /^diff L(\d+)-(\d+)\/(\d+) \(([^)]+)\)$/.exec(header!);
              expect(headerMatch).not.toBeNull();
              const start = Number(headerMatch![1]);
              const end = Number(headerMatch![2]);
              const total = Number(headerMatch![3]);
              const flags = headerMatch![4]!;
              expect(start).toBe(expectedOffset + 1);
              expect(end).toBe(expectedOffset + body.length);
              expect(total).toBe(fullDiffBody.length);
              collected.push(...body);
              expectedOffset = end;

              const cursorMatch = /next_cursor=(\d+)/.exec(flags);
              if (end < total) {
                expect(cursorMatch?.[1]).toBe(String(end));
                cursor = cursorMatch?.[1];
              } else {
                expect(cursorMatch).toBeNull();
                cursor = undefined;
              }
            } while (cursor !== undefined);
            expect(pages).toBeGreaterThan(1);
            expect(collected).toEqual(fullDiffBody);
          }).pipe(Effect.provide(acpLayer));
        }
      }),
    ).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect(
  "workspace lineage walk resolves the worktree at hop 48 and falls back at hop 49 or on a cycle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        expect(MAX_LINEAGE_DEPTH).toBe(48);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-lineage-root-" });
        const rootWorktree = path.join(rootDir, "wt-root");
        const midDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-lineage-mid-" });
        yield* fs.makeDirectory(rootWorktree, { recursive: true });
        yield* fs.writeFileString(path.join(rootWorktree, "wt-root.txt"), "root worktree\n");
        yield* fs.writeFileString(path.join(midDir, "mid-only.txt"), "mid project\n");

        const rootProjectId = ProjectId.make("project:lineage-root");
        const midProjectId = ProjectId.make("project:lineage-mid");
        const makeProject = (id: ProjectId, workspaceRoot: string): Project => ({
          id,
          title: id,
          workspaceRoot,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          faviconPath: null,
          autoPull: false,
          projectIcon: null,
          pinnedAt: null,
          archivedAt: null,
        });
        const projects: Record<ProjectId, Project> = {
          [rootProjectId]: makeProject(rootProjectId, rootDir),
          [midProjectId]: makeProject(midProjectId, midDir),
        };

        const chainIds = Array.from({ length: MAX_LINEAGE_DEPTH + 2 }, (_, index) =>
          ThreadId.make(`thread:ws-depth-${index}`),
        );
        const shells: Record<ThreadId, OrchestrationV2ThreadShell> = {
          [chainIds[0]!]: {
            ...liveThreadShell(chainIds[0]!),
            projectId: rootProjectId,
            worktreePath: rootWorktree,
          },
        };
        for (let depth = 1; depth < chainIds.length; depth += 1) {
          const id = chainIds[depth]!;
          shells[id] = {
            ...liveThreadShell(id),
            projectId: midProjectId,
            lineage: {
              rootThreadId: chainIds[0]!,
              parentThreadId: chainIds[depth - 1]!,
              relationshipToParent: "subagent",
            },
          };
        }

        const cycleA = ThreadId.make("thread:ws-cycle-a");
        const cycleB = ThreadId.make("thread:ws-cycle-b");
        shells[cycleA] = {
          ...liveThreadShell(cycleA),
          projectId: midProjectId,
          lineage: {
            rootThreadId: cycleA,
            parentThreadId: cycleB,
            relationshipToParent: "subagent",
          },
        };
        shells[cycleB] = {
          ...liveThreadShell(cycleB),
          projectId: midProjectId,
          lineage: {
            rootThreadId: cycleA,
            parentThreadId: cycleA,
            relationshipToParent: "subagent",
          },
        };

        yield* Effect.gen(function* () {
          const fromRoot = expectText(yield* call("ec_ws_read", { path: "wt-root.txt" }));
          expect(fromRoot).toBe("wt-root.txt L1-1/1 (text, 14B)\n1| root worktree");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: chainIds[MAX_LINEAGE_DEPTH]!,
              subagent: true,
              workspaceRoot: midDir,
              shells,
              projects,
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const fromMid = expectText(yield* call("ec_ws_read", { path: "mid-only.txt" }));
          expect(fromMid).toBe("mid-only.txt L1-1/1 (text, 12B)\n1| mid project");
          const deniedRoot = yield* call("ec_ws_read", {
            root: rootWorktree,
            path: "wt-root.txt",
          });
          expect(deniedRoot).toMatchObject({ code: "invalid_request" });
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: chainIds[MAX_LINEAGE_DEPTH + 1]!,
              subagent: true,
              workspaceRoot: midDir,
              shells,
              projects,
            }),
          ),
        );

        // Cyclic parent pointers terminate cleanly.
        yield* Effect.gen(function* () {
          const fromCycle = expectText(yield* call("ec_ws_read", { path: "mid-only.txt" }));
          expect(fromCycle).toBe("mid-only.txt L1-1/1 (text, 12B)\n1| mid project");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: cycleA,
              subagent: true,
              workspaceRoot: midDir,
              shells,
              projects,
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "ec_diff and ec_ws_recent support nested git repos and worktrees inside a non-git allowed root while rejecting escapes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const vcs = yield* VcsProcess.VcsProcess;
        const parentRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-nested-parent-" });
        const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-nested-outside-" });
        const nestedRepo = path.join(parentRoot, "nested-repo");
        const nestedWorktree = path.join(parentRoot, "nested-worktree");
        const symlinkedGitDir = path.join(parentRoot, "symlinked-git-repo");
        const plainSubdir = path.join(parentRoot, "plain-subdir");
        const escapeLink = path.join(parentRoot, "escape-link");
        yield* fs.makeDirectory(path.join(nestedRepo, "src"), { recursive: true });
        yield* fs.makeDirectory(path.join(outsideRoot, ".git"), { recursive: true });
        yield* fs.makeDirectory(symlinkedGitDir, { recursive: true });
        yield* fs.makeDirectory(plainSubdir, { recursive: true });
        const createDirectoryLink = (target: string, linkPath: string) =>
          Effect.promise(() =>
            NodeFS.promises
              .symlink(target, linkPath, "junction")
              .catch(() => NodeFS.promises.symlink(target, linkPath, "dir")),
          );
        yield* createDirectoryLink(outsideRoot, escapeLink);
        yield* createDirectoryLink(
          path.join(outsideRoot, ".git"),
          path.join(symlinkedGitDir, ".git"),
        );

        const runGit = (cwd: string, args: ReadonlyArray<string>) =>
          vcs.run({
            operation: "WorkspaceHandlers.diff.nestedGit",
            command: "git",
            args,
            cwd,
          });

        yield* runGit(nestedRepo, ["init"]);
        yield* runGit(nestedRepo, ["config", "user.email", "test@example.com"]);
        yield* runGit(nestedRepo, ["config", "user.name", "Test User"]);
        yield* fs.writeFileString(path.join(nestedRepo, "src", "a.ts"), "export const a = 1;\n");
        yield* fs.writeFileString(path.join(nestedRepo, "src", "b.ts"), "export const b = 1;\n");
        yield* runGit(nestedRepo, ["add", "src/a.ts", "src/b.ts"]);
        yield* runGit(nestedRepo, ["commit", "-m", "initial"]);

        yield* runGit(nestedRepo, ["worktree", "add", "-b", "wt-branch", nestedWorktree, "HEAD"]);
        yield* runGit(nestedWorktree, ["config", "user.email", "test@example.com"]);
        yield* runGit(nestedWorktree, ["config", "user.name", "Test User"]);

        yield* fs.writeFileString(path.join(nestedRepo, "src", "a.ts"), "export const a = 2;\n");
        yield* fs.writeFileString(
          path.join(nestedWorktree, "src", "b.ts"),
          "export const b = 3;\n",
        );

        yield* Effect.gen(function* () {
          const workingDiff = expectText(yield* call("ec_diff", { root: nestedRepo }));
          expect(workingDiff).toContain("src/a.ts");

          const baseRefDiff = expectText(
            yield* call("ec_diff", {
              root: nestedRepo,
              baseRef: "HEAD",
              statOnly: true,
              paths: ["src/a.ts"],
            }),
          );
          expect(baseRefDiff).toContain("src/a.ts");

          const recentRepo = expectText(yield* call("ec_ws_recent", { root: nestedRepo }));
          expect(recentRepo).toContain("src/a.ts");

          const wtDiff = expectText(yield* call("ec_diff", { root: nestedWorktree }));
          expect(wtDiff).toContain("src/b.ts");

          const recentWt = expectText(yield* call("ec_ws_recent", { root: nestedWorktree }));
          expect(recentWt).toContain("src/b.ts");

          const nonGitWithBaseRef = expectText(
            yield* call("ec_diff", { root: parentRoot, baseRef: "HEAD" }),
          );
          expect(nonGitWithBaseRef).toBe("0 diff lines (not a git repository)");

          const invalidNestedRef = yield* call("ec_diff", {
            root: nestedRepo,
            baseRef: "nonexistent-ref",
          });
          expect(invalidNestedRef).toMatchObject({ code: "invalid_request" });

          const escapedDiff = yield* call("ec_diff", { root: escapeLink });
          expect(escapedDiff).toMatchObject({ code: "invalid_request" });
          const escapedRecent = yield* call("ec_ws_recent", { root: escapeLink });
          expect(escapedRecent).toMatchObject({ code: "invalid_request" });

          const symlinkedGitDiff = yield* call("ec_diff", { root: symlinkedGitDir });
          expect(symlinkedGitDiff).toMatchObject({ code: "invalid_request" });
          const symlinkedGitRecent = yield* call("ec_ws_recent", { root: symlinkedGitDir });
          expect(symlinkedGitRecent).toMatchObject({ code: "invalid_request" });

          const plainSubdirDiff = yield* call("ec_diff", { root: plainSubdir });
          expect(plainSubdirDiff).toMatchObject({ code: "invalid_request" });
          const plainSubdirRecent = yield* call("ec_ws_recent", { root: plainSubdir });
          expect(plainSubdirRecent).toMatchObject({ code: "invalid_request" });
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot: parentRoot,
              vcsRun: (input) => vcs.run(input),
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect(
  "ec_ws_read rejects binary and invalid UTF-8 files before decoding in single and batch reads with structured unsupported error",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-read-binary-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "valid.ts"),
          "export const ok = 'héllo';\n",
        );
        yield* fs.writeFile(
          path.join(workspaceRoot, "src", "bom.txt"),
          Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("bom-line\n", "utf8")]),
        );
        yield* fs.writeFile(
          path.join(workspaceRoot, "src", "nul-head.bin"),
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]),
        );
        const tailBytes = new Uint8Array(1600);
        tailBytes.fill(0x61);
        tailBytes[1500] = 0x00;
        yield* fs.writeFile(path.join(workspaceRoot, "src", "nul-tail.bin"), tailBytes);
        yield* fs.writeFile(
          path.join(workspaceRoot, "src", "invalid-utf8.bin"),
          new Uint8Array([0xff, 0xfe, 0x80, 0x81, 0x61]),
        );

        const parseUnsupported = (failure: unknown) => {
          expect(failure).toMatchObject({ code: "invalid_request" });
          const message = String((failure as { readonly message: string }).message);
          return JSON.parse(message) as Record<string, unknown>;
        };

        yield* Effect.gen(function* () {
          const singleNulHead = parseUnsupported(
            yield* call("ec_ws_read", { path: "src/nul-head.bin" }),
          );
          expect(singleNulHead).toMatchObject({
            status: "unsupported",
            operation: "ec_ws_read",
            path: "src/nul-head.bin",
            reason: expect.any(String),
            needed: expect.any(String),
          });

          const singleNulTail = parseUnsupported(
            yield* call("ec_ws_read", { path: "src/nul-tail.bin" }),
          );
          expect(singleNulTail).toMatchObject({
            status: "unsupported",
            operation: "ec_ws_read",
            path: "src/nul-tail.bin",
            reason: expect.any(String),
            needed: expect.any(String),
          });

          const singleInvalidUtf8 = parseUnsupported(
            yield* call("ec_ws_read", { path: "src/invalid-utf8.bin" }),
          );
          expect(singleInvalidUtf8).toMatchObject({
            status: "unsupported",
            operation: "ec_ws_read",
            path: "src/invalid-utf8.bin",
            reason: expect.any(String),
            needed: expect.any(String),
          });

          const batchBinary = parseUnsupported(
            yield* call("ec_ws_read", {
              reads: [{ path: "src/valid.ts" }, { path: "src/nul-head.bin" }],
            }),
          );
          expect(batchBinary).toMatchObject({
            status: "unsupported",
            operation: "ec_ws_read",
            slice: "reads[1] ('src/nul-head.bin')",
            path: "src/nul-head.bin",
            reason: expect.any(String),
            needed: expect.any(String),
          });

          const batchInvalidUtf8 = parseUnsupported(
            yield* call("ec_ws_read", {
              reads: [{ path: "src/valid.ts" }, { path: "src/invalid-utf8.bin" }],
            }),
          );
          expect(batchInvalidUtf8).toMatchObject({
            status: "unsupported",
            operation: "ec_ws_read",
            slice: "reads[1] ('src/invalid-utf8.bin')",
            path: "src/invalid-utf8.bin",
            reason: expect.any(String),
            needed: expect.any(String),
          });

          // Rejected batches must not record dedup entries for earlier text slices.
          const validText = expectText(yield* call("ec_ws_read", { path: "src/valid.ts" }));
          expect(validText).toContain("export const ok = 'héllo';");
          expect(validText).not.toContain("unchanged since earlier");

          const bomText = expectText(yield* call("ec_ws_read", { path: "src/bom.txt" }));
          expect(bomText).toContain("\uFEFFbom-line");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace enforces exact normalized delegated checklist file scope and bound root on edit and create while preserving leader, worktree, symlink and reservation semantics",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-scope-main-" });
        const alternateRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-scope-alt-" });
        const worktreeRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-scope-wt-" });
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-scope-cfg-" });

        for (const root of [workspaceRoot, alternateRoot, worktreeRoot]) {
          yield* fs.makeDirectory(path.join(root, "src", "sub"), { recursive: true });
          yield* fs.writeFileString(
            path.join(root, "src", "allowed.ts"),
            "export const v = 'initial';\n",
          );
          yield* fs.writeFileString(
            path.join(root, "src", "other.ts"),
            "export const other = 'untouched';\n",
          );
        }
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "allowed.ts.bak"),
          "export const bak = 'untouched';\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "secret.ts"),
          "export const secret = 'untouched';\n",
        );

        const symlinkAllowedPath = path.join(workspaceRoot, "src", "linked.ts");
        const symlinksSupported = yield* Effect.try({
          try: () =>
            NodeFS.symlinkSync(path.join(workspaceRoot, "src", "secret.ts"), symlinkAllowedPath),
          catch: () => "unsupported" as const,
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

        const wtChildThreadId = ThreadId.make("thread:wt-coder");
        const configLayer = ServerConfig.ServerConfig.layerTest(workspaceRoot, configDir);
        const scope = yield* teamScratchpadScope(parentThreadId).pipe(Effect.provide(configLayer));
        const { items } = yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            {
              text: "Shared scoped item",
              status: "in_progress",
              owner: "Coder",
              root: workspaceRoot,
              files: [
                "./src/allowed.ts",
                "src\\created.ts",
                ...(symlinksSupported ? ["src/linked.ts"] : []),
              ],
            },
            {
              text: "Worktree scoped item",
              status: "in_progress",
              owner: "Coder",
              root: workspaceRoot,
              files: ["src/allowed.ts"],
            },
          ],
        }).pipe(Effect.provide(configLayer));
        const sharedItemId = items[0]!.id;
        const wtItemId = items[1]!.id;

        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make("task-shared-coder"),
          childThreadId,
          checklistItemId: sharedItemId,
          ownerRole: "implementation",
          baseSha: null,
          root: workspaceRoot,
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make("task-wt-coder"),
          childThreadId: wtChildThreadId,
          checklistItemId: wtItemId,
          ownerRole: "implementation",
          baseSha: null,
          root: worktreeRoot,
        }).pipe(Effect.provide(configLayer));

        const shells: Record<string, OrchestrationV2ThreadShell> = {
          [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId, title: "Leader" },
          [childThreadId]: {
            ...liveThreadShell(childThreadId),
            projectId,
            title: "Shared Coder",
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent",
            },
          },
          [wtChildThreadId]: {
            ...liveThreadShell(wtChildThreadId),
            projectId,
            title: "Worktree Coder",
            worktreePath: worktreeRoot,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent",
            },
          },
          [siblingThreadId]: {
            ...liveThreadShell(siblingThreadId),
            projectId,
            title: "Sibling Coder",
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent",
            },
          },
        };

        let prepareMissingCalls = 0;
        const layerFor = (callerId: ThreadId, options?: { readonly mockCreate?: boolean }) =>
          makeLayer({
            callerId,
            subagent: callerId !== parentThreadId,
            workspaceRoot,
            shells,
            configLayer,
            serverSettings: {
              ...DEFAULT_SERVER_SETTINGS,
              additionalWorkspaceRoots: [alternateRoot],
            },
            ...(options?.mockCreate === true
              ? {
                  workspaceFileSystem: {
                    prepareMissing: (input) =>
                      Effect.sync(() => {
                        prepareMissingCalls += 1;
                        return {
                          publish: Effect.succeed({
                            relativePath: input.relativePath,
                            line: 1,
                            endLine: 1,
                            removedLines: 0,
                            addedLines: 1,
                            before: "",
                            after: input.newText,
                            contextBefore: [],
                            contextAfter: [],
                            changed: true,
                          }),
                        };
                      }),
                  },
                }
              : {}),
          });

        // 1. Shared Coder edit in-scope (including normalized path spelling) succeeds.
        const inScopeEdit = expectText(
          yield* call("ec_ws_replace", {
            path: "./src/sub/../allowed.ts",
            line: 1,
            old: "'initial'",
            new: "'updated'",
          }).pipe(Effect.provide(layerFor(childThreadId))),
        );
        expect(inScopeEdit).toContain("OK src/allowed.ts");
        expect(yield* fs.readFileString(path.join(workspaceRoot, "src", "allowed.ts"))).toBe(
          "export const v = 'updated';\n",
        );

        // 2. Shared Coder edit out-of-scope (sibling file, prefix-similar file, wrong root) is denied before mutation.
        const outOfScopeEdit = yield* call("ec_ws_replace", {
          path: "src/other.ts",
          line: 1,
          old: "'untouched'",
          new: "'hijacked'",
        }).pipe(Effect.provide(layerFor(childThreadId)));
        expect(outOfScopeEdit).toMatchObject({ code: "capability_denied" });
        expect(yield* fs.readFileString(path.join(workspaceRoot, "src", "other.ts"))).toBe(
          "export const other = 'untouched';\n",
        );

        const prefixSuffixEdit = yield* call("ec_ws_replace", {
          path: "src/allowed.ts.bak",
          line: 1,
          old: "'untouched'",
          new: "'hijacked'",
        }).pipe(Effect.provide(layerFor(childThreadId)));
        expect(prefixSuffixEdit).toMatchObject({ code: "capability_denied" });
        expect(yield* fs.readFileString(path.join(workspaceRoot, "src", "allowed.ts.bak"))).toBe(
          "export const bak = 'untouched';\n",
        );

        const wrongRootEdit = yield* call("ec_ws_replace", {
          root: alternateRoot,
          path: "src/allowed.ts",
          line: 1,
          old: "'initial'",
          new: "'hijacked-alt'",
        }).pipe(Effect.provide(layerFor(childThreadId)));
        expect(wrongRootEdit).toMatchObject({ code: "capability_denied" });
        expect(yield* fs.readFileString(path.join(alternateRoot, "src", "allowed.ts"))).toBe(
          "export const v = 'initial';\n",
        );

        // 3. Symlink at an allowed path targeting an unassigned file is denied before mutation.
        if (symlinksSupported) {
          const symlinkEdit = yield* call("ec_ws_replace", {
            path: "src/linked.ts",
            line: 1,
            old: "'untouched'",
            new: "'via-symlink'",
          }).pipe(Effect.provide(layerFor(childThreadId)));
          expect(symlinkEdit).toMatchObject({ code: "capability_denied" });
          expect(yield* fs.readFileString(path.join(workspaceRoot, "src", "secret.ts"))).toBe(
            "export const secret = 'untouched';\n",
          );
        }

        // 4. Shared Coder create (old === "") enforces exact assigned allowlist before prepareMissing.
        const outOfScopeCreate = yield* call("ec_ws_replace", {
          path: "src/unassigned-new.ts",
          old: "",
          new: "export const nope = 1;\n",
        }).pipe(
          Effect.provide(layerFor(childThreadId, { mockCreate: true })),
          Effect.provideService(HostProcess.Platform, "win32"),
        );
        expect(outOfScopeCreate).toMatchObject({ code: "capability_denied" });
        expect(prepareMissingCalls).toBe(0);

        const inScopeCreate = expectText(
          yield* call("ec_ws_replace", {
            path: "./src/created.ts",
            old: "",
            new: "export const created = 1;",
          }).pipe(
            Effect.provide(layerFor(childThreadId, { mockCreate: true })),
            Effect.provideService(HostProcess.Platform, "win32"),
          ),
        );
        expect(inScopeCreate).toContain("OK src/created.ts");
        expect(prepareMissingCalls).toBe(1);

        // 5. Reservations still apply to in-scope edits.
        const reservation = yield* reserveTeamFiles(scope, {
          ownerThreadId: siblingThreadId,
          ownerLabel: "Sibling Coder",
          root: workspaceRoot,
          files: ["src/allowed.ts"],
          mode: "block",
          ttlMinutes: 10,
        }).pipe(Effect.provide(configLayer));
        const blockedByReservation = yield* call("ec_ws_replace", {
          path: "src/allowed.ts",
          line: 1,
          old: "'updated'",
          new: "'blocked'",
        }).pipe(Effect.provide(layerFor(childThreadId)));
        expect(blockedByReservation).toMatchObject({ code: "capability_denied" });
        expect(String((blockedByReservation as { readonly message: string }).message)).toContain(
          reservation.reservation.id,
        );
        yield* releaseTeamReservation(scope, {
          reservationId: reservation.reservation.id,
          callerThreadId: siblingThreadId,
        }).pipe(Effect.provide(configLayer));

        // 6. Isolated worktree Coder can edit its assigned file inside worktree, not other files or main root.
        const wtInScope = expectText(
          yield* call("ec_ws_replace", {
            path: "src/allowed.ts",
            line: 1,
            old: "'initial'",
            new: "'wt-updated'",
          }).pipe(Effect.provide(layerFor(wtChildThreadId))),
        );
        expect(wtInScope).toContain("OK src/allowed.ts");
        expect(yield* fs.readFileString(path.join(worktreeRoot, "src", "allowed.ts"))).toBe(
          "export const v = 'wt-updated';\n",
        );

        const wtOutOfScope = yield* call("ec_ws_replace", {
          path: "src/other.ts",
          line: 1,
          old: "'untouched'",
          new: "'wt-hijacked'",
        }).pipe(Effect.provide(layerFor(wtChildThreadId)));
        expect(wtOutOfScope).toMatchObject({ code: "capability_denied" });
        expect(yield* fs.readFileString(path.join(worktreeRoot, "src", "other.ts"))).toBe(
          "export const other = 'untouched';\n",
        );

        const wtWrongRoot = yield* call("ec_ws_replace", {
          root: workspaceRoot,
          path: "src/allowed.ts",
          line: 1,
          old: "'updated'",
          new: "'wt-escape'",
        }).pipe(Effect.provide(layerFor(wtChildThreadId)));
        expect(wtWrongRoot).toMatchObject({ code: "capability_denied" });

        // 7. Top-level Leader remains authorized across roots and files.
        const leaderEditOther = expectText(
          yield* call("ec_ws_replace", {
            path: "src/other.ts",
            line: 1,
            old: "'untouched'",
            new: "'leader-ok'",
          }).pipe(Effect.provide(layerFor(parentThreadId))),
        );
        expect(leaderEditOther).toContain("OK src/other.ts");

        const leaderEditAlt = expectText(
          yield* call("ec_ws_replace", {
            root: alternateRoot,
            path: "src/allowed.ts",
            line: 1,
            old: "'initial'",
            new: "'leader-alt-ok'",
          }).pipe(Effect.provide(layerFor(parentThreadId))),
        );
        expect(leaderEditAlt).toContain("OK src/allowed.ts");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "enforces shared no-progress guard across ec_ws_read, forced batches, ec_ws_search, and compaction recovery while allowing resets and unrelated tools",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-repeat-guard-" });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "alpha.ts"),
          Array.from({ length: 80 }, (_, i) => `export const alpha_${i + 1} = ${i + 1};`).join(
            "\n",
          ) + "\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "beta.ts"),
          Array.from({ length: 40 }, (_, i) => `export const beta_${i + 1} = ${i + 1};`).join(
            "\n",
          ) + "\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "search.txt"),
          Array.from({ length: 60 }, (_, i) => `needleItem ${i + 1}`).join("\n") + "\n",
        );

        const provided = Effect.gen(function* () {
          const store = yield* WorkspaceRunState.WorkspaceRunState;

          // 1. Forced single reads warn at 3 and deny repeated output at 6.
          expectText(yield* call("ec_ws_read", { path: "alpha.ts", start_line: 1, end_line: 20 }));
          for (let i = 1; i <= 2; i += 1) {
            const out = expectText(
              yield* call("ec_ws_read", {
                path: "alpha.ts",
                start_line: 1,
                end_line: 20,
                force: true,
              }),
            );
            expect(out).not.toContain("[stall_warning:");
          }
          for (let i = 3; i <= 5; i += 1) {
            const out = expectText(
              yield* call("ec_ws_read", {
                path: "alpha.ts",
                start_line: 1,
                end_line: 20,
                force: true,
              }),
            );
            expect(out).toContain(`[stall_warning: ${i} repeated reads/searches without progress]`);
          }
          const blockedForcedSingle = yield* call("ec_ws_read", {
            path: "alpha.ts",
            start_line: 1,
            end_line: 20,
            force: true,
          });
          expect(blockedForcedSingle).toMatchObject({ code: "capability_denied" });
          expect(String((blockedForcedSingle as { message: string }).message)).toContain(
            "stall_block",
          );
          expect(String((blockedForcedSingle as { message: string }).message)).not.toContain(
            "alpha_1",
          );

          // Unrelated work (ec_ws_map) and new read ranges remain allowed and reset the streak.
          expectText(yield* call("ec_ws_map", {}));
          const newRange = expectText(
            yield* call("ec_ws_read", { path: "alpha.ts", start_line: 21, end_line: 30 }),
          );
          expect(newRange).toContain("alpha_21");
          expect(newRange).not.toContain("[stall_warning:");

          // 2. Wholly duplicate batch counts once per invocation (including forced batch); mixed productive batch resets.
          const dupBatch = {
            reads: [
              { path: "alpha.ts", start_line: 1, end_line: 10, force: true },
              { path: "alpha.ts", start_line: 11, end_line: 20, force: true },
              { path: "alpha.ts", start_line: 21, end_line: 30, force: true },
            ],
          };
          expectText(yield* call("ec_ws_read", dupBatch)); // unproductive #1
          expectText(yield* call("ec_ws_read", dupBatch)); // unproductive #2
          const mixed = expectText(
            yield* call("ec_ws_read", {
              reads: [
                { path: "alpha.ts", start_line: 1, end_line: 10 },
                { path: "beta.ts", start_line: 1, end_line: 10 },
              ],
            }),
          );
          expect(mixed).toContain("beta_1");
          expect(mixed).not.toContain("[stall_warning:");
          for (let i = 1; i <= 2; i += 1) {
            expect(expectText(yield* call("ec_ws_read", dupBatch))).not.toContain(
              "[stall_warning:",
            );
          }
          expect(expectText(yield* call("ec_ws_read", dupBatch))).toContain(
            "[stall_warning: 3 repeated reads/searches without progress]",
          );
          expectText(yield* call("ec_ws_read", dupBatch)); // #4
          expectText(yield* call("ec_ws_read", dupBatch)); // #5
          const blockedBatch = yield* call("ec_ws_read", dupBatch); // #6
          expect(blockedBatch).toMatchObject({ code: "capability_denied" });
          expect(String((blockedBatch as { message: string }).message)).not.toContain("alpha_1");

          // ec_ws_replace resets the stall guard.
          expectText(
            yield* call("ec_ws_replace", {
              path: "beta.ts",
              line: 1,
              old: "beta_1 = 1",
              new: "beta_1 = 100",
            }),
          );

          // 3. ec_ws_search distinguishes mode/page, warns at 3, blocks at 6, and resets on changed results.
          expectText(
            yield* call("ec_ws_search", { query: "needleItem", literal: true, limit: 10 }),
          );
          // Distinct mode and page reset / count as fresh.
          expectText(
            yield* call("ec_ws_search", {
              query: "needleItem",
              literal: true,
              files_only: true,
              limit: 10,
            }),
          );
          expectText(
            yield* call("ec_ws_search", {
              query: "needleItem",
              literal: true,
              offset: 10,
              limit: 10,
            }),
          );
          for (let i = 1; i <= 2; i += 1) {
            expect(
              expectText(
                yield* call("ec_ws_search", {
                  query: "needleItem",
                  literal: true,
                  offset: 10,
                  limit: 10,
                }),
              ),
            ).not.toContain("[stall_warning:");
          }
          expect(
            expectText(
              yield* call("ec_ws_search", {
                query: "needleItem",
                literal: true,
                offset: 10,
                limit: 10,
              }),
            ),
          ).toContain("[stall_warning: 3 repeated reads/searches without progress]");
          expectText(
            yield* call("ec_ws_search", {
              query: "needleItem",
              literal: true,
              offset: 10,
              limit: 10,
            }),
          );
          expectText(
            yield* call("ec_ws_search", {
              query: "needleItem",
              literal: true,
              offset: 10,
              limit: 10,
            }),
          );
          const blockedSearch = yield* call("ec_ws_search", {
            query: "needleItem",
            literal: true,
            offset: 10,
            limit: 10,
          });
          expect(blockedSearch).toMatchObject({ code: "capability_denied" });
          expect(String((blockedSearch as { message: string }).message)).not.toContain(
            "needleItem 11",
          );

          // Changed file result resets search stall block.
          yield* fs.writeFileString(
            path.join(workspaceRoot, "search.txt"),
            Array.from({ length: 60 }, (_, i) =>
              i === 10 ? "needleItem 11 updated" : `needleItem ${i + 1}`,
            ).join("\n") + "\n",
          );
          const changedSearch = expectText(
            yield* call("ec_ws_search", {
              query: "needleItem",
              literal: true,
              offset: 10,
              limit: 10,
            }),
          );
          expect(changedSearch).toContain("needleItem 11 updated");
          expect(changedSearch).not.toContain("[stall_warning:");

          // 4. Across compaction markers: first legitimate recovery succeeds cleanly, repeated cycles warn at 3 and deny at 6.
          expectText(yield* call("ec_ws_read", { path: "beta.ts", start_line: 20, end_line: 30 }));
          store.consumeCompactionLedger(parentThreadId, "compaction:m1");
          const firstRecovery = expectText(
            yield* call("ec_ws_read", { path: "beta.ts", start_line: 20, end_line: 30 }),
          );
          expect(firstRecovery).toContain("beta_20");
          expect(firstRecovery).not.toContain("[stall_warning:");

          for (let marker = 2; marker <= 6; marker += 1) {
            store.consumeCompactionLedger(parentThreadId, `compaction:m${marker}`);
            const repeated = expectText(
              yield* call("ec_ws_read", { path: "beta.ts", start_line: 20, end_line: 30 }),
            );
            expect(repeated).toContain("beta_20");
            if (marker <= 3) {
              expect(repeated).not.toContain("[stall_warning:");
            } else {
              expect(repeated).toContain(
                `[stall_warning: ${marker - 1} repeated reads/searches without progress]`,
              );
            }
          }
          store.consumeCompactionLedger(parentThreadId, "compaction:m7");
          const blockedRecovery = yield* call("ec_ws_read", {
            path: "beta.ts",
            start_line: 20,
            end_line: 30,
          });
          expect(blockedRecovery).toMatchObject({ code: "capability_denied" });
          expect(String((blockedRecovery as { message: string }).message)).not.toContain("beta_20");

          // 5. Inspector caller hits stall_block at 6 repeats before the 25-call / 3,000-line budget cap.
          yield* Effect.gen(function* () {
            expectText(
              yield* call("ec_ws_read", { path: "alpha.ts", start_line: 1, end_line: 10 }),
            );
            for (let i = 1; i <= 5; i += 1) {
              expectText(
                yield* call("ec_ws_read", {
                  path: "alpha.ts",
                  start_line: 1,
                  end_line: 10,
                  force: true,
                }),
              );
            }
            const inspectorBlocked = yield* call("ec_ws_read", {
              path: "alpha.ts",
              start_line: 1,
              end_line: 10,
              force: true,
            });
            expect(inspectorBlocked).toMatchObject({ code: "capability_denied" });
            expect(String((inspectorBlocked as { message: string }).message)).toContain(
              "stall_block",
            );
            expectText(yield* call("ec_ws_map", {}));
          }).pipe(
            Effect.provide(
              makeLayer({
                callerId: ThreadId.make("thread:ws-stall-inspector"),
                delegatedRole: "inspector",
                workspaceRoot,
              }),
            ),
          );
        }).pipe(
          Effect.provide(
            Layer.merge(
              WorkspaceRunState.WorkspaceRunState.layerTest(),
              makeLayer({ callerId: parentThreadId, workspaceRoot }),
            ),
          ),
        );
        yield* provided;
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "classifies capped single and batch reads by delivered range so repeats warn at 3 and block at 6 without marking unseen lines read",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-capped-repeat-" });
        const longLines = Array.from(
          { length: 100 },
          (_, i) => `L${String(i + 1).padStart(3, "0")}_${"x".repeat(502)}`,
        );
        const content = `${longLines.join("\n")}\n`;
        const filePath = path.join(workspaceRoot, "wide.txt");
        yield* fs.writeFileString(filePath, content);
        const info = yield* fs.stat(filePath);
        const fileSignature = WorkspaceRunState.computeWorkspaceFileSignature(
          info.mtime._tag === "Some" ? info.mtime.value.getTime() : 0,
          Number(info.size),
          content,
        );

        const provided = Effect.gen(function* () {
          const store = yield* WorkspaceRunState.WorkspaceRunState;
          const runCases = [
            {
              label: "single normal",
              args: { path: "wide.txt", start_line: 1, end_line: 100 },
            },
            {
              label: "single forced",
              args: { path: "wide.txt", start_line: 1, end_line: 100, force: true },
            },
            {
              label: "batch normal",
              args: { reads: [{ path: "wide.txt", start_line: 1, end_line: 100 }] },
            },
            {
              label: "batch forced",
              args: { reads: [{ path: "wide.txt", start_line: 1, end_line: 100, force: true }] },
            },
          ] as const;

          for (const testCase of runCases) {
            const first = expectText(yield* call("ec_ws_read", testCase.args));
            expect(first, testCase.label).toContain("31| L031_");
            expect(first, testCase.label).not.toContain("32| L032_");
            expect(first, testCase.label).not.toContain("[stall_warning:");

            for (let repeat = 1; repeat <= 2; repeat += 1) {
              const out = expectText(yield* call("ec_ws_read", testCase.args));
              expect(out, `${testCase.label} repeat ${repeat}`).toContain("31| L031_");
              expect(out, `${testCase.label} repeat ${repeat}`).not.toContain("32| L032_");
              expect(out, `${testCase.label} repeat ${repeat}`).not.toContain("[stall_warning:");
            }
            for (let repeat = 3; repeat <= 5; repeat += 1) {
              const out = expectText(yield* call("ec_ws_read", testCase.args));
              expect(out, `${testCase.label} repeat ${repeat}`).toContain(
                `[stall_warning: ${repeat} repeated reads/searches without progress]`,
              );
              expect(out, `${testCase.label} repeat ${repeat}`).not.toContain("32| L032_");
            }
            const blocked = yield* call("ec_ws_read", testCase.args);
            expect(blocked, `${testCase.label} repeat 6`).toMatchObject({
              code: "capability_denied",
            });
            const blockedMessage = String((blocked as { message: string }).message);
            expect(blockedMessage, `${testCase.label} repeat 6`).toContain("stall_block");
            expect(blockedMessage, `${testCase.label} repeat 6`).not.toContain("L001_");

            // Unseen lines remain fresh and advancing past line 31 clears the streak.
            expect(
              store.classifyReadSlice({
                runKey: `${parentThreadId}::session:default`,
                threadId: parentThreadId,
                canonicalRoot: workspaceRoot,
                relPath: "wide.txt",
                displayPath: "wide.txt",
                startLine: 32,
                endLine: 100,
                fileSignature,
              }),
            ).toBe("fresh");
            const nextSlice = expectText(
              yield* call("ec_ws_read", { path: "wide.txt", start_line: 32, end_line: 100 }),
            );
            expect(nextSlice, `${testCase.label} advance`).toContain("32| L032_");
            expect(nextSlice, `${testCase.label} advance`).not.toContain("[stall_warning:");
            store.clearThreadLedger(parentThreadId);
          }
        }).pipe(
          Effect.provide(
            Layer.merge(
              WorkspaceRunState.WorkspaceRunState.layerTest(),
              makeLayer({ callerId: parentThreadId, workspaceRoot }),
            ),
          ),
        );
        yield* provided;
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "tracks repeated line_truncated reads separately from full-line dedup across single, batch, force, fresh evidence, isolation, and compaction",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-line-truncated-repeat-",
        });
        const emojiContent = `export const EMOJI = "${"😀".repeat(4_000)}";\nexport const AFTER = 2;\n`;
        const emojiPath = path.join(workspaceRoot, "emoji-line.ts");
        yield* fs.writeFileString(emojiPath, emojiContent);
        const emojiInfo = yield* fs.stat(emojiPath);
        const emojiSignature = WorkspaceRunState.computeWorkspaceFileSignature(
          emojiInfo.mtime._tag === "Some" ? emojiInfo.mtime.value.getTime() : 0,
          Number(emojiInfo.size),
          emojiContent,
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "fresh.ts"),
          "export const FRESH = 1;\n",
        );

        const altEmojiContent = `export const EMOJI = "${"🔥".repeat(4_000)}";\nexport const AFTER = 2;\n`;

        const makeTestLayer = (
          callerId: ThreadId,
          store: WorkspaceRunState.WorkspaceRunStateShape,
        ) =>
          Layer.merge(
            Layer.succeed(WorkspaceRunState.WorkspaceRunState, store),
            makeLayer({
              callerId,
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              workspaceRoot,
              shells: {
                [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
                [callerId]: { ...liveThreadShell(callerId), projectId },
              },
            }),
          );

        const provided = Effect.gen(function* () {
          const store = yield* WorkspaceRunState.WorkspaceRunState;
          const runCases = [
            {
              label: "single normal",
              args: { path: "emoji-line.ts" },
            },
            {
              label: "single forced",
              args: { path: "emoji-line.ts", force: true },
            },
            {
              label: "batch normal",
              args: { reads: [{ path: "emoji-line.ts" }] },
            },
            {
              label: "batch forced",
              args: { reads: [{ path: "emoji-line.ts", force: true }] },
            },
          ] as const;

          for (const testCase of runCases) {
            const first = expectText(yield* call("ec_ws_read", testCase.args));
            expect(first, testCase.label).toContain("line_truncated");
            expect(first, testCase.label).not.toContain("[stall_warning:");
            expect(Buffer.byteLength(first, "utf8"), testCase.label).toBeLessThanOrEqual(
              ACP_INLINE_CAP_BYTES,
            );
            // Full line 1 must remain unseen in full-line dedup.
            expect(
              store.classifyReadSlice({
                runKey: `${parentThreadId}::session:default`,
                threadId: parentThreadId,
                canonicalRoot: workspaceRoot,
                relPath: "emoji-line.ts",
                displayPath: "emoji-line.ts",
                startLine: 1,
                endLine: 1,
                fileSignature: emojiSignature,
              }),
              testCase.label,
            ).toBe("fresh");

            for (let repeat = 1; repeat <= 2; repeat += 1) {
              const out = expectText(yield* call("ec_ws_read", testCase.args));
              expect(out, `${testCase.label} repeat ${repeat}`).toContain("line_truncated");
              expect(out, `${testCase.label} repeat ${repeat}`).not.toContain("[stall_warning:");
              expect(
                Buffer.byteLength(out, "utf8"),
                `${testCase.label} repeat ${repeat}`,
              ).toBeLessThanOrEqual(ACP_INLINE_CAP_BYTES);
            }
            for (let repeat = 3; repeat <= 5; repeat += 1) {
              const out = expectText(yield* call("ec_ws_read", testCase.args));
              expect(out, `${testCase.label} repeat ${repeat}`).toContain("line_truncated");
              expect(out, `${testCase.label} repeat ${repeat}`).toContain(
                `[stall_warning: ${repeat} repeated reads/searches without progress]`,
              );
              expect(
                Buffer.byteLength(out, "utf8"),
                `${testCase.label} repeat ${repeat}`,
              ).toBeLessThanOrEqual(ACP_INLINE_CAP_BYTES);
            }
            const blocked = yield* call("ec_ws_read", testCase.args);
            expect(blocked, `${testCase.label} repeat 6`).toMatchObject({
              code: "capability_denied",
            });
            const blockedMessage = String((blocked as { message: string }).message);
            expect(blockedMessage, `${testCase.label} repeat 6`).toContain("stall_block");
            expect(blockedMessage, `${testCase.label} repeat 6`).not.toContain(
              "export const EMOJI",
            );

            // Reading line 2 is fresh evidence and clears the streak.
            const line2 = expectText(
              yield* call("ec_ws_read", {
                path: "emoji-line.ts",
                start_line: 2,
                end_line: 2,
              }),
            );
            expect(line2, `${testCase.label} line 2`).toContain("AFTER = 2");
            expect(line2, `${testCase.label} line 2`).not.toContain("[stall_warning:");

            // Full line 1 is still not marked seen in full-line dedup.
            expect(
              store.classifyReadSlice({
                runKey: `${parentThreadId}::session:default`,
                threadId: parentThreadId,
                canonicalRoot: workspaceRoot,
                relPath: "emoji-line.ts",
                displayPath: "emoji-line.ts",
                startLine: 1,
                endLine: 1,
                fileSignature: emojiSignature,
              }),
              `${testCase.label} full line still fresh`,
            ).toBe("fresh");

            store.clearThreadLedger(parentThreadId);
          }

          // Batch mixing a raw_duplicate normal file with a fresh clipped line is not penalized,
          // and once both are repeated it warns at 3 and blocks at 6.
          expectText(yield* call("ec_ws_read", { path: "fresh.ts" }));
          const mixedFresh = expectText(
            yield* call("ec_ws_read", {
              reads: [{ path: "fresh.ts" }, { path: "emoji-line.ts" }],
            }),
          );
          expect(mixedFresh).toContain("line_truncated");
          expect(mixedFresh).not.toContain("[stall_warning:");
          for (let repeat = 1; repeat <= 2; repeat += 1) {
            const out = expectText(
              yield* call("ec_ws_read", {
                reads: [{ path: "fresh.ts" }, { path: "emoji-line.ts" }],
              }),
            );
            expect(out).not.toContain("[stall_warning:");
          }
          for (let repeat = 3; repeat <= 5; repeat += 1) {
            const out = expectText(
              yield* call("ec_ws_read", {
                reads: [{ path: "fresh.ts" }, { path: "emoji-line.ts" }],
              }),
            );
            expect(out).toContain(
              `[stall_warning: ${repeat} repeated reads/searches without progress]`,
            );
          }
          const mixedBlocked = yield* call("ec_ws_read", {
            reads: [{ path: "fresh.ts" }, { path: "emoji-line.ts" }],
          });
          expect(mixedBlocked).toMatchObject({ code: "capability_denied" });
          expect(String((mixedBlocked as { message: string }).message)).not.toContain(
            "export const EMOJI",
          );

          // Changed clipped evidence (updated file content) resets the streak.
          yield* fs.writeFileString(emojiPath, altEmojiContent);
          const changedClipped = expectText(yield* call("ec_ws_read", { path: "emoji-line.ts" }));
          expect(changedClipped).toContain("line_truncated");
          expect(changedClipped).not.toContain("[stall_warning:");
          yield* fs.writeFileString(emojiPath, emojiContent);
          store.clearThreadLedger(parentThreadId);

          // Another thread stays isolated and is not warned or blocked.
          expectText(yield* call("ec_ws_read", { path: "emoji-line.ts" }));
          for (let repeat = 1; repeat <= 6; repeat += 1) {
            yield* call("ec_ws_read", { path: "emoji-line.ts" });
          }
          const otherThreadId = ThreadId.make("thread:ws-clipped-isolated");
          const isolated = expectText(
            yield* call("ec_ws_read", { path: "emoji-line.ts" }).pipe(
              Effect.provide(makeTestLayer(otherThreadId, store)),
            ),
          );
          expect(isolated).toContain("line_truncated");
          expect(isolated).not.toContain("[stall_warning:");
          store.clearThreadLedger(parentThreadId);

          // Across compaction: first recovery read is clean; repeated compaction cycles warn at 3 and deny at 6.
          const firstCompactionRead = expectText(
            yield* call("ec_ws_read", { path: "emoji-line.ts" }),
          );
          expect(firstCompactionRead).toContain("line_truncated");
          expect(firstCompactionRead).not.toContain("[stall_warning:");

          store.consumeCompactionLedger(parentThreadId, "compaction:clipped-1");
          const firstRecovery = expectText(yield* call("ec_ws_read", { path: "emoji-line.ts" }));
          expect(firstRecovery).toContain("line_truncated");
          expect(firstRecovery).not.toContain("[stall_warning:");

          for (let marker = 2; marker <= 6; marker += 1) {
            store.consumeCompactionLedger(parentThreadId, `compaction:clipped-${marker}`);
            const repeated = expectText(yield* call("ec_ws_read", { path: "emoji-line.ts" }));
            expect(repeated).toContain("line_truncated");
            if (marker <= 3) {
              expect(repeated).not.toContain("[stall_warning:");
            } else {
              expect(repeated).toContain(
                `[stall_warning: ${marker - 1} repeated reads/searches without progress]`,
              );
            }
          }
          store.consumeCompactionLedger(parentThreadId, "compaction:clipped-7");
          const blockedRecovery = yield* call("ec_ws_read", { path: "emoji-line.ts" });
          expect(blockedRecovery).toMatchObject({ code: "capability_denied" });
          expect(String((blockedRecovery as { message: string }).message)).not.toContain(
            "export const EMOJI",
          );
        });

        const sharedStore = yield* WorkspaceRunState.WorkspaceRunState;
        yield* provided.pipe(Effect.provide(makeTestLayer(parentThreadId, sharedStore)));
      }),
    ).pipe(
      Effect.provide(
        Layer.merge(WorkspaceRunState.WorkspaceRunState.layerTest(), NodeServices.layer),
      ),
    ),
);

it.effect(
  "treats shorter clipped prefixes in cold mixed batches as repeats and longer prefixes as fresh evidence",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-ws-cold-mixed-clipped-",
        });
        yield* fs.writeFileString(path.join(workspaceRoot, "a.txt"), "x");
        const emojiContent = "😀".repeat(4_000);
        const emojiPath = path.join(workspaceRoot, "b.txt");
        yield* fs.writeFileString(emojiPath, emojiContent);
        const emojiInfo = yield* fs.stat(emojiPath);
        const emojiSignature = WorkspaceRunState.computeWorkspaceFileSignature(
          emojiInfo.mtime._tag === "Some" ? emojiInfo.mtime.value.getTime() : 0,
          Number(emojiInfo.size),
          emojiContent,
        );
        const countDeliveredEmoji = (rendered: string): number =>
          [...rendered].filter((char) => char === "😀").length;

        const sharedStore = yield* WorkspaceRunState.WorkspaceRunState;
        const batchArgs = { reads: [{ path: "a.txt" }, { path: "b.txt" }] };
        yield* Effect.gen(function* () {
          const first = expectText(yield* call("ec_ws_read", batchArgs));
          expect(first).toContain("line_truncated");
          expect(first).not.toContain("[stall_warning:");
          expect(Buffer.byteLength(first, "utf8")).toBeLessThanOrEqual(ACP_INLINE_CAP_BYTES);
          const firstEmojiCount = countDeliveredEmoji(first);
          expect(firstEmojiCount).toBe(2535);
          expect(
            sharedStore.classifyReadSlice({
              runKey: `${parentThreadId}::session:default`,
              threadId: parentThreadId,
              canonicalRoot: workspaceRoot,
              relPath: "b.txt",
              displayPath: "b.txt",
              startLine: 1,
              endLine: 1,
              fileSignature: emojiSignature,
            }),
          ).toBe("fresh");

          for (let repeat = 1; repeat <= 2; repeat += 1) {
            const out = expectText(yield* call("ec_ws_read", batchArgs));
            expect(out, `repeat ${repeat}`).toContain("already read earlier in this run");
            expect(out, `repeat ${repeat}`).toContain("line_truncated");
            expect(out, `repeat ${repeat}`).not.toContain("[stall_warning:");
            expect(Buffer.byteLength(out, "utf8"), `repeat ${repeat}`).toBeLessThanOrEqual(
              ACP_INLINE_CAP_BYTES,
            );
            const repeatEmojiCount = countDeliveredEmoji(out);
            expect(repeatEmojiCount, `repeat ${repeat}`).toBe(2523);
            expect(repeatEmojiCount, `repeat ${repeat}`).toBeLessThan(firstEmojiCount);
          }

          for (let repeat = 3; repeat <= 5; repeat += 1) {
            const out = expectText(yield* call("ec_ws_read", batchArgs));
            expect(out, `repeat ${repeat}`).toContain("line_truncated");
            expect(out, `repeat ${repeat}`).toContain(
              `[stall_warning: ${repeat} repeated reads/searches without progress]`,
            );
            expect(Buffer.byteLength(out, "utf8"), `repeat ${repeat}`).toBeLessThanOrEqual(
              ACP_INLINE_CAP_BYTES,
            );
          }

          const blocked = yield* call("ec_ws_read", batchArgs);
          expect(blocked, "repeat 6").toMatchObject({ code: "capability_denied" });
          const blockedMessage = String((blocked as { message: string }).message);
          expect(blockedMessage, "repeat 6").toContain("stall_block");
          expect(blockedMessage, "repeat 6").not.toContain("😀");

          const solo = expectText(yield* call("ec_ws_read", { path: "b.txt" }));
          expect(solo).toContain("line_truncated");
          expect(solo).not.toContain("[stall_warning:");
          expect(countDeliveredEmoji(solo)).toBeGreaterThan(firstEmojiCount);
          expect(
            sharedStore.classifyReadSlice({
              runKey: `${parentThreadId}::session:default`,
              threadId: parentThreadId,
              canonicalRoot: workspaceRoot,
              relPath: "b.txt",
              displayPath: "b.txt",
              startLine: 1,
              endLine: 1,
              fileSignature: emojiSignature,
            }),
          ).toBe("fresh");
        }).pipe(
          Effect.provide(
            Layer.merge(
              Layer.succeed(WorkspaceRunState.WorkspaceRunState, sharedStore),
              makeLayer({
                callerId: parentThreadId,
                providerInstanceId: ProviderInstanceId.make("antigravity"),
                workspaceRoot,
                shells: {
                  [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
                },
              }),
            ),
          ),
        );
      }),
    ).pipe(
      Effect.provide(
        Layer.merge(WorkspaceRunState.WorkspaceRunState.layerTest(), NodeServices.layer),
      ),
    ),
);
