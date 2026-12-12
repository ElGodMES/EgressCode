// @effect-diagnostics nodeBuiltinImport:off - Temp directory fixture exercises realpathSync.native.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";

import {
  resolveNativePathIdentity,
  sanitizeToolArguments,
  sanitizeWinPath,
  type McpSanitizerRootContext,
} from "./McpArgumentSanitizer.ts";
import { MAX_READ_LINES } from "./toolkits/workspace/limits.ts";

describe("sanitizeWinPath", () => {
  it("normalizes double-escaped backslashes, mixed separators, and drive casing", () => {
    expect(sanitizeWinPath("C:\\\\Repo\\\\src\\\\file.ts")).toBe("C:\\Repo\\src\\file.ts");
    expect(sanitizeWinPath("c:/Repo/src\\file.ts")).toBe("C:\\Repo\\src\\file.ts");
    expect(sanitizeWinPath("c:/")).toBe("C:\\");
    expect(sanitizeWinPath("c:\\")).toBe("C:\\");
    expect(sanitizeWinPath("c:")).toBe("C:");
    expect(sanitizeWinPath("/C:/Repo/subdir/")).toBe("C:\\Repo\\subdir");
    expect(sanitizeWinPath("C:\\Repo\\a\\..\\b\\.")).toBe("C:\\Repo\\b");
  });

  it("strips matching wrapping quotes when non-empty inside and preserves internal spaces", () => {
    expect(sanitizeWinPath('"C:\\Repo\\My Dir\\file.ts"')).toBe("C:\\Repo\\My Dir\\file.ts");
    expect(sanitizeWinPath("'C:\\Repo\\My Dir\\'")).toBe("C:\\Repo\\My Dir");
    expect(sanitizeWinPath('  "C:\\\\Repo\\\\dir\\\\"  ')).toBe("C:\\Repo\\dir");
    expect(sanitizeWinPath('""')).toBe('""');
    expect(sanitizeWinPath("''")).toBe("''");
    expect(sanitizeWinPath("")).toBe("");
  });

  it("strips extended-length Windows prefixes for drive and UNC paths", () => {
    expect(sanitizeWinPath("\\\\?\\C:\\Repo\\subdir")).toBe("C:\\Repo\\subdir");
    expect(sanitizeWinPath("//?/C:/Repo/subdir/")).toBe("C:\\Repo\\subdir");
    expect(sanitizeWinPath("\\\\\\\\?\\\\C:\\\\Repo")).toBe("C:\\Repo");
    expect(sanitizeWinPath("\\\\?\\UNC\\server\\share\\dir")).toBe("\\\\server\\share\\dir");
    expect(sanitizeWinPath("//?/UNC/server/share/dir/")).toBe("\\\\server\\share\\dir");
    expect(sanitizeWinPath("//?/unc/server/share")).toBe("\\\\server\\share");
  });

  it("preserves UNC leading double-backslash and strips trailing backslashes", () => {
    expect(sanitizeWinPath("\\\\server\\share")).toBe("\\\\server\\share");
    expect(sanitizeWinPath("\\\\server\\share\\")).toBe("\\\\server\\share");
    expect(sanitizeWinPath("\\\\\\\\server\\\\share\\\\dir\\\\")).toBe("\\\\server\\share\\dir");
    expect(sanitizeWinPath("//server/share/dir/")).toBe("\\\\server\\share\\dir");
    expect(sanitizeWinPath("///server///share//dir")).toBe("\\\\server\\share\\dir");
  });

  it("converts MSYS drive prefixes to Windows drives", () => {
    expect(sanitizeWinPath("/c/Repo/subdir")).toBe("C:\\Repo\\subdir");
    expect(sanitizeWinPath("/c/")).toBe("C:\\");
    expect(sanitizeWinPath("/c")).toBe("C:\\");
  });
});

