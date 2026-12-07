// @effect-diagnostics nodeBuiltinImport:off - creating test symlinks
import * as NodeFS from "node:fs";

import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  makeWorkspaceSymbolGraph,
  parseCargoDiagnostics,
  parseTypeScriptDiagnostics,
  readWorkspaceSymbolSource,
} from "./symbolsAndDiagnostics.ts";

it("parses effect-tsgo locations, severities, and codes", () => {
  const output = [
    String.raw`C:\work\package\src\foo.ts(2,9): error TS2322: Type 'string' is not assignable to type 'number'.`,
    "src/bar.ts(10,8): suggestion TS377141: Add a brand. effect(schemaClassMissingBrand)",
    "error TS18003: No inputs were found in config file.",
    "  Extra context for the previous diagnostic.",
  ].join("\r\n");
  expect(parseTypeScriptDiagnostics(output)).toEqual([
    {
      file: String.raw`C:\work\package\src\foo.ts`,
      line: 2,
      column: 9,
      severity: "error",
      code: "TS2322",
      message: "Type 'string' is not assignable to type 'number'.",
    },
    {
      file: "src/bar.ts",
      line: 10,
      column: 8,
      severity: "suggestion",
      code: "TS377141",
      message: "Add a brand. effect(schemaClassMissingBrand)",
    },
  ]);
});

it("parses Cargo's primary diagnostic spans and skips other events", () => {
  const output = [
    JSON.stringify({ reason: "compiler-artifact" }),
    JSON.stringify({
      reason: "compiler-message",
      message: {
        message: "mismatched types",
        level: "error",
        code: { code: "E0308" },
        spans: [
          { file_name: "src/lib.rs", line_start: 4, column_start: 7, is_primary: true },
          { file_name: "src/lib.rs", line_start: 3, column_start: 3, is_primary: false },
        ],
      },
    }),
    JSON.stringify({
      reason: "compiler-message",
      message: {
        message: "unused variable",
        level: "warning",
        code: null,
        spans: [{ file_name: "src/lib.rs", line_start: 10, column_start: 7, is_primary: true }],
      },
    }),
    '{"reason":',
  ].join("\n");
  expect(parseCargoDiagnostics(output)).toEqual([
    {
      file: "src/lib.rs",
      line: 4,
      column: 7,
      severity: "error",
      code: "E0308",
      message: "mismatched types",
    },
    { file: "src/lib.rs", line: 10, column: 7, severity: "warning", message: "unused variable" },
  ]);
});

it.effect("readWorkspaceSymbolSource enforces regular-file, size, and root containment", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs
        .makeTempDirectoryScoped({ prefix: "ec-ws-sym-read-" })
        .pipe(Effect.flatMap(fs.realPath));
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-sym-out-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "src", "dir.ts"), { recursive: true });
      yield* fs.writeFileString(path.join(workspaceRoot, "src", "ok.ts"), "export const ok = 1;\n");
      yield* fs.writeFileString(
        path.join(workspaceRoot, "src", "oversized.ts"),
        "a".repeat(513 * 1024),
      );
      yield* fs.writeFileString(path.join(outsideRoot, "secret.ts"), "export const secret = 1;\n");

      expect(yield* readWorkspaceSymbolSource(workspaceRoot, "src/ok.ts")).toBe(
        "export const ok = 1;\n",
      );
      expect(yield* readWorkspaceSymbolSource(workspaceRoot, "src/dir.ts")).toBeUndefined();
      expect(yield* readWorkspaceSymbolSource(workspaceRoot, "src/oversized.ts")).toBeUndefined();
      expect(yield* readWorkspaceSymbolSource(workspaceRoot, "../secret.ts")).toBeUndefined();

      const canSymlink = yield* Effect.promise(async () => {
        try {
          await NodeFS.promises.symlink(
            path.join(outsideRoot, "secret.ts"),
            path.join(workspaceRoot, "src", "escape.ts"),
            "file",
          );
          return true;
        } catch {
          return false;
        }
      });
      if (canSymlink) {
        expect(yield* readWorkspaceSymbolSource(workspaceRoot, "src/escape.ts")).toBeUndefined();
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("makeWorkspaceSymbolGraph skips directory collisions and resolves candidate order", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs
        .makeTempDirectoryScoped({ prefix: "ec-ws-sym-graph-" })
        .pipe(Effect.flatMap(fs.realPath));
      yield* fs.makeDirectory(path.join(workspaceRoot, "src", "target.ts"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "src", "target.js"),
        "export const fromJs = 1;\n",
      );
      yield* fs.writeFileString(
        path.join(workspaceRoot, "src", "caller.ts"),
        'import { fromJs } from "./target";\n',
      );
      const graph = yield* makeWorkspaceSymbolGraph(workspaceRoot, [], (_lang, source) => source);
      const resolved = yield* graph.resolveBinding(
        "src/caller.ts",
        "typescript",
        {
          kind: "import",
          source: "./target",
          imported: "fromJs",
          local: "fromJs",
          offset: 0,
          importedOffset: 9,
        },
        "fromJs",
      );
      expect(resolved).toEqual({ file: "src/target.js", name: "fromJs" });

      const aliasDirectory = path.join(workspaceRoot, "virtual-src");
      const canonicalDirectory = path.join(workspaceRoot, "src");
      const aliasFs = FileSystem.make({
        ...fs,
        realPath: (target) =>
          fs.realPath(
            target === aliasDirectory || target.startsWith(aliasDirectory + path.sep)
              ? canonicalDirectory + target.slice(aliasDirectory.length)
              : target,
          ),
      });
      const fromAlias = yield* Effect.gen(function* () {
        const aliasGraph = yield* makeWorkspaceSymbolGraph(
          workspaceRoot,
          [],
          (_lang, text) => text,
        );
        return yield* aliasGraph.resolveBinding(
          "virtual-src/caller.ts",
          "typescript",
          {
            kind: "import",
            source: "./target",
            imported: "fromJs",
            local: "fromJs",
            offset: 0,
            importedOffset: 9,
          },
          "fromJs",
        );
      }).pipe(Effect.provideService(FileSystem.FileSystem, aliasFs));
      expect(fromAlias).toEqual(resolved);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
