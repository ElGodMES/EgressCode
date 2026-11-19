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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { Project } from "@egresscode/contracts";
import { ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as WorkspaceEntries from "../../../workspace/WorkspaceEntries.ts";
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
  readonly workspaceRoot: string;
  readonly shells?: Readonly<Record<string, OrchestrationV2ThreadShell>>;
  readonly vcsRun?: (
    input: VcsProcess.VcsProcessInput,
  ) => Effect.Effect<VcsProcess.VcsProcessOutput, never>;
  readonly serverSettings?: ServerSettingsModel;
  readonly getSettings?: Effect.Effect<ServerSettingsModel, unknown>;
  readonly projects?: Readonly<Record<string, Project>>;
  readonly workspaceSearchContents?: WorkspaceEntries.WorkspaceEntries["Service"]["searchContents"];
}) => {
  const shells = input.shells ?? {
    [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
  };
  return McpToolAccess.HandlersLayer.layer(WorkspaceHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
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
          client: undefined,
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
        Layer.mock(WorkspaceEntries.WorkspaceEntries)({
          searchContents:
            input.workspaceSearchContents ??
            (() => Effect.succeed({ matches: [], truncated: false })),
        }),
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

it.effect("lists the five workspace tools for deferred clients", () =>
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
