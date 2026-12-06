// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect Crypto does not provide an incremental SHA-256 digest.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect FileSystem does not expose bigint stats or no-follow and nonblocking open flags.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect FileSystem lacks bigint lstat/fstat identities and raw symlink target bytes.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect Path does not expose synchronous Windows and POSIX implementations for pure Git path validation.
import * as NodePath from "node:path";
import { applyPatch, formatPatch, structuredPatch } from "diff";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";

import {
  isChecklistScopeGlob,
  isSafeWorkspaceRelativePath,
  matchesChecklistScopeGlob,
} from "../review/forbiddenDiffPatterns.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export class GitReceiptError extends Schema.TaggedError<
  GitReceiptError,
  { readonly brand: unique symbol }
>()("GitReceiptError", {
  message: Schema.String,
}) {}
const isGitReceiptError = Schema.is(GitReceiptError);

export const DelegatedTaskExistingWorktree = Schema.Struct({
  kind: Schema.Literals(["inherited", "reused"]),
  root: Schema.String,
  gitDir: Schema.String,
  directoryIdentity: Schema.String,
  commonDir: Schema.String,
});
export type DelegatedTaskExistingWorktree = typeof DelegatedTaskExistingWorktree.Type;

const gitCommitIdPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const indexModePattern = /^(?:100644|100755|120000|160000|000000)$/;
const indexEntryPattern = /^(?:100644|100755|120000|160000|000000) (?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const DelegatedTaskGitBaseline = Schema.Struct({
  state: Schema.Literal("captured"),
  root: Schema.String,
  gitDir: Schema.String,
  commonDir: Schema.String,
  directoryIdentity: Schema.optionalKey(Schema.String),
  head: Schema.String.check(Schema.isPattern(gitCommitIdPattern)),
  ignored: Schema.optionalKey(Schema.Array(Schema.String)),
  ignoredTruncated: Schema.optionalKey(Schema.Boolean),
  entries: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      fingerprint: sha256Hex,
      contentDigest: Schema.optionalKey(Schema.NullOr(sha256Hex)),
      preimage: Schema.optionalKey(Schema.NullOr(Schema.String)),
      preimagePatch: Schema.optionalKey(Schema.String),
      preimageDigest: Schema.optionalKey(sha256Hex),
      indexEntry: Schema.optionalKey(
        Schema.NullOr(Schema.String.check(Schema.isPattern(indexEntryPattern))),
      ),
      mode: Schema.optionalKey(Schema.NullOr(Schema.Literals(["100644", "100755", "120000"]))),
    }),
  ),
});
export type DelegatedTaskGitBaseline = typeof DelegatedTaskGitBaseline.Type;

type Execute = GitVcsDriver.GitVcsDriver["Service"]["execute"];
const MAX_PREIMAGE_BYTES = 256 * 1024;
const MAX_TRACKED_TEXT_DIFF_BYTES = 4 * 1024 * 1024;
// Receipts use their own JSON store, separate from the Markdown scratchpad cap.
const MAX_SAVED_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_INDEX_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_IGNORED_ENTRIES = 4_096;
const MAX_IGNORED_OUTPUT_BYTES = 256 * 1024;
// Git index CE_INTENT_TO_ADD flag (`git add -N`).
const GIT_INDEX_INTENT_TO_ADD_FLAG = 0x20000000n;

type RegularMode = "100644" | "100755";
type BlobHash = "sha1" | "sha256";

const receiptPathspecs = [":(top)", ":(top,exclude,literal).agents"] as const;

export function isDelegatedReceiptExempt(file: string): boolean {
  const normalized = file.replace(/^\.\//, "");
  return normalized === ".agents" || normalized.startsWith(".agents/");
}

function normalizeExactScopePath(value: string, windows: boolean): string {
  const slash = windows ? value.replaceAll("\\", "/") : value;
  const normalized = (windows ? NodePath.win32 : NodePath.posix).normalize(slash);
  const forward = windows ? normalized.replaceAll("\\", "/") : normalized;
  const cased = windows ? forward.replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : forward;
  if (cased === "/" || /^[A-Z]:\/$/.test(cased)) return cased;
  return cased.replace(/\/+$/, "");
}

function isWindowsReceiptPath(value: string): boolean {
  return /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(value);
}

function normalizeExactDirectoryPath(value: string): string {
  return normalizeExactScopePath(value, isWindowsReceiptPath(value));
}

export function sameGitReceiptDirectory(left: string, right: string): boolean {
  return left !== "" && right !== "" && NodePath.relative(left, right) === "";
}

export function sameGitReceiptCheckout(
  left: {
    readonly root: string;
    readonly gitDir: string;
    readonly directoryIdentity?: string | undefined;
  },
  right: {
    readonly root: string;
    readonly gitDir: string;
    readonly directoryIdentity?: string | undefined;
  },
): boolean {
  const [leftRootId, leftGitId] = left.directoryIdentity?.split("/") ?? [];
  const [rightRootId, rightGitId] = right.directoryIdentity?.split("/") ?? [];
  const matchesSlot = (
    leftPath: string,
    rightPath: string,
    leftId: string | undefined,
    rightId: string | undefined,
  ) => {
    if (leftId && rightId && leftId === rightId) return true;
    if (!sameGitReceiptDirectory(leftPath, rightPath)) return false;
    if (normalizeExactDirectoryPath(leftPath) === normalizeExactDirectoryPath(rightPath)) {
      return true;
    }
    return !leftId || !rightId;
  };
  return (
    matchesSlot(left.root, right.root, leftRootId, rightRootId) ||
    matchesSlot(left.gitDir, right.gitDir, leftGitId, rightGitId)
  );
}

const readGit = Effect.fn("DelegatedTaskReceiptGitState.readGit")(function* (
  execute: Execute,
  cwd: string,
  args: ReadonlyArray<string>,
  maxOutputBytes?: number,
  stdin?: string,
) {
  const output = yield* execute({
    operation: "DelegatedTaskReceiptGitState",
    cwd,
    args: ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
    allowNonZeroExit: true,
    ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
    ...(stdin !== undefined ? { stdin } : {}),
  }).pipe(
    Effect.mapError(() => new GitReceiptError({ message: "Unable to read Git receipt state." })),
  );
  if (output.exitCode !== 0 || output.stdoutTruncated) {
    return yield* new GitReceiptError({
      message: "Git receipt state was unavailable or truncated.",
    });
  }
  return output.stdout;
});

const fileIdentity = ({ dev, ino, birthtimeNs }: NodeFS.BigIntStats) =>
  `${dev}:${ino}:${birthtimeNs}`;

async function statIdentity(directory: string): Promise<string> {
  const stats = await NodeFSP.stat(directory, { bigint: true });
  if (!stats.isDirectory()) {
    throw new Error("Expected a directory.");
  }
  return fileIdentity(stats);
}

function invalidGitReceiptPath(file: string): GitReceiptError | undefined {
  return file.includes("\uFFFD") || file.includes("\0")
    ? new GitReceiptError({ message: "Git returned a receipt path with invalid UTF-8." })
    : undefined;
}

export const resolveDelegatedTaskGitWorktree = Effect.fn(
  "DelegatedTaskReceiptGitState.resolveWorktree",
)(function* (execute: Execute, cwd: string) {
  const output = yield* readGit(execute, cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-common-dir",
  ]);
  const parts = output.replace(/\r?\n$/, "").split(/\r?\n/);
  const [rawRoot, rawGitDir, rawCommonDir] = parts;
  if (
    parts.length !== 3 ||
    !rawRoot ||
    !rawGitDir ||
    !rawCommonDir ||
    !parts.every((part) => NodePath.isAbsolute(part))
  ) {
    return yield* new GitReceiptError({ message: "Git did not identify the delegated checkout." });
  }
  for (const part of parts) {
    const error = invalidGitReceiptPath(part);
    if (error !== undefined) return yield* error;
  }
  return yield* Effect.tryPromise({
    try: async () => {
      const [root, gitDir, commonDir] = await Promise.all([
        NodeFSP.realpath(rawRoot),
        NodeFSP.realpath(rawGitDir),
        NodeFSP.realpath(rawCommonDir),
      ]);
      const [rootIdentity, gitIdentity, commonIdentity] = await Promise.all([
        statIdentity(root),
        statIdentity(gitDir),
        statIdentity(commonDir),
      ]);
      return {
        root,
        gitDir,
        commonDir,
        directoryIdentity: `${rootIdentity}/${gitIdentity}/${commonIdentity}`,
      };
    },
    catch: () =>
      new GitReceiptError({ message: "Unable to identify the delegated checkout directories." }),
  });
});

export const verifyDelegatedTaskExistingWorktree = Effect.fn(
  "DelegatedTaskReceiptGitState.verifyExistingWorktree",
)(function* (execute: Execute, cwd: string, expected: DelegatedTaskExistingWorktree) {
  const actual = yield* resolveDelegatedTaskGitWorktree(execute, cwd);
  if (
    !sameGitReceiptDirectory(actual.root, expected.root) ||
    !sameGitReceiptDirectory(actual.gitDir, expected.gitDir) ||
    !sameGitReceiptDirectory(actual.commonDir, expected.commonDir) ||
    actual.directoryIdentity !== expected.directoryIdentity
  ) {
    return yield* new GitReceiptError({
      message: "The delegated Git worktree no longer matches its checkout identity.",
    });
  }
  return actual;
});

export const readGitReceiptDirectoryIdentity = Effect.fn(
  "DelegatedTaskReceiptGitState.readDirectoryIdentity",
)(function* (directory: string) {
  return yield* Effect.tryPromise({
    try: async () => {
      const root = await NodeFSP.realpath(directory);
      return { root, directoryIdentity: await statIdentity(root) };
    },
    catch: () =>
      new GitReceiptError({ message: "Unable to identify the delegated checkout directory." }),
  });
});

export const matchesGitReceiptRootDirectory = Effect.fn(
  "DelegatedTaskReceiptGitState.matchesRootDirectory",
)(function* (
  candidate: string,
  expected: { readonly root: string; readonly directoryIdentity: string },
) {
  const expectedRootIdentity = expected.directoryIdentity.split("/", 1)[0];
  if (!expectedRootIdentity) return false;
  return yield* readGitReceiptDirectoryIdentity(candidate).pipe(
    Effect.map(
      (actual) =>
        sameGitReceiptDirectory(actual.root, expected.root) &&
        actual.directoryIdentity === expectedRootIdentity,
    ),
    Effect.orElseSucceed(() => false),
  );
});

function hash(text: string | Buffer): string {
  return NodeCrypto.createHash("sha256").update(text).digest("hex");
}

function entryFingerprint(worktree: string, index: string | undefined): string {
  return hash(`${worktree}\0${index ?? ""}`);
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

const lstatIfPresent = (path: string) =>
  NodeFSP.lstat(path, { bigint: true }).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return undefined;
  });

function sameFileIdentity(left: NodeFS.BigIntStats, right: NodeFS.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

export async function readConfinedRegularFileUtf8(
  dir: string,
  fileName: string,
  maxBytes: number,
  expectedSha256: string,
): Promise<string | undefined> {
  const dirBefore = await NodeFSP.lstat(dir, { bigint: true });
  if (dirBefore.isSymbolicLink() || !dirBefore.isDirectory()) return undefined;
  const realDir = await NodeFSP.realpath(dir);
  const filePath = NodePath.join(realDir, fileName);
  if (NodePath.relative(realDir, filePath) !== fileName) return undefined;
  const canonicalDir = await NodeFSP.lstat(realDir, { bigint: true });
  if (!canonicalDir.isDirectory() || !sameFileIdentity(dirBefore, canonicalDir)) {
    return undefined;
  }
  const before = await NodeFSP.lstat(filePath, { bigint: true });
  const limit = BigInt(maxBytes);
  if (before.isSymbolicLink() || !before.isFile() || before.size > limit) return undefined;

  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const handle = await NodeFSP.open(filePath, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFileIdentity(before, opened) || opened.size > limit) {
      return undefined;
    }

    const digest = NodeCrypto.createHash("sha256");
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        Math.min(64 * 1024, bytes.length - offset),
        offset,
      );
      if (bytesRead === 0) return undefined;
      digest.update(bytes.subarray(offset, offset + bytesRead));
      offset += bytesRead;
    }
    // A one-byte EOF probe detects growth without keeping any bytes beyond the limit.
    if ((await handle.read(Buffer.alloc(1), 0, 1, offset)).bytesRead !== 0) return undefined;

    const dirAfter = await NodeFSP.lstat(dir, { bigint: true });
    const after = await NodeFSP.lstat(filePath, { bigint: true });
    if (
      dirAfter.isSymbolicLink() ||
      !dirAfter.isDirectory() ||
      !sameFileIdentity(dirBefore, dirAfter) ||
      after.isSymbolicLink() ||
      !after.isFile() ||
      !sameFileIdentity(opened, after) ||
      after.size !== opened.size ||
      (await NodeFSP.realpath(dir)) !== realDir ||
      (await NodeFSP.realpath(filePath)) !== filePath ||
      digest.digest("hex") !== expectedSha256
    ) {
      return undefined;
    }
    return bytes.toString("utf8");
  } finally {
    await handle.close();
  }
}

