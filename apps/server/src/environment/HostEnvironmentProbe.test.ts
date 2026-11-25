import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import {
  HostEnvironmentExecError,
  HostEnvironmentExecFile,
  HostEnvironmentProbe,
  buildWindowsComSpecCommand,
  formatHostEnvironmentXml,
  hasHostEnvironmentTag,
  layer,
  makeHostEnvironmentProbe,
  type HostEnvironmentProbeOptions,
  type HostEnvironmentSnapshot,
  type HostExecFileOptions,
  type HostExecFileResult,
  type HostExecFileRunner,
} from "./HostEnvironmentProbe.ts";

interface RecordedExecCall {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly options: HostExecFileOptions;
}

const notFoundError = (method: string, targetPath: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method,
    pathOrDescriptor: targetPath,
  });

const normalizeKey = (targetPath: string, platform: NodeJS.Platform): string =>
  platform === "win32" ? targetPath.replace(/\//g, "\\").toLowerCase() : targetPath;

function lookupVirtualFile(
  files: ReadonlyMap<string, string> | undefined,
  targetPath: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (files === undefined) return undefined;
  const direct = files.get(targetPath);
  if (direct !== undefined) return direct;
  const targetKey = normalizeKey(targetPath, platform);
  for (const [filePath, content] of files) {
    if (normalizeKey(filePath, platform) === targetKey) {
      return content;
    }
  }
  return undefined;
}

function makeVirtualFsLayer(input: {
  readonly platform: NodeJS.Platform;
  readonly files?: ReadonlyMap<string, string>;
}) {
  return FileSystem.layerNoop({
    stat: (targetPath) =>
      lookupVirtualFile(input.files, targetPath, input.platform) !== undefined
        ? Effect.succeed({
            type: "File",
            mtime: Option.none(),
          } as FileSystem.File.Info)
        : Effect.fail(notFoundError("stat", targetPath)),
    readFileString: (targetPath) => {
      const content = lookupVirtualFile(input.files, targetPath, input.platform);
      return content === undefined
        ? Effect.fail(notFoundError("readFileString", targetPath))
        : Effect.succeed(content);
    },
  });
}

function makeProbeLayer(input: {
  readonly platform: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly files?: ReadonlyMap<string, string>;
  readonly execFile: HostExecFileRunner;
  readonly options?: HostEnvironmentProbeOptions;
}) {
  const pathLayer = input.platform === "win32" ? NodePath.layerWin32 : NodePath.layerPosix;
  const fsLayer = makeVirtualFsLayer({
    platform: input.platform,
    ...(input.files === undefined ? {} : { files: input.files }),
  });
  const baseLayer = Layer.mergeAll(pathLayer, fsLayer);
  const probeLayer =
    input.options === undefined
      ? layer
      : Layer.effect(HostEnvironmentProbe, makeHostEnvironmentProbe(input.options));

  return probeLayer.pipe(
    Layer.provide(baseLayer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, input.platform),
        Layer.succeed(HostProcess.Architecture, input.arch ?? "x64"),
        Layer.succeed(HostProcess.Environment, input.env),
        Layer.succeed(HostProcess.HomeDirectory, input.homeDir),
        Layer.succeed(HostEnvironmentExecFile, input.execFile),
      ),
    ),
  );
}

const NPM_NATIVE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\vp-native.exe" %*',
  "",
].join("\r\n");

const NPM_NODE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%_prog%" "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*',
  "",
].join("\r\n");

