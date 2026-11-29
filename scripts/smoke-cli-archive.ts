#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Digest from "effect/crypto/Digest";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as NetService from "@egresscode/shared/Net";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { windowsSystemTar } from "./lib/windows-tar.ts";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

export class CliArchiveSmokeError extends Schema.TaggedError<CliArchiveSmokeError>()(
  "CliArchiveSmokeError",
  { step: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `CLI archive smoke test failed while ${this.step}: ${this.detail}`;
  }
}

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const runExecutable = Effect.fn("runExecutable")(function* (
  executable: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(executable, args, {
      cwd,
      // Isolate system Node and inherited launcher context from the archive smoke check.
      env: { PATH: "", HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd },
      extendEnv: false,
    }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode };
});

// The local ACP peer receives a real thread credential from the packaged server.
// It drives the shipped MCP client, and only the tool results leave the peer.
const publisherPeer = String.raw`
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [receipt, executable, ...prefix] = process.argv.slice(2);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === "initialize") {
    result = { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
  } else if (method === "session/new") {
    result = { sessionId: "publisher-smoke", models: { currentModelId: "default", availableModels: [{ modelId: "default", name: "Default" }] } };
  } else if (method === "session/prompt") {
    try {
      const results = ["created.txt", "empty.txt", "existing.txt"].map(path => {
        const input = JSON.stringify({ path, old: "", new: "packaged λ\r\n" });
        const env = { ...process.env, PATH: "", ...(prefix.length ? { ELECTRON_RUN_AS_NODE: "1" } : {}) };
        return JSON.parse(execFileSync(executable, [...prefix, "acp-mcp-call", "ec_ws_replace", "-"], {
          input, env, encoding: "utf8", windowsHide: true, timeout: 15000,
        }));
      });
      writeFileSync(receipt, JSON.stringify(results));
    } catch (error) {
      writeFileSync(receipt, JSON.stringify({ error: error.message }));
    }
    result = { stopReason: "end_turn" };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
`;

export const windowsExecutableArchitecture = Effect.fn("windowsExecutableArchitecture")(function* (
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const handle = yield* fs.open(file);
  const dos = Buffer.alloc(64);
  const pe = Buffer.alloc(6);
  if (
    (yield* handle.read(dos)) === dos.length &&
    dos.toString("ascii", 0, 2) === "MZ" &&
    (yield* handle.read(pe, { position: BigInt(dos.readUInt32LE(0x3c)) })) === pe.length &&
    pe.toString("ascii", 0, 4) === "PE\0\0"
  ) {
    const machine = pe.readUInt16LE(4);
    if (machine === 0xaa64) return "arm64";
    if (machine === 0x8664) return "x64";
  }
  return yield* new CliArchiveSmokeError({
    step: "reading Windows executable architecture",
    detail: file,
  });
}, Effect.scoped);

const windowsArchitectures = ["x64", "arm64"] as const;
type WindowsArchitecture = (typeof windowsArchitectures)[number];

export const checkWindowsPackageArchitecture = Effect.fn("checkWindowsPackageArchitecture")(
  function* (executable: string, publisher: string, expected: WindowsArchitecture) {
    for (const file of [executable, publisher]) {
      const actual = yield* windowsExecutableArchitecture(file);
      if (actual !== expected) {
        return yield* new CliArchiveSmokeError({
          step: "checking packaged workspace publisher",
          detail: `Wrong PE architecture for ${file}: expected ${expected}, found ${actual}`,
        });
      }
    }
  },
);

