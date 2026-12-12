import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { GitVcsDriver, layer as gitLayer } from "../vcs/GitVcsDriver.ts";
import { captureCheckoutRevision, type CheckoutRevision } from "./checkoutRevision.ts";

it.effect("captures a checkout revision without a Path service", () =>
  Effect.gen(function* () {
    const effect: Effect.Effect<CheckoutRevision | null> = captureCheckoutRevision(
      () => Effect.die("Git must not run for an empty directory path"),
      "",
    );
    expect(yield* effect).toBeNull();
  }),
);

it.effect("rejects incomplete checkout inventories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(path.join(root, "extra"), "data");
    yield* fs.makeDirectory(path.join(root, "a"));
    yield* fs.writeFileString(path.join(root, "a", "b"), "data");
    for (const [stdout, stderr] of [
      ["extra\0", "warning: could not open directory"],
      ["extra", ""],
      ["extra\0\0", ""],
      ["extra\0extra\0", ""],
      ["extra\0./extra\0", ""],
      ["a/b\0a//b\0", ""],
      ["a/b\0a/./b\0", ""],
      ["a/c/../b\0", ""],
      ["a\\b\0", ""],
    ] as const) {
      const revision = yield* captureCheckoutRevision(
        ({ args }) =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: args.includes("--show-toplevel")
              ? root + "\n"
              : args.includes("HEAD")
                ? "a".repeat(40) + "\n"
                : args.includes("--others")
                  ? stdout
                  : "",
            stderr: args.includes("--others") ? stderr : "",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
        root,
      );
      expect(revision).toBeNull();
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["modified", "reappeared"])(
  "rejects %s tracked files during the second checkout inventory",
  (change) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const tracked = path.join(root, "tracked");
      if (change === "modified") yield* fs.writeFileString(tracked, "old");
      let inventories = 0;
      const revision = yield* captureCheckoutRevision(
        ({ args }) =>
          Effect.gen(function* () {
            if (args.includes("--show-toplevel") && ++inventories === 2) {
              yield* fs.writeFileString(tracked, "new content");
            }
            return {
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: args.includes("--show-toplevel")
                ? root + "\n"
                : args.includes("HEAD")
                  ? "a".repeat(40) + "\n"
                  : args.includes("--stage")
                    ? `100644 ${"b".repeat(40)} 0\ttracked\0`
                    : "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }).pipe(Effect.orDie),
        root,
      );
      expect(inventories).toBe(2);
      expect(revision).toBeNull();
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("distinguishes same-size edits to tracked and untracked checkout files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-checkout-revision-" });
    const tracked = path.join(root, "tracked");
    const extra = path.join(root, "untracked");
    const state = yield* fs.makeTempDirectoryScoped({ prefix: "ec-checkout-state-" });
    const { execute } = yield* GitVcsDriver.pipe(
      Effect.provide(
        gitLayer.pipe(
          Layer.provide(ServerConfig.layerTest(root, state)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    const git = (...args: string[]) =>
      execute({ cwd: root, args, operation: "checkout revision fixture" });

    yield* git("init");
    yield* fs.writeFileString(tracked, "one");
    yield* git("add", "tracked");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "initial",
    );
    const capture = captureCheckoutRevision(execute, root);
    const initial = yield* capture;
    expect(initial).not.toBeNull();
    yield* fs.writeFileString(tracked, "two");
    const dirty = yield* capture;
    expect(dirty).not.toBeNull();
    expect(dirty?.digest).not.toBe(initial?.digest);
    yield* fs.writeFileString(tracked, "six");
    const editedAgain = yield* capture;
    expect(editedAgain).not.toBeNull();
    expect(editedAgain?.digest).not.toBe(dirty?.digest);
    yield* fs.writeFileString(extra, "one");
    const untracked = yield* capture;
    expect(untracked).not.toBeNull();
    yield* fs.writeFileString(extra, "two");
    const modified = yield* capture;
    expect(modified).not.toBeNull();
    expect(modified?.digest).not.toBe(untracked?.digest);
    yield* git("add", "tracked");
    const staged = yield* capture;
    expect(staged).not.toBeNull();
    expect(staged?.digest).not.toBe(modified?.digest);
    yield* fs.remove(tracked);
    const deleted = yield* capture;
    expect(deleted).not.toBeNull();
    expect(deleted?.digest).not.toBe(staged?.digest);
  }).pipe(Effect.provide(NodeServices.layer)),
);
