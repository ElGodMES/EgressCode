// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

function fixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ec setup & (vp) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content, { mode: 0o755 });
  };
  const worktree = NodePath.join(root, "worktree");
  const project = NodePath.join(root, "project");
  write("package.json", JSON.stringify({ type: "module" }));
  write(
    "fake-vp.cjs",
    `const fs = require("node:fs");
     const [source, ...args] = process.argv.slice(2);
     fs.writeFileSync("vp-call.json", JSON.stringify({ source, args, cwd: process.cwd() }));
     fs.mkdirSync("node_modules", { recursive: true });
     fs.writeFileSync("node_modules/.modules.yaml", "{}");
     process.stdout.write(source + " vp output\\n");
     process.exit(Number(process.env.FAKE_VP_EXIT));`,
  );
  // Like node_modules/.bin: cmd.exe runs vp.cmd and sh runs vp. Shims use
  // absolute paths because PATH holds only fixture directories.
  const shim = (dir: string, source: string) => {
    const command = `"${process.execPath}" "${NodePath.join(root, "fake-vp.cjs")}" ${source}`;
    write(NodePath.join(dir, "vp.cmd"), `@${command} %*\r\n`);
    write(NodePath.join(dir, "vp"), `#!/bin/sh\nexec ${command} "$@"\n`);
  };
  shim(NodePath.join("project", "node_modules", ".bin"), "project");
  shim("global", "global");
  NodeFS.mkdirSync(NodePath.join(root, "empty"));
  NodeFS.mkdirSync(NodePath.join(worktree, "scripts"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(import.meta.dirname, "setup-worktree.ts"),
    NodePath.join(worktree, "scripts", "setup-worktree.ts"),
  );
  return {
    worktree,
    run(pathDir: "empty" | "global", exitStatus = 0) {
      // Keep the host's key casing, which is `Path` on Windows.
      const env: NodeJS.ProcessEnv = {};
      let pathKey = "PATH";
      for (const [key, value] of Object.entries(process.env)) {
        if (key.toUpperCase() === "PATH") pathKey = key;
        else env[key] = value;
      }
      env[pathKey] = NodePath.join(root, pathDir);
      env.ECCODE_PROJECT_ROOT = project;
      env.FAKE_VP_EXIT = String(exitStatus);
      return NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(worktree, "scripts", "setup-worktree.ts")],
        { cwd: worktree, encoding: "utf8", env },
      );
    },
    call: () => JSON.parse(NodeFS.readFileSync(NodePath.join(worktree, "vp-call.json"), "utf8")),
    marker: (name: string) => NodePath.join(worktree, ".ec", name),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("installs with the main checkout's vp when none is on PATH", () => {
  using setup = fixture();
  const result = setup.run("empty");
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(setup.call()).toEqual({
    source: "project",
    args: ["i", "--frozen-lockfile", "--", "--yes"],
    cwd: setup.worktree,
  });
  expect(NodeFS.existsSync(setup.marker("setup-done"))).toBe(true);
  expect(NodeFS.existsSync(setup.marker("setup-running"))).toBe(false);
});

it("prefers a vp already on PATH", () => {
  using setup = fixture();
  const result = setup.run("global");
  expect(result.status).toBe(0);
  expect(setup.call().source).toBe("global");
});

it("records a failed install", () => {
  using setup = fixture();
  const result = setup.run("empty", 7);
  expect(result.status).toBe(7);
  expect(NodeFS.existsSync(setup.marker("setup-done"))).toBe(false);
  expect(NodeFS.readFileSync(setup.marker("setup-failed"), "utf8")).toBe(
    "Setup exited with code 7.\nproject vp output\n",
  );
});