const smokeWindowsPublisher = Effect.fn("smokeWindowsPublisher")(function* (
  executable: string,
  desktop: boolean,
  architecture: WindowsArchitecture,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "ec-publisher-smoke-" });
  const home = path.join(scratch, "home");
  const cwd = path.join(scratch, "workspace");
  const state = path.join(home, "userdata");
  const resources = desktop
    ? path.join(path.dirname(executable), "resources")
    : path.dirname(executable);
  const prefix = desktop ? [path.join(resources, "server.asar/apps/server/dist/bin.mjs")] : [];
  const binary = path.join(resources, "workspace-publisher/ec-workspace-publisher.exe");
  yield* checkWindowsPackageArchitecture(executable, binary, architecture);
  const bytes = Buffer.from(yield* fs.readFile(binary));
  const digest = yield* Digest.Digest;
  const sha256 = Buffer.from(yield* digest.digest(Digest.sha256, bytes)).toString("hex");
  const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
  const fail = (detail: string) =>
    new CliArchiveSmokeError({ step: "checking packaged workspace publisher", detail });
  yield* fs.makeDirectory(state, { recursive: true });
  yield* fs.makeDirectory(cwd);
  yield* Effect.log(
    yield* encodeJson({
      phase: "workspace-publisher-fixture",
      executable,
      cwd,
      canonicalCwd: yield* fs.realPath(cwd),
    }),
  );
  const peer = path.join(scratch, "peer.mjs");
  const receipt = path.join(scratch, "receipt.json");
  yield* fs.writeFileString(peer, publisherPeer);
  const disabled = Object.fromEntries(
    [
      "codex",
      "claudeAgent",
      "cursor",
      "grok",
      "opencode",
      "antigravity",
      "kiro",
      "pi",
      "muse",
      "fx",
    ].map((driver) => [driver, { driver, enabled: false }]),
  );
  yield* fs.writeFileString(
    path.join(state, "settings.json"),
    yield* encodeJson({
      defaultRuntimeMode: "full-access",
      providerInstances: {
        ...disabled,
        smoke: {
          driver: "acpRegistry",
          enabled: true,
          config: {
            source: "local",
            commandPath: yield* HostProcess.ExecutablePath,
            commandArgs: [peer, receipt, executable, ...prefix],
          },
        },
      },
    }),
  );
  yield* fs.writeFileString(path.join(cwd, "empty.txt"), "");
  yield* fs.writeFileString(path.join(cwd, "existing.txt"), "keep\r\n");
  const env = {
    PATH: "",
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "Roaming"),
    LOCALAPPDATA: path.join(home, "Local"),
    TEMP: scratch,
    TMP: scratch,
    SystemRoot: (yield* HostProcess.Environment).SystemRoot,
    ECCODE_HOME: home,
    ECCODE_TELEMETRY_ENABLED: "false",
    ...(desktop ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  };
  const net = yield* NetService.NetService;
  const port = yield* net.findAvailablePort(47700);
  const command = (args: string[]) =>
    ChildProcess.make(executable, [...prefix, ...args], { cwd, env, extendEnv: false });
  if (desktop) {
    yield* spawner.string(command(["project", "add", cwd]));
  }
  const server = yield* spawner.spawn(
    desktop
      ? ChildProcess.make(executable, [`--user-data-dir=${path.join(home, "electron")}`], {
          cwd,
          extendEnv: false,
          env: {
            ...env,
            ELECTRON_RUN_AS_NODE: undefined,
            ECCODE_PORT: String(port),
            ECCODE_DISABLE_AUTO_UPDATE: "true",
          },
        })
      : command([
          "start",
          "--auto-bootstrap-project-from-cwd",
          "--no-browser",
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
        ]),
  );
  const runtimeState = path.join(state, "server-runtime.json");
  yield* fs
    .stat(runtimeState)
    .pipe(Effect.retry({ times: 120, schedule: Schedule.spaced("250 millis") }));
  const client = yield* spawner.spawn(
    command([
      "thread",
      "start",
      "--provider",
      "smoke",
      "--model",
      "default",
      "--wait",
      "--json",
      cwd,
      "Verify packaged publication",
    ]),
  );
  const [out, err, code] = yield* Effect.all(
    [collect(client.stdout), collect(client.stderr), client.exitCode],
    { concurrency: "unbounded" },
  ).pipe(Effect.timeout("75 seconds"));
  if (Number(code) !== 0) return yield* fail(`thread start failed: ${out}${err}`);
  const rawReceipt = yield* fs.readFileString(receipt);
  const decodeReceipt = Schema.decodeEffect(
    Schema.fromJsonString(
      Schema.Array(
        Schema.Struct({
          isError: Schema.Boolean,
          content: Schema.Array(
            Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
          ),
        }),
      ),
    ),
  );
  const result = yield* decodeReceipt(rawReceipt).pipe(Effect.mapError(() => fail(rawReceipt)));
  const [created, empty, nonempty] = result;
  if (
    result.length !== 3 ||
    created?.isError !== false ||
    empty?.isError !== true ||
    nonempty?.isError !== true ||
    empty.content[0]?.text !==
      "invalid_request: Target file already exists and is empty; empty 'old' creates missing files only." ||
    nonempty.content[0]?.text !==
      "invalid_request: Target file already exists and is non-empty; provide a non-empty 'old' block to edit existing content."
  ) {
    return yield* fail(rawReceipt);
  }
  const expected = ["packaged λ\r\n", "", "keep\r\n"];
  const observed = [];
  for (const [index, file] of ["created.txt", "empty.txt", "existing.txt"].entries()) {
    const actual = Buffer.from(yield* fs.readFile(path.join(cwd, file)));
    if (!actual.equals(Buffer.from(expected[index]!)))
      return yield* fail(`Unexpected bytes in ${file}`);
    observed.push({ file, hex: actual.toString("hex") });
  }
  yield* Effect.log(
    yield* encodeJson({ executable, binary, architecture, sha256, cwd, result, observed }),
  );
  yield* server.kill();
});

