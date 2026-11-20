import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ServerSettings as ServerSettingsModel,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@egresscode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { Project } from "@egresscode/contracts";
import { ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as KnownWorkspaces from "../../../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as WorkspaceHandlers from "./handlers.ts";
import { WorkspaceToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:workspace");
const parentThreadId = ThreadId.make("thread:ws-parent");
const childThreadId = ThreadId.make("thread:ws-child");
const siblingThreadId = ThreadId.make("thread:ws-sibling");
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
  readonly subagent?: boolean;
  readonly clientAccess?: McpInvocationContext.McpClientCaller["access"];
  readonly workspaceRoot: string;
  readonly shells?: Readonly<Record<string, OrchestrationV2ThreadShell>>;
  readonly vcsRun?: (
    input: VcsProcess.VcsProcessInput,
  ) => Effect.Effect<VcsProcess.VcsProcessOutput, never>;
  readonly serverSettings?: ServerSettingsModel;
  readonly getSettings?: Effect.Effect<ServerSettingsModel, unknown>;
  readonly projects?: Readonly<Record<string, Project>>;
  readonly workspaceSearchContents?: WorkspaceEntries.WorkspaceEntries["Service"]["searchContents"];
  readonly mutationGate?: Effect.Effect<void>;
  readonly mutationQueue?: Effect.Effect<void>;
}) => {
  const shells = input.shells ?? {
    [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
  };
  const layerWorkspaceEntries = Layer.mock(WorkspaceEntries.WorkspaceEntries)({
    searchContents:
      input.workspaceSearchContents ??
      (() => Effect.fail(new Error("No indexed search backend in test"))),
  });
  const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        WorkspacePaths.layer,
        layerWorkspaceEntries,
        Layer.mock(KnownWorkspaces.KnownWorkspaces)({ assertContains: () => Effect.void }),
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-ws-mcp-test-" }),
        input.mutationGate === undefined
          ? Layer.empty
          : Layer.succeed(WorkspaceFileSystem.WorkspaceFileMutationGate, input.mutationGate),
        input.mutationQueue === undefined
          ? Layer.empty
          : Layer.succeed(WorkspaceFileSystem.WorkspaceFileMutationQueue, input.mutationQueue),
      ),
    ),
  );
  return McpToolAccess.HandlersLayer.layer(WorkspaceHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        layerWorkspaceFileSystem,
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
                  providerSessionId: `provider:${input.callerId}`,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  subagent: input.subagent ?? false,
                },
          client:
            input.clientAccess === undefined
              ? undefined
              : { sessionId: "session", label: "Test Client", access: input.clientAccess },
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: ((id: ThreadId) => Effect.succeed(shells[id] ?? null)) as never,
          getProjectThreadRecords: () =>
            Effect.succeed({
              thread: shells[parentThreadId] ?? null,
              runs: [],
              messages: [],
              turnItems: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              checkpoints: [],
              pendingRequests: [],
              subagents: [],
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
              hasCustomTitle: false,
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
    return parts.at(-1)?.result as Record<string, unknown> | undefined;
  });

const childNames = (node: Record<string, unknown> | undefined): Array<Record<string, unknown>> =>
  (node?.children as Array<Record<string, unknown>>) ?? [];

