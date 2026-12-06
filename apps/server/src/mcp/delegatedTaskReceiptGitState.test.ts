import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect FileSystem cannot substitute a raw open handle or create a Windows junction.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  captureDelegatedTaskGitBaseline,
  compareDelegatedTaskGitBaseline,
  DelegatedTaskGitBaseline,
  delegatedReceiptPatchFile,
  findOutOfScopeReceiptFiles,
  isDelegatedReceiptExempt,
  matchesGitReceiptRootDirectory,
  readGitReceiptDirectoryIdentity,
  resolveDelegatedTaskGitWorktree,
  sameGitReceiptCheckout,
  sameGitReceiptDirectory,
  verifyDelegatedTaskExistingWorktree,
} from "./delegatedTaskReceiptGitState.ts";

vi.mock("node:fs/promises", { spy: true });

const testLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ec-receipt-config-" })),
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const initCheckout = Effect.fn("ReceiptTest.initCheckout")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { execute } = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "ec-receipt-git-" });
  const root = path.join(tmp, "repo");
  const git = (...args: ReadonlyArray<string>) =>
    execute({ operation: "ReceiptTest.git", cwd: root, args });
  yield* fs.makeDirectory(root);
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
  return { fs, path, execute, root, tmp };
});

it("compares receipt paths with exact spelling in Windows worktrees", () => {
  assert.deepEqual(
    findOutOfScopeReceiptFiles(["Src/example.ts"], ["src/example.ts"], "C:/case-sensitive"),
    ["Src/example.ts"],
  );
  assert.deepEqual(
    findOutOfScopeReceiptFiles(["src/example.ts"], ["src/example.ts"], "C:/case-sensitive"),
    [],
  );
  assert.deepEqual(
    findOutOfScopeReceiptFiles(
      ["src/example.ts"],
      ["C:\\case-sensitive\\src\\example.ts"],
      "c:\\case-sensitive",
    ),
    [],
  );
  assert.deepEqual(
    findOutOfScopeReceiptFiles(["src/app.ts", "other.ts"], ["C:/Work/Repo"], "C:/Work/repo"),
    ["src/app.ts", "other.ts"],
  );
  assert.deepEqual(
    findOutOfScopeReceiptFiles(["src/app.ts"], ["C:/Work/Repo/src/app.ts"], "C:/Work/repo"),
    ["src/app.ts"],
  );
  assert.deepEqual(
    findOutOfScopeReceiptFiles(["src/app.ts"], ["C:/Work/repo"], "C:/Work/repo"),
    [],
  );
  assert.deepEqual(
    findOutOfScopeReceiptFiles(
      ["src/app.ts", "other.ts"],
      ["C:/Work/repo/src/app.ts"],
      "C:/Work/repo",
    ),
    ["other.ts"],
  );
  assert.deepEqual(findOutOfScopeReceiptFiles(["src/app.ts"], ["D:other/.."], "C:/Work/repo"), [
    "src/app.ts",
  ]);
});

it("matches receipt files against checklist globs without admitting escapes", () => {
  const allowed = ["**/*cratchpad*", "apps/server/src/**/*.test.ts", "src/*.ts", "lib/?.ts"];
  const inScope = [
    "apps/server/src/teamScratchpadStore.test.ts",
    "apps/server/src/review/deep/nested.test.ts",
    "apps/server/src/top.test.ts",
    "src/index.ts",
    "lib/a.ts",
  ];
  const outOfScope = [
    "apps/server/src/mcp/toolkits/scratchpad/handlers.ts",
    "src/nested/index.ts",
    "src/foo.ts/evil.js",
    "apps/server/src/foo.test.ts/evil.js",
    "apps/server/src/review/ReviewVerificationService.ts",
    "apps/web/src/a.test.ts",
    "lib/ab.ts",
    "Src/index.ts",
    "../src/index.ts",
    "/etc/scratchpad",
  ];
  assert.deepEqual(
    findOutOfScopeReceiptFiles([...inScope, ...outOfScope], allowed, "/repo"),
    outOfScope,
  );
  assert.deepEqual(findOutOfScopeReceiptFiles(["src/app.ts"], ["/repo/src/*.ts"], "/repo"), []);
  assert.deepEqual(findOutOfScopeReceiptFiles(["x.ts"], ["/elsewhere/*.ts"], "/repo"), ["x.ts"]);
  assert.deepEqual(findOutOfScopeReceiptFiles(["../x.ts"], ["../*.ts"], "/repo"), ["../x.ts"]);
  assert.deepEqual(findOutOfScopeReceiptFiles(["../x.ts"], ["**"], "/repo"), ["../x.ts"]);
  assert.deepEqual(
    findOutOfScopeReceiptFiles(
      ["apps/server/src/mcp/toolkits/scratchpad/handlers.ts"],
      ["**/*cratchpad*/**"],
      "/repo",
    ),
    [],
  );
  const escapes = ["..\\secret.ts", "C:secret.ts", "C:\\etc\\scratchpad", "a/../../secret.ts"];
  assert.deepEqual(findOutOfScopeReceiptFiles(escapes, ["**/*"], "C:/repo"), escapes);
  assert.deepEqual(findOutOfScopeReceiptFiles(escapes, ["**"], "/repo"), escapes);
  assert.deepEqual(
    findOutOfScopeReceiptFiles(["C:\\etc\\scratchpad"], ["**/*cratchpad*"], "/repo"),
    ["C:\\etc\\scratchpad"],
  );
  assert.deepEqual(
    findOutOfScopeReceiptFiles(["src/nested/index.ts", "apps/a.ts"], ["src/*", "*"], "/repo"),
    ["src/nested/index.ts", "apps/a.ts"],
  );
});

it.each(["head", "fingerprint", "contentDigest"] as const)(
  "rejects a malformed %s in captured baselines",
  (field) => {
    const isBaseline = Schema.is(DelegatedTaskGitBaseline);
    const entry = {
      path: "setup.txt",
      fingerprint: "a".repeat(64),
      contentDigest: "c".repeat(64),
      preimage: "setup\n",
      mode: "100644",
    };
    const baseline = {
      state: "captured",
      root: "/repo",
      gitDir: "/repo/.git",
      commonDir: "/repo/.git",
      head: "b".repeat(40),
      entries: [entry],
    };
    assert.isTrue(isBaseline(baseline));
    assert.isTrue(isBaseline({ ...baseline, head: "b".repeat(64) }));
    const malformed =
      field === "head"
        ? { ...baseline, head: "b".repeat(41) }
        : { ...baseline, entries: [{ ...entry, [field]: "g".repeat(64) }] };
    assert.isFalse(isBaseline(malformed));
  },
);

it.each([
  [".agents/lessons.md", true],
  [".agents", true],
  ["./.agents/lessons.md", true],
  [".agents\\notes.txt", false],
] as const)("classifies the receipt exemption for %j", (file, exempt) => {
  assert.equal(isDelegatedReceiptExempt(file), exempt);
});

