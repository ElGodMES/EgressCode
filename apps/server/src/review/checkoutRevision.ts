// @effect-diagnostics-next-line nodeBuiltinImport:off -- Incremental hashing avoids buffering checkout files.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Open flags prevent following symlinks and blocking on special files.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bigint file stats and raw link bytes preserve filesystem identity.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as HostProcess from "@egresscode/shared/HostProcess";

import type { GitVcsDriver } from "../vcs/GitVcsDriver.ts";

export interface CheckoutRevision {
  readonly root: string;
  readonly headSha: string;
  readonly digest: string;
}

function readWorkingTreeStat(path: string, tracked: boolean) {
  return NodeFSP.lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (tracked && error.code === "ENOENT") return null;
    throw error;
  });
}

function sameWorkingTreeStat(before: NodeFS.BigIntStats, after: NodeFS.BigIntStats) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

async function assertDirectParent(paths: Path.Path, path: string) {
  const parent = paths.dirname(path);
  if (paths.relative(parent, await NodeFSP.realpath(parent)) !== "") {
    throw new Error("Indirect checkout path");
  }
}

async function readWorkingTreeEntry(
  paths: Path.Path,
  root: string,
  name: string,
  tracked: boolean,
) {
  const path = paths.join(root, name);
  const rel = paths.relative(root, path);
  if (!rel || paths.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${paths.sep}`)) {
    throw new Error("Invalid checkout path");
  }
  const before = await readWorkingTreeStat(path, tracked);
  const snapshot = { name, tracked, stat: before };
  if (before === null) return { tuple: [name, "deleted"], snapshot };
  await assertDirectParent(paths, path);
  const hash = NodeCrypto.createHash("sha256");
  if (before.isSymbolicLink()) {
    hash.update(await NodeFSP.readlink(path, { encoding: "buffer" }));
  } else {
    if (!before.isFile()) throw new Error("Unsupported checkout entry");
    const file = await NodeFSP.open(
      path,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    try {
      const opened = await file.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
        throw new Error("Checkout entry was replaced before opening");
      }
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    } finally {
      await file.close();
    }
  }
  const after = await NodeFSP.lstat(path, { bigint: true });
  if (!sameWorkingTreeStat(before, after)) {
    throw new Error("Checkout entry changed during capture");
  }
  return { tuple: [name, Number(before.mode), hash.digest("hex")], snapshot };
}

async function readDirectory(root: string) {
  const canonical = await NodeFSP.realpath(root);
  const identity = await NodeFSP.stat(canonical, { bigint: true });
  if (!identity.isDirectory()) throw new Error("Checkout root is not a directory");
  return { canonical, id: `${identity.dev}:${identity.ino}` };
}

type WorkingTreeSnapshot = Awaited<ReturnType<typeof readWorkingTreeEntry>>["snapshot"];

async function hashCheckoutFiles(
  paths: Path.Path,
  directory: Awaited<ReturnType<typeof readDirectory>>,
  headSha: string,
  indexEntries: ReadonlyArray<string>,
  entries: ReadonlyMap<string, boolean>,
  fingerprintFiles: ReadonlyMap<string, string> | undefined,
) {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(JSON.stringify([directory.canonical, directory.id, headSha, indexEntries]));
  const snapshots: WorkingTreeSnapshot[] = [];
  const fingerprints = new Map<string, string>();
  for (const [name, tracked] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const { tuple, snapshot } = await readWorkingTreeEntry(
      paths,
      directory.canonical,
      name,
      tracked,
    );
    hash.update(JSON.stringify(tuple));
    if (fingerprintFiles && (!tracked || fingerprintFiles.has(name))) {
      const key = [directory.canonical, directory.id, headSha, fingerprintFiles.get(name), tuple];
      const fingerprint = NodeCrypto.createHash("sha256").update(JSON.stringify(key)).digest("hex");
      fingerprints.set(name, fingerprint);
    }
    snapshots.push(snapshot);
  }
  return { digest: hash.digest("hex"), snapshots, fingerprints };
}

async function revalidateCheckoutFiles(
  paths: Path.Path,
  root: string,
  directory: Awaited<ReturnType<typeof readDirectory>>,
  snapshots: ReadonlyArray<WorkingTreeSnapshot>,
) {
  const after = await readDirectory(root);
  if (after.id !== directory.id || after.canonical !== directory.canonical) {
    throw new Error("Checkout root changed");
  }
  for (const { name, tracked, stat } of snapshots) {
    const path = paths.join(directory.canonical, name);
    const current = await readWorkingTreeStat(path, tracked);
    if (
      stat === null ? current !== null : current === null || !sameWorkingTreeStat(stat, current)
    ) {
      throw new Error("Checkout entry changed after hashing");
    }
    if (stat !== null) await assertDirectParent(paths, path);
  }
}

function parseNulDelimited(raw: string): string[] | null {
  if (raw.length === 0) return [];
  if (!raw.endsWith("\0")) return null;
  const entries = raw.slice(0, -1).split("\0");
  return entries.includes("") ? null : entries;
}

function canonicalCheckoutRelativePath(
  paths: Path.Path,
  rootCanonical: string,
  name: string,
  caseInsensitive: boolean,
) {
  if (
    /[\0\r\n\\]/u.test(name) ||
    name.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  )
    return null;

  const resolved = paths.resolve(rootCanonical, name);
  const rel = paths.relative(rootCanonical, resolved);
  if (
    rel.length === 0 ||
    paths.isAbsolute(rel) ||
    rel === ".." ||
    rel.startsWith(`..${paths.sep}`) ||
    rel.replaceAll("\\", "/") !== name
  )
    return null;
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

const unavailable = "checkout revision unavailable";

const captureCheckoutState = Effect.fn("ReviewVerification.captureCheckoutRevision")(function* (
  execute: GitVcsDriver["Service"]["execute"],
  root: string,
  mode: "dirty" | "full" | "compare",
) {
  const caseInsensitive = (yield* HostProcess.Platform) === "win32";
  return yield* Effect.gen(function* () {
    const paths = yield* Path.Path;
    const directory = yield* Effect.tryPromise({
      try: () => readDirectory(root),
      catch: () => unavailable,
    });
    const git = (args: ReadonlyArray<string>) =>
      execute({
        operation: "ReviewVerification.captureCheckoutRevision",
        cwd: directory.canonical,
        args,
        env: { LC_ALL: "C" },
        maxOutputBytes: 32 * 1024 * 1024,
      }).pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0 &&
          !result.stdoutTruncated &&
          !result.stderrTruncated &&
          result.stderr.length === 0 &&
          !result.stdout.includes("\uFFFD")
            ? Effect.succeed(result.stdout)
            : Effect.fail(unavailable),
        ),
      );
    const inventory = () =>
      Effect.all([
        git(["rev-parse", "--show-toplevel"]),
        git(["rev-parse", "--verify", "HEAD"]),
        git(["ls-files", "--stage", "-z"]),
        git(["ls-files", "--others", "--exclude-standard", "-z"]),
        mode !== "full"
          ? git([
              "-c",
              "core.safecrlf=false",
              "diff",
              "--no-renames",
              "--name-only",
              "-z",
              "HEAD",
              "--",
            ])
          : Effect.succeed(""),
      ]);
    const snapshot = yield* inventory();
    const [top, head, index, others, dirty] = snapshot;
    const topPath = top.replace(/\r?\n$/u, "");
    const headSha = head.replace(/\r?\n$/u, "");
    if (
      /[\0\r\n]/u.test(topPath) ||
      /[\0\r\n]/u.test(headSha) ||
      topPath.length === 0 ||
      paths.relative(directory.canonical, topPath) !== "" ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(headSha)
    ) {
      return null;
    }
    const indexEntries = parseNulDelimited(index);
    const otherEntries = parseNulDelimited(others);
    if (indexEntries === null || otherEntries === null) return null;
    const changed = parseNulDelimited(dirty);
    if (changed === null) return null;
    const dirtyPaths = new Set(changed);
    const stages = mode !== "full" ? new Map<string, string>() : undefined;
    indexEntries.sort();
    const entries = new Map<string, boolean>();
    const seenResolved = new Set<string>();
    const addEntry = (name: string, tracked: boolean) => {
      const key = canonicalCheckoutRelativePath(paths, directory.canonical, name, caseInsensitive);
      if (key === null || seenResolved.has(key)) return false;
      seenResolved.add(key);
      entries.set(name, tracked);
      return true;
    };
    for (const entry of indexEntries) {
      const match = /^(?:100644|100755|120000) (?:[0-9a-f]{40}|[0-9a-f]{64}) 0\t([\s\S]+)$/u.exec(
        entry,
      );
      if (match?.[1] === undefined || !addEntry(match[1], true)) return null;
      if (dirtyPaths.has(match[1])) stages?.set(match[1], entry);
      else if (mode === "dirty") entries.delete(match[1]);
    }
    for (const name of otherEntries) {
      if (!addEntry(name, false)) return null;
    }
    const { digest, snapshots, fingerprints } = yield* Effect.tryPromise({
      try: () => hashCheckoutFiles(paths, directory, headSha, indexEntries, entries, stages),
      catch: () => unavailable,
    });
    const after = yield* inventory();
    if (snapshot.some((value, index) => value !== after[index])) return null;
    yield* Effect.tryPromise({
      try: () => revalidateCheckoutFiles(paths, root, directory, snapshots),
      catch: () => unavailable,
    });
    return { revision: { root: directory.canonical, headSha, digest }, fingerprints };
  }).pipe(
    Effect.provide(caseInsensitive ? NodePath.layerWin32 : NodePath.layerPosix),
    Effect.orElseSucceed(() => null),
  );
});

export const captureCheckoutRevision = (
  execute: GitVcsDriver["Service"]["execute"],
  root: string,
): Effect.Effect<CheckoutRevision | null> =>
  captureCheckoutState(execute, root, "full").pipe(Effect.map((state) => state?.revision ?? null));

export const capturePinnedCheckout = Effect.fn("ReviewVerification.capturePinnedCheckout")(
  function* (
    execute: GitVcsDriver["Service"]["execute"],
    root: string,
    baseSha: string,
    initialDirtyFiles: ReadonlyArray<string> = [],
    mode: "verify" | "scope" = "verify",
  ) {
    const initial = new Set(initialDirtyFiles);
    const state = yield* captureCheckoutState(
      execute,
      root,
      mode === "scope" ? "dirty" : initial.size ? "compare" : "full",
    );
    const unchanged = new Set<string>();
    if (state && state.revision.headSha === baseSha.toLowerCase()) {
      for (const [name, key] of state.fingerprints) {
        if (initial.has(key)) unchanged.add(name);
      }
    }
    return { revision: mode === "verify" && state ? state.revision : null, unchanged };
  },
);

export const captureDirtyFingerprints = (
  execute: GitVcsDriver["Service"]["execute"],
  root: string,
) => captureCheckoutState(execute, root, "dirty").pipe(Effect.map((state) => state?.fingerprints));
