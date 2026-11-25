// @effect-diagnostics nodeBuiltinImport:off -- HostEnvironmentProbe needs execFile windowsHide/windowsVerbatimArguments and OS-specific path helpers.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as HostProcess from "@egresscode/shared/HostProcess";
import {
  CommandResolutionCache,
  npmShimExecutable,
  resolveCommandPath,
  resolveCommandPaths,
} from "@egresscode/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_MAX_BUFFER_BYTES = 64 * 1024;
const WINDOWS_APPS_PYTHON_RE = /[\\/]+microsoft[\\/]+windowsapps[\\/]+python[^\\/]*\.exe$/i;
const PYTHON_VERSION_RE = /^Python\s+(\d+\.\d+(?:\.\d+)?)(?!\d)/i;
const SEMVER_RE = /\bv?(\d+\.\d+(?:\.\d+)?)(?!\d)/i;
const PS_VERSION_RE = /^(\d+)\.(\d+)(?:\.(\d+))?/;
const HOST_ENVIRONMENT_TAG_RE = /^<host_environment\b/m;
const NON_INTERACTIVE_POSIX_SHELLS = new Set(["nologin", "false"]);
const UNSAFE_COMSPEC_EXECUTABLE_RE = /["%\r\n\0!]/;
const UNSAFE_COMSPEC_ARG_RE = /["%\r\n\0!&|<>^()\s]/;
const DEFAULT_HOST_ENV = HostProcess.Environment.defaultValue();

export interface HostExecFileOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly windowsHide?: boolean;
  readonly windowsVerbatimArguments?: boolean;
  readonly maxBuffer?: number;
}

export interface HostExecFileResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class HostEnvironmentExecError extends Schema.TaggedError<
  HostEnvironmentExecError,
  { readonly brand: unique symbol }
>()("HostEnvironmentExecError", {
  command: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to execute host environment probe command '${this.command}'.`;
  }
}

export type HostExecFileRunner = (
  file: string,
  args: ReadonlyArray<string>,
  options: HostExecFileOptions,
) => Effect.Effect<HostExecFileResult, HostEnvironmentExecError>;

export interface HostEnvironmentSnapshot {
  readonly os: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  readonly shell: string;
  readonly runtimes: {
    readonly node: string;
    readonly python: string;
    readonly git: string;
    readonly rustc: string;
    readonly cargo: string;
  };
  readonly cli: {
    readonly vp: string;
    readonly pnpm: string;
    readonly npm: string;
  };
  readonly browsers: {
    readonly chrome: string;
    readonly msedge: string;
  };
}

export interface HostEnvironmentProbeOptions {
  readonly ttlMs?: number;
  readonly probeTimeoutMs?: number;
}

interface CacheEntry {
  readonly pathKey: string;
  readonly expiresAtMs: number;
  readonly snapshot: HostEnvironmentSnapshot;
}

const defaultHostExecFile: HostExecFileRunner = (file, args, options) =>
  Effect.callback<HostExecFileResult, HostEnvironmentExecError>((resume) => {
    let settled = false;
    let child: NodeChildProcess.ChildProcess | undefined;

    try {
      child = NodeChildProcess.execFile(
        file,
        [...args],
        {
          encoding: "utf8",
          env: options.env,
          shell: false,
          windowsHide: options.windowsHide ?? true,
          windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
          maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES,
        },
        (error, stdout, stderr) => {
          if (settled) return;
          settled = true;
          const out = typeof stdout === "string" ? stdout : "";
          const err = typeof stderr === "string" ? stderr : "";
          if (error === null) {
            resume(Effect.succeed({ exitCode: 0, stdout: out, stderr: err }));
            return;
          }
          const numericCode =
            typeof (error as NodeJS.ErrnoException & { readonly code?: unknown }).code === "number"
              ? ((error as { readonly code: number }).code satisfies number)
              : undefined;
          if (numericCode !== undefined) {
            resume(Effect.succeed({ exitCode: numericCode, stdout: out, stderr: err }));
            return;
          }
          resume(Effect.fail(new HostEnvironmentExecError({ command: file, cause: error })));
        },
      );
    } catch (error) {
      if (!settled) {
        settled = true;
        resume(Effect.fail(new HostEnvironmentExecError({ command: file, cause: error })));
      }
      return;
    }

    return Effect.sync(() => {
      settled = true;
      try {
        child?.kill();
      } catch {
        // Ignore cleanup failures after timeout or fiber interruption.
      }
    });
  });

export const HostEnvironmentExecFile = Context.Reference<HostExecFileRunner>(
  "ec/environment/HostEnvironmentExecFile",
  { defaultValue: () => defaultHostExecFile },
);

export class HostEnvironmentProbe extends Context.Service<
  HostEnvironmentProbe,
  {
    readonly getSnapshot: () => Effect.Effect<HostEnvironmentSnapshot>;
    readonly getFormattedXml: () => Effect.Effect<string>;
  }
>()("ec/environment/HostEnvironmentProbe") {}

function readEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  const upperKey = key.toUpperCase();
  for (const [candidateKey, value] of Object.entries(env)) {
    if (candidateKey.toUpperCase() === upperKey && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function firstNonEmptyLine(result: HostExecFileResult): string {
  for (const stream of [result.stdout, result.stderr]) {
    for (const line of stream.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return "";
}

function extractSemver(result: HostExecFileResult): string | undefined {
  if (result.exitCode !== 0) return undefined;
  const line = firstNonEmptyLine(result);
  return SEMVER_RE.exec(line)?.[1];
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function sanitizeXmlField(value: string): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, " ")
    .replaceAll("<", "")
    .replaceAll(">", "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : "absent";
}

const resolveComSpecExecutable = Effect.fn("HostEnvironmentProbe.resolveComSpecExecutable")(
  function* (env: NodeJS.ProcessEnv, fileSystem: FileSystem.FileSystem): Effect.fn.Return<string> {
    const comSpec = readEnvValue(env, "ComSpec")?.trim();
    if (comSpec && comSpec.length > 0) {
      return comSpec;
    }
    const systemRoot = readEnvValue(env, "SystemRoot")?.trim();
    if (systemRoot && systemRoot.length > 0) {
      const candidate = NodePath.win32.join(systemRoot, "System32", "cmd.exe");
      const exists = yield* isRegularFile(fileSystem, candidate);
      if (exists) return candidate;
    }
    return "cmd.exe";
  },
);

function isRegularFile(
  fileSystem: FileSystem.FileSystem,
  targetPath: string,
): Effect.Effect<boolean> {
  return fileSystem.stat(targetPath).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
}

const runProbeCommand = Effect.fn("HostEnvironmentProbe.runProbeCommand")(function* (
  execFile: HostExecFileRunner,
  file: string,
  args: ReadonlyArray<string>,
  options: HostExecFileOptions,
  timeoutMs: number,
): Effect.fn.Return<Option.Option<HostExecFileResult>> {
  return yield* execFile(file, args, {
    ...options,
    windowsHide: options.windowsHide ?? true,
    maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES,
  }).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.orElseSucceed(() => Option.none<HostExecFileResult>()),
  );
});

/** @internal Exported for tests. */
export function buildWindowsComSpecCommand(
  executablePath: string,
  args: ReadonlyArray<string>,
): Option.Option<string> {
  if (
    executablePath.length === 0 ||
    UNSAFE_COMSPEC_EXECUTABLE_RE.test(executablePath) ||
    args.some((arg) => arg.length === 0 || UNSAFE_COMSPEC_ARG_RE.test(arg))
  ) {
    return Option.none();
  }
  const joinedArgs = args.join(" ");
  return Option.some(
    joinedArgs.length > 0 ? `""${executablePath}" ${joinedArgs}"` : `""${executablePath}""`,
  );
}

const runWindowsExecutable = Effect.fn("HostEnvironmentProbe.runWindowsExecutable")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly execFile: HostExecFileRunner;
    readonly executablePath: string;
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  }): Effect.fn.Return<Option.Option<HostExecFileResult>> {
    const ext = NodePath.win32.extname(input.executablePath).toLowerCase();
    if (ext === ".cmd" || ext === ".bat") {
      const shimContent = yield* input.fileSystem
        .readFileString(input.executablePath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (shimContent !== undefined) {
        let directExecutable: string | undefined;
        npmShimExecutable(
          input.executablePath,
          () => shimContent,
          (candidate) => {
            directExecutable = candidate;
            return true;
          },
        );
        if (
          directExecutable !== undefined &&
          (yield* isRegularFile(input.fileSystem, directExecutable))
        ) {
          return yield* runProbeCommand(
            input.execFile,
            directExecutable,
            input.args,
            { env: input.env, windowsHide: true },
            input.timeoutMs,
          );
        }
      }

      const verbatimCommand = buildWindowsComSpecCommand(input.executablePath, input.args);
      if (Option.isNone(verbatimCommand)) {
        return Option.none();
      }

      const comSpec = yield* resolveComSpecExecutable(input.env, input.fileSystem);
      return yield* runProbeCommand(
        input.execFile,
        comSpec,
        ["/d", "/s", "/c", verbatimCommand.value],
        {
          env: input.env,
          windowsHide: true,
          windowsVerbatimArguments: true,
        },
        input.timeoutMs,
      );
    }

    return yield* runProbeCommand(
      input.execFile,
      input.executablePath,
      input.args,
      { env: input.env, windowsHide: true },
      input.timeoutMs,
    );
  },
);

const resolvePathCommand = Effect.fn("HostEnvironmentProbe.resolvePathCommand")(function* (input: {
  readonly command: string;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathService: Path.Path;
}): Effect.fn.Return<string | null> {
  return yield* resolveCommandPath(input.command, { env: input.env }).pipe(
    Effect.provideService(HostProcess.Platform, input.platform),
    Effect.provideService(FileSystem.FileSystem, input.fileSystem),
    Effect.provideService(Path.Path, input.pathService),
  );
});

const resolveAllPathCommands = Effect.fn("HostEnvironmentProbe.resolveAllPathCommands")(
  function* (input: {
    readonly command: string;
    readonly platform: NodeJS.Platform;
    readonly env: NodeJS.ProcessEnv;
    readonly fileSystem: FileSystem.FileSystem;
    readonly pathService: Path.Path;
  }): Effect.fn.Return<ReadonlyArray<string>> {
    return yield* resolveCommandPaths(input.command, {
      env: input.env,
      until: () => false,
    }).pipe(
      Effect.provideService(HostProcess.Platform, input.platform),
      Effect.provideService(FileSystem.FileSystem, input.fileSystem),
      Effect.provideService(Path.Path, input.pathService),
    );
  },
);

const probeWindowsShell = Effect.fn("HostEnvironmentProbe.probeWindowsShell")(function* (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly execFile: HostExecFileRunner;
  readonly timeoutMs: number;
}): Effect.fn.Return<string> {
  const pwshPath = yield* resolvePathCommand({
    command: "pwsh",
    platform: "win32",
    env: input.env,
    fileSystem: input.fileSystem,
    pathService: input.pathService,
  });
  if (pwshPath !== null) {
    const result = yield* runWindowsExecutable({
      fileSystem: input.fileSystem,
      execFile: input.execFile,
      executablePath: pwshPath,
      args: ["--version"],
      env: input.env,
      timeoutMs: input.timeoutMs,
    });
    if (Option.isSome(result)) {
      const version = extractSemver(result.value);
      if (version !== undefined) return `pwsh ${version}`;
    }
  }

  let psPath = yield* resolvePathCommand({
    command: "powershell.exe",
    platform: "win32",
    env: input.env,
    fileSystem: input.fileSystem,
    pathService: input.pathService,
  });
  if (psPath === null) {
    const systemRoot = readEnvValue(input.env, "SystemRoot")?.trim();
    if (systemRoot && systemRoot.length > 0) {
      const candidate = NodePath.win32.join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      if (yield* isRegularFile(input.fileSystem, candidate)) {
        psPath = candidate;
      }
    }
  }

  if (psPath !== null) {
    const psResult = yield* runWindowsExecutable({
      fileSystem: input.fileSystem,
      execFile: input.execFile,
      executablePath: psPath,
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$PSVersionTable.PSVersion.ToString()",
      ],
      env: input.env,
      timeoutMs: input.timeoutMs,
    });
    if (Option.isSome(psResult) && psResult.value.exitCode === 0) {
      const match = PS_VERSION_RE.exec(firstNonEmptyLine(psResult.value));
      if (match !== null) {
        const major = Number(match[1]);
        const minor = match[2];
        const patch = match[3];
        if (major < 7) {
          return `powershell ${major}.${minor} (no '&&')`;
        }
        return `powershell ${major}.${minor}${patch !== undefined ? `.${patch}` : ""}`;
      }
    }
  }

  const comSpec = readEnvValue(input.env, "ComSpec")?.trim();
  if (comSpec && comSpec.length > 0 && (yield* isRegularFile(input.fileSystem, comSpec))) {
    return "cmd";
  }
  const systemRoot = readEnvValue(input.env, "SystemRoot")?.trim();
  if (systemRoot && systemRoot.length > 0) {
    const systemCmd = NodePath.win32.join(systemRoot, "System32", "cmd.exe");
    if (yield* isRegularFile(input.fileSystem, systemCmd)) {
      return "cmd";
    }
  }
  const cmdOnPath = yield* resolvePathCommand({
    command: "cmd.exe",
    platform: "win32",
    env: input.env,
    fileSystem: input.fileSystem,
    pathService: input.pathService,
  });
  return cmdOnPath !== null ? "cmd" : "absent";
});

const probePosixShell = Effect.fn("HostEnvironmentProbe.probePosixShell")(function* (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly execFile: HostExecFileRunner;
  readonly timeoutMs: number;
}): Effect.fn.Return<string> {
  const envShell = readEnvValue(input.env, "SHELL")?.trim();
  const rawCandidates = [
    ...(envShell && envShell.length > 0 ? [envShell] : []),
    "/bin/zsh",
    "/usr/bin/zsh",
    "zsh",
    "/bin/bash",
    "/usr/bin/bash",
    "bash",
    "/bin/sh",
    "sh",
  ];
  const candidates = Array.from(new Set(rawCandidates));

  for (const candidate of candidates) {
    if (NON_INTERACTIVE_POSIX_SHELLS.has(NodePath.posix.basename(candidate).toLowerCase())) {
      continue;
    }
    const resolved = candidate.includes("/")
      ? (yield* isRegularFile(input.fileSystem, candidate))
        ? candidate
        : null
      : yield* resolvePathCommand({
          command: candidate,
          platform: input.platform,
          env: input.env,
          fileSystem: input.fileSystem,
          pathService: input.pathService,
        });
    if (resolved === null) continue;

    const baseName = NodePath.posix.basename(resolved);
    if (NON_INTERACTIVE_POSIX_SHELLS.has(baseName.toLowerCase())) continue;
    if (baseName === "sh" || baseName === "dash" || baseName === "ash") {
      return baseName;
    }

    const result = yield* runProbeCommand(
      input.execFile,
      resolved,
      ["--version"],
      { env: input.env },
      input.timeoutMs,
    );
    if (Option.isSome(result)) {
      const version = extractSemver(result.value);
      if (version !== undefined) return `${baseName} ${version}`;
    }
    return baseName;
  }

  return "absent";
});

const probePython = Effect.fn("HostEnvironmentProbe.probePython")(function* (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly execFile: HostExecFileRunner;
  readonly timeoutMs: number;
}): Effect.fn.Return<string> {
  if (input.platform === "win32") {
    const [pythonMatches, python3Matches] = yield* Effect.all(
      [
        resolveAllPathCommands({
          command: "python",
          platform: "win32",
          env: input.env,
          fileSystem: input.fileSystem,
          pathService: input.pathService,
        }),
        resolveAllPathCommands({
          command: "python3",
          platform: "win32",
          env: input.env,
          fileSystem: input.fileSystem,
          pathService: input.pathService,
        }),
      ],
      { concurrency: "unbounded" },
    );

    const uniqueMatches: Array<string> = [];
    const seen = new Set<string>();
    for (const candidate of [...pythonMatches, ...python3Matches]) {
      const lower = candidate.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      uniqueMatches.push(candidate);
    }

    const nonStoreCandidates = uniqueMatches.filter(
      (candidate) => !WINDOWS_APPS_PYTHON_RE.test(candidate),
    );
    const storeCandidates = uniqueMatches.filter((candidate) =>
      WINDOWS_APPS_PYTHON_RE.test(candidate),
    );
    const candidatesToProbe = nonStoreCandidates.length > 0 ? nonStoreCandidates : storeCandidates;

    for (const candidate of candidatesToProbe) {
      const result = yield* runWindowsExecutable({
        fileSystem: input.fileSystem,
        execFile: input.execFile,
        executablePath: candidate,
        args: ["--version"],
        env: input.env,
        timeoutMs: input.timeoutMs,
      });
      if (Option.isSome(result) && result.value.exitCode === 0) {
        const match = PYTHON_VERSION_RE.exec(firstNonEmptyLine(result.value));
        if (match?.[1] !== undefined) return match[1];
      }
    }
    return "absent";
  }

  for (const candidate of ["python3", "python"]) {
    const result = yield* runProbeCommand(
      input.execFile,
      candidate,
      ["--version"],
      { env: input.env },
      input.timeoutMs,
    );
    if (Option.isSome(result) && result.value.exitCode === 0) {
      const match = PYTHON_VERSION_RE.exec(firstNonEmptyLine(result.value));
      if (match?.[1] !== undefined) return match[1];
    }
  }
  return "absent";
});

const probeToolVersion = Effect.fn("HostEnvironmentProbe.probeToolVersion")(function* (input: {
  readonly command: string;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly execFile: HostExecFileRunner;
  readonly timeoutMs: number;
}): Effect.fn.Return<string> {
  if (input.platform === "win32") {
    const resolved = yield* resolvePathCommand({
      command: input.command,
      platform: "win32",
      env: input.env,
      fileSystem: input.fileSystem,
      pathService: input.pathService,
    });
    if (resolved === null) return "absent";
    const result = yield* runWindowsExecutable({
      fileSystem: input.fileSystem,
      execFile: input.execFile,
      executablePath: resolved,
      args: ["--version"],
      env: input.env,
      timeoutMs: input.timeoutMs,
    });
    return Option.isSome(result) ? (extractSemver(result.value) ?? "absent") : "absent";
  }

  const result = yield* runProbeCommand(
    input.execFile,
    input.command,
    ["--version"],
    { env: input.env },
    input.timeoutMs,
  );
  return Option.isSome(result) ? (extractSemver(result.value) ?? "absent") : "absent";
});

const probeBrowserPath = Effect.fn("HostEnvironmentProbe.probeBrowserPath")(function* (input: {
  readonly browser: "chrome" | "msedge";
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathService: Path.Path;
}): Effect.fn.Return<string> {
  const staticCandidates: Array<string> = [];
  const pathCommands: Array<string> = [];

  if (input.platform === "win32") {
    const programFiles = readEnvValue(input.env, "ProgramFiles")?.trim();
    const programFilesX86 = readEnvValue(input.env, "ProgramFiles(x86)")?.trim();
    const localAppData =
      readEnvValue(input.env, "LOCALAPPDATA")?.trim() ||
      NodePath.win32.join(input.homeDir, "AppData", "Local");
    if (input.browser === "chrome") {
      for (const root of [programFiles, programFilesX86, localAppData]) {
        if (root && root.length > 0) {
          staticCandidates.push(
            NodePath.win32.join(root, "Google", "Chrome", "Application", "chrome.exe"),
          );
        }
      }
      pathCommands.push("chrome");
    } else {
      for (const root of [programFilesX86, programFiles, localAppData]) {
        if (root && root.length > 0) {
          staticCandidates.push(
            NodePath.win32.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
          );
        }
      }
      pathCommands.push("msedge");
    }
  } else if (input.platform === "darwin") {
    if (input.browser === "chrome") {
      staticCandidates.push(
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        NodePath.posix.join(
          input.homeDir,
          "Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ),
      );
      pathCommands.push("google-chrome", "chromium");
    } else {
      staticCandidates.push(
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        NodePath.posix.join(
          input.homeDir,
          "Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ),
      );
      pathCommands.push("microsoft-edge");
    }
  } else if (input.browser === "chrome") {
    staticCandidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    );
    pathCommands.push("google-chrome", "google-chrome-stable", "chromium", "chromium-browser");
  } else {
    staticCandidates.push("/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable");
    pathCommands.push("microsoft-edge", "microsoft-edge-stable");
  }

  for (const candidate of staticCandidates) {
    if (yield* isRegularFile(input.fileSystem, candidate)) {
      return candidate;
    }
  }

  for (const command of pathCommands) {
    const resolved = yield* resolvePathCommand({
      command,
      platform: input.platform,
      env: input.env,
      fileSystem: input.fileSystem,
      pathService: input.pathService,
    });
    if (resolved !== null) return resolved;
  }

  return "absent";
});

export function formatHostEnvironmentXml(snapshot: HostEnvironmentSnapshot): string {
  const osAttr = escapeXmlAttribute(snapshot.os);
  const archAttr = escapeXmlAttribute(snapshot.arch);
  const line1 = `<host_environment os="${osAttr}" arch="${archAttr}">`;
  const line2 =
    `shell: ${sanitizeXmlField(snapshot.shell)} | ` +
    `node: ${sanitizeXmlField(snapshot.runtimes.node)} | ` +
    `python: ${sanitizeXmlField(snapshot.runtimes.python)} | ` +
    `git: ${sanitizeXmlField(snapshot.runtimes.git)} | ` +
    `rustc: ${sanitizeXmlField(snapshot.runtimes.rustc)} | ` +
    `cargo: ${sanitizeXmlField(snapshot.runtimes.cargo)}`;
  const line3 =
    `cli: vp: ${sanitizeXmlField(snapshot.cli.vp)} | ` +
    `pnpm: ${sanitizeXmlField(snapshot.cli.pnpm)} | ` +
    `npm: ${sanitizeXmlField(snapshot.cli.npm)}`;
  const line4 =
    `browsers: chrome: ${sanitizeXmlField(snapshot.browsers.chrome)} | ` +
    `msedge: ${sanitizeXmlField(snapshot.browsers.msedge)}`;
  const line5 = "</host_environment>";
  return `${line1}\n${line2}\n${line3}\n${line4}\n${line5}`;
}

export function hasHostEnvironmentTag(text: string): boolean {
  return HOST_ENVIRONMENT_TAG_RE.test(text);
}

export const makeHostEnvironmentProbe = Effect.fn("HostEnvironmentProbe.make")(function* (
  options: HostEnvironmentProbeOptions = {},
) {
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const makeEnv = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const execFile = yield* HostEnvironmentExecFile;

  const cacheRef = yield* Ref.make<CacheEntry | null>(null);
  const singleFlightLock = yield* Semaphore.make(1);

  const probeSnapshot = Effect.fn("HostEnvironmentProbe.probeSnapshot")(function* (
    env: NodeJS.ProcessEnv,
  ) {
    const [shell, node, python, git, rustc, cargo, vp, pnpm, npm, chrome, msedge] =
      yield* Effect.all(
        [
          platform === "win32"
            ? probeWindowsShell({
                env,
                fileSystem,
                pathService,
                execFile,
                timeoutMs: probeTimeoutMs,
              })
            : probePosixShell({
                platform,
                env,
                fileSystem,
                pathService,
                execFile,
                timeoutMs: probeTimeoutMs,
              }),
          probeToolVersion({
            command: "node",
            platform,
            env,
            fileSystem,
            pathService,
            execFile,
            timeoutMs: probeTimeoutMs,
          }),
          probePython({
            platform,
            env,
            fileSystem,
            pathService,
            execFile,
            timeoutMs: probeTimeoutMs,
          }),
          probeToolVersion({
            command: "git",
            platform,
            env,
            fileSystem,
            pathService,
            execFile,
            timeoutMs: probeTimeoutMs,
          }),
          probeToolVersion({
            command: "rustc",
            platform,
            env,
            fileSystem,
            pathService,
            execFile,
            timeoutMs: probeTimeoutMs,
          }),
          probeToolVersion({
            command: "cargo",
            platform,
            env,
            fileSystem,
            pathService,
            execFile,
            timeoutMs: probeTimeoutMs,
          }),
          probeToolVersion({
            command: "vp",
            platform,
            env,
            fileSystem,
            pathService,
            execFile,
            timeoutMs: probeTimeoutMs,
          }),
          probeToolVersion({
            command: "pnpm",
            platform,
            env,
            fileSystem,
            pathService,
            execFile,
            timeoutMs: probeTimeoutMs,
          }),
          probeToolVersion({
            command: "npm",
            platform,
            env,
            fileSystem,
            pathService,
            execFile,
            timeoutMs: probeTimeoutMs,
          }),
          probeBrowserPath({
            browser: "chrome",
            platform,
            env,
            homeDir,
            fileSystem,
            pathService,
          }),
          probeBrowserPath({
            browser: "msedge",
            platform,
            env,
            homeDir,
            fileSystem,
            pathService,
          }),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.provideService(CommandResolutionCache, new Map()));

    return {
      os: platform,
      arch,
      shell,
      runtimes: { node, python, git, rustc, cargo },
      cli: { vp, pnpm, npm },
      browsers: { chrome, msedge },
    } satisfies HostEnvironmentSnapshot;
  });

  const getSnapshot = Effect.fn("HostEnvironmentProbe.getSnapshot")(function* () {
    const callEnv = yield* HostProcess.Environment;
    const env = callEnv !== DEFAULT_HOST_ENV ? callEnv : makeEnv;

    const pathKey = readEnvValue(env, "PATH") ?? "";
    const nowMs = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(cacheRef);
    if (cached !== null && cached.pathKey === pathKey && nowMs < cached.expiresAtMs) {
      return cached.snapshot;
    }

    return yield* Effect.gen(function* () {
      const innerNowMs = yield* Clock.currentTimeMillis;
      const innerCached = yield* Ref.get(cacheRef);
      if (
        innerCached !== null &&
        innerCached.pathKey === pathKey &&
        innerNowMs < innerCached.expiresAtMs
      ) {
        return innerCached.snapshot;
      }

      const snapshot = yield* probeSnapshot(env);
      const completedNowMs = yield* Clock.currentTimeMillis;
      yield* Ref.set(cacheRef, {
        pathKey,
        expiresAtMs: completedNowMs + ttlMs,
        snapshot,
      });
      return snapshot;
    }).pipe(singleFlightLock.withPermits(1));
  });

  const getFormattedXml = Effect.fn("HostEnvironmentProbe.getFormattedXml")(function* () {
    const snapshot = yield* getSnapshot();
    return formatHostEnvironmentXml(snapshot);
  });

  return HostEnvironmentProbe.of({
    getSnapshot,
    getFormattedXml,
  });
});

export const layer = Layer.effect(HostEnvironmentProbe, makeHostEnvironmentProbe());
