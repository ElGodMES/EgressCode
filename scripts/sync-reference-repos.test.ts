import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { assert, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { referenceRepos } from "./lib/reference-repos.ts";
import {
  applyReferenceRepoSync,
  planReferenceRepoSync,
  resolveReferenceRepoRef,
} from "./sync-reference-repos.ts";

const effectRepo = referenceRepos[0]!;
const alchemyEffect = referenceRepos[1]!;

const makeFixture = Effect.fn("makeReferenceRepoFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "reference-workspace-" });
  const upstream = yield* fs.makeTempDirectoryScoped({ prefix: "reference-upstream-" });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  );
  const command = (cwd: string, args: Array<string>) =>
    ChildProcess.make(
      "git",
      [
        "-c",
        "core.longpaths=true",
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@example.com",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "tag.gpgSign=false",
        "-c",
        `core.hooksPath=${path.join(root, "unused-hooks")}`,
        ...args,
      ],
      { cwd, env },
    );
  const git = (cwd: string, ...args: Array<string>) =>
    spawner
      .exitCode(command(cwd, args))
      .pipe(Effect.map((code) => assert.equal(code, 0, args.join(" "))));
  yield* git(upstream, "init", "--quiet");
  yield* fs.writeFileString(path.join(upstream, "content"), "pinned contents");
  const deepFile = path.join("migrations", "a".repeat(100), "b".repeat(100), "contract.json");
  yield* fs.makeDirectory(path.dirname(path.join(upstream, deepFile)), { recursive: true });
  yield* fs.writeFileString(path.join(upstream, deepFile), "{}");
  yield* git(upstream, "add", "content", "migrations");
  yield* git(upstream, "commit", "--quiet", "-m", "snapshot");
  const tag = `${effectRepo.versionTagPrefix}${effectRepo.pinnedVersion}`;
  yield* git(upstream, "tag", "-a", tag, "-m", "snapshot");
  const commit = (yield* spawner.string(command(upstream, ["rev-parse", "HEAD"]))).trim();
  const repository = (yield* path.toFileUrl(upstream)).href;
  yield* fs.writeFileString(
    path.join(root, "pnpm-workspace.yaml"),
    `catalog:\n  effect: ${effectRepo.pinnedVersion}\n`,
  );
  const plan = yield* planReferenceRepoSync({ ...effectRepo, repository, commit }, root, false);
  const target = path.join(root, effectRepo.prefix);
  const hydrate = (candidate = plan) => applyReferenceRepoSync(root, candidate);
  return { fs, path, git, root, upstream, plan, hydrate, target, deepFile };
});