async function canonicalParents(root: string, rootIdentity: string, relative: string) {
  const parents: NodeFS.BigIntStats[] = [];
  let directory = root;
  for (const part of ["", ...relative.split(NodePath.sep).slice(0, -1)]) {
    directory = NodePath.join(directory, part);
    const info = await lstatIfPresent(directory);
    if (info === undefined && directory !== root) break;
    if (
      info === undefined ||
      info.isSymbolicLink() ||
      (!info.isDirectory() && !info.isFile()) ||
      (directory === root && (!info.isDirectory() || fileIdentity(info) !== rootIdentity)) ||
      !sameGitReceiptDirectory(directory, await NodeFSP.realpath(directory))
    ) {
      throw new GitReceiptError({ message: "A receipt path has a redirected parent directory." });
    }
    if (info.isFile()) break;
    parents.push(info);
  }
  return parents;
}

function confinedReceiptPath(root: string, file: string): string {
  const error = invalidGitReceiptPath(file);
  if (error !== undefined) throw error;
  const absolute = NodePath.resolve(root, file);
  const relative = NodePath.relative(root, absolute);
  if (
    NodePath.isAbsolute(file) ||
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${NodePath.sep}`) ||
    NodePath.isAbsolute(relative)
  ) {
    throw new GitReceiptError({ message: "A receipt path escapes the delegated checkout." });
  }
  return absolute;
}

function changedReceiptPath() {
  return new GitReceiptError({
    message: "A receipt path changed while its file was being inspected.",
  });
}

const MAX_PNPM_LOCKFILE_BYTES = 32 * 1024 * 1024;
const PNPM_HASHED_ENTRY_PATTERN = /^(.+)_[0-9a-f]{32}$/;

type HardLinkVerifier = (
  file: string,
  absolute: string,
  info: NodeFS.BigIntStats,
) => Promise<bigint>;

function sanitizeReceiptDiagnosticPath(file: string): string {
  let cleaned = "";
  for (let index = 0; index < file.length; index += 1) {
    const code = file.charCodeAt(index);
    cleaned += code < 0x20 || code === 0x7f ? "?" : file[index]!;
  }
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

function multiplyLinkedReceiptFile(file?: string, nlink?: bigint) {
  if (file === undefined) {
    return new GitReceiptError({
      message: "A receipt path has multiple hard links.",
    });
  }
  const suffix = nlink !== undefined ? ` (nlink=${nlink.toString()})` : "";
  return new GitReceiptError({
    message: `A receipt path has multiple hard links: ${sanitizeReceiptDiagnosticPath(file)}${suffix}.`,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePnpmDirectoryPackageName(key: string): string | undefined {
  const atIndex = key.startsWith("@") ? key.indexOf("@", 1) : key.indexOf("@");
  if (atIndex <= 0) return undefined;
  const pkgName = key.slice(0, atIndex);
  if (pkgName.startsWith("@")) {
    const parts = pkgName.split("/");
    if (
      parts.length !== 2 ||
      !parts[0] ||
      !parts[1] ||
      parts[0] === "@" ||
      parts[1] === "." ||
      parts[1] === ".."
    ) {
      return undefined;
    }
    return pkgName;
  }
  if (pkgName.includes("/") || pkgName === "." || pkgName === "..") return undefined;
  return pkgName;
}

function normalizePnpmSourceDirectory(rawDirectory: string): string | undefined {
  const normalized = rawDirectory.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    /^[a-z]:/i.test(normalized) ||
    normalized === "node_modules" ||
    normalized.startsWith("node_modules/")
  ) {
    return undefined;
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return undefined;
  }
  return normalized;
}

function matchesPnpmStoreEntry(entryName: string, pkgName: string): boolean {
  const escaped = pkgName.replace("/", "+");
  if (entryName.startsWith(`${escaped}@`)) return true;
  const hashed = PNPM_HASHED_ENTRY_PATTERN.exec(entryName);
  const prefix = hashed?.[1];
  if (prefix === undefined) return false;
  return (
    prefix.startsWith(`${escaped}@`) ||
    (prefix.length >= Math.min(escaped.length, 16) && escaped.startsWith(prefix))
  );
}

async function verifyConfinedDirectory(
  root: string,
  rootIdentity: string,
  relativeNativePath: string,
): Promise<string | undefined> {
  try {
    await canonicalParents(root, rootIdentity, NodePath.join(relativeNativePath, "_"));
    const directory = NodePath.join(root, relativeNativePath);
    const info = await lstatIfPresent(directory);
    if (
      info === undefined ||
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      !sameGitReceiptDirectory(directory, await NodeFSP.realpath(directory))
    ) {
      return undefined;
    }
    return directory;
  } catch {
    return undefined;
  }
}

async function readConfinedPnpmLockfile(
  root: string,
  rootIdentity: string,
): Promise<string | undefined> {
  const lockRelative = NodePath.join("node_modules", ".pnpm", "lock.yaml");
  try {
    const lockAbsolute = confinedReceiptPath(root, lockRelative);
    const parents = await canonicalParents(root, rootIdentity, lockRelative);
    const info = await lstatIfPresent(lockAbsolute);
    if (
      info === undefined ||
      info.isSymbolicLink() ||
      !info.isFile() ||
      info.nlink !== 1n ||
      info.size > BigInt(MAX_PNPM_LOCKFILE_BYTES) ||
      !sameGitReceiptDirectory(lockAbsolute, await NodeFSP.realpath(lockAbsolute))
    ) {
      return undefined;
    }
    const verifyPath = receiptPathVerifier(
      root,
      rootIdentity,
      "node_modules/.pnpm/lock.yaml",
      lockAbsolute,
      lockRelative,
      parents,
      info,
      1n,
    );
    const chunks: Buffer[] = [];
    await readVerifiedReceiptFile(
      "node_modules/.pnpm/lock.yaml",
      lockAbsolute,
      info,
      verifyPath,
      (bytes) => {
        chunks.push(Buffer.from(bytes));
      },
      1n,
    );
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return undefined;
  }
}

async function loadConfinedPnpmDirectoryGroups(
  root: string,
  rootIdentity: string,
): Promise<ReadonlyArray<ReadonlyArray<string>> | undefined> {
  const pnpmRelative = NodePath.join("node_modules", ".pnpm");
  const pnpmDir = await verifyConfinedDirectory(root, rootIdentity, pnpmRelative);
  if (pnpmDir === undefined) return undefined;
  const rawLockfile = await readConfinedPnpmLockfile(root, rootIdentity);
  if (rawLockfile === undefined) return undefined;

  let parsed: unknown;
  try {
    parsed = parseYaml(rawLockfile);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.packages)) return undefined;

  const directoryDeps: Array<{ readonly pkgName: string; readonly sourceDir: string }> = [];
  for (const [key, entry] of Object.entries(parsed.packages)) {
    if (!isPlainRecord(entry) || !isPlainRecord(entry.resolution)) continue;
    if (entry.resolution.type !== "directory" || typeof entry.resolution.directory !== "string") {
      continue;
    }
    const pkgName = parsePnpmDirectoryPackageName(key);
    const sourceDir = normalizePnpmSourceDirectory(entry.resolution.directory);
    if (pkgName !== undefined && sourceDir !== undefined) {
      directoryDeps.push({ pkgName, sourceDir });
    }
  }
  if (directoryDeps.length === 0) return undefined;

  const storeEntries = await NodeFSP.readdir(pnpmDir, { withFileTypes: true }).catch(() => []);
  const dirNames = storeEntries
    .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory())
    .map((entry) => entry.name);
  if (dirNames.length === 0) return undefined;

  const mirrorsBySourceDir = new Map<string, Set<string>>();
  for (const { pkgName, sourceDir } of directoryDeps) {
    if (
      (await verifyConfinedDirectory(
        root,
        rootIdentity,
        NodePath.join(...sourceDir.split("/")),
      )) === undefined
    ) {
      continue;
    }
    for (const entryName of dirNames) {
      if (!matchesPnpmStoreEntry(entryName, pkgName)) continue;
      const mirrorParts = [
        "node_modules",
        ".pnpm",
        entryName,
        "node_modules",
        ...pkgName.split("/"),
      ];
      if (
        (await verifyConfinedDirectory(root, rootIdentity, NodePath.join(...mirrorParts))) ===
        undefined
      ) {
        continue;
      }
      let targets = mirrorsBySourceDir.get(sourceDir);
      if (targets === undefined) {
        targets = new Set<string>();
        mirrorsBySourceDir.set(sourceDir, targets);
      }
      targets.add(mirrorParts.join("/"));
    }
  }
  return [...mirrorsBySourceDir].map(([sourceDir, mirrors]) => [sourceDir, ...mirrors]);
}

function createConfinedHardLinkAccountant(root: string, rootIdentity: string): HardLinkVerifier {
  let cachedGroups: Promise<ReadonlyArray<ReadonlyArray<string>> | undefined> | undefined;
  return async (file, absolute, info) => {
    if (!info.isFile() || info.nlink === 1n) return 1n;
    const normalizedFile = file.replaceAll("\\", "/");
    cachedGroups ??= loadConfinedPnpmDirectoryGroups(root, rootIdentity);
    const groups = await cachedGroups;
    if (groups === undefined || groups.length === 0) {
      throw multiplyLinkedReceiptFile(normalizedFile, info.nlink);
    }
    const verifiedSiblings = new Set<string>();
    for (const groupDirs of groups) {
      for (const dir of groupDirs) {
        if (!normalizedFile.startsWith(`${dir}/`)) continue;
        const subPathPosix = normalizedFile.slice(dir.length + 1);
        if (subPathPosix.length === 0) continue;
        for (const siblingDir of groupDirs) {
          if (siblingDir === dir) continue;
          try {
            const siblingRelative = NodePath.join(
              ...siblingDir.split("/"),
              ...subPathPosix.split("/"),
            );
            const siblingAbsolute = confinedReceiptPath(root, siblingRelative);
            if (sameGitReceiptDirectory(siblingAbsolute, absolute)) continue;
            await canonicalParents(root, rootIdentity, NodePath.relative(root, siblingAbsolute));
            const siblingInfo = await lstatIfPresent(siblingAbsolute);
            if (
              siblingInfo === undefined ||
              siblingInfo.isSymbolicLink() ||
              !siblingInfo.isFile() ||
              !sameFileIdentity(info, siblingInfo)
            ) {
              continue;
            }
            const siblingReal = await NodeFSP.realpath(siblingAbsolute);
            if (!sameGitReceiptDirectory(siblingAbsolute, siblingReal)) continue;
            verifiedSiblings.add(siblingReal);
          } catch {
            // Reject unverified sibling candidates by leaving them out of expectedNlink.
          }
        }
      }
    }
    const expectedNlink = 1n + BigInt(verifiedSiblings.size);
    if (info.nlink !== expectedNlink) {
      throw multiplyLinkedReceiptFile(normalizedFile, info.nlink);
    }
    return expectedNlink;
  };
}

function receiptPathVerifier(
  root: string,
  rootIdentity: string,
  file: string,
  absolute: string,
  relative: string,
  parents: ReadonlyArray<NodeFS.BigIntStats>,
  info: NodeFS.BigIntStats,
  expectedNlink = 1n,
  verifyHardLinks?: HardLinkVerifier,
) {
  return async () => {
    const currentParents = await canonicalParents(root, rootIdentity, relative);
    const current = await lstatIfPresent(absolute);
    if (current?.isFile()) {
      if (current.nlink !== expectedNlink) {
        throw multiplyLinkedReceiptFile(file, current.nlink);
      }
      if (verifyHardLinks !== undefined && current.nlink > 1n) {
        const verifiedNlink = await verifyHardLinks(file, absolute, current);
        if (verifiedNlink !== expectedNlink) {
          throw multiplyLinkedReceiptFile(file, current.nlink);
        }
      }
    }
    if (
      parents.length !== relative.split(NodePath.sep).length ||
      currentParents.length !== parents.length ||
      currentParents.some((parent, index) => !sameFileIdentity(parent, parents[index]!)) ||
      current === undefined ||
      current.mode !== info.mode ||
      current.ctimeNs !== info.ctimeNs ||
      !sameFileIdentity(info, current) ||
      (info.isFile() && !sameGitReceiptDirectory(absolute, await NodeFSP.realpath(absolute)))
    ) {
      throw changedReceiptPath();
    }
  };
}

async function readVerifiedReceiptFile(
  file: string,
  absolute: string,
  info: NodeFS.BigIntStats,
  verifyPath: () => Promise<void>,
  onChunk: (bytes: Buffer, length: number) => void,
  expectedNlink = 1n,
) {
  let length = 0;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const handle = await NodeFSP.open(absolute, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const verifyHandle = async () => {
      const stat = await handle.stat({ bigint: true });
      if (stat.isFile() && stat.nlink !== expectedNlink) {
        throw multiplyLinkedReceiptFile(file, stat.nlink);
      }
      if (!stat.isFile() || !sameFileIdentity(stat, info) || stat.ctimeNs !== info.ctimeNs) {
        throw changedReceiptPath();
      }
      await verifyPath();
    };
    await verifyHandle();
    const buffer = Buffer.alloc(64 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
      onChunk(buffer.subarray(0, bytesRead), length);
    }
    await verifyHandle();
    if (BigInt(length) !== info.size) throw changedReceiptPath();
  } finally {
    await handle.close();
  }
}

async function fileState(
  root: string,
  rootIdentity: string,
  file: string,
  blobHash: BlobHash,
  trackedMode: RegularMode | "120000" | undefined,
  allowDirectoryAsDeleted: boolean,
  verifyHardLinks?: HardLinkVerifier,
  maxTextBytes = MAX_PREIMAGE_BYTES,
) {
  const absolute = confinedReceiptPath(root, file);
  const relative = NodePath.relative(root, absolute);
  const parents = await canonicalParents(root, rootIdentity, relative);
  const info = await lstatIfPresent(absolute);
  if (info === undefined || (info.isDirectory() && allowDirectoryAsDeleted)) {
    if (info !== undefined) {
      await receiptPathVerifier(root, rootIdentity, file, absolute, relative, parents, info)();
    }
    return { state: "deleted", contentDigest: null, mode: undefined, oid: undefined, text: "" };
  }

  const expectedNlink =
    info.isFile() && verifyHardLinks !== undefined
      ? await verifyHardLinks(file, absolute, info)
      : 1n;
  const verifyPath = receiptPathVerifier(
    root,
    rootIdentity,
    file,
    absolute,
    relative,
    parents,
    info,
    expectedNlink,
    verifyHardLinks,
  );
  if (info.isSymbolicLink()) {
    const link = await NodeFSP.readlink(absolute, { encoding: "buffer" });
    await verifyPath();
    const contentDigest = hash(link);
    return {
      state: `symlink:${contentDigest}`,
      contentDigest,
      mode: "120000" as const,
      oid: gitBlobHash(blobHash, link.length).update(link).digest("hex"),
      text:
        link.length > MAX_PREIMAGE_BYTES ? undefined : link.includes(0) ? null : receiptText(link),
    };
  }
  if (!info.isFile()) {
    throw new GitReceiptError({ message: "A receipt path has an unsupported file type." });
  }
  if (info.nlink !== expectedNlink) {
    throw multiplyLinkedReceiptFile(file, info.nlink);
  }
  const digest = NodeCrypto.createHash("sha256");
  const blobDigest = gitBlobHash(blobHash, info.size);
  let binary = false;
  let chunks: Buffer[] | undefined = info.size <= BigInt(maxTextBytes) ? [] : undefined;
  let readBytes = 0;
  await readVerifiedReceiptFile(
    file,
    absolute,
    info,
    verifyPath,
    (bytes, length) => {
      digest.update(bytes);
      blobDigest.update(bytes);
      readBytes = length;
      if (length > maxTextBytes) chunks = undefined;
      chunks?.push(Buffer.from(bytes));
      binary ||= bytes.includes(0);
    },
    expectedNlink,
  );
  const mode = trackedMode ?? ((info.mode & 0o100n) === 0n ? "100644" : "100755");
  const executableBits =
    trackedMode === undefined ? (info.mode & 0o111n).toString(8) : mode === "100755" ? "100" : "0";
  const contentDigest = digest.digest("hex");
  let text: string | null | undefined;
  if (chunks === undefined) {
    text = undefined;
  } else if (binary) {
    text = readBytes <= MAX_PREIMAGE_BYTES ? null : undefined;
  } else {
    const decoded = receiptText(Buffer.concat(chunks));
    text = decoded === null && readBytes > MAX_PREIMAGE_BYTES ? undefined : decoded;
  }
  return {
    state:
      mode === "120000" ? `symlink:${contentDigest}` : `file:${executableBits}:${contentDigest}`,
    contentDigest,
    mode,
    oid: blobDigest.digest("hex"),
    text,
  };
}

function gitBlobHash(algorithm: BlobHash, size: number | bigint) {
  return NodeCrypto.createHash(algorithm).update(`blob ${size}\0`);
}

function receiptText(bytes: Buffer): string | null {
  const decoded = bytes.toString("utf8");
  return Buffer.from(decoded).equals(bytes) ? decoded : null;
}

const readFileState = Effect.fn("DelegatedTaskReceiptGitState.readFileState")(
  (
    root: string,
    rootIdentity: string,
    file: string,
    blobHash: BlobHash,
    trackedMode: RegularMode | "120000" | undefined,
    allowDirectoryAsDeleted: boolean,
    verifyHardLinks?: HardLinkVerifier,
    maxTextBytes = MAX_PREIMAGE_BYTES,
  ) =>
    Effect.tryPromise({
      try: () =>
        fileState(
          root,
          rootIdentity,
          file,
          blobHash,
          trackedMode,
          allowDirectoryAsDeleted,
          verifyHardLinks,
          maxTextBytes,
        ),
      catch: (cause) =>
        isGitReceiptError(cause)
          ? cause
          : new GitReceiptError({ message: "Unable to fingerprint a delegated receipt file." }),
    }),
);

const readFilteredPaths = Effect.fn("DelegatedTaskReceiptGitState.readFilteredPaths")(function* (
  execute: Execute,
  root: string,
  files: ReadonlyArray<string>,
) {
  const filtered = new Set<string>();
  if (files.length === 0) return filtered;
  const attrs = yield* readGit(
    execute,
    root,
    ["check-attr", "-z", "--stdin", "filter"],
    MAX_INDEX_METADATA_BYTES,
    `${files.join("\0")}\0`,
  );
  const fields = attrs.split("\0");
  if (fields.length !== 3 * files.length + 1 || fields.at(-1) !== "") {
    return yield* new GitReceiptError({
      message: "Git returned invalid receipt filter attributes.",
    });
  }
  for (const [i, file] of files.entries()) {
    const [path, name, value] = fields.slice(3 * i, 3 * i + 3);
    if (path !== file || name !== "filter") {
      return yield* new GitReceiptError({
        message: "Git returned invalid receipt filter attributes.",
      });
    }
    if (value !== "unspecified" && value !== "unset") filtered.add(file);
  }
  return filtered;
});

// Unlike --modified, --cached --debug never asks Git to verify stat mismatches by opening files.
const discoverTrackedCandidates = Effect.fn(
  "DelegatedTaskReceiptGitState.discoverTrackedCandidates",
)(function* (
  execute: Execute,
  root: string,
  rootIdentity: string,
  trustFileMode: boolean,
  captureFiltered: boolean,
  verifyHardLinks?: HardLinkVerifier,
) {
  const indexPath = (yield* readGit(execute, root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ])).replace(/\r?\n$/, "");
  const indexPathError = invalidGitReceiptPath(indexPath);
  if (indexPathError !== undefined) return yield* indexPathError;
  const indexTimestamp = NodePath.isAbsolute(indexPath)
    ? yield* Effect.tryPromise({
        try: async () => (await lstatIfPresent(indexPath))?.mtimeNs,
        catch: () => new GitReceiptError({ message: "Unable to inspect the receipt index." }),
      })
    : undefined;
  const cached = yield* readGit(
    execute,
    root,
    ["ls-files", "--cached", "--stage", "--debug", "-t", "-z", "--", ...receiptPathspecs],
    MAX_INDEX_METADATA_BYTES,
  );
  const record =
    /([HMS]) (100644|100755|120000|160000) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t([^\0]+)\0  ctime: (\d+):(\d+)\n  mtime: (\d+):(\d+)\n  dev: \d+\tino: \d+\n  uid: \d+\tgid: \d+\n  size: (\d+)\tflags: ([0-9a-f]+)\n/y;
  const tracked = [];
  const trackedDirs = new Set<string>();
  const trackedFiles = new Set<string>();
  const timestamp = (seconds: string, nanos: string) =>
    BigInt(seconds) * 1_000_000_000n + BigInt(nanos);
  while (record.lastIndex < cached.length) {
    const entry = record.exec(cached);
    if (entry === null) {
      return yield* new GitReceiptError({
        message: "Git returned invalid receipt index metadata.",
      });
    }
    const [, tag, mode, oid, stage, file, ctime, ctimeNs, mtime, mtimeNs, size, flags] = entry;
    if (isDelegatedReceiptExempt(file!)) continue;
    const pathError = invalidGitReceiptPath(file!);
    if (pathError !== undefined) return yield* pathError;
    if (tag === "M" || stage !== "0") {
      return yield* new GitReceiptError({
        message: "The delegated Git worktree has unresolved merge conflicts.",
      });
    }
    if (tag !== "S") {
      trackedFiles.add(file!);
      for (let slash = file!.indexOf("/"); slash !== -1; slash = file!.indexOf("/", slash + 1)) {
        trackedDirs.add(file!.slice(0, slash));
      }
    }
    tracked.push({
      tag,
      mode,
      oid,
      file: file!,
      ctime: timestamp(ctime!, ctimeNs!),
      mtime: timestamp(mtime!, mtimeNs!),
      size: BigInt(size!),
      intentToAdd: (BigInt(`0x${flags!}`) & GIT_INDEX_INTENT_TO_ADD_FLAG) !== 0n,
    });
  }
  // A single attribute query covers worktree, index, and global rules without running filters.
  const filtered = yield* readFilteredPaths(
    execute,
    root,
    captureFiltered
      ? tracked.filter(({ mode }) => isRegularMode(mode)).map(({ file }) => file)
      : [],
  );
  const candidates = yield* Effect.filter(
    tracked,
    ({ tag, mode, oid, file, ctime, mtime, size, intentToAdd }) =>
      Effect.gen(function* () {
        if (intentToAdd) return true;
        const candidate = yield* Effect.tryPromise({
          try: async () => {
            const absolute = confinedReceiptPath(root, file);
            const info = await lstatIfPresent(absolute);
            if (info === undefined) return tag !== "S";
            if (mode === "160000" && info.isDirectory()) {
              const gitMarker = NodePath.join(absolute, ".git");
              await canonicalParents(root, rootIdentity, NodePath.relative(root, gitMarker));
              return (await lstatIfPresent(gitMarker)) === undefined ? false : absolute;
            }
            if (mode === "120000" ? !info.isSymbolicLink() : !info.isFile()) return true;
            const expectedNlink = info.isFile()
              ? verifyHardLinks !== undefined
                ? await verifyHardLinks(file, absolute, info)
                : info.nlink !== 1n
                  ? (() => {
                      throw multiplyLinkedReceiptFile(file, info.nlink);
                    })()
                  : 1n
              : 1n;
            if (
              trustFileMode &&
              info.isFile() &&
              ((info.mode & 0o100n) !== 0n) !== (mode === "100755")
            ) {
              return true;
            }
            // Git for Windows stores creation time, which does not detect an in-place write.
            const ctimeMatches =
              NodePath.sep === "\\"
                ? info.birthtimeNs === ctime && info.ctimeNs === mtime
                : info.ctimeNs === ctime;
            if (
              indexTimestamp !== undefined &&
              mtime < indexTimestamp &&
              info.mtimeNs === mtime &&
              ctimeMatches &&
              info.size === size
            ) {
              return false;
            }
            if (tag === "S" || !isRegularMode(mode) || !info.isFile() || oid === undefined) {
              return true;
            }
            const relative = NodePath.relative(root, absolute);
            const parents = await canonicalParents(root, rootIdentity, relative);
            const verifyPath = receiptPathVerifier(
              root,
              rootIdentity,
              file,
              absolute,
              relative,
              parents,
              info,
              expectedNlink,
              verifyHardLinks,
            );
            const blob = gitBlobHash(oid.length === 40 ? "sha1" : "sha256", info.size);
            await readVerifiedReceiptFile(
              file,
              absolute,
              info,
              verifyPath,
              (bytes) => {
                blob.update(bytes);
              },
              expectedNlink,
            );
            return blob.digest("hex") !== oid;
          },
          catch: (cause) =>
            isGitReceiptError(cause)
              ? cause
              : new GitReceiptError({ message: "Unable to inspect a tracked receipt path." }),
        });
        if (typeof candidate !== "string") return candidate;
        const identity = yield* resolveDelegatedTaskGitWorktree(execute, candidate);
        if (!(yield* matchesGitReceiptRootDirectory(candidate, identity))) {
          return yield* new GitReceiptError({
            message: "A receipt gitlink has a redirected checkout.",
          });
        }
        const nested = yield* captureDelegatedTaskGitBaseline(
          execute,
          candidate,
          { ...identity, kind: "inherited" },
          false,
        );
        return nested.head !== oid || nested.entries.length > 0;
      }),
    { concurrency: 16 },
  );
  return { filtered, candidates: candidates.map(({ file }) => file), trackedDirs, trackedFiles };
});

const readIndexDiff = Effect.fn("DelegatedTaskReceiptGitState.readIndexDiff")(function* (
  execute: Execute,
  root: string,
  commit: string,
) {
  if (!gitCommitIdPattern.test(commit)) {
    return yield* new GitReceiptError({
      message: "The delegated Git receipt has no valid baseline commit.",
    });
  }
  const output = yield* readGit(execute, root, [
    "diff",
    "--cached",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "-z",
    commit,
    "--",
    ...receiptPathspecs,
  ]);
  const entries = new Map<string, string>();
  const fields = output.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) {
    return yield* new GitReceiptError({ message: "Git returned an invalid receipt index record." });
  }
  for (let i = 0; i < fields.length; i += 2) {
    const raw = fields[i];
    const file = fields[i + 1];
    const [oldMode, mode, oldOid, oid, status, ...extra] = raw?.split(" ") ?? [];
    if (
      !oldMode ||
      !oldMode.startsWith(":") ||
      !indexModePattern.test(oldMode.slice(1)) ||
      !mode ||
      !indexModePattern.test(mode) ||
      !oldOid ||
      !gitCommitIdPattern.test(oldOid) ||
      !oid ||
      !gitCommitIdPattern.test(oid) ||
      !status ||
      extra.length !== 0 ||
      !file
    ) {
      return yield* new GitReceiptError({
        message: "Git returned an invalid receipt index record.",
      });
    }
    if (isDelegatedReceiptExempt(file)) continue;
    const pathError = invalidGitReceiptPath(file);
    if (pathError !== undefined) return yield* pathError;
    if (status === "U") {
      return yield* new GitReceiptError({
        message: "The delegated Git worktree has unresolved merge conflicts.",
      });
    }
    if (!/^[ADMT]$/.test(status)) {
      return yield* new GitReceiptError({
        message: "Git returned an invalid receipt index record.",
      });
    }
    entries.set(file, `${mode} ${oid}`);
  }
  return entries;
});

const discoverChanges = Effect.fn("DelegatedTaskReceiptGitState.discoverChanges")(function* (
  execute: Execute,
  root: string,
  rootIdentity: string,
  head: string,
  captureFiltered = false,
  currentHead = head,
  verifyHardLinks?: HardLinkVerifier,
) {
  if (!gitCommitIdPattern.test(head) || !gitCommitIdPattern.test(currentHead)) {
    return yield* new GitReceiptError({
      message: "The delegated Git receipt has no valid baseline commit.",
    });
  }
  const fileMode = (yield* readGit(execute, root, [
    "config",
    "--type=bool",
    "--get",
    "--default",
    "true",
    "core.filemode",
  ])).trim();
  const trustFileMode = fileMode !== "false";
  const symlinks = (yield* readGit(execute, root, [
    "config",
    "--type=bool",
    "--get",
    "--default",
    "true",
    "core.symlinks",
  ])).trim();
  const trustSymlinks = symlinks !== "false";
  const { candidates, filtered, trackedDirs, trackedFiles } = yield* discoverTrackedCandidates(
    execute,
    root,
    rootIdentity,
    trustFileMode,
    captureFiltered,
    verifyHardLinks,
  );
  const untrackedOutput = yield* readGit(execute, root, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    "--",
    ...receiptPathspecs,
  ]);
  const untrackedFiles = untrackedOutput.split("\0");
  if (untrackedFiles.pop() !== "" || untrackedFiles.includes("")) {
    return yield* new GitReceiptError({ message: "Git returned invalid untracked receipt paths." });
  }
  const untracked = new Set<string>();
  for (const file of untrackedFiles) {
    if (isDelegatedReceiptExempt(file)) continue;
    const pathError = invalidGitReceiptPath(file);
    if (pathError !== undefined) return yield* pathError;
    untracked.add(file);
  }
  const index = yield* readIndexDiff(execute, root, head);
  const staged = currentHead === head ? index : yield* readIndexDiff(execute, root, currentHead);
  return {
    index,
    staged,
    untracked,
    trackedDirs,
    trackedFiles,
    trustFileMode,
    trustSymlinks,
    filtered,
    files: new Set([...index.keys(), ...staged.keys(), ...candidates, ...untracked, ...filtered]),
  };
});

const readIgnoredEntries = Effect.fn("DelegatedTaskReceiptGitState.readIgnoredEntries")(function* (
  execute: Execute,
  root: string,
  pathspecs: ReadonlyArray<string>,
) {
  const output = yield* execute({
    operation: "DelegatedTaskReceiptGitState",
    cwd: root,
    args: [
      "--no-optional-locks",
      "--no-replace-objects",
      "-c",
      "core.fsmonitor=false",
      "ls-files",
      "-z",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "--no-empty-directory",
      "--",
      ...pathspecs,
    ],
    allowNonZeroExit: true,
    maxOutputBytes: MAX_IGNORED_OUTPUT_BYTES,
  }).pipe(
    Effect.mapError(() => new GitReceiptError({ message: "Unable to read Git receipt state." })),
  );
  if (output.exitCode !== 0) {
    return yield* new GitReceiptError({ message: "Git receipt state was unavailable." });
  }
  if (output.stdoutTruncated) {
    return { truncated: true as const, entries: [] as ReadonlyArray<string> };
  }
  const entries = output.stdout.split("\0");
  if (entries.pop() !== "" || entries.includes("")) {
    return yield* new GitReceiptError({
      message: "Git returned invalid untracked receipt paths.",
    });
  }
  const parsed: string[] = [];
  for (const entry of entries) {
    const trimmed = entry.endsWith("/") ? entry.slice(0, -1) : entry;
    if (isDelegatedReceiptExempt(trimmed)) continue;
    const pathError = invalidGitReceiptPath(trimmed);
    if (pathError !== undefined) return yield* pathError;
    parsed.push(entry);
  }
  return { truncated: false as const, entries: parsed };
});

const MAX_IGNORED_PATHSPEC_BATCH_COUNT = 64;
const MAX_IGNORED_PATHSPEC_BATCH_BYTES = 8_192;
const MAX_CHECK_IGNORE_BATCH_COUNT = 256;
const MAX_CHECK_IGNORE_BATCH_BYTES = 64 * 1024;

const readDirectlyIgnoredDirs = Effect.fn("DelegatedTaskReceiptGitState.readDirectlyIgnoredDirs")(
  function* (execute: Execute, root: string, dirs: ReadonlyArray<string>) {
    const ignoredDirs = new Set<string>();
    if (dirs.length === 0) return ignoredDirs;
    const uniqueDirs = [...new Set(dirs)];
    const batches: string[][] = [];
    let batch: string[] = [];
    let batchBytes = 0;
    for (const dir of uniqueDirs) {
      const dirBytes = Buffer.byteLength(dir) + 1;
      if (
        batch.length > 0 &&
        (batch.length >= MAX_CHECK_IGNORE_BATCH_COUNT ||
          batchBytes + dirBytes > MAX_CHECK_IGNORE_BATCH_BYTES)
      ) {
        batches.push(batch);
        batch = [];
        batchBytes = 0;
      }
      batch.push(dir);
      batchBytes += dirBytes;
    }
    if (batch.length > 0) batches.push(batch);

    for (const chunk of batches) {
      const output = yield* execute({
        operation: "DelegatedTaskReceiptGitState",
        cwd: root,
        args: [
          "--no-optional-locks",
          "--no-replace-objects",
          "-c",
          "core.fsmonitor=false",
          "check-ignore",
          "--no-index",
          "-z",
          "--stdin",
        ],
        stdin: `${chunk.join("\0")}\0`,
        allowNonZeroExit: true,
        maxOutputBytes: MAX_IGNORED_OUTPUT_BYTES,
      }).pipe(
        Effect.mapError(
          () => new GitReceiptError({ message: "Unable to read Git ignore receipt state." }),
        ),
      );
      if ((output.exitCode !== 0 && output.exitCode !== 1) || output.stdoutTruncated) {
        return yield* new GitReceiptError({
          message: "Git ignore receipt state was unavailable or truncated.",
        });
      }
      if (output.exitCode === 1 || output.stdout === "") continue;
      const matched = output.stdout.split("\0");
      if (matched.pop() !== "" || matched.includes("")) {
        return yield* new GitReceiptError({
          message: "Git returned invalid check-ignore receipt paths.",
        });
      }
      for (const entry of matched) {
        ignoredDirs.add(entry.endsWith("/") ? entry.slice(0, -1) : entry);
      }
    }
    return ignoredDirs;
  },
);

const readSafeIgnoredDirEntries = Effect.fn("DelegatedTaskReceiptGitState.readSafeDirEntries")(
  function* (root: string, rootIdentity: string, dir: string | undefined) {
    return yield* Effect.tryPromise({
      try: async () => {
        const target = dir === undefined ? root : confinedReceiptPath(root, dir);
        if (dir === undefined) {
          const info = await lstatIfPresent(root);
          if (
            info === undefined ||
            info.isSymbolicLink() ||
            !info.isDirectory() ||
            fileIdentity(info) !== rootIdentity ||
            !sameGitReceiptDirectory(root, await NodeFSP.realpath(root))
          ) {
            throw new GitReceiptError({
              message: "The delegated checkout root has an invalid directory target.",
            });
          }
        } else {
          const relative = NodePath.relative(root, target);
          await canonicalParents(root, rootIdentity, NodePath.join(relative, "_"));
          const info = await lstatIfPresent(target);
          if (
            info === undefined ||
            info.isSymbolicLink() ||
            !info.isDirectory() ||
            !sameGitReceiptDirectory(target, await NodeFSP.realpath(target))
          ) {
            throw new GitReceiptError({
              message: "A receipt path has a redirected parent directory.",
            });
          }
        }
        const dirents = await NodeFSP.readdir(target, { withFileTypes: true });
        const children: Array<{ readonly path: string; readonly isDirectory: boolean }> = [];
        for (const dirent of dirents.toSorted((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        )) {
          const pathError = invalidGitReceiptPath(dirent.name);
          if (pathError !== undefined) throw pathError;
          if (dirent.name === ".git") continue;
          const child = dir === undefined ? dirent.name : `${dir}/${dirent.name}`;
          if (isDelegatedReceiptExempt(child)) continue;
          children.push({
            path: child,
            isDirectory: !dirent.isSymbolicLink() && dirent.isDirectory(),
          });
        }
        return children;
      },
      catch: (cause) =>
        isGitReceiptError(cause)
          ? cause
          : new GitReceiptError({ message: "Unable to inspect a mixed receipt directory." }),
    });
  },
);

const discoverIgnoredPaths = Effect.fn("DelegatedTaskReceiptGitState.discoverIgnoredPaths")(
  function* (
    execute: Execute,
    root: string,
    rootIdentity: string,
    untracked: ReadonlySet<string>,
    trackedDirs: ReadonlySet<string>,
    trackedFiles: ReadonlySet<string>,
  ) {
    const ignored = new Set<string>();
    const mixedDirSet = new Set<string>();
    for (const file of untracked) {
      for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
        const dir = file.slice(0, slash);
        if (!trackedDirs.has(dir) && !isDelegatedReceiptExempt(dir)) {
          mixedDirSet.add(dir);
        }
      }
    }
    const collapsedSubtrees: string[] = [];
    const partitionedDirs = new Set<string>();
    const expandedUnignoredDirs = new Set<string>();
    const isUnderCollapsedSubtree = (dir: string) =>
      collapsedSubtrees.some((prefix) => dir === prefix.slice(0, -1) || dir.startsWith(prefix));
    const pickBestSubtree = (
      counts: ReadonlyMap<string, number>,
      preferCountFirst: boolean,
    ): string | undefined => {
      let best: string | undefined;
      let bestCount = 1;
      let bestDepth = -1;
      for (const [dir, count] of counts) {
        if (count <= 1) continue;
        const dirDepth = dir.split("/").length;
        const better = preferCountFirst
          ? count > bestCount ||
            (count === bestCount &&
              (dirDepth > bestDepth ||
                (dirDepth === bestDepth && (best === undefined || dir < best))))
          : dirDepth > bestDepth ||
            (dirDepth === bestDepth &&
              (count > bestCount || (count === bestCount && (best === undefined || dir < best))));
        if (better) {
          best = dir;
          bestCount = count;
          bestDepth = dirDepth;
        }
      }
      return best;
    };
    const compactLargestSubtree = (): boolean => {
      const directUnpartitioned = new Map<string, number>();
      const directPartitioned = new Map<string, number>();
      const ancestorUnpartitioned = new Map<string, number>();
      const ancestorPartitioned = new Map<string, number>();
      for (const entry of ignored) {
        const normalized = entry.endsWith("/") ? entry.slice(0, -1) : entry;
        const lastSlash = normalized.lastIndexOf("/");
        if (lastSlash > 0) {
          const parent = normalized.slice(0, lastSlash);
          if (!isUnderCollapsedSubtree(parent)) {
            const target = partitionedDirs.has(parent) ? directPartitioned : directUnpartitioned;
            target.set(parent, (target.get(parent) ?? 0) + 1);
          }
        }
        for (
          let slash = normalized.indexOf("/");
          slash !== -1;
          slash = normalized.indexOf("/", slash + 1)
        ) {
          const ancestor = normalized.slice(0, slash);
          if (isUnderCollapsedSubtree(ancestor)) continue;
          const target = partitionedDirs.has(ancestor)
            ? ancestorPartitioned
            : ancestorUnpartitioned;
          target.set(ancestor, (target.get(ancestor) ?? 0) + 1);
        }
      }
      const chosen =
        pickBestSubtree(directUnpartitioned, true) ??
        pickBestSubtree(ancestorUnpartitioned, false) ??
        pickBestSubtree(directPartitioned, false) ??
        pickBestSubtree(ancestorPartitioned, false);
      return chosen !== undefined ? collapseSubtree(chosen) : false;
    };
    const ensureIgnoredCapacity = (extraEntries: number): boolean => {
      while (ignored.size + extraEntries > MAX_IGNORED_ENTRIES) {
        if (!compactLargestSubtree()) return false;
      }
      return true;
    };
    const collapseSubtree = (dir: string): boolean => {
      const prefix = `${dir}/`;
      for (const existing of ignored) {
        if (existing === dir || existing.startsWith(prefix)) {
          ignored.delete(existing);
        }
      }
      if (!ignored.has(prefix) && !ensureIgnoredCapacity(1)) {
        return false;
      }
      ignored.add(prefix);
      collapsedSubtrees.push(prefix);
      return ignored.size <= MAX_IGNORED_ENTRIES;
    };
    const addIgnoredEntry = (
      entry: string,
      collapseTarget: string | undefined,
    ): "ok" | "collapsed" | "global_truncated" => {
      const normalized = entry.endsWith("/") ? entry.slice(0, -1) : entry;
      if (isUnderCollapsedSubtree(normalized)) return "ok";
      ignored.add(entry);
      if (ignored.size > MAX_IGNORED_ENTRIES && !ensureIgnoredCapacity(0)) {
        if (collapseTarget === undefined) return "global_truncated";
        return collapseSubtree(collapseTarget) ? "collapsed" : "global_truncated";
      }
      return "ok";
    };
    const recordIgnoredEntries = Effect.fn("DelegatedTaskReceiptGitState.recordIgnoredEntries")(
      function* (
        entries: ReadonlyArray<string>,
        collapseTarget: string | undefined,
      ): Effect.fn.Return<"ok" | "collapsed" | "global_truncated", GitReceiptError> {
        const fileEntries: string[] = [];
        const dirSet = new Set<string>();
        for (const entry of entries) {
          if (entry.endsWith("/")) {
            const dir = entry.slice(0, -1);
            if (!isUnderCollapsedSubtree(dir)) dirSet.add(dir);
          } else {
            fileEntries.push(entry);
          }
        }
        const dirNames = [...dirSet];
        const directlyIgnored = yield* readDirectlyIgnoredDirs(execute, root, dirNames);
        for (const entry of fileEntries) {
          const outcome = addIgnoredEntry(entry, collapseTarget);
          if (outcome !== "ok") return outcome;
        }
        for (const dir of dirNames) {
          if (!directlyIgnored.has(dir)) continue;
          const outcome = addIgnoredEntry(`${dir}/`, collapseTarget);
          if (outcome !== "ok") return outcome;
        }
        for (const dir of dirNames) {
          if (
            directlyIgnored.has(dir) ||
            isUnderCollapsedSubtree(dir) ||
            expandedUnignoredDirs.has(dir)
          ) {
            continue;
          }
          expandedUnignoredDirs.add(dir);
          const children = yield* readSafeIgnoredDirEntries(root, rootIdentity, dir);
          if (children.some((child) => child.isDirectory)) {
            partitionedDirs.add(dir);
          }
          const candidates = children
            .filter(({ path: child, isDirectory }) =>
              isDirectory
                ? !trackedDirs.has(child) && !mixedDirSet.has(child)
                : !trackedFiles.has(child) && !untracked.has(child),
            )
            .map(({ path: child }) => child);
          const outcome = yield* queryBatchedIgnored(candidates, dir);
          if (outcome === "global_truncated") return "global_truncated";
          if (collapseTarget !== undefined && isUnderCollapsedSubtree(collapseTarget)) {
            return "collapsed";
          }
        }
        return "ok";
      },
    );
    const queryBatchedIgnored = Effect.fn("DelegatedTaskReceiptGitState.queryBatchedIgnored")(
      function* (
        candidates: ReadonlyArray<string>,
        collapseTarget: string | undefined,
      ): Effect.fn.Return<"ok" | "collapsed" | "global_truncated", GitReceiptError> {
        if (candidates.length === 0) return "ok";
        if (candidates.length > MAX_IGNORED_ENTRIES) {
          if (collapseTarget === undefined) return "global_truncated";
          return collapseSubtree(collapseTarget) ? "collapsed" : "global_truncated";
        }
        const batches: string[][] = [];
        let batch: string[] = [];
        let batchBytes = 0;
        for (const child of candidates) {
          const pathspec = `:(top,literal)${child}`;
          const pathspecBytes = Buffer.byteLength(pathspec) + 1;
          if (
            batch.length > 0 &&
            (batch.length >= MAX_IGNORED_PATHSPEC_BATCH_COUNT ||
              batchBytes + pathspecBytes > MAX_IGNORED_PATHSPEC_BATCH_BYTES)
          ) {
            batches.push(batch);
            batch = [];
            batchBytes = 0;
          }
          batch.push(pathspec);
          batchBytes += pathspecBytes;
        }
        if (batch.length > 0) batches.push(batch);

        for (const pathspecs of batches) {
          if (collapseTarget !== undefined && isUnderCollapsedSubtree(collapseTarget)) {
            return "collapsed";
          }
          const result = yield* readIgnoredEntries(execute, root, pathspecs);
          if (result.truncated) {
            if (collapseTarget === undefined) return "global_truncated";
            return collapseSubtree(collapseTarget) ? "collapsed" : "global_truncated";
          }
          const outcome = yield* recordIgnoredEntries(result.entries, collapseTarget);
          if (outcome !== "ok") return outcome;
        }
        return "ok";
      },
    );

    const partitionOverflowedDirectory = Effect.fn(
      "DelegatedTaskReceiptGitState.partitionOverflowedDirectory",
    )(function* (
      dir: string | undefined,
    ): Effect.fn.Return<"ok" | "global_truncated", GitReceiptError> {
      if (dir !== undefined) partitionedDirs.add(dir);
      const entries = yield* readSafeIgnoredDirEntries(root, rootIdentity, dir);
      const leafCandidates: string[] = [];
      const trackedSubdirs: string[] = [];
      for (const entry of entries) {
        if (entry.isDirectory) {
          if (trackedDirs.has(entry.path)) {
            trackedSubdirs.push(entry.path);
          } else if (!mixedDirSet.has(entry.path)) {
            leafCandidates.push(entry.path);
          }
        } else if (!trackedFiles.has(entry.path) && !untracked.has(entry.path)) {
          leafCandidates.push(entry.path);
        }
      }
      const leafOutcome = yield* queryBatchedIgnored(leafCandidates, dir);
      if (leafOutcome === "global_truncated") return "global_truncated";
      if (leafOutcome === "collapsed") return "ok";

      for (const subdir of trackedSubdirs) {
        if (isUnderCollapsedSubtree(subdir)) continue;
        const subResult = yield* readIgnoredEntries(execute, root, [`:(top,literal)${subdir}`]);
        if (!subResult.truncated && subResult.entries.length <= MAX_IGNORED_ENTRIES) {
          const outcome = yield* recordIgnoredEntries(subResult.entries, subdir);
          if (outcome === "global_truncated") {
            return dir !== undefined && collapseSubtree(dir) ? "ok" : "global_truncated";
          }
          continue;
        }
        const nestedOutcome = yield* partitionOverflowedDirectory(subdir);
        if (nestedOutcome === "global_truncated") return "global_truncated";
      }
      return "ok";
    });

    const topLevel = yield* readIgnoredEntries(execute, root, receiptPathspecs);
    if (!topLevel.truncated && topLevel.entries.length <= MAX_IGNORED_ENTRIES) {
      const topOutcome = yield* recordIgnoredEntries(topLevel.entries, undefined);
      if (topOutcome === "global_truncated") {
        return { ignored: undefined, ignoredTruncated: true as const };
      }
    } else {
      const partitioned = yield* partitionOverflowedDirectory(undefined);
      if (partitioned === "global_truncated") {
        return { ignored: undefined, ignoredTruncated: true as const };
      }
    }

    const depth = (entry: string) => entry.split("/").length;
    const mixedDirs = [...mixedDirSet].toSorted(
      (left, right) => depth(left) - depth(right) || (left < right ? -1 : left > right ? 1 : 0),
    );
    for (const dir of mixedDirs) {
      if (isUnderCollapsedSubtree(dir)) continue;
      const entries = yield* readSafeIgnoredDirEntries(root, rootIdentity, dir);
      const candidates = entries
        .filter(({ path: child }) => !mixedDirSet.has(child) && !untracked.has(child))
        .map(({ path: child }) => child);
      const outcome = yield* queryBatchedIgnored(candidates, dir);
      if (outcome === "global_truncated") {
        return { ignored: undefined, ignoredTruncated: true as const };
      }
    }
    return { ignored: [...ignored].toSorted(), ignoredTruncated: undefined };
  },
);

function matchesIgnoredEntryExact(file: string, entry: string): boolean {
  return entry.endsWith("/")
    ? file === entry.slice(0, -1) || file.startsWith(entry)
    : file === entry;
}

function toggleAsciiSegmentCase(segment: string): string | undefined {
  let changed = false;
  let flipped = "";
  for (let index = 0; index < segment.length; index += 1) {
    const code = segment.charCodeAt(index);
    if (code >= 0x41 && code <= 0x5a) {
      changed = true;
      flipped += String.fromCharCode(code + 0x20);
    } else if (code >= 0x61 && code <= 0x7a) {
      changed = true;
      flipped += String.fromCharCode(code - 0x20);
    } else {
      flipped += segment[index]!;
    }
  }
  return changed ? flipped : undefined;
}

async function directoryIsCaseInsensitive(
  directory: string,
  root: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const cached = cache.get(directory);
  if (cached !== undefined) return cached;
  const info = await lstatIfPresent(directory);
  if (info !== undefined && !info.isSymbolicLink() && info.isDirectory()) {
    const names = await NodeFSP.readdir(directory).catch(() => [] as string[]);
    const probes = directory === root ? [".git", ...names] : names;
    for (const name of probes) {
      if (name === "" || name === "." || name === "..") continue;
      const flipped = toggleAsciiSegmentCase(name);
      if (flipped === undefined) continue;
      const actualStat = await lstatIfPresent(NodePath.join(directory, name));
      if (actualStat === undefined) continue;
      const toggledStat = await lstatIfPresent(NodePath.join(directory, flipped));
      const insensitive = toggledStat !== undefined && sameFileIdentity(actualStat, toggledStat);
      cache.set(directory, insensitive);
      return insensitive;
    }
  }
  cache.set(directory, true);
  return true;
}

function foldPathSegment(segment: string): string {
  return segment.normalize("NFC").toUpperCase().toLowerCase().toUpperCase().normalize("NFC");
}

type LaunchIgnoredProbeContext = {
  readonly gitDir: string;
  readonly commonDir: string;
  readonly directoryCaseCache: Map<string, boolean>;
  readonly segmentAliasCache: Map<string, boolean | undefined>;
  readonly volumeProbeParents: Map<bigint, string | null>;
};

function toProbeFsPath(target: string): string {
  if (target.startsWith("\\\\?\\")) return target;
  if (!isWindowsReceiptPath(target)) return target;
  const normalized = NodePath.win32.resolve(target).replaceAll("/", "\\");
  if (/^[a-zA-Z]:\\/.test(normalized)) return `\\\\?\\${normalized}`;
  if (normalized.startsWith("\\\\")) return `\\\\?\\UNC\\${normalized.slice(2)}`;
  return target;
}

const MAX_PROBE_REMOVE_ATTEMPTS = 5;
const TRANSIENT_PROBE_REMOVE_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EMFILE", "EAGAIN"]);

async function removeProbeDirectory(probeDir: string): Promise<void> {
  const target = toProbeFsPath(probeDir);
  for (let attempt = 1; attempt <= MAX_PROBE_REMOVE_ATTEMPTS; attempt += 1) {
    try {
      await NodeFSP.rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      const code =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : undefined;
      if (code === "ENOENT") return;
      if (
        attempt < MAX_PROBE_REMOVE_ATTEMPTS &&
        code !== undefined &&
        TRANSIENT_PROBE_REMOVE_CODES.has(code)
      ) {
        await Effect.runPromise(Effect.sleep(10 * 2 ** (attempt - 1)));
        continue;
      }
      throw new GitReceiptError({
        message: `Unable to remove receipt equivalence probe directory ${probeDir}.`,
      });
    }
  }
}

async function probeTwoNamesInDirectory(
  probeDir: string,
  left: string,
  right: string,
): Promise<boolean | undefined> {
  const windows = isWindowsReceiptPath(probeDir);
  const invalidSeg = (seg: string) =>
    seg === "" ||
    seg === "." ||
    seg === ".." ||
    seg.includes("/") ||
    seg.includes("\0") ||
    (windows && seg.includes("\\"));
  if (invalidSeg(left) || invalidSeg(right)) return undefined;
  const probeBase = toProbeFsPath(probeDir);
  const leftPath = windows ? `${probeBase}\\${left}` : NodePath.join(probeDir, left);
  const rightPath = windows ? `${probeBase}\\${right}` : NodePath.join(probeDir, right);
  try {
    await NodeFSP.mkdir(leftPath);
  } catch {
    return undefined;
  }
  try {
    await NodeFSP.mkdir(rightPath);
    return false;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code !== "EEXIST") return undefined;
    const [leftStat, rightStat] = await Promise.all([
      lstatIfPresent(leftPath),
      lstatIfPresent(rightPath),
    ]);
    return leftStat !== undefined && rightStat !== undefined
      ? sameFileIdentity(leftStat, rightStat)
      : undefined;
  }
}

async function resolveCaseInsensitiveProbeParent(
  dev: bigint,
  root: string,
  probeContext: LaunchIgnoredProbeContext,
): Promise<string | null> {
  if (probeContext.volumeProbeParents.has(dev)) {
    return probeContext.volumeProbeParents.get(dev)!;
  }
  const seen = new Set<string>();
  const candidates = [
    NodeOS.tmpdir(),
    probeContext.gitDir,
    probeContext.commonDir,
    NodePath.dirname(root),
  ];
  for (const candidate of candidates) {
    const realCandidate = await NodeFSP.realpath(candidate).catch(() => undefined);
    if (realCandidate === undefined || seen.has(realCandidate)) continue;
    seen.add(realCandidate);
    const stat = await lstatIfPresent(realCandidate);
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== dev) {
      continue;
    }
    let probeDir: string | undefined;
    try {
      probeDir = await NodeFSP.mkdtemp(
        toProbeFsPath(NodePath.join(realCandidate, "ec-receipt-eq-")),
      );
      const caseInsensitive = await probeTwoNamesInDirectory(probeDir, "a", "A");
      if (caseInsensitive === true) {
        probeContext.volumeProbeParents.set(dev, realCandidate);
        return realCandidate;
      }
    } catch {
      // Try next trusted candidate on the target volume.
    } finally {
      if (probeDir !== undefined) {
        await removeProbeDirectory(probeDir);
      }
    }
  }
  probeContext.volumeProbeParents.set(dev, null);
  return null;
}

async function resolveNearestExistingDev(
  directory: string,
  root: string,
): Promise<bigint | undefined> {
  let current = directory;
  for (;;) {
    const stat = await lstatIfPresent(current);
    if (stat !== undefined) return stat.dev;
    if (current === root) return undefined;
    const parent = NodePath.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function segmentsAliasOnVolume(
  parentDir: string,
  root: string,
  fileSeg: string,
  entrySeg: string,
  probeContext: LaunchIgnoredProbeContext,
): Promise<boolean | undefined> {
  const dev = await resolveNearestExistingDev(parentDir, root);
  if (dev === undefined) return undefined;
  const cacheKey = `${dev}:${entrySeg}\0${fileSeg}`;
  if (probeContext.segmentAliasCache.has(cacheKey)) {
    return probeContext.segmentAliasCache.get(cacheKey);
  }
  const probeParent = await resolveCaseInsensitiveProbeParent(dev, root, probeContext);
  if (probeParent === null) {
    probeContext.segmentAliasCache.set(cacheKey, undefined);
    return undefined;
  }
  let probeDir: string | undefined;
  let result: boolean | undefined;
  try {
    probeDir = await NodeFSP.mkdtemp(toProbeFsPath(NodePath.join(probeParent, "ec-receipt-eq-")));
    result = await probeTwoNamesInDirectory(probeDir, entrySeg, fileSeg);
  } catch {
    result = undefined;
  } finally {
    if (probeDir !== undefined) {
      await removeProbeDirectory(probeDir);
    }
  }
  probeContext.segmentAliasCache.set(cacheKey, result);
  return result;
}

function matchesIgnoredEntryFolded(
  fileSegs: ReadonlyArray<string>,
  foldedFileSegs: ReadonlyArray<string>,
  entrySegs: ReadonlyArray<string>,
  isDirPrefix: boolean,
): boolean {
  if (isDirPrefix ? fileSegs.length < entrySegs.length : fileSegs.length !== entrySegs.length) {
    return false;
  }
  for (let index = 0; index < entrySegs.length; index += 1) {
    const fileSeg = fileSegs[index]!;
    const entrySeg = entrySegs[index]!;
    if (fileSeg !== entrySeg && foldedFileSegs[index]! !== foldPathSegment(entrySeg)) {
      return false;
    }
  }
  return true;
}

async function matchesIgnoredAtLaunch(
  root: string,
  file: string,
  ignored: ReadonlyArray<string>,
  probeContext: LaunchIgnoredProbeContext,
): Promise<boolean> {
  if (ignored.some((entry) => matchesIgnoredEntryExact(file, entry))) return true;
  const fileSegs = file.split("/");
  if (fileSegs.some((seg) => seg === "" || seg === "." || seg === ".." || seg.includes("\0"))) {
    return false;
  }
  const foldedFileSegs = fileSegs.map(foldPathSegment);
  for (const entry of ignored) {
    const isDirPrefix = entry.endsWith("/");
    const entryRaw = isDirPrefix ? entry.slice(0, -1) : entry;
    const entrySegs = entryRaw.split("/");
    if (entrySegs.some((seg) => seg === "" || seg === "." || seg === ".." || seg.includes("\0"))) {
      continue;
    }
    if (!matchesIgnoredEntryFolded(fileSegs, foldedFileSegs, entrySegs, isDirPrefix)) {
      continue;
    }
    let parentDir = root;
    let matched = true;
    for (let i = 0; i < entrySegs.length; i += 1) {
      const fileSeg = fileSegs[i]!;
      const entrySeg = entrySegs[i]!;
      if (fileSeg === entrySeg) {
        parentDir = NodePath.join(parentDir, fileSeg);
        continue;
      }
      const filePath = NodePath.join(parentDir, fileSeg);
      const entryPath = NodePath.join(parentDir, entrySeg);
      const [fileStat, entryStat] = await Promise.all([
        lstatIfPresent(filePath),
        lstatIfPresent(entryPath),
      ]);
      if (fileStat !== undefined && entryStat !== undefined) {
        if (!sameFileIdentity(fileStat, entryStat)) {
          matched = false;
          break;
        }
        parentDir = entryPath;
      } else if (fileStat !== undefined || entryStat !== undefined) {
        matched = false;
        break;
      } else {
        const insensitive = await directoryIsCaseInsensitive(
          parentDir,
          root,
          probeContext.directoryCaseCache,
        );
        if (!insensitive) {
          matched = false;
          break;
        }
        const aliasOnVolume = await segmentsAliasOnVolume(
          parentDir,
          root,
          fileSeg,
          entrySeg,
          probeContext,
        );
        if (aliasOnVolume === false) {
          matched = false;
          break;
        }
        parentDir = entryPath;
      }
    }
    if (matched) return true;
  }
  return false;
}

export const captureDelegatedTaskGitBaseline = Effect.fn(
  "DelegatedTaskReceiptGitState.captureBaseline",
)(function* (
  execute: Execute,
  cwd: string,
  expected?: DelegatedTaskExistingWorktree,
  captureFiltered = true,
): Effect.fn.Return<DelegatedTaskGitBaseline, GitReceiptError> {
  const { root, gitDir, commonDir, directoryIdentity } = yield* expected === undefined
    ? resolveDelegatedTaskGitWorktree(execute, cwd)
    : verifyDelegatedTaskExistingWorktree(execute, cwd, expected);
  const head = (yield* readGit(execute, root, ["rev-parse", "--verify", "HEAD"])).trim();
  const rootIdentity = directoryIdentity.split("/", 1)[0]!;
  const verifyHardLinks = createConfinedHardLinkAccountant(root, rootIdentity);
  const discovery = yield* discoverChanges(
    execute,
    root,
    rootIdentity,
    head,
    captureFiltered,
    head,
    verifyHardLinks,
  );
  const entries: Array<DelegatedTaskGitBaseline["entries"][number]> = [];
  let remaining = MAX_PREIMAGE_BYTES;
  for (const file of [...discovery.files].toSorted()) {
    if (isDelegatedReceiptExempt(file)) continue;
    const { original, state, indexEntry, isUntracked, fingerprint } = yield* inspectReceiptFile(
      execute,
      root,
      rootIdentity,
      head,
      file,
      discovery,
      undefined,
      verifyHardLinks,
      !discovery.filtered.has(file),
    );
    if (
      !discovery.filtered.has(file) &&
      indexEntry === undefined &&
      !isUntracked &&
      state.mode === original.mode
    ) {
      if (state.oid === original.oid) continue;
      const allowLargeHeadDiff =
        typeof state.text === "string" &&
        original.oid !== undefined &&
        isRegularMode(original.mode) &&
        isRegularMode(state.mode);
      const { before, after } = yield* readHeadComparison(
        execute,
        root,
        file,
        original,
        state,
        allowLargeHeadDiff ? MAX_TRACKED_TEXT_DIFF_BYTES : MAX_PREIMAGE_BYTES,
      );
      if (typeof before === "string" && before === after) continue;
    }
    const text = state.text;
    const bytes = typeof text === "string" ? Buffer.byteLength(text) : 0;
    const preimage = bytes <= remaining ? text : undefined;
    if (preimage !== undefined) remaining -= bytes;
    let preimagePatch: string | undefined;
    let preimageDigest: string | undefined;
    if (
      preimage === undefined &&
      typeof text === "string" &&
      !discovery.filtered.has(file) &&
      original.oid !== undefined &&
      isRegularMode(original.mode) &&
      isRegularMode(state.mode) &&
      remaining > 0
    ) {
      const headText = yield* readHeadText(execute, root, original, MAX_TRACKED_TEXT_DIFF_BYTES);
      if (typeof headText === "string") {
        const cleanedLaunch = yield* cleanReceiptEol(execute, root, file, headText, text);
        const launchDiff = patchForPreimage(file, headText, cleanedLaunch, {
          before: original.mode,
          after: original.mode,
        });
        const reconstructed =
          launchDiff === undefined
            ? undefined
            : launchDiff.patch === ""
              ? headText
              : applyPatch(headText, launchDiff.patch);
        if (launchDiff !== undefined && reconstructed === cleanedLaunch) {
          const patchBytes = Buffer.byteLength(launchDiff.patch);
          if (patchBytes <= remaining) {
            remaining -= patchBytes;
            preimagePatch = launchDiff.patch;
            preimageDigest = hash(Buffer.from(cleanedLaunch));
          }
        }
      }
    }
    entries.push({
      path: file,
      fingerprint,
      contentDigest: state.contentDigest,
      mode: state.mode ?? null,
      indexEntry: indexEntry ?? null,
      ...(preimage !== undefined ? { preimage } : {}),
      ...(preimagePatch !== undefined && preimageDigest !== undefined
        ? { preimagePatch, preimageDigest }
        : {}),
    });
  }
  const ignoredState = captureFiltered
    ? yield* discoverIgnoredPaths(
        execute,
        root,
        rootIdentity,
        discovery.untracked,
        discovery.trackedDirs,
        discovery.trackedFiles,
      )
    : { ignored: undefined, ignoredTruncated: undefined };
  return {
    state: "captured" as const,
    root,
    gitDir,
    commonDir,
    directoryIdentity,
    head,
    ...(ignoredState.ignored !== undefined ? { ignored: ignoredState.ignored } : {}),
    ...(ignoredState.ignoredTruncated ? { ignoredTruncated: true as const } : {}),
    entries,
  };
});

const readHeadEntry = Effect.fn("DelegatedTaskReceiptGitState.readHeadEntry")(function* (
  execute: Execute,
  root: string,
  head: string,
  file: string,
) {
  const entry = yield* readGit(execute, root, [
    "ls-tree",
    "-z",
    "--full-tree",
    head,
    "--",
    `:(top,literal)${file}`,
  ]);
  if (entry === "") return { mode: undefined, oid: undefined };
  const match =
    /^(040000 tree|(?:100644|100755|120000) blob|160000 commit) ([0-9a-f]{40}|[0-9a-f]{64})\t/.exec(
      entry,
    );
  if (!match?.[1] || !match[2] || entry.slice(match[0].length) !== `${file}\0`) {
    return yield* new GitReceiptError({ message: "Git returned an invalid receipt tree entry." });
  }
  if (match[1] === "040000 tree") return { mode: undefined, oid: undefined };
  const [mode] = match[1].split(" ");
  return { mode, oid: match[2] };
});

const readHeadText = Effect.fn("DelegatedTaskReceiptGitState.readHeadText")(function* (
  execute: Execute,
  root: string,
  { mode, oid }: HeadEntry,
  maxTextBytes = MAX_PREIMAGE_BYTES,
) {
  if (oid === undefined) return "";
  if (!isRegularMode(mode) && mode !== "120000") return null;
  const effectiveMax = isRegularMode(mode) ? maxTextBytes : MAX_PREIMAGE_BYTES;
  const size = Number((yield* readGit(execute, root, ["cat-file", "-s", oid])).trim());
  if (!Number.isSafeInteger(size) || size < 0) {
    return yield* new GitReceiptError({ message: "Git returned an invalid receipt blob size." });
  }
  if (size > effectiveMax) return undefined;
  const text = yield* readGit(execute, root, ["cat-file", "blob", oid], effectiveMax + 1);
  const bytes = Buffer.from(text);
  const isBinary =
    bytes.includes(0) ||
    gitBlobHash(oid.length === 40 ? "sha1" : "sha256", size)
      .update(bytes)
      .digest("hex") !== oid;
  return isBinary ? (size <= MAX_PREIMAGE_BYTES ? null : undefined) : text;
});

type HeadEntry = Effect.Success<ReturnType<typeof readHeadEntry>>;
type ReceiptFileState = Effect.Success<ReturnType<typeof readFileState>>;
type Discovery = Effect.Success<ReturnType<typeof discoverChanges>>;

function isRegularMode(mode: string | undefined): mode is RegularMode {
  return mode === "100644" || mode === "100755";
}

function sameGitFileType(left: string | undefined, right: string | undefined): boolean {
  return left === right || (isRegularMode(left) && isRegularMode(right));
}

const inspectReceiptFile = Effect.fn("DelegatedTaskReceiptGitState.inspectReceiptFile")(function* (
  execute: Execute,
  root: string,
  rootIdentity: string,
  head: string,
  file: string,
  discovery: Discovery,
  launch?: Pick<DelegatedTaskGitBaseline["entries"][number], "mode">,
  verifyHardLinks?: HardLinkVerifier,
  allowLargeTrackedText = false,
) {
  const indexEntry = discovery.index.get(file);
  const isUntracked = discovery.untracked.has(file);
  const original =
    isUntracked && indexEntry === undefined
      ? { mode: undefined, oid: undefined }
      : yield* readHeadEntry(execute, root, head, file);
  const indexMode = indexEntry?.split(" ", 1)[0];
  const plainFileSymlink = !discovery.trustSymlinks && (indexMode ?? original.mode) === "120000";
  const fallbackMode = launch?.mode === undefined ? original.mode : (launch.mode ?? undefined);
  const trackedMode = plainFileSymlink
    ? "120000"
    : discovery.trustFileMode
      ? undefined
      : isRegularMode(indexMode)
        ? indexMode
        : fallbackMode === "100755"
          ? "100755"
          : "100644";
  const allowDirectoryAsDeleted =
    original.mode !== "160000" && indexMode !== "160000" && !isUntracked;
  const maxTextBytes =
    allowLargeTrackedText &&
    !isUntracked &&
    original.oid !== undefined &&
    isRegularMode(original.mode) &&
    trackedMode !== "120000"
      ? MAX_TRACKED_TEXT_DIFF_BYTES
      : MAX_PREIMAGE_BYTES;
  const state = yield* readFileState(
    root,
    rootIdentity,
    file,
    head.length === 40 ? "sha1" : "sha256",
    trackedMode,
    allowDirectoryAsDeleted,
    verifyHardLinks,
    maxTextBytes,
  );
  return {
    original,
    state,
    indexEntry,
    isUntracked,
    fingerprint: entryFingerprint(state.state, indexEntry),
  };
});

// Git's automatic EOL conversion treats lone CR and control-heavy bytes as binary.
function isGitAutoText(text: string): boolean {
  if (/\r(?!\n)/.test(text)) return false;
  const bytes = Buffer.from(text);
  let printable = 0;
  let nonprintable = 0;
  for (const byte of bytes) {
    if (byte === 0) return false;
    if (byte === 10 || byte === 13) continue;
    if ((byte >= 32 && byte !== 127) || byte === 8 || byte === 9 || byte === 12 || byte === 27) {
      printable++;
    } else {
      nonprintable++;
    }
  }
  if (bytes.at(-1) === 26) nonprintable--;
  return Math.floor(printable / 128) >= nonprintable;
}

const cleanReceiptEol = Effect.fn("DelegatedTaskReceiptGitState.cleanReceiptEol")(function* (
  execute: Execute,
  root: string,
  file: string,
  before: string,
  after: string,
) {
  if (!after.includes("\r\n")) return after;
  const attrs = yield* readGit(execute, root, [
    "check-attr",
    "-z",
    "text",
    "eol",
    "crlf",
    "--",
    file,
  ]);
  const [textPath, textName, text, eolPath, eolName, eol, crlfPath, crlfName, crlf, end, ...extra] =
    attrs.split("\0");
  if (
    textPath !== file ||
    textName !== "text" ||
    eolPath !== file ||
    eolName !== "eol" ||
    crlfPath !== file ||
    crlfName !== "crlf" ||
    end !== "" ||
    extra.length !== 0
  ) {
    return yield* new GitReceiptError({ message: "Git returned invalid receipt EOL attributes." });
  }
  const textAction = ["set", "unset", "auto", "input"].includes(text ?? "") ? text : crlf;
  if (textAction === "unset") return after;
  if (textAction !== "auto") {
    if (textAction === "set" || textAction === "input" || eol === "lf" || eol === "crlf") {
      return after.replaceAll("\r\n", "\n");
    }
    const autoCrlf = (yield* readGit(execute, root, [
      "config",
      "--type=bool-or-str",
      "--get",
      "--default",
      "false",
      "core.autocrlf",
    ]))
      .trim()
      .toLowerCase();
    if (autoCrlf !== "true" && autoCrlf !== "input") return after;
  }
  // Preserve legacy CRLF blobs in automatic mode, even if the index entry was removed.
  return before.includes("\r\n") || !isGitAutoText(after) ? after : after.replaceAll("\r\n", "\n");
});

const readHeadComparison = Effect.fn("DelegatedTaskReceiptGitState.readHeadComparison")(function* (
  execute: Execute,
  root: string,
  file: string,
  original: HeadEntry,
  state: ReceiptFileState,
  maxTextBytes = MAX_PREIMAGE_BYTES,
) {
  if (
    original.oid === state.oid &&
    original.mode !== state.mode &&
    sameGitFileType(original.mode, state.mode)
  ) {
    return { before: "", after: "" };
  }
  const before = yield* readHeadText(execute, root, original, maxTextBytes);
  const after =
    isRegularMode(original.mode) &&
    isRegularMode(state.mode) &&
    typeof before === "string" &&
    typeof state.text === "string"
      ? yield* cleanReceiptEol(execute, root, file, before, state.text)
      : state.text;
  return { before, after };
});

function stagedBlob(entry: string | null | undefined, original: HeadEntry): HeadEntry {
  if (entry == null) return original;
  const [mode, oid] = entry.split(" ");
  if (mode === undefined || oid === undefined || mode === "000000") {
    return { mode: undefined, oid: undefined };
  }
  return { mode, oid };
}

const readStagedReceiptChange = Effect.fn("DelegatedTaskReceiptGitState.readStagedReceiptChange")(
  function* (
    execute: Execute,
    root: string,
    file: string,
    previous: HeadEntry,
    staged: HeadEntry,
    launch: { text: string | null | undefined; mode: string | undefined },
    working: {
      text: string | null | undefined;
      mode: string | undefined;
      oid: string | undefined;
      sameContentAsLaunch: boolean;
    },
    requireWorkingMatchesStaged = false,
  ) {
    const presenceMatches = (working.mode !== undefined) === (launch.mode !== undefined);
    const regularModeOnlyMatch =
      isRegularMode(launch.mode) && isRegularMode(working.mode) && working.mode === staged.mode;
    const workingUnchanged =
      presenceMatches &&
      working.sameContentAsLaunch &&
      (working.mode === launch.mode || regularModeOnlyMatch);
    if (
      workingUnchanged &&
      (!requireWorkingMatchesStaged ||
        (working.mode === staged.mode && working.oid === staged.oid)) &&
      previous.oid === staged.oid &&
      sameGitFileType(previous.mode, staged.mode)
    ) {
      return patchForPreimage(file, "", "", { before: previous.mode, after: staged.mode });
    }
    const snapshotLimitMessage =
      "The delegated worktree receipt cannot diff staged content within its snapshot limits.";
    const stagedMaxTextBytes =
      previous.oid !== undefined &&
      isRegularMode(previous.mode) &&
      staged.oid !== undefined &&
      isRegularMode(staged.mode)
        ? MAX_TRACKED_TEXT_DIFF_BYTES
        : MAX_PREIMAGE_BYTES;
    const before = yield* readHeadText(execute, root, previous, stagedMaxTextBytes);
    if (staged.oid === undefined) {
      if (workingUnchanged && (!requireWorkingMatchesStaged || working.mode === undefined)) {
        if (before === undefined) {
          return yield* new GitReceiptError({ message: snapshotLimitMessage });
        }
        return patchForPreimage(file, before, "", { before: previous.mode, after: undefined });
      }
      if (working.mode !== undefined) {
        return yield* new GitReceiptError({
          message:
            "The delegated worktree receipt cannot represent divergent staged and working content.",
        });
      }
      if (launch.text === undefined) {
        return yield* new GitReceiptError({ message: snapshotLimitMessage });
      }
      const deletedBefore =
        isRegularMode(previous.mode) &&
        isRegularMode(launch.mode) &&
        typeof before === "string" &&
        typeof launch.text === "string"
          ? yield* cleanReceiptEol(execute, root, file, before, launch.text)
          : launch.text;
      return patchForPreimage(file, deletedBefore, "", { before: launch.mode, after: undefined });
    }
    const after = yield* readHeadText(execute, root, staged, stagedMaxTextBytes);
    if (after === undefined) {
      return yield* new GitReceiptError({ message: snapshotLimitMessage });
    }
    const workingMatchesStaged =
      working.mode === staged.mode &&
      (working.oid === staged.oid ||
        (isRegularMode(staged.mode) &&
          isRegularMode(working.mode) &&
          typeof after === "string" &&
          typeof working.text === "string" &&
          (yield* cleanReceiptEol(execute, root, file, after, working.text)) === after));
    if (requireWorkingMatchesStaged && !workingMatchesStaged) {
      return yield* new GitReceiptError({
        message:
          "The delegated worktree receipt cannot represent divergent staged and working content.",
      });
    }
    if (workingUnchanged) {
      if (before === undefined) {
        return yield* new GitReceiptError({ message: snapshotLimitMessage });
      }
      if (
        (before === null || after === null) &&
        (working.mode !== staged.mode || working.oid !== staged.oid)
      ) {
        return yield* new GitReceiptError({
          message:
            "The delegated worktree receipt cannot represent divergent staged and working content.",
        });
      }
      return patchForPreimage(file, before, after, { before: previous.mode, after: staged.mode });
    }
    if (!workingMatchesStaged) {
      return yield* new GitReceiptError({
        message:
          "The delegated worktree receipt cannot represent divergent staged and working content.",
      });
    }
    if (launch.text === undefined) {
      return yield* new GitReceiptError({ message: snapshotLimitMessage });
    }
    const launchBefore =
      isRegularMode(launch.mode) &&
      isRegularMode(staged.mode) &&
      typeof launch.text === "string" &&
      typeof after === "string"
        ? yield* cleanReceiptEol(execute, root, file, after, launch.text)
        : launch.text;
    return patchForPreimage(file, launchBefore, after, { before: launch.mode, after: staged.mode });
  },
);

const gitPatchEscapeByByte = new Map([
  [0x07, "a"],
  [0x08, "b"],
  [0x09, "t"],
  [0x0a, "n"],
  [0x0b, "v"],
  [0x0c, "f"],
  [0x0d, "r"],
  [0x22, '"'],
  [0x5c, "\\"],
]);
const gitPatchByteByEscape = new Map(
  Array.from(gitPatchEscapeByByte, ([byte, escape]) => [escape, byte]),
);

function quoteGitPatchPath(name: string): string {
  let quoted = false;
  let body = "";
  for (const byte of Buffer.from(name, "utf8")) {
    const escape = gitPatchEscapeByByte.get(byte);
    if (escape !== undefined) {
      quoted = true;
      body += `\\${escape}`;
    } else if (byte < 0x20 || byte >= 0x7f) {
      quoted = true;
      body += `\\${byte.toString(8).padStart(3, "0")}`;
    } else {
      quoted ||= byte === 0x20;
      body += String.fromCharCode(byte);
    }
  }
  return quoted ? `"${body}"` : name;
}

function unquoteGitPatchPath(token: string): string | undefined {
  if (!token.startsWith('"')) return token;
  const body = token.slice(1, -1);
  const bytes: number[] = [];
  let start = 0;
  while (start < body.length) {
    const slash = body.indexOf("\\", start);
    for (const byte of Buffer.from(body.slice(start, slash === -1 ? undefined : slash), "utf8")) {
      bytes.push(byte);
    }
    if (slash === -1) break;
    const escaped = gitPatchByteByEscape.get(body.charAt(slash + 1));
    if (escaped !== undefined) {
      bytes.push(escaped);
      start = slash + 2;
    } else {
      const octal = body.slice(slash + 1, slash + 4);
      if (!/^[0-3][0-7]{2}$/u.test(octal)) return undefined;
      bytes.push(Number.parseInt(octal, 8));
      start = slash + 4;
    }
  }
  if (bytes.includes(0)) return undefined;
  return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
}

function delegatedReceiptPatchPaths(file: string) {
  const oldName = quoteGitPatchPath(`a/${file}`);
  const newName = quoteGitPatchPath(`b/${file}`);
  return { oldName, newName, header: `diff --git ${oldName} ${newName}` };
}

export function delegatedReceiptPatchFile(header: string): string | undefined {
  const match =
    /^diff --git (?:"a\/(?:[^"\\]|\\.)*"|a\/[^ ]+) ("b\/(?:[^"\\]|\\.)*"|b\/[^ ]+)$/u.exec(header);
  const name = match?.[1];
  if (name === undefined) return undefined;
  try {
    const decoded = unquoteGitPatchPath(name);
    if (decoded === undefined || decoded.includes("\0") || !decoded.startsWith("b/"))
      return undefined;
    const file = decoded.slice(2);
    return delegatedReceiptPatchPaths(file).header === header ? file : undefined;
  } catch {
    return undefined;
  }
}

export function includeDelegatedReceiptPatchFiles(
  patchFiles: ReadonlyArray<string>,
  receiptFiles: ReadonlyArray<string>,
  exactFiles: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (exactFiles !== undefined) return [...new Set([...exactFiles, ...patchFiles])];
  // Older records only expose normalized filenames after decoding.
  const represented = new Set(patchFiles.map((file) => file.trim()));
  return [...new Set([...patchFiles, ...receiptFiles.filter((file) => !represented.has(file))])];
}

export function findOutOfScopeReceiptFiles(
  changedFiles: ReadonlyArray<string>,
  allowedFiles: ReadonlyArray<string>,
  root: string | undefined,
): ReadonlyArray<string> {
  const windows = root !== undefined && /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(root);
  const path = windows ? NodePath.win32 : NodePath.posix;
  const normalizedRoot = root === undefined ? undefined : normalizeExactScopePath(root, windows);
  const prefixWithSlash =
    normalizedRoot === undefined
      ? undefined
      : normalizedRoot.endsWith("/")
        ? normalizedRoot
        : `${normalizedRoot}/`;
  let hasScope = false;
  const allowed: string[] = [];
  const globs: string[] = [];
  for (const entry of allowedFiles) {
    if (entry.length === 0) continue;
    hasScope = true;
    if (entry === "**" || entry === "/**") {
      allowed.push(".");
      continue;
    }
    if (windows && /^[a-z]:(?![\\/])/i.test(entry)) continue;
    let relative: string;
    if (path.isAbsolute(entry)) {
      if (normalizedRoot === undefined || prefixWithSlash === undefined) continue;
      const normalizedEntry = normalizeExactScopePath(entry, windows);
      if (normalizedEntry === normalizedRoot) {
        relative = ".";
      } else if (normalizedEntry.startsWith(prefixWithSlash)) {
        relative = normalizedEntry.slice(prefixWithSlash.length);
      } else {
        continue;
      }
    } else {
      relative = path.normalize(entry).split(path.sep).join("/");
    }
    if (isChecklistScopeGlob(relative)) {
      globs.push(relative);
      continue;
    }
    const prefix = relative.replace(/\/+$/, "").replace(/\/\*\*$/, "");
    allowed.push(prefix === "**" ? "." : prefix);
  }
  if (!hasScope) return [];
  return changedFiles.filter(
    (file) =>
      !isSafeWorkspaceRelativePath(file) ||
      !(
        allowed.some(
          (prefix) => prefix === "." || file === prefix || file.startsWith(`${prefix}/`),
        ) || globs.some((glob) => matchesChecklistScopeGlob(file, glob))
      ),
  );
}

function patchForPreimage(
  file: string,
  before: string | null,
  after: string | null,
  modes?: { readonly before: string | undefined; readonly after: string | undefined },
): { patch: string; additions: number; deletions: number } | undefined {
  if (
    modes?.before !== undefined &&
    modes.after !== undefined &&
    !sameGitFileType(modes.before, modes.after)
  ) {
    const deleted = patchForPreimage(file, before, "", { before: modes.before, after: undefined });
    const added = patchForPreimage(file, "", after, { before: undefined, after: modes.after });
    if (deleted === undefined || added === undefined) return undefined;
    return {
      patch: deleted.patch + added.patch,
      additions: deleted.additions + added.additions,
      deletions: deleted.deletions + added.deletions,
    };
  }
  const { oldName, newName, header: fileHeader } = delegatedReceiptPatchPaths(file);
  let header = `${fileHeader}\n`;
  const modeChanged = modes !== undefined && modes.before !== modes.after;
  if (modeChanged) {
    if (modes.before === undefined) header += `new file mode ${modes.after}\n`;
    else if (modes.after === undefined) header += `deleted file mode ${modes.before}\n`;
    else header += `old mode ${modes.before}\nnew mode ${modes.after}\n`;
  }
  const oldPath = modes !== undefined && modes.before === undefined ? "/dev/null" : oldName;
  const newPath = modes !== undefined && modes.after === undefined ? "/dev/null" : newName;
  if (before === null || after === null) {
    return {
      patch: `${header}Binary files ${oldPath} and ${newPath} differ\n`,
      additions: 0,
      deletions: 0,
    };
  }
  const structured =
    modes?.before !== undefined && modes.after !== undefined
      ? structuredPatch(oldPath, newPath, before, after, undefined, undefined, {
          maxEditLength: 8192,
        })
      : structuredPatch(oldPath, newPath, before, after, undefined, undefined);
  if (structured === undefined) return undefined;
  let additions = 0;
  let deletions = 0;
  for (const hunk of structured.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++;
      else if (line.startsWith("-")) deletions++;
    }
  }
  return {
    patch:
      structured.hunks.length === 0
        ? modeChanged
          ? header
          : ""
        : header +
          formatPatch(structured, {
            includeIndex: false,
            includeUnderline: false,
            includeFileHeaders: true,
          }),
    additions,
    deletions,
  };
}

export const compareDelegatedTaskGitBaseline = Effect.fn(
  "DelegatedTaskReceiptGitState.compareBaseline",
)(function* (execute: Execute, cwd: string, baseline: DelegatedTaskGitBaseline) {
  const actual = yield* resolveDelegatedTaskGitWorktree(execute, cwd);
  if (
    !sameGitReceiptDirectory(actual.root, baseline.root) ||
    !sameGitReceiptDirectory(actual.gitDir, baseline.gitDir) ||
    !sameGitReceiptDirectory(actual.commonDir, baseline.commonDir) ||
    actual.directoryIdentity !== baseline.directoryIdentity
  ) {
    return yield* new GitReceiptError({
      message: "The delegated Git worktree no longer matches its receipt baseline.",
    });
  }
  const previous = new Map(baseline.entries.map((entry) => [entry.path, entry]));
  const rootIdentity = actual.directoryIdentity.split("/", 1)[0]!;
  const verifyHardLinks = createConfinedHardLinkAccountant(actual.root, rootIdentity);
  const currentHead = (yield* readGit(execute, actual.root, [
    "rev-parse",
    "--verify",
    "HEAD",
  ])).trim();
  const discovery = yield* discoverChanges(
    execute,
    actual.root,
    rootIdentity,
    baseline.head,
    false,
    currentHead,
    verifyHardLinks,
  );
  const files: string[] = [];
  let additions = 0;
  let deletions = 0;
  const patchSections: string[] = [];
  let patchBytes = 0;
  const launchIgnoredProbeContext: LaunchIgnoredProbeContext = {
    gitDir: actual.gitDir,
    commonDir: actual.commonDir,
    directoryCaseCache: new Map(),
    segmentAliasCache: new Map(),
    volumeProbeParents: new Map(),
  };
  for (const file of [...new Set([...previous.keys(), ...discovery.files])].toSorted()) {
    const pathError = invalidGitReceiptPath(file);
    if (pathError !== undefined) return yield* pathError;
    if (isDelegatedReceiptExempt(file)) continue;
    const launch = previous.get(file);
    const { original, state, indexEntry, isUntracked, fingerprint } = yield* inspectReceiptFile(
      execute,
      actual.root,
      rootIdentity,
      baseline.head,
      file,
      discovery,
      launch,
      verifyHardLinks,
      launch === undefined || launch.preimagePatch !== undefined,
    );
    if (launch?.fingerprint === fingerprint) continue;
    if (
      launch === undefined &&
      original.mode === undefined &&
      (state.mode !== undefined || indexEntry !== undefined) &&
      (baseline.ignoredTruncated === true ||
        baseline.ignored === undefined ||
        (yield* Effect.tryPromise({
          try: () =>
            matchesIgnoredAtLaunch(actual.root, file, baseline.ignored!, launchIgnoredProbeContext),
          catch: (cause) =>
            isGitReceiptError(cause)
              ? cause
              : new GitReceiptError({
                  message: "Unable to verify whether a path was ignored at launch.",
                }),
        })))
    ) {
      return yield* new GitReceiptError({
        message:
          "The delegated worktree receipt cannot attribute a path that was ignored at launch.",
      });
    }
    const compareToCleanHead =
      launch === undefined &&
      indexEntry === undefined &&
      !isUntracked &&
      state.mode === original.mode;
    if (compareToCleanHead && state.oid === original.oid) continue;
    if (
      launch === undefined &&
      isRegularMode(original.mode) &&
      isRegularMode(state.mode) &&
      state.oid !== original.oid &&
      (yield* readFilteredPaths(execute, actual.root, [file])).has(file)
    ) {
      return yield* new GitReceiptError({
        message: "The delegated worktree receipt has no launch snapshot for a filtered file.",
      });
    }
    let before: string | null | undefined;
    let after: string | null | undefined;
    let reconstructedFromPatch = false;
    if (launch === undefined) {
      const allowLargeHeadDiff =
        typeof state.text === "string" &&
        original.oid !== undefined &&
        isRegularMode(original.mode) &&
        isRegularMode(state.mode);
      ({ before, after } = yield* readHeadComparison(
        execute,
        actual.root,
        file,
        original,
        state,
        allowLargeHeadDiff ? MAX_TRACKED_TEXT_DIFF_BYTES : MAX_PREIMAGE_BYTES,
      ));
    } else if (
      launch.preimage === undefined &&
      launch.preimagePatch !== undefined &&
      launch.preimageDigest !== undefined &&
      original.oid !== undefined &&
      isRegularMode(original.mode) &&
      isRegularMode(state.mode) &&
      typeof state.text === "string"
    ) {
      const headText = yield* readHeadText(
        execute,
        actual.root,
        original,
        MAX_TRACKED_TEXT_DIFF_BYTES,
      );
      if (typeof headText === "string") {
        const reconstructed =
          launch.preimagePatch === "" ? headText : applyPatch(headText, launch.preimagePatch);
        if (
          typeof reconstructed === "string" &&
          hash(Buffer.from(reconstructed)) === launch.preimageDigest
        ) {
          before = reconstructed;
          after = isRegularMode(state.mode)
            ? yield* cleanReceiptEol(execute, actual.root, file, headText, state.text)
            : state.text;
          reconstructedFromPatch = true;
        }
      }
    } else {
      before = launch.preimage;
      after = state.text;
    }
    if (compareToCleanHead && typeof before === "string" && before === after) continue;
    const modes =
      launch === undefined
        ? { before: original.mode, after: state.mode }
        : launch.mode === undefined
          ? undefined
          : { before: launch.mode ?? undefined, after: state.mode };
    const launchPresent = modes?.before !== undefined;
    const workingPresent = state.mode !== undefined;
    const workingModeUnchanged = modes !== undefined && modes.before === modes.after;
    const sameContentAsLaunch =
      launchPresent === workingPresent &&
      (!launchPresent ||
        (reconstructedFromPatch && typeof before === "string" && before === after) ||
        (launch?.contentDigest != null
          ? launch.contentDigest === state.contentDigest
          : (launch === undefined && original.oid !== undefined && original.oid === state.oid) ||
            (typeof before === "string" && before === after)));
    const previousStage = stagedBlob(launch?.indexEntry, original);
    const staged = stagedBlob(indexEntry, original);
    const stagedChanged = staged.oid !== previousStage.oid || staged.mode !== previousStage.mode;
    const workingChanged = !workingModeUnchanged || !sameContentAsLaunch;
    if (!stagedChanged && !workingChanged) continue;
    const hasOutstandingStaged = discovery.staged.has(file);
    const currentHeadEntry =
      currentHead !== baseline.head && (stagedChanged || hasOutstandingStaged)
        ? yield* readHeadEntry(execute, actual.root, currentHead, file)
        : original;
    const committedChanged =
      currentHeadEntry.oid !== original.oid || currentHeadEntry.mode !== original.mode;
    if (committedChanged && !hasOutstandingStaged && !workingChanged) continue;
    const useStagedChange = committedChanged ? hasOutstandingStaged : stagedChanged;
    if (stagedChanged && launch !== undefined && launch.indexEntry === undefined) {
      return yield* new GitReceiptError({
        message: "The delegated worktree receipt has no launch index snapshot for staged changes.",
      });
    }
    const change = useStagedChange
      ? yield* readStagedReceiptChange(
          execute,
          actual.root,
          file,
          previousStage,
          staged,
          { text: before, mode: modes?.before },
          {
            text: state.text,
            mode: state.mode,
            oid: state.oid,
            sameContentAsLaunch,
          },
          committedChanged,
        )
      : before === undefined || after === undefined
        ? undefined
        : patchForPreimage(file, before, after, modes);
    if (change === undefined) {
      return yield* new GitReceiptError({
        message:
          "The delegated worktree receipt cannot diff a changed launch-time file within its snapshot limits.",
      });
    }
    patchBytes += Buffer.byteLength(change.patch);
    if (patchBytes > MAX_SAVED_PATCH_BYTES) {
      return yield* new GitReceiptError({
        message: "The complete delegated worktree diff exceeds the saved patch limit (2 MiB).",
      });
    }
    files.push(file);
    additions += change.additions;
    deletions += change.deletions;
    patchSections.push(change.patch);
  }
  return { root: actual.root, files, additions, deletions, patch: patchSections.join("") };
});
