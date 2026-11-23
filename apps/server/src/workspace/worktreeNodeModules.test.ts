// @effect-diagnostics nodeBuiltinImport:off - junction links are created directly like the teardown tests do.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { linkWorktreeNodeModules, removeLeftoverEntry } from "./worktreeNodeModules.ts";

const setupRoots = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "worktree-node-modules-",
  });
  const sourceRoot = path.join(directory, "source");
  const worktreePath = path.join(directory, "worktree");
  yield* fileSystem.makeDirectory(worktreePath, { recursive: true });
  return { fileSystem, path, sourceRoot, worktreePath };
});

describe("linkWorktreeNodeModules", () => {
  it.effect("links the source node_modules into a worktree that lacks one", () =>
    Effect.gen(function* () {
      const { fileSystem, path, sourceRoot, worktreePath } = yield* setupRoots;
      const sourceModules = path.join(sourceRoot, "node_modules");
      yield* fileSystem.makeDirectory(sourceModules, { recursive: true });
      yield* fileSystem.writeFileString(path.join(sourceModules, "marker.txt"), "v1\n");

      yield* linkWorktreeNodeModules({ sourceRoot, worktreePath });

      const link = path.join(worktreePath, "node_modules");
      assert.equal((yield* fileSystem.lstat(link)).type, "SymbolicLink");
      assert.equal(yield* fileSystem.readFileString(path.join(link, "marker.txt")), "v1\n");
      const resolved = yield* fileSystem.realPath(link);
      assert.equal(resolved, yield* fileSystem.realPath(sourceModules));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("creates a Windows junction when HostProcess.Platform is win32", () =>
    Effect.gen(function* () {
      const { fileSystem, path, sourceRoot, worktreePath } = yield* setupRoots;
      const sourceModules = path.join(sourceRoot, "node_modules");
      yield* fileSystem.makeDirectory(sourceModules, { recursive: true });
      yield* fileSystem.writeFileString(path.join(sourceModules, "marker.txt"), "v1\n");

      yield* linkWorktreeNodeModules({ sourceRoot, worktreePath }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
      );

      const link = path.join(worktreePath, "node_modules");
      assert.equal((yield* fileSystem.lstat(link)).type, "SymbolicLink");
      assert.equal(yield* fileSystem.readFileString(path.join(link, "marker.txt")), "v1\n");
      assert.equal(yield* fileSystem.realPath(link), yield* fileSystem.realPath(sourceModules));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("links workspace package node_modules up to depth two only", () =>
    Effect.gen(function* () {
      const { fileSystem, path, sourceRoot, worktreePath } = yield* setupRoots;
      const linkable = ["pkg-a", path.join("group", "pkg-b")];
      for (const relative of [...linkable, path.join("a", "b", "c")]) {
        yield* fileSystem.makeDirectory(path.join(sourceRoot, relative, "node_modules"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(worktreePath, relative), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(worktreePath, relative, "package.json"),
          "{}\n",
        );
      }

      yield* linkWorktreeNodeModules({ sourceRoot, worktreePath });

      for (const relative of linkable) {
        const link = path.join(worktreePath, relative, "node_modules");
        assert.equal((yield* fileSystem.lstat(link)).type, "SymbolicLink");
        assert.equal(
          yield* fileSystem.realPath(link),
          yield* fileSystem.realPath(path.join(sourceRoot, relative, "node_modules")),
        );
      }
      // Depth three is never enumerated, so its node_modules is not linked.
      const deepLink = path.join(worktreePath, "a", "b", "c", "node_modules");
      assert.isTrue(Option.isNone(yield* fileSystem.lstat(deepLink).pipe(Effect.option)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not traverse linked directories when scanning workspace packages", () =>
    Effect.gen(function* () {
      const { fileSystem, path, sourceRoot, worktreePath } = yield* setupRoots;
      const externalPkg = path.join(sourceRoot, "..", "external-pkg");
      yield* fileSystem.makeDirectory(externalPkg, { recursive: true });
      yield* fileSystem.writeFileString(path.join(externalPkg, "package.json"), "{}\n");
      yield* fileSystem.makeDirectory(path.join(sourceRoot, "linked-pkg", "node_modules"), {
        recursive: true,
      });
      NodeFS.symlinkSync(externalPkg, path.join(worktreePath, "linked-pkg"), "junction");

      yield* linkWorktreeNodeModules({ sourceRoot, worktreePath });

      assert.isTrue(
        Option.isNone(
          yield* fileSystem.lstat(path.join(externalPkg, "node_modules")).pipe(Effect.option),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["directory", "link"] as const)(
    "keeps a worktree node_modules that already exists as a %s",
    (kind) =>
      Effect.gen(function* () {
        const { fileSystem, path, sourceRoot, worktreePath } = yield* setupRoots;
        const sourceModules = path.join(sourceRoot, "node_modules");
        yield* fileSystem.makeDirectory(sourceModules, { recursive: true });
        const target = path.join(worktreePath, "node_modules");
        if (kind === "directory") {
          yield* fileSystem.makeDirectory(target, { recursive: true });
          yield* fileSystem.writeFileString(path.join(target, "installed.txt"), "own\n");
        } else {
          const elsewhere = path.join(worktreePath, "elsewhere");
          yield* fileSystem.makeDirectory(elsewhere, { recursive: true });
          NodeFS.symlinkSync(elsewhere, target, "junction");
        }

        yield* linkWorktreeNodeModules({ sourceRoot, worktreePath });

        const resolved = yield* fileSystem.realPath(target);
        assert.notEqual(resolved, yield* fileSystem.realPath(sourceModules));
        if (kind === "directory") {
          assert.equal(
            yield* fileSystem.readFileString(path.join(target, "installed.txt")),
            "own\n",
          );
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves the worktree alone when the source has no node_modules", () =>
    Effect.gen(function* () {
      const { fileSystem, path, sourceRoot, worktreePath } = yield* setupRoots;
      yield* fileSystem.makeDirectory(sourceRoot, { recursive: true });

      yield* linkWorktreeNodeModules({ sourceRoot, worktreePath });

      assert.isTrue(
        Option.isNone(
          yield* fileSystem.lstat(path.join(worktreePath, "node_modules")).pipe(Effect.option),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("is idempotent across repeated runs", () =>
    Effect.gen(function* () {
      const { fileSystem, path, sourceRoot, worktreePath } = yield* setupRoots;
      const sourceModules = path.join(sourceRoot, "node_modules");
      yield* fileSystem.makeDirectory(sourceModules, { recursive: true });

      yield* linkWorktreeNodeModules({ sourceRoot, worktreePath });
      yield* linkWorktreeNodeModules({ sourceRoot, worktreePath });

      const link = path.join(worktreePath, "node_modules");
      assert.equal((yield* fileSystem.lstat(link)).type, "SymbolicLink");
      assert.equal(yield* fileSystem.realPath(link), yield* fileSystem.realPath(sourceModules));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("removeLeftoverEntry", () => {
  it.effect("unlinks a leftover link without following its target", () =>
    Effect.gen(function* () {
      const { fileSystem, path, worktreePath } = yield* setupRoots;
      const outside = path.join(worktreePath, "..", "shared-install");
      yield* fileSystem.makeDirectory(outside, { recursive: true });
      yield* fileSystem.writeFileString(path.join(outside, "keep.txt"), "shared\n");
      const link = path.join(worktreePath, "node_modules");
      NodeFS.symlinkSync(outside, link, "junction");

      yield* removeLeftoverEntry(link);

      assert.isTrue(Option.isNone(yield* fileSystem.lstat(link).pipe(Effect.option)));
      assert.equal(yield* fileSystem.readFileString(path.join(outside, "keep.txt")), "shared\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("recursively removes a leftover real directory", () =>
    Effect.gen(function* () {
      const { fileSystem, path, worktreePath } = yield* setupRoots;
      const leftover = path.join(worktreePath, "node_modules");
      yield* fileSystem.makeDirectory(path.join(leftover, "dep"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(leftover, "dep", "index.js"), "1\n");

      yield* removeLeftoverEntry(leftover);

      assert.isFalse(yield* fileSystem.exists(leftover));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