it.effect(
  "ec_ws_map annotates directories, files, sizes, languages and caches by workspace state",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-map-" });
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
          const find = (tree: unknown, name: string) =>
            (tree as Array<Record<string, unknown>>).find((node) => node.name === name);

          const first = yield* call("ec_ws_map", {});
          expect(first).toMatchObject({ root: realRoot, truncated: false });
          const src = find(first!.tree, "src");
          expect(src).toMatchObject({ kind: "directory" });
          const lib = childNames(src).find((node) => node.name === "lib");
          expect(lib).toMatchObject({ kind: "directory" });
          expect(childNames(src).find((node) => node.name === "alpha.ts")).toMatchObject({
            kind: "file",
            language: "typescript",
            size: "export const a = 1;\n".length,
          });
          expect(childNames(lib).find((node) => node.name === "beta.rs")).toMatchObject({
            language: "rust",
          });
          // .gitignore hides the ignored directory entirely.
          expect(find(first!.tree, "ignored")).toBeUndefined();
          const initialTotal = first!.totalEntries;

          // Unchanged fingerprint -> cached entries served even after a content edit.
          yield* fs.writeFileString(
            path.join(workspaceRoot, "src", "alpha.ts"),
            "export const a = 123456789;\n",
          );
          const second = yield* call("ec_ws_map", {});
          expect(
            childNames(find(second!.tree, "src")).find((n) => n.name === "alpha.ts"),
          ).toMatchObject({ size: "export const a = 1;\n".length });
          expect(second).toMatchObject({ totalEntries: initialTotal });

          // refresh rebuilds without a fingerprint change.
          const refreshed = yield* call("ec_ws_map", { refresh: true });
          expect(
            childNames(find(refreshed!.tree, "src")).find((n) => n.name === "alpha.ts"),
          ).toMatchObject({ size: "export const a = 123456789;\n".length });

          // A changed fingerprint invalidates the cache.
          status.current = "status-b";
          yield* fs.writeFileString(path.join(workspaceRoot, "new.md"), "hello\n");
          const third = yield* call("ec_ws_map", {});
          expect((third!.tree as Array<{ name: string }>).map((n) => n.name)).toContain("new.md");
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_map keeps ancestor directories when search can reach nested files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-map-empty-" });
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
        const mapped = yield* call("ec_ws_map", { depth: 6 });
        const find = (tree: unknown, name: string, from?: Array<Record<string, unknown>>) => {
          const nodes = from ?? (tree as Array<Record<string, unknown>>);
          const direct = nodes.find((node) => node.name === name);
          if (direct !== undefined) return direct;
          for (const node of nodes) {
            if (node.kind !== "directory") continue;
            const nested = find(tree, name, childNames(node));
            if (nested !== undefined) return nested;
          }
          return undefined;
        };

        const visible = find(mapped!.tree, "visible");
        expect(visible).toMatchObject({ kind: "directory" });
        expect(find(mapped!.tree, "deep", childNames(visible))).toMatchObject({
          kind: "directory",
        });

        const hits = yield* call("ec_ws_search", { query: "marker", path: "visible" });
        expect(hits).toMatchObject({ total: 1 });
        expect(hits!.hits).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_search returns indexed content hits when WorkspaceEntries succeeds", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-index-search-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "server", "handlers.ts"),
        "const MAX_WALK_ENTRIES = 20_000;\n",
      );

      yield* Effect.gen(function* () {
        const result = yield* call("ec_ws_search", {
          query: "MAX_WALK_ENTRIES",
          literal: true,
        });
        expect(result).toMatchObject({
          total: 1,
          truncated: false,
          corpusTruncated: false,
          countComplete: true,
        });
        expect(result).not.toHaveProperty("filesScanned");
        expect(result!.hits).toHaveLength(1);
        expect((result!.hits as Array<Record<string, unknown>>)[0]).toMatchObject({
          file: "apps/server/handlers.ts",
          line: 1,
          column: 7,
          language: "typescript",
        });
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

it.effect(
  "ec_ws_search scopes indexed hits before the backend cap when cwd is a subdirectory",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-index-scope-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server"), { recursive: true });
        yield* fs.makeDirectory(path.join(workspaceRoot, "noise"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "handlers.ts"),
          "const scopedMarker = 1;\n",
        );

        let searchCwd = "";
        yield* Effect.gen(function* () {
          const result = yield* call("ec_ws_search", {
            query: "scopedMarker",
            path: "apps/server",
            literal: true,
          });
          expect(searchCwd).not.toBe(workspaceRoot);
          expect(result).toMatchObject({ total: 1, truncated: false, countComplete: true });
          expect((result!.hits as Array<Record<string, unknown>>)[0]).toMatchObject({
            file: "apps/server/handlers.ts",
          });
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

it.effect(
  "ec_ws_search walks a directory when a truncated index has no in-scope hit",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-index-starve-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "handlers.ts"),
          "const starvedMarker = 1;\n",
        );

        yield* Effect.gen(function* () {
          const result = yield* call("ec_ws_search", {
            query: "starvedMarker",
            path: "apps/server",
            literal: true,
          });
          expect(result).toMatchObject({ total: 1, countComplete: true });
          expect((result!.hits as Array<Record<string, unknown>>)[0]).toMatchObject({
            file: "apps/server/handlers.ts",
          });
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
  "ec_ws_search falls back to the scoped file when indexed search misses an exact-file path",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-index-file-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "handlers.ts"),
          "const exactFileMarker = 1;\n",
        );

        yield* Effect.gen(function* () {
          const result = yield* call("ec_ws_search", {
            query: "exactFileMarker",
            path: "apps/server/handlers.ts",
            literal: true,
          });
          expect(result).toMatchObject({ total: 1, truncated: false });
          expect((result!.hits as Array<Record<string, unknown>>)[0]).toMatchObject({
            file: "apps/server/handlers.ts",
            line: 1,
          });
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: parentThreadId,
              workspaceRoot,
              workspaceSearchContents: () =>
                Effect.succeed({
                  matches: Array.from({ length: 500 }, (_, index) => ({
                    path: `noise-${index}.ts`,
                    lineNumber: 1,
                    lineContent: "noise",
                    matchRanges: [{ start: 0, end: 4 }],
                  })),
                  truncated: true,
                }),
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_map defers vendor roots so late top-level siblings stay reachable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-defer-" });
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
        const mapped = yield* call("ec_ws_map", { depth: 8 });
        const find = (tree: unknown, name: string, from?: Array<Record<string, unknown>>) => {
          const nodes = from ?? (tree as Array<Record<string, unknown>>);
          const direct = nodes.find((node) => node.name === name);
          if (direct !== undefined) return direct;
          for (const node of nodes) {
            if (node.kind !== "directory") continue;
            const nested = find(tree, name, childNames(node));
            if (nested !== undefined) return nested;
          }
          return undefined;
        };
        const apps = find(mapped!.tree, "apps");
        expect(apps).toMatchObject({ kind: "directory" });
        const server = find(mapped!.tree, "server", childNames(apps));
        expect(find(mapped!.tree, "marker.ts", childNames(server))).toMatchObject({
          kind: "file",
          language: "typescript",
        });
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_map walks a requested directory the root budget skipped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-map-scope-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "desktop"), { recursive: true });
      yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "web", "src", "components", "chat"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "web", "src", "components", "chat", "marker.tsx"),
        "export const marker = true;\n",
      );
      for (let index = 0; index < 600; index += 1) {
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "desktop", `noise-${index}.ts`),
          `export const noise${index} = ${index};\n`,
        );
      }
      for (let index = 0; index < 39; index += 1) {
        const name = `m${String(index).padStart(2, "0")}`;
        yield* fs.makeDirectory(path.join(workspaceRoot, name));
        yield* fs.writeFileString(
          path.join(workspaceRoot, name, "tail.ts"),
          "export const tail = 1;\n",
        );
      }

      const find = (tree: unknown, name: string, from?: Array<Record<string, unknown>>) => {
        const nodes = from ?? (tree as Array<Record<string, unknown>>);
        const direct = nodes.find((node) => node.name === name);
        if (direct !== undefined) return direct;
        for (const node of nodes) {
          if (node.kind !== "directory") continue;
          const nested = find(tree, name, childNames(node));
          if (nested !== undefined) return nested;
        }
        return undefined;
      };

      yield* Effect.gen(function* () {
        const rootMap = yield* call("ec_ws_map", { depth: 8 });
        expect(find(rootMap!.tree, "marker.tsx")).toBeUndefined();
        const mapped = yield* call("ec_ws_map", { path: "apps/web/src/components/chat" });
        expect(mapped).toMatchObject({ countComplete: true });
        expect(find(mapped!.tree, "marker.tsx")).toMatchObject({
          kind: "file",
          language: "tsx",
        });
      }).pipe(
        Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot, vcsRun: notGit })),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_map keeps an ancestor gitignore when the path starts below it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-map-ignore-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "web"), { recursive: true });
      yield* fs.writeFileString(path.join(workspaceRoot, "apps", ".gitignore"), "web/generated.ts\n");
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "web", "generated.ts"),
        "export const generated = true;\n",
      );
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "web", "kept.ts"),
        "export const kept = true;\n",
      );

      yield* Effect.gen(function* () {
        const mapped = yield* call("ec_ws_map", { path: "apps/web" });
        const names = (mapped!.tree as Array<Record<string, unknown>>).map((node) => node.name);
        expect(names).toContain("kept.ts");
        expect(names).not.toContain("generated.ts");
      }).pipe(
        Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot, vcsRun: notGit })),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search returns file/line/column/context/language hits, caps at 50 and reports total",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-search-" });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "alpha.ts"),
          "const one = 1;\nconst needle = 2;\nconst three = 3;\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "many.md"),
          Array.from({ length: 60 }, (_, index) => `needle on line ${index + 1}`).join("\n") + "\n",
        );
        yield* fs.writeFileString(path.join(workspaceRoot, ".gitignore"), "ignored/\n");
        yield* fs.makeDirectory(path.join(workspaceRoot, "ignored"));
        yield* fs.writeFileString(path.join(workspaceRoot, "ignored", "skip.ts"), "needle\n");

        yield* Effect.gen(function* () {
          const scoped = yield* call("ec_ws_search", {
            query: "needle",
            path: "alpha.ts",
            context_lines: 1,
          });
          expect(scoped).toMatchObject({ total: 1, truncated: false });
          const hit = (scoped!.hits as Array<Record<string, unknown>>)[0]!;
          expect(hit).toMatchObject({
            file: "alpha.ts",
            line: 2,
            column: 7,
            language: "typescript",
          });
          expect(hit.context).toContain("needle");
          expect(hit.before).toEqual(["const one = 1;"]);
          expect(hit.after).toEqual(["const three = 3;"]);

          const all = yield* call("ec_ws_search", { query: "needle" });
          // 60 in many.md + 1 in alpha.ts; ignored/ skipped by .gitignore.
          expect(all).toMatchObject({ total: 61, truncated: true });
          expect((all!.hits as unknown[]).length).toBe(50);
          const languages = new Set(
            (all!.hits as Array<{ language: string }>).map((entry) => entry.language),
          );
          expect(languages.has("markdown")).toBe(true);
          expect(languages.has("typescript")).toBe(true);
          expect(
            (all!.hits as Array<{ file: string }>).every(
              (entry) => !entry.file.startsWith("ignored"),
            ),
          ).toBe(true);

          const regex = yield* call("ec_ws_search", { query: "line 2$" });
          expect(regex).toMatchObject({ total: 1 });
          const literal = yield* call("ec_ws_search", {
            query: "line 2$",
            literal: true,
          });
          expect(literal).toMatchObject({ total: 0 });
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_search accepts pattern, glob, and limit",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-search-alias-" });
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

        yield* Effect.gen(function* () {
          const zpl = yield* call("ec_ws_search", {
            pattern: "^Pw|^LL",
            glob: "**/carton_zpl.rs",
            limit: 30,
          });
          expect(zpl).toMatchObject({ total: 2, truncated: false });
          expect(zpl!.hits).toEqual([
            expect.objectContaining({ file: "src/carton_zpl.rs", line: 1 }),
            expect.objectContaining({ file: "src/carton_zpl.rs", line: 2 }),
          ]);

          const braced = yield* call("ec_ws_search", {
            pattern: "keep me",
            glob: "**/{carton_print_confirm,windows_printer}.rs",
          });
          expect(braced).toMatchObject({ total: 2, truncated: false });
          expect(
            (braced!.hits as Array<{ file: string }>).map((hit) => hit.file).sort(),
          ).toEqual(["src/carton_print_confirm.rs", "src/windows_printer.rs"]);

          const capped = yield* call("ec_ws_search", { query: "keep me", limit: 1 });
          expect(capped).toMatchObject({ total: 3, truncated: true });
          expect(capped!.hits).toHaveLength(1);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_symbols finds Rust/TypeScript definitions and references and falls back to search",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-symbols-" });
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

        yield* Effect.gen(function* () {
          const rustDefs = yield* call("ec_ws_symbols", { path: "src/main.rs" });
          expect(rustDefs).toMatchObject({ mode: "symbols" });
          const defNames = (rustDefs!.hits as Array<{ name?: string; kind: string }>)
            .filter((hit) => hit.kind === "definition")
            .map((hit) => hit.name);
          expect(defNames).toEqual(expect.arrayContaining(["Beta", "alpha", "main", "get"]));

          const alpha = yield* call("ec_ws_symbols", { name: "alpha", path: "src/main.rs" });
          const alphaKinds = (alpha!.hits as Array<{ kind: string }>).map((hit) => hit.kind);
          expect(alphaKinds).toContain("definition");
          expect(alphaKinds).toContain("reference");
          // The comment occurrence is stripped, so line 5 reports nothing.
          expect((alpha!.hits as Array<{ line: number }>).some((entry) => entry.line === 5)).toBe(
            false,
          );

          const tsDefs = yield* call("ec_ws_symbols", { path: "src/app.ts" });
          const tsNames = (tsDefs!.hits as Array<{ name?: string }>).map((hit) => hit.name);
          expect(tsNames).toEqual(expect.arrayContaining(["Service", "helper", "render"]));

          const service = yield* call("ec_ws_symbols", {
            name: "Service",
            path: "src/app.ts",
          });
          expect(
            (service!.hits as Array<{ kind: string }>).some((hit) => hit.kind === "reference"),
          ).toBe(true);

          // Non Rust/TypeScript scope with a name -> same hit shape as search.
          const fallback = yield* call("ec_ws_symbols", {
            name: "alpha",
            path: "src/notes.py",
          });
          expect(fallback).toMatchObject({ mode: "search" });
          expect((fallback!.hits as Array<Record<string, unknown>>)[0]).toMatchObject({
            file: "src/notes.py",
            line: 1,
            language: "python",
            kind: "match",
          });

          const noName = yield* call("ec_ws_symbols", { path: "src/notes.py" });
          expect(noName).toMatchObject({ code: "invalid_request" });

          const relationships = yield* call("ec_ws_symbols", { path: "src/app.ts" });
          const relHits = relationships!.hits as Array<Record<string, unknown>>;
          expect(relHits).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                name: "useState",
                relationKind: "import",
                sourceModule: "react",
                identifierTokens: ["use", "state"],
              }),
              expect.objectContaining({
                name: "exportedHelper",
                relationKind: "reexport",
                sourceModule: "./util",
              }),
            ]),
          );

          const exportOnly = yield* call("ec_ws_symbols", {
            name: "exportedHelper",
            path: "src/app.ts",
          });
          const exportNames = (exportOnly!.hits as Array<{ name?: string; kind: string }>)
            .filter((hit) => hit.kind === "definition")
            .map((hit) => hit.name);
          expect(exportNames).toContain("exportedHelper");
          expect(exportNames).not.toContain("Service");

          const tokenLookup = yield* call("ec_ws_symbols", {
            name: "walk",
            path: "src/tokens.ts",
          });
          const tokenHits = tokenLookup!.hits as Array<Record<string, unknown>>;
          expect(tokenHits.length).toBeGreaterThan(0);
          expect(tokenHits[0]).toMatchObject({
            name: "maxWalkEntries",
            kind: "definition",
            matchRank: expect.any(Number),
          });
          expect((tokenHits[0]!.matchRank as number) <= 6).toBe(true);

          const wildcardLookup = yield* call("ec_ws_symbols", {
            name: "helper",
            path: "src/barrel.ts",
          });
          const wildcardNames = (wildcardLookup!.hits as Array<{ name?: string }>).map(
            (hit) => hit.name,
          );
          expect(wildcardNames).not.toContain("*");
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_read returns bounded slices with total_lines and rejects escapes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-read-" });
      const lines = Array.from({ length: 300 }, (_, index) => `line ${index + 1}`);
      yield* fs.writeFileString(path.join(workspaceRoot, "big.txt"), lines.join("\n") + "\n");
      const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-outside-" });
      yield* fs.writeFileString(path.join(outsideDir, "secret.txt"), "secret\n");

      yield* Effect.gen(function* () {
        const first = yield* call("ec_ws_read", { path: "big.txt" });
        expect(first).toMatchObject({
          total_lines: 300,
          start_line: 1,
          end_line: 200,
          truncated: true,
          language: "text",
        });
        const content = String(first!.content);
        expect(content.startsWith("line 1")).toBe(true);
        expect(content.endsWith("line 200")).toBe(true);

        const ranged = yield* call("ec_ws_read", {
          path: "big.txt",
          start_line: 250,
          max_lines: 500,
        });
        expect(ranged).toMatchObject({ start_line: 250, end_line: 300, truncated: true });
        expect(String(ranged!.content).startsWith("line 250")).toBe(true);

        const camelCaseRanged = yield* call("ec_ws_read", {
          path: "big.txt",
          startLine: 10,
          endLine: 20,
        });
        expect(camelCaseRanged).toMatchObject({
          start_line: 10,
          end_line: 20,
          total_lines: 300,
          truncated: true,
        });
        expect(String(camelCaseRanged!.content).split("\n").length).toBe(11);
        expect(String(camelCaseRanged!.content).startsWith("line 10")).toBe(true);
        expect(String(camelCaseRanged!.content).endsWith("line 20")).toBe(true);

        const pascalCaseRanged = yield* call("ec_ws_read", {
          path: "big.txt",
          StartLine: 1,
          EndLine: 50,
        });
        expect(pascalCaseRanged).toMatchObject({
          start_line: 1,
          end_line: 50,
          truncated: true,
        });

        const snakeCaseEndLine = yield* call("ec_ws_read", {
          path: "big.txt",
          start_line: 1,
          end_line: 5,
        });
        expect(snakeCaseEndLine).toMatchObject({
          start_line: 1,
          end_line: 5,
          truncated: true,
        });
        expect(String(snakeCaseEndLine!.content).split("\n").length).toBe(5);

        const camelMaxLines = yield* call("ec_ws_read", {
          path: "big.txt",
          startLine: 1,
          maxLines: 10,
        });
        expect(camelMaxLines).toMatchObject({
          start_line: 1,
          end_line: 10,
          truncated: true,
        });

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

it.effect("ec_ws_recent lists files from the last N commits and defaults to 20", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-recent-" });
      const calls: VcsProcess.VcsProcessInput[] = [];
      const vcsRun = (input: VcsProcess.VcsProcessInput) => {
        calls.push(input);
        if (input.args.includes("log")) {
          return Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout:
              "sha-two\x00subject two\nsrc/changed.ts\nsrc/other.rs\n\nsha-one\x00subject one\nsrc/first.ts\nsrc/changed.ts\n",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        }
        return notGit(input);
      };

      yield* Effect.gen(function* () {
        const recent = yield* call("ec_ws_recent", {});
        const logCall = calls.find((input) => input.args.includes("log"))!;
        expect(logCall.args).toContain("--max-count=20");
        expect(logCall.command).toBe("git");
        expect(logCall.cwd).toBe(workspaceRoot);
        expect(recent).toMatchObject({ is_repository: true, commits_scanned: 2 });
        // Newest-commit order, deduplicated.
        expect((recent!.files as Array<{ path: string }>).map((file) => file.path)).toEqual([
          "src/changed.ts",
          "src/other.rs",
          "src/first.ts",
        ]);

        calls.length = 0;
        yield* call("ec_ws_recent", { commits: 5 });
        expect(calls.find((input) => input.args.includes("log"))!.args).toContain("--max-count=5");
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot, vcsRun })));

      yield* Effect.gen(function* () {
        const outside = yield* call("ec_ws_recent", {});
        expect(outside).toMatchObject({ is_repository: false, commits_scanned: 0, files: [] });
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("confines each caller to its own workspace along the scratchpad lineage", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-delegate-" });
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
        const mapped = yield* call("ec_ws_map", {});
        const names = (mapped!.tree as Array<{ name: string }>).map((node) => node.name);
        expect(names).toContain("inner.txt");
        expect(names).not.toContain("shared.txt");

        const own = yield* call("ec_ws_read", { path: "inner.txt" });
        expect(String(own!.content)).toBe("child file");

        const escaped = yield* call("ec_ws_read", { path: "../../shared.txt" });
        expect(escaped).toMatchObject({ code: "invalid_request" });
      }).pipe(
        Effect.provide(
          makeLayer({ callerId: childThreadId, subagent: true, workspaceRoot, shells }),
        ),
      );

      // A delegate without its own binding resolves the ancestor's workspace.
      yield* Effect.gen(function* () {
        const shared = yield* call("ec_ws_read", { path: "shared.txt" });
        expect(String(shared!.content)).toBe("parent file");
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

it.effect("lists the six workspace tools for deferred clients", () =>
  Effect.sync(() => {
    const exposure = McpToolExposure.make(
      () => [],
      () => Effect.void,
    );
    for (const name of [
      "ec_ws_map",
      "ec_ws_search",
      "ec_ws_symbols",
      "ec_ws_read",
      "ec_ws_replace",
      "ec_ws_recent",
    ]) {
      expect(exposure.isListed("session", name)).toBe(true);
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
  hasCustomTitle: false,
});

it.effect("optional absolute workspace root selects allowed extra folders", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-extra-" });
      const extraRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-extra-side-" });
      yield* fs.writeFileString(path.join(workspaceRoot, "primary.txt"), "primary marker\n");
      yield* fs.writeFileString(path.join(extraRoot, "extra-only.txt"), "extra marker\n");
      yield* fs.makeDirectory(path.join(extraRoot, "nested"), { recursive: true });
      yield* fs.writeFileString(path.join(extraRoot, "nested", "deep.txt"), "deep extra\n");

      const realPrimary = yield* fs.realPath(workspaceRoot);
      const realExtra = yield* fs.realPath(extraRoot);
      const globalOnly = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-global-only-" });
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
        const primaryMap = yield* call("ec_ws_map", {});
        expect((primaryMap!.tree as Array<{ name: string }>).map((node) => node.name)).toContain(
          "primary.txt",
        );
        expect(
          (primaryMap!.tree as Array<{ name: string }>).map((node) => node.name),
        ).not.toContain("extra-only.txt");

        expect(primaryMap).toHaveProperty("roots");
        const roots = primaryMap!.roots as Array<{
          path: string;
          label: string;
          selected: boolean;
        }>;
        expect(roots.some((root) => root.path === realExtra)).toBe(true);
        expect(roots.filter((root) => root.selected)).toHaveLength(1);
        expect(
          (primaryMap!.tree as Array<{ name: string }>).map((node) => node.name),
        ).not.toContain("extra-only.txt");

        const extraMap = yield* call("ec_ws_map", { root: realExtra });
        expect((extraMap!.tree as Array<{ name: string }>).map((node) => node.name)).toContain(
          "extra-only.txt",
        );

        const primaryReadViaRoot = yield* call("ec_ws_read", {
          root: realPrimary,
          path: "primary.txt",
        });
        expect(String(primaryReadViaRoot!.content)).toBe("primary marker");

        const extraSearch = yield* call("ec_ws_search", {
          root: realExtra,
          query: "extra marker",
        });
        expect(extraSearch).toMatchObject({ total: 1 });

        const extraRead = yield* call("ec_ws_read", { root: realExtra, path: "extra-only.txt" });
        expect(String(extraRead!.content)).toBe("extra marker");

        const overrideDenied = yield* call("ec_ws_map", { root: realGlobal });
        expect(overrideDenied).toMatchObject({ code: "invalid_request" });
        expect(String(overrideDenied!.message)).toContain(realExtra);
        expect(overrideDenied).not.toHaveProperty("tree");

        const relativeRoot = yield* call("ec_ws_read", { root: "relative/extra", path: "x" });
        expect(relativeRoot).toMatchObject({ code: "invalid_request" });
        expect(relativeRoot).not.toHaveProperty("content");

        const unknownRoot = yield* call("ec_ws_read", { root: realGlobal, path: "global.txt" });
        expect(unknownRoot).toMatchObject({ code: "invalid_request" });
        expect(unknownRoot).not.toHaveProperty("content");

        const escaped = yield* call("ec_ws_read", { root: realExtra, path: "../primary.txt" });
        expect(escaped).toMatchObject({ code: "invalid_request" });
        expect(escaped).not.toHaveProperty("content");

        const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-symlink-out-" });
        yield* fs.writeFileString(path.join(outsideDir, "outside.txt"), "outside secret\n");
        const linkPath = path.join(extraRoot, "escape-link");
        const canSymlink = yield* Effect.promise(async () => {
          try {
            await NodeFSP.symlink(outsideDir, linkPath, "junction");
            return true;
          } catch {
            try {
              await NodeFSP.symlink(outsideDir, linkPath, "dir");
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
          expect(viaSymlink).not.toHaveProperty("content");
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
        const defaultMap = yield* call("ec_ws_map", {});
        expect(defaultMap!.root).toBe(realWorktree);
        expect((defaultMap!.tree as Array<{ name: string }>).map((node) => node.name)).toContain(
          "wt.txt",
        );

        const extraFromWorktree = yield* call("ec_ws_read", {
          root: realExtra,
          path: "extra-only.txt",
        });
        expect(String(extraFromWorktree!.content)).toBe("extra marker");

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
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-child-inherit-" });
      const extraRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-child-inherit-extra-" });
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
        const allowed = yield* call("ec_ws_read", { root: realExtra, path: "inherited.txt" });
        expect(String(allowed!.content)).toBe("inherited");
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

it.effect("ec_ws_replace rewrites the unique match on one line byte-exactly", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-replace-" });
      const target = path.join(workspaceRoot, "code.ts");
      yield* fs.writeFileString(
        target,
        "const alpha = 1;\nneedle keep\nconst needle = 3;\n",
      );

      yield* Effect.gen(function* () {
        const result = yield* call("ec_ws_replace", {
          path: "code.ts",
          line: 2,
          old: "needle",
          new: "bolt",
        });
        expect(result).toMatchObject({ path: "code.ts", line: 2, changed: true });
        expect(String(result!.before)).toContain("needle");
        expect(String(result!.after)).toContain("bolt");
        // The same text on line 3 stays untouched.
        expect(yield* fs.readFileString(target)).toBe(
          "const alpha = 1;\nbolt keep\nconst needle = 3;\n",
        );

        const third = yield* call("ec_ws_replace", {
          path: "code.ts",
          line: 3,
          old: "needle",
          new: "done",
        });
        expect(third).toMatchObject({ line: 3, changed: true });
        expect(yield* fs.readFileString(target)).toBe(
          "const alpha = 1;\nbolt keep\nconst done = 3;\n",
        );

        // Repeating the request fails once the line no longer matches.
        const stale = yield* call("ec_ws_replace", {
          path: "code.ts",
          line: 3,
          old: "needle",
          new: "done",
        });
        expect(stale).toMatchObject({ code: "invalid_request" });
        expect(yield* fs.readFileString(target)).toBe(
          "const alpha = 1;\nbolt keep\nconst done = 3;\n",
        );
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_ws_replace rejects missing, ambiguous and out-of-range matches without writing",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-replace-rej-" });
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

          const newlineInNew = yield* call("ec_ws_replace", {
            path: "file.txt",
            line: 1,
            old: "alpha",
            new: "a\nb",
          });
          expect(newlineInNew).toMatchObject({ code: "invalid_request" });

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
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-replace-deny-" });
      yield* fs.writeFileString(path.join(workspaceRoot, "file.txt"), "needle\n");
      yield* fs.makeDirectory(path.join(workspaceRoot, "subdir"));
      yield* fs.writeFile(
        path.join(workspaceRoot, "blob.bin"),
        new Uint8Array([0x41, 0x00, 0x42, 0x0a]),
      );
      const blobBefore = yield* fs.readFile(path.join(workspaceRoot, "blob.bin"));
      const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-replace-out-" });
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
            await NodeFSP.symlink(outsideDir, linkPath, "junction");
            return true;
          } catch {
            try {
              await NodeFSP.symlink(outsideDir, linkPath, "dir");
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
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-replace-bytes-" });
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
        const crlf = yield* call("ec_ws_replace", {
          path: "crlf.txt",
          line: 2,
          old: "needle one",
          new: "done",
        });
        expect(crlf).toMatchObject({ changed: true });
        expect(yield* fs.readFileString(path.join(workspaceRoot, "crlf.txt"))).toBe(
          "alpha\r\ndone\r\nomega\r\n",
        );

        const noTrailing = yield* call("ec_ws_replace", {
          path: "nonl.txt",
          line: 2,
          old: "needle two",
          new: "done",
        });
        expect(noTrailing).toMatchObject({ changed: true });
        // No trailing newline appears where the file had none.
        expect(yield* fs.readFileString(path.join(workspaceRoot, "nonl.txt"))).toBe(
          "alpha\ndone\nomega",
        );

        const bom = yield* call("ec_ws_replace", {
          path: "bom.txt",
          line: 2,
          old: "needle",
          new: "second",
        });
        expect(bom).toMatchObject({ changed: true });
        const bomBytes = yield* fs.readFile(path.join(workspaceRoot, "bom.txt"));
        expect(Array.from(bomBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
        expect(new TextDecoder().decode(bomBytes.slice(3))).toBe("first\nsecond\n");

        // Line 1's match range starts after the BOM, so a search containing
        // U+FEFF finds nothing and cannot consume the preserved prefix.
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

        // Editing line 1's real text still writes the prefix bytes back.
        const firstLine = yield* call("ec_ws_replace", {
          path: "bom.txt",
          line: 1,
          old: "first",
          new: "1st",
        });
        expect(firstLine).toMatchObject({ changed: true });
        const bomLineEdit = yield* fs.readFile(path.join(workspaceRoot, "bom.txt"));
        expect(Array.from(bomLineEdit.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
        expect(new TextDecoder().decode(bomLineEdit.slice(3))).toBe("1st\nsecond\n");
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace validates the match but writes nothing when old equals new", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-replace-same-" });
      const target = path.join(workspaceRoot, "same.txt");
      yield* fs.writeFileString(target, "keep this needle here\nx x\n");

      yield* Effect.gen(function* () {
        const result = yield* call("ec_ws_replace", {
          path: "same.txt",
          line: 1,
          old: "needle",
          new: "needle",
        });
        expect(result).toMatchObject({ line: 1, changed: false });
        expect(result!.before).toBe(result!.after);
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

it.effect("ec_ws_replace returns bounded excerpts instead of the whole file", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-replace-bound-" });
      const target = path.join(workspaceRoot, "long.txt");
      const original = `${"A".repeat(400)}needle${"B".repeat(400)}\nsecond line tail\n`;
      yield* fs.writeFileString(target, original);

      yield* Effect.gen(function* () {
        const result = yield* call("ec_ws_replace", {
          path: "long.txt",
          line: 1,
          old: "needle",
          new: "pin",
        });
        expect(result).toMatchObject({ path: "long.txt", line: 1, changed: true });
        const before = String(result!.before);
        const after = String(result!.after);
        expect(before).toContain("needle");
        expect(after).toContain("pin");
        // The excerpts are a window around the match, not the 800-char line or the file.
        expect(before.length).toBeLessThanOrEqual(6 + 160);
        expect(after.length).toBeLessThanOrEqual(3 + 160);
        expect(before).not.toContain("B".repeat(200));
        expect(before).not.toContain("second line");
        expect(yield* fs.readFileString(target)).toBe(
          `${"A".repeat(400)}pin${"B".repeat(400)}\nsecond line tail\n`,
        );
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_ws_replace refuses a read-only client while a full-access one edits", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-replace-access-" });
      const target = path.join(workspaceRoot, "access.txt");
      yield* fs.writeFileString(target, "alpha needle omega\n");

      // Read tools still answer a read-only client; the mutation is refused before it runs.
      yield* Effect.gen(function* () {
        const read = yield* call("ec_ws_read", { path: "access.txt" });
        expect(String(read!.content)).toBe("alpha needle omega");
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
        const result = yield* call("ec_ws_replace", {
          path: "access.txt",
          line: 1,
          old: "needle",
          new: "pin",
        });
        expect(result).toMatchObject({ line: 1, changed: true });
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
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-replace-lock-" });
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
        // Queued means the second caller parked on the permit before reading.
        // Entering the gate instead means it read while the first edit was held.
        const outcome = yield* Deferred.await(secondQueued).pipe(
          Effect.as("queued" as const),
          Effect.raceFirst(Deferred.await(secondEntered).pipe(Effect.as("entered" as const))),
        );
        yield* Deferred.succeed(releaseFirst, undefined);
        expect(outcome).toBe("queued");
        expect(yield* Fiber.join(first)).toMatchObject({ line: 1, changed: true });
        expect(yield* Fiber.join(third)).toMatchObject({ line: 3, changed: true });
        expect(yield* fs.readFileString(target)).toBe("one = 1;\nsecond = 2;\nthree = 3;\n");
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
