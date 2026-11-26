import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as HostProcess from "@egresscode/shared/HostProcess";

import * as WorkspacePaths from "./WorkspacePaths.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.fn("makeTempDir")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "eccode-project-paths-",
  });
});

it.layer(layerTest)("WorkspacePathsLive", (it) => {
  describe("normalizeWorkspaceRoot", () => {
    it.effect("preserves relative, home and Windows root input behavior but rejects blanks", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.stat(yield* makeTempDir());
        const probed: Array<string> = [];
        const layerFileSystem = FileSystem.layerNoop({
          stat: (target) =>
            Effect.sync(() => {
              probed.push(target);
              return directory;
            }),
        });

        for (const { layer, home, relative, absolute, expectedAbsolute } of [
          {
            layer: NodePath.layerPosix,
            home: "/home/ec-test",
            relative: "  ./repo  ",
            absolute: "/home/ec-test/./project /",
            expectedAbsolute: "/home/ec-test/project ",
          },
          {
            layer: NodePath.layerWin32,
            home: "C:\\Users\\ec-test",
            relative: "  .\\repo  ",
            absolute: "C:\\work\\repo  ",
            expectedAbsolute: "C:\\work\\repo",
          },
        ]) {
          yield* Effect.gen(function* () {
            const { normalizeWorkspaceRoot } = yield* WorkspacePaths.WorkspacePaths;
            const path = yield* Path.Path;
            expect(yield* normalizeWorkspaceRoot(relative)).toBe(path.resolve("repo"));
            expect(yield* normalizeWorkspaceRoot("  ~  ")).toBe(home);
            expect(yield* normalizeWorkspaceRoot(absolute)).toBe(expectedAbsolute);
            if (path.sep === "\\") {
              expect(yield* normalizeWorkspaceRoot("/work/repo  ")).toBe(
                path.resolve("/work/repo"),
              );
            }
            if ((path.sep === "\\") === ((yield* HostProcess.Platform) === "win32")) {
              expect(yield* normalizeWorkspaceRoot("  ~/project  ")).toBe(
                path.join(home, "project"),
              );
            }

            const beforeBlank = probed.length;
            const blankRoot = " \t ";
            const error = yield* normalizeWorkspaceRoot(blankRoot, { createIfMissing: true }).pipe(
              Effect.flip,
            );
            expect(error).toMatchObject({
              _tag: "WorkspaceRootNotExistsError",
              workspaceRoot: blankRoot,
              normalizedWorkspaceRoot: "",
            });
            expect(error.message).toBe("Workspace root must not be blank.");
            expect(probed).toHaveLength(beforeBlank);
          }).pipe(
            Effect.provide(
              Layer.fresh(
                WorkspacePaths.layer.pipe(Layer.provideMerge(Layer.merge(layer, layerFileSystem))),
              ),
            ),
            Effect.provideService(HostProcess.HomeDirectory, home),
          );
        }
      }),
    );

    it.effect("creates missing directories when createIfMissing is enabled", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir();
        const path = yield* Path.Path;
        const missingPath = path.join(cwd, "nested", "new-project");

        const resolved = yield* workspacePaths.normalizeWorkspaceRoot(missingPath, {
          createIfMissing: true,
        });
        const stat = yield* fileSystem.stat(resolved);

        expect(resolved).toBe(missingPath);
        expect(stat.type).toBe("Directory");
      }),
    );
  });

  describe("resolveRelativePathWithinRoot", () => {
    it.effect("rejects paths that escape the workspace root", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const cwd = yield* makeTempDir();

        const error = yield* workspacePaths
          .resolveRelativePathWithinRoot({
            workspaceRoot: cwd,
            relativePath: "../escape.md",
          })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: ../escape.md",
        );
      }),
    );

    // On Windows `\` is a separator, so these names cannot exist there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a backslash in a name as part of the name",
      () =>
        Effect.gen(function* () {
          const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir();

          for (const relativePath of ["weird\\name.txt", "..\\..\\etc"]) {
            expect(
              yield* workspacePaths.resolveRelativePathWithinRoot({
                workspaceRoot: cwd,
                relativePath,
              }),
            ).toEqual({ absolutePath: path.join(cwd, relativePath), relativePath });
          }
        }),
    );
  });
});
