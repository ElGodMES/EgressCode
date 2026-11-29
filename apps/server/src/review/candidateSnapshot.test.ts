import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ReviewVerificationError } from "@egresscode/contracts";

import {
  CandidateSnapshotStore,
  digestCandidateProfile,
  prepareCandidateSnapshot,
  readCandidateSnapshotArtifact,
  restoreCandidateSnapshot,
  type CandidateSnapshotProfile,
} from "./candidateSnapshot.ts";
import { findOutOfScopeChangedFiles } from "./forbiddenDiffPatterns.ts";

const runtime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const text = new TextDecoder();
const bytes = new TextEncoder();
const profileManifest = {
  guestRoot: "C:\\workspace",
  imageDigest: "1".repeat(64),
  verifierDigest: "2".repeat(64),
  toolchainDigest: "3".repeat(64),
  environmentDigest: "4".repeat(64),
  externalInputs: [],
};
const profile: CandidateSnapshotProfile = {
  manifest: profileManifest,
  readExternalBlob: (digest) =>
    Stream.fail(new ReviewVerificationError({ operation: "fixture", detail: digest })),
};

const fixture = Effect.fn("CandidateSnapshotTest.fixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "ec-candidate-source-" });
  const checkout = path.join(directory, "checkout");
  yield* fs.makeDirectory(checkout);
  const root = yield* fs.realPath(checkout);
  const disk = yield* fs.makeTempDirectoryScoped({ prefix: "ec-candidate-cas-" });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const git = Effect.fn("CandidateSnapshotTest.git")(function* (...args: string[]) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make("git", args, { cwd: root }));
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(child.stdout)),
            Stream.mkString(Stream.decodeText(child.stderr)),
            child.exitCode,
          ],
          { concurrency: 3 },
        );
        if (exitCode !== 0) {
          return yield* new ReviewVerificationError({ operation: "fixture", detail: stderr });
        }
        return stdout.trim();
      }),
    );
  });
  const write = Effect.fn("CandidateSnapshotTest.write")(function* (file: string, content: string) {
    const destination = path.join(root, file);
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
    yield* fs.writeFileString(destination, content);
  });
  const commit = Effect.fn("CandidateSnapshotTest.commit")(function* (
    name: string,
    executable?: string,
  ) {
    yield* git("add", "-A");
    if (executable !== undefined) yield* git("update-index", "--chmod=+x", "--", executable);
    yield* git(
      "-c",
      "user.name=Snapshot",
      "-c",
      "user.email=snapshot@example.test",
      "commit",
      "-qm",
      name,
    );
    return yield* git("rev-parse", "HEAD");
  });
  const artifactPath = (digest: string) => path.join(disk, digest);
  const store = CandidateSnapshotStore.of({
    put: (digest, data) =>
      Effect.gen(function* () {
        if (yield* fs.exists(artifactPath(digest))) return;
        yield* fs.writeFile(artifactPath(digest), data, { flag: "wx" });
      }).pipe(
        Effect.mapError(
          (cause) => new ReviewVerificationError({ operation: "fixture", detail: "put", cause }),
        ),
      ),
    get: (digest) =>
      fs
        .stream(artifactPath(digest), { chunkSize: 128 })
        .pipe(
          Stream.mapError(
            (cause) => new ReviewVerificationError({ operation: "fixture", detail: "get", cause }),
          ),
        ),
  });
  yield* git("init", "-q", "-b", "main", "--object-format=sha1");
  yield* git("config", "core.autocrlf", "false");
  yield* write("Cargo.toml", "old manifest\n");
  yield* write("Cargo.lock", "old lock\n");
  yield* write(".cargo/config.toml", "old config\n");
  yield* write("vendor/dep/src/lib.rs", "old dependency\n");
  yield* write("scripts/run.ps1", "old wrapper\n");
  const baseCommit = yield* commit("base");
  const bind = Effect.fn("CandidateSnapshotTest.bind")(function* (checkout: string) {
    const absoluteRoot = yield* fs.realPath(checkout);
    const identify = Effect.fn("CandidateSnapshotTest.identify")(function* (directory: string) {
      const canonical = yield* fs.realPath(directory);
      const info = yield* fs.lstat(canonical);
      return { path: canonical, directoryId: `${info.dev}:${Option.getOrThrow(info.ino)}` };
    });
    const source = yield* identify(absoluteRoot);
    const gitDirectory = yield* identify(
      yield* git("-C", absoluteRoot, "rev-parse", "--absolute-git-dir"),
    );
    const commonDirectory = yield* identify(
      yield* git("-C", absoluteRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    );
    return {
      root: absoluteRoot,
      sourceDirectoryId: source.directoryId,
      gitDirectory,
      commonDirectory,
      baseCommit,
      authority: "select-and-replay" as const,
      policyHash: "5".repeat(64),
      candidateProvenance: { authorizedTip: baseCommit, ancestry: [baseCommit] },
    };
  });
  const binding = yield* bind(root);
  const authorize = (authorizedTip: string, ancestry: readonly string[] = [authorizedTip]) => ({
    ...binding,
    candidateProvenance: { authorizedTip, ancestry },
  });
  const profileDigest = yield* digestCandidateProfile(profile.manifest);
  return {
    fs,
    path,
    directory,
    root,
    git,
    write,
    commit,
    store,
    artifactPath,
    bind,
    binding,
    authorize,
    profileDigest,
  };
});

