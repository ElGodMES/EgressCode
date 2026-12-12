import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { bindAgentDeviceLauncher, ensureAgentDeviceShim } from "./AgentDeviceShim.ts";

it.live.each([
  ["win32", "unbound", "interrupt"],
  ["win32", "bound", "zero module write"],
  ["linux", "unbound", "short module write"],
  ["win32", "unbound", "zero wrapper write"],
  ["linux", "bound", "short wrapper write"],
  ["linux", "bound", "chmod"],
  ["win32", "unbound", "module rename"],
  ["linux", "bound", "wrapper rename"],
  ["win32", "bound", "rollback rename"],
] as const)("publishes %s %s launchers after %s", ([platform, kind, fault]) =>
  Effect.gen(function* () {
    const hostPlatform = yield* HostProcess.Platform;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const oldEntry = path.join(stateDir, "old.mjs");
    const newEntry = path.join(stateDir, "new.mjs");
    yield* fs.writeFileString(oldEntry, 'console.log("old", ...process.argv.slice(2));');
    yield* fs.writeFileString(newEntry, 'console.log("new", ...process.argv.slice(2));');
    const install = (entryPath: string) =>
      (kind === "bound"
        ? bindAgentDeviceLauncher({
            stateDir,
            entryPath,
            session: "test",
            targetArgs: ["--session", "test"],
          })
        : ensureAgentDeviceShim({ stateDir, entryPath }).pipe(
            Effect.map((dir) =>
              path.join(dir, platform === "win32" ? "agent-device.cmd" : "agent-device"),
            ),
          )
      ).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.IsExecutable, false),
      );

    const wrapper = yield* install(oldEntry);
    const dir = path.dirname(wrapper);
    const launcher = path.join(dir, "agent-device-launcher.mjs");
    const oldModule = yield* fs.readFile(launcher);
    const oldWrapper = yield* fs.readFile(wrapper);
    const entered = yield* Deferred.make<void>();
    const fail = PlatformError.systemError({
      module: "FileSystem",
      method: fault,
      _tag: "Unknown",
    });
    const rollbackError = PlatformError.systemError({
      module: "FileSystem",
      method: "rollback",
      _tag: "PermissionDenied",
    });
    const wrapperRenameFails = fault === "wrapper rename" || fault === "rollback rename";
    let injectFault = true;
    const chmodCalls: Array<{ file: string; mode: number; renameCount: number }> = [];
    const renamed: string[] = [];
    const removed: string[] = [];
    const brokenFs: FileSystem.FileSystem = {
      ...fs,
      writeFileString: (file, data, options) => {
        if (!injectFault) return fs.writeFileString(file, data, options);
        const name = path.basename(file);
        if (name === path.basename(launcher) && fault === "interrupt")
          return fs
            .writeFileString(file, data.slice(0, 5), options)
            .pipe(
              Effect.andThen(Deferred.succeed(entered, undefined)),
              Effect.andThen(Effect.never),
            );
        const shortWriteTarget = fault.includes("module") ? launcher : wrapper;
        if (fault.endsWith("write") && name === path.basename(shortWriteTarget))
          return fs.writeFileString(file, data.slice(0, fault.startsWith("zero") ? 0 : 5), options);
        return fs.writeFileString(file, data, options);
      },
      chmod: (file, mode) =>
        Effect.suspend(() => {
          chmodCalls.push({ file, mode, renameCount: renamed.length });
          return injectFault && fault === "chmod" ? fail : fs.chmod(file, mode);
        }),
      rename: (from, to) =>
        Effect.suspend(() => {
          renamed.push(to);
          if (injectFault) {
            if (fault === "module rename" && to === launcher) return fail;
            if (wrapperRenameFails && to === wrapper) return fail;
            if (fault === "rollback rename" && path.basename(from) === "previous-launcher.mjs")
              return rollbackError;
          }
          return fs.rename(from, to);
        }),
      remove: (file, options) => {
        removed.push(file);
        return fs.remove(file, options);
      },
    };
    const update = install(newEntry).pipe(Effect.provideService(FileSystem.FileSystem, brokenFs));
    if (fault === "interrupt") {
      const fiber = yield* update.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(fiber);
    } else {
      const exit = yield* Effect.exit(update);
      if (!Exit.isFailure(exit)) throw new Error("Expected launcher publication to fail");
      expect(Cause.hasDies(exit.cause)).toBe(false);
      expect(Cause.findErrorOption(exit.cause)).toMatchObject({
        value: wrapperRenameFails ? fail : { _tag: "PlatformError" },
      });
    }
    if (fault !== "rollback rename") expect(yield* fs.readFile(launcher)).toEqual(oldModule);
    expect(yield* fs.readFile(wrapper)).toEqual(oldWrapper);
    expect(renamed).toEqual(
      fault === "module rename"
        ? [launcher]
        : wrapperRenameFails
          ? [launcher, wrapper, launcher]
          : [],
    );
    expect(removed).not.toContain(wrapper);
    expect(removed).not.toContain(launcher);
    const expectedFiles = [path.basename(launcher), path.basename(wrapper)].sort();
    expect((yield* fs.readDirectory(dir)).sort()).toEqual(expectedFiles);

    injectFault = false;
    renamed.length = 0;
    chmodCalls.length = 0;
    yield* update;
    expect(renamed).toEqual([launcher, wrapper]);
    if (platform === "win32") {
      expect(chmodCalls).toEqual([]);
    } else {
      expect(chmodCalls).toEqual([{ file: expect.any(String), mode: 0o755, renameCount: 0 }]);
      const stagedScript = chmodCalls[0]!.file;
      expect(path.basename(stagedScript)).toBe(path.basename(wrapper));
      expect(path.dirname(path.dirname(stagedScript))).toBe(dir);
      expect(path.basename(path.dirname(stagedScript))).toMatch(/^\.launcher-/);
    }
    const script = yield* fs.readFileString(wrapper);
    expect(script).toContain(launcher);
    if (platform === "win32") {
      expect(script).toContain("\r\n");
      expect(script.replaceAll("\r\n", "")).not.toContain("\n");
    } else {
      expect(script).toContain("\n");
      expect(script).not.toContain("\r");
      if (hostPlatform !== "win32") expect((yield* fs.stat(wrapper)).mode & 0o777).toBe(0o755);
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const command =
      platform === "win32" && hostPlatform === "win32"
        ? ChildProcess.make("cmd.exe", ["/d", "/c", `.\\${path.basename(wrapper)}`, "--help"], {
            cwd: dir,
          })
        : platform !== "win32" && hostPlatform !== "win32"
          ? ChildProcess.make(wrapper, ["--help"])
          : ChildProcess.make(yield* HostProcess.ExecutablePath, [launcher, "--help"]);
    const child = yield* spawner.spawn(command);
    const [stdout, stderr, code] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    expect(code, stderr.trim()).toBe(0);
    expect(stdout.trim()).toBe("new --help");
    expect((yield* fs.readDirectory(dir)).sort()).toEqual(expectedFiles);
  }).pipe(Effect.provide(NodeServices.layer)),
);