it.live("hydrates the exact tagged commit repeatedly without changing the workspace index", () =>
  Effect.gen(function* () {
    const { fs, path, git, root, upstream, target, hydrate, plan, deepFile } = yield* makeFixture();
    yield* git(root, "init", "--quiet");
    yield* git(root, "add", "pnpm-workspace.yaml");
    const indexPath = path.join(root, ".git", "index");
    const indexBefore = yield* fs.readFile(indexPath);

    yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        vi.stubEnv("GIT_INDEX_FILE", indexPath);
        vi.stubEnv("GIT_CONFIG_COUNT", "1");
        vi.stubEnv("GIT_CONFIG_KEY_0", "core.longpaths");
        vi.stubEnv("GIT_CONFIG_VALUE_0", "false");
      }),
      () => hydrate(),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    const content = path.join(target, "content");
    assert.equal(yield* fs.readFileString(content), "pinned contents");
    yield* fs.writeFileString(content, "previous cache");
    const mismatch = yield* hydrate({
      ...plan,
      repo: { ...plan.repo, commit: "0".repeat(40) },
    }).pipe(Effect.flip);
    assert.include(mismatch.message, plan.repo.commit);
    assert.equal(yield* fs.readFileString(content), "previous cache");

    yield* hydrate();
    assert.equal(yield* fs.readFileString(content), "pinned contents");
    assert.equal(yield* fs.readFileString(path.join(target, deepFile)), "{}");
    assert.isFalse(yield* fs.exists(path.join(target, ".git")));
    assert.deepEqual(yield* fs.readDirectory(path.dirname(target)), [path.basename(target)]);
    assert.deepEqual(yield* fs.readFile(indexPath), indexBefore);

    yield* git(upstream, "tag", "--delete", plan.ref);
    yield* git(upstream, "branch", plan.ref, plan.repo.commit);
    const missingTag = yield* hydrate().pipe(Effect.flip);
    assert.include(missingTag.message, `refs/tags/${plan.ref}`);
    assert.equal(yield* fs.readFileString(content), "pinned contents");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("checks out files only after verifying the pinned HEAD and tag", () =>
  Effect.gen(function* () {
    const { fs, hydrate, plan } = yield* makeFixture();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const operations: Array<Array<string>> = [];
    const observeGit = Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (ChildProcess.isStandardCommand(command)) {
            const { args, options } = command;
            const index = args.findIndex((arg) => arg === "rev-parse" || arg === "checkout");
            if (index !== -1) operations.push(args.slice(index).map(String));
            if (args.includes("rev-parse") && options.cwd) {
              assert.deepEqual(yield* fs.readDirectory(options.cwd), [".git"]);
            }
          }
          return yield* spawner.spawn(command);
        }),
      ),
    );
    const verify = ["rev-parse", "HEAD", `refs/tags/${plan.ref}^{commit}`];
    const wrongPin = { ...plan, repo: { ...plan.repo, commit: "0".repeat(40) } };
    yield* hydrate(wrongPin).pipe(observeGit, Effect.flip);
    assert.deepEqual(operations, [verify]);

    operations.length = 0;
    yield* hydrate().pipe(observeGit);
    assert.deepEqual(operations, [verify, ["checkout", "--detach", plan.repo.commit]]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "rejects a directory link at the cache root or snapshot without modifying its destination",
  () =>
    Effect.gen(function* () {
      const { fs, path, target, upstream, hydrate } = yield* makeFixture();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const parent = path.dirname(target);
      const platform = yield* HostProcess.Platform;
      const linkDirectory = (location: string) =>
        platform === "win32"
          ? spawner
              .exitCode(
                ChildProcess.make("cmd.exe", ["/d", "/c", "mklink", "/J", location, upstream]),
              )
              .pipe(Effect.map((code) => assert.equal(code, 0)))
          : fs.symlink(upstream, location);
      yield* linkDirectory(parent);
      assert.include((yield* hydrate().pipe(Effect.flip)).message, parent);
      assert.equal(yield* fs.exists(path.join(upstream, path.basename(target))), false);
      yield* fs.remove(parent, { recursive: true });

      yield* fs.makeDirectory(parent);
      yield* linkDirectory(target);
      assert.include((yield* hydrate().pipe(Effect.flip)).message, target);
      assert.equal((yield* fs.lstat(target)).type, "SymbolicLink");
      assert.equal(yield* fs.readFileString(path.join(upstream, "content")), "pinned contents");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("excludes a competing refresh until the first one finishes", () =>
  Effect.gen(function* () {
    const { fs, path, target, hydrate } = yield* makeFixture();
    const ready = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const first = yield* hydrate().pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        remove: (file, options) =>
          path.basename(file) === ".git"
            ? Deferred.succeed(ready, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(fs.remove(file, options)),
              )
            : fs.remove(file, options),
      }),
      Effect.forkChild,
    );
    yield* Effect.raceFirst(Deferred.await(ready), Fiber.join(first));
    const busy = yield* hydrate().pipe(
      Effect.flip,
      Effect.ensuring(Deferred.succeed(resume, undefined)),
    );
    assert.include(busy.message, "refresh");
    yield* Fiber.join(first);
    assert.equal(yield* fs.readFileString(path.join(target, "content")), "pinned contents");
    assert.deepEqual(yield* fs.readDirectory(path.dirname(target)), [path.basename(target)]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([false, true])(
  "publishes after Windows briefly denies the directory rename (existing snapshot: %s)",
  (existingSnapshot) =>
    Effect.gen(function* () {
      const { fs, path, target, hydrate } = yield* makeFixture();
      const stale = path.join(target, "stale");
      if (existingSnapshot) {
        yield* fs.makeDirectory(target, { recursive: true });
        yield* fs.writeFileString(stale, "previous cache");
      }

      let denyNextInstall = true;
      yield* hydrate().pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            Effect.suspend(() => {
              if (to !== target || !denyNextInstall) return fs.rename(from, to);
              denyNextInstall = false;
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: from,
                }),
              );
            }),
        }),
      );

      assert.equal(yield* fs.readFileString(path.join(target, "content")), "pinned contents");
      assert.isFalse(yield* fs.exists(stale));
      assert.deepEqual(yield* fs.readDirectory(path.dirname(target)), [path.basename(target)]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([false, true])(
  "preserves the previous cache when publication fails (rollback failure: %s)",
  (failRestore) =>
    Effect.gen(function* () {
      const { fs, path, root, target, hydrate } = yield* makeFixture();
      yield* fs.makeDirectory(target, { recursive: true });
      yield* fs.writeFileString(path.join(target, "content"), "previous cache");
      let publishFailed = false;
      let recoveryPath: string | undefined;
      const failure = yield* hydrate().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) => {
            if (to === target && (!publishFailed || failRestore)) {
              if (publishFailed) recoveryPath = from;
              publishFailed = true;
              return fs.rename(from, path.join(root, "missing-parent", "unused"));
            }
            return fs.rename(from, to);
          },
        }),
        Effect.flip,
      );
      if (failRestore) {
        assert.isDefined(recoveryPath);
        assert.include(failure.message, recoveryPath);
        assert.include((yield* hydrate().pipe(Effect.flip)).message, recoveryPath);
        assert.equal(
          yield* fs.readFileString(path.join(recoveryPath, "content")),
          "previous cache",
        );
      } else {
        assert.equal(yield* fs.readFileString(path.join(target, "content")), "previous cache");
        assert.deepEqual(yield* fs.readDirectory(path.dirname(target)), [path.basename(target)]);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.layer(NodeServices.layer)("sync-reference-repos", (it) => {
  it.effect("resolves reference tags from the root catalog", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: "sync-reference-repos-version-",
      });
      yield* fs.writeFileString(
        path.join(rootDir, "pnpm-workspace.yaml"),
        "catalog:\n  alchemy: 2.0.0-beta.85\n  effect: 4.1.5\n",
      );

      assert.equal(yield* resolveReferenceRepoRef(effectRepo, rootDir, false), "effect@4.1.5");
      assert.equal(yield* resolveReferenceRepoRef(alchemyEffect, rootDir, false), "v2.0.0-beta.85");
    }),
  );

  it.effect("rejects catalog drift and unpinned latest requests", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        path.join(root, effectRepo.versionSourcePath),
        "catalog:\n  effect: 9.9.9\n",
      );
      const drift = yield* planReferenceRepoSync(effectRepo, root, false).pipe(Effect.flip);
      assert.include(drift.message, "9.9.9");
      assert.include(drift.message, effectRepo.pinnedVersion);
      const latest = yield* planReferenceRepoSync(effectRepo, root, true).pipe(Effect.flip);
      assert.include(latest.message, "--latest");
      assert.isFalse(yield* fs.exists(path.join(root, ".repos")));
    }),
  );

  it.effect("plans a shallow, tagless clone of the resolved ref", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: "sync-reference-repos-plan-",
      });
      yield* fs.writeFileString(
        path.join(rootDir, "pnpm-workspace.yaml"),
        "catalog:\n  effect: 4.1.5\n",
      );

      const plan = yield* planReferenceRepoSync(effectRepo, rootDir, false);
      assert.equal(plan.ref, "effect@4.1.5");
      assert.deepStrictEqual(plan.cloneArgs, [
        "clone",
        "--quiet",
        "--no-checkout",
        "--depth=1",
        "--no-tags",
        "--single-branch",
        "--branch=effect@4.1.5",
        "https://github.com/Effect-TS/effect.git",
      ]);
    }),
  );
});