describe("HostEnvironmentProbe", () => {
  it.effect("probes Windows PowerShell 5.1, runtimes, .cmd shims, and Chrome/Edge via stat", () =>
    Effect.gen(function* () {
      const calls: Array<RecordedExecCall> = [];
      const files = new Map<string, string>([
        ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ""],
        ["C:\\Windows\\System32\\cmd.exe", ""],
        ["C:\\Program Files\\nodejs\\node.exe", ""],
        ["C:\\Python312\\python.exe", ""],
        ["C:\\Program Files\\Git\\cmd\\git.exe", ""],
        ["C:\\Users\\dev\\.cargo\\bin\\rustc.exe", ""],
        ["C:\\Users\\dev\\.cargo\\bin\\cargo.exe", ""],
        ["C:\\Repo\\node_modules\\.bin\\vp.cmd", NPM_NATIVE_SHIM],
        ["C:\\Repo\\node_modules\\.bin\\vp-native.exe", ""],
        ["C:\\Tools\\pnpm.cmd", NPM_NODE_SHIM],
        ["C:\\Program Files (x86)\\nodejs\\npm.cmd", NPM_NODE_SHIM],
        ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", ""],
      ]);
      const env: NodeJS.ProcessEnv = {
        PATH: [
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
          "C:\\Windows\\System32",
          "C:\\Program Files\\nodejs",
          "C:\\Python312",
          "C:\\Program Files\\Git\\cmd",
          "C:\\Users\\dev\\.cargo\\bin",
          "C:\\Repo\\node_modules\\.bin",
          "C:\\Tools",
          "C:\\Program Files (x86)\\nodejs",
        ].join(";"),
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        SystemRoot: "C:\\Windows",
        ProgramFiles: "C:\\Program Files",
        "ProgramFiles(x86)": "C:\\Program Files (x86)",
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      };

      const execFile: HostExecFileRunner = (file, args, options) =>
        Effect.sync((): HostExecFileResult => {
          calls.push({ file, args, options });
          const lowerFile = file.toLowerCase();
          if (lowerFile.endsWith("powershell.exe")) {
            return { exitCode: 0, stdout: "5.1.26100.10068\r\n", stderr: "" };
          }
          if (lowerFile.endsWith("node.exe")) {
            return { exitCode: 0, stdout: "v22.14.0\r\n", stderr: "" };
          }
          if (lowerFile.endsWith("python.exe")) {
            return { exitCode: 0, stdout: "Python 3.12.7\r\n", stderr: "" };
          }
          if (lowerFile.endsWith("git.exe")) {
            return { exitCode: 0, stdout: "git version 2.47.1.windows.1\r\n", stderr: "" };
          }
          if (lowerFile.endsWith("rustc.exe")) {
            return { exitCode: 0, stdout: "rustc 1.85.0 (4d91de4e4 2025-02-17)\r\n", stderr: "" };
          }
          if (lowerFile.endsWith("cargo.exe")) {
            return { exitCode: 0, stdout: "cargo 1.85.0 (d73d2caf9 2024-12-31)\r\n", stderr: "" };
          }
          if (lowerFile.endsWith("vp-native.exe")) {
            return {
              exitCode: 0,
              stdout: "vp v1.4.0\n\nLocal vite-plus:\n  vite-plus v1.4.0\n",
              stderr: "",
            };
          }
          if (
            lowerFile.endsWith("cmd.exe") &&
            args[0] === "/d" &&
            args[1] === "/s" &&
            args[2] === "/c"
          ) {
            const command = (args[3] ?? "").toLowerCase();
            if (command.includes("pnpm.cmd")) {
              return { exitCode: 0, stdout: "10.6.1\r\n", stderr: "" };
            }
            if (command.includes("npm.cmd")) {
              return { exitCode: 0, stdout: "10.9.2\r\n", stderr: "" };
            }
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected call" };
        });

      const probe = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: "win32",
            arch: "x64",
            env,
            homeDir: "C:\\Users\\dev",
            files,
            execFile,
          }),
        ),
      );

      const snapshot = yield* probe.getSnapshot();
      const xml = yield* probe.getFormattedXml();

      expect(snapshot).toEqual({
        os: "win32",
        arch: "x64",
        shell: "powershell 5.1 (no '&&')",
        runtimes: {
          node: "22.14.0",
          python: "3.12.7",
          git: "2.47.1",
          rustc: "1.85.0",
          cargo: "1.85.0",
        },
        cli: {
          vp: "1.4.0",
          pnpm: "10.6.1",
          npm: "10.9.2",
        },
        browsers: {
          chrome: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          msedge: "absent",
        },
      });

      const psCall = calls.find((call) => call.file.toLowerCase().endsWith("powershell.exe"));
      expect(psCall?.args).toEqual([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$PSVersionTable.PSVersion.ToString()",
      ]);
      expect(psCall?.options.windowsHide).toBe(true);

      // vp.cmd uses the npmShimExecutable native .exe fast-path; JS .cmd shims run via ComSpec.
      expect(calls.some((call) => call.file.toLowerCase().endsWith("vp-native.exe"))).toBe(true);
      expect(calls.some((call) => /\.(?:cmd|bat)$/i.test(call.file))).toBe(false);

      const comSpecCalls = calls.filter((call) => call.file.toLowerCase().endsWith("cmd.exe"));
      expect(comSpecCalls).toEqual([
        expect.objectContaining({
          file: "C:\\Windows\\System32\\cmd.exe",
          args: ["/d", "/s", "/c", expect.stringMatching(/^""C:\\Tools\\pnpm\.cmd" --version"$/i)],
          options: expect.objectContaining({
            windowsHide: true,
            windowsVerbatimArguments: true,
          }),
        }),
        expect.objectContaining({
          file: "C:\\Windows\\System32\\cmd.exe",
          args: [
            "/d",
            "/s",
            "/c",
            expect.stringMatching(/^""C:\\Program Files \(x86\)\\nodejs\\npm\.cmd" --version"$/i),
          ],
          options: expect.objectContaining({
            windowsHide: true,
            windowsVerbatimArguments: true,
          }),
        }),
      ]);

      // Browsers are detected via stat only without ever launching GUI binaries.
      expect(
        calls.some(
          (call) =>
            call.file.toLowerCase().includes("chrome") ||
            call.file.toLowerCase().includes("msedge"),
        ),
      ).toBe(false);

      expect(hasHostEnvironmentTag(xml)).toBe(true);
      expect(xml.split("\n")).toHaveLength(5);
      expect(xml).toContain("shell: powershell 5.1 (no '&&')");
      expect(xml).toContain(
        "browsers: chrome: C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe | msedge: absent",
      );
    }),
  );

  it.effect("prefers pwsh 7+ on Windows and falls back to cmd when PowerShell fails", () =>
    Effect.gen(function* () {
      const pwshCalls: Array<RecordedExecCall> = [];
      const pwshProbe = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: "win32",
            env: {
              PATH: "C:\\Program Files\\PowerShell\\7;C:\\Windows\\System32",
              PATHEXT: ".EXE",
              ComSpec: "C:\\Windows\\System32\\cmd.exe",
            },
            homeDir: "C:\\Users\\dev",
            files: new Map([
              ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", ""],
              ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ""],
              ["C:\\Windows\\System32\\cmd.exe", ""],
            ]),
            execFile: (file, args, options) =>
              Effect.sync(() => {
                pwshCalls.push({ file, args, options });
                return { exitCode: 0, stdout: "PowerShell 7.4.6\r\n", stderr: "" };
              }),
          }),
        ),
      );
      const pwshSnapshot = yield* pwshProbe.getSnapshot();
      expect(pwshSnapshot.shell).toBe("pwsh 7.4.6");
      expect(pwshCalls.some((call) => call.file.toLowerCase().endsWith("powershell.exe"))).toBe(
        false,
      );

      const cmdFallbackProbe = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: "win32",
            env: {
              PATH: "C:\\Windows\\System32",
              PATHEXT: ".EXE",
              ComSpec: "C:\\Windows\\System32\\cmd.exe",
              SystemRoot: "C:\\Windows",
            },
            homeDir: "C:\\Users\\dev",
            files: new Map([
              ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ""],
              ["C:\\Windows\\System32\\cmd.exe", ""],
            ]),
            execFile: (file) =>
              Effect.fail(
                new HostEnvironmentExecError({
                  command: file,
                  cause: new Error("powershell blocked by policy"),
                }),
              ),
          }),
        ),
      );
      const cmdSnapshot = yield* cmdFallbackProbe.getSnapshot();
      expect(cmdSnapshot.shell).toBe("cmd");

      const noShellProbe = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: "win32",
            env: { PATH: "", PATHEXT: ".EXE", SystemRoot: "C:\\MissingWindows" },
            homeDir: "C:\\Users\\dev",
            execFile: (file) =>
              Effect.fail(
                new HostEnvironmentExecError({ command: file, cause: new Error("missing") }),
              ),
          }),
        ),
      );
      const noShellSnapshot = yield* noShellProbe.getSnapshot();
      expect(noShellSnapshot.shell).toBe("absent");
    }),
  );

  it.effect(
    "filters WindowsApps Python Store stubs when real Python exists and rejects broken-only stubs",
    () =>
      Effect.gen(function* () {
        const storeStub = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe";
        const realPython = "C:\\Python312\\python.exe";

        const mixedCalls: Array<string> = [];
        const mixedProbe = yield* HostEnvironmentProbe.pipe(
          Effect.provide(
            makeProbeLayer({
              platform: "win32",
              env: {
                PATH: [
                  "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps",
                  "C:\\Python312",
                ].join(";"),
                PATHEXT: ".EXE",
              },
              homeDir: "C:\\Users\\dev",
              files: new Map([
                [storeStub, ""],
                [realPython, ""],
              ]),
              execFile: (file) =>
                Effect.sync(() => {
                  mixedCalls.push(file);
                  if (file.toLowerCase() === realPython.toLowerCase()) {
                    return { exitCode: 0, stdout: "Python 3.12.8\r\n", stderr: "" };
                  }
                  return { exitCode: 9009, stdout: "", stderr: "Store redirector" };
                }),
            }),
          ),
        );
        const mixedSnapshot = yield* mixedProbe.getSnapshot();
        expect(mixedSnapshot.runtimes.python).toBe("3.12.8");
        expect(mixedCalls.map((call) => call.toLowerCase())).toEqual([realPython.toLowerCase()]);

        const brokenStubProbe = yield* HostEnvironmentProbe.pipe(
          Effect.provide(
            makeProbeLayer({
              platform: "win32",
              env: {
                PATH: "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps",
                PATHEXT: ".EXE",
              },
              homeDir: "C:\\Users\\dev",
              files: new Map([[storeStub, ""]]),
              execFile: () =>
                Effect.succeed({
                  exitCode: 0,
                  stdout:
                    "Python was not found; run without arguments to install from the Microsoft Store",
                  stderr: "",
                }),
            }),
          ),
        );
        const brokenStubSnapshot = yield* brokenStubProbe.getSnapshot();
        expect(brokenStubSnapshot.runtimes.python).toBe("absent");

        const exit9009StubProbe = yield* HostEnvironmentProbe.pipe(
          Effect.provide(
            makeProbeLayer({
              platform: "win32",
              env: {
                PATH: "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps",
                PATHEXT: ".EXE",
              },
              homeDir: "C:\\Users\\dev",
              files: new Map([[storeStub, ""]]),
              execFile: () => Effect.succeed({ exitCode: 9009, stdout: "", stderr: "" }),
            }),
          ),
        );
        const exit9009Snapshot = yield* exit9009StubProbe.getSnapshot();
        expect(exit9009Snapshot.runtimes.python).toBe("absent");

        const workingStorePythonProbe = yield* HostEnvironmentProbe.pipe(
          Effect.provide(
            makeProbeLayer({
              platform: "win32",
              env: {
                PATH: "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps",
                PATHEXT: ".EXE",
              },
              homeDir: "C:\\Users\\dev",
              files: new Map([[storeStub, ""]]),
              execFile: () =>
                Effect.succeed({ exitCode: 0, stdout: "Python 3.11.9\r\n", stderr: "" }),
            }),
          ),
        );
        const workingStoreSnapshot = yield* workingStorePythonProbe.getSnapshot();
        expect(workingStoreSnapshot.runtimes.python).toBe("3.11.9");
      }),
  );

  it.effect("probes POSIX hosts (darwin and linux) for shells, runtimes, CLIs, and browsers", () =>
    Effect.gen(function* () {
      const darwinProbe = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: "darwin",
            arch: "arm64",
            env: {
              PATH: "/opt/homebrew/bin:/usr/bin:/bin",
              SHELL: "/bin/zsh",
            },
            homeDir: "/Users/dev",
            files: new Map([
              ["/bin/zsh", ""],
              ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ""],
              ["/Users/dev/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", ""],
            ]),
            execFile: (file) =>
              Effect.sync((): HostExecFileResult => {
                if (file === "/bin/zsh") {
                  return { exitCode: 0, stdout: "zsh 5.9 (arm-apple-darwin23.0.0)\n", stderr: "" };
                }
                if (file === "python3") {
                  return { exitCode: 0, stdout: "Python 3.13.1\n", stderr: "" };
                }
                if (file === "node") {
                  return { exitCode: 0, stdout: "v22.11.0\n", stderr: "" };
                }
                if (file === "git") {
                  return { exitCode: 0, stdout: "git version 2.46.0\n", stderr: "" };
                }
                return { exitCode: 1, stdout: "", stderr: "not installed" };
              }),
          }),
        ),
      );

      expect(yield* darwinProbe.getSnapshot()).toEqual({
        os: "darwin",
        arch: "arm64",
        shell: "zsh 5.9",
        runtimes: {
          node: "22.11.0",
          python: "3.13.1",
          git: "2.46.0",
          rustc: "absent",
          cargo: "absent",
        },
        cli: {
          vp: "absent",
          pnpm: "absent",
          npm: "absent",
        },
        browsers: {
          chrome: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          msedge: "/Users/dev/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        },
      });

      const linuxProbe = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: "linux",
            arch: "x64",
            env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
            homeDir: "/home/dev",
            files: new Map([
              ["/bin/sh", ""],
              ["/usr/bin/chromium", ""],
              ["/usr/bin/microsoft-edge-stable", ""],
            ]),
            execFile: (file) =>
              Effect.sync((): HostExecFileResult => {
                if (file === "python") {
                  return { exitCode: 0, stdout: "Python 3.10.12\n", stderr: "" };
                }
                if (file === "vp") {
                  return { exitCode: 0, stdout: "vp v1.4.0\n", stderr: "" };
                }
                return { exitCode: 1, stdout: "", stderr: "missing" };
              }),
          }),
        ),
      );

      expect(yield* linuxProbe.getSnapshot()).toEqual({
        os: "linux",
        arch: "x64",
        shell: "sh",
        runtimes: {
          node: "absent",
          python: "3.10.12",
          git: "absent",
          rustc: "absent",
          cargo: "absent",
        },
        cli: {
          vp: "1.4.0",
          pnpm: "absent",
          npm: "absent",
        },
        browsers: {
          chrome: "/usr/bin/chromium",
          msedge: "/usr/bin/microsoft-edge-stable",
        },
      });
    }),
  );

  it.effect(
    "runs probes concurrently and resolves >1500ms hanging or failing binaries to absent",
    () =>
      Effect.gen(function* () {
        const gitStarted = yield* Deferred.make<void>();
        const probe = yield* HostEnvironmentProbe.pipe(
          Effect.provide(
            makeProbeLayer({
              platform: "linux",
              arch: "x64",
              env: { PATH: "/usr/bin:/bin", SHELL: "/bin/bash" },
              homeDir: "/home/dev",
              files: new Map([["/bin/bash", ""]]),
              execFile: (file) => {
                if (file === "git") {
                  return Deferred.succeed(gitStarted, undefined).pipe(
                    Effect.as({ exitCode: 0, stdout: "git version 2.45.2\n", stderr: "" }),
                  );
                }
                if (file === "node") {
                  // Only completes if git executes concurrently rather than waiting serially.
                  return Deferred.await(gitStarted).pipe(
                    Effect.as({ exitCode: 0, stdout: "v20.18.0\n", stderr: "" }),
                  );
                }
                if (file === "rustc") {
                  return Effect.never;
                }
                if (file === "cargo") {
                  return Effect.fail(
                    new HostEnvironmentExecError({
                      command: file,
                      cause: new Error("spawn ENOENT"),
                    }),
                  );
                }
                if (file === "/bin/bash") {
                  return Effect.succeed({
                    exitCode: 0,
                    stdout: "GNU bash, version 5.2.21(1)-release\n",
                    stderr: "",
                  });
                }
                return Effect.succeed({ exitCode: 1, stdout: "", stderr: "not found" });
              },
            }),
          ),
        );

        const snapshotFiber = yield* Effect.forkChild(probe.getSnapshot());
        yield* TestClock.adjust(Duration.millis(1499));
        expect(snapshotFiber.pollUnsafe()).toBeUndefined();

        yield* TestClock.adjust(Duration.millis(2));
        const snapshot = yield* Fiber.join(snapshotFiber);

        expect(snapshot.shell).toBe("bash 5.2.21");
        expect(snapshot.runtimes).toEqual({
          node: "20.18.0",
          python: "absent",
          git: "2.45.2",
          rustc: "absent",
          cargo: "absent",
        });
      }),
  );

  it.effect(
    "coalesces concurrent misses, caches warm reads for 0 spawns, and invalidates on PATH change or TTL expiry",
    () =>
      Effect.gen(function* () {
        const probeRounds = yield* Ref.make(0);
        const releaseGate = yield* Deferred.make<void>();
        const gateEntered = yield* Deferred.make<void>();
        const mutableEnv: NodeJS.ProcessEnv = {
          PATH: "/bin",
          SHELL: "/bin/sh",
          UNRELATED_FLAG: "a",
        };

        const probe = yield* HostEnvironmentProbe.pipe(
          Effect.provide(
            makeProbeLayer({
              platform: "linux",
              arch: "x64",
              env: mutableEnv,
              homeDir: "/home/dev",
              files: new Map([["/bin/sh", ""]]),
              options: { ttlMs: 10_000, probeTimeoutMs: 1_500 },
              execFile: (file) =>
                Effect.gen(function* () {
                  if (file === "node") {
                    const round = yield* Ref.updateAndGet(probeRounds, (n) => n + 1);
                    if (round === 1) {
                      yield* Deferred.succeed(gateEntered, undefined);
                      yield* Deferred.await(releaseGate);
                    }
                    return { exitCode: 0, stdout: `v22.0.${round}\n`, stderr: "" };
                  }
                  return { exitCode: 1, stdout: "", stderr: "absent" };
                }),
            }),
          ),
        );

        // Two concurrent cold calls coalesce through Semaphore.make(1) into one probe batch.
        const firstFiber = yield* Effect.forkChild(probe.getSnapshot());
        yield* Deferred.await(gateEntered);
        const secondFiber = yield* Effect.forkChild(probe.getSnapshot());
        yield* Effect.yieldNow;
        expect(secondFiber.pollUnsafe()).toBeUndefined();
        expect(yield* Ref.get(probeRounds)).toBe(1);
        yield* Deferred.succeed(releaseGate, undefined);

        const [first, second] = yield* Effect.all([
          Fiber.join(firstFiber),
          Fiber.join(secondFiber),
        ]);
        expect(yield* Ref.get(probeRounds)).toBe(1);
        expect(first.runtimes.node).toBe("22.0.1");
        expect(second).toEqual(first);

        // Unrelated env var changes and reads before TTL keep 0 spawns.
        mutableEnv.UNRELATED_FLAG = "b";
        yield* TestClock.adjust(Duration.millis(9_999));
        const warm = yield* probe.getSnapshot();
        expect(warm.runtimes.node).toBe("22.0.1");
        expect(yield* Ref.get(probeRounds)).toBe(1);

        // Crossing TTL invalidates the cache and triggers a fresh probe batch.
        yield* TestClock.adjust(Duration.millis(2));
        const expired = yield* probe.getSnapshot();
        expect(expired.runtimes.node).toBe("22.0.2");
        expect(yield* Ref.get(probeRounds)).toBe(2);

        // Changing PATH invalidates immediately even before TTL expires.
        mutableEnv.PATH = "/custom/bin:/bin";
        const pathChanged = yield* probe.getSnapshot();
        expect(pathChanged.runtimes.node).toBe("22.0.3");
        expect(yield* Ref.get(probeRounds)).toBe(3);

        // Test default layer 5-minute TTL boundary as well.
        const defaultRounds = yield* Ref.make(0);
        const defaultProbe = yield* HostEnvironmentProbe.pipe(
          Effect.provide(
            makeProbeLayer({
              platform: "linux",
              arch: "x64",
              env: { PATH: "/bin", SHELL: "/bin/sh" },
              homeDir: "/home/dev",
              files: new Map([["/bin/sh", ""]]),
              execFile: (file) =>
                file === "node"
                  ? Ref.updateAndGet(defaultRounds, (n) => n + 1).pipe(
                      Effect.map((n) => ({ exitCode: 0, stdout: `v22.1.${n}\n`, stderr: "" })),
                    )
                  : Effect.succeed({ exitCode: 1, stdout: "", stderr: "absent" }),
            }),
          ),
        );
        expect((yield* defaultProbe.getSnapshot()).runtimes.node).toBe("22.1.1");
        yield* TestClock.adjust(Duration.minutes(4));
        expect((yield* defaultProbe.getSnapshot()).runtimes.node).toBe("22.1.1");
        expect(yield* Ref.get(defaultRounds)).toBe(1);
        yield* TestClock.adjust(Duration.minutes(2));
        expect((yield* defaultProbe.getSnapshot()).runtimes.node).toBe("22.1.2");
        expect(yield* Ref.get(defaultRounds)).toBe(2);
      }),
  );

  it.effect(
    "formats deterministic <=5-line XML, sanitizes unsafe characters, and matches anchored tags",
    () =>
      Effect.sync(() => {
        const snapshot: HostEnvironmentSnapshot = {
          os: "win32",
          arch: "x64",
          shell: "powershell 5.1 (no '&&')",
          runtimes: {
            node: "22.14.0\n<extra>",
            python: "3.12.7",
            git: "2.47.1",
            rustc: "1.85.0",
            cargo: "1.85.0",
          },
          cli: {
            vp: "1.4.0",
            pnpm: "10.6.1",
            npm: "10.9.2",
          },
          browsers: {
            chrome: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            msedge: "absent",
          },
        };

        const xml = formatHostEnvironmentXml(snapshot);
        const lines = xml.split("\n");
        expect(lines.length).toBeLessThanOrEqual(5);
        expect(lines).toEqual([
          '<host_environment os="win32" arch="x64">',
          "shell: powershell 5.1 (no '&&') | node: 22.14.0 extra | python: 3.12.7 | git: 2.47.1 | rustc: 1.85.0 | cargo: 1.85.0",
          "cli: vp: 1.4.0 | pnpm: 10.6.1 | npm: 10.9.2",
          "browsers: chrome: C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe | msedge: absent",
          "</host_environment>",
        ]);

        expect(hasHostEnvironmentTag(xml)).toBe(true);
        expect(hasHostEnvironmentTag(`prefix\n${xml}`)).toBe(true);
        expect(hasHostEnvironmentTag("Trust `<host_environment>` below for OS and shell.")).toBe(
          false,
        );
      }),
  );

  it.effect(
    "rejects unsafe Windows .cmd paths in ComSpec execution without spawning execFile",
    () =>
      Effect.gen(function* () {
        const calls: Array<RecordedExecCall> = [];
        const unsafePaths = [
          "C:\\Tools\\%EVIL%\\pnpm.cmd",
          "C:\\Tools\\!EVIL!\\npm.cmd",
          'C:\\Tools\\bad"dir\\vp.cmd',
          "C:\\Tools\\line1\nline2\\node.cmd",
          "C:\\Tools\\null\0dir\\git.cmd",
        ];
        const files = new Map<string, string>(
          unsafePaths.map((filePath) => [filePath, NPM_NODE_SHIM]),
        );

        const probe = yield* HostEnvironmentProbe.pipe(
          Effect.provide(
            makeProbeLayer({
              platform: "win32",
              env: {
                PATH: [
                  "C:\\Tools\\%EVIL%",
                  "C:\\Tools\\!EVIL!",
                  'C:\\Tools\\bad"dir',
                  "C:\\Tools\\line1\nline2",
                  "C:\\Tools\\null\0dir",
                ].join(";"),
                PATHEXT: ".CMD",
                ComSpec: "C:\\Windows\\System32\\cmd.exe",
              },
              homeDir: "C:\\Users\\dev",
              files,
              execFile: (file, args, options) =>
                Effect.sync(() => {
                  calls.push({ file, args, options });
                  return { exitCode: 0, stdout: "99.0.0\r\n", stderr: "" };
                }),
            }),
          ),
        );

        const snapshot = yield* probe.getSnapshot();
        expect(snapshot.cli).toEqual({
          vp: "absent",
          pnpm: "absent",
          npm: "absent",
        });
        expect(snapshot.runtimes.node).toBe("absent");
        expect(snapshot.runtimes.git).toBe("absent");
        expect(calls).toHaveLength(0);

        for (const badArg of [
          "--version & whoami",
          "--version|calc",
          "a b",
          "%EVIL%",
          "!EVIL!",
          "(x)",
          "a>b",
          "a<b",
          "a^b",
          'a"b',
          "a\nb",
          "a\0b",
          "",
        ]) {
          expect(Option.isNone(buildWindowsComSpecCommand("C:\\Tools\\pnpm.cmd", [badArg]))).toBe(
            true,
          );
        }
        expect(
          Option.getOrUndefined(
            buildWindowsComSpecCommand("C:\\Program Files (x86)\\nodejs\\npm.cmd", ["--version"]),
          ),
        ).toBe('""C:\\Program Files (x86)\\nodejs\\npm.cmd" --version"');
      }),
  );

  it.effect("isolates CommandResolutionCache across probe instances and short-TTL re-probes", () =>
    Effect.gen(function* () {
      const probe1 = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: "win32",
            env: { PATH: "C:\\SamePath", PATHEXT: ".EXE" },
            homeDir: "C:\\Users\\dev",
            files: new Map(),
            execFile: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "missing" }),
          }),
        ),
      );
      expect((yield* probe1.getSnapshot()).runtimes.node).toBe("absent");

      const probe2 = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: "win32",
            env: { PATH: "C:\\SamePath", PATHEXT: ".EXE" },
            homeDir: "C:\\Users\\dev",
            files: new Map([["C:\\SamePath\\node.exe", ""]]),
            execFile: (file) =>
              Effect.succeed(
                file.toLowerCase().endsWith("node.exe")
                  ? { exitCode: 0, stdout: "v22.14.0\r\n", stderr: "" }
                  : { exitCode: 1, stdout: "", stderr: "missing" },
              ),
          }),
        ),
      );
      expect((yield* probe2.getSnapshot()).runtimes.node).toBe("22.14.0");

      const liveFiles = new Map<string, string>();
      const ttlProbe = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: "win32",
            env: { PATH: "C:\\LiveInstallBin", PATHEXT: ".EXE" },
            homeDir: "C:\\Users\\dev",
            files: liveFiles,
            options: { ttlMs: 5_000 },
            execFile: (file) =>
              Effect.succeed(
                file.toLowerCase().endsWith("node.exe")
                  ? { exitCode: 0, stdout: "v22.15.0\r\n", stderr: "" }
                  : { exitCode: 1, stdout: "", stderr: "missing" },
              ),
          }),
        ),
      );

      expect((yield* ttlProbe.getSnapshot()).runtimes.node).toBe("absent");
      liveFiles.set("C:\\LiveInstallBin\\node.exe", "");
      yield* TestClock.adjust(Duration.millis(5_001));
      expect((yield* ttlProbe.getSnapshot()).runtimes.node).toBe("22.15.0");
    }),
  );

  it.effect("uses layer-captured platform while supporting call-site Environment overrides", () =>
    Effect.gen(function* () {
      const hostPlatform = yield* HostProcess.Platform;
      const basePlatform: NodeJS.Platform = hostPlatform === "linux" ? "darwin" : "linux";
      const otherPlatform: NodeJS.Platform = hostPlatform === "freebsd" ? "openbsd" : "freebsd";
      let rounds = 0;
      const seenPaths: Array<string | undefined> = [];

      const probe = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: basePlatform,
            env: { PATH: "/bin", SHELL: "/bin/sh" },
            homeDir: "/home/dev",
            files: new Map([["/bin/sh", ""]]),
            execFile: (file, _args, options) =>
              Effect.sync(() => {
                if (file === "node") {
                  rounds += 1;
                  seenPaths.push(options.env?.PATH);
                  return { exitCode: 0, stdout: "v22.0.0\n", stderr: "" };
                }
                return { exitCode: 1, stdout: "", stderr: "missing" };
              }),
          }),
        ),
      );

      const withOtherPlatform = yield* probe
        .getSnapshot()
        .pipe(Effect.provideService(HostProcess.Platform, otherPlatform));
      const plainWarm = yield* probe.getSnapshot();
      expect(withOtherPlatform.os).toBe(basePlatform);
      expect(plainWarm.os).toBe(basePlatform);
      expect(rounds).toBe(1);

      yield* probe.getSnapshot().pipe(
        Effect.provideService(HostProcess.Environment, {
          PATH: "/override/bin",
          SHELL: "/bin/sh",
        }),
      );
      expect(rounds).toBe(2);
      expect(seenPaths).toEqual(["/bin", "/override/bin"]);

      yield* probe.getSnapshot();
      expect(rounds).toBe(3);
      expect(seenPaths).toEqual(["/bin", "/override/bin", "/bin"]);
    }),
  );

  it.effect(
    "skips non-interactive POSIX shells and parses pre-release Python and semver versions",
    () =>
      Effect.gen(function* () {
        const nologinCalls: Array<string> = [];
        const nologinProbe = yield* HostEnvironmentProbe.pipe(
          Effect.provide(
            makeProbeLayer({
              platform: "linux",
              arch: "x64",
              env: { PATH: "/usr/bin:/bin", SHELL: "/usr/sbin/nologin" },
              homeDir: "/home/dev",
              files: new Map([
                ["/usr/sbin/nologin", ""],
                ["/bin/bash", ""],
              ]),
              execFile: (file) =>
                Effect.sync(() => {
                  nologinCalls.push(file);
                  if (file === "/bin/bash") {
                    return {
                      exitCode: 0,
                      stdout: "GNU bash, version 5.2.21(1)-release\n",
                      stderr: "",
                    };
                  }
                  if (file === "python3") {
                    return { exitCode: 0, stdout: "Python 3.13.0rc1\n", stderr: "" };
                  }
                  if (file === "node") {
                    return { exitCode: 0, stdout: "v24.0.0rc1\n", stderr: "" };
                  }
                  if (file === "rustc") {
                    return { exitCode: 0, stdout: "rustc 1.86.0a1\n", stderr: "" };
                  }
                  return { exitCode: 1, stdout: "", stderr: "missing" };
                }),
            }),
          ),
        );

        const nologinSnapshot = yield* nologinProbe.getSnapshot();
        expect(nologinSnapshot.shell).toBe("bash 5.2.21");
        expect(nologinCalls).not.toContain("/usr/sbin/nologin");
        expect(nologinSnapshot.runtimes.python).toBe("3.13.0");
        expect(nologinSnapshot.runtimes.node).toBe("24.0.0");
        expect(nologinSnapshot.runtimes.rustc).toBe("1.86.0");

        const falseCalls: Array<string> = [];
        const falseProbe = yield* HostEnvironmentProbe.pipe(
          Effect.provide(
            makeProbeLayer({
              platform: "linux",
              arch: "x64",
              env: { PATH: "/bin", SHELL: "/bin/false" },
              homeDir: "/home/dev",
              files: new Map([
                ["/bin/false", ""],
                ["/bin/sh", ""],
              ]),
              execFile: (file) =>
                Effect.sync(() => {
                  falseCalls.push(file);
                  return { exitCode: 1, stdout: "", stderr: "missing" };
                }),
            }),
          ),
        );

        const falseSnapshot = yield* falseProbe.getSnapshot();
        expect(falseSnapshot.shell).toBe("sh");
        expect(falseCalls).not.toContain("/bin/false");
      }),
  );

  it.effect("discovers Chrome and Edge on PATH when static install directories are absent", () =>
    Effect.gen(function* () {
      const calls: Array<RecordedExecCall> = [];
      const probe = yield* HostEnvironmentProbe.pipe(
        Effect.provide(
          makeProbeLayer({
            platform: "win32",
            env: {
              PATH: "C:\\PortableBrowsers",
              PATHEXT: ".EXE",
              ProgramFiles: "C:\\Program Files",
              "ProgramFiles(x86)": "C:\\Program Files (x86)",
              LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
            },
            homeDir: "C:\\Users\\dev",
            files: new Map([
              ["C:\\PortableBrowsers\\chrome.exe", ""],
              ["C:\\PortableBrowsers\\msedge.exe", ""],
            ]),
            execFile: (file, args, options) =>
              Effect.sync(() => {
                calls.push({ file, args, options });
                return { exitCode: 1, stdout: "", stderr: "missing" };
              }),
          }),
        ),
      );

      const snapshot = yield* probe.getSnapshot();
      expect(snapshot.browsers.chrome.toLowerCase()).toBe("c:\\portablebrowsers\\chrome.exe");
      expect(snapshot.browsers.msedge.toLowerCase()).toBe("c:\\portablebrowsers\\msedge.exe");
      expect(
        calls.some(
          (call) =>
            call.file.toLowerCase().includes("chrome") ||
            call.file.toLowerCase().includes("msedge"),
        ),
      ).toBe(false);
    }),
  );
});