describe("resolveNativePathIdentity", () => {
  it("resolves an existing directory without extended-length prefix", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ec-sanitizer-"));
    try {
      const resolved = resolveNativePathIdentity(dir);
      expect(resolved).toBeDefined();
      expect(resolved?.startsWith("\\\\?\\")).toBe(false);
      expect(
        resolveNativePathIdentity(NodePath.join(dir, "definitely-missing-entry")),
      ).toBeUndefined();
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sanitizeToolArguments", () => {
  const winContext: McpSanitizerRootContext = {
    defaultRoot: "C:\\Github\\EgressCode",
    allowedRoots: ["C:\\Github\\EgressCode"],
    platform: "win32",
  };

  it("canonicalizes Windows root casing, quotes, and slashes while preserving POSIX paths on POSIX hosts", () => {
    const winRes = sanitizeToolArguments(
      "ec_ws_map",
      { root: ' "c://github//egresscode//" ' },
      winContext,
    );
    expect(winRes.args).toEqual({ root: "C:\\Github\\EgressCode" });
    expect(winRes.coercions).toContain("root_casing_canonicalized");

    const posixRes = sanitizeToolArguments(
      "ec_ws_map",
      { root: "/Users/alice/repo" },
      { allowedRoots: ["/Users/alice/repo"], platform: "linux" },
    );
    expect(posixRes.args).toEqual({ root: "/Users/alice/repo" });
    expect(posixRes.coercions).toEqual([]);

    const posixMsysWithoutWinRoot = sanitizeToolArguments(
      "ec_ws_map",
      { root: "/c/repo" },
      { allowedRoots: ["/c/repo"], platform: "linux" },
    );
    expect(posixMsysWithoutWinRoot.args).toEqual({ root: "/c/repo" });

    const posixMsysWithWinRoot = sanitizeToolArguments(
      "ec_ws_map",
      { root: "/c/github/egresscode" },
      { allowedRoots: ["C:\\Github\\EgressCode"], platform: "linux" },
    );
    expect(posixMsysWithWinRoot.args).toEqual({ root: "C:\\Github\\EgressCode" });

    const winPosixFixture = sanitizeToolArguments(
      "ec_ws_map",
      { root: "/Users/alice/repo/sub" },
      { allowedRoots: ["/Users/alice/repo"], platform: "win32" },
    );
    expect(winPosixFixture.args).toEqual({ root: "/Users/alice/repo", path: "sub" });
  });

  it("matches mapped-drive and UNC aliases via native identity in both directions and substitutes canonical casing", () => {
    const mappedToUnc = sanitizeToolArguments(
      "ec_ws_map",
      { root: "\\\\fileserver\\share\\repo\\apps\\server" },
      {
        allowedRoots: ["Z:\\Repo"],
        nativeIdentityByAllowedRoot: new Map([["Z:\\Repo", "\\\\FileServer\\Share\\Repo"]]),
        resolveNativeIdentity: (candidate) =>
          candidate.toLowerCase().startsWith("\\\\fileserver\\share\\repo") ? candidate : undefined,
        platform: "win32",
      },
    );
    expect(mappedToUnc.args).toEqual({ root: "Z:\\Repo", path: "apps/server" });
    expect(mappedToUnc.coercions).toContain("root_alias_canonicalized");
    expect(mappedToUnc.coercions).toContain("root_subpath_split");

    const uncToMapped = sanitizeToolArguments(
      "ec_ws_map",
      { root: "z:/repo/apps/web" },
      {
        allowedRoots: ["\\\\FileServer\\Share\\Repo"],
        nativeIdentityByAllowedRoot: new Map([
          ["\\\\FileServer\\Share\\Repo", "\\\\FileServer\\Share\\Repo"],
        ]),
        resolveNativeIdentity: (candidate) => {
          if (candidate.toLowerCase() === "z:\\repo") return "\\\\FileServer\\Share\\Repo";
          return undefined;
        },
        platform: "win32",
      },
    );
    expect(uncToMapped.args).toEqual({ root: "\\\\FileServer\\Share\\Repo", path: "apps/web" });
    expect(uncToMapped.coercions).toContain("root_alias_canonicalized");
    expect(uncToMapped.coercions).toContain("root_subpath_split");
  });

  it("enforces strict separator boundaries and selects the longest nested allowed root", () => {
    const siblingDrive = sanitizeToolArguments(
      "ec_ws_map",
      { root: "C:\\Github\\EgressCode2" },
      winContext,
    );
    expect(siblingDrive.args).toEqual({ root: "C:\\Github\\EgressCode2" });
    expect(siblingDrive.coercions).toEqual([]);

    const siblingUnc = sanitizeToolArguments(
      "ec_ws_map",
      { root: "\\\\server\\share2\\dir" },
      { allowedRoots: ["\\\\server\\share"], platform: "win32" },
    );
    expect(siblingUnc.args).toEqual({ root: "\\\\server\\share2\\dir" });
    expect(siblingUnc.coercions).toEqual([]);

    const nestedContext: McpSanitizerRootContext = {
      allowedRoots: ["C:\\Repo", "C:\\Repo\\packages\\app"],
      platform: "win32",
    };
    const inner = sanitizeToolArguments(
      "ec_ws_map",
      { root: "c:/repo/packages/app/src" },
      nestedContext,
    );
    expect(inner.args).toEqual({ root: "C:\\Repo\\packages\\app", path: "src" });

    const siblingOfInner = sanitizeToolArguments(
      "ec_ws_map",
      { root: "C:\\Repo\\packages\\app2\\src" },
      nestedContext,
    );
    expect(siblingOfInner.args).toEqual({ root: "C:\\Repo", path: "packages/app2/src" });
  });

  it("rejects escaping .. traversals without collapsing them into allowed roots", () => {
    const escapeOther = sanitizeToolArguments(
      "ec_ws_map",
      { root: "C:\\Github\\EgressCode\\..\\Other" },
      winContext,
    );
    expect(escapeOther.args).not.toEqual({ root: "C:\\Github\\EgressCode" });
    expect(escapeOther.coercions).not.toContain("root_casing_canonicalized");

    const escapeBounceBack = sanitizeToolArguments(
      "ec_ws_map",
      { root: "C:\\Github\\EgressCode\\..\\EgressCode" },
      winContext,
    );
    expect(escapeBounceBack.args.root).not.toBe("C:\\Github\\EgressCode");
    expect(escapeBounceBack.coercions).not.toContain("root_casing_canonicalized");

    const outsideBounceIn = sanitizeToolArguments(
      "ec_ws_map",
      { root: "C:\\Github\\Other\\..\\EgressCode" },
      winContext,
    );
    expect(outsideBounceIn.args.root).not.toBe("C:\\Github\\EgressCode");

    const readEscape = sanitizeToolArguments(
      "ec_ws_read",
      { path: "C:\\Github\\EgressCode\\..\\EgressCode\\secret.txt" },
      winContext,
    );
    expect(readEscape.args.root).toBeUndefined();
    expect(readEscape.coercions).not.toContain("root_inferred_from_abs_path");

    const safeInternalDotDot = sanitizeToolArguments(
      "ec_ws_map",
      { root: "C:\\Github\\EgressCode\\apps\\server\\..\\web" },
      winContext,
    );
    expect(safeInternalDotDot.args).toEqual({ root: "C:\\Github\\EgressCode", path: "apps/web" });
  });

  it("auto-splits root subpaths cleanly and never clobbers conflicting absolute paths", () => {
    const dirRootNoPath = sanitizeToolArguments(
      "ec_ws_search",
      { root: "C:\\Github\\EgressCode\\apps\\server", query: "foo" },
      winContext,
    );
    expect(dirRootNoPath.args).toEqual({
      root: "C:\\Github\\EgressCode",
      path: "apps/server",
      query: "foo",
    });
    expect(dirRootNoPath.coercions).toContain("root_subpath_split");

    const fileRootNoPath = sanitizeToolArguments(
      "ec_ws_read",
      { root: "C:\\Github\\EgressCode\\subdir\\file.rs" },
      winContext,
    );
    expect(fileRootNoPath.args).toEqual({
      root: "C:\\Github\\EgressCode",
      path: "subdir/file.rs",
    });

    const joinRelPath = sanitizeToolArguments(
      "ec_ws_read",
      { root: "C:\\Github\\EgressCode\\subdir", path: "file.rs" },
      winContext,
    );
    expect(joinRelPath.args).toEqual({
      root: "C:\\Github\\EgressCode",
      path: "subdir/file.rs",
    });

    const avoidDoublePrefix = sanitizeToolArguments(
      "ec_ws_read",
      { root: "C:\\Github\\EgressCode\\subdir", path: "subdir/file.rs" },
      winContext,
    );
    expect(avoidDoublePrefix.args).toEqual({
      root: "C:\\Github\\EgressCode",
      path: "subdir/file.rs",
    });

    const dotPath = sanitizeToolArguments(
      "ec_ws_map",
      { root: "C:\\Github\\EgressCode\\subdir", path: "." },
      winContext,
    );
    expect(dotPath.args).toEqual({
      root: "C:\\Github\\EgressCode",
      path: "subdir",
    });

    const conflictingOutside = sanitizeToolArguments(
      "ec_ws_read",
      { root: "C:\\Github\\EgressCode\\subdir", path: "C:\\Other\\secret.txt" },
      winContext,
    );
    expect(conflictingOutside.args.path).toBe("C:\\Other\\secret.txt");

    const conflictingSiblingInRoot = sanitizeToolArguments(
      "ec_ws_read",
      { root: "C:\\Github\\EgressCode\\subdir", path: "C:\\Github\\EgressCode\\other\\file.rs" },
      winContext,
    );
    expect(conflictingSiblingInRoot.args.root).toBe("C:\\Github\\EgressCode\\subdir");
    expect(conflictingSiblingInRoot.args.path).toBe("C:\\Github\\EgressCode\\other\\file.rs");

    const readsSubpathSplit = sanitizeToolArguments(
      "ec_ws_read",
      {
        root: "C:\\Github\\EgressCode\\subdir",
        reads: [{ path: "a.ts" }, { path: "subdir/b.ts" }],
      },
      winContext,
    );
    expect(readsSubpathSplit.args).toEqual({
      root: "C:\\Github\\EgressCode",
      reads: [{ path: "subdir/a.ts" }, { path: "subdir/b.ts" }],
    });
  });

  it("preserves literal saved ec_diff paths on Windows", () => {
    const args = {
      receiptId: "rcpt_saved",
      paths: [
        " ",
        "other.txt ",
        "line1\nline2.txt",
        "a\rb.txt",
        ".agents\\notes.txt",
        '"quoted.txt"',
      ],
    };
    expect(sanitizeToolArguments("ec_diff", args, winContext)).toEqual({
      args,
      coercions: [],
    });
  });

  it("does not rebase saved ec_diff paths against a supplied root", () => {
    const args = {
      receiptId: "rcpt_saved",
      root: "C:\\Github\\EgressCode\\apps\\server",
      paths: ["other.txt "],
    };
    expect(sanitizeToolArguments("ec_diff", args, winContext)).toEqual({
      args,
      coercions: [],
    });
  });

  it("coerces a numeric ec_ws_map cursor to a string", () => {
    expect(sanitizeToolArguments("ec_ws_map", { cursor: 220 }, winContext)).toEqual({
      args: { cursor: "220" },
      coercions: ["cursor_number_to_string"],
    });
  });

  it("coerces a saved ec_diff numeric cursor without changing literal paths", () => {
    const args = { receiptId: "rcpt_saved", cursor: 0, paths: [" "] };
    expect(sanitizeToolArguments("ec_diff", args, winContext)).toEqual({
      args: { ...args, cursor: "0" },
      coercions: ["cursor_number_to_string"],
    });
  });

  it("handles subpath roots across ec_diff, ec_lesson_*, ec_checklist, ec_verify*, and ec_build_hint", () => {
    const diffNoPaths = sanitizeToolArguments(
      "ec_diff",
      { root: "C:\\Github\\EgressCode\\apps\\server" },
      winContext,
    );
    expect(diffNoPaths.args).toEqual({
      root: "C:\\Github\\EgressCode",
      paths: ["apps/server"],
    });

    const diffWithPaths = sanitizeToolArguments(
      "ec_diff",
      {
        root: "C:\\Github\\EgressCode\\apps\\server",
        paths: ["src\\main.ts", "apps/server/package.json"],
      },
      winContext,
    );
    expect(diffWithPaths.args).toEqual({
      root: "C:\\Github\\EgressCode",
      paths: ["apps/server/src/main.ts", "apps/server/package.json"],
    });

    const lessonSubpath = sanitizeToolArguments(
      "ec_lesson_read",
      { root: "C:\\Github\\EgressCode\\apps\\server", paths: ["src\\main.ts"] },
      winContext,
    );
    expect(lessonSubpath.args).toEqual({
      root: "C:\\Github\\EgressCode\\apps\\server",
      paths: ["src\\main.ts"],
    });

    const checklist = sanitizeToolArguments(
      "ec_checklist",
      {
        action: "set",
        root: "c:/github/egresscode/apps/server",
        files: ["src\\a.ts"],
        items: [
          {
            text: "Item 1",
            root: "c:/github/egresscode/apps/web",
            files: ["src\\b.tsx"],
          },
        ],
      },
      winContext,
    );
    expect(checklist.args).toEqual({
      action: "set",
      root: "C:\\Github\\EgressCode",
      files: ["apps/server/src/a.ts"],
      items: [
        {
          text: "Item 1",
          root: "C:\\Github\\EgressCode",
          files: ["apps/web/src/b.tsx"],
        },
      ],
    });

    const verifyCwd = sanitizeToolArguments(
      "ec_verify",
      { mode: "typecheck", cwd: "c:/github/egresscode/apps/server", cursor: 10 },
      winContext,
    );
    expect(verifyCwd.args).toEqual({
      mode: "typecheck",
      cwd: "C:\\Github\\EgressCode\\apps\\server",
      cursor: "10",
    });

    const verifyDiffCwdAlias = sanitizeToolArguments(
      "ec_verify_diff",
      { cwd: "\\\\fileserver\\share\\repo\\apps\\server" },
      {
        allowedRoots: ["Z:\\Repo"],
        nativeIdentityByAllowedRoot: new Map([["Z:\\Repo", "\\\\FileServer\\Share\\Repo"]]),
        platform: "win32",
      },
    );
    expect(verifyDiffCwdAlias.args).toEqual({
      cwd: "Z:\\Repo\\apps\\server",
    });
    expect(verifyDiffCwdAlias.coercions).toContain("root_alias_canonicalized");

    const buildHint = sanitizeToolArguments(
      "ec_build_hint",
      { path: "c:/github/egresscode/apps/server", files: ["src\\main.ts"] },
      winContext,
    );
    expect(buildHint.args).toEqual({
      path: "C:\\Github\\EgressCode\\apps\\server",
      files: ["src/main.ts"],
    });
  });

  it("infers root from absolute path or homogeneous reads[] on ec_ws_read and preserves spill paths", () => {
    const singleAbs = sanitizeToolArguments(
      "ec_ws_read",
      { path: "c:/github/egresscode/apps/server/src/main.ts" },
      winContext,
    );
    expect(singleAbs.args).toEqual({
      root: "C:\\Github\\EgressCode",
      path: "apps/server/src/main.ts",
    });
    expect(singleAbs.coercions).toContain("root_inferred_from_abs_path");

    const homogeneousReads = sanitizeToolArguments(
      "ec_ws_read",
      {
        root: "   ",
        reads: [
          { path: "C:\\\\Github\\\\EgressCode\\\\a.ts", start_line: 1 },
          { path: "c:/github/egresscode/b.ts", start_line: 5 },
        ],
      },
      winContext,
    );
    expect(homogeneousReads.args).toEqual({
      root: "C:\\Github\\EgressCode",
      reads: [
        { path: "a.ts", start_line: 1 },
        { path: "b.ts", start_line: 5 },
      ],
    });
    expect(homogeneousReads.coercions).toContain("root_inferred_from_abs_path");

    const heterogeneousReads = sanitizeToolArguments(
      "ec_ws_read",
      {
        reads: [{ path: "C:\\RepoA\\a.ts" }, { path: "C:\\RepoB\\b.ts" }],
      },
      { allowedRoots: ["C:\\RepoA", "C:\\RepoB"], platform: "win32" },
    );
    expect(heterogeneousReads.args).toEqual({
      reads: [{ path: "C:\\RepoA\\a.ts" }, { path: "C:\\RepoB\\b.ts" }],
    });
    expect(heterogeneousReads.coercions).not.toContain("root_inferred_from_abs_path");

    const spillPath =
      "C:\\Users\\alice\\.ec\\userdata\\providers\\antigravity\\profile\\antigravity-acp\\brain\\conv-1\\.system_generated\\steps\\step-1\\output.txt";
    const spillRead = sanitizeToolArguments(
      "ec_ws_read",
      { path: `"${spillPath.replaceAll("\\", "\\\\")}"` },
      {
        ...winContext,
        isAllowedSpillReadPath: (candidate) => candidate.endsWith("\\output.txt"),
      },
    );
    expect(spillRead.args).toEqual({ path: spillPath });
    expect(spillRead.coercions).toEqual(["path_normalized"]);

    const replaceAbsNoRoot = sanitizeToolArguments(
      "ec_ws_replace",
      { path: "C:\\Github\\EgressCode\\src\\a.ts", line: 1, old: "a", new: "b" },
      winContext,
    );
    expect(replaceAbsNoRoot.args.root).toBeUndefined();
    expect(replaceAbsNoRoot.coercions).not.toContain("root_inferred_from_abs_path");
  });

  it("infers an additional root from an absolute path on read-only search, map, and symbols", () => {
    const multiRoot: McpSanitizerRootContext = {
      defaultRoot: "C:\\Github\\EgressCode",
      allowedRoots: ["C:\\Github\\EgressCode", "Z:\\HWSCH\\Web"],
      platform: "win32",
    };
    for (const toolName of ["ec_ws_search", "ec_ws_map", "ec_ws_symbols"]) {
      const inside = sanitizeToolArguments(
        toolName,
        { query: "needle", path: "z:/hwsch/web/logs" },
        multiRoot,
      );
      expect(inside.args).toEqual({ query: "needle", root: "Z:\\HWSCH\\Web", path: "logs" });
      expect(inside.coercions).toContain("root_inferred_from_abs_path");

      const wholeRoot = sanitizeToolArguments(toolName, { path: "Z:\\HWSCH\\Web" }, multiRoot);
      expect(wholeRoot.args).toEqual({ root: "Z:\\HWSCH\\Web", path: "." });

      for (const outside of [
        "Z:\\HWSCH\\Web2\\logs",
        "Z:\\HWSCH\\Web\\..\\Secrets",
        "Z:\\HWSCH",
        "D:\\Other\\logs",
      ]) {
        const rejected = sanitizeToolArguments(toolName, { path: outside }, multiRoot);
        expect(rejected.args.root, outside).toBeUndefined();
        expect(rejected.coercions).not.toContain("root_inferred_from_abs_path");
      }

      const explicitRoot = sanitizeToolArguments(
        toolName,
        { root: "C:\\Github\\EgressCode", path: "Z:\\HWSCH\\Web\\logs" },
        multiRoot,
      );
      expect(explicitRoot.args.root).toBe("C:\\Github\\EgressCode");
      expect(explicitRoot.coercions).not.toContain("root_inferred_from_abs_path");

      const confined = sanitizeToolArguments(
        toolName,
        { path: "Z:\\HWSCH\\Web\\logs" },
        { ...multiRoot, worktreeConfinementRoot: "C:\\Github\\EgressCode" },
      );
      expect(confined.args.root).toBeUndefined();
      expect(confined.coercions).not.toContain("root_inferred_from_abs_path");
    }

    const replace = sanitizeToolArguments(
      "ec_ws_replace",
      { path: "Z:\\HWSCH\\Web\\logs\\a.txt", line: 1, old: "a", new: "b" },
      multiRoot,
    );
    expect(replace.args.root).toBeUndefined();
    expect(replace.coercions).not.toContain("root_inferred_from_abs_path");
  });

  it("enforces worktreeConfinementRoot against main-checkout and sibling roots", () => {
    const confinedContext: McpSanitizerRootContext = {
      defaultRoot: "C:\\Worktrees\\coder-1",
      allowedRoots: ["C:\\MainCheckout", "C:\\Worktrees\\coder-1", "C:\\Worktrees\\coder-2"],
      nativeIdentityByAllowedRoot: new Map([
        ["C:\\MainCheckout", "\\\\srv\\share\\MainCheckout"],
        ["C:\\Worktrees\\coder-1", "\\\\srv\\share\\coder-1"],
      ]),
      worktreeConfinementRoot: "C:\\Worktrees\\coder-1",
      platform: "win32",
    };

    const blockedMainInference = sanitizeToolArguments(
      "ec_ws_read",
      { path: "C:\\MainCheckout\\src\\app.ts" },
      confinedContext,
    );
    expect(blockedMainInference.args.root).toBeUndefined();
    expect(blockedMainInference.args.path).toBe("C:\\MainCheckout\\src\\app.ts");
    expect(blockedMainInference.coercions).not.toContain("root_inferred_from_abs_path");

    const blockedMainSplit = sanitizeToolArguments(
      "ec_ws_map",
      { root: "C:\\MainCheckout\\src" },
      confinedContext,
    );
    expect(blockedMainSplit.args).toEqual({ root: "C:\\MainCheckout\\src" });
    expect(blockedMainSplit.coercions).toEqual([]);

    const blockedMainAlias = sanitizeToolArguments(
      "ec_ws_map",
      { root: "\\\\srv\\share\\MainCheckout" },
      confinedContext,
    );
    expect(blockedMainAlias.args).toEqual({ root: "\\\\srv\\share\\MainCheckout" });
    expect(blockedMainAlias.coercions).toEqual([]);

    const allowedWorktreeInference = sanitizeToolArguments(
      "ec_ws_read",
      { path: "\\\\srv\\share\\coder-1\\src\\app.ts" },
      confinedContext,
    );
    expect(allowedWorktreeInference.args).toEqual({
      root: "C:\\Worktrees\\coder-1",
      path: "src/app.ts",
    });
    expect(allowedWorktreeInference.coercions).toContain("root_alias_canonicalized");
    expect(allowedWorktreeInference.coercions).toContain("root_inferred_from_abs_path");
  });

  it("coerces search file_glob/fileGlob, numeric cursor, and ec_ws_read end_line safely", () => {
    const fileGlobMoved = sanitizeToolArguments("ec_ws_search", {
      query: "foo",
      file_glob: "*.ts",
      cursor: 0,
    });
    expect(fileGlobMoved.args).toEqual({ query: "foo", glob: "*.ts", cursor: "0" });
    expect(fileGlobMoved.coercions).toEqual(["cursor_number_to_string", "search_file_glob_alias"]);

    const fileGlobCamel = sanitizeToolArguments("ec_ws_search", {
      query: "foo",
      fileGlob: "apps/**/*.ts",
      cursor: 25,
    });
    expect(fileGlobCamel.args).toEqual({ query: "foo", glob: "apps/**/*.ts", cursor: "25" });

    const duplicateFileGlob = sanitizeToolArguments("ec_ws_search", {
      query: "foo",
      glob: "*.ts",
      file_glob: "*.ts",
    });
    expect(duplicateFileGlob.args).toEqual({ query: "foo", glob: "*.ts" });
    expect(duplicateFileGlob.coercions).toEqual(["search_file_glob_alias"]);

    const conflictingFileGlob = sanitizeToolArguments("ec_ws_search", {
      query: "foo",
      glob: "*.ts",
      file_glob: "*.rs",
    });
    expect(conflictingFileGlob.args).toEqual({ query: "foo", glob: "*.ts", file_glob: "*.rs" });
    expect(conflictingFileGlob.coercions).toEqual([]);

    const nonStringCursorTool = sanitizeToolArguments("project_list", { cursor: 20 });
    expect(nonStringCursorTool.args).toEqual({ cursor: 20 });
    expect(nonStringCursorTool.coercions).toEqual([]);

    const nonFiniteCursor = sanitizeToolArguments("ec_ws_search", {
      query: "foo",
      cursor: Number.POSITIVE_INFINITY,
    });
    expect(nonFiniteCursor.args).toEqual({ query: "foo", cursor: Number.POSITIVE_INFINITY });
    expect(nonFiniteCursor.coercions).toEqual([]);

    const normalEndLine = sanitizeToolArguments("ec_ws_read", {
      path: "a.ts",
      start_line: 10,
      end_line: 30,
    });
    expect(normalEndLine.args).toEqual({
      path: "a.ts",
      start_line: 10,
      end_line: 30,
      max_lines: 21,
    });
    expect(normalEndLine.coercions).toEqual(["read_end_line_normalized"]);

    const atMaxEndLine = sanitizeToolArguments("ec_ws_read", {
      path: "a.ts",
      start_line: 10,
      end_line: 10 + MAX_READ_LINES - 1,
    });
    expect(atMaxEndLine.args).toEqual({
      path: "a.ts",
      start_line: 10,
      end_line: 10 + MAX_READ_LINES - 1,
      max_lines: MAX_READ_LINES,
    });
    expect(atMaxEndLine.coercions).toEqual(["read_end_line_normalized"]);

    const clampedHighEndLine = sanitizeToolArguments("ec_ws_read", {
      path: "a.ts",
      start_line: 100,
      end_line: 2000,
    });
    expect(clampedHighEndLine.args).toEqual({
      path: "a.ts",
      start_line: 100,
      end_line: 100 + MAX_READ_LINES - 1,
      max_lines: MAX_READ_LINES,
    });
    expect(clampedHighEndLine.coercions).toEqual(["read_end_line_clamped"]);

    const reversedEndLine = sanitizeToolArguments("ec_ws_read", {
      path: "a.ts",
      start_line: 20,
      end_line: 10,
    });
    expect(reversedEndLine.args).toEqual({
      path: "a.ts",
      start_line: 20,
      end_line: 10,
      max_lines: 1,
    });
    expect(reversedEndLine.coercions).toEqual(["read_end_line_clamped"]);

    for (const explicitArgs of [
      { path: "a.ts", startLine: 5, endLine: 50, maxLines: 3 },
      { path: "a.ts", max_lines: MAX_READ_LINES },
      { path: "a.ts", maxLines: MAX_READ_LINES },
      { path: "a.ts", MaxLines: MAX_READ_LINES },
      { path: "a.ts", max_lines: MAX_READ_LINES + 1 },
      { path: "a.ts", maxLines: MAX_READ_LINES + 1 },
      { path: "a.ts", MaxLines: MAX_READ_LINES + 1 },
      { path: "a.ts", start_line: 1, end_line: 2000, max_lines: MAX_READ_LINES + 1 },
      { path: "a.ts", symbol: "parseConfig" },
      { path: "a.ts", symbol: "parseConfig", max_lines: MAX_READ_LINES },
    ]) {
      const preserved = sanitizeToolArguments("ec_ws_read", explicitArgs);
      expect(preserved.args).toEqual(explicitArgs);
      expect(preserved.coercions).toEqual([]);
    }

    const readsArrayEndLine = sanitizeToolArguments("ec_ws_read", {
      reads: [
        { path: "a.ts", StartLine: 1, EndLine: 700 },
        { path: "b.ts", startLine: 25, endLine: 25 + MAX_READ_LINES },
      ],
    });
    expect(readsArrayEndLine.args).toEqual({
      reads: [
        { path: "a.ts", StartLine: 1, EndLine: 700, max_lines: 700 },
        {
          path: "b.ts",
          startLine: 25,
          endLine: 25 + MAX_READ_LINES - 1,
          max_lines: MAX_READ_LINES,
        },
      ],
    });
    expect(readsArrayEndLine.coercions).toEqual([
      "read_end_line_clamped",
      "read_end_line_normalized",
    ]);

    const invalidEndLineLeftForSchema = sanitizeToolArguments("ec_ws_read", {
      path: "a.ts",
      start_line: 1,
      end_line: 0,
    });
    expect(invalidEndLineLeftForSchema.args).toEqual({
      path: "a.ts",
      start_line: 1,
      end_line: 0,
    });
    expect(invalidEndLineLeftForSchema.coercions).toEqual([]);
  });

  it("clamps all equal ec_ws_read end_line aliases and leaves conflicting, null, or mixed payloads untouched", () => {
    const equalSingle = sanitizeToolArguments("ec_ws_read", {
      path: "a.ts",
      start_line: 1,
      end_line: 2000,
      endLine: 2000,
    });
    expect(equalSingle.args).toEqual({
      path: "a.ts",
      start_line: 1,
      end_line: MAX_READ_LINES,
      endLine: MAX_READ_LINES,
      max_lines: MAX_READ_LINES,
    });
    expect(equalSingle.coercions).toEqual(["read_end_line_clamped"]);

    const equalBatch = sanitizeToolArguments("ec_ws_read", {
      reads: [{ path: "a.ts", start_line: 1, end_line: 2000, endLine: 2000 }],
    });
    expect(equalBatch.args).toEqual({
      reads: [
        {
          path: "a.ts",
          start_line: 1,
          end_line: MAX_READ_LINES,
          endLine: MAX_READ_LINES,
          max_lines: MAX_READ_LINES,
        },
      ],
    });
    expect(equalBatch.coercions).toEqual(["read_end_line_clamped"]);

    const untouchedPayloads: ReadonlyArray<Record<string, unknown>> = [
      { path: "a.ts", end_line: 2000, endLine: 1500 },
      { path: "a.ts", start_line: 1, startLine: 2, end_line: 2000 },
      { reads: [{ path: "a.ts", end_line: 2000, endLine: 1500 }] },
      { reads: [{ path: "a.ts", start_line: 1, startLine: 2, end_line: 2000 }] },
      { path: "a.ts", end_line: 1500, max_lines: null },
      { path: "a.ts", end_line: 1500, maxLines: null },
      { path: "a.ts", end_line: 1500, MaxLines: null },
      { path: "a.ts", end_line: 1500, start_line: null },
      { path: "a.ts", end_line: 1500, endLine: null },
      { reads: [{ path: "a.ts", end_line: 1500, max_lines: null }] },
      { reads: [{ path: "a.ts", end_line: 1500, maxLines: null }] },
      { reads: [{ path: "a.ts", end_line: 1500, MaxLines: null }] },
      { reads: [{ path: "a.ts", end_line: 1500, start_line: null }] },
      { reads: [{ path: "a.ts", end_line: 1500, endLine: null }] },
      { end_line: 2000, symbol: "f", path: "a.ts" },
      { end_line: 2000, reads: [{ path: "a.ts", end_line: 2000 }] },
      { path: "a.ts", reads: [{ path: "a.ts", end_line: 2000 }] },
      { path: "a.ts", end_line: 2000, force: null },
      { context_lines: 2, contextLines: 3, reads: [{ path: "a.ts", end_line: 2000 }] },
      { force: null, reads: [{ path: "a.ts", end_line: 2000 }] },
      {
        reads: [
          { path: "a.ts", end_line: 2000 },
          { path: "b.ts", force: null },
        ],
      },
    ];

    for (const payload of untouchedPayloads) {
      const res = sanitizeToolArguments("ec_ws_read", payload);
      expect(res.args).toEqual(payload);
      expect(res.coercions).toEqual([]);
    }
  });

  it("does not mutate input payloads and returns empty coercions for non-object payloads", () => {
    const input = Object.freeze({
      root: "c:/github/egresscode/subdir",
      reads: Object.freeze([Object.freeze({ path: "a.ts", end_line: MAX_READ_LINES + 200 })]),
    });
    const res = sanitizeToolArguments("ec_ws_read", input, winContext);
    expect(res.args).toEqual({
      root: "C:\\Github\\EgressCode",
      reads: [{ path: "subdir/a.ts", end_line: MAX_READ_LINES, max_lines: MAX_READ_LINES }],
    });
    expect(input.root).toBe("c:/github/egresscode/subdir");

    expect(sanitizeToolArguments("ec_ws_read", null, winContext)).toEqual({
      args: null,
      coercions: [],
    });
    expect(sanitizeToolArguments("ec_ws_read", ["not-an-object"], winContext)).toEqual({
      args: ["not-an-object"],
      coercions: [],
    });
  });

  it("handles ec_ws_recent subpath roots, escaping relative paths, and emits sorted non-PII coercions", () => {
    const recentSubpath = sanitizeToolArguments(
      "ec_ws_recent",
      { root: "C:\\Github\\EgressCode\\apps\\server", commits: 5 },
      winContext,
    );
    expect(recentSubpath.args).toEqual({
      root: "C:\\Github\\EgressCode",
      commits: 5,
    });
    expect(recentSubpath.coercions).toEqual(["root_subpath_split"]);

    const trailingOnly = sanitizeToolArguments(
      "ec_ws_map",
      { root: "C:\\Github\\EgressCode\\" },
      winContext,
    );
    expect(trailingOnly.args).toEqual({ root: "C:\\Github\\EgressCode" });
    expect(trailingOnly.coercions).toEqual(["path_normalized"]);

    const escapingRelativeUnderSplit = sanitizeToolArguments(
      "ec_ws_replace",
      {
        root: "C:\\Github\\EgressCode\\subdir",
        path: "..\\..\\secret.ts",
        line: 1,
        old: "a",
        new: "b",
      },
      winContext,
    );
    expect(escapingRelativeUnderSplit.args.root).toBe("C:\\Github\\EgressCode\\subdir");
    expect(escapingRelativeUnderSplit.args.path).toBe("../../secret.ts");

    const explicitRootQuotedReads = sanitizeToolArguments(
      "ec_ws_read",
      {
        root: "C:\\Github\\EgressCode",
        reads: [{ path: '"C:\\\\Github\\\\EgressCode\\\\src\\\\a.ts"' }],
      },
      winContext,
    );
    expect(explicitRootQuotedReads.args).toEqual({
      root: "C:\\Github\\EgressCode",
      reads: [{ path: "C:\\Github\\EgressCode\\src\\a.ts" }],
    });
    expect(explicitRootQuotedReads.coercions).toEqual(["path_normalized"]);

    const telemetry = sanitizeToolArguments(
      "ec_ws_search",
      {
        root: "c:/github/egresscode/secret-dir",
        query: "super-secret-query",
        file_glob: "*.ts",
        cursor: 10,
      },
      winContext,
    );
    expect(telemetry.coercions).toEqual([...telemetry.coercions].sort());
    for (const tag of telemetry.coercions) {
      expect(tag).not.toContain("secret");
      expect(tag).not.toContain("EgressCode");
      expect(tag).not.toContain("*.ts");
    }
  });

  it("infers ec_build_hint path from single-root absolute files and canonicalizes aliases while leaving ambiguous calls for handler diagnostics", () => {
    const resolveMappedDrive = (candidatePath: string): string | undefined => {
      const lower = candidatePath.toLowerCase();
      if (lower === "z:\\web") return "\\\\server\\Share\\Project\\Web";
      if (lower.startsWith("z:\\web\\")) {
        return `\\\\server\\Share\\Project\\Web\\${candidatePath.slice("z:\\web\\".length)}`;
      }
      return undefined;
    };

    const multiRootContext: McpSanitizerRootContext = {
      defaultRoot: "C:\\WorkspaceApi",
      allowedRoots: ["C:\\WorkspaceApi", "\\\\server\\Share\\Project\\Web"],
      resolveNativeIdentity: resolveMappedDrive,
      platform: "win32",
    };

    const inferredWin = sanitizeToolArguments(
      "ec_build_hint",
      { files: ["c:/workspaceapi/src/lib.rs", "C:\\WorkspaceApi\\Cargo.toml"] },
      multiRootContext,
    );
    expect(inferredWin.args).toEqual({
      path: "C:\\WorkspaceApi",
      files: ["C:\\WorkspaceApi\\src\\lib.rs", "C:\\WorkspaceApi\\Cargo.toml"],
    });
    expect(inferredWin.coercions).toContain("root_inferred_from_abs_path");

    const inferredBlankPath = sanitizeToolArguments(
      "ec_build_hint",
      { path: "   ", files: ["c:/workspaceapi/src/lib.rs"] },
      multiRootContext,
    );
    expect(inferredBlankPath.args).toEqual({
      path: "C:\\WorkspaceApi",
      files: ["C:\\WorkspaceApi\\src\\lib.rs"],
    });
    expect(inferredBlankPath.coercions).toContain("root_inferred_from_abs_path");

    const inferredMappedDrive = sanitizeToolArguments(
      "ec_build_hint",
      { files: ["Z:/Web/app.js", "Z:\\Web\\index.html"] },
      multiRootContext,
    );
    expect(inferredMappedDrive.args).toEqual({
      path: "\\\\server\\Share\\Project\\Web",
      files: [
        "\\\\server\\Share\\Project\\Web\\app.js",
        "\\\\server\\Share\\Project\\Web\\index.html",
      ],
    });
    expect(inferredMappedDrive.coercions).toContain("root_inferred_from_abs_path");
    expect(inferredMappedDrive.coercions).toContain("root_alias_canonicalized");

    const inferredForwardUnc = sanitizeToolArguments(
      "ec_build_hint",
      { files: ["//server/Share/Project/Web/app.js"] },
      multiRootContext,
    );
    expect(inferredForwardUnc.args).toEqual({
      path: "\\\\server\\Share\\Project\\Web",
      files: ["\\\\server\\Share\\Project\\Web\\app.js"],
    });
    expect(inferredForwardUnc.coercions).toContain("root_inferred_from_abs_path");
    expect(inferredForwardUnc.coercions).toContain("path_normalized");

    const explicitPathWithAliasedFiles = sanitizeToolArguments(
      "ec_build_hint",
      {
        path: "//server/Share/Project/Web",
        files: ["Z:/Web/app.js", "//server/Share/Project/Web/index.html", "src\\main.ts"],
      },
      multiRootContext,
    );
    expect(explicitPathWithAliasedFiles.args).toEqual({
      path: "\\\\server\\Share\\Project\\Web",
      files: [
        "\\\\server\\Share\\Project\\Web\\app.js",
        "\\\\server\\Share\\Project\\Web\\index.html",
        "src/main.ts",
      ],
    });
    expect(explicitPathWithAliasedFiles.coercions).toContain("root_alias_canonicalized");

    const multiRootFiles = sanitizeToolArguments(
      "ec_build_hint",
      { files: ["C:\\WorkspaceApi\\src\\lib.rs", "Z:/Web/app.js"] },
      multiRootContext,
    );
    expect(multiRootFiles.args.path).toBeUndefined();
    expect(multiRootFiles.coercions).not.toContain("root_inferred_from_abs_path");

    const relativeFiles = sanitizeToolArguments(
      "ec_build_hint",
      { files: ["tools/src"] },
      multiRootContext,
    );
    expect(relativeFiles.args.path).toBeUndefined();
    expect(relativeFiles.coercions).not.toContain("root_inferred_from_abs_path");

    const worktreeConfined: McpSanitizerRootContext = {
      defaultRoot: "C:\\Worktree",
      allowedRoots: ["C:\\WorkspaceApi"],
      worktreeConfinementRoot: "C:\\Worktree",
      platform: "win32",
    };
    const outsideWorktree = sanitizeToolArguments(
      "ec_build_hint",
      { files: ["C:\\WorkspaceApi\\src\\lib.rs"] },
      worktreeConfined,
    );
    expect(outsideWorktree.args.path).toBeUndefined();
    expect(outsideWorktree.coercions).not.toContain("root_inferred_from_abs_path");

    const releaseById = sanitizeToolArguments(
      "ec_build_hint",
      {
        action: "release",
        reservationId: "res-1",
        files: ["C:\\WorkspaceApi\\src\\lib.rs"],
      },
      multiRootContext,
    );
    expect(releaseById.args.path).toBeUndefined();
    expect(releaseById.coercions).not.toContain("root_inferred_from_abs_path");
  });

  it("anchors explicit workspace and verification paths to the selected checkout", () => {
    const checkout = "C:\\Projects\\app-worktree";
    const serverCwd = "C:\\Projects\\app";
    const context: McpSanitizerRootContext = {
      defaultRoot: checkout,
      allowedRoots: [serverCwd, checkout],
      platform: "win32",
      resolveNativeIdentity: (candidate) => NodePath.win32.resolve(serverCwd, candidate),
    };

    for (const activeContext of [context, { ...context, worktreeConfinementRoot: checkout }]) {
      for (const [tool, args] of [
        ["ec_ws_read", { path: "README.md" }],
        ["ec_ws_search", { path: "README.md", query: "Evals" }],
        ["ec_ws_map", {}],
        ["ec_ws_symbols", { name: "sanitizeToolArguments" }],
        ["ec_ws_replace", { path: "README.md", old: "old", new: "new" }],
        ["ec_ws_recent", {}],
        ["ec_diff", { statOnly: true }],
      ] as const) {
        expect.soft(sanitizeToolArguments(tool, { ...args, root: "." }, activeContext)).toEqual({
          args: sanitizeToolArguments(tool, { ...args, root: checkout }, activeContext).args,
          coercions: ["path_normalized"],
        });
        expect.soft(sanitizeToolArguments(tool, args, activeContext).args).toEqual(args);
      }
      for (const tool of ["ec_verify", "ec_verify_diff"]) {
        expect.soft(sanitizeToolArguments(tool, { cwd: "." }, activeContext)).toEqual({
          args: { cwd: checkout },
          coercions: ["path_normalized"],
        });
        expect.soft(sanitizeToolArguments(tool, {}, activeContext)).toEqual({
          args: {},
          coercions: [],
        });
        expect
          .soft(sanitizeToolArguments(tool, { cwd: "apps/server" }, activeContext).args)
          .toEqual({ cwd: NodePath.win32.join(checkout, "apps", "server") });
      }
    }

    const savedPatch = { receiptId: "receipt", root: "." };
    expect(sanitizeToolArguments("ec_diff", savedPatch, context).args).toEqual(savedPatch);
  });

  it.each([
    ["linux", "/projects/app", "apps\\server", "/projects/app/apps/server"],
    ["linux", "/projects/app", "/projects/app\\apps", "/projects/app/apps"],
    ["linux", "/a/app", "apps\\server", "/a/app/apps/server"],
    ["linux", "/a/app", "/a\\app/apps", "/a/app/apps"],
    ["win32", "C:\\Repo", "apps\\server", "C:\\Repo\\apps\\server"],
    ["win32", "C:\\Repo", "/c/Repo\\apps", "C:\\Repo\\apps"],
    ["win32", "C:\\Repo", "/c:\\Repo/apps", "C:\\Repo\\apps"],
    ["linux", "C:\\Repo", "/c\\Repo/apps", "C:\\Repo\\apps"],
    ["win32", "\\\\host\\share\\repo", "//host\\share/repo\\apps", "\\\\host\\share\\repo\\apps"],
  ] as const)(
    "keeps mixed workspace separators on %s checkout %s for %s",
    (platform, checkout, input, expected) => {
      const context = { platform, defaultRoot: checkout, allowedRoots: [checkout] };
      const subpath = expected.slice(checkout.length + 1).replaceAll("\\", "/");
      expect.soft(sanitizeToolArguments("ec_ws_map", { root: input }, context).args).toEqual({
        root: checkout,
        path: subpath,
      });
      expect.soft(sanitizeToolArguments("ec_verify", { cwd: input }, context).args).toEqual({
        cwd: expected,
      });
    },
  );

  it("preserves parent segments in workspace scope fields for downstream validation", () => {
    for (const [platform, checkout, paths] of [
      [
        "win32",
        "C:\\Projects\\app",
        [
          "\\Server\\..\\Projects\\app",
          "/Server/../Projects/app",
          "c:../app",
          "C:sub/../apps/server",
          "../app",
          "sub/../apps/server",
        ],
      ],
      [
        "linux",
        "/projects/app",
        [
          "../app",
          "sub/../apps/server",
          "sub\\..\\apps/server",
          "/other/../projects/app",
          "/projects/app\\..\\app/apps",
          "/projects/app\\sub\\..\\apps",
        ],
      ],
    ] as const) {
      const context: McpSanitizerRootContext = {
        defaultRoot: checkout,
        allowedRoots: [checkout],
        worktreeConfinementRoot: checkout,
        platform,
      };
      for (const path of paths) {
        for (const [tool, args] of [
          ["ec_verify", { cwd: path }],
          ["ec_verify_diff", { cwd: path }],
          ["ec_checklist", { root: path, items: [{ root: path }] }],
          ["ec_ws_read", { root: path, path: "README.md" }],
          ["ec_ws_map", { root: path }],
          ["ec_diff", { root: path }],
        ] as const) {
          expect.soft(sanitizeToolArguments(tool, args, context), tool + " " + path).toEqual({
            args,
            coercions: [],
          });
        }
      }
    }
  });

  it("anchors quoted POSIX paths and checklist scopes with blank confinement", () => {
    const checkout = "/projects/app";
    const worktree = "/projects/app-worktree";
    const serverCwd = "/server";
    const base: McpSanitizerRootContext = {
      defaultRoot: checkout,
      allowedRoots: [checkout, serverCwd],
      platform: "linux",
      resolveNativeIdentity: (candidate) => NodePath.posix.resolve(serverCwd, candidate),
    };
    for (const [worktreeConfinementRoot, selected] of [
      ["   ", checkout],
      [worktree, worktree],
    ] as const) {
      const context = { ...base, worktreeConfinementRoot };
      expect
        .soft(
          sanitizeToolArguments(
            "ec_checklist",
            {
              root: "'.'",
              items: [{ root: ".", files: ["README.md"] }],
            },
            context,
          ),
        )
        .toEqual({
          args: { root: selected, items: [{ root: selected, files: ["README.md"] }] },
          coercions: ["path_normalized"],
        });
      expect
        .soft(sanitizeToolArguments("ec_verify_diff", { cwd: '" apps/server "' }, context))
        .toEqual({ args: { cwd: selected + "/apps/server" }, coercions: ["path_normalized"] });
      expect
        .soft(sanitizeToolArguments("ec_ws_read", { root: '" . "', path: "README.md" }, context))
        .toEqual({ args: { root: selected, path: "README.md" }, coercions: ["path_normalized"] });
    }
    expect(
      sanitizeToolArguments(
        "ec_ws_recent",
        { root: "." },
        {
          ...base,
          defaultRoot: " ",
          worktreeConfinementRoot: "",
        },
      ),
    ).toEqual({ args: { root: "." }, coercions: [] });
  });

  it("keeps invalid workspace roots and relative build paths from matching allowed roots", () => {
    const checkout = "C:\\Projects\\app";
    const serverCwd = "C:\\Server";
    const context: McpSanitizerRootContext = {
      defaultRoot: checkout,
      allowedRoots: [checkout, serverCwd],
      platform: "win32",
      resolveNativeIdentity: (candidate) => NodePath.win32.resolve(serverCwd, candidate),
    };
    for (const [path, normalized] of [
      [".", "."],
      ["C:.", "C:."],
      ["C:apps/server", "C:apps\\server"],
      ["\\Server", "\\Server"],
      ["/Server", "\\Server"],
      ["\\c\\Server", "\\c\\Server"],
    ]) {
      expect.soft(sanitizeToolArguments("ec_build_hint", { path }, context), path).toEqual({
        args: { path: normalized },
        coercions: path === normalized ? [] : ["path_normalized"],
      });
    }
    for (const root of [
      "C:.",
      "\\Server",
      "/Server",
      '""',
      "'  '",
      '".',
      "' . \"",
      checkout + '\\bad"',
      "~",
      "~/other",
      '" ../app "',
      '" ..\\app "',
      '" C:\\Other\\secret "',
    ]) {
      const result = sanitizeToolArguments("ec_ws_recent", { root }, context);
      expect.soft(result.args.root, root).not.toBe(checkout);
      expect.soft(result.args.root, root).not.toBe(serverCwd);
      expect.soft(result.coercions, root).not.toContain("root_alias_canonicalized");
    }
    const outside = { cwd: serverCwd };
    expect(
      sanitizeToolArguments("ec_verify", outside, {
        ...context,
        worktreeConfinementRoot: checkout,
      }),
    ).toEqual({ args: outside, coercions: [] });
  });

  it("preserves nested git repositories inside a parent allowed root for ec_diff and ec_ws_recent", () => {
    const parentContext: McpSanitizerRootContext = {
      defaultRoot: "C:\\Github",
      allowedRoots: ["C:\\Github"],
      hasGitEntry: (candidatePath) => candidatePath.toLowerCase() === "c:\\github\\egresscode",
      resolveNativeIdentity: (candidatePath) =>
        candidatePath === "." ? "C:\\Github\\EgressCode" : undefined,
      platform: "win32",
    };

    const nestedRootDiff = sanitizeToolArguments(
      "ec_diff",
      { root: "C:\\Github\\EgressCode" },
      parentContext,
    );
    expect(nestedRootDiff).toEqual({
      args: { root: "C:\\Github\\EgressCode" },
      coercions: [],
    });

    const normalizedNestedRoot = sanitizeToolArguments(
      "ec_diff",
      { root: "c:/github/egresscode/", paths: ["src\\main.ts"] },
      parentContext,
    );
    expect(normalizedNestedRoot).toEqual({
      args: { root: "C:\\Github\\egresscode", paths: ["src/main.ts"] },
      coercions: ["path_normalized", "root_casing_canonicalized"],
    });

    const nestedSubdir = sanitizeToolArguments(
      "ec_diff",
      { root: "C:\\Github\\EgressCode\\apps\\server", paths: ["src\\main.ts"] },
      parentContext,
    );
    expect(nestedSubdir).toEqual({
      args: { root: "C:\\Github\\EgressCode", paths: ["apps/server/src/main.ts"] },
      coercions: ["path_normalized", "root_subpath_split"],
    });

    const nonGitSubdir = sanitizeToolArguments(
      "ec_diff",
      { root: "C:\\Github\\OtherDir" },
      parentContext,
    );
    expect(nonGitSubdir).toEqual({
      args: { root: "C:\\Github", paths: ["OtherDir"] },
      coercions: ["root_subpath_split"],
    });

    const recentNested = sanitizeToolArguments(
      "ec_ws_recent",
      { root: "C:\\Github\\EgressCode", commits: 5 },
      parentContext,
    );
    expect(recentNested).toEqual({
      args: { root: "C:\\Github\\EgressCode", commits: 5 },
      coercions: [],
    });

    const recentNestedSubdir = sanitizeToolArguments(
      "ec_ws_recent",
      { root: "C:\\Github\\EgressCode\\apps\\server", commits: 5 },
      parentContext,
    );
    expect(recentNestedSubdir).toEqual({
      args: { root: "C:\\Github\\EgressCode", commits: 5 },
      coercions: ["root_subpath_split"],
    });

    const relativeNested = sanitizeToolArguments("ec_diff", { root: "." }, parentContext);
    expect(relativeNested).toEqual({
      args: { root: "C:\\Github" },
      coercions: ["path_normalized"],
    });

    const confinedContext: McpSanitizerRootContext = {
      defaultRoot: "C:\\Github\\EgressCode-wt",
      allowedRoots: ["C:\\Github", "C:\\Github\\EgressCode-wt"],
      worktreeConfinementRoot: "C:\\Github\\EgressCode-wt",
      hasGitEntry: (candidatePath) => candidatePath.toLowerCase() === "c:\\github\\egresscode",
      platform: "win32",
    };

    expect(
      sanitizeToolArguments("ec_diff", { root: "C:\\Github\\EgressCode" }, confinedContext),
    ).toEqual({
      args: { root: "C:\\Github\\EgressCode" },
      coercions: [],
    });
    expect(
      sanitizeToolArguments(
        "ec_ws_recent",
        { root: "C:\\Github\\EgressCode", commits: 5 },
        confinedContext,
      ),
    ).toEqual({
      args: { root: "C:\\Github\\EgressCode", commits: 5 },
      coercions: [],
    });
  });
});