it.live.each(["different path", "replaced directory"] as const)(
  "rejects a changed Git common directory (%s)",
  (change) =>
    Effect.gen(function* () {
      const { fs, path, execute, root, tmp } = yield* initCheckout();
      const firstCommonDir = path.join(tmp, "common");
      const nextCommonDir = path.join(tmp, "other-common");
      yield* fs.makeDirectory(firstCommonDir);
      yield* fs.makeDirectory(nextCommonDir);
      const withCommonDir =
        (commonDir: string): typeof execute =>
        (input) =>
          input.args.includes("--git-common-dir")
            ? execute(input).pipe(
                Effect.map((result) => ({
                  ...result,
                  stdout: [root, path.join(root, ".git"), commonDir, ""].join("\n"),
                })),
              )
            : execute(input);
      const baseline = yield* captureDelegatedTaskGitBaseline(withCommonDir(firstCommonDir), root);
      if (change === "replaced directory") {
        yield* fs.rename(firstCommonDir, path.join(tmp, "original-common"));
        yield* fs.rename(nextCommonDir, firstCommonDir);
      }
      const error = yield* compareDelegatedTaskGitBaseline(
        withCommonDir(change === "different path" ? nextCommonDir : firstCommonDir),
        root,
        baseline,
      ).pipe(Effect.flip);
      assert.equal(error._tag, "GitReceiptError");
      assert.include(error.message, "no longer matches its receipt baseline");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each([
  "untracked at launch",
  "untracked at completion",
  "tracked",
  "staged",
  "unterminated untracked",
] as const)("rejects invalid Git path output (%s)", (boundary) =>
  Effect.gen(function* () {
    const { execute, root } = yield* initCheckout();
    const invalidPath =
      (boundary === "tracked" ? "sub/.agents/" : boundary === "staged" ? ".agents2/" : "x") +
      Buffer.from([0xff]).toString("utf8");
    const oid = "a".repeat(40);
    const executeWithInvalidPath: typeof execute = (input) => {
      const args = input.args;
      const replacement =
        args.includes("--others") && boundary.startsWith("untracked")
          ? `${invalidPath}\0`
          : args.includes("--others") && boundary === "unterminated untracked"
            ? "unterminated"
            : args.includes("--debug") && boundary === "tracked"
              ? `H 100644 ${oid} 0\t${invalidPath}\0  ctime: 0:0\n  mtime: 0:0\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 0\tflags: 0\n`
              : args.includes("--raw") && boundary === "staged"
                ? `:000000 100644 ${"0".repeat(40)} ${oid} A\0${invalidPath}\0`
                : undefined;
      return replacement === undefined
        ? execute(input)
        : execute(input).pipe(Effect.map((result) => ({ ...result, stdout: replacement })));
    };
    const error = yield* boundary === "untracked at completion"
      ? compareDelegatedTaskGitBaseline(
          executeWithInvalidPath,
          root,
          yield* captureDelegatedTaskGitBaseline(execute, root),
        ).pipe(Effect.flip)
      : captureDelegatedTaskGitBaseline(executeWithInvalidPath, root).pipe(Effect.flip);
    assert.equal(error._tag, "GitReceiptError");
    assert.include(
      error.message,
      boundary === "unterminated untracked" ? "invalid untracked receipt paths" : "invalid UTF-8",
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("excludes root .agents filenames from real Git receipts at each index state", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    let initial = yield* captureDelegatedTaskGitBaseline(execute, root);
    const exempt = ".agents/\uFFFD.md";
    yield* fs.makeDirectory(path.join(root, ".agents"));
    yield* fs.writeFileString(path.join(root, exempt), "untracked\n");

    for (const state of ["untracked", "staged", "tracked"] as const) {
      if (state === "staged") yield* git("add", "-f", "--", exempt);
      if (state === "tracked") {
        yield* git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "Track exempt file",
        );
        initial = yield* captureDelegatedTaskGitBaseline(execute, root);
        yield* fs.writeFileString(path.join(root, exempt), "tracked edit\n");
      }
      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.deepEqual(baseline.entries, [], state);
      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, initial);
      assert.deepEqual(delta.files, [], state);
      assert.equal(delta.patch, "", state);
    }

    const retained = "sub/.agents/keep.txt";
    yield* fs.makeDirectory(path.join(root, "sub", ".agents"), { recursive: true });
    yield* fs.writeFileString(path.join(root, retained), "keep\n");
    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, initial);
    assert.deepEqual(delta.files, [retained]);
    assert.include(delta.patch, "+keep");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["--others", "--debug", "--raw"] as const)(
  "excludes exempt paths before validation when Git ignores the receipt pathspec (%s)",
  (boundary) =>
    Effect.gen(function* () {
      const { execute, root } = yield* initCheckout();
      const exempt = ".agents/\uFFFD.md";
      const oid = "a".repeat(40);
      const stdoutByBoundary = {
        "--others": `${exempt}\0`,
        "--debug": `H 100644 ${oid} 0\t${exempt}\0  ctime: 0:0\n  mtime: 0:0\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 0\tflags: 0\n`,
        "--raw": `:000000 100644 ${"0".repeat(40)} ${oid} A\0${exempt}\0`,
      };
      const pathspecs: Array<ReadonlyArray<string>> = [];
      const executeIgnoringPathspec: typeof execute = (input) => {
        if (!input.args.includes(boundary)) return execute(input);
        pathspecs.push(input.args.slice(input.args.indexOf("--")));
        return execute(input).pipe(
          Effect.map((result) => ({ ...result, stdout: stdoutByBoundary[boundary] })),
        );
      };

      const baseline = yield* captureDelegatedTaskGitBaseline(executeIgnoringPathspec, root);
      assert.deepEqual(baseline.entries, []);
      assert.deepEqual(baseline.ignored, []);
      const delta = yield* compareDelegatedTaskGitBaseline(executeIgnoringPathspec, root, baseline);
      assert.deepEqual(delta.files, []);
      assert.equal(delta.patch, "");
      const expectedPathspecs = Array.from({ length: boundary === "--others" ? 3 : 2 }, () => [
        "--",
        ":(top)",
        ":(top,exclude,literal).agents",
      ]);
      assert.deepEqual(pathspecs, expectedPathspecs);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("compares materialized skip-worktree files without reporting absent sparse paths", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const visible = path.join(root, "visible.txt");
    const absent = path.join(root, "absent.txt");
    yield* fs.writeFileString(visible, "committed\n");
    yield* fs.writeFileString(absent, "sparse\n");
    yield* git("add", "visible.txt", "absent.txt");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track files",
    );
    yield* git("update-index", "--skip-worktree", "visible.txt", "absent.txt");
    yield* fs.remove(absent);
    yield* fs.writeFileString(visible, "launch\n");
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    yield* fs.writeFileString(visible, "task edit\n");

    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepInclude(delta, { files: ["visible.txt"], additions: 1, deletions: 1 });
    assert.include(delta.patch, "@@ -1,1 +1,1 @@\n-launch\n+task edit\n");
    assert.deepEqual(
      baseline.entries.map(({ path }) => path),
      ["visible.txt"],
    );
    assert.include((yield* git("ls-files", "-t", "visible.txt")).stdout, "S visible.txt");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("writes one Git numstat row per added, modified, mode-changed, or deleted file", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const added = "receipt-review-missing-file.txt";
    yield* git("config", "core.autocrlf", "false");
    yield* git("config", "core.filemode", "false");
    for (const file of ["deleted.txt", "mode.txt", "modified.txt"]) {
      yield* fs.writeFileString(path.join(root, file), "before\n", { mode: 0o644 });
    }
    yield* git("add", ".");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track files",
    );
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);

    yield* fs.writeFileString(path.join(root, added), "added\n");
    yield* fs.writeFileString(path.join(root, "modified.txt"), "edited\n");
    yield* fs.writeFileString(path.join(root, "mode.txt"), "mode and content\nextra\n");
    yield* git("add", "mode.txt");
    yield* git("update-index", "--chmod=+x", "mode.txt");
    yield* fs.remove(path.join(root, "deleted.txt"));

    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    const result = yield* execute({
      operation: "ReceiptTest.numstat",
      cwd: root,
      args: ["-c", "core.quotePath=false", "apply", "--numstat", "-z"],
      stdin: delta.patch,
      allowNonZeroExit: true,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(result.stdout.split("\0"), [
      "0\t1\tdeleted.txt",
      "2\t1\tmode.txt",
      "1\t1\tmodified.txt",
      `1\t0\t${added}`,
      "",
    ]);
    assert.notMatch(delta.patch, /^(?:=+$|(?:---|\+\+\+) .*[\t]$)/m);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("detects a same-size tracked edit after restoring its modification time", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const file = path.join(root, "tracked.txt");
    const timestamp = 1_700_000_000;
    yield* git("config", "core.autocrlf", "false");
    yield* fs.writeFileString(file, "one\n");
    yield* fs.utimes(file, timestamp, timestamp);
    yield* git("add", "tracked.txt");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track file",
    );
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    const original = yield* Effect.promise(() => NodeFSP.lstat(file, { bigint: true }));

    yield* fs.utimes(file, timestamp + 1, timestamp + 1);
    yield* fs.utimes(file, timestamp, timestamp);
    const touched = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(touched.files, []);

    yield* fs.writeFileString(file, "two\n");
    yield* fs.utimes(file, timestamp, timestamp);
    const edited = yield* Effect.promise(() => NodeFSP.lstat(file, { bigint: true }));
    assert.equal(edited.mtimeNs, original.mtimeNs);
    assert.equal(edited.birthtimeNs, original.birthtimeNs);
    assert.equal(edited.size, original.size);

    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(delta.files, ["tracked.txt"]);
    assert.equal(delta.additions, 1);
    assert.equal(delta.deletions, 1);
    assert.include(delta.patch, "-one\n+two\n");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each([
  ["item with item/child", "item", "item/child"],
  ["dir/child with dir", "dir/child", "dir"],
  ["empty with an empty directory", "empty", undefined],
] as const)("reports the replacement of %s", ([, removed, added]) =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    yield* git("config", "core.autocrlf", "false");
    const oldFile = path.join(root, removed);
    yield* fs.makeDirectory(path.dirname(oldFile), { recursive: true });
    yield* fs.writeFileString(oldFile, "before\n");
    yield* git("add", "--", removed);
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track leaf",
    );
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);

    yield* fs.remove(oldFile);
    if (added === undefined) {
      yield* fs.makeDirectory(oldFile);
    } else {
      const newFile = path.join(root, added);
      if (removed.startsWith(`${added}/`)) yield* fs.remove(newFile, { recursive: true });
      yield* fs.makeDirectory(path.dirname(newFile), { recursive: true });
      yield* fs.writeFileString(newFile, "after\n");
    }

    for (const staged of [false, true]) {
      if (staged) yield* git("add", "-A");
      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(
        delta.files,
        (added === undefined ? [removed] : [removed, added]).toSorted(),
      );
      assert.include(delta.patch, "+++ /dev/null\n");
      assert.include(delta.patch, "-before\n");
      const rows = [`0\t1\t${removed}`];
      if (added !== undefined) {
        assert.include(delta.patch, "--- /dev/null\n");
        assert.include(delta.patch, "+after\n");
        rows.push(`1\t0\t${added}`);
      }
      const result = yield* execute({
        operation: "ReceiptTest.numstat",
        cwd: root,
        args: ["-c", "core.quotePath=false", "apply", "--numstat", "-z"],
        stdin: delta.patch,
        allowNonZeroExit: true,
      });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(result.stdout.split("\0").toSorted(), ["", ...rows.toSorted()]);
    }

    if (added !== undefined) {
      const stagedBaseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.equal(stagedBaseline.state, "captured");
      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, stagedBaseline);
      assert.deepEqual(delta.files, []);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it("rejects embedded NULs in saved Git patch paths", () => {
  assert.isUndefined(delegatedReceiptPatchFile('diff --git "a/x\\000y" "b/x\\000y"'));
  assert.isUndefined(delegatedReceiptPatchFile('diff --git "a/x\0y" "b/x\0y"'));
  assert.isUndefined(delegatedReceiptPatchFile("diff --git a/x\0y b/x\0y"));
});

it.live("round-trips Git C-style receipt filenames through Git and the saved header parser", () =>
  Effect.gen(function* () {
    const { execute: runGit, root } = yield* initCheckout();
    const files = ["bell\x07\x08\x0b\x0c\x1b\x7f.txt", "café.txt", "ctrl\x01.txt"];
    const baseline = yield* captureDelegatedTaskGitBaseline(runGit, root);
    const blob = yield* runGit({
      operation: "ReceiptTest.hashObject",
      cwd: root,
      args: ["hash-object", "-w", "--stdin"],
      stdin: "added\n",
    });
    const oid = blob.stdout.trim();
    // Git for Windows rejects these index paths, so supply their raw staged records.
    const execute: typeof runGit = (input) =>
      runGit(input).pipe(
        Effect.map((result) =>
          input.args.includes("diff") && input.args.includes("--cached")
            ? {
                ...result,
                stdout: files
                  .map((file) => `:000000 100644 ${"0".repeat(oid.length)} ${oid} A\0${file}\0`)
                  .join(""),
              }
            : result,
        ),
      );
    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(delta.files, files);
    const result = yield* execute({
      operation: "ReceiptTest.numstat",
      cwd: root,
      args: ["-c", "core.quotePath=false", "apply", "--numstat", "-z"],
      stdin: delta.patch,
      allowNonZeroExit: true,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, files.map((file) => `1\t0\t${file}\0`).join(""));
    const headers = delta.patch.split("\n").filter((line) => line.startsWith("diff --git "));
    assert.deepEqual(headers.map(delegatedReceiptPatchFile), files);
    for (const escape of ["\\u0001", "\\01", "\\400", "\\377", "\\007"]) {
      assert.isUndefined(
        delegatedReceiptPatchFile(`diff --git "a/${escape}.txt" "b/${escape}.txt"`),
      );
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("rejects a complete patch larger than the receipt persistence cap", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    const contents = `${"x".repeat(100)}\n`.repeat(2_400);
    for (let index = 0; index < 9; index++) {
      yield* fs.writeFileString(path.join(root, `large-${index}.txt`), contents);
    }

    const result = yield* Effect.result(compareDelegatedTaskGitBaseline(execute, root, baseline));
    if (result._tag === "Success") return assert.fail("An oversized patch was accepted");
    assert.equal(result.failure._tag, "GitReceiptError");
    assert.include(result.failure.message, "saved patch limit");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("reports deletion of an empty file captured at launch", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const file = path.join(root, "empty");
    yield* fs.writeFileString(file, "");
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    yield* fs.remove(file);
    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(delta.files, ["empty"]);
    assert.include(delta.patch, "diff --git a/empty b/empty\ndeleted file mode 100644\n");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["lf", "divergent", "binary", "empty", "many-lines"] as const)(
  "reports a staged deletion with a surviving working copy (%s)",
  (kind) =>
    Effect.gen(function* () {
      const { fs, path, execute: runGit, root } = yield* initCheckout();
      const execute = withAutoCrlf(runGit, "false");
      const file = path.join(root, "tracked.txt");
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const contents =
        kind === "empty"
          ? ""
          : kind === "binary"
            ? "\0bytes"
            : kind === "many-lines"
              ? "keep\n".repeat(8_200)
              : "keep\nbefore\n";
      yield* fs.writeFileString(file, contents);
      yield* git("add", "tracked.txt");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Track file",
      );
      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isEmpty(baseline.entries);
      yield* git("rm", "--cached", "tracked.txt");

      if (kind === "divergent") {
        yield* fs.writeFileString(file, "keep\nafter\n");
        const result = yield* Effect.result(
          compareDelegatedTaskGitBaseline(execute, root, baseline),
        );
        if (result._tag === "Success")
          return assert.fail("A divergent staged deletion was accepted");
        assert.equal(result.failure._tag, "GitReceiptError");
        assert.include(result.failure.message, "divergent staged and working content");
      } else {
        const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
        assert.deepEqual(delta.files, ["tracked.txt"]);
        assert.equal(delta.additions, 0);
        assert.equal(delta.deletions, kind === "lf" ? 2 : kind === "many-lines" ? 8_200 : 0);
        const header = "diff --git a/tracked.txt b/tracked.txt\ndeleted file mode 100644\n";
        assert.isTrue(delta.patch.startsWith(header));
        if (kind === "binary") {
          assert.equal(delta.patch, header + "Binary files a/tracked.txt and /dev/null differ\n");
        } else if (kind === "empty") {
          assert.equal(delta.patch, header);
        } else {
          assert.include(delta.patch, "--- a/tracked.txt\n+++ /dev/null\n");
          if (kind === "lf") assert.include(delta.patch, "-keep\n-before\n");
        }
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("rejects an over-limit tracked file removed from the index", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const file = path.join(root, "tracked.txt");
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const contents = "0123456789abcde\n".repeat(16_385);
    yield* fs.writeFileString(file, contents);
    yield* git("add", "tracked.txt");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track over-limit file",
    );
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.isEmpty(baseline.entries);
    yield* git("rm", "--cached", "tracked.txt");

    const result = yield* Effect.result(compareDelegatedTaskGitBaseline(execute, root, baseline));
    assert.equal(
      result._tag,
      "Failure",
      result._tag === "Success"
        ? `Receipt reported ${result.success.additions} additions and ${result.success.deletions} deletions.`
        : undefined,
    );
    if (result._tag === "Failure") {
      assert.equal(result.failure._tag, "GitReceiptError");
      assert.include(result.failure.message, "snapshot limits");
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["tracked", "staged", "untracked"] as const)(
  "shows both destinations of a %s symlink retarget without dereferencing it",
  (kind) =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const name = "redirect";
      const link = path.join(root, name);
      const before = "../outside-old-target";
      const after = "../outside-new-target";
      const platform = yield* HostProcess.Platform;
      const nativeLink = platform !== "win32";
      yield* git("config", "core.symlinks", String(nativeLink));
      let destination = before;
      if (!nativeLink) {
        // Git can use a plain-file checkout of a symlink on Windows without Developer Mode.
        const actual = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const lstat = vi.mocked(NodeFSP.lstat).mockImplementation(async (file, options) => {
              const stat = await actual.lstat(file, options);
              return file === link && stat !== undefined
                ? Object.assign(stat, { isFile: () => false, isSymbolicLink: () => true })
                : stat;
            });
            const readlink = vi
              .mocked(NodeFSP.readlink)
              .mockImplementation((file, options) =>
                file === link
                  ? Promise.resolve(Buffer.from(destination))
                  : actual.readlink(file, options),
              );
            const open = vi
              .mocked(NodeFSP.open)
              .mockImplementation((file, ...args) =>
                file === link
                  ? Promise.reject(
                      new Error("Receipt opened a symlink instead of reading its target"),
                    )
                  : actual.open(file, ...args),
              );
            return [lstat, readlink, open] as const;
          }),
          (mocks) => Effect.sync(() => mocks.forEach((mock) => mock.mockReset())),
        );
      }
      const setDestination = (target: string) =>
        nativeLink
          ? Effect.promise(() => NodeFSP.symlink(target, link, "file"))
          : fs.writeFileString(link, target);
      const stageLink = Effect.gen(function* () {
        if (nativeLink) {
          yield* git("add", "--", name);
        } else {
          const oid = (yield* git("hash-object", "-w", "--no-filters", "--", name)).stdout.trim();
          yield* git("update-index", "--add", "--cacheinfo", `120000,${oid},${name}`);
        }
      });

      yield* setDestination(before);
      if (kind !== "untracked") {
        yield* stageLink;
        yield* git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "Track link",
        );
      }
      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      if (nativeLink) yield* fs.remove(link);
      destination = after;
      yield* setDestination(after);
      if (kind === "staged") yield* stageLink;

      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(delta.files, [name]);
      assert.include(delta.patch, `-${before}\n`);
      assert.include(delta.patch, `+${after}\n`);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["unstaged", "staged"] as const)(
  "preserves the Git symlink mode for a plain-file retarget (%s)",
  (kind) =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const name = "pointer";
      const file = path.join(root, name);
      const before = "old-destination";
      const after = "new-destination";
      yield* git("config", "core.symlinks", "false");
      yield* fs.writeFileString(file, before);
      const oid = (yield* git("hash-object", "-w", "--", name)).stdout.trim();
      yield* git("update-index", "--add", "--cacheinfo", `120000,${oid},${name}`);
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Track symlink",
      );

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      yield* fs.writeFileString(file, after);
      if (kind === "staged") {
        yield* git("add", "--", name);
        assert.match((yield* git("ls-files", "--stage", "--", name)).stdout, /^120000 /);
      }

      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(delta.files, [name]);
      assert.include(delta.patch, `-${before}\n`);
      assert.include(delta.patch, `+${after}\n`);
      assert.notInclude(delta.patch, "old mode");
      assert.notInclude(delta.patch, "new mode");
      assert.deepEqual(baseline.entries, [], "A clean plain-file symlink needs no launch snapshot");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each([
  ["unstaged", "100644", "120000", "different"],
  ["unstaged", "100644", "120000", "same"],
  ["unstaged", "120000", "100644", "different"],
  ["unstaged", "120000", "100644", "same"],
  ["staged", "100644", "120000", "different"],
  ["staged", "100644", "120000", "same"],
  ["staged", "120000", "100644", "different"],
  ["staged", "120000", "100644", "same"],
  ["unstaged", "100755", "120000", "different"],
  ["unstaged", "100755", "120000", "same"],
  ["staged", "100755", "120000", "different"],
  ["staged", "100755", "120000", "same"],
  ["staged", "120000", "100755", "different"],
  ["staged", "120000", "100755", "same"],
  ["pre-staged", "100755", "120000", "different"],
  ["pre-staged", "100755", "120000", "same"],
  ["pre-staged", "100644", "120000", "different"],
] as const)(
  "produces an applicable %s file-type transition patch (%s to %s, %s blob)",
  ([kind, oldMode, newMode, blob]) =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const name = "pointer";
      const file = path.join(root, name);
      const before = "old-destination";
      const after = blob === "same" ? before : "new-destination";
      const nativeLink = (yield* HostProcess.Platform) !== "win32";
      let emulatedTarget: string | undefined;
      yield* git("config", "core.symlinks", "true");
      yield* git("config", "core.filemode", "false");
      if (!nativeLink) {
        // Windows may require elevated permission to create real symlinks.
        const actual = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const lstat = vi.mocked(NodeFSP.lstat).mockImplementation(async (name, options) => {
              const stat = await actual.lstat(name, options);
              return name === file && stat !== undefined && emulatedTarget !== undefined
                ? Object.assign(stat, { isFile: () => false, isSymbolicLink: () => true })
                : stat;
            });
            const readlink = vi
              .mocked(NodeFSP.readlink)
              .mockImplementation((name, options) =>
                name === file && emulatedTarget !== undefined
                  ? Promise.resolve(Buffer.from(emulatedTarget))
                  : actual.readlink(name, options),
              );
            return [lstat, readlink] as const;
          }),
          (mocks) => Effect.sync(() => mocks.forEach((mock) => mock.mockReset())),
        );
      }
      const write = (mode: string, content: string) =>
        Effect.gen(function* () {
          yield* fs.remove(file, { force: true });
          emulatedTarget = mode === "120000" ? content : undefined;
          if (nativeLink && mode === "120000") {
            yield* Effect.promise(() => NodeFSP.symlink(content, file, "file"));
          } else {
            yield* fs.writeFileString(file, content, { mode: mode === "100755" ? 0o755 : 0o644 });
          }
        });
      const stage = (mode: string) =>
        Effect.gen(function* () {
          if (nativeLink && mode === "120000") {
            yield* git("add", "--", name);
          } else {
            const oid = (yield* git("hash-object", "-w", "--no-filters", "--", name)).stdout.trim();
            yield* git("update-index", "--add", "--cacheinfo", `${mode},${oid},${name}`);
          }
        });

      const headMode =
        kind === "pre-staged" ? (oldMode === "100755" ? "100644" : "100755") : oldMode;
      yield* write(headMode, before);
      yield* stage(headMode);
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Base",
      );
      if (kind === "pre-staged") {
        yield* write(oldMode, before);
        yield* stage(oldMode);
      }
      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      if (kind === "pre-staged") {
        assert.deepInclude(baseline.entries[0], { path: name, mode: oldMode });
      } else {
        assert.isEmpty(baseline.entries);
      }
      yield* write(newMode, after);
      if (kind !== "unstaged") {
        yield* stage(newMode);
        yield* write(oldMode, before);
      }

      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepInclude(delta, { files: [name], additions: 1, deletions: 1 }, delta.patch);
      assert.include(delta.patch, `diff --git a/${name} b/${name}\ndeleted file mode ${oldMode}\n`);
      assert.include(delta.patch, `diff --git a/${name} b/${name}\nnew file mode ${newMode}\n`);
      assert.include(delta.patch, `-${before}\n`);
      assert.include(delta.patch, `+${after}\n`);

      if (kind === "staged" && oldMode === "100755") {
        const baselineWithStagedSymlink = yield* captureDelegatedTaskGitBaseline(execute, root);
        assert.deepInclude(baselineWithStagedSymlink.entries[0], { path: name, mode: oldMode });
      }

      yield* git("reset", "--mixed", "HEAD");
      if (kind === "pre-staged") yield* stage(oldMode);
      const checked = yield* execute({
        operation: "ReceiptTest.checkFileTypeTransition",
        cwd: root,
        args: ["apply", "--cached", "--check"],
        stdin: delta.patch,
        allowNonZeroExit: true,
      });
      assert.equal(checked.exitCode, 0, checked.stderr);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

function withAutoCrlf(
  execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
  value: string,
): GitVcsDriver.GitVcsDriver["Service"]["execute"] {
  return (input) => execute({ ...input, args: ["-c", `core.autocrlf=${value}`, ...input.args] });
}

it.live.each(["tracked edit", "untracked edit", "tracked deletion", "divergent edit"] as const)(
  "uses the launch preimage when staging a task change over setup bytes (%s)",
  (kind) =>
    Effect.gen(function* () {
      const { fs, path, execute: runGit, root } = yield* initCheckout();
      const execute = withAutoCrlf(runGit, "false");
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const name = kind === "untracked edit" ? "untracked" : "tracked";
      const file = path.join(root, name);
      if (name === "tracked") {
        yield* fs.writeFileString(file, "base\n");
        yield* git("add", "--", name);
        yield* git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "Track file",
        );
      }
      const setup = name === "tracked" ? "base\nsetup\n" : "setup\n";
      yield* fs.writeFileString(file, setup);
      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      const deleted = kind === "tracked deletion";
      if (deleted) {
        yield* fs.remove(file);
      } else {
        yield* fs.writeFileString(file, setup + "task\n");
      }

      const unstaged =
        kind === "tracked edit"
          ? yield* compareDelegatedTaskGitBaseline(execute, root, baseline)
          : undefined;
      yield* git("add", "-A");
      if (kind === "divergent edit") {
        yield* fs.writeFileString(file, setup + "task\nworking\n");
        const result = yield* Effect.result(
          compareDelegatedTaskGitBaseline(execute, root, baseline),
        );
        if (result._tag === "Success") return assert.fail("Divergent final content was accepted");
        assert.equal(result.failure._tag, "GitReceiptError");
        assert.include(result.failure.message, "divergent staged and working content");
        return;
      }

      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      if (unstaged !== undefined) assert.deepEqual(delta, unstaged);
      const additions = deleted ? 0 : 1;
      const deletions = deleted ? 2 : 0;
      assert.deepInclude(delta, { files: [name], additions, deletions });
      if (deleted) {
        assert.include(delta.patch, "-base\n-setup\n");
      } else {
        assert.include(delta.patch, "+task\n");
        assert.notInclude(delta.patch, "+setup\n");
      }
      const numstat = yield* execute({
        operation: "ReceiptTest.numstat",
        cwd: root,
        args: ["-c", "core.quotePath=false", "apply", "--numstat", "-z"],
        stdin: delta.patch,
      });
      assert.equal(numstat.stdout, `${additions}\t${deletions}\t${name}\0`);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["lf", "crlf", "over-limit", "divergent", "matching"] as const)(
  "accounts for staged content separately from working bytes (%s)",
  (kind) =>
    Effect.gen(function* () {
      const { fs, path, execute: runGit, root } = yield* initCheckout();
      const execute = withAutoCrlf(runGit, kind === "crlf" ? "true" : "false");
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const file = path.join(root, "tracked.txt");
      const eol = kind === "crlf" ? "\r\n" : "\n";
      const before = `keep${eol}before${eol}`;
      yield* fs.writeFileString(file, before);
      yield* git("add", "tracked.txt");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Track file",
      );
      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isEmpty(baseline.entries);

      const staged =
        kind === "over-limit" ? "0123456789abcde\n".repeat(16_385) : `keep${eol}staged${eol}`;
      yield* fs.writeFileString(file, staged);
      yield* git("add", "tracked.txt");
      if (kind !== "matching") {
        yield* fs.writeFileString(file, kind === "divergent" ? "keep\nworking\n" : before);
      }

      const result = yield* Effect.result(compareDelegatedTaskGitBaseline(execute, root, baseline));
      if (kind === "over-limit" || kind === "divergent") {
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") assert.equal(result.failure._tag, "GitReceiptError");
      } else {
        if (result._tag === "Failure") return assert.fail(result.failure.message);
        const { files, patch, additions, deletions } = result.success;
        assert.deepEqual(
          { files, additions, deletions },
          { files: ["tracked.txt"], additions: 1, deletions: 1 },
          patch,
        );
        assert.include(patch, " keep\n-before\n+staged\n");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("compares new staged content against the staged blob captured at launch", () =>
  Effect.gen(function* () {
    const { fs, path, execute: runGit, root } = yield* initCheckout();
    const execute = withAutoCrlf(runGit, "false");
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const file = path.join(root, "tracked.txt");
    yield* fs.writeFileString(file, "committed\n");
    yield* git("add", "tracked.txt");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track file",
    );

    yield* fs.writeFileString(file, "staged at launch\n");
    yield* git("add", "tracked.txt");
    yield* fs.writeFileString(file, "working at launch\n");
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);

    yield* fs.writeFileString(file, "staged by task\n");
    yield* git("add", "tracked.txt");
    yield* fs.writeFileString(file, "working at launch\n");
    const edited = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.include(edited.patch, "-staged at launch\n+staged by task\n");

    yield* git("reset", "HEAD", "--", "tracked.txt");
    const restored = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.include(restored.patch, "-staged at launch\n+committed\n");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["unchanged", "legacy fingerprint", "edited"] as const)(
  "compares launch files that become ignored (%s)",
  (kind) =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const textFile = path.join(root, "ignored-later.txt");
      const files = ["ignored-later.bin", "ignored-later.txt"];
      yield* fs.writeFileString(textFile, "launch\n");
      yield* fs.writeFileString(path.join(root, "ignored-later.bin"), "binary\0bytes");
      if (kind !== "legacy fingerprint") {
        files.push("ignored-later.big");
        yield* fs.writeFileString(path.join(root, "ignored-later.big"), "a".repeat(256 * 1024 + 1));
      }

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.sameMembers(
        baseline.entries.map((entry) => entry.path),
        files,
      );
      const comparisonBaseline =
        kind === "legacy fingerprint"
          ? {
              ...baseline,
              entries: baseline.entries.map((entry) => ({ ...entry, fingerprint: "0".repeat(64) })),
            }
          : baseline;

      yield* fs.writeFileString(path.join(root, ".gitignore"), "ignored-later.*\n");
      if (kind === "edited") yield* fs.writeFileString(textFile, "task edit\n");

      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, comparisonBaseline);
      assert.deepEqual(
        delta.files,
        kind === "edited" ? [".gitignore", "ignored-later.txt"] : [".gitignore"],
      );
      if (kind === "edited") {
        const header = "diff --git a/ignored-later.txt b/ignored-later.txt\n";
        assert.equal(
          delta.patch.slice(delta.patch.indexOf(header)),
          header +
            "--- a/ignored-later.txt\n+++ b/ignored-later.txt\n@@ -1,1 +1,1 @@\n-launch\n+task edit\n",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["small", "crlf", "over-limit"] as const)(
  "handles ignored files that survive removal from the index (%s)",
  (size) =>
    Effect.gen(function* () {
      const { fs, path, execute: runGit, root } = yield* initCheckout();
      const execute = withAutoCrlf(runGit, size === "crlf" ? "true" : "false");
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const file = path.join(root, "ignored.txt");
      const contents =
        size === "crlf"
          ? "keep\r\n"
          : size === "small"
            ? "keep\n"
            : "0123456789abcde\n".repeat(16_385);
      yield* fs.writeFileString(file, contents);
      yield* fs.writeFileString(path.join(root, ".gitignore"), "ignored.txt\n");
      yield* git("add", "-f", ".gitignore", "ignored.txt");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Track ignored file",
      );
      if (size === "crlf") {
        assert.equal((yield* git("show", "HEAD:ignored.txt")).stdout, "keep\n");
      }
      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isEmpty(baseline.entries);
      yield* git("rm", "--cached", "ignored.txt");
      assert.equal(
        (yield* git("status", "--porcelain=v1", "--untracked-files=all")).stdout.trim(),
        "D  ignored.txt",
      );
      assert.equal(yield* fs.readFileString(file), contents);

      if (size !== "over-limit") {
        const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
        assert.deepInclude(delta, {
          root: baseline.root,
          files: ["ignored.txt"],
          additions: 0,
          deletions: 1,
        });
        assert.include(delta.patch, "deleted file mode 100644\n--- a/ignored.txt\n+++ /dev/null\n");
        assert.include(delta.patch, "-keep\n");
        assert.notInclude(delta.patch, "+keep\r");
      } else {
        const result = yield* Effect.result(
          compareDelegatedTaskGitBaseline(execute, root, baseline),
        );
        if (result._tag === "Success") {
          return assert.fail(
            `Receipt reported ${result.success.additions} additions and ${result.success.deletions} deletions.`,
          );
        }
        assert.equal(result.failure._tag, "GitReceiptError");
        assert.include(result.failure.message, "snapshot limits");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each([
  {
    attributes: "",
    autoCrlf: "true",
    before: "stay\nold\n",
    after: "stay\r\nnew\r\n",
    counts: 1,
    crlf: false,
  },
  {
    attributes: "eol=crlf",
    autoCrlf: "false",
    before: "stay\nold\n",
    after: "stay\r\nnew\r\n",
    counts: 1,
    crlf: false,
  },
  {
    attributes: "-text",
    autoCrlf: "true",
    before: "stay\nold\n",
    after: "stay\r\nold\r\n",
    counts: 2,
    crlf: true,
  },
  {
    attributes: "binary",
    autoCrlf: "true",
    before: "stay\nold\n",
    after: "stay\r\nold\r\n",
    counts: 2,
    crlf: true,
  },
  {
    attributes: "-crlf",
    autoCrlf: "true",
    before: "stay\nold\n",
    after: "stay\r\nold\r\n",
    counts: 2,
    crlf: true,
  },
  {
    attributes: "text=auto",
    autoCrlf: "true",
    before: "stay\r\nold\r\n",
    after: "stay\r\nnew\r\n",
    counts: 1,
    crlf: true,
  },
])("compares clean tracked files using Git EOL rules ($attributes, $autoCrlf)", (fixture) =>
  Effect.gen(function* () {
    const { fs, path, execute: runGit, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      withAutoCrlf(runGit, "false")({ operation: "ReceiptTest.git", cwd: root, args });
    const file = path.join(root, "tracked.txt");
    yield* fs.writeFileString(file, fixture.before);
    yield* git("add", "tracked.txt");
    yield* fs.writeFileString(
      path.join(root, ".gitattributes"),
      fixture.attributes === "" ? "" : `tracked.txt ${fixture.attributes}\n`,
    );
    yield* git("add", ".gitattributes");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track file",
    );
    const execute = withAutoCrlf(runGit, fixture.autoCrlf);
    if (fixture.counts === 1 && !fixture.crlf) {
      yield* fs.writeFileString(file, "stay\r\nold\r\n");
    }
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.isEmpty(baseline.entries);
    yield* fs.writeFileString(file, fixture.after);

    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(delta.files, ["tracked.txt"]);
    assert.equal(delta.additions, fixture.counts, delta.patch);
    assert.equal(delta.deletions, fixture.counts, delta.patch);
    assert.equal(delta.patch.includes("\r"), fixture.crlf);
    if (fixture.counts === 1) {
      const eol = fixture.crlf ? "\r\n" : "\n";
      assert.include(delta.patch, ` stay${eol}-old${eol}+new${eol}`);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("captures and compares dirty tracked files without invoking configured filters", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const file = path.join(root, "tracked.txt");
    const marker = path.join(root, ".git", "receipt-filter-marker");
    yield* fs.writeFileString(file, "committed\n");
    yield* fs.writeFileString(path.join(root, ".gitattributes"), "tracked.txt filter=probe\n");
    yield* git("add", ".gitattributes", "tracked.txt");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track file",
    );
    yield* git("config", "filter.probe.clean", "cat; echo invoked >> .git/receipt-filter-marker");
    yield* git("config", "filter.probe.required", "true");
    const oid = (yield* git("rev-parse", "HEAD:tracked.txt")).stdout.trim();
    yield* git("update-index", "--force-remove", "tracked.txt");
    yield* git("update-index", "--add", "--cacheinfo", `100644,${oid},tracked.txt`);
    const statDirty = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.deepEqual(
      statDirty.entries.map((entry) => entry.path),
      ["tracked.txt"],
    );
    const unchanged = yield* compareDelegatedTaskGitBaseline(execute, root, statDirty);
    assert.isEmpty(unchanged.files);
    yield* fs.writeFileString(file, "launch contents\n");

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    const invokedAtCapture = yield* fs.exists(marker);
    if (invokedAtCapture) yield* fs.remove(marker);
    yield* fs.writeFileString(file, "task contents\n");
    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);

    assert.deepEqual(
      [invokedAtCapture, yield* fs.exists(marker)],
      [false, false],
      "Filter marker created during capture or comparison",
    );
    assert.deepEqual(delta.files, ["tracked.txt"]);
    assert.equal(delta.additions, 1);
    assert.equal(delta.deletions, 1);
    assert.include(delta.patch, "-launch contents\n+task contents\n");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("attributes only task edits to a tracked file expanded by a checkout filter", () =>
  Effect.gen(function* () {
    const { fs, path, execute: runGit, root } = yield* initCheckout();
    const execute = withAutoCrlf(runGit, "false");
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const file = path.join(root, "tracked.txt");
    const marker = path.join(root, ".git", "receipt-filter-marker");
    yield* fs.writeFileString(file, "raw\n");
    yield* fs.writeFileString(path.join(root, ".gitattributes"), "tracked.txt filter=probe\n");
    yield* git("add", ".gitattributes", "tracked.txt");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track file",
    );
    yield* git(
      "config",
      "filter.probe.clean",
      "sed 's/^expanded://'; echo clean >> .git/receipt-filter-marker",
    );
    yield* git(
      "config",
      "filter.probe.smudge",
      "sed 's/^/expanded:/'; echo smudge >> .git/receipt-filter-marker",
    );
    yield* git("config", "filter.probe.required", "true");
    yield* fs.remove(file);
    yield* git("checkout-index", "--index", "tracked.txt");
    assert.equal(yield* fs.readFileString(file), "expanded:raw\n");
    assert.equal((yield* git("show", "HEAD:tracked.txt")).stdout, "raw\n");
    const launchTime = 1_700_000_000;
    yield* fs.utimes(file, launchTime, launchTime);
    yield* git("update-index", "--refresh");
    yield* fs.remove(marker);

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.isFalse(yield* fs.exists(marker));
    const touchedTime = launchTime + 1;
    yield* fs.utimes(file, touchedTime, touchedTime);
    const touched = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.isFalse(yield* fs.exists(marker));
    assert.deepEqual(touched, {
      root: baseline.root,
      files: [],
      additions: 0,
      deletions: 0,
      patch: "",
    });

    yield* fs.writeFileString(file, "expanded:edited\n");
    const edited = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.isFalse(yield* fs.exists(marker));
    assert.deepEqual(edited.files, ["tracked.txt"]);
    assert.equal(edited.additions, 1);
    assert.equal(edited.deletions, 1);
    assert.include(edited.patch, "-expanded:raw\n+expanded:edited\n");

    const legacy = yield* Effect.flip(
      compareDelegatedTaskGitBaseline(execute, root, { ...baseline, entries: [] }),
    );
    assert.include(legacy.message, "no launch snapshot for a filtered file");

    yield* fs.writeFileString(file, "expanded:".repeat(30_000));
    const largeBaseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    yield* fs.writeFileString(file, "expanded:small\n");
    const large = yield* Effect.flip(compareDelegatedTaskGitBaseline(execute, root, largeBaseline));
    assert.include(large.message, "snapshot limits");
    assert.isFalse(yield* fs.exists(marker));
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps clean populated gitlinks out of receipt candidates", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const nested = path.join(root, "nested");
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      execute({
        operation: "ReceiptTest.git",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      });
    yield* fs.makeDirectory(nested);
    yield* git(nested, "init");
    const file = path.join(nested, "tracked.txt");
    yield* fs.writeFileString(file, "nested original\n");
    yield* git(nested, "add", "tracked.txt");
    yield* git(nested, "commit", "-m", "Commit nested file");
    yield* git(root, "add", "--no-warn-embedded-repo", "nested");
    yield* git(root, "commit", "-m", "Track gitlink");

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.isEmpty(baseline.entries);
    yield* fs.writeFileString(file, "nested edit\n");
    const rejected = yield* Effect.flip(compareDelegatedTaskGitBaseline(execute, root, baseline));
    assert.include(rejected.message, "unsupported file type");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("honors tracked executable modes with core.filemode disabled", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const file = path.join(root, "script.sh");
    yield* git("config", "core.filemode", "false");
    yield* fs.writeFileString(file, "original\n", { mode: 0o644 });
    yield* git("add", "script.sh");
    yield* git("update-index", "--chmod=+x", "script.sh");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track executable",
    );
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.isEmpty(baseline.entries);
    yield* fs.writeFileString(file, "task edit\n");

    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(delta.files, ["script.sh"]);
    assert.notMatch(delta.patch, /^(?:old|new) mode /m);
    assert.include(delta.patch, "-original\n+task edit\n");

    const dirtyBaseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.equal(dirtyBaseline.entries[0]?.mode, "100755");
    yield* git("update-index", "--chmod=-x", "script.sh");
    const staged = yield* compareDelegatedTaskGitBaseline(execute, root, dirtyBaseline);
    assert.deepEqual(staged.files, ["script.sh"]);
    assert.include(staged.patch, "old mode 100755\nnew mode 100644\n");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["recreated", "deleted"] as const)(
  "preserves the receipt when staging an empty tracked file %s",
  (change) =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd: root,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const file = path.join(root, "tracked.txt");
      yield* fs.writeFileString(file, "base\n");
      yield* git("add", "tracked.txt");
      yield* git("commit", "-m", "Track file");
      if (change === "recreated") {
        yield* fs.remove(file);
      } else {
        yield* fs.writeFileString(file, "");
      }
      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      if (change === "recreated") {
        yield* fs.writeFileString(file, "");
      } else {
        yield* fs.remove(file);
      }

      const unstaged = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      const modeHeader = change === "recreated" ? "new file" : "deleted file";
      assert.deepInclude(unstaged, {
        files: ["tracked.txt"],
        additions: 0,
        deletions: 0,
        patch: `diff --git a/tracked.txt b/tracked.txt\n${modeHeader} mode 100644\n`,
      });
      yield* git("add", "tracked.txt");
      const staged = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(staged, unstaged);
      const numstat = yield* execute({
        operation: "ReceiptTest.numstat",
        cwd: root,
        args: ["-c", "core.quotePath=false", "apply", "--numstat", "-z"],
        stdin: staged.patch,
      });
      assert.equal(numstat.stdout, "0\t0\ttracked.txt\0");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["added", "modified"] as const)(
  "preserves the receipt for a binary file %s by the task after staging",
  (change) =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd: root,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const file = path.join(root, "asset.bin");
      if (change === "modified") {
        yield* fs.writeFile(file, Uint8Array.of(0, 1, 3));
        yield* git("add", "asset.bin");
        yield* git("commit", "-m", "Track asset");
      }
      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      yield* fs.writeFile(file, Uint8Array.of(0, 1, 2));

      const unstaged = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      const binaryPatch =
        change === "added"
          ? "new file mode 100644\nBinary files /dev/null and b/asset.bin differ\n"
          : "Binary files a/asset.bin and b/asset.bin differ\n";
      assert.deepInclude(unstaged, {
        files: ["asset.bin"],
        additions: 0,
        deletions: 0,
        patch: `diff --git a/asset.bin b/asset.bin\n${binaryPatch}`,
      });
      yield* git("add", "asset.bin");
      const staged = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(staged, unstaged);
      if (change === "added") {
        const numstat = yield* execute({
          operation: "ReceiptTest.numstat",
          cwd: root,
          args: ["apply", "--numstat", "-z"],
          stdin: staged.patch,
        });
        assert.equal(numstat.stdout, "-\t-\tasset.bin\0");
      }

      yield* fs.writeFile(file, Uint8Array.of(0, 1, 4));
      const divergent = yield* Effect.flip(
        compareDelegatedTaskGitBaseline(execute, root, baseline),
      );
      assert.include(divergent.message, "divergent staged and working content");

      if (change === "modified") {
        yield* fs.writeFile(file, Uint8Array.of(0, 1, 3));
        const restored = yield* Effect.result(
          compareDelegatedTaskGitBaseline(execute, root, baseline),
        );
        assert.equal(
          restored._tag,
          "Failure",
          "Accepted staged binary after restoring launch bytes",
        );
        if (restored._tag === "Failure") {
          assert.equal(restored.failure._tag, "GitReceiptError");
          assert.equal(
            restored.failure.message,
            "The delegated worktree receipt cannot represent divergent staged and working content.",
          );
        }
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live.each(["unstaged", "staged"] as const)(
  "enforces the receipt snapshot limit for an %s binary file",
  (state) =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const file = path.join(root, "large.bin");
      const stageIfNeeded = () =>
        state === "staged"
          ? execute({ operation: "ReceiptTest.git", cwd: root, args: ["add", "large.bin"] })
          : Effect.void;
      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      yield* fs.writeFile(file, new Uint8Array(262_144));
      yield* stageIfNeeded();

      const atLimit = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepInclude(atLimit, {
        files: ["large.bin"],
        additions: 0,
        deletions: 0,
        patch:
          "diff --git a/large.bin b/large.bin\nnew file mode 100644\nBinary files /dev/null and b/large.bin differ\n",
      });

      yield* fs.writeFile(file, new Uint8Array(262_145));
      yield* stageIfNeeded();

      const overLimit = yield* Effect.result(
        compareDelegatedTaskGitBaseline(execute, root, baseline),
      );
      assert.equal(overLimit._tag, "Failure", "Accepted binary content beyond the snapshot limit");
      if (overLimit._tag === "Failure") {
        assert.equal(overLimit.failure._tag, "GitReceiptError");
        assert.include(overLimit.failure.message, "snapshot limits");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("reports staged executable-bit changes without a working file change", () =>
  Effect.gen(function* () {
    const { fs, path, execute: runGit, root } = yield* initCheckout();
    const runWithoutAutoCrlf = withAutoCrlf(runGit, "false");
    const execute: typeof runGit = (input) =>
      runWithoutAutoCrlf({ ...input, args: ["-c", "core.filemode=true", ...input.args] });
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const file = path.join(root, "script.sh");
    const binary = path.join(root, "binary.dat");
    yield* fs.writeFileString(file, "original\n", { mode: 0o644 });
    yield* fs.writeFile(binary, Uint8Array.of(0, 255), { mode: 0o644 });
    yield* git("add", "script.sh", "binary.dat");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Track script",
    );
    assert.include((yield* git("config", "--get", "core.filemode")).stdout, "true");
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.isEmpty(baseline.entries);

    const originalMode = (yield* fs.stat(file)).mode;
    assert.equal(originalMode & 0o100, 0);
    const oid = (yield* git("rev-parse", "HEAD:script.sh")).stdout.trim();
    yield* git("update-index", "--chmod=+x", "script.sh");
    assert.include((yield* git("ls-files", "--stage", "script.sh")).stdout, `100755 ${oid} 0`);
    assert.equal((yield* fs.stat(file)).mode, originalMode);
    const enabled = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepInclude(enabled, { files: ["script.sh"], additions: 0, deletions: 0 });
    assert.include(enabled.patch, "old mode 100644\nnew mode 100755\n");

    const stagedBaseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    yield* git("reset", "HEAD", "--", "script.sh");
    const disabled = yield* compareDelegatedTaskGitBaseline(execute, root, stagedBaseline);
    assert.deepInclude(disabled, { files: ["script.sh"], additions: 0, deletions: 0 });
    assert.include(disabled.patch, "old mode 100755\nnew mode 100644\n");

    const binaryOid = (yield* git("rev-parse", "HEAD:binary.dat")).stdout.trim();
    yield* git("update-index", "--chmod=+x", "binary.dat");
    const binaryBaseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.deepInclude(binaryBaseline.entries[0], {
      path: "binary.dat",
      preimage: null,
      indexEntry: `100755 ${binaryOid}`,
    });
    yield* git("reset", "HEAD", "--", "binary.dat");
    assert.include(
      (yield* git("ls-files", "--stage", "binary.dat")).stdout,
      `100644 ${binaryOid} 0`,
    );
    const binaryDisabled = yield* compareDelegatedTaskGitBaseline(execute, root, binaryBaseline);
    assert.deepInclude(binaryDisabled, { files: ["binary.dat"], additions: 0, deletions: 0 });
    assert.include(binaryDisabled.patch, "old mode 100755\nnew mode 100644\n");

    yield* fs.writeFile(binary, Uint8Array.of(0, 254));
    const changedBinary = yield* Effect.flip(
      compareDelegatedTaskGitBaseline(execute, root, binaryBaseline),
    );
    assert.equal(
      changedBinary.message,
      "The delegated worktree receipt cannot represent divergent staged and working content.",
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("captures exactly 256 KiB of dirty preimages and rejects a changed overflow file", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const exact = path.join(root, "a-exact");
    const overflow = path.join(root, "b-overflow");
    const prefix = "0123456789abcde\n".repeat(16383);
    const before = prefix + "0123456789abcde\n";
    yield* fs.writeFileString(exact, before);
    yield* fs.writeFileString(overflow, "outside the budget\n");
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.equal(Buffer.byteLength(before), 256 * 1024);
    assert.equal(baseline.entries[0]?.preimage, before);
    assert.isUndefined(baseline.entries[1]?.preimage);
    yield* fs.writeFileString(exact, prefix + "0123456789ABCDE\n");
    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(delta.files, ["a-exact"]);
    assert.equal(delta.additions, 1);
    assert.equal(delta.deletions, 1);
    assert.include(delta.patch, "+0123456789ABCDE");
    yield* fs.writeFileString(overflow, "changed during the task\n");
    const rejected = yield* Effect.flip(compareDelegatedTaskGitBaseline(execute, root, baseline));
    assert.equal(rejected._tag, "GitReceiptError");
    assert.include(rejected.message, "snapshot limits");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("builds a tracked patch from the bytes read through the verified handle", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const tracked = path.join(root, "tracked.txt");
    yield* fs.writeFileString(tracked, "baseline\n");
    yield* execute({ operation: "ReceiptTest.git", cwd: root, args: ["add", "tracked.txt"] });
    yield* execute({
      operation: "ReceiptTest.git",
      cwd: root,
      args: [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Track fixture",
      ],
    });
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    yield* fs.writeFileString(tracked, "verified\n");
    const { open } = yield* Effect.promise(() =>
      vi.importActual<typeof NodeFSP>("node:fs/promises"),
    );
    const swapAfterRead = vi
      .mocked(NodeFSP.open)
      .mockImplementationOnce(open)
      .mockImplementationOnce(async (name, flags) => {
        const handle = await open(name, flags);
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          await NodeFSP.writeFile(tracked, "later\n");
        };
        return handle;
      });
    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
      Effect.ensuring(Effect.sync(() => swapAfterRead.mockReset())),
    );
    assert.deepEqual(delta.files, ["tracked.txt"]);
    assert.equal(delta.additions, 1);
    assert.equal(delta.deletions, 1);
    assert.include(delta.patch, "-baseline");
    assert.include(delta.patch, "+verified");
    assert.notInclude(delta.patch, "+later");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("rejects a mismatched file handle before reading receipt bytes", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const original = path.join(root, "a-original");
    const other = path.join(root, "b-other");
    yield* fs.writeFileString(original, "first fixture\n");
    yield* fs.writeFileString(other, "second fixture\n");

    const open = NodeFSP.open;
    const mismatch = vi.mocked(open).mockImplementationOnce((_, flags) => open(other, flags));
    const result = yield* captureDelegatedTaskGitBaseline(execute, root).pipe(
      Effect.result,
      Effect.ensuring(Effect.sync(() => mismatch.mockReset())),
    );
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.equal(result.failure._tag, "GitReceiptError");
      assert.include(result.failure.message, "changed");
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("refuses receipt paths with a redirected parent or a non-regular leaf", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root, tmp } = yield* initCheckout();
    const other = path.join(tmp, "other");
    const platform = yield* HostProcess.Platform;
    yield* fs.makeDirectory(other);
    yield* fs.makeDirectory(path.join(root, "directory"));
    yield* fs.writeFileString(path.join(other, "fixture"), "fixture\n");
    yield* Effect.promise(() =>
      NodeFSP.symlink(
        other,
        path.join(root, "redirect"),
        platform === "win32" ? "junction" : "dir",
      ),
    );
    for (const [file, message] of [
      ["redirect/fixture", "redirected parent"],
      ["directory", "unsupported file type"],
    ] as const) {
      const reportFile: typeof execute = (input) =>
        execute(input).pipe(
          Effect.map((output) =>
            input.args.includes("--others") ? { ...output, stdout: `${file}\0` } : output,
          ),
        );
      const rejected = yield* Effect.flip(captureDelegatedTaskGitBaseline(reportFile, root));
      assert.equal(rejected._tag, "GitReceiptError");
      assert.include(rejected.message, message);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("attributes only changes since launch in the linked worktree", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { execute } = yield* GitVcsDriver.GitVcsDriver;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "ec-receipt-git-" });
    const parent = path.join(tmp, "parent");
    const linked = path.join(tmp, "linked");
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd, args });
    yield* fs.makeDirectory(parent);
    yield* git(parent, "init");
    yield* fs.writeFileString(path.join(parent, "restored"), "original\n");
    yield* fs.writeFileString(path.join(parent, "removed"), "delete me\n");
    yield* fs.writeFileString(path.join(parent, "appended"), "original\n");
    yield* git(parent, "add", ".");
    yield* git(
      parent,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Initial",
    );
    yield* git(parent, "worktree", "add", "--detach", linked, "HEAD");
    yield* fs.writeFileString(path.join(parent, "parent-only"), "unrelated\n");
    yield* fs.writeFileString(path.join(linked, "restored"), "dirty before launch\n");
    const setupLines = "setup-only\n".repeat(100);
    yield* fs.writeFileString(path.join(linked, "appended"), `original\n${setupLines}`);
    yield* fs.writeFileString(path.join(linked, "unchanged"), "pre-existing\n");
    yield* fs.writeFileString(path.join(linked, "rewritten"), "before\n");
    yield* fs.writeFileString(path.join(linked, "vanished"), "before\n");
    const identity = yield* resolveDelegatedTaskGitWorktree(execute, linked);
    const expected = { ...identity, kind: "reused" } as const;
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, linked, expected);
    yield* fs.writeFileString(path.join(linked, "restored"), "original\n");
    yield* fs.writeFileString(path.join(linked, "appended"), `original\n${setupLines}child-only\n`);
    yield* fs.writeFileString(path.join(linked, "rewritten"), "after!\n");
    yield* fs.remove(path.join(linked, "vanished"));
    yield* fs.remove(path.join(linked, "removed"));
    yield* fs.writeFileString(path.join(linked, "staged"), "new\n");
    yield* git(linked, "add", "staged");
    yield* fs.makeDirectory(path.join(linked, ".agents"));
    yield* fs.writeFileString(path.join(linked, ".agents", "notes.md"), "excluded\n");

    const delta = yield* compareDelegatedTaskGitBaseline(execute, linked, baseline);
    assert.deepEqual(delta.files, [
      "appended",
      "removed",
      "restored",
      "rewritten",
      "staged",
      "vanished",
    ]);
    assert.equal(delta.additions, 4);
    assert.equal(delta.deletions, 4);
    assert.include(delta.patch, "+child-only");
    assert.notInclude(delta.patch, "+setup-only");
    assert.include(delta.patch, "-dirty before launch");
    assert.include(delta.patch, "+original");
    assert.equal(delta.root, identity.root);

    const wrongCheckout = yield* Effect.result(
      compareDelegatedTaskGitBaseline(execute, parent, baseline),
    );
    assert.isTrue(wrongCheckout._tag === "Failure");
    const replaced = yield* Effect.result(
      verifyDelegatedTaskExistingWorktree(execute, linked, {
        ...expected,
        directoryIdentity: "old directory identity",
      }),
    );
    assert.isTrue(replaced._tag === "Failure");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("diffs launch-to-working-tree after a task commit followed by another unstaged edit", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({
        operation: "ReceiptTest.git",
        cwd: root,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      });
    yield* fs.writeFileString(path.join(root, "tracked.txt"), "initial\n");
    yield* fs.writeFile(path.join(root, "asset.bin"), Uint8Array.of(0, 1, 3));
    yield* fs.writeFileString(path.join(root, "dirty.txt"), "committed\n");
    yield* git("add", "tracked.txt", "asset.bin", "dirty.txt");
    yield* git("commit", "-m", "Base");
    yield* fs.writeFileString(path.join(root, "dirty.txt"), "launch-dirty\n");

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);

    yield* fs.writeFileString(path.join(root, "tracked.txt"), "commit-one\n");
    yield* fs.writeFileString(path.join(root, "added.txt"), "added-commit\n");
    yield* fs.writeFileString(path.join(root, "dirty.txt"), "dirty-commit\n");
    yield* git("add", "tracked.txt", "added.txt", "dirty.txt");
    yield* git("commit", "-m", "Task commit");

    yield* fs.writeFileString(path.join(root, "tracked.txt"), "commit-one\nunstaged-two\n");
    yield* fs.writeFileString(path.join(root, "added.txt"), "added-commit\nadded-two\n");
    yield* fs.writeFileString(path.join(root, "dirty.txt"), "dirty-two\n");

    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(delta.files, ["added.txt", "dirty.txt", "tracked.txt"]);
    assert.include(delta.patch, "diff --git a/added.txt b/added.txt\nnew file mode 100644");
    assert.include(delta.patch, "+added-commit\n+added-two");
    assert.include(delta.patch, "-launch-dirty\n+dirty-two");
    assert.notInclude(delta.patch, "-committed");
    assert.include(delta.patch, "-initial\n+commit-one\n+unstaged-two");

    const numstat = yield* execute({
      operation: "ReceiptTest.numstat",
      cwd: root,
      args: ["-c", "core.quotePath=false", "apply", "--numstat", "-z"],
      stdin: delta.patch,
    });
    assert.equal(
      numstat.stdout,
      ["2\t0\tadded.txt", "1\t1\tdirty.txt", "2\t1\ttracked.txt", ""].join("\0"),
    );

    yield* fs.writeFile(path.join(root, "asset.bin"), Uint8Array.of(0, 1, 2));
    yield* git("add", "asset.bin");
    yield* git("commit", "-m", "Binary commit");
    yield* fs.writeFile(path.join(root, "asset.bin"), Uint8Array.of(0, 1, 4));
    const withBinary = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(withBinary.files, ["added.txt", "asset.bin", "dirty.txt", "tracked.txt"]);
    assert.include(
      withBinary.patch,
      "diff --git a/asset.bin b/asset.bin\nBinary files a/asset.bin and b/asset.bin differ\n",
    );

    yield* git("add", "tracked.txt");
    yield* fs.writeFileString(path.join(root, "tracked.txt"), "divergent\n");
    const divergent = yield* Effect.flip(compareDelegatedTaskGitBaseline(execute, root, baseline));
    assert.equal(divergent._tag, "GitReceiptError");
    assert.include(divergent.message, "divergent staged and working content");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "handles post-commit edits that restore launch text across clean and staged index states",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd: root,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const file = path.join(root, "a.txt");
      yield* fs.writeFileString(file, "launch\n");
      yield* git("add", "a.txt");
      yield* git("commit", "-m", "Launch state");

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);

      yield* fs.writeFileString(file, "commit\n");
      yield* git("add", "a.txt");
      yield* git("commit", "-m", "Task commit");
      yield* fs.writeFileString(file, "launch\n");

      const cleanDelta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(cleanDelta, {
        root: baseline.root,
        files: [],
        additions: 0,
        deletions: 0,
        patch: "",
      });

      yield* fs.writeFileString(file, "second\n");
      yield* git("add", "a.txt");
      yield* fs.writeFileString(file, "launch\n");
      const divergentEdit = yield* Effect.flip(
        compareDelegatedTaskGitBaseline(execute, root, baseline),
      );
      assert.equal(divergentEdit._tag, "GitReceiptError");
      assert.include(divergentEdit.message, "divergent staged and working content");

      yield* git("rm", "-f", "--cached", "a.txt");
      const divergentDelete = yield* Effect.flip(
        compareDelegatedTaskGitBaseline(execute, root, baseline),
      );
      assert.equal(divergentDelete._tag, "GitReceiptError");
      assert.include(divergentDelete.message, "divergent staged and working content");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "preserves pre-launch staged edits across unrelated commits and rejects staged reverts after commit",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd: root,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      yield* fs.writeFileString(path.join(root, "a.txt"), "base\n");
      yield* fs.writeFileString(path.join(root, "b.txt"), "base\n");
      yield* git("add", "a.txt", "b.txt");
      yield* git("commit", "-m", "Base");
      yield* fs.writeFileString(path.join(root, "b.txt"), "pre-staged\n");
      yield* git("add", "b.txt");

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);

      yield* fs.writeFileString(path.join(root, "a.txt"), "a-commit\n");
      yield* git("add", "a.txt");
      yield* git("commit", "--only", "a.txt", "-m", "Commit a only");
      yield* fs.writeFileString(path.join(root, "b.txt"), "b-working\n");

      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(delta.files, ["a.txt", "b.txt"]);
      assert.include(delta.patch, "-base\n+a-commit");
      assert.include(delta.patch, "-pre-staged\n+b-working");

      yield* fs.writeFileString(path.join(root, "b.txt"), "pre-staged\n");
      yield* git("reset", baseline.head, "--", "a.txt");
      const revertedStage = yield* Effect.flip(
        compareDelegatedTaskGitBaseline(execute, root, baseline),
      );
      assert.equal(revertedStage._tag, "GitReceiptError");
      assert.include(revertedStage.message, "divergent staged and working content");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("rejects unresolved merge conflicts during baseline capture and comparison", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({
        operation: "ReceiptTest.git",
        cwd: root,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      });
    const file = path.join(root, "a.txt");
    yield* fs.writeFileString(file, "base\n");
    yield* git("add", "a.txt");
    yield* git("commit", "-m", "Base");
    const baseBranch = (yield* git("branch", "--show-current")).stdout.trim();
    yield* git("checkout", "-b", "branch2");
    yield* fs.writeFileString(file, "theirs\n");
    yield* git("add", "a.txt");
    yield* git("commit", "-m", "Theirs");
    yield* git("checkout", baseBranch);
    yield* fs.writeFileString(file, "ours\n");
    yield* git("add", "a.txt");
    yield* git("commit", "-m", "Ours");

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    const merged = yield* execute({
      operation: "ReceiptTest.merge",
      cwd: root,
      args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "branch2"],
      allowNonZeroExit: true,
    });
    assert.notEqual(merged.exitCode, 0);
    yield* fs.writeFileString(file, "ours\n");
    const unmerged = yield* git("ls-files", "-u");
    assert.include(unmerged.stdout, "a.txt");

    const compareError = yield* Effect.flip(
      compareDelegatedTaskGitBaseline(execute, root, baseline),
    );
    assert.equal(compareError._tag, "GitReceiptError");
    assert.include(compareError.message, "unresolved merge conflicts");

    const captureError = yield* Effect.flip(captureDelegatedTaskGitBaseline(execute, root));
    assert.equal(captureError._tag, "GitReceiptError");
    assert.include(captureError.message, "unresolved merge conflicts");

    yield* git("merge", "--abort");
    const rawConflictExecute: typeof execute = (input) =>
      input.args.includes("diff") && input.args.includes("--cached")
        ? execute(input).pipe(
            Effect.map((result) => ({
              ...result,
              stdout: `:100644 000000 ${baseline.head} ${"0".repeat(40)} U\0a.txt\0`,
            })),
          )
        : execute(input);
    const rawConflictError = yield* Effect.flip(
      compareDelegatedTaskGitBaseline(rawConflictExecute, root, baseline),
    );
    assert.equal(rawConflictError._tag, "GitReceiptError");
    assert.include(rawConflictError.message, "unresolved merge conflicts");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("preserves empty and edited intent-to-add files in receipts", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const file = path.join(root, "intent.txt");
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);

    yield* fs.writeFileString(file, "");
    yield* git("add", "-N", "intent.txt");

    const addedDelta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(addedDelta, {
      root: baseline.root,
      files: ["intent.txt"],
      additions: 0,
      deletions: 0,
      patch: "diff --git a/intent.txt b/intent.txt\nnew file mode 100644\n",
    });
    const numstat = yield* execute({
      operation: "ReceiptTest.numstat",
      cwd: root,
      args: ["-c", "core.quotePath=false", "apply", "--numstat", "-z"],
      stdin: addedDelta.patch,
    });
    assert.equal(numstat.stdout, "0\t0\tintent.txt\0");

    const itaBaseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    const unchangedDelta = yield* compareDelegatedTaskGitBaseline(execute, root, itaBaseline);
    assert.deepEqual(unchangedDelta, {
      root: itaBaseline.root,
      files: [],
      additions: 0,
      deletions: 0,
      patch: "",
    });

    yield* fs.writeFileString(file, "added line\n");
    const editedDelta = yield* compareDelegatedTaskGitBaseline(execute, root, itaBaseline);
    assert.deepEqual(editedDelta.files, ["intent.txt"]);
    assert.equal(editedDelta.additions, 1);
    assert.equal(editedDelta.deletions, 0);
    assert.include(editedDelta.patch, "+added line");

    yield* fs.remove(file);
    const deletedDelta = yield* compareDelegatedTaskGitBaseline(execute, root, itaBaseline);
    assert.deepEqual(deletedDelta, {
      root: itaBaseline.root,
      files: ["intent.txt"],
      additions: 0,
      deletions: 0,
      patch: "diff --git a/intent.txt b/intent.txt\ndeleted file mode 100644\n",
    });
    const deletedFromClean = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(deletedFromClean, {
      root: baseline.root,
      files: [],
      additions: 0,
      deletions: 0,
      patch: "",
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("rejects a directory path whose filesystem identity differs from the captured root", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root, tmp } = yield* initCheckout();
    const target = path.join(tmp, "target");
    const other = path.join(tmp, "other");
    yield* fs.makeDirectory(target);
    yield* fs.makeDirectory(other);
    const identity = yield* resolveDelegatedTaskGitWorktree(execute, root);
    const canonicalTarget = yield* Effect.promise(() => NodeFSP.realpath(target));
    const targetInfo = yield* Effect.promise(() => NodeFSP.stat(canonicalTarget, { bigint: true }));
    const otherInfo = yield* Effect.promise(() => NodeFSP.stat(other, { bigint: true }));

    assert.isTrue(yield* matchesGitReceiptRootDirectory(root, identity));
    assert.isTrue(sameGitReceiptDirectory(canonicalTarget, canonicalTarget));
    assert.notEqual(
      `${targetInfo.dev}:${targetInfo.ino}:${targetInfo.birthtimeNs}`,
      `${otherInfo.dev}:${otherInfo.ino}:${otherInfo.birthtimeNs}`,
    );
    assert.isFalse(
      yield* matchesGitReceiptRootDirectory(target, {
        root: canonicalTarget,
        directoryIdentity: `${otherInfo.dev}:${otherInfo.ino}:${otherInfo.birthtimeNs}/git/common`,
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("reads canonical root directory identity and rejects files or missing paths", () =>
  Effect.gen(function* () {
    const { fs, path, tmp } = yield* initCheckout();
    const first = path.join(tmp, "dir-a");
    const second = path.join(tmp, "dir-b");
    const regularFile = path.join(tmp, "file.txt");
    yield* fs.makeDirectory(first);
    yield* fs.makeDirectory(second);
    yield* fs.writeFileString(regularFile, "not a directory\n");

    const firstIdentity = yield* readGitReceiptDirectoryIdentity(path.join(first, "."));
    const secondIdentity = yield* readGitReceiptDirectoryIdentity(second);
    assert.equal(firstIdentity.root, yield* Effect.promise(() => NodeFSP.realpath(first)));
    assert.notEqual(firstIdentity.directoryIdentity, secondIdentity.directoryIdentity);

    const fileFailure = yield* readGitReceiptDirectoryIdentity(regularFile).pipe(Effect.flip);
    assert.equal(fileFailure._tag, "GitReceiptError");
    const missingFailure = yield* readGitReceiptDirectoryIdentity(
      path.join(tmp, "missing-dir"),
    ).pipe(Effect.flip);
    assert.equal(missingFailure._tag, "GitReceiptError");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("rejects newly visible files that were ignored at launch", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const excludeFile = path.join(root, ".git", "info", "exclude");
    const gitignoreFile = path.join(root, ".gitignore");
    yield* fs.makeDirectory(path.join(root, "dist"), { recursive: true });
    yield* fs.writeFileString(path.join(root, "setup.txt"), "setup\n");
    yield* fs.writeFileString(path.join(root, "keep-ignored.txt"), "keep\n");
    yield* fs.writeFileString(path.join(root, "dist", "nested.txt"), "nested\n");
    yield* fs.writeFileString(gitignoreFile, "dist/\n");
    yield* git("add", ".gitignore");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Ignore dist",
    );
    yield* fs.writeFileString(excludeFile, "setup.txt\nkeep-ignored.txt\n");

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);

    const createdFile = path.join(root, "task-created.txt");
    yield* fs.writeFileString(createdFile, "created\n");
    const createdDelta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(createdDelta.files, ["task-created.txt"]);
    yield* fs.remove(createdFile);

    yield* fs.writeFileString(excludeFile, "keep-ignored.txt\n");
    const unexcludedError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
      Effect.flip,
    );
    assert.equal(unexcludedError._tag, "GitReceiptError");

    yield* fs.writeFileString(excludeFile, "setup.txt\nkeep-ignored.txt\n");
    yield* fs.writeFileString(gitignoreFile, "");
    const nestedDirError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
      Effect.flip,
    );
    assert.equal(nestedDirError._tag, "GitReceiptError");

    yield* fs.writeFileString(gitignoreFile, "dist/\n");
    yield* git("add", "-f", "keep-ignored.txt");
    const forceStagedError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
      Effect.flip,
    );
    assert.equal(forceStagedError._tag, "GitReceiptError");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("disambiguates case-distinct Windows checkouts while matching replaced exact paths", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const lower = {
      root: "C:\\work\\repo",
      gitDir: "C:\\work\\main\\.git\\worktrees\\repo",
      directoryIdentity: "1:10:1/1:11:1/1:1:1",
    };
    const upperDistinct = {
      root: "C:\\work\\Repo",
      gitDir: "C:\\work\\main\\.git\\worktrees\\Repo",
      directoryIdentity: "1:20:2/1:21:2/1:1:1",
    };
    const exactReplaced = {
      root: "C:\\work\\repo",
      gitDir: "C:\\work\\main\\.git\\worktrees\\repo",
      directoryIdentity: "1:30:3/1:31:3/1:1:1",
    };
    const driveLetterReplaced = {
      root: "c:\\work\\repo",
      gitDir: "c:\\work\\main\\.git\\worktrees\\repo",
      directoryIdentity: "1:30:3/1:31:3/1:1:1",
    };
    const upperSameIdentity = {
      root: "C:\\work\\Repo",
      gitDir: "C:\\work\\main\\.git\\worktrees\\Repo",
      directoryIdentity: "1:10:1/1:11:1/1:1:1",
    };
    const legacyNoIdentity = {
      root: "C:\\work\\Repo",
      gitDir: "C:\\work\\main\\.git\\worktrees\\Repo",
    };

    const posixLower = {
      root: "/work/repo",
      gitDir: "/work/main/.git/worktrees/repo",
      directoryIdentity: "1:10:1/1:11:1/1:1:1",
    };
    const posixUpperDistinct = {
      root: "/work/Repo",
      gitDir: "/work/main/.git/worktrees/Repo",
      directoryIdentity: "1:20:2/1:21:2/1:1:1",
    };
    const posixUpperSameIdentity = {
      root: "/work/Repo",
      gitDir: "/work/main/.git/worktrees/Repo",
      directoryIdentity: "1:10:1/1:11:1/1:1:1",
    };
    const posixExactReplaced = {
      root: "/work/repo",
      gitDir: "/work/main/.git/worktrees/repo",
      directoryIdentity: "1:30:3/1:31:3/1:1:1",
    };

    if (platform === "win32") {
      assert.isFalse(sameGitReceiptCheckout(lower, upperDistinct));
      assert.isTrue(sameGitReceiptCheckout(lower, upperSameIdentity));
      assert.isTrue(sameGitReceiptCheckout(lower, legacyNoIdentity));
      assert.isTrue(sameGitReceiptCheckout(lower, exactReplaced));
      assert.isTrue(sameGitReceiptCheckout(lower, driveLetterReplaced));
    }
    assert.isFalse(sameGitReceiptCheckout(posixLower, posixUpperDistinct));
    assert.isTrue(sameGitReceiptCheckout(posixLower, posixUpperSameIdentity));
    assert.isTrue(sameGitReceiptCheckout(posixLower, posixExactReplaced));
  }).pipe(Effect.provide(testLayer)),
);

it.live.each(["truncated", "absent"] as const)(
  "fails closed on new files when launch ignored inventory is %s",
  (inventoryState) =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      yield* fs.writeFileString(path.join(root, "tracked.txt"), "before\n");
      yield* git("add", "tracked.txt");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Track file",
      );

      const { ignored: _, ...capturedBaseline } = yield* captureDelegatedTaskGitBaseline(
        execute,
        root,
      );
      const testBaseline =
        inventoryState === "truncated"
          ? {
              ...capturedBaseline,
              ignoredTruncated: true,
            }
          : capturedBaseline;

      yield* fs.writeFileString(path.join(root, "tracked.txt"), "after\n");
      const trackedDelta = yield* compareDelegatedTaskGitBaseline(execute, root, testBaseline);
      assert.deepEqual(trackedDelta.files, ["tracked.txt"]);

      yield* fs.writeFileString(path.join(root, "newly-visible.txt"), "unknown\n");
      const indeterminate = yield* compareDelegatedTaskGitBaseline(
        execute,
        root,
        testBaseline,
      ).pipe(Effect.flip);
      assert.equal(indeterminate._tag, "GitReceiptError");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "rejects pre-launch ignored files inside mixed untracked directories and ignored nested repos",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const gitignoreFile = path.join(root, ".gitignore");
      const mixedDir = path.join(root, "dir");
      const ignoredRepo = path.join(root, "ignored-repo");
      yield* fs.writeFileString(gitignoreFile, "*.bin\nignored-repo/\n");
      yield* gitIn(root, "add", ".gitignore");
      yield* gitIn(root, "commit", "-m", "Ignore bin and nested repo");

      yield* fs.makeDirectory(mixedDir, { recursive: true });
      yield* fs.writeFileString(path.join(mixedDir, "visible.txt"), "visible\n");
      yield* fs.writeFileString(path.join(mixedDir, "ignored.bin"), "ignored\n");
      yield* fs.makeDirectory(ignoredRepo, { recursive: true });
      yield* gitIn(ignoredRepo, "init");
      yield* fs.writeFileString(path.join(ignoredRepo, "file.txt"), "nested\n");
      yield* gitIn(ignoredRepo, "add", "file.txt");
      yield* gitIn(ignoredRepo, "commit", "-m", "Commit nested");

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.deepEqual(
        baseline.entries.map((entry) => entry.path),
        ["dir/visible.txt"],
      );
      assert.include(baseline.ignored ?? [], "dir/ignored.bin");
      assert.include(baseline.ignored ?? [], "ignored-repo/");

      const newVisibleFile = path.join(mixedDir, "new-visible.txt");
      yield* fs.writeFileString(newVisibleFile, "new\n");
      const createdDelta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(createdDelta.files, ["dir/new-visible.txt"]);
      yield* fs.remove(newVisibleFile);

      yield* gitIn(root, "add", "-f", "dir/ignored.bin");
      const forceStagedFileError = yield* compareDelegatedTaskGitBaseline(
        execute,
        root,
        baseline,
      ).pipe(Effect.flip);
      assert.equal(forceStagedFileError._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "dir/ignored.bin");

      yield* fs.writeFileString(gitignoreFile, "ignored-repo/\n");
      const unignoredFileError = yield* compareDelegatedTaskGitBaseline(
        execute,
        root,
        baseline,
      ).pipe(Effect.flip);
      assert.equal(unignoredFileError._tag, "GitReceiptError");
      yield* fs.writeFileString(gitignoreFile, "*.bin\nignored-repo/\n");

      yield* gitIn(root, "add", "-f", "--no-warn-embedded-repo", "ignored-repo");
      const forceStagedRepoError = yield* compareDelegatedTaskGitBaseline(
        execute,
        root,
        baseline,
      ).pipe(Effect.flip);
      assert.equal(forceStagedRepoError._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "ignored-repo");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "preserves ignored dependency prefixes and limits mixed-directory truncation to that subtree",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      yield* fs.makeDirectory(path.join(root, "src"), { recursive: true });
      yield* fs.makeDirectory(path.join(root, "apps", "web", "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, ".gitignore"),
        "node_modules/\napps/web/node_modules/\n*.bin\nignored-sub/\n",
      );
      yield* fs.writeFileString(path.join(root, "src", "app.ts"), "export const app = 1;\n");
      yield* fs.writeFileString(path.join(root, "apps", "web", "src", "index.ts"), "export {};\n");
      yield* gitIn(root, "add", ".gitignore", "src/app.ts", "apps/web/src/index.ts");
      yield* gitIn(root, "commit", "-m", "Commit workspace structure");

      yield* fs.makeDirectory(path.join(root, "node_modules", "pkg"), { recursive: true });
      yield* fs.writeFileString(path.join(root, "node_modules", "pkg", "a.js"), "a\n");
      yield* fs.writeFileString(path.join(root, "node_modules", "pkg", "b.js"), "b\n");
      yield* fs.makeDirectory(path.join(root, "apps", "web", "node_modules", "dep"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(root, "apps", "web", "node_modules", "dep", "index.js"),
        "dep\n",
      );
      yield* fs.writeFileString(path.join(root, "src", "ignored.bin"), "bin\n");

      const visibleMixed = path.join(root, "dir", "visible.txt");
      yield* fs.makeDirectory(path.join(root, "dir", "node_modules", "nested"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(root, "dir", "ignored-sub"), { recursive: true });
      yield* fs.writeFileString(visibleMixed, "visible\n");
      yield* fs.writeFileString(path.join(root, "dir", "ignored.bin"), "ignored\n");
      yield* fs.writeFileString(
        path.join(root, "dir", "node_modules", "nested", "index.js"),
        "nested\n",
      );
      yield* fs.writeFileString(path.join(root, "dir", "ignored-sub", "deep.txt"), "deep\n");

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isUndefined(baseline.ignoredTruncated);
      assert.deepEqual(baseline.ignored, [
        "apps/web/node_modules/",
        "dir/ignored-sub/",
        "dir/ignored.bin",
        "dir/node_modules/",
        "node_modules/",
        "src/ignored.bin",
      ]);

      const newFeature = path.join(root, "src", "newFeature.ts");
      yield* fs.writeFileString(newFeature, "export const feature = true;\n");
      const featureDelta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(featureDelta.files, ["src/newFeature.ts"]);
      yield* fs.remove(newFeature);

      yield* gitIn(root, "add", "-f", "node_modules/pkg/a.js");
      const forceTopDepError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(forceTopDepError._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "node_modules/pkg/a.js");

      yield* gitIn(root, "add", "-f", "dir/node_modules/nested/index.js");
      const forceMixedDepError = yield* compareDelegatedTaskGitBaseline(
        execute,
        root,
        baseline,
      ).pipe(Effect.flip);
      assert.equal(forceMixedDepError._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "dir/node_modules/nested/index.js");

      const truncatedMixedExecute: typeof execute = (input) =>
        execute(input).pipe(
          Effect.map((result) =>
            input.args.includes("--ignored") &&
            input.args.some((arg) => arg.startsWith(":(top,literal)dir/"))
              ? { ...result, stdoutTruncated: true }
              : result,
          ),
        );
      const subtreeTruncatedBaseline = yield* captureDelegatedTaskGitBaseline(
        truncatedMixedExecute,
        root,
      );
      assert.isUndefined(subtreeTruncatedBaseline.ignoredTruncated);
      assert.include(subtreeTruncatedBaseline.ignored ?? [], "dir/");
      assert.include(subtreeTruncatedBaseline.ignored ?? [], "node_modules/");

      const unrelated = path.join(root, "src", "unrelated.ts");
      yield* fs.writeFileString(unrelated, "export const ok = true;\n");
      yield* fs.writeFileString(visibleMixed, "edited\n");
      const partialDelta = yield* compareDelegatedTaskGitBaseline(
        execute,
        root,
        subtreeTruncatedBaseline,
      );
      assert.deepEqual(partialDelta.files, ["dir/visible.txt", "src/unrelated.ts"]);
      yield* fs.remove(unrelated);
      yield* fs.writeFileString(visibleMixed, "visible\n");

      yield* gitIn(root, "add", "-f", "dir/ignored.bin");
      const collapsedSubtreeError = yield* compareDelegatedTaskGitBaseline(
        execute,
        root,
        subtreeTruncatedBaseline,
      ).pipe(Effect.flip);
      assert.equal(collapsedSubtreeError._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "dir/ignored.bin");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("rejects multiply hard-linked regular files during capture and comparison", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root, tmp } = yield* initCheckout();
    const git = (...args: ReadonlyArray<string>) =>
      execute({ operation: "ReceiptTest.git", cwd: root, args });
    const tracked = path.join(root, "tracked.txt");
    const outsideLink = path.join(tmp, "outside-link.txt");
    yield* fs.writeFileString(tracked, "initial\n");
    yield* git("add", "tracked.txt");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Commit tracked",
    );

    yield* Effect.promise(() => NodeFSP.link(tracked, outsideLink));
    const captureLinkedTracked = yield* captureDelegatedTaskGitBaseline(execute, root).pipe(
      Effect.flip,
    );
    assert.equal(captureLinkedTracked._tag, "GitReceiptError");
    assert.include(captureLinkedTracked.message, "hard links");
    yield* fs.remove(outsideLink);

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    yield* Effect.promise(() => NodeFSP.link(tracked, outsideLink));
    yield* fs.writeFileString(outsideLink, "outside edit\n");
    const compareLinkedTracked = yield* compareDelegatedTaskGitBaseline(
      execute,
      root,
      baseline,
    ).pipe(Effect.flip);
    assert.equal(compareLinkedTracked._tag, "GitReceiptError");
    assert.include(compareLinkedTracked.message, "hard links");
    yield* fs.remove(outsideLink);
    yield* fs.writeFileString(tracked, "initial\n");

    const untrackedLink = path.join(root, "linked-untracked.txt");
    yield* fs.writeFileString(outsideLink, "external\n");
    yield* Effect.promise(() => NodeFSP.link(outsideLink, untrackedLink));
    const compareLinkedUntracked = yield* compareDelegatedTaskGitBaseline(
      execute,
      root,
      baseline,
    ).pipe(Effect.flip);
    assert.equal(compareLinkedUntracked._tag, "GitReceiptError");
    assert.include(compareLinkedUntracked.message, "hard links");
    const captureLinkedUntracked = yield* captureDelegatedTaskGitBaseline(execute, root).pipe(
      Effect.flip,
    );
    assert.equal(captureLinkedUntracked._tag, "GitReceiptError");
    assert.include(captureLinkedUntracked.message, "hard links");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "allows tracked files hard-linked exclusively inside confined node_modules/.pnpm file: mirrors",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root, tmp } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const pkgRelDir = "apps/mobile/modules/ec-highlights";
      const pkgRelFile = `${pkgRelDir}/package.json`;
      const tracked = path.join(root, "apps", "mobile", "modules", "ec-highlights", "package.json");
      yield* fs.makeDirectory(path.dirname(tracked), { recursive: true });
      yield* fs.writeFileString(path.join(root, ".gitignore"), "node_modules/\n");
      yield* fs.writeFileString(
        tracked,
        '{\n  "name": "@egresscode/mobile-highlights-native"\n}\n',
      );
      yield* git("add", ".gitignore", pkgRelFile);
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Commit local module",
      );

      const pnpmRoot = path.join(root, "node_modules", ".pnpm");
      const mirrorDir = path.join(
        pnpmRoot,
        "@egresscode+mobile-highligh_8cc864f2ba5fd7241aac1bcbb057e6bd",
        "node_modules",
        "@egresscode",
        "mobile-highlights-native",
      );
      yield* fs.makeDirectory(mirrorDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(pnpmRoot, "lock.yaml"),
        [
          "lockfileVersion: '9.0'",
          "",
          "packages:",
          "",
          `  '@egresscode/mobile-highlights-native@file:${pkgRelDir}':`,
          `    resolution: {directory: ${pkgRelDir}, type: directory}`,
          "",
        ].join("\n"),
      );
      const mirrorFile = path.join(mirrorDir, "package.json");
      yield* Effect.promise(() => NodeFSP.link(tracked, mirrorFile));

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.deepEqual(baseline.entries, []);

      yield* fs.writeFileString(
        tracked,
        '{\n  "name": "@egresscode/mobile-highlights-native",\n  "version": "1.0.0"\n}\n',
      );
      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(delta.files, [pkgRelFile]);
      assert.include(delta.patch, '+  "version": "1.0.0"');

      const outsideLink = path.join(tmp, "outside-link.txt");
      yield* Effect.promise(() => NodeFSP.link(tracked, outsideLink));
      const captureWithOutsideLink = yield* captureDelegatedTaskGitBaseline(execute, root).pipe(
        Effect.flip,
      );
      assert.equal(captureWithOutsideLink._tag, "GitReceiptError");
      assert.include(captureWithOutsideLink.message, "hard links");
      assert.include(captureWithOutsideLink.message, pkgRelFile);

      const compareWithOutsideLink = yield* compareDelegatedTaskGitBaseline(
        execute,
        root,
        baseline,
      ).pipe(Effect.flip);
      assert.equal(compareWithOutsideLink._tag, "GitReceiptError");
      assert.include(compareWithOutsideLink.message, "hard links");
      assert.include(compareWithOutsideLink.message, pkgRelFile);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "rejects hard-linked tracked files when node_modules mirror is a symlink or junction escaping the checkout",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root, tmp } = yield* initCheckout();
      const platform = yield* HostProcess.Platform;
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const pkgRelDir = "apps/mobile/modules/ec-highlights";
      const pkgRelFile = `${pkgRelDir}/package.json`;
      const tracked = path.join(root, "apps", "mobile", "modules", "ec-highlights", "package.json");
      yield* fs.makeDirectory(path.dirname(tracked), { recursive: true });
      yield* fs.writeFileString(path.join(root, ".gitignore"), "node_modules/\n");
      yield* fs.writeFileString(
        tracked,
        '{\n  "name": "@egresscode/mobile-highlights-native"\n}\n',
      );
      yield* git("add", ".gitignore", pkgRelFile);
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Commit local module",
      );

      const outsideNodeModules = path.join(tmp, "external-node-modules");
      const outsidePnpmRoot = path.join(outsideNodeModules, ".pnpm");
      const outsideMirrorDir = path.join(
        outsidePnpmRoot,
        "@egresscode+mobile-highligh_8cc864f2ba5fd7241aac1bcbb057e6bd",
        "node_modules",
        "@egresscode",
        "mobile-highlights-native",
      );
      yield* fs.makeDirectory(outsideMirrorDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(outsidePnpmRoot, "lock.yaml"),
        [
          "lockfileVersion: '9.0'",
          "",
          "packages:",
          "",
          `  '@egresscode/mobile-highlights-native@file:${pkgRelDir}':`,
          `    resolution: {directory: ${pkgRelDir}, type: directory}`,
          "",
        ].join("\n"),
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(
          outsideNodeModules,
          path.join(root, "node_modules"),
          platform === "win32" ? "junction" : "dir",
        ),
      );
      yield* Effect.promise(() =>
        NodeFSP.link(tracked, path.join(outsideMirrorDir, "package.json")),
      );

      const err = yield* captureDelegatedTaskGitBaseline(execute, root).pipe(Effect.flip);
      assert.equal(err._tag, "GitReceiptError");
      assert.include(err.message, "hard links");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("matches launch ignored prefixes using actual directory case semantics", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
      execute({
        operation: "ReceiptTest.git",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      });
    const actualHostFs = yield* Effect.promise(() =>
      vi.importActual<typeof NodeFSP>("node:fs/promises"),
    );
    const canonicalRoot = yield* Effect.promise(() => actualHostFs.realpath(root));
    const canonicalLowerGit = path.join(canonicalRoot, ".git");
    const canonicalUpperGit = path.join(canonicalRoot, ".GIT");
    const hostCaseInsensitive = yield* Effect.promise(async () => {
      const lowerGit = await actualHostFs.lstat(canonicalLowerGit, { bigint: true });
      const upperGit = await actualHostFs
        .lstat(canonicalUpperGit, { bigint: true })
        .catch(() => undefined);
      if (upperGit === undefined) return false;
      return (
        lowerGit.dev === upperGit.dev &&
        lowerGit.ino === upperGit.ino &&
        lowerGit.birthtimeNs === upperGit.birthtimeNs
      );
    });
    yield* fs.writeFileString(path.join(root, ".gitignore"), "parent/cache/\n");
    yield* gitIn(root, "add", ".gitignore");
    yield* gitIn(root, "commit", "-m", "Ignore parent cache");

    const parentDir = path.join(root, "parent");
    const lowerDir = path.join(parentDir, "cache");
    const upperDir = path.join(parentDir, "CACHE");
    const canonicalLowerDir = path.join(canonicalRoot, "parent", "cache");
    const canonicalUpperDir = path.join(canonicalRoot, "parent", "CACHE");
    const lowerFile = path.join(lowerDir, "old.txt");
    yield* fs.makeDirectory(lowerDir, { recursive: true });
    yield* fs.writeFileString(path.join(parentDir, "ß"), "eszett\n");
    yield* fs.writeFileString(lowerFile, "preexisting\n");

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.deepEqual(baseline.ignored, ["parent/cache/"]);

    // Case-insensitive directory: staging parent/CACHE/old.txt must still be rejected,
    // including when only non-ASCII sibling `parent/ß` remains on disk.
    if (hostCaseInsensitive) {
      yield* gitIn(root, "add", "-f", "parent/CACHE/old.txt");
      const sameFsError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(sameFsError._tag, "GitReceiptError");

      yield* fs.remove(lowerDir, { recursive: true });
      const deletedLowerError = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.mocked(NodeFSP.lstat).mockImplementation(async (file, options) => {
                const target = String(file);
                if (target === path.join(root, ".GIT") || target === canonicalUpperGit) {
                  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
                }
                return actualHostFs.lstat(file, options);
              }),
            ),
            (mock) => Effect.sync(() => mock.mockReset()),
          );
          return yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(Effect.flip);
        }),
      );
      assert.equal(deletedLowerError._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "parent/CACHE/old.txt");
    } else {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.mocked(NodeFSP.lstat).mockImplementation(async (file, options) => {
                const target = String(file);
                if (target === upperDir || target === canonicalUpperDir) {
                  return actualHostFs.lstat(lowerDir, options);
                }
                if (target === path.join(root, ".GIT") || target === canonicalUpperGit) {
                  return actualHostFs.lstat(canonicalLowerGit, options);
                }
                return actualHostFs.lstat(file, options);
              }),
            ),
            (mock) => Effect.sync(() => mock.mockReset()),
          );
          const stagedId = (yield* gitIn(root, "hash-object", "-w", lowerFile)).stdout.trim();
          yield* gitIn(
            root,
            "update-index",
            "--add",
            "--cacheinfo",
            `100644,${stagedId},parent/CACHE/old.txt`,
          );
          const ciError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
            Effect.flip,
          );
          assert.equal(ciError._tag, "GitReceiptError");
        }),
      );
      yield* fs.remove(lowerDir, { recursive: true });
      const deletedLowerOnSensitiveRootError = yield* compareDelegatedTaskGitBaseline(
        execute,
        root,
        baseline,
      ).pipe(Effect.flip);
      assert.equal(deletedLowerOnSensitiveRootError._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "parent/CACHE/old.txt");
    }

    // Case-sensitive directory: parent/CACHE/new.txt is distinct from launch-ignored parent/cache/.
    yield* fs.remove(lowerDir, { recursive: true, force: true });
    yield* fs.makeDirectory(upperDir, { recursive: true });
    const upperNewFile = path.join(upperDir, "new.txt");
    yield* fs.writeFileString(upperNewFile, "case distinct\n");
    yield* gitIn(root, "add", "-f", "parent/CACHE/new.txt");

    const runCaseSensitiveComparison = Effect.gen(function* () {
      if (!hostCaseInsensitive) {
        return yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      }
      return yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.mocked(NodeFSP.lstat).mockImplementation(async (file, options) => {
                const target = String(file);
                if (
                  target === lowerDir ||
                  target === canonicalLowerDir ||
                  target === path.join(root, ".GIT") ||
                  target === canonicalUpperGit
                ) {
                  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
                }
                return actualHostFs.lstat(file, options);
              }),
            ),
            (mock) => Effect.sync(() => mock.mockReset()),
          );
          return yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
        }),
      );
    });

    const distinctDelta = yield* runCaseSensitiveComparison;
    assert.deepEqual(distinctDelta.files, ["parent/CACHE/new.txt"]);
    assert.include(distinctDelta.patch, "diff --git a/parent/CACHE/new.txt b/parent/CACHE/new.txt");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "partitions first-query ignored overflow by subtree without blocking unrelated root files",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const buildDir = path.join(root, "build");
      yield* fs.makeDirectory(buildDir, { recursive: true });
      yield* fs.writeFileString(path.join(root, ".gitignore"), "*.o\n");
      yield* fs.writeFileString(path.join(buildDir, "keep.txt"), "keep\n");
      yield* gitIn(root, "add", ".gitignore", "build/keep.txt");
      yield* gitIn(root, "commit", "-m", "Commit tracked build dir");

      const visibleBuildFile = path.join(buildDir, "visible.txt");
      yield* fs.writeFileString(visibleBuildFile, "visible\n");
      const totalIgnored = 4_097;
      for (let start = 0; start < totalIgnored; start += 256) {
        const end = Math.min(start + 256, totalIgnored);
        yield* Effect.promise(() =>
          Promise.all(
            Array.from({ length: end - start }, (_, offset) =>
              NodeFSP.writeFile(
                path.join(buildDir, `ignored-${String(start + offset).padStart(4, "0")}.o`),
                "o\n",
              ),
            ),
          ),
        );
      }

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isUndefined(baseline.ignoredTruncated);
      assert.deepEqual(baseline.ignored, ["build/"]);
      assert.deepEqual(
        baseline.entries.map((entry) => entry.path),
        ["build/visible.txt"],
      );

      const unrelated = path.join(root, "unrelated.ts");
      yield* fs.writeFileString(unrelated, "export const ok = true;\n");
      yield* fs.writeFileString(visibleBuildFile, "edited\n");
      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(delta.files, ["build/visible.txt", "unrelated.ts"]);

      yield* fs.remove(unrelated);
      yield* fs.writeFileString(visibleBuildFile, "visible\n");
      yield* gitIn(root, "add", "-f", "build/ignored-0000.o");
      const ignoredError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(ignoredError._tag, "GitReceiptError");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("compacts enumerated sibling subtrees on aggregate ignored overflow", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
      execute({
        operation: "ReceiptTest.git",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      });
    const dirA = path.join(root, "a");
    const dirB = path.join(root, "b");
    yield* fs.makeDirectory(dirA, { recursive: true });
    yield* fs.makeDirectory(dirB, { recursive: true });
    yield* fs.writeFileString(path.join(root, ".gitignore"), "*.o\n");
    yield* fs.writeFileString(path.join(dirA, "keep.txt"), "a\n");
    yield* fs.writeFileString(path.join(dirB, "keep.txt"), "b\n");
    yield* gitIn(root, "add", ".gitignore", "a/keep.txt", "b/keep.txt");
    yield* gitIn(root, "commit", "-m", "Commit sibling tracked dirs");

    const countA = 4_096;
    for (let start = 0; start < countA; start += 256) {
      const end = Math.min(start + 256, countA);
      yield* Effect.promise(() =>
        Promise.all(
          Array.from({ length: end - start }, (_, offset) =>
            NodeFSP.writeFile(
              path.join(dirA, `ignored-${String(start + offset).padStart(4, "0")}.o`),
              "a\n",
            ),
          ),
        ),
      );
    }
    yield* fs.writeFileString(path.join(dirB, "ignored-0.o"), "b0\n");
    yield* fs.writeFileString(path.join(dirB, "ignored-1.o"), "b1\n");

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.isUndefined(baseline.ignoredTruncated);
    assert.deepEqual(baseline.ignored, ["a/", "b/ignored-0.o", "b/ignored-1.o"]);

    const unrelated = path.join(root, "unrelated.ts");
    const newB = path.join(dirB, "new.ts");
    yield* fs.writeFileString(unrelated, "export const ok = true;\n");
    yield* fs.writeFileString(newB, "export const b = 1;\n");
    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(delta.files, ["b/new.ts", "unrelated.ts"]);

    yield* fs.remove(unrelated);
    yield* fs.remove(newB);
    yield* gitIn(root, "add", "-f", "a/ignored-0000.o");
    const ignoredAError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
      Effect.flip,
    );
    assert.equal(ignoredAError._tag, "GitReceiptError");
    yield* gitIn(root, "reset", "HEAD", "--", "a/ignored-0000.o");

    yield* gitIn(root, "add", "-f", "b/ignored-0.o");
    const ignoredBError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
      Effect.flip,
    );
    assert.equal(ignoredBError._tag, "GitReceiptError");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "compacts only enumerated child subtrees under a shared parent on aggregate ignored overflow",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const parent = path.join(root, "p");
      const dirs = ["a", "b", "c", "src"].map((name) => path.join(parent, name));
      for (const dir of dirs) {
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(path.join(dir, "keep.txt"), "keep\n");
      }
      yield* fs.writeFileString(path.join(root, ".gitignore"), "*.o\n");
      yield* gitIn(
        root,
        "add",
        ".gitignore",
        "p/a/keep.txt",
        "p/b/keep.txt",
        "p/c/keep.txt",
        "p/src/keep.txt",
      );
      yield* gitIn(root, "commit", "-m", "Commit shared parent tracked dirs");

      const populateIgnored = (dir: string, count: number) =>
        Effect.gen(function* () {
          for (let start = 0; start < count; start += 256) {
            const end = Math.min(start + 256, count);
            yield* Effect.promise(() =>
              Promise.all(
                Array.from({ length: end - start }, (_, offset) =>
                  NodeFSP.writeFile(
                    path.join(dir, `ignored-${String(start + offset).padStart(4, "0")}.o`),
                    "o\n",
                  ),
                ),
              ),
            );
          }
        });
      yield* populateIgnored(dirs[0]!, 2_000);
      yield* populateIgnored(dirs[1]!, 2_000);
      yield* populateIgnored(dirs[2]!, 97);

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isUndefined(baseline.ignoredTruncated);
      assert.include(baseline.ignored ?? [], "p/a/");
      assert.notInclude(baseline.ignored ?? [], "p/");
      assert.include(baseline.ignored ?? [], "p/b/ignored-0000.o");
      assert.include(baseline.ignored ?? [], "p/c/ignored-0000.o");

      const newSrc = path.join(dirs[3]!, "new.ts");
      yield* fs.writeFileString(newSrc, "export const src = 1;\n");
      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(delta.files, ["p/src/new.ts"]);

      yield* fs.remove(newSrc);
      yield* gitIn(root, "add", "-f", "p/a/ignored-0000.o");
      const ignoredAError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(ignoredAError._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "p/a/ignored-0000.o");

      yield* gitIn(root, "add", "-f", "p/c/ignored-0000.o");
      const ignoredCError = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(ignoredCError._tag, "GitReceiptError");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("rejects Unicode case-folded launch-ignored paths such as Greek sigma aliases", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
      execute({
        operation: "ReceiptTest.git",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      });
    const actualHostFs = yield* Effect.promise(() =>
      vi.importActual<typeof NodeFSP>("node:fs/promises"),
    );
    const canonicalRoot = yield* Effect.promise(() => actualHostFs.realpath(root));
    const canonicalLowerGit = path.join(canonicalRoot, ".git");
    const canonicalUpperGit = path.join(canonicalRoot, ".GIT");
    const hostCaseInsensitive = yield* Effect.promise(async () => {
      const lowerGit = await actualHostFs.lstat(canonicalLowerGit, { bigint: true });
      const upperGit = await actualHostFs
        .lstat(canonicalUpperGit, { bigint: true })
        .catch(() => undefined);
      if (upperGit === undefined) return false;
      return (
        lowerGit.dev === upperGit.dev &&
        lowerGit.ino === upperGit.ino &&
        lowerGit.birthtimeNs === upperGit.birthtimeNs
      );
    });

    const parentDir = path.join(root, "parent");
    const upperSigmaDir = path.join(parentDir, "A\u03A3");
    const lowerSigmaDir = path.join(parentDir, "a\u03C3");
    const canonicalUpperSigmaDir = path.join(canonicalRoot, "parent", "A\u03A3");
    yield* fs.makeDirectory(parentDir, { recursive: true });
    yield* fs.writeFileString(path.join(root, ".gitignore"), "parent/A\u03A3/\n");
    yield* fs.writeFileString(path.join(parentDir, "keep"), "keep\n");
    yield* gitIn(root, "add", ".gitignore", "parent/keep");
    yield* gitIn(root, "commit", "-m", "Commit Greek sigma parent keep");

    yield* fs.makeDirectory(upperSigmaDir, { recursive: true });
    const oldFile = path.join(upperSigmaDir, "old.txt");
    yield* fs.writeFileString(oldFile, "preexisting\n");
    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.deepEqual(baseline.ignored, ["parent/A\u03A3/"]);

    if (hostCaseInsensitive) {
      yield* gitIn(root, "add", "-f", "parent/a\u03C3/old.txt");
      yield* fs.remove(upperSigmaDir, { recursive: true });
      const err = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.mocked(NodeFSP.lstat).mockImplementation(async (file, options) => {
                const target = String(file);
                if (target === path.join(root, ".GIT") || target === canonicalUpperGit) {
                  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
                }
                return actualHostFs.lstat(file, options);
              }),
            ),
            (mock) => Effect.sync(() => mock.mockReset()),
          );
          return yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(Effect.flip);
        }),
      );
      assert.equal(err._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "parent/a\u03C3/old.txt");

      yield* fs.makeDirectory(lowerSigmaDir, { recursive: true });
      yield* fs.writeFileString(path.join(lowerSigmaDir, "new.txt"), "case distinct\n");
      yield* gitIn(root, "add", "-f", "parent/a\u03C3/new.txt");
      const distinct = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.mocked(NodeFSP.lstat).mockImplementation(async (file, options) => {
                const target = String(file);
                if (target === upperSigmaDir || target === canonicalUpperSigmaDir) {
                  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
                }
                return actualHostFs.lstat(file, options);
              }),
            ),
            (mock) => Effect.sync(() => mock.mockReset()),
          );
          return yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
        }),
      );
      assert.deepEqual(distinct.files, ["parent/a\u03C3/new.txt"]);
    } else {
      const stagedId = (yield* gitIn(root, "hash-object", "-w", oldFile)).stdout.trim();
      yield* gitIn(
        root,
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${stagedId},parent/a\u03C3/old.txt`,
      );
      yield* fs.remove(upperSigmaDir, { recursive: true });
      const lowerKeep = path.join(parentDir, "keep");
      const upperKeep = path.join(parentDir, "KEEP");
      const canonicalUpperKeep = path.join(canonicalRoot, "parent", "KEEP");
      const err = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.mocked(NodeFSP.lstat).mockImplementation(async (file, options) => {
                const target = String(file);
                if (target === upperKeep || target === canonicalUpperKeep) {
                  return actualHostFs.lstat(lowerKeep, options);
                }
                return actualHostFs.lstat(file, options);
              }),
            ),
            (mock) => Effect.sync(() => mock.mockReset()),
          );
          return yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(Effect.flip);
        }),
      );
      assert.equal(err._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "parent/a\u03C3/old.txt");

      yield* fs.makeDirectory(lowerSigmaDir, { recursive: true });
      yield* fs.writeFileString(path.join(lowerSigmaDir, "new.txt"), "case distinct\n");
      yield* gitIn(root, "add", "-f", "parent/a\u03C3/new.txt");
      const distinct = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(distinct.files, ["parent/a\u03C3/new.txt"]);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "compacts narrowest contributing directory across separate top-level trees on aggregate overflow",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const dirPA = path.join(root, "p", "a");
      const dirQ = path.join(root, "q");
      yield* fs.makeDirectory(dirPA, { recursive: true });
      yield* fs.makeDirectory(dirQ, { recursive: true });
      yield* fs.writeFileString(path.join(root, ".gitignore"), "*.o\n");
      yield* fs.writeFileString(path.join(dirPA, "keep.txt"), "pa\n");
      yield* fs.writeFileString(path.join(dirQ, "keep.txt"), "q\n");
      yield* gitIn(root, "add", ".gitignore", "p/a/keep.txt", "q/keep.txt");
      yield* gitIn(root, "commit", "-m", "Commit separate top-level tracked trees");

      const populate = (dir: string, count: number) =>
        Effect.gen(function* () {
          for (let start = 0; start < count; start += 256) {
            const end = Math.min(start + 256, count);
            yield* Effect.promise(() =>
              Promise.all(
                Array.from({ length: end - start }, (_, offset) =>
                  NodeFSP.writeFile(
                    path.join(dir, `ignored-${String(start + offset).padStart(4, "0")}.o`),
                    "o\n",
                  ),
                ),
              ),
            );
          }
        });
      yield* populate(dirPA, 2_050);
      yield* populate(dirQ, 2_047);

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isUndefined(baseline.ignoredTruncated);
      assert.include(baseline.ignored ?? [], "p/a/");
      assert.notInclude(baseline.ignored ?? [], "p/");
      assert.include(baseline.ignored ?? [], "q/ignored-0000.o");

      const dirPSrc = path.join(root, "p", "src");
      yield* fs.makeDirectory(dirPSrc, { recursive: true });
      yield* fs.writeFileString(path.join(dirPSrc, "new.ts"), "export const pSrc = 1;\n");
      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(delta.files, ["p/src/new.ts"]);

      yield* fs.remove(dirPSrc, { recursive: true });
      yield* gitIn(root, "add", "-f", "p/a/ignored-0000.o");
      const errPA = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(errPA._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "p/a/ignored-0000.o");

      yield* gitIn(root, "add", "-f", "q/ignored-0000.o");
      const errQ = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(errQ._tag, "GitReceiptError");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("descends into unignored directories summarized by Git without blocking new siblings", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
      execute({
        operation: "ReceiptTest.git",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      });
    yield* fs.writeFileString(path.join(root, ".gitignore"), "parent/cache/\n*.o\n");
    yield* gitIn(root, "add", ".gitignore");
    yield* gitIn(root, "commit", "-m", "Commit gitignore for nested ignored content");

    yield* fs.makeDirectory(path.join(root, "parent", "cache"), { recursive: true });
    yield* fs.writeFileString(path.join(root, "parent", "cache", "old"), "old\n");
    yield* fs.makeDirectory(path.join(root, "objs", "deep"), { recursive: true });
    yield* fs.writeFileString(path.join(root, "objs", "deep", "old.o"), "o\n");

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.isUndefined(baseline.ignoredTruncated);
    assert.deepEqual(baseline.ignored, ["objs/deep/old.o", "parent/cache/"]);

    const pNew = path.join(root, "parent", "new.ts");
    const oNew = path.join(root, "objs", "new.ts");
    const dNew = path.join(root, "objs", "deep", "new.ts");
    yield* fs.writeFileString(pNew, "export const p = 1;\n");
    yield* fs.writeFileString(oNew, "export const o = 1;\n");
    yield* fs.writeFileString(dNew, "export const d = 1;\n");
    const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
    assert.deepEqual(delta.files, ["objs/deep/new.ts", "objs/new.ts", "parent/new.ts"]);

    yield* fs.remove(pNew);
    yield* fs.remove(oNew);
    yield* fs.remove(dNew);
    yield* gitIn(root, "add", "-f", "parent/cache/old");
    const errCache = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
      Effect.flip,
    );
    assert.equal(errCache._tag, "GitReceiptError");
    yield* gitIn(root, "reset", "HEAD", "--", "parent/cache/old");

    yield* gitIn(root, "add", "-f", "objs/deep/old.o");
    const errObj = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
      Effect.flip,
    );
    assert.equal(errObj._tag, "GitReceiptError");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "compacts expanded unignored directories on aggregate overflow without disabling root receipts",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const dirPA = path.join(root, "p", "a");
      const dirQ = path.join(root, "q");
      yield* fs.makeDirectory(dirPA, { recursive: true });
      yield* fs.makeDirectory(dirQ, { recursive: true });
      yield* fs.writeFileString(path.join(root, ".gitignore"), "*.o\n");
      yield* gitIn(root, "add", ".gitignore");
      yield* gitIn(root, "commit", "-m", "Commit gitignore only");

      for (let start = 0; start < 4_096; start += 256) {
        const end = Math.min(start + 256, 4_096);
        yield* Effect.promise(() =>
          Promise.all(
            Array.from({ length: end - start }, (_, offset) =>
              NodeFSP.writeFile(
                path.join(dirPA, `ignored-${String(start + offset).padStart(4, "0")}.o`),
                "o\n",
              ),
            ),
          ),
        );
      }
      yield* fs.writeFileString(path.join(dirQ, "ignored-0.o"), "o\n");

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isUndefined(baseline.ignoredTruncated);
      assert.deepEqual(baseline.ignored, ["p/a/", "q/ignored-0.o"]);

      const rootNew = path.join(root, "new.ts");
      const pNew = path.join(root, "p", "new.ts");
      const qNew = path.join(root, "q", "new.ts");
      yield* fs.writeFileString(rootNew, "export const rootNew = 1;\n");
      yield* fs.writeFileString(pNew, "export const pNew = 1;\n");
      yield* fs.writeFileString(qNew, "export const qNew = 1;\n");
      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(delta.files, ["new.ts", "p/new.ts", "q/new.ts"]);

      yield* fs.remove(rootNew);
      yield* fs.remove(pNew);
      yield* fs.remove(qNew);
      yield* gitIn(root, "add", "-f", "p/a/ignored-0000.o");
      const errPA = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(errPA._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "p/a/ignored-0000.o");

      yield* gitIn(root, "add", "-f", "q/ignored-0.o");
      const errQ = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(errQ._tag, "GitReceiptError");
      yield* gitIn(root, "reset", "HEAD", "--", "q/ignored-0.o");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "keeps distinct Unicode compatibility names separate when both directories are removed",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const circledDir = path.join(root, "\u2460");
      const digitDir = path.join(root, "1");
      yield* fs.makeDirectory(circledDir, { recursive: true });
      yield* fs.writeFileString(path.join(root, ".gitignore"), "\u2460/\n");
      yield* gitIn(root, "add", ".gitignore");
      yield* gitIn(root, "commit", "-m", "Ignore circled one directory");
      yield* fs.writeFileString(path.join(circledDir, "old.txt"), "old\n");

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isUndefined(baseline.ignoredTruncated);
      assert.deepEqual(baseline.ignored, ["\u2460/"]);

      yield* fs.makeDirectory(digitDir, { recursive: true });
      yield* fs.writeFileString(path.join(digitDir, "new.ts"), "export const one = 1;\n");
      yield* gitIn(root, "add", "1/new.ts");
      const whilePresent = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(whilePresent.files, ["1/new.ts"]);

      yield* fs.remove(circledDir, { recursive: true });
      yield* fs.remove(digitDir, { recursive: true });
      const afterRemoval = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(afterRemoval.files, ["1/new.ts"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps volume-distinct Unicode case pairs separate when both directories are removed", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
      execute({
        operation: "ReceiptTest.git",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      });
    const lowerDir = path.join(root, "\u023F");
    const upperDir = path.join(root, "\u2C7E");
    yield* fs.makeDirectory(lowerDir, { recursive: true });
    yield* fs.writeFileString(path.join(root, ".gitignore"), "\u023F/\n");
    yield* gitIn(root, "add", ".gitignore");
    yield* gitIn(root, "commit", "-m", "Ignore U+023F directory");
    yield* fs.writeFileString(path.join(lowerDir, "old.txt"), "old\n");

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.isUndefined(baseline.ignoredTruncated);
    assert.deepEqual(baseline.ignored, ["\u023F/"]);

    const aliasesOnDisk = yield* Effect.promise(() =>
      NodeFSP.lstat(upperDir).then(
        () => true,
        () => false,
      ),
    );
    if (!aliasesOnDisk) {
      yield* fs.makeDirectory(upperDir, { recursive: true });
      yield* fs.writeFileString(path.join(upperDir, "new.ts"), "export const distinctCase = 1;\n");
      yield* gitIn(root, "add", "\u2C7E/new.ts");
      const whilePresent = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(whilePresent.files, ["\u2C7E/new.ts"]);

      yield* fs.remove(lowerDir, { recursive: true });
      yield* fs.remove(upperDir, { recursive: true });
      const afterRemoval = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(afterRemoval.files, ["\u2C7E/new.ts"]);
    } else {
      yield* gitIn(root, "add", "-f", "\u2C7E/old.txt");
      yield* fs.remove(lowerDir, { recursive: true });
      const err = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(Effect.flip);
      assert.equal(err._tag, "GitReceiptError");
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "keeps long volume-distinct Unicode directory names separate when both directories are removed",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      yield* gitIn(root, "config", "core.longpaths", "true");
      const lowerName = `\u023F${"x".repeat(252)}`;
      const upperName = `\u2C7E${"x".repeat(252)}`;
      const lowerDir = path.join(root, lowerName);
      const upperDir = path.join(root, upperName);
      yield* fs.makeDirectory(lowerDir, { recursive: true });
      yield* fs.writeFileString(path.join(root, ".gitignore"), `${lowerName}/\n`);
      yield* gitIn(root, "add", ".gitignore");
      yield* gitIn(root, "commit", "-m", "Ignore long U+023F directory");
      yield* fs.writeFileString(path.join(lowerDir, "old.txt"), "old\n");

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isUndefined(baseline.ignoredTruncated);
      assert.deepEqual(baseline.ignored, [`${lowerName}/`]);

      const aliasesOnDisk = yield* Effect.promise(() =>
        NodeFSP.lstat(upperDir).then(
          () => true,
          () => false,
        ),
      );
      if (!aliasesOnDisk) {
        yield* fs.makeDirectory(upperDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(upperDir, "new.ts"),
          "export const longDistinctCase = 1;\n",
        );
        yield* gitIn(root, "add", `${upperName}/new.ts`);
        const whilePresent = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
        assert.deepEqual(whilePresent.files, [`${upperName}/new.ts`]);

        yield* fs.remove(lowerDir, { recursive: true });
        yield* fs.remove(upperDir, { recursive: true });
        const afterRemoval = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
        assert.deepEqual(afterRemoval.files, [`${upperName}/new.ts`]);
      } else {
        yield* gitIn(root, "add", "-f", `${upperName}/old.txt`);
        yield* fs.remove(lowerDir, { recursive: true });
        const err = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
          Effect.flip,
        );
        assert.equal(err._tag, "GitReceiptError");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "uses a checkout-volume probe directory when the system temp directory is on another volume",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const distinctLower = path.join(root, "\u023F");
      const distinctUpper = path.join(root, "\u2C7E");
      const sigmaUpper = path.join(root, "A\u03A3");
      const sigmaLower = path.join(root, "a\u03C3");
      yield* fs.makeDirectory(distinctLower, { recursive: true });
      yield* fs.makeDirectory(sigmaUpper, { recursive: true });
      yield* fs.writeFileString(path.join(root, ".gitignore"), "\u023F/\nA\u03A3/\n");
      yield* gitIn(root, "add", ".gitignore");
      yield* gitIn(root, "commit", "-m", "Ignore cross-volume Unicode directories");
      yield* fs.writeFileString(path.join(distinctLower, "old.txt"), "old\n");
      const sigmaOld = path.join(sigmaUpper, "old.txt");
      yield* fs.writeFileString(sigmaOld, "sigma-old\n");

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isUndefined(baseline.ignoredTruncated);
      assert.deepEqual(baseline.ignored, ["A\u03A3/", "\u023F/"]);

      const [rawTmp, canonicalTmp, actualHostFs, distinctAliasesOnDisk, sigmaAliasesOnDisk] =
        yield* Effect.promise(async () => {
          const raw = NodeOS.tmpdir();
          const canonical = await NodeFSP.realpath(raw);
          const actual =
            await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
          const distinctAliases = await actual.lstat(distinctUpper).then(
            () => true,
            () => false,
          );
          const sigmaAliases = await actual.lstat(sigmaLower).then(
            () => true,
            () => false,
          );
          return [raw, canonical, actual, distinctAliases, sigmaAliases] as const;
        });

      const createdProbeDirs: string[] = [];
      const withOtherVolumeTmp = <A, E>(eff: Effect.Effect<A, E>) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                vi.mocked(NodeFSP.lstat).mockImplementation(async (file, options) => {
                  const target = String(file);
                  const stat = await actualHostFs.lstat(file, options);
                  if (target === rawTmp || target === canonicalTmp) {
                    const cloned = Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
                      dev: typeof stat.dev === "bigint" ? stat.dev + 1n : Number(stat.dev) + 1,
                    });
                    return cloned;
                  }
                  return stat;
                }),
              ),
              (mock) => Effect.sync(() => mock.mockReset()),
            );
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                vi.mocked(NodeFSP.mkdtemp).mockImplementation((async (
                  prefix: string,
                  options?: unknown,
                ) => {
                  const created = await actualHostFs.mkdtemp(prefix, options as never);
                  createdProbeDirs.push(created);
                  return created;
                }) as typeof NodeFSP.mkdtemp),
              ),
              (mock) => Effect.sync(() => mock.mockReset()),
            );
            return yield* eff;
          }),
        );

      if (!distinctAliasesOnDisk) {
        yield* fs.makeDirectory(distinctUpper, { recursive: true });
        yield* fs.writeFileString(
          path.join(distinctUpper, "new.ts"),
          "export const otherVolDistinct = 1;\n",
        );
        yield* gitIn(root, "add", "\u2C7E/new.ts");
        const whilePresent = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
        assert.deepEqual(whilePresent.files, ["\u2C7E/new.ts"]);

        yield* fs.remove(distinctLower, { recursive: true });
        yield* fs.remove(distinctUpper, { recursive: true });
        const afterRemoval = yield* withOtherVolumeTmp(
          compareDelegatedTaskGitBaseline(execute, root, baseline),
        );
        assert.deepEqual(afterRemoval.files, ["\u2C7E/new.ts"]);
        yield* gitIn(root, "reset", "HEAD", "--", "\u2C7E/new.ts");
      }

      if (sigmaAliasesOnDisk) {
        yield* gitIn(root, "add", "-f", "a\u03C3/old.txt");
        yield* fs.remove(sigmaUpper, { recursive: true });
        const err = yield* withOtherVolumeTmp(
          compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(Effect.flip),
        );
        assert.equal(err._tag, "GitReceiptError");
        assert.isAbove(createdProbeDirs.length, 0);
      }

      yield* Effect.promise(async () => {
        const readStrict = (dir: string) =>
          actualHostFs.readdir(dir).catch((cause) => {
            throw new Error(`Unable to inspect probe directory ${dir}: ${String(cause)}`);
          });
        for (const dir of [baseline.gitDir, path.dirname(baseline.root)]) {
          const names = await readStrict(dir);
          assert.equal(names.filter((name) => name.startsWith("ec-receipt-eq-")).length, 0);
        }
        const tmpNames = new Set(await readStrict(canonicalTmp));
        for (const probe of createdProbeDirs) {
          assert.isFalse(tmpNames.has(path.basename(probe)));
          const errorCode = await actualHostFs.lstat(probe).then(
            () => undefined,
            (cause) =>
              typeof cause === "object" && cause !== null && "code" in cause
                ? String(cause.code)
                : "UNKNOWN",
          );
          assert.equal(errorCode, "ENOENT");
        }
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("rejects NTFS multi-code-unit uppercase aliases such as Greek titlecase pairs", () =>
  Effect.gen(function* () {
    const { fs, path, execute, root } = yield* initCheckout();
    const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
      execute({
        operation: "ReceiptTest.git",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      });
    const lowerDir = path.join(root, "\u1F80");
    const titleDir = path.join(root, "\u1F88");
    const distinctDir = path.join(root, "\u1F08\u0399");
    yield* fs.makeDirectory(lowerDir, { recursive: true });
    yield* fs.writeFileString(path.join(root, ".gitignore"), "\u1F80/\n");
    yield* gitIn(root, "add", ".gitignore");
    yield* gitIn(root, "commit", "-m", "Ignore U+1F80 directory");
    yield* fs.writeFileString(path.join(lowerDir, "old.txt"), "old\n");

    const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
    assert.isUndefined(baseline.ignoredTruncated);
    assert.deepEqual(baseline.ignored, ["\u1F80/"]);

    const aliasesOnDisk = yield* Effect.promise(() =>
      NodeFSP.lstat(titleDir).then(
        () => true,
        () => false,
      ),
    );
    if (aliasesOnDisk) {
      yield* gitIn(root, "add", "-f", "\u1F88/old.txt");
      const errPresent = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(errPresent._tag, "GitReceiptError");

      yield* fs.remove(lowerDir, { recursive: true });
      const errDeleted = yield* compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(
        Effect.flip,
      );
      assert.equal(errDeleted._tag, "GitReceiptError");

      yield* gitIn(root, "reset", "HEAD", "--", "\u1F88/old.txt");
      yield* fs.makeDirectory(distinctDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(distinctDir, "new.ts"),
        "export const expandedGreek = 1;\n",
      );
      yield* gitIn(root, "add", "\u1F08\u0399/new.ts");
      const whileDistinctPresent = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(whileDistinctPresent.files, ["\u1F08\u0399/new.ts"]);

      yield* fs.remove(distinctDir, { recursive: true });
      const afterDistinctDeleted = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(afterDistinctDeleted.files, ["\u1F08\u0399/new.ts"]);
    } else {
      yield* fs.makeDirectory(titleDir, { recursive: true });
      yield* fs.writeFileString(path.join(titleDir, "new.ts"), "export const titleCase = 1;\n");
      yield* gitIn(root, "add", "\u1F88/new.ts");
      const delta = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(delta.files, ["\u1F88/new.ts"]);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "retries transient probe cleanup failures and reports persistent cleanup failures with the probe path",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const gitIn = (cwd: string, ...args: ReadonlyArray<string>) =>
        execute({
          operation: "ReceiptTest.git",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        });
      const lowerDir = path.join(root, "\u023F");
      const upperDir = path.join(root, "\u2C7E");
      yield* fs.makeDirectory(lowerDir, { recursive: true });
      yield* fs.writeFileString(path.join(root, ".gitignore"), "\u023F/\n");
      yield* gitIn(root, "add", ".gitignore");
      yield* gitIn(root, "commit", "-m", "Ignore U+023F for probe cleanup");
      yield* fs.writeFileString(path.join(lowerDir, "old.txt"), "old\n");

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.deepEqual(baseline.ignored, ["\u023F/"]);

      const [actualHostFs, aliasesOnDisk, hostCaseInsensitive] = yield* Effect.promise(async () => {
        const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        const aliases = await actual.lstat(upperDir).then(
          () => true,
          () => false,
        );
        const gitLower = await actual.lstat(path.join(root, ".git"), { bigint: true });
        const gitUpper = await actual
          .lstat(path.join(root, ".GIT"), { bigint: true })
          .catch(() => undefined);
        const insensitive =
          gitUpper === undefined
            ? false
            : gitLower.dev === gitUpper.dev &&
              gitLower.ino === gitUpper.ino &&
              gitLower.birthtimeNs === gitUpper.birthtimeNs;
        return [actual, aliases, insensitive] as const;
      });
      if (aliasesOnDisk || !hostCaseInsensitive) return;

      yield* fs.makeDirectory(upperDir, { recursive: true });
      yield* fs.writeFileString(path.join(upperDir, "new.ts"), "export const probeCleanup = 1;\n");
      yield* gitIn(root, "add", "\u2C7E/new.ts");
      yield* fs.remove(lowerDir, { recursive: true });
      yield* fs.remove(upperDir, { recursive: true });

      const normalizeProbe = (value: string) => value.replace(/^\\\\\?\\/, "");
      const assertProbeAbsentEnoent = (probe: string) =>
        Effect.promise(async () => {
          const errorCode = await actualHostFs.lstat(probe).then(
            () => undefined,
            (cause) =>
              typeof cause === "object" && cause !== null && "code" in cause
                ? String(cause.code)
                : "UNKNOWN",
          );
          assert.equal(errorCode, "ENOENT");
        });
      const cleanupProbes = (probes: ReadonlyArray<string>) =>
        Effect.promise(async () => {
          for (const probe of probes) {
            await actualHostFs.rm(probe, { recursive: true, force: true }).catch(() => undefined);
          }
        });
      const withProbeHooks = <A, E>(
        eff: Effect.Effect<A, E>,
        shouldFailRm: (
          target: string,
          seenCount: number,
          createdProbes: ReadonlyArray<string>,
        ) => boolean,
        verifyBeforeTeardown?: (info: {
          readonly value: A;
          readonly createdProbes: ReadonlyArray<string>;
          readonly rmCalls: ReadonlyMap<string, number>;
        }) => Effect.Effect<void>,
      ) =>
        Effect.suspend(() => {
          const createdProbes: string[] = [];
          const rmCalls = new Map<string, number>();
          return Effect.gen(function* () {
            const value = yield* Effect.scoped(
              Effect.gen(function* () {
                yield* Effect.acquireRelease(
                  Effect.sync(() =>
                    vi.mocked(NodeFSP.mkdtemp).mockImplementation((async (
                      prefix: string,
                      options?: unknown,
                    ) => {
                      const created = await actualHostFs.mkdtemp(prefix, options as never);
                      createdProbes.push(created);
                      return created;
                    }) as typeof NodeFSP.mkdtemp),
                  ),
                  (mock) => Effect.sync(() => mock.mockReset()),
                );
                yield* Effect.acquireRelease(
                  Effect.sync(() =>
                    vi.mocked(NodeFSP.rm).mockImplementation(async (target, options) => {
                      const key = normalizeProbe(String(target));
                      const count = (rmCalls.get(key) ?? 0) + 1;
                      rmCalls.set(key, count);
                      if (shouldFailRm(key, count, createdProbes)) {
                        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
                      }
                      return actualHostFs.rm(target, options);
                    }),
                  ),
                  (mock) => Effect.sync(() => mock.mockReset()),
                );
                return yield* eff;
              }),
            );
            if (verifyBeforeTeardown !== undefined) {
              yield* verifyBeforeTeardown({
                value,
                createdProbes: [...createdProbes],
                rmCalls: new Map(rmCalls),
              });
            }
            return value;
          }).pipe(Effect.ensuring(cleanupProbes(createdProbes)));
        });

      yield* withProbeHooks(
        compareDelegatedTaskGitBaseline(execute, root, baseline),
        (_target, seenCount) => seenCount === 1,
        ({ value, createdProbes, rmCalls }) =>
          Effect.gen(function* () {
            assert.deepEqual(value.files, ["\u2C7E/new.ts"]);
            assert.isAtLeast(createdProbes.length, 2);
            for (const probe of createdProbes) {
              assert.isAtLeast(rmCalls.get(normalizeProbe(probe)) ?? 0, 2);
              yield* assertProbeAbsentEnoent(probe);
            }
          }),
      );

      for (const failIndex of [1, 2]) {
        yield* withProbeHooks(
          compareDelegatedTaskGitBaseline(execute, root, baseline).pipe(Effect.flip),
          (target, _seenCount, createdProbes) => {
            const failTarget = createdProbes[failIndex - 1];
            return failTarget !== undefined && target === normalizeProbe(failTarget);
          },
          ({ value: err, createdProbes, rmCalls }) =>
            Effect.gen(function* () {
              assert.equal(err._tag, "GitReceiptError");
              assert.equal(createdProbes.length, failIndex);
              const expectedProbe = createdProbes[failIndex - 1]!;
              assert.include(err.message, expectedProbe);
              assert.equal(rmCalls.get(normalizeProbe(expectedProbe)), 5);
              const expectedProbeStillPresent = yield* Effect.promise(() =>
                actualHostFs.lstat(expectedProbe).then(
                  () => true,
                  () => false,
                ),
              );
              assert.isTrue(expectedProbeStillPresent);
              for (const probe of createdProbes) {
                if (normalizeProbe(probe) !== normalizeProbe(expectedProbe)) {
                  assert.isAtLeast(rmCalls.get(normalizeProbe(probe)) ?? 0, 1);
                  yield* assertProbeAbsentEnoent(probe);
                }
              }
            }),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "diffs clean-at-launch tracked UTF-8 files larger than 256 KiB while still rejecting large binary edits",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const textFile = path.join(root, "large.ts");
      const binFile = path.join(root, "large.bin");
      const baseLines = Array.from({ length: 12000 }, (_, i) => `export const line_${i} = ${i};`);
      const originalText = `${baseLines.join("\n")}\n`;
      assert.isAbove(Buffer.byteLength(originalText), 256 * 1024);
      yield* fs.writeFileString(textFile, originalText);
      const originalBin = new Uint8Array(262_145);
      originalBin[0] = 0;
      yield* fs.writeFile(binFile, originalBin);
      yield* git("add", "large.ts", "large.bin");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Track large text and binary files",
      );

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.isEmpty(baseline.entries);

      const editedLines = [...baseLines];
      editedLines[10000] = "export const line_10000 = 999999;";
      yield* fs.writeFileString(textFile, `${editedLines.join("\n")}\n`);

      const unstaged = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(unstaged.files, ["large.ts"]);
      assert.equal(unstaged.additions, 1);
      assert.equal(unstaged.deletions, 1);
      assert.include(unstaged.patch, "-export const line_10000 = 10000;\n");
      assert.include(unstaged.patch, "+export const line_10000 = 999999;\n");

      yield* git("add", "large.ts");
      const staged = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(staged.files, ["large.ts"]);
      assert.equal(staged.additions, 1);
      assert.equal(staged.deletions, 1);
      assert.include(staged.patch, "-export const line_10000 = 10000;\n");
      assert.include(staged.patch, "+export const line_10000 = 999999;\n");

      const updatedBin = new Uint8Array(262_145);
      updatedBin[1] = 1;
      yield* fs.writeFile(binFile, updatedBin);
      const rejected = yield* Effect.flip(compareDelegatedTaskGitBaseline(execute, root, baseline));
      assert.equal(rejected._tag, "GitReceiptError");
      assert.include(rejected.message, "snapshot limits");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "tracks dirty-at-launch UTF-8 files larger than 256 KiB via preimagePatch and fails closed on tampering",
  () =>
    Effect.gen(function* () {
      const { fs, path, execute, root } = yield* initCheckout();
      const git = (...args: ReadonlyArray<string>) =>
        execute({ operation: "ReceiptTest.git", cwd: root, args });
      const textFile = path.join(root, "large-dirty.ts");
      const baseLines = Array.from({ length: 12000 }, (_, i) => `export const entry_${i} = ${i};`);
      const originalText = `${baseLines.join("\n")}\n`;
      assert.isAbove(Buffer.byteLength(originalText), 256 * 1024);
      yield* fs.writeFileString(textFile, originalText);
      yield* git("add", "large-dirty.ts");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Track large file before dirty edit",
      );

      const launchLines = [...baseLines];
      launchLines[100] = "export const entry_100 = 111111;";
      yield* fs.writeFileString(textFile, `${launchLines.join("\n")}\n`);

      const baseline = yield* captureDelegatedTaskGitBaseline(execute, root);
      assert.equal(baseline.entries.length, 1);
      const entry = baseline.entries[0]!;
      assert.equal(entry.path, "large-dirty.ts");
      assert.isUndefined(entry.preimage);
      assert.isString(entry.preimagePatch);
      assert.isString(entry.preimageDigest);

      const untouched = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(untouched.files, []);

      const taskLines = [...launchLines];
      taskLines[10200] = "export const entry_10200 = 222222;";
      yield* fs.writeFileString(textFile, `${taskLines.join("\n")}\n`);

      const unstaged = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(unstaged.files, ["large-dirty.ts"]);
      assert.equal(unstaged.additions, 1);
      assert.equal(unstaged.deletions, 1);
      assert.include(unstaged.patch, "-export const entry_10200 = 10200;\n");
      assert.include(unstaged.patch, "+export const entry_10200 = 222222;\n");
      assert.notInclude(unstaged.patch, "entry_100");

      yield* git("add", "large-dirty.ts");
      const staged = yield* compareDelegatedTaskGitBaseline(execute, root, baseline);
      assert.deepEqual(staged.files, ["large-dirty.ts"]);
      assert.equal(staged.additions, 1);
      assert.equal(staged.deletions, 1);
      assert.include(staged.patch, "-export const entry_10200 = 10200;\n");
      assert.include(staged.patch, "+export const entry_10200 = 222222;\n");
      assert.notInclude(staged.patch, "entry_100");

      const badDigestBaseline: DelegatedTaskGitBaseline = {
        ...baseline,
        entries: [{ ...entry, preimageDigest: "0".repeat(64) }],
      };
      const digestErr = yield* Effect.flip(
        compareDelegatedTaskGitBaseline(execute, root, badDigestBaseline),
      );
      assert.equal(digestErr._tag, "GitReceiptError");
      assert.include(digestErr.message, "snapshot limits");

      const badPatchBaseline: DelegatedTaskGitBaseline = {
        ...baseline,
        entries: [{ ...entry, preimagePatch: "@@ -99999,1 +99999,1 @@\n-nope\n+nope\n" }],
      };
      const patchErr = yield* Effect.flip(
        compareDelegatedTaskGitBaseline(execute, root, badPatchBaseline),
      );
      assert.equal(patchErr._tag, "GitReceiptError");
      assert.include(patchErr.message, "snapshot limits");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