const smokeCliArchive = Effect.fn("smokeCliArchive")(function* (input: {
  readonly archive: string;
  readonly expectVersion: string;
  readonly expectArch: Option.Option<WindowsArchitecture>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scratch = yield* fs.makeTempDirectory({ prefix: "ec-cli-smoke-" });
  // Windows can briefly retain executable locks; cleanup retries but must not fail a successful smoke check.
  yield* Effect.addFinalizer(() =>
    fs.remove(scratch, { recursive: true }).pipe(
      Effect.retry({ times: 10, schedule: Schedule.spaced("500 millis") }),
      Effect.catch((error) =>
        Effect.logWarning(`[cli-smoke] could not remove ${scratch}: ${error.message}`),
      ),
    ),
  );

  // Windows bsdtar reads zip; Git Bash's GNU tar does not.
  const tar = platform === "win32" ? windowsSystemTar() : "tar";
  const extract = yield* spawner
    .spawn(ChildProcess.make(tar, ["-xf", input.archive, "-C", scratch]))
    .pipe(Effect.flatMap((child) => child.exitCode));
  if (Number(extract) !== 0) {
    return yield* new CliArchiveSmokeError({
      step: "extracting the archive",
      detail: `tar exited with ${String(extract)}`,
    });
  }
  const [root] = yield* fs.readDirectory(scratch);
  if (root === undefined) {
    return yield* new CliArchiveSmokeError({
      step: "extracting the archive",
      detail: "the archive was empty",
    });
  }
  const contentDir = path.join(scratch, root);
  const executable = path.join(contentDir, platform === "win32" ? "ec.exe" : "ec");
  const bundledLibatomic = path.join(contentDir, "lib/libatomic.so.1");
  for (const required of [
    executable,
    path.join(contentDir, "client/index.html"),
    ...(platform === "linux" ? [bundledLibatomic, `${bundledLibatomic}.LICENSE`] : []),
  ]) {
    if (!(yield* fs.exists(required))) {
      return yield* new CliArchiveSmokeError({
        step: "checking the archive layout",
        detail: `missing ${path.relative(contentDir, required)}`,
      });
    }
  }

  // The runner has libatomic installed; fresh Ubuntu servers do not.
  if (platform === "linux") {
    const ldd = yield* spawner.string(ChildProcess.make("ldd", [executable]));
    // Older glibc prints the path as given, newer prints it resolved; compare both resolved.
    const loaded = /libatomic\.so\.1 => (\/.*) \(0x[0-9a-f]+\)/.exec(ldd)?.[1];
    if (
      loaded === undefined ||
      (yield* fs.realPath(loaded)) !== (yield* fs.realPath(bundledLibatomic))
    ) {
      return yield* new CliArchiveSmokeError({
        step: "checking that ec loads the bundled libatomic",
        detail: ldd,
      });
    }
  }

  if (platform === "win32") {
    if (Option.isNone(input.expectArch)) {
      return yield* new CliArchiveSmokeError({
        step: "checking packaged workspace publisher",
        detail: "--expect-arch is required for Windows archives",
      });
    }
    yield* smokeWindowsPublisher(executable, false, input.expectArch.value).pipe(Effect.scoped);
  }
  const runtimeCwd = platform === "win32" ? scratch : contentDir;
  const version = yield* runExecutable(executable, ["--version"], runtimeCwd);
  if (version.exitCode !== 0 || !version.stdout.includes(input.expectVersion)) {
    return yield* new CliArchiveSmokeError({
      step: "running --version",
      detail: `exit ${String(version.exitCode)}\n${version.stdout}${version.stderr}`,
    });
  }

  // The service launcher loads outside the embedded CLI; without ECCODE_HOME it exits right away.
  const launcher = yield* runExecutable(executable, ["__service-launcher"], runtimeCwd);
  if (launcher.exitCode !== 1 || !launcher.stderr.includes("ECCODE_HOME is required")) {
    return yield* new CliArchiveSmokeError({
      step: "running __service-launcher",
      detail: `exit ${String(launcher.exitCode)}\n${launcher.stdout}${launcher.stderr}`,
    });
  }

  const net = yield* NetService.NetService;
  const port = yield* net.findAvailablePort(47700);
  const home = path.join(scratch, "home");
  const server = yield* spawner.spawn(
    ChildProcess.make(
      executable,
      ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser"],
      {
        cwd: runtimeCwd,
        env: {
          PATH: "",
          HOME: home,
          USERPROFILE: home,
          TMPDIR: scratch,
          TEMP: scratch,
          ECCODE_HOME: home,
          // The archive has a release channel built in, so its events would
          // look like a real new install.
          ECCODE_TELEMETRY_ENABLED: "false",
        },
        extendEnv: false,
      },
    ),
  );
  const output = yield* Effect.forkScoped(
    Effect.all([collect(server.stdout), collect(server.stderr)]),
  );
  const httpClient = yield* HttpClient.HttpClient;
  // Probes can hang during server initialization; bound each request as SSH readiness does.
  const probe = httpClient.execute(HttpClientRequest.get(`http://127.0.0.1:${String(port)}/`)).pipe(
    Effect.map((response) => response.status === 200),
    Effect.timeout(Duration.seconds(2)),
    Effect.orElseSucceed(() => false),
  );
  const pollUntilReady = Effect.gen(function* () {
    while (!(yield* probe)) {
      yield* Effect.sleep(Duration.millis(250));
    }
    return true;
  });
  const ready = yield* pollUntilReady.pipe(
    Effect.timeout(Duration.seconds(30)),
    Effect.orElseSucceed(() => false),
  );
  yield* server.kill({ killSignal: "SIGTERM" }).pipe(Effect.ignore);
  yield* server.exitCode.pipe(Effect.timeout(Duration.seconds(10)), Effect.ignore);
  const [stdout, stderr] = yield* Fiber.join(output).pipe(
    Effect.timeout(Duration.seconds(5)),
    Effect.orElseSucceed(() => ["", ""] as const),
  );
  if (!ready) {
    return yield* new CliArchiveSmokeError({
      step: "serving from the extracted archive",
      detail: `no 200 from / within 30s\n${stdout}${stderr}`,
    });
  }
  yield* Effect.log(
    `[cli-smoke] ${root}: --version and __service-launcher passed, and serve answered on ${String(port)}.`,
  );
});

const command = Command.make(
  "smoke-cli-archive",
  {
    archive: Flag.String("archive"),
    expectVersion: Flag.String("expect-version"),
    expectArch: Flag.Literals("expect-arch", windowsArchitectures).pipe(Flag.optional),
  },
  (input) => smokeCliArchive(input).pipe(Effect.scoped),
).pipe(
  Command.withDescription("Extract a CLI archive and run its executable."),
  Command.withSubcommands([
    Command.make(
      "desktop-workspace",
      {
        executable: Flag.String("executable"),
        expectArch: Flag.Literals("expect-arch", windowsArchitectures),
      },
      ({ executable, expectArch }) =>
        smokeWindowsPublisher(executable, true, expectArch).pipe(Effect.scoped),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Logger.layer([Logger.consolePretty()]),
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
      ),
    ),
    NodeRuntime.runMain,
  );
}
