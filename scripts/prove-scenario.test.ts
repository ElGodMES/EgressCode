import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Long Windows paths and junction-safe traversal require native filesystem options.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The long-path fixture uses toNamespacedNodePath.
import * as NodePath from "node:path";

import {
  buildProof,
  installScenarioDependencies,
  proofExitCode,
  readSide,
  withTemporaryCheckout,
} from "./prove-scenario.ts";
import { run, ScenarioError } from "./scenarios/shell.ts";

const checkoutFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: "ecp-test-" });
  const repo = NodePath.join(parent, "repo");
  yield* fs.makeDirectory(repo);
  const git = (...args: string[]) =>
    run("git", ["-c", "core.longpaths=true", ...args], { cwd: repo });
  yield* git("init", "-b", "main");
  yield* git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-m",
    "Initial commit",
  );
  const sha = (yield* git("rev-parse", "HEAD")).stdout.trim();
  return { fs, parent, repo, sha, git };
});

it.live.each([
  { source: "the original checkout with empty PATH", local: true },
  { source: "PATH without a local shim", local: false },
])("installs in a fresh sibling using vp from $source", ({ local }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "ecp-install-" });
    const repo = NodePath.join(parent, "original repo");
    const worktree = NodePath.join(parent, "sibling");
    const windows = yield* HostProcess.isWindows;
    const bin = local
      ? NodePath.join(repo, "node_modules", ".bin")
      : NodePath.join(parent, "global bin");
    const shim = NodePath.join(bin, windows ? (local ? "vp.cmd" : "vp.bat") : "vp");
    yield* fs.makeDirectory(repo);
    yield* fs.makeDirectory(bin, { recursive: true });
    yield* fs.makeDirectory(worktree);
    yield* fs.writeFileString(
      shim,
      windows
        ? '@echo off\r\nif not "%~5"=="" exit /b 2\r\n>args.txt echo %~1 %~2 %~3 %~4\r\n'
        : '#!/bin/sh\necho "$@" > args.txt\n',
    );
    if (!windows) yield* fs.chmod(shim, 0o755);
    const env = yield* HostProcess.Environment;
    yield* installScenarioDependencies(repo, worktree).pipe(
      Effect.provideService(HostProcess.Environment, {
        PATH: local ? "" : bin,
        SystemRoot: env.SystemRoot,
        ComSpec: env.ComSpec,
      }),
    );
    expect((yield* fs.readFileString(NodePath.join(worktree, "args.txt"))).trim()).toBe(
      "i --frozen-lockfile -- --yes",
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("cleans long scenario paths and leaves an external junction target intact", () =>
  Effect.gen(function* () {
    const { fs, parent, repo, sha, git } = yield* checkoutFixture;
    const external = NodePath.join(parent, "external");
    const sentinel = NodePath.join(external, "sentinel.txt");
    yield* fs.makeDirectory(external);
    yield* fs.writeFileString(sentinel, "kept");
    const checkout = yield* withTemporaryCheckout(repo, sha, (worktree) =>
      Effect.promise(async () => {
        expect(NodePath.relative(parent, worktree)).toMatch(/^ecp-[^/\\]+$/);
        const deep = NodePath.join(worktree, "a".repeat(150), "b".repeat(150));
        expect(deep.length).toBeGreaterThan(260);
        await NodeFSP.mkdir(NodePath.toNamespacedPath(deep), { recursive: true });
        await NodeFSP.writeFile(NodePath.toNamespacedPath(NodePath.join(deep, "file")), "removed");
        await NodeFSP.symlink(external, NodePath.join(worktree, "external"), "junction");
        return worktree;
      }),
    );
    expect(yield* fs.exists(checkout)).toBe(false);
    expect(yield* fs.readFileString(sentinel)).toBe("kept");
    expect(
      (yield* git("worktree", "list", "--porcelain")).stdout.match(/^worktree /gm),
    ).toHaveLength(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("cleans a partially set up checkout after Git or installation fails", () =>
  Effect.gen(function* () {
    const { fs, parent, repo, sha } = yield* checkoutFixture;
    const invalid = withTemporaryCheckout(repo, "0".repeat(40), () =>
      Effect.die("Unexpected use of invalid checkout"),
    );
    expect(yield* proofExitCode(invalid)).toBe(2);
    expect(yield* fs.readDirectory(parent)).toEqual(["repo"]);
    const installFailed = withTemporaryCheckout(repo, sha, (worktree) =>
      fs
        .writeFileString(NodePath.join(worktree, "partial-install"), "leftover")
        .pipe(Effect.andThen(new ScenarioError({ message: "Installation failed" }))),
    );
    expect(yield* proofExitCode(installFailed)).toBe(2);
    expect(yield* fs.readDirectory(parent)).toEqual(["repo"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("reports cleanup failure separately from proof and inconclusive outcomes", () =>
  Effect.gen(function* () {
    const { fs, repo, sha, git } = yield* checkoutFixture;
    const proof = { failsOnBase: true, passesOnHead: true };
    expect(yield* proofExitCode(Effect.succeed(proof))).toBe(0);
    expect(yield* proofExitCode(Effect.succeed({ ...proof, passesOnHead: false }))).toBe(1);
    const checkout = yield* Effect.acquireRelease(
      Effect.sync(() => ({ path: "" })),
      ({ path }) =>
        path ? git("worktree", "remove", "--force", path).pipe(Effect.orDie) : Effect.void,
    );
    const changed = withTemporaryCheckout(repo, sha, (worktree) =>
      Effect.gen(function* () {
        checkout.path = worktree;
        yield* run("git", ["switch", "-c", "different"], { cwd: worktree });
        yield* fs.writeFileString(NodePath.join(worktree, "sentinel"), "kept");
        return proof;
      }),
    );
    expect(yield* proofExitCode(changed)).toBe(2);
    expect(yield* fs.readFileString(NodePath.join(checkout.path, "sentinel"))).toBe("kept");
  }).pipe(Effect.provide(NodeServices.layer)),
);

const report = (
  exitCode: number,
  error?: { code: string; message: string },
  status = error ? "failed" : "passed",
) => ({
  run: {
    results: [
      { titlePath: ["Another scenario the run did not select"], attempts: [] },
      {
        titlePath: ["Tab reaches the submit button"],
        attempts: [
          {
            status,
            steps: [
              { api: "app.open", label: "/pair#token=secret", status: "passed" },
              { api: "expect.toBeFocused", label: "Continue", status: error ? "failed" : "passed" },
            ],
            ...(error === undefined ? {} : { error }),
            artifacts: [
              { kind: "screenshot", path: "tab/attempt-1/screenshots/001-after-tab.png" },
              { kind: "video", path: "tab/attempt-1/video/video.webm" },
            ],
          },
        ],
      },
    ],
  },
});

const passed = report(0);
const failed = report(1, { code: "ASSERTION_FAILED", message: "expected: focused" });
// The control the scenario clicks is missing: the scenario is broken, the bug is not shown.
const brokenScenario = report(1, { code: "LOCATOR_NOT_FOUND", message: "no node" });
// A file with two tests: the first passes, so reading only it would hide the second.
const twoTests = { run: { results: [...passed.run.results, ...failed.run.results] } };
// e2e exits 0 when the test skips itself at runtime.
const skipped = report(0, undefined, "skipped");

describe("prove-scenario", () => {
  it.each([
    { base: failed, head: passed, failsOnBase: true, passesOnHead: true, verdict: /^Proven/ },
    // A "fix" for behavior that never happens: the scenario must fail before it can prove.
    {
      base: passed,
      head: passed,
      failsOnBase: false,
      passesOnHead: true,
      verdict: /passes on base/,
    },
    { base: failed, head: failed, failsOnBase: true, passesOnHead: false, verdict: /still fails/ },
    {
      base: brokenScenario,
      head: passed,
      failsOnBase: false,
      passesOnHead: true,
      verdict: /could not run on base/,
    },
    {
      base: failed,
      head: skipped,
      failsOnBase: true,
      passesOnHead: false,
      verdict: /could not run on head/,
    },
    {
      base: failed,
      head: twoTests,
      failsOnBase: true,
      passesOnHead: false,
      verdict: /could not run on head .*exactly one/,
    },
    // e2e writes no report when the app does not start.
    {
      base: undefined,
      head: passed,
      failsOnBase: false,
      passesOnHead: true,
      verdict: /could not run on base/,
    },
  ])("reports $verdict", (row) => {
    const proof = buildProof(
      readSide("aaaaaaaaaaaa", "/out/base/results", row.base),
      readSide("bbbbbbbbbbbb", "/out/head/results", row.head),
      (path) => path,
    );
    expect(proof).toMatchObject({ failsOnBase: row.failsOnBase, passesOnHead: row.passesOnHead });
    expect(proof.verdict).toMatch(row.verdict);
  });

  it("tells a scenario that stopped from an app that did not start", () => {
    const side = (report: Parameters<typeof readSide>[2]) =>
      readSide("aaaaaaaaaaaa", "/out/base/results", report);
    const head = readSide("bbbbbbbbbbbb", "/out/head/results", passed);
    // A control the scenario did not find: the app ran, so the scenario is what needs fixing.
    const stopped = buildProof(side(brokenScenario), head, (path) => path);
    expect(stopped.couldNotRun).toBe("scenario");
    expect(stopped.verdict).toMatch(/fix the scenario/);
    const noApp = buildProof(side(undefined), head, (path) => path);
    expect(noApp.couldNotRun).toBe("app");
    expect(noApp.verdict).not.toMatch(/fix the scenario/);
    expect(buildProof(side(failed), head, (path) => path).couldNotRun).toBeNull();
  });

  it("labels captures with their side and commit and keeps the pairing token out", () => {
    const proof = buildProof(
      readSide("aaaaaaaaaaaa", "/out/base/results", failed),
      readSide("bbbbbbbbbbbb", "/out/head/results", passed),
      (path) => `https://files.example${path}`,
    );
    expect(proof.markdown).toContain("|  | Base `aaaaaaaaaa` | Head `bbbbbbbbbb` |");
    expect(proof.markdown).toContain(
      "![Base aaaaaaaaaa: after tab](https://files.example/out/base/results/tab/attempt-1/screenshots/001-after-tab.png)",
    );
    expect(proof.videos).toEqual([
      "/out/base/results/tab/attempt-1/video/video.webm",
      "/out/head/results/tab/attempt-1/video/video.webm",
    ]);
    expect(JSON.stringify(proof)).not.toContain("secret");
  });
});
