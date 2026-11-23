// @effect-diagnostics nodeBuiltinImport:off - Tests create junctions/symlinks and set deterministic mtimes.
import * as NodeFSP from "node:fs/promises";

import {
  PROJECT_READ_FILE_SLICE_DEFAULT_MAX_LINES,
  PROJECT_READ_FILE_SLICE_MAX_BYTES,
  PROJECT_READ_FILE_SLICE_MAX_LINES,
  PROJECT_READ_FILE_SLICE_MAX_SOURCE_BYTES,
  ProjectId,
  type ProjectReadFileSliceInput,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { symlinksSupported } from "@egresscode/shared/testing/symlinks";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import { makeReadFileSlice } from "./WorkspaceFileSlicePreview.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "eccode-slice-preview-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
  return absolutePath;
});

function makeSliceTestLayer(input: {
  readonly projectRoots?: ReadonlyArray<string>;
  readonly additionalWorkspaceRoots?: ReadonlyArray<string>;
  readonly threadWorktrees?: ReadonlyArray<{
    readonly worktreePath: string;
    readonly deleted?: boolean;
  }>;
  readonly gitWorktrees?: ReadonlyArray<string>;
}) {
  const projectRoots = input.projectRoots ?? [];
  const layerSql = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [index, thread] of (input.threadWorktrees ?? []).entries()) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (
            ${`thread-${index}`}, 'project-0', 'Thread', 'codex', 'full-access', 'default',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
            ${thread.deleted ? "2026-01-02T00:00:00.000Z" : null},
            ${JSON.stringify({ worktreePath: thread.worktreePath })}
          )
        `;
      }
    }),
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

  const layerKnown = KnownWorkspaces.layer.pipe(
    Layer.provide(layerSql),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () =>
          Effect.succeed(
            projectRoots.map((workspaceRoot, index) => ({
              id: ProjectId.make(`project-${index}`),
              title: `Project ${index}`,
              workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            })),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        listWorktreePaths: () => Effect.succeed([...(input.gitWorktrees ?? [])]),
      }),
    ),
    Layer.provide(
      ServerSettings.layerTest(
        input.additionalWorkspaceRoots !== undefined
          ? { additionalWorkspaceRoots: [...input.additionalWorkspaceRoots] }
          : undefined,
      ),
    ),
  );

  const layerEntries = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));
  const layerWs = WorkspaceFileSystem.layer.pipe(
    Layer.provide(layerKnown),
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(layerEntries),
  );

  const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
    prefix: "ec-slice-preview-cfg-",
  });

  return Layer.mergeAll(layerWs, layerKnown, WorkspacePaths.layer).pipe(
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const runWithLayer = <A, E>(
  layerInput: Parameters<typeof makeSliceTestLayer>[0],
  effect: Effect.Effect<
    A,
    E,
    | WorkspaceFileSystem.WorkspaceFileSystem
    | KnownWorkspaces.KnownWorkspaces
    | WorkspacePaths.WorkspacePaths
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
  >,
) => effect.pipe(Effect.provide(makeSliceTestLayer(layerInput)));

describe("WorkspaceFileSystem.readFileSlice", () => {
  it.effect("reads line ranges, maxLines, default 200-line slice, and empty files", () =>
    Effect.gen(function* () {
      const root = yield* makeTempDir;
      const path = yield* Path.Path;
      const tenLines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\r\n") + "\r\n";
      const longLines = Array.from({ length: 250 }, (_, i) => `row-${i + 1}`).join("\n") + "\n";
      yield* writeTextFile(root, "src/sample.ts", tenLines);
      yield* writeTextFile(root, "src/long.ts", longLines);
      yield* writeTextFile(root, "src/empty.ts", "");

      yield* runWithLayer(
        { projectRoots: [root] },
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;

          const ranged = yield* service.readFileSlice({
            cwd: root,
            path: "src/sample.ts",
            startLine: 3,
            endLine: 5,
          });
          expect(ranged).toMatchObject({
            status: "ok",
            exists: true,
            resolvedRelativePath: "src/sample.ts",
            startLine: 3,
            endLine: 5,
            totalLines: 10,
            clampedToEof: false,
            pastEof: false,
            truncated: false,
            contents: "line 3\nline 4\nline 5",
          });
          expect(ranged.contents).not.toContain("| ");
          expect(ranged.byteLength).toBe(Buffer.byteLength("line 3\nline 4\nline 5", "utf8"));
          expect(ranged.mtimeMs).toEqual(expect.any(Number));
          expect(ranged.modifiedSinceRead).toBe(false);

          const byMaxLines = yield* service.readFileSlice({
            cwd: root,
            path: path.join(root, "src", "sample.ts"),
            startLine: 2,
            maxLines: 3,
          });
          expect(byMaxLines).toMatchObject({
            status: "ok",
            exists: true,
            resolvedRelativePath: "src/sample.ts",
            startLine: 2,
            endLine: 4,
            totalLines: 10,
            clampedToEof: false,
            pastEof: false,
            truncated: false,
            contents: "line 2\nline 3\nline 4",
          });

          const scopedInLong = yield* service.readFileSlice({
            cwd: root,
            path: "src/long.ts",
            startLine: 10,
            endLine: 30,
          });
          expect(scopedInLong).toMatchObject({
            status: "ok",
            exists: true,
            resolvedRelativePath: "src/long.ts",
            startLine: 10,
            endLine: 30,
            totalLines: 250,
            clampedToEof: false,
            pastEof: false,
            truncated: false,
          });

          const wholeSmall = yield* service.readFileSlice({
            cwd: root,
            path: "src/sample.ts",
          });
          expect(wholeSmall).toMatchObject({
            status: "ok",
            startLine: 1,
            endLine: 10,
            totalLines: 10,
            clampedToEof: false,
            pastEof: false,
            truncated: false,
          });

          const defaultCap = yield* service.readFileSlice({
            cwd: root,
            path: "src/long.ts",
          });
          expect(defaultCap).toMatchObject({
            status: "ok",
            startLine: 1,
            endLine: PROJECT_READ_FILE_SLICE_DEFAULT_MAX_LINES,
            totalLines: 250,
            clampedToEof: false,
            pastEof: false,
            truncated: true,
          });

          const empty = yield* service.readFileSlice({
            cwd: root,
            path: "src/empty.ts",
          });
          expect(empty).toMatchObject({
            status: "ok",
            exists: true,
            resolvedRelativePath: "src/empty.ts",
            startLine: 1,
            endLine: 0,
            totalLines: 0,
            clampedToEof: false,
            pastEof: false,
            truncated: false,
            contents: "",
            byteLength: 0,
          });
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves symbols with contextLines and reports symbol_not_found cleanly", () =>
    Effect.gen(function* () {
      const root = yield* makeTempDir;
      const tsSource =
        [
          "// header",
          "export function alpha(x: number) {",
          "  return x + 1;",
          "}",
          "",
          "export class Greeter {",
          "  greet(name: string) {",
          "    return `hi ${name}`;",
          "  }",
          "}",
          "// footer",
        ].join("\n") + "\n";
      yield* writeTextFile(root, "src/greeter.ts", tsSource);
      yield* writeTextFile(root, "notes.txt", "plain text without symbol parser\n");

      yield* runWithLayer(
        { projectRoots: [root] },
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;

          const found = yield* service.readFileSlice({
            cwd: root,
            path: "src/greeter.ts",
            symbol: "Greeter.greet",
            contextLines: 1,
          });
          expect(found).toMatchObject({
            status: "ok",
            exists: true,
            resolvedRelativePath: "src/greeter.ts",
            startLine: 6,
            endLine: 10,
            totalLines: 11,
            clampedToEof: false,
            pastEof: false,
            truncated: false,
            resolvedSymbolName: "Greeter.greet",
          });
          expect(found.contents).toContain("greet(name: string)");

          const cappedSymbol = yield* service.readFileSlice({
            cwd: root,
            path: "src/greeter.ts",
            symbol: "Greeter.greet",
            contextLines: 1,
            maxLines: 2,
          });
          expect(cappedSymbol).toMatchObject({
            status: "ok",
            exists: true,
            resolvedRelativePath: "src/greeter.ts",
            startLine: 6,
            endLine: 7,
            totalLines: 11,
            clampedToEof: false,
            pastEof: false,
            truncated: true,
            resolvedSymbolName: "Greeter.greet",
          });

          const missing = yield* service.readFileSlice({
            cwd: root,
            path: "src/greeter.ts",
            symbol: "doesNotExist",
            toolCallTimestampMs: 0,
          });
          expect(missing).toMatchObject({
            status: "symbol_not_found",
            symbolNotFound: true,
            exists: true,
            resolvedRelativePath: "src/greeter.ts",
            startLine: 1,
            endLine: 0,
            totalLines: 11,
            clampedToEof: false,
            pastEof: false,
            truncated: false,
            contents: "",
            byteLength: 0,
            modifiedSinceRead: true,
          });
          expect(missing.mtimeMs).toEqual(expect.any(Number));

          const unsupported = yield* service.readFileSlice({
            cwd: root,
            path: "notes.txt",
            symbol: "plain",
          });
          expect(unsupported).toMatchObject({
            status: "symbol_not_found",
            symbolNotFound: true,
            exists: true,
            totalLines: 1,
            contents: "",
          });
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "clamps ranges at EOF, handles inverted ranges as empty, and reports past_eof when startLine exceeds totalLines",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempDir;
        const body = Array.from({ length: 12 }, (_, i) => `L${i + 1}`).join("\n") + "\n";
        yield* writeTextFile(root, "src/short.ts", body);

        yield* runWithLayer(
          { projectRoots: [root] },
          Effect.gen(function* () {
            const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;

            const clampedByEnd = yield* service.readFileSlice({
              cwd: root,
              path: "src/short.ts",
              startLine: 10,
              endLine: 25,
            });
            expect(clampedByEnd).toMatchObject({
              status: "ok",
              exists: true,
              startLine: 10,
              endLine: 12,
              totalLines: 12,
              clampedToEof: true,
              pastEof: false,
              truncated: false,
              contents: "L10\nL11\nL12",
            });

            const clampedByMax = yield* service.readFileSlice({
              cwd: root,
              path: "src/short.ts",
              startLine: 11,
              maxLines: 5,
            });
            expect(clampedByMax).toMatchObject({
              status: "ok",
              startLine: 11,
              endLine: 12,
              totalLines: 12,
              clampedToEof: true,
              pastEof: false,
              truncated: false,
              contents: "L11\nL12",
            });

            const inverted = yield* service.readFileSlice({
              cwd: root,
              path: "src/short.ts",
              startLine: 10,
              endLine: 5,
            });
            expect(inverted).toMatchObject({
              status: "ok",
              exists: true,
              resolvedRelativePath: "src/short.ts",
              startLine: 10,
              endLine: 0,
              totalLines: 12,
              clampedToEof: false,
              pastEof: false,
              truncated: false,
              contents: "",
              byteLength: 0,
            });
            expect(inverted.mtimeMs).toEqual(expect.any(Number));

            const pastEof = yield* service.readFileSlice({
              cwd: root,
              path: "src/short.ts",
              startLine: 13,
              endLine: 20,
              toolCallTimestampMs: 0,
            });
            expect(pastEof).toMatchObject({
              status: "past_eof",
              pastEof: true,
              exists: true,
              resolvedRelativePath: "src/short.ts",
              startLine: 13,
              endLine: 0,
              totalLines: 12,
              clampedToEof: false,
              truncated: false,
              contents: "",
              byteLength: 0,
              modifiedSinceRead: true,
            });
            expect(pastEof.mtimeMs).toEqual(expect.any(Number));
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("enforces the 500-line hard cap, 64 KiB output cap, and 8 MiB source cap", () =>
    Effect.gen(function* () {
      const root = yield* makeTempDir;
      const path = yield* Path.Path;
      const manyLines = Array.from({ length: 620 }, (_, i) => `n${i + 1}`).join("\n") + "\n";
      const wideLines =
        Array.from(
          { length: 200 },
          (_, i) => `${String(i + 1).padStart(3, "0")}:${"a".repeat(600)}`,
        ).join("\n") + "\n";
      const giantSingleLine = "x".repeat(PROJECT_READ_FILE_SLICE_MAX_BYTES + 2048);

      yield* writeTextFile(root, "many.txt", manyLines);
      yield* writeTextFile(root, "wide.txt", wideLines);
      yield* writeTextFile(root, "single.txt", giantSingleLine);
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          path.join(root, "huge.txt"),
          Buffer.alloc(PROJECT_READ_FILE_SLICE_MAX_SOURCE_BYTES + 1, 0x61),
        ),
      );

      yield* runWithLayer(
        { projectRoots: [root] },
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;

          const cappedLines = yield* service.readFileSlice({
            cwd: root,
            path: "many.txt",
            startLine: 1,
            endLine: 620,
          });
          expect(cappedLines).toMatchObject({
            status: "ok",
            startLine: 1,
            endLine: PROJECT_READ_FILE_SLICE_MAX_LINES,
            totalLines: 620,
            clampedToEof: false,
            truncated: true,
          });

          const cappedBytes = yield* service.readFileSlice({
            cwd: root,
            path: "wide.txt",
            startLine: 1,
            endLine: 200,
          });
          expect(cappedBytes.status).toBe("ok");
          expect(cappedBytes.truncated).toBe(true);
          expect(cappedBytes.byteLength).toBeLessThanOrEqual(PROJECT_READ_FILE_SLICE_MAX_BYTES);
          expect(Buffer.byteLength(cappedBytes.contents, "utf8")).toBe(cappedBytes.byteLength);
          expect(cappedBytes.endLine).toBeLessThan(200);
          expect(cappedBytes.endLine).toBeGreaterThan(1);

          const singleLine = yield* service.readFileSlice({
            cwd: root,
            path: "single.txt",
          });
          expect(singleLine.status).toBe("ok");
          expect(singleLine.truncated).toBe(true);
          expect(singleLine.byteLength).toBeLessThanOrEqual(PROJECT_READ_FILE_SLICE_MAX_BYTES);
          expect(singleLine.endLine).toBe(1);

          const tooLarge = yield* service.readFileSlice({
            cwd: root,
            path: "huge.txt",
          });
          expect(tooLarge).toMatchObject({
            status: "too_large",
            exists: true,
            resolvedRelativePath: "huge.txt",
            startLine: 1,
            endLine: 0,
            totalLines: 0,
            truncated: true,
            contents: "",
            byteLength: PROJECT_READ_FILE_SLICE_MAX_SOURCE_BYTES + 1,
          });
          expect(tooLarge.mtimeMs).toEqual(expect.any(Number));
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "returns missing_file and missing_root for deleted known/managed roots, rejecting unknown missing roots",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempDir;
        const deletedProjectRoot = yield* makeTempDir;
        const unknownMissingRoot = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        yield* fileSystem.makeDirectory(path.join(root, "subdir"));
        yield* fileSystem.remove(deletedProjectRoot, { recursive: true });
        yield* fileSystem.remove(unknownMissingRoot, { recursive: true });

        yield* runWithLayer(
          { projectRoots: [root, deletedProjectRoot] },
          Effect.gen(function* () {
            const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
            const config = yield* ServerConfig.ServerConfig;

            const missingFile = yield* service.readFileSlice({
              cwd: root,
              path: "src/does-not-exist.ts",
            });
            expect(missingFile).toMatchObject({
              status: "missing_file",
              exists: false,
              resolvedRelativePath: "src/does-not-exist.ts",
              startLine: 1,
              endLine: 0,
              totalLines: 0,
              clampedToEof: false,
              pastEof: false,
              truncated: false,
              contents: "",
              byteLength: 0,
              mtimeMs: null,
              modifiedSinceRead: false,
            });

            const deletedManagedWorktree = path.join(config.worktreesDir, "cleaned-up-wt");
            const missingManaged = yield* service.readFileSlice({
              cwd: deletedManagedWorktree,
              path: "src/index.ts",
            });
            expect(missingManaged).toMatchObject({
              status: "missing_root",
              exists: false,
              resolvedRelativePath: "src/index.ts",
              startLine: 1,
              endLine: 0,
              totalLines: 0,
              mtimeMs: null,
              modifiedSinceRead: false,
            });

            const missingProject = yield* service.readFileSlice({
              cwd: deletedProjectRoot,
              path: "README.md",
            });
            expect(missingProject).toMatchObject({
              status: "missing_root",
              exists: false,
              resolvedRelativePath: "README.md",
            });

            const unknownError = yield* Effect.flip(
              service.readFileSlice({
                cwd: unknownMissingRoot,
                path: "secret.txt",
              }),
            );
            expect(unknownError._tag).toBe("UnknownWorkspaceError");

            const dirError = yield* Effect.flip(
              service.readFileSlice({
                cwd: root,
                path: "subdir",
              }),
            );
            expect(dirError._tag).toBe("WorkspacePathNotFileError");
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("detects binary files on NUL bytes and invalid UTF-8 sequences", () =>
    Effect.gen(function* () {
      const root = yield* makeTempDir;
      const path = yield* Path.Path;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(path.join(root, "nul.bin"), Buffer.from([0x61, 0x00, 0x62])),
      );
      yield* Effect.promise(() =>
        NodeFSP.writeFile(path.join(root, "bad-utf8.bin"), Buffer.from([0xff, 0xfe, 0xfd])),
      );

      yield* runWithLayer(
        { projectRoots: [root] },
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;

          const nulResult = yield* service.readFileSlice({
            cwd: root,
            path: "nul.bin",
            toolCallTimestampMs: 0,
          });
          expect(nulResult).toMatchObject({
            status: "binary_file",
            exists: true,
            resolvedRelativePath: "nul.bin",
            startLine: 1,
            endLine: 0,
            totalLines: 0,
            contents: "",
            modifiedSinceRead: true,
          });
          expect(nulResult.mtimeMs).toEqual(expect.any(Number));

          const badUtf8Result = yield* service.readFileSlice({
            cwd: root,
            path: "bad-utf8.bin",
          });
          expect(badUtf8Result).toMatchObject({
            status: "binary_file",
            exists: true,
            resolvedRelativePath: "bad-utf8.bin",
            contents: "",
          });
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects traversal, home paths, outside absolute paths, sibling-prefix roots, and server internal paths",
    () =>
      Effect.gen(function* () {
        const container = yield* makeTempDir;
        const path = yield* Path.Path;
        const repo = path.join(container, "repo");
        const repoSibling = path.join(container, "repo2");
        yield* writeTextFile(repo, "inside.ts", "export const ok = 1;\n");
        yield* writeTextFile(repoSibling, "secret.ts", "export const secret = 2;\n");

        yield* runWithLayer(
          { projectRoots: [repo] },
          Effect.gen(function* () {
            const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
            const config = yield* ServerConfig.ServerConfig;

            const outsideInputs: ReadonlyArray<ProjectReadFileSliceInput> = [
              { cwd: repo, path: "../repo2/secret.ts" },
              { cwd: repo, path: "sub/../../repo2/secret.ts" },
              { cwd: repo, path: "~/secret.txt" },
              { cwd: repo, path: path.join(repoSibling, "secret.ts") },
              ...(HostProcess.Platform.defaultValue() === "win32"
                ? [{ cwd: repo, path: "Z:\\other\\secret.ts" }]
                : []),
            ];

            for (const input of outsideInputs) {
              const error = yield* Effect.flip(service.readFileSlice(input));
              expect(error._tag).toBe("WorkspacePathOutsideRootError");
            }

            const siblingRootError = yield* Effect.flip(
              service.readFileSlice({
                cwd: repoSibling,
                path: "secret.ts",
              }),
            );
            expect(siblingRootError._tag).toBe("UnknownWorkspaceError");

            const internalError = yield* Effect.flip(
              service.readFileSlice({
                cwd: config.secretsDir,
                path: "token.json",
              }),
            );
            expect(internalError._tag).toBe("WorkspacePathOutsideRootError");
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects symlink and Windows junction escapes for both existing and missing target paths",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempDir;
        const outside = yield* makeTempDir;
        const path = yield* Path.Path;
        yield* writeTextFile(outside, "secret.txt", "classified\n");

        const linkType = HostProcess.Platform.defaultValue() === "win32" ? "junction" : "dir";
        yield* Effect.promise(() =>
          NodeFSP.symlink(outside, path.join(root, "escape-dir"), linkType),
        );
        if (symlinksSupported) {
          yield* Effect.promise(() =>
            NodeFSP.symlink(path.join(outside, "secret.txt"), path.join(root, "escape-file.txt")),
          );
        }

        yield* runWithLayer(
          { projectRoots: [root] },
          Effect.gen(function* () {
            const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;

            const dirEscape = yield* Effect.flip(
              service.readFileSlice({
                cwd: root,
                path: "escape-dir/secret.txt",
              }),
            );
            expect(dirEscape._tag).toBe("WorkspaceFilePathEscapeError");

            const missingUnderEscape = yield* Effect.flip(
              service.readFileSlice({
                cwd: root,
                path: "escape-dir/nonexistent.txt",
              }),
            );
            expect(missingUnderEscape._tag).toBe("WorkspaceFilePathEscapeError");

            const missingRootUnderEscape = yield* Effect.flip(
              service.readFileSlice({
                cwd: path.join(root, "escape-dir", "deleted-sub"),
                path: "secret.txt",
              }),
            );
            expect(missingRootUnderEscape._tag).toBe("UnknownWorkspaceError");

            if (symlinksSupported) {
              const fileEscape = yield* Effect.flip(
                service.readFileSlice({
                  cwd: root,
                  path: "escape-file.txt",
                }),
              );
              expect(fileEscape._tag).toBe("WorkspaceFilePathEscapeError");
            }
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("detects modifiedSinceRead accurately against toolCallTimestampMs", () =>
    Effect.gen(function* () {
      const root = yield* makeTempDir;
      const target = yield* writeTextFile(root, "src/timed.ts", "export const v = 1;\n");
      const fixedTimeSec = 1_700_000_000;
      yield* Effect.promise(() => NodeFSP.utimes(target, fixedTimeSec, fixedTimeSec));
      const actualMtimeMs = (yield* Effect.promise(() => NodeFSP.stat(target))).mtimeMs;

      yield* runWithLayer(
        { projectRoots: [root] },
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;

          const modified = yield* service.readFileSlice({
            cwd: root,
            path: "src/timed.ts",
            toolCallTimestampMs: actualMtimeMs - 1,
          });
          expect(modified.modifiedSinceRead).toBe(true);
          expect(modified.mtimeMs).toBe(actualMtimeMs);

          const exactSame = yield* service.readFileSlice({
            cwd: root,
            path: "src/timed.ts",
            toolCallTimestampMs: actualMtimeMs,
          });
          expect(exactSame.modifiedSinceRead).toBe(false);

          const older = yield* service.readFileSlice({
            cwd: root,
            path: "src/timed.ts",
            toolCallTimestampMs: actualMtimeMs + 5_000,
          });
          expect(older.modifiedSinceRead).toBe(false);

          const omitted = yield* service.readFileSlice({
            cwd: root,
            path: "src/timed.ts",
          });
          expect(omitted.modifiedSinceRead).toBe(false);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects post-open TOCTOU swaps when realpath escapes root or descriptor stat mismatches",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempDir;
        const outside = yield* makeTempDir;
        const path = yield* Path.Path;
        const targetFile = yield* writeTextFile(root, "src/race.ts", "export const ok = 1;\n");
        const outsideFile = yield* writeTextFile(
          outside,
          "secret.ts",
          "export const secret = 42;\n",
        );

        yield* runWithLayer(
          { projectRoots: [root] },
          Effect.gen(function* () {
            const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
            const makeBaseDeps = (fsOverrides: {
              readonly open: typeof NodeFSP.open;
              readonly realpath: typeof NodeFSP.realpath;
              readonly stat: typeof NodeFSP.stat;
            }) => ({
              path,
              knownWorkspaces,
              toHostPath: (requestedPath: string) => Effect.succeed(requestedPath),
              isServerInternalPath: () => Effect.succeed(false),
              makeOperationError: (input: {
                readonly workspaceRoot: string;
                readonly relativePath: string;
                readonly resolvedPath: string;
                readonly operationPath: string;
                readonly operation: WorkspaceFileSystem.WorkspaceFileSystemOperationError["operation"];
                readonly cause: unknown;
              }) => new WorkspaceFileSystem.WorkspaceFileSystemOperationError(input),
              makePathEscapeError: (input: {
                readonly workspaceRoot: string;
                readonly relativePath: string;
                readonly resolvedWorkspaceRoot: string;
                readonly resolvedPath: string;
              }) => new WorkspaceFileSystem.WorkspaceFilePathEscapeError(input),
              makeNotFileError: (input: {
                readonly workspaceRoot: string;
                readonly relativePath: string;
                readonly resolvedPath: string;
              }) => new WorkspaceFileSystem.WorkspacePathNotFileError(input),
              fs: {
                lstat: NodeFSP.lstat,
                readlink: NodeFSP.readlink,
                ...fsOverrides,
              },
            });

            // Case 1: Path resolves inside root before open, then resolves outside root after open.
            let openedEscape = false;
            let closedEscape = false;
            const realTarget = yield* Effect.promise(() => NodeFSP.realpath(targetFile));
            const realOutside = yield* Effect.promise(() => NodeFSP.realpath(outsideFile));
            const readSliceEscapeRace = makeReadFileSlice(
              makeBaseDeps({
                open: (async (...args: Parameters<typeof NodeFSP.open>) => {
                  openedEscape = true;
                  const handle = await NodeFSP.open(...args);
                  const origClose = handle.close.bind(handle);
                  handle.close = async () => {
                    closedEscape = true;
                    return origClose();
                  };
                  return handle;
                }) as typeof NodeFSP.open,
                realpath: (async (target: Parameters<typeof NodeFSP.realpath>[0]) => {
                  if (openedEscape && String(target) === realTarget) {
                    return realOutside;
                  }
                  return NodeFSP.realpath(target);
                }) as typeof NodeFSP.realpath,
                stat: NodeFSP.stat,
              }),
            );

            const escapeError = yield* Effect.flip(
              readSliceEscapeRace({
                cwd: root,
                path: "src/race.ts",
              }),
            );
            expect(escapeError._tag).toBe("WorkspaceFilePathEscapeError");
            expect(closedEscape).toBe(true);

            // Case 2: Post-open realpath remains inside root, but path stat mismatches opened fd.
            let openedSwap = false;
            let closedSwap = false;
            const outsideStat = yield* Effect.promise(() => NodeFSP.stat(outsideFile));
            const readSliceStatMismatch = makeReadFileSlice(
              makeBaseDeps({
                open: (async (...args: Parameters<typeof NodeFSP.open>) => {
                  openedSwap = true;
                  const handle = await NodeFSP.open(...args);
                  const origClose = handle.close.bind(handle);
                  handle.close = async () => {
                    closedSwap = true;
                    return origClose();
                  };
                  return handle;
                }) as typeof NodeFSP.open,
                realpath: NodeFSP.realpath,
                stat: (async (target: Parameters<typeof NodeFSP.stat>[0]) => {
                  if (openedSwap && String(target) === realTarget) {
                    return outsideStat;
                  }
                  return NodeFSP.stat(target);
                }) as typeof NodeFSP.stat,
              }),
            );

            const mismatchError = yield* Effect.flip(
              readSliceStatMismatch({
                cwd: root,
                path: "src/race.ts",
              }),
            );
            expect(mismatchError._tag).toBe("WorkspaceFilePathEscapeError");
            expect(closedSwap).toBe(true);
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