describe("candidate snapshot", () => {
  it.live(
    "seals both committed inputs, detects third paths and replays without source objects",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.git("mv", "scripts/run.ps1", "scripts/moved.ps1");
        yield* f.write("scripts/moved.ps1", "new wrapper\n");
        yield* f.write("Cargo.toml", "new manifest\n");
        yield* f.write("Cargo.lock", "new lock\n");
        yield* f.write(".cargo/config.toml", "new config\n");
        yield* f.write("vendor/dep/src/lib.rs", "new dependency\n");
        yield* f.write("elsewhere/third.rs", "outside scope\n");
        const commit = yield* f.commit("candidate", "scripts/moved.ps1");
        yield* f.git("replace", commit, f.binding.baseCommit);
        yield* f.write("scripts/moved.ps1", "dirty wrapper\n");
        yield* f.write("live-only.rs", "untracked\n");
        const statusBefore = yield* f.git("status", "--porcelain");
        const snapshot = yield* prepareCandidateSnapshot(
          f.authorize(commit),
          { commit, profileDigest: f.profileDigest },
          profile,
        ).pipe(Effect.provideService(CandidateSnapshotStore, f.store));

        expect(yield* f.git("status", "--porcelain")).toBe(statusBefore);
        expect(snapshot.candidateCommit).toBe(commit);
        expect(snapshot.candidateTree).toBe(
          yield* f.git("--no-replace-objects", "rev-parse", `${commit}^{tree}`),
        );
        expect(
          snapshot.candidateFiles.find((file) => file.path === "scripts/moved.ps1")?.mode,
        ).toBe("100755");
        expect(snapshot.baseTree).toBe(yield* f.git("rev-parse", `${f.binding.baseCommit}^{tree}`));
        expect(
          findOutOfScopeChangedFiles(snapshot.changedPaths, [
            ".cargo",
            "Cargo.toml",
            "Cargo.lock",
            "scripts",
            "vendor",
          ]),
        ).toEqual(["elsewhere/third.rs"]);
        const contents = Effect.fn("CandidateSnapshotTest.contents")(function* (
          files: typeof snapshot.baseFiles,
        ) {
          return yield* Effect.forEach(files, (entry) =>
            readCandidateSnapshotArtifact(entry.digest).pipe(
              Effect.map((data) => [entry.path, text.decode(data)]),
            ),
          ).pipe(Effect.provideService(CandidateSnapshotStore, f.store));
        });
        expect(Object.fromEntries(yield* contents(snapshot.baseFiles))).toEqual({
          ".cargo/config.toml": "old config\n",
          "Cargo.lock": "old lock\n",
          "Cargo.toml": "old manifest\n",
          "scripts/run.ps1": "old wrapper\n",
          "vendor/dep/src/lib.rs": "old dependency\n",
        });
        expect(Object.fromEntries(yield* contents(snapshot.candidateFiles))).toEqual({
          ".cargo/config.toml": "new config\n",
          "Cargo.lock": "new lock\n",
          "Cargo.toml": "new manifest\n",
          "elsewhere/third.rs": "outside scope\n",
          "scripts/moved.ps1": "new wrapper\n",
          "vendor/dep/src/lib.rs": "new dependency\n",
        });
        yield* f.git("replace", "-d", commit);
        yield* f.git("reset", "--hard", f.binding.baseCommit);
        yield* f.git("reflog", "expire", "--expire=now", "--all");
        yield* f.git("gc", "--prune=now");
        expect(yield* Effect.flip(f.git("cat-file", "-t", commit))).toBeDefined();
        expect(
          yield* restoreCandidateSnapshot(f.binding, snapshot.inputId, profile).pipe(
            Effect.provideService(CandidateSnapshotStore, f.store),
          ),
        ).toEqual(snapshot);
        const wrapper = snapshot.candidateFiles.find(
          (entry) => entry.path === "scripts/moved.ps1",
        )!;
        yield* f.fs.writeFileString(f.artifactPath(wrapper.digest), "tampered");
        const error = yield* Effect.flip(
          restoreCandidateSnapshot(f.binding, snapshot.inputId, profile).pipe(
            Effect.provideService(CandidateSnapshotStore, f.store),
          ),
        );
        expect(error.detail).toMatch(/digest/i);
      }).pipe(Effect.provide(runtime)),
  );

  it.live("rejects the wrong source, profile, object kind and unreachable commit", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const commit = yield* f.git("rev-parse", "HEAD");
      const tree = yield* f.git("rev-parse", "HEAD^{tree}");
      const unreachable = yield* f.git(
        "-c",
        "user.name=Snapshot",
        "-c",
        "user.email=snapshot@example.test",
        "commit-tree",
        tree,
        "-m",
        "unreachable",
      );
      const prepare = Effect.fn("CandidateSnapshotTest.prepare")(function* (
        binding = f.binding,
        selected = commit,
        profileDigest = f.profileDigest,
      ) {
        return yield* Effect.flip(
          prepareCandidateSnapshot(binding, { commit: selected, profileDigest }, profile).pipe(
            Effect.provideService(CandidateSnapshotStore, f.store),
          ),
        );
      });
      expect((yield* prepare({ ...f.binding, sourceDirectoryId: "0:1" })).detail).toMatch(
        /source directory/i,
      );
      expect((yield* prepare(f.binding, commit, "f".repeat(64))).detail).toMatch(/profile digest/i);
      expect((yield* prepare(f.authorize(tree), tree)).detail).toMatch(/commit/i);
      expect((yield* prepare(f.binding, commit.slice(0, 12))).detail).toMatch(/full Git commit/i);
      expect((yield* prepare({ ...f.binding, baseCommit: tree })).detail).toMatch(/base.*commit/i);
      expect((yield* prepare(f.binding, unreachable)).detail).toMatch(/reachable/i);
      yield* f.fs.rename(f.root, f.root + "-original");
      yield* f.fs.makeDirectory(f.root);
      expect((yield* prepare()).detail).toMatch(/source directory/i);
    }).pipe(Effect.provide(runtime)),
  );

  it.live.each(["worktree", "common"] as const)(
    "rejects replaced linked %s Git metadata without replacing the checkout",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        const linked = f.path.join(f.directory, "linked");
        const replacement = f.path.join(f.directory, "replacement");
        const otherLinked = f.path.join(f.directory, "other-linked");
        yield* f.git("worktree", "add", "--detach", linked);
        yield* f.git("clone", "--quiet", "--no-hardlinks", f.root, replacement);
        yield* f.git("-C", replacement, "worktree", "add", "--detach", otherLinked);
        const original = yield* f.bind(linked);
        const other = yield* f.bind(otherLinked);
        const prepare = prepareCandidateSnapshot(
          original,
          { commit: original.baseCommit, profileDigest: f.profileDigest },
          profile,
        ).pipe(Effect.provideService(CandidateSnapshotStore, f.store));
        expect((yield* prepare).baseCommit).toBe(original.baseCommit);

        if (kind === "worktree") {
          const marker = f.path.join(linked, ".git");
          yield* f.fs.rename(marker, marker + ".original");
          yield* f.fs.writeFileString(marker, "gitdir: " + other.gitDirectory.path + "\n");
        } else {
          yield* f.fs.writeFileString(
            f.path.join(original.gitDirectory.path, "commondir"),
            other.commonDirectory.path + "\n",
          );
        }
        const rediscovered = yield* f.bind(linked);
        expect(rediscovered.sourceDirectoryId).toBe(original.sourceDirectoryId);
        expect(rediscovered.commonDirectory).toEqual(other.commonDirectory);
        expect(rediscovered.gitDirectory).toEqual(
          kind === "worktree" ? other.gitDirectory : original.gitDirectory,
        );
        const error = yield* Effect.flip(prepare);
        expect(error).toBeInstanceOf(ReviewVerificationError);
        expect(error.detail).toMatch(
          kind === "worktree"
            ? /worktree Git directory identity/i
            : /common Git directory identity/i,
        );
      }).pipe(Effect.provide(runtime)),
  );

  it.live("rejects a Git directory replaced at the same path during capture", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const replacement = f.path.join(f.directory, "replacement");
      yield* f.git("clone", "--quiet", "--no-hardlinks", f.root, replacement);
      const gitDir = f.binding.gitDirectory.path;
      let replaced = false;
      const store = CandidateSnapshotStore.of({
        ...f.store,
        put: Effect.fn("CandidateSnapshotTest.replaceGitDirectory")(
          function* (digest, data) {
            if (!replaced) {
              yield* f.fs.rename(gitDir, gitDir + ".original");
              yield* f.fs.rename(f.path.join(replacement, ".git"), gitDir);
              replaced = true;
            }
            yield* f.store.put(digest, data);
          },
          Effect.mapError(
            (cause) =>
              new ReviewVerificationError({
                operation: "fixture",
                detail: "replace Git metadata",
                cause,
              }),
          ),
        ),
      });
      const error = yield* Effect.flip(
        prepareCandidateSnapshot(
          f.binding,
          { commit: f.binding.baseCommit, profileDigest: f.profileDigest },
          profile,
        ).pipe(Effect.provideService(CandidateSnapshotStore, store)),
      );
      const current = yield* f.bind(f.root);
      expect(current.gitDirectory.path).toBe(gitDir);
      expect(current.gitDirectory.directoryId).not.toBe(f.binding.gitDirectory.directoryId);
      expect(current.sourceDirectoryId).toBe(f.binding.sourceDirectoryId);
      expect(error.detail).toMatch(/worktree Git directory identity/i);
    }).pipe(Effect.provide(runtime)),
  );

  it.live("replays repeated blob paths under the same bounds that admitted capture", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* Effect.forEach(
        Array.from({ length: 24 }, (_, index) => index),
        (index) => f.write("repeat-" + index + ".txt", "x".repeat(4096)),
      );
      const commit = yield* f.commit("many paths with one blob");
      const binding = f.authorize(commit);
      const limits = { processedBytes: 150_000 };
      const provide = Effect.provideService(CandidateSnapshotStore, f.store);
      const snapshot = yield* prepareCandidateSnapshot(
        binding,
        { commit, profileDigest: f.profileDigest },
        profile,
        limits,
      ).pipe(provide);
      expect(snapshot.changedPaths).toHaveLength(24);
      expect(
        yield* restoreCandidateSnapshot(binding, snapshot.inputId, profile, limits).pipe(provide),
      ).toEqual(snapshot);
    }).pipe(Effect.provide(runtime)),
  );

  it.live("rejects a live ref as provenance when it conflicts with a pinned tip", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.write("candidate.txt", "unapproved locally authored candidate");
      const commit = yield* f.commit("local candidate");
      const binding = f.authorize(f.binding.baseCommit, [f.binding.baseCommit, commit]);
      const error = yield* Effect.flip(
        prepareCandidateSnapshot(binding, { commit, profileDigest: f.profileDigest }, profile).pipe(
          Effect.provideService(CandidateSnapshotStore, f.store),
        ),
      );
      expect(error.detail).toMatch(/not reachable from the authorized tip/i);
    }).pipe(Effect.provide(runtime)),
  );

  it.live("verifies a pinned parent chain after refs move without changing the diff base", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.write("elsewhere/third.rs", "part of the full candidate diff");
      const commit = yield* f.commit("candidate");
      yield* f.write("middle.txt", "only in the pinned history");
      const middle = yield* f.commit("middle");
      yield* f.write("tip.txt", "only at the authorized tip");
      const tip = yield* f.commit("tip");
      const { baseCommit } = f.binding;
      yield* f.git("checkout", "--quiet", "--detach", baseCommit);
      yield* f.git("update-ref", "refs/heads/main", baseCommit);

      const provide = Effect.provideService(CandidateSnapshotStore, f.store);
      const selector = { commit, profileDigest: f.profileDigest };
      const binding = f.authorize(tip, [tip, middle, commit]);
      const snapshot = yield* prepareCandidateSnapshot(binding, selector, profile).pipe(provide);
      expect(snapshot.baseCommit).toBe(baseCommit);
      expect(snapshot.candidateCommit).toBe(commit);
      expect(snapshot.changedPaths).toEqual(["elsewhere/third.rs"]);

      const invalid = yield* Effect.flip(
        prepareCandidateSnapshot(f.authorize(tip, [tip, commit]), selector, profile).pipe(provide),
      );
      expect(invalid.detail).toMatch(/not reachable from the authorized tip/i);
      const oversized = yield* Effect.flip(
        prepareCandidateSnapshot(
          f.authorize(tip, [tip, ...Array.from({ length: 255 }, () => middle), commit]),
          selector,
          profile,
        ).pipe(provide),
      );
      expect(oversized.detail).toMatch(/ancestry limit/i);
    }).pipe(Effect.provide(runtime)),
  );

  it.live.each([
    { limits: { entries: 20 }, detail: /expanded entry/i },
    { limits: { pathBytes: 700 }, detail: /path byte/i },
    { limits: { manifestBytes: 1024 }, detail: /manifest byte/i },
    { limits: { processedBytes: 6500 }, detail: /processed byte/i },
  ])(
    "rejects cumulative candidate budgets during capture and replay: $limits",
    ({ limits, detail }) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.write("repeat-a/identical.txt", "x".repeat(512));
        yield* f.write("repeat-b/identical.txt", "x".repeat(512));
        const commit = yield* f.commit("shared subtree");
        const selector = { commit, profileDigest: f.profileDigest };
        const provide = Effect.provideService(CandidateSnapshotStore, f.store);
        const binding = f.authorize(commit);
        const snapshot = yield* prepareCandidateSnapshot(binding, selector, profile).pipe(provide);
        const captureError = yield* Effect.flip(
          prepareCandidateSnapshot(binding, selector, profile, limits).pipe(provide),
        );
        expect(captureError).toBeInstanceOf(ReviewVerificationError);
        expect(captureError.detail).toMatch(detail);
        const replayStore = {
          ...f.store,
          get: (digest: string) => {
            if (!("manifestBytes" in limits) || digest !== snapshot.inputId)
              return f.store.get(digest);
            return f.store.get(digest).pipe(
              Stream.concat(
                Stream.fail(
                  new ReviewVerificationError({
                    operation: "fixture",
                    detail: "Read past manifest budget.",
                  }),
                ),
              ),
            );
          },
        };
        const replayError = yield* Effect.flip(
          restoreCandidateSnapshot(f.binding, snapshot.inputId, profile, limits).pipe(
            Effect.provideService(CandidateSnapshotStore, replayStore),
          ),
        );
        expect(replayError).toBeInstanceOf(ReviewVerificationError);
        expect(replayError.detail).toMatch(detail);
      }).pipe(Effect.provide(runtime)),
  );

  it.live.each([
    { path: "alias", mode: "120000", detail: /symlinks/i },
    { path: "submodule", mode: "160000", detail: /submodules/i },
    { path: "cargo.TOML", mode: "100644", detail: /collid/i },
    {
      path: "asset.bin",
      mode: "100644",
      version: "https://git-lfs.github.com/spec/v1",
      detail: /LFS pointer/i,
    },
    {
      path: "legacy.bin",
      mode: "100644",
      version: "http://git-media.io/v/2",
      detail: /LFS pointer/i,
    },
  ])("rejects unsupported Git input $path", ({ path, mode, detail, version }) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      let oid = f.binding.baseCommit;
      if (mode !== "160000") {
        yield* f.write(
          "object",
          version ? `version ${version}\noid sha256:${"a".repeat(64)}\nsize 1\n` : "plain bytes\n",
        );
        oid = yield* f.git("hash-object", "-w", "object");
      }
      yield* f.git(
        "-c",
        "core.ignorecase=false",
        "update-index",
        "--add",
        "--cacheinfo",
        [mode, oid, path].join(","),
      );
      yield* f.git(
        "-c",
        "user.name=Snapshot",
        "-c",
        "user.email=snapshot@example.test",
        "commit",
        "-qm",
        "unsupported",
      );
      const commit = yield* f.git("rev-parse", "HEAD");
      const error = yield* Effect.flip(
        prepareCandidateSnapshot(
          f.authorize(commit),
          { commit, profileDigest: f.profileDigest },
          profile,
        ).pipe(Effect.provideService(CandidateSnapshotStore, f.store)),
      );
      expect(error.detail).toMatch(detail);
    }).pipe(Effect.provide(runtime)),
  );

  it.live("seals only digest-approved external bytes at non-shadowing guest paths", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const approved = {
        guestPath: "C:\\offline\\wrapper.ps1",
        mode: "100644" as const,
        digest: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      };
      const prepare = Effect.fn("CandidateSnapshotTest.prepareExternal")(function* (
        guestPath: string,
        content: string,
      ) {
        const external = {
          manifest: { ...profileManifest, externalInputs: [{ ...approved, guestPath }] },
          readExternalBlob: () => Stream.make(bytes.encode(content)),
        };
        return yield* prepareCandidateSnapshot(
          f.binding,
          {
            commit: f.binding.baseCommit,
            profileDigest: yield* digestCandidateProfile(external.manifest),
          },
          external,
        ).pipe(Effect.provideService(CandidateSnapshotStore, f.store));
      });
      const snapshot = yield* prepare(approved.guestPath, "hello");
      expect(snapshot.externalFiles).toEqual([{ ...approved, size: 5 }]);
      expect(
        yield* restoreCandidateSnapshot(f.binding, snapshot.inputId, {
          ...profile,
          manifest: { ...profileManifest, externalInputs: [approved] },
        }).pipe(Effect.provideService(CandidateSnapshotStore, f.store)),
      ).toEqual(snapshot);
      expect((yield* Effect.flip(prepare(approved.guestPath, "wrong"))).detail).toMatch(/digest/i);
      expect((yield* Effect.flip(prepare("C:\\workspace\\cargo.TOML", "hello"))).detail).toMatch(
        /collid|shadow/i,
      );
      expect(
        (yield* Effect.flip(prepare("C:\\workspace\\Cargo.toml\\child", "hello"))).detail,
      ).toMatch(/collid|shadow/i);
    }).pipe(Effect.provide(runtime)),
  );
});
