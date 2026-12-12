const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { existsSync, lstatSync, readFileSync } = require("node:fs");
const { platform } = require("node:os");
const { delimiter, dirname, isAbsolute, join } = require("node:path");

const jqDirectory = join(__dirname, "../../node_modules/.cache/workflow-tools");
const jqDigest = "23cb60a1354eed6bcc8d9b9735e8c7b388cd1fdcb75726b93bc299ef22dd9334";

let gitRoot;
let cachedJqDirectory;
const checkedJqPaths = new Set();

function isGitRoot(root) {
  return existsSync(join(root, "bin", "bash.exe")) && existsSync(join(root, "usr", "bin"));
}

function findGitRoot() {
  for (const parent of [
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
  ]) {
    if (!parent) continue;
    const root = join(parent, "Git");
    if (isGitRoot(root)) return root;
  }

  const result = spawnSync("git", ["--exec-path"], { encoding: "utf8", timeout: 5_000 });
  if (result.status === 0) {
    let root = result.stdout.trim();
    while (isAbsolute(root)) {
      if (isGitRoot(root)) return root;
      const parent = dirname(root);
      if (parent === root) break;
      root = parent;
    }
  }
  throw new Error("Git for Windows with Git Bash is required for workflow tests");
}

function findCachedJq() {
  if (cachedJqDirectory !== undefined) return cachedJqDirectory;
  const file = join(jqDirectory, "jq.exe");
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return (cachedJqDirectory = null);
  if (
    !entry.isFile() ||
    createHash("sha256").update(readFileSync(file)).digest("hex") !== jqDigest
  ) {
    throw new Error(
      "Invalid cached jq.exe in node_modules/.cache/workflow-tools. Verify the jq 1.8.1 AMD64 SHA-256.",
    );
  }
  return (cachedJqDirectory = jqDirectory);
}

function requireJq(bash, options) {
  const key = JSON.stringify([options.cwd, (options.env ?? process.env).PATH]);
  if (checkedJqPaths.has(key)) return;
  const result = spawnSync(bash, ["-c", "jq -en 'true'"], {
    cwd: options.cwd,
    env: options.env,
    stdio: "ignore",
    timeout: 5_000,
  });
  if (result.status !== 0) {
    if (result.error?.code === "ENOENT") throw new Error("Bash is required for workflow tests");
    throw new Error(
      "jq is required for this workflow test. See docs/operations/release.md for setup.",
    );
  }
  checkedJqPaths.add(key);
}

function spawnWorkflowBash(args, options, { requiresJq = false } = {}) {
  let bash = "bash";
  if (platform() === "win32") {
    gitRoot ??= findGitRoot();
    const bin = join(gitRoot, "bin");
    bash = join(bin, "bash.exe");
    const env = { ...(options.env ?? process.env) };
    const pathKeys = Object.keys(env)
      .filter((key) => key.toUpperCase() === "PATH")
      .sort();
    const inheritedPath = env[pathKeys[0]];
    for (const key of pathKeys) delete env[key];
    env.PATH = [requiresJq && findCachedJq(), bin, inheritedPath, join(gitRoot, "usr", "bin")]
      .filter(Boolean)
      .join(delimiter);
    options = { ...options, env };
  }

  if (requiresJq) requireJq(bash, options);
  return spawnSync(bash, args, options);
}

module.exports = { spawnWorkflowBash };
