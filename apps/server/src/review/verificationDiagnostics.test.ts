// @effect-diagnostics nodeBuiltinImport:off - Fixtures build throwaway
// workspaces and read the real ci-changes.cjs with Node builtins.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";

import {
  MAX_VERIFY_DIAGNOSTICS,
  isDocsOrTestOnlyFile,
  normalizeDiagnosticFilePath,
  parseCargoVerifyDiagnostics,
  parseOxlintVerifyDiagnostics,
  parseTypeScriptVerifyDiagnostics,
  parseVitestVerifyDiagnostics,
  resolveAffectedVerificationPlan,
  resolveDirectTypecheckDirs,
  stripTypeScriptSuggestionLines,
  toWorkspaceRelativePosixPath,
} from "./verificationDiagnostics.ts";

const repoRoot = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));

const withTempWorkspace = <A>(files: Record<string, string>, run: (dir: string) => A): A => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ec-verify-diag-"));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const absolute = NodePath.join(dir, ...relative.split("/"));
      NodeFS.mkdirSync(NodePath.dirname(absolute), { recursive: true });
      NodeFS.writeFileSync(absolute, content);
    }
    return run(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

const packageManifest = (name: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ name, ...extra });

const workspaceFixture = (includeCiChanges: boolean): Record<string, string> => ({
  "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n  - "packages/*"\n  - "scripts"\n',
  "apps/server/package.json": packageManifest("ec", {
    scripts: { test: "vp test run", typecheck: "effect-tsgo tsrs --noEmit" },
    dependencies: { "@egresscode/contracts": "workspace:*" },
  }),
  "apps/server/src/foo.ts": "export const foo = 1;\n",
  "apps/server/src/foo.test.ts": "it('foo', () => {});\n",
  "apps/server/src/foo.logic.test.ts": "it('foo logic', () => {});\n",
  "apps/server/src/foo.browser.test.tsx": "it('foo browser', () => {});\n",
  "apps/server/src/bar.ts": "export const bar = 2;\n",
  "packages/contracts/package.json": packageManifest("@egresscode/contracts", {
    scripts: { typecheck: "effect-tsgo tsrs --noEmit" },
  }),
  "packages/contracts/src/a.ts": "export const a = 1;\n",
  "packages/shared/package.json": packageManifest("@egresscode/shared", {
    scripts: { test: "vp test run" },
  }),
  "packages/shared/src/util.ts": "export const util = 1;\n",
  "scripts/package.json": packageManifest("@egresscode/scripts", {
    scripts: { test: "vp test run" },
    devDependencies: { ec: "workspace:*" },
  }),
  ".github/scripts/util.test.cjs": "require('node:test')('x', () => {});\n",
  "docs/notes.md": "# notes\n",
  ...(includeCiChanges
    ? {
        ".github/scripts/ci-changes.cjs": NodeFS.readFileSync(
          NodePath.join(repoRoot, ".github", "scripts", "ci-changes.cjs"),
          "utf8",
        ),
      }
    : {}),
});

const parseInput = (output: string, root = "C:/work/app") => ({
  output,
  workspaceRoot: root,
});

describe("toWorkspaceRelativePosixPath", () => {
  it("normalizes Windows and POSIX absolute paths under the root", () => {
    expect(toWorkspaceRelativePosixPath("C:\\work\\app", String.raw`C:\work\app\src\a.ts`)).toBe(
      "src/a.ts",
    );
    expect(toWorkspaceRelativePosixPath("C:\\work\\app", "C:/work/app/src/a.ts")).toBe("src/a.ts");
    expect(toWorkspaceRelativePosixPath("c:\\work\\app", String.raw`C:\work\app\src\a.ts`)).toBe(
      "src/a.ts",
    );
    expect(toWorkspaceRelativePosixPath("/home/dev/app", "/home/dev/app/src/a.ts")).toBe(
      "src/a.ts",
    );
  });

  it("normalizes relative paths and rejects escapes outside the root", () => {
    expect(toWorkspaceRelativePosixPath("C:\\work\\app", "src\\a.ts")).toBe("src/a.ts");
    expect(toWorkspaceRelativePosixPath("C:\\work\\app", "./src/a.ts")).toBe("src/a.ts");
    expect(toWorkspaceRelativePosixPath("C:\\work\\app", String.raw`C:\work\other\a.ts`)).toBe(
      undefined,
    );
    expect(toWorkspaceRelativePosixPath("C:\\work\\app", "../outside/a.ts")).toBe(undefined);
    expect(toWorkspaceRelativePosixPath("C:\\work\\app", "")).toBe(undefined);
  });

  it("unwraps file:// URIs and keeps absolute posix form for outsiders", () => {
    expect(toWorkspaceRelativePosixPath("C:\\work\\app", "file:///C:/work/app/src/a.ts")).toBe(
      "src/a.ts",
    );
    expect(normalizeDiagnosticFilePath("C:\\work\\app", "file:///C:/other/x.ts")).toBe(
      "c:/other/x.ts",
    );
    expect(normalizeDiagnosticFilePath("C:\\work\\app", String.raw`D:\tools\t.ts`)).toBe(
      "d:/tools/t.ts",
    );
  });
});

describe("parseTypeScriptVerifyDiagnostics", () => {
  it("parses tsc parenthesized and tsgo colon formats with ANSI escapes", () => {
    const result = parseTypeScriptVerifyDiagnostics(
      parseInput(
        [
          "\u001b[31m" +
            String.raw`C:\work\app\src\foo.ts(10,5): error TS2322: Type 'x' is bad.` +
            "\u001b[0m",
          "src/bar.ts(2,9): warning TS6133: 'y' is declared but never used.",
          "src/baz.ts:3:7 - error TS2304: Cannot find name 'z'.",
          "src/qux.ts:1:1: suggestion TS377141: Add a brand.",
          "error TS5023: Unknown compiler option 'nope'.",
          "Found 3 errors in 2 files.",
        ].join("\r\n"),
      ),
    );
    expect(result.diagnostics).toEqual([
      {
        id: expect.any(String),
        source: "typecheck",
        severity: "error",
        file: "",
        code: "TS5023",
        message: "Unknown compiler option 'nope'.",
      },
      {
        id: expect.any(String),
        source: "typecheck",
        severity: "warning",
        file: "src/bar.ts",
        line: 2,
        column: 9,
        code: "TS6133",
        message: "'y' is declared but never used.",
      },
      {
        id: expect.any(String),
        source: "typecheck",
        severity: "error",
        file: "src/baz.ts",
        line: 3,
        column: 7,
        code: "TS2304",
        message: "Cannot find name 'z'.",
      },
      {
        id: expect.any(String),
        source: "typecheck",
        severity: "error",
        file: "src/foo.ts",
        line: 10,
        column: 5,
        code: "TS2322",
        message: "Type 'x' is bad.",
      },
    ]);
    expect(result.errorCount).toBe(3);
    expect(result.warningCount).toBe(1);
    expect(result.outOfScopeErrorCount).toBe(0);
    expect(result.totalDiagnostics).toBe(4);
    expect(result.truncated).toBe(false);
  });

  it("preserves non-ASCII UTF-8 in messages", () => {
    const result = parseTypeScriptVerifyDiagnostics(
      parseInput("src/utf8.ts(1,1): error TS2322: Type '“→” héllo wörld ✗' is not assignable."),
    );
    expect(result.errorCount).toBe(1);
    expect(result.diagnostics[0]!.message).toBe("Type '“→” héllo wörld ✗' is not assignable.");
  });

  it("decodes UTF-16 buffer output", () => {
    const text = "src/a.ts(1,1): error TS2304: Cannot find name 'x'.";
    const result = parseTypeScriptVerifyDiagnostics({
      output: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]),
      workspaceRoot: "C:/work/app",
    });
    expect(result.errorCount).toBe(1);
    expect(result.diagnostics[0]!.file).toBe("src/a.ts");
  });

  it("partitions out-of-scope errors so a clean scoped diff stays green", () => {
    const result = parseTypeScriptVerifyDiagnostics({
      ...parseInput(
        [
          "src/scoped.ts(1,1): error TS2322: mine.",
          "src/other.ts(2,2): error TS2322: pre-existing baseline error.",
          "src/other.ts(3,3): warning TS6133: baseline warning.",
        ].join("\n"),
      ),
      scopedFiles: ["src/scoped.ts"],
    });
    expect(result.errorCount).toBe(1);
    expect(result.warningCount).toBe(0);
    expect(result.outOfScopeErrorCount).toBe(1);
    expect(result.diagnostics.map((d) => d.file)).toEqual(["src/scoped.ts"]);
  });

  it("caps returned diagnostics and reports totals", () => {
    const lines = Array.from(
      { length: MAX_VERIFY_DIAGNOSTICS + 10 },
      (_, index) => `src/many.ts(${index + 1},1): error TS2304: error ${index}.`,
    );
    const result = parseTypeScriptVerifyDiagnostics(parseInput(lines.join("\n")));
    expect(result.diagnostics.length).toBe(MAX_VERIFY_DIAGNOSTICS);
    expect(result.totalDiagnostics).toBe(MAX_VERIFY_DIAGNOSTICS + 10);
    expect(result.errorCount).toBe(MAX_VERIFY_DIAGNOSTICS + 10);
    expect(result.truncated).toBe(true);
  });
});

describe("parseOxlintVerifyDiagnostics", () => {
  it("parses oxlint JSON diagnostics", () => {
    const result = parseOxlintVerifyDiagnostics(
      parseInput(
        JSON.stringify({
          diagnostics: [
            {
              message: "Unexpected console statement.",
              severity: "error",
              code: "eslint(no-console)",
              filename: "src/linted.ts",
              labels: [{ span: { offset: 4, length: 7, line: 2, column: 9 } }],
            },
            {
              message: "Unused variable.",
              severity: "warning",
              code: "eslint(no-unused-vars)",
              filename: "src/linted.ts",
              labels: [{ span: { offset: 0, length: 1, line: 5, column: 1 } }],
            },
          ],
        }),
      ),
    );
    expect(result.diagnostics).toEqual([
      {
        id: expect.any(String),
        source: "lint",
        severity: "error",
        file: "src/linted.ts",
        line: 2,
        column: 9,
        code: "eslint(no-console)",
        message: "Unexpected console statement.",
      },
      {
        id: expect.any(String),
        source: "lint",
        severity: "warning",
        file: "src/linted.ts",
        line: 5,
        column: 1,
        code: "eslint(no-unused-vars)",
        message: "Unused variable.",
      },
    ]);
    expect(result.errorCount).toBe(1);
    expect(result.warningCount).toBe(1);
  });

  it("parses oxlint's fancy text reporter", () => {
    const result = parseOxlintVerifyDiagnostics(
      parseInput(
        [
          "  ⚠ eslint(no-console): Unexpected console statement.",
          "   ╭─[src/fancy.ts:10:5]",
          " 9 │ const a = 1;",
          "   ╰────",
          "  × eccode/no-untranslated-copy: Copy must be wrapped.",
          "   ╭─[src/fancy.ts:20:3]",
          "",
          "  Found 1 warning and 1 error",
        ].join("\n"),
      ),
    );
    expect(result.diagnostics).toEqual([
      {
        id: expect.any(String),
        source: "lint",
        severity: "warning",
        file: "src/fancy.ts",
        line: 10,
        column: 5,
        code: "eslint(no-console)",
        message: "Unexpected console statement.",
      },
      {
        id: expect.any(String),
        source: "lint",
        severity: "error",
        file: "src/fancy.ts",
        line: 20,
        column: 3,
        code: "eccode/no-untranslated-copy",
        message: "Copy must be wrapped.",
      },
    ]);
    expect(result.errorCount).toBe(1);
    expect(result.warningCount).toBe(1);
  });

  it("parses eslint-styled file sections", () => {
    const result = parseOxlintVerifyDiagnostics(
      parseInput(
        [
          "src/styled.ts",
          "  4:11  error  Do not use raw colors.  shadcn/no-raw-colors",
          "  8:1   warning  Missing key prop.  react/jsx-key",
          "",
          "src/clean.ts",
        ].join("\n"),
      ),
    );
    expect(result.diagnostics).toEqual([
      {
        id: expect.any(String),
        source: "lint",
        severity: "error",
        file: "src/styled.ts",
        line: 4,
        column: 11,
        code: "shadcn/no-raw-colors",
        message: "Do not use raw colors.",
      },
      {
        id: expect.any(String),
        source: "lint",
        severity: "warning",
        file: "src/styled.ts",
        line: 8,
        column: 1,
        code: "react/jsx-key",
        message: "Missing key prop.",
      },
    ]);
  });
});

describe("parseVitestVerifyDiagnostics", () => {
  it("parses FAIL blocks with stack locations and assertion text", () => {
    const result = parseVitestVerifyDiagnostics(
      parseInput(
        [
          " FAIL  src/foo.test.ts > suite > does the thing",
          "AssertionError: expected 1 to be 2",
          "",
          " ❯ src/foo.test.ts:15:20",
          " ❯ src/helper.ts:30:10",
          "",
          " FAIL  src/bar.test.ts > other case",
          " ❯ src/bar.test.ts:7:3",
          "",
          " Test Files  1 failed | 2 passed (3)",
        ].join("\n"),
      ),
    );
    expect(result.diagnostics).toEqual([
      {
        id: expect.any(String),
        source: "test",
        severity: "error",
        file: "src/bar.test.ts",
        line: 7,
        column: 3,
        message: "other case",
      },
      {
        id: expect.any(String),
        source: "test",
        severity: "error",
        file: "src/foo.test.ts",
        line: 15,
        column: 20,
        message: "AssertionError: expected 1 to be 2; suite > does the thing",
      },
    ]);
    expect(result.errorCount).toBe(2);
  });

  it("reports unhandled errors without a test file", () => {
    const result = parseVitestVerifyDiagnostics(
      parseInput(["Unhandled Rejection: TypeError: boom"].join("\n")),
    );
    expect(result.errorCount).toBe(1);
    expect(result.diagnostics[0]!.file).toBe("");
    expect(result.diagnostics[0]!.message).toBe("Unhandled Rejection: TypeError: boom");
  });
});

describe("parseCargoVerifyDiagnostics", () => {
  it("parses JSON compiler-message spans", () => {
    const result = parseCargoVerifyDiagnostics(
      parseInput(
        [
          JSON.stringify({ reason: "compiler-artifact" }),
          JSON.stringify({
            reason: "compiler-message",
            message: {
              message: "mismatched types",
              level: "error",
              code: { code: "E0308" },
              spans: [
                {
                  file_name: "src/lib.rs",
                  line_start: 4,
                  column_start: 7,
                  is_primary: true,
                },
                {
                  file_name: "src/other.rs",
                  line_start: 3,
                  column_start: 3,
                  is_primary: false,
                },
              ],
            },
          }),
        ].join("\n"),
      ),
    );
    expect(result.diagnostics).toEqual([
      {
        id: expect.any(String),
        source: "cargo",
        severity: "error",
        file: "src/lib.rs",
        line: 4,
        column: 7,
        code: "E0308",
        message: "mismatched types",
      },
    ]);
    expect(result.errorCount).toBe(1);
  });

  it("parses rustc text output", () => {
    const result = parseCargoVerifyDiagnostics(
      parseInput(
        [
          "error[E0308]: mismatched types",
          "  --> src/main.rs:10:5",
          "   |",
          "warning: unused variable `x`",
          "  --> src/main.rs:3:9",
          "error: could not compile `crate` (lib) due to 1 previous error",
        ].join("\n"),
      ),
    );
    expect(result.diagnostics).toEqual([
      {
        id: expect.any(String),
        source: "cargo",
        severity: "error",
        file: "",
        message: "could not compile `crate` (lib) due to 1 previous error",
      },
      {
        id: expect.any(String),
        source: "cargo",
        severity: "warning",
        file: "src/main.rs",
        line: 3,
        column: 9,
        message: "unused variable `x`",
      },
      {
        id: expect.any(String),
        source: "cargo",
        severity: "error",
        file: "src/main.rs",
        line: 10,
        column: 5,
        code: "E0308",
        message: "mismatched types",
      },
    ]);
    expect(result.errorCount).toBe(2);
    expect(result.warningCount).toBe(1);
  });
});

describe("resolveAffectedVerificationPlan", () => {
  it("resolves affected packages and adjacent tests through ci-changes.cjs", () =>
    withTempWorkspace(workspaceFixture(true), (dir) => {
      const plan = resolveAffectedVerificationPlan(dir, ["apps/server/src/foo.ts"]);
      expect(plan.engine).toBe("ci-changes");
      expect(plan.affectedPackages.map((pkg) => pkg.name)).toEqual(
        expect.arrayContaining(["ec", "@egresscode/scripts"]),
      );
      expect(plan.affectedPackages.map((pkg) => pkg.name)).not.toContain("@egresscode/contracts");
      expect(plan.typecheckDirs).toEqual(plan.affectedPackages.map((pkg) => pkg.dir));
      expect(plan.lintFiles).toEqual(["apps/server/src/foo.ts"]);
      expect(plan.formatFiles).toEqual(["apps/server/src/foo.ts"]);
      expect(plan.vitestFiles).toEqual([
        "apps/server/src/foo.browser.test.tsx",
        "apps/server/src/foo.logic.test.ts",
        "apps/server/src/foo.test.ts",
      ]);
      expect(plan.nodeTestFiles).toEqual([]);
    }));

  it("grows affected packages through workspace dependents", () =>
    withTempWorkspace(workspaceFixture(true), (dir) => {
      const plan = resolveAffectedVerificationPlan(dir, ["packages/contracts/src/a.ts"]);
      expect(plan.affectedPackages.map((pkg) => pkg.name)).toEqual(
        expect.arrayContaining(["@egresscode/contracts", "ec", "@egresscode/scripts"]),
      );
      expect(plan.affectedPackages.map((pkg) => pkg.name)).not.toContain("@egresscode/shared");
      expect(plan.vitestFiles).toEqual([]);
    }));

  it("marks inert files as affecting nothing and manifests as everything", () =>
    withTempWorkspace(workspaceFixture(true), (dir) => {
      const inert = resolveAffectedVerificationPlan(dir, ["docs/notes.md"]);
      expect(inert.affectedPackages).toEqual([]);

      const manifest = resolveAffectedVerificationPlan(dir, ["package.json"]);
      expect(manifest.affectedPackages.length).toBe(4);
    }));

  it("routes .github/scripts tests to nodeTestFiles", () =>
    withTempWorkspace(workspaceFixture(true), (dir) => {
      const plan = resolveAffectedVerificationPlan(dir, [".github/scripts/util.test.cjs"]);
      expect(plan.nodeTestFiles).toEqual([".github/scripts/util.test.cjs"]);
      expect(plan.vitestFiles).toEqual([]);
    }));

  it("excludes deleted files from lint and format but keeps them in scope", () =>
    withTempWorkspace(workspaceFixture(true), (dir) => {
      const plan = resolveAffectedVerificationPlan(dir, [
        "apps/server/src/foo.ts",
        "apps/server/src/deleted.ts",
      ]);
      expect(plan.files).toEqual(["apps/server/src/deleted.ts", "apps/server/src/foo.ts"]);
      expect(plan.lintFiles).toEqual(["apps/server/src/foo.ts"]);
      expect(plan.formatFiles).toEqual(["apps/server/src/foo.ts"]);
    }));

  it("falls back to generic workspace discovery without ci-changes.cjs", () =>
    withTempWorkspace(workspaceFixture(false), (dir) => {
      const plan = resolveAffectedVerificationPlan(dir, ["apps/server/src/foo.ts"]);
      expect(plan.engine).toBe("fallback");
      expect(plan.affectedPackages.map((pkg) => pkg.name)).toEqual(["@egresscode/scripts", "ec"]);
      expect(plan.vitestFiles).toEqual([
        "apps/server/src/foo.browser.test.tsx",
        "apps/server/src/foo.logic.test.ts",
        "apps/server/src/foo.test.ts",
      ]);
    }));

  it("treats unknown files as affecting every package in fallback mode", () =>
    withTempWorkspace(workspaceFixture(false), (dir) => {
      const plan = resolveAffectedVerificationPlan(dir, ["mystery.bin"]);
      expect(plan.engine).toBe("fallback");
      expect(plan.affectedPackages.length).toBe(4);
    }));
});

describe("resolveDirectTypecheckDirs", () => {
  it("resolves only the direct owning package without reverse-dependent fan-out", () => {
    for (const includeCiChanges of [true, false]) {
      withTempWorkspace(workspaceFixture(includeCiChanges), (dir) => {
        expect(resolveDirectTypecheckDirs(dir, ["apps/server/src/foo.test.ts"])).toEqual([
          "apps/server",
        ]);
        expect(resolveDirectTypecheckDirs(dir, ["packages/contracts/src/a.ts"])).toEqual([
          "packages/contracts",
        ]);
        // resolveAffectedVerificationPlan remains intact with reverse-dependent fan-out for verifyDiff.
        const diffPlan = resolveAffectedVerificationPlan(dir, ["apps/server/src/foo.test.ts"]);
        expect(diffPlan.affectedPackages.map((pkg) => pkg.name)).toEqual(
          expect.arrayContaining(["ec", "@egresscode/scripts"]),
        );
      });
    }
  });

  it("normalizes relative, absolute, and Windows backslash paths across multiple packages", () =>
    withTempWorkspace(workspaceFixture(false), (dir) => {
      const absContracts = NodePath.join(dir, "packages", "contracts", "src", "a.ts");
      expect(
        resolveDirectTypecheckDirs(dir, [
          "apps\\server\\src\\foo.test.ts",
          absContracts,
          "./apps/server/src/bar.ts",
        ]),
      ).toEqual(["apps/server", "packages/contracts"]);
    }));

  it("returns empty for inert non-TS files and root '.' for single-package TS files", () => {
    withTempWorkspace(workspaceFixture(true), (dir) => {
      expect(
        resolveDirectTypecheckDirs(dir, [
          "docs/notes.md",
          "README.md",
          "apps/server/README.md",
          ".agents/lessons.md",
        ]),
      ).toEqual([]);
      expect(resolveDirectTypecheckDirs(dir, ["docs/notes.md", "apps/server/src/foo.ts"])).toEqual([
        "apps/server",
      ]);
    });

    withTempWorkspace(
      {
        "package.json": packageManifest("single-pkg", { scripts: { typecheck: "tsc --noEmit" } }),
        "src/index.ts": "export const x = 1;\n",
        "README.md": "# single\n",
      },
      (dir) => {
        expect(resolveDirectTypecheckDirs(dir, ["src/index.ts"])).toEqual(["."]);
        expect(resolveDirectTypecheckDirs(dir, ["README.md"])).toEqual([]);
      },
    );
  });
});

describe("stripTypeScriptSuggestionLines", () => {
  it("strips paren, colon, fileless, and ANSI-colored TS suggestion lines while keeping errors, warnings, and messages", () => {
    const input = [
      "\u001b[31msrc/err.ts(1,2): error TS2322: bad type\u001b[0m",
      "\u001b[90msrc/a.ts(3,4): suggestion TS377141: Add a brand. effect(schemaClassMissingBrand)\u001b[0m",
      "src/b.ts:5:6: suggestion TS377141: Add a brand.",
      "src/c.ts:7:8 - suggestion TS6133: Unused.",
      "  suggestion TS7006: Parameter implicitly has an any type.",
      "src/warn.ts(9,1): warning TS6133: unused var",
      "src/msg.ts:10:1: message TS2345: extra detail",
    ].join("\r\n");

    expect(stripTypeScriptSuggestionLines(input)).toBe(
      [
        "\u001b[31msrc/err.ts(1,2): error TS2322: bad type\u001b[0m",
        "src/warn.ts(9,1): warning TS6133: unused var",
        "src/msg.ts:10:1: message TS2345: extra detail",
      ].join("\n"),
    );

    const parsed = parseTypeScriptVerifyDiagnostics(parseInput(input));
    expect(parsed.diagnostics.map((diag) => [diag.file, diag.severity, diag.code])).toEqual([
      ["src/err.ts", "error", "TS2322"],
      ["src/msg.ts", "info", "TS2345"],
      ["src/warn.ts", "warning", "TS6133"],
    ]);
    expect(parsed.errorCount).toBe(1);
    expect(parsed.warningCount).toBe(1);
    expect(parsed.totalDiagnostics).toBe(3);

    const clean = "src/ok.ts(1,1): error TS2322: keep\r\nline 2";
    expect(stripTypeScriptSuggestionLines(clean)).toBe(clean);
  });
});

describe("isDocsOrTestOnlyFile", () => {
  it("matches only markdown docs and test/spec files", () => {
    expect(isDocsOrTestOnlyFile("docs/guide.md")).toBe(true);
    expect(isDocsOrTestOnlyFile("apps/server/README.mdx")).toBe(true);
    expect(isDocsOrTestOnlyFile("apps/server/src/foo.test.ts")).toBe(true);
    expect(isDocsOrTestOnlyFile("apps/web/src/foo.browser.test.tsx")).toBe(true);
    expect(isDocsOrTestOnlyFile("apps/server/src/foo.logic.test.ts")).toBe(true);
    expect(isDocsOrTestOnlyFile("apps/server/src/foo.spec.ts")).toBe(true);
    expect(isDocsOrTestOnlyFile(".github/scripts/util.test.cjs")).toBe(true);

    expect(isDocsOrTestOnlyFile("apps/server/src/foo.ts")).toBe(false);
    expect(isDocsOrTestOnlyFile("apps/server/src/foo.testkit.ts")).toBe(false);
    expect(isDocsOrTestOnlyFile("apps/server/package.json")).toBe(false);
    expect(isDocsOrTestOnlyFile("apps/server/tsconfig.json")).toBe(false);
    expect(isDocsOrTestOnlyFile("apps/server/src/review/")).toBe(false);
    expect(isDocsOrTestOnlyFile("native/crate/src/lib.rs")).toBe(false);
    expect(isDocsOrTestOnlyFile("mystery.bin")).toBe(false);
  });
});
