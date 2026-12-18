import * as NodeServices from "@effect/platform-node/NodeServices";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Windows junctions can be created without symlink privileges.
import * as NodeFSP from "node:fs/promises";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import {
  withTerminalOpenReservation,
  withTurnStartReservation,
  withWorktreeRemovalReservation,
} from "./workspaceLease.ts";

class TestSymlinkError extends Schema.TaggedError<TestSymlinkError>()("TestSymlinkError", {
  cause: Schema.Defect(),
}) {}

const makeLink = (target: string, linkPath: string) =>
  Effect.gen(function* () {
    const isWindows = yield* HostProcess.isWindows;
    yield* Effect.tryPromise({
      try: () => NodeFSP.symlink(target, linkPath, isWindows ? "junction" : "dir"),
      catch: (cause) => new TestSymlinkError({ cause }),
    });
  });

describe("workspaceLease reservations", () => {
  it.layer(NodeServices.layer)("worktree removal and terminal admission", (it) => {
    it.effect("serializes removal before terminal admission on alias and missing nested cwd", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-lease-" });
        const worktreeDir = path.join(root, "wt-a");
        const linkPath = path.join(root, "wt-alias");
        const aliasNested = path.join(linkPath, "missing", "nested");
        yield* fs.makeDirectory(worktreeDir, { recursive: true });
        yield* makeLink(worktreeDir, linkPath);

        const removalEntered = yield* Deferred.make<void>();
        const releaseRemoval = yield* Deferred.make<void>();
        const terminalEntered = yield* Deferred.make<void>();
        const events: string[] = [];

        const removal = yield* withWorktreeRemovalReservation(
          fs,
          path,
          worktreeDir,
          Effect.gen(function* () {
            events.push("removal-start");
            yield* Deferred.succeed(removalEntered, undefined);
            yield* Deferred.await(releaseRemoval);
            events.push("removal-end");
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Deferred.await(removalEntered);

        const terminalCanonicalized = yield* Deferred.make<void>();
        const observedFs = FileSystem.makeNoop({
          ...fs,
          realPath: (target) =>
            fs
              .realPath(target)
              .pipe(
                Effect.ensuring(
                  path.resolve(target) === path.resolve(linkPath)
                    ? Deferred.succeed(terminalCanonicalized, undefined)
                    : Effect.void,
                ),
              ),
        });

        const terminal = yield* withTerminalOpenReservation(
          observedFs,
          path,
          [aliasNested],
          Effect.gen(function* () {
            events.push("terminal-enter");
            yield* Deferred.succeed(terminalEntered, undefined);
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Deferred.await(terminalCanonicalized);
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(terminalEntered)).toBe(false);

        yield* Deferred.succeed(releaseRemoval, undefined);
        yield* Fiber.join(removal);
        yield* Fiber.join(terminal);

        expect(events).toEqual(["removal-start", "removal-end", "terminal-enter"]);
      }).pipe(Effect.scoped),
    );

    it.effect("blocks removal when only cwd overlaps in a multi-path terminal reservation", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-lease-" });
        const worktreeDir = path.join(root, "wt-a");
        const otherDir = path.join(root, "wt-b");
        const linkPath = path.join(root, "wt-alias");
        const aliasNested = path.join(linkPath, "missing", "nested");
        yield* fs.makeDirectory(worktreeDir, { recursive: true });
        yield* fs.makeDirectory(otherDir, { recursive: true });
        yield* makeLink(worktreeDir, linkPath);

        const terminalEntered = yield* Deferred.make<void>();
        const releaseTerminal = yield* Deferred.make<void>();
        const removalEntered = yield* Deferred.make<void>();

        const terminal = yield* withTerminalOpenReservation(
          fs,
          path,
          [aliasNested, otherDir],
          Effect.gen(function* () {
            yield* Deferred.succeed(terminalEntered, undefined);
            yield* Deferred.await(releaseTerminal);
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Deferred.await(terminalEntered);

        const removalCanonicalized = yield* Deferred.make<void>();
        const observedFs = FileSystem.makeNoop({
          ...fs,
          realPath: (target) =>
            fs
              .realPath(target)
              .pipe(
                Effect.ensuring(
                  path.resolve(target) === path.resolve(worktreeDir)
                    ? Deferred.succeed(removalCanonicalized, undefined)
                    : Effect.void,
                ),
              ),
        });

        const removal = yield* withWorktreeRemovalReservation(
          observedFs,
          path,
          worktreeDir,
          Deferred.succeed(removalEntered, undefined),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Deferred.await(removalCanonicalized);
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(removalEntered)).toBe(false);

        yield* Deferred.succeed(releaseTerminal, undefined);
        yield* Fiber.join(terminal);
        yield* Fiber.join(removal);

        expect(yield* Deferred.isDone(removalEntered)).toBe(true);
      }).pipe(Effect.scoped),
    );

    it.effect("allows concurrent overlapping terminal reservations", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-lease-" });
        const worktreeDir = path.join(root, "wt-a");
        yield* fs.makeDirectory(worktreeDir, { recursive: true });

        const firstEntered = yield* Deferred.make<void>();
        const secondEntered = yield* Deferred.make<void>();

        const first = yield* withTerminalOpenReservation(
          fs,
          path,
          [worktreeDir],
          Deferred.succeed(firstEntered, undefined).pipe(
            Effect.andThen(Deferred.await(secondEntered)),
          ),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Deferred.await(firstEntered);

        const second = yield* withTerminalOpenReservation(
          fs,
          path,
          [path.join(worktreeDir, "sub")],
          Deferred.succeed(secondEntered, undefined),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Fiber.join(first);
        yield* Fiber.join(second);
      }).pipe(Effect.scoped),
    );

    it.effect("allows removal and terminal admission on disjoint workspaces concurrently", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-lease-" });
        const wtA = path.join(root, "wt-a");
        const wtB = path.join(root, "wt-b");
        yield* fs.makeDirectory(wtA, { recursive: true });
        yield* fs.makeDirectory(wtB, { recursive: true });

        const removalEntered = yield* Deferred.make<void>();
        const terminalEntered = yield* Deferred.make<void>();

        const removal = yield* withWorktreeRemovalReservation(
          fs,
          path,
          wtA,
          Deferred.succeed(removalEntered, undefined).pipe(
            Effect.andThen(Deferred.await(terminalEntered)),
          ),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Deferred.await(removalEntered);

        const terminal = yield* withTerminalOpenReservation(
          fs,
          path,
          [wtB],
          Deferred.succeed(terminalEntered, undefined),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Fiber.join(removal);
        yield* Fiber.join(terminal);
      }).pipe(Effect.scoped),
    );

    it.effect("canonicalizes ENOTDIR nested occupant paths via nearest existing ancestor", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const physical = path.resolve("/real/wt-a");
        const alias = path.resolve("/alias/wt-a");
        const aliasUnderFile = path.join(alias, "file", "nested");
        const enotdirFs = FileSystem.makeNoop({
          realPath: (target) => {
            const resolved = path.resolve(target);
            if (resolved === physical) return Effect.succeed(physical);
            if (resolved === alias) return Effect.succeed(physical);
            const cause = Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
            return Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "realPath",
                pathOrDescriptor: target,
                description: "ENOTDIR",
                cause,
              }),
            );
          },
        });

        const removalEntered = yield* Deferred.make<void>();
        const releaseRemoval = yield* Deferred.make<void>();
        const terminalEntered = yield* Deferred.make<void>();

        const removal = yield* withWorktreeRemovalReservation(
          enotdirFs,
          path,
          physical,
          Effect.gen(function* () {
            yield* Deferred.succeed(removalEntered, undefined);
            yield* Deferred.await(releaseRemoval);
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Deferred.await(removalEntered);

        const terminal = yield* withTerminalOpenReservation(
          enotdirFs,
          path,
          [aliasUnderFile],
          Deferred.succeed(terminalEntered, undefined),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(terminalEntered)).toBe(false);

        yield* Deferred.succeed(releaseRemoval, undefined);
        yield* Fiber.join(removal);
        yield* Fiber.join(terminal);

        expect(yield* Deferred.isDone(terminalEntered)).toBe(true);
      }),
    );

    it.effect("fails closed when terminal reservation hits a non-missing realPath error", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const alias = path.resolve("/alias/wt-a");
        const nested = path.join(alias, "missing", "nested");
        const permissionError = (target: string) =>
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "realPath",
            pathOrDescriptor: target,
            description: "EACCES",
          });
        const failingFs = FileSystem.makeNoop({
          realPath: (target) => {
            const resolved = path.resolve(target);
            if (resolved === alias) return Effect.fail(permissionError(target));
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "realPath",
                pathOrDescriptor: target,
                description: "ENOENT",
              }),
            );
          },
        });

        let entered = false;
        const directError = yield* withTerminalOpenReservation(
          failingFs,
          path,
          [alias],
          Effect.sync(() => {
            entered = true;
          }),
        ).pipe(Effect.flip);
        expect(directError._tag).toBe("PlatformError");
        expect(entered).toBe(false);

        const nestedError = yield* withTerminalOpenReservation(
          failingFs,
          path,
          [nested],
          Effect.sync(() => {
            entered = true;
          }),
        ).pipe(Effect.flip);
        expect(nestedError._tag).toBe("PlatformError");
        expect(entered).toBe(false);
      }),
    );

    it.effect(
      "resolves once and strictly ascends under Path.layer POSIX dirname with a Windows cwd",
      () =>
        Effect.gen(function* () {
          const posixPath = yield* Path.Path.pipe(Effect.provide(Path.layer));
          const virtualCwd = "C:\\repo\\apps\\server";
          let resolveCalls = 0;
          const virtualPath: Path.Path = {
            ...posixPath,
            resolve: (...segments) => {
              resolveCalls += 1;
              const joined = segments.join("/");
              if (posixPath.isAbsolute(joined)) return posixPath.normalize(joined);
              if (segments.length === 1 && segments[0] === ".") return virtualCwd;
              if (segments.length === 1 && segments[0]?.startsWith(virtualCwd)) {
                return segments[0];
              }
              return `${virtualCwd}/${joined}`;
            },
          };

          const realPathCalls: string[] = [];
          const missingFs = FileSystem.makeNoop({
            realPath: (target) => {
              realPathCalls.push(target);
              if (realPathCalls.length > 8) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "realPath",
                    pathOrDescriptor: target,
                    description: "aborting runaway recursion",
                  }),
                );
              }
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "realPath",
                  pathOrDescriptor: target,
                  description: "ENOENT",
                }),
              );
            },
          });

          const expectedCalls = [
            `${virtualCwd}/project/feature-restore`,
            `${virtualCwd}/project`,
            virtualCwd,
          ];

          let turnEntered = false;
          yield* withTurnStartReservation(
            missingFs,
            virtualPath,
            "project/feature-restore",
            Effect.sync(() => {
              turnEntered = true;
            }),
          );
          expect(turnEntered).toBe(true);
          expect(resolveCalls).toBe(1);
          expect(realPathCalls).toEqual(expectedCalls);

          resolveCalls = 0;
          realPathCalls.length = 0;
          let terminalEntered = false;
          yield* withTerminalOpenReservation(
            missingFs,
            virtualPath,
            ["project/feature-restore"],
            Effect.sync(() => {
              terminalEntered = true;
            }),
          );
          expect(terminalEntered).toBe(true);
          expect(resolveCalls).toBe(1);
          expect(realPathCalls).toEqual(expectedCalls);
        }),
    );

    it.effect(
      "stops before '.' when Path.layer POSIX dirname runs on Windows with a relative path",
      () =>
        Effect.gen(function* () {
          const isWindows = yield* HostProcess.isWindows;
          if (!isWindows) return;
          const posixPath = yield* Path.Path.pipe(Effect.provide(Path.layer));
          const realPathCalls: string[] = [];
          const missingFs = FileSystem.makeNoop({
            realPath: (target) => {
              realPathCalls.push(target);
              if (realPathCalls.length > 16) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "realPath",
                    pathOrDescriptor: target,
                    description: "aborting runaway recursion",
                  }),
                );
              }
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "realPath",
                  pathOrDescriptor: target,
                  description: "ENOENT",
                }),
              );
            },
          });

          const resolved = posixPath.resolve("project/feature-restore");
          let entered = false;
          yield* withTurnStartReservation(
            missingFs,
            posixPath,
            "project/feature-restore",
            Effect.sync(() => {
              entered = true;
            }),
          );
          expect(entered).toBe(true);
          expect(realPathCalls).toEqual([
            resolved,
            posixPath.dirname(resolved),
            posixPath.dirname(posixPath.dirname(resolved)),
          ]);
        }),
    );
  });
});
