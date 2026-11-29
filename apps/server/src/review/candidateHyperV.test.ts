// @effect-diagnostics nodeBuiltinImport:off -- Verifies byte identity against independent native hashes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  type CandidateHyperVAuthorization,
  type CandidateHyperVHost,
  candidateHyperVMediaDigest,
  commandTimeoutFromHost,
  recoverHyperVRun,
  runHyperVHostCheck,
  verifyCandidateArtifact,
  withHyperVCandidateRunner,
} from "./candidateHyperV.ts";

const manifest = Buffer.from("{}");
const profile = { digest: "a".repeat(64), manifest };
const candidateGuestRoot = "C:\\EcSealed\\candidate";
const verifier = { guestRoot: "C:\\EcSealed\\verifier", files: [] };
const toolchain = { guestRoot: "C:\\EcSealed\\toolchain", files: [] };
const auth: CandidateHyperVAuthorization = {
  teamId: "authorized-team",
  checklistItemId: "authorized-item",
  originalRoot: "C:\\Original\\repository",
  baseCommit: "b".repeat(40),
  pinnedCommand: "cargo test",
  profileDigest: profile.digest,
  runnerManifestDigest: NodeCrypto.createHash("sha256").update(manifest).digest("hex"),
  imageDigest: "c".repeat(64),
  guestHelperDigest: "d".repeat(64),
  supervisorDigest: "e".repeat(64),
  verifierDigest: candidateHyperVMediaDigest("verifier", verifier.guestRoot, verifier.files)!,
  toolchainDigest: candidateHyperVMediaDigest("toolchain", toolchain.guestRoot, toolchain.files)!,
  candidateGuestRoot,
  baseGuestRoot: "C:\\EcSealed\\base",
  dependencyGuestRoot: "C:\\EcSealed\\dependencies",
  verifier,
  toolchain,
};
const host = {} as CandidateHyperVHost;
const inputId = "f".repeat(64);
const unexpected = () => Effect.die("Invalid authority reached storage or host execution.");
const restore = () =>
  Effect.succeed({
    inputId,
    profileDigest: auth.profileDigest,
    baseCommit: auth.baseCommit,
    guestRoot: candidateGuestRoot,
    baseFiles: [],
    candidateFiles: [],
    externalFiles: [],
  });

it.effect("rejects a substituted runner manifest before reaching the snapshot store", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      withHyperVCandidateRunner(
        auth,
        inputId,
        { ...profile, manifest: Buffer.from("[]") },
        { restore: unexpected, readArtifact: unexpected },
        host,
        unexpected,
      ),
    );
    expect(error.detail).toContain("not authorized");
  }),
);

it.effect("rejects a verifier table that does not match the approved profile", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      withHyperVCandidateRunner(
        { ...auth, verifierDigest: "0".repeat(64) },
        inputId,
        profile,
        { restore, readArtifact: unexpected },
        host,
        unexpected,
      ),
    );
    expect(error.detail).toContain("Verifier or toolchain");
  }),
);

it.effect("rejects a foreign restored input before reaching blob storage or Hyper-V", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      withHyperVCandidateRunner(
        auth,
        inputId,
        profile,
        {
          restore: () =>
            restore().pipe(Effect.map((value) => ({ ...value, inputId: "0".repeat(64) }))),
          readArtifact: unexpected,
        },
        host,
        unexpected,
      ),
    );
    expect(error.detail).toContain("does not match the authorized");
  }),
);

it.effect("rejects modified store bytes even at the expected length", () => {
  const digest = NodeCrypto.createHash("sha256").update("sealed").digest("hex");
  const bytes = Buffer.from("edited");
  return Effect.gen(function* () {
    const failure = yield* Effect.flip(verifyCandidateArtifact(digest, bytes.byteLength, bytes));
    expect(failure.detail).toContain("digest");
  });
});

it.effect(
  "returns a private copy so a store cannot change the sealed buffer after verification",
  () => {
    const bytes = Buffer.from("sealed");
    const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    return Effect.gen(function* () {
      const pinned = yield* verifyCandidateArtifact(digest, bytes.byteLength, bytes);
      bytes.fill(0);
      expect(pinned).toEqual(Buffer.from("sealed"));
    });
  },
);

vi.mock("node:child_process", { spy: true });

const bootstrapCases = [
  { scenario: "matching", expectedModes: ["preflight", "paths", "run"] },
  { scenario: "invalid stdout", expectedModes: ["preflight", "paths", "run"] },
  { scenario: "noncanonical stderr", expectedModes: ["preflight", "paths", "run"] },
  {
    scenario: "absent sealed pathname",
    read: { sealed: "abc", returned: "abc", valid: false },
    expectedModes: ["preflight", "paths"],
  },
  ...[
    { scenario: "empty sealed read", sealed: "", returned: "", valid: true },
    { scenario: "matching sealed read", sealed: "abc", returned: "abc", valid: true },
    { scenario: "truncated sealed read", sealed: "abc", returned: "", valid: false },
    { scenario: "substituted sealed read", sealed: "abc", returned: "xyz", valid: false },
  ].map((read) => ({
    scenario: read.scenario,
    read,
    expectedModes: ["preflight", "paths", "run"],
  })),
  { scenario: "replaced", expectedModes: ["preflight", "paths", "run", "run", "cleanup"] },
  { scenario: "mismatch", expectedModes: [] },
] as const;

it.live.each(bootstrapCases)(
  "validates supervisor bytes and output with $scenario fixture",
  (fixture) =>
    Effect.gen(function* () {
      const { scenario, expectedModes } = fixture;
      const read = "read" in fixture ? fixture.read : undefined;
      const readPath = candidateGuestRoot + "\\Straße.txt";
      if (HostProcess.Platform.defaultValue() !== "win32") {
        // The successful path stages real files using the Windows workspace mapping.
        return;
      }
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-supervisor-"))),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      const supervisorFile = NodePath.join(dir, "supervisor.ps1");
      const guestHelperFile = NodePath.join(dir, "guest.ps1");
      const approved = "# approved inert fixture";
      const changed = "# altered inert fixture";
      const digest = (value: string | Uint8Array) =>
        NodeCrypto.createHash("sha256").update(value).digest("hex");
      yield* Effect.promise(() =>
        Promise.all([
          NodeFSP.writeFile(supervisorFile, scenario === "mismatch" ? changed : approved),
          NodeFSP.writeFile(guestHelperFile, approved),
        ]),
      );
      const supervisorDigest = digest(approved);
      const guestHelperDigest = digest(approved);
      const pinnedCommand = "exit /b 0";
      const selection = Buffer.from(
        JSON.stringify({
          version: 1,
          externalServices: "none",
          imageDigest: auth.imageDigest,
          guestHelperDigest,
          supervisorDigest,
          windowsRoot: "C:\\Windows",
          scratchRoot: "S:\\scratch",
          stages: {
            fixture_read: {
              launch: { kind: "read", path: readPath },
              timeoutMs: 1000,
              maxOutputBytes: 128,
            },
            verify_cmd: {
              launch: {
                kind: "exec",
                executable: "C:\\Windows\\System32\\cmd.exe",
                argv: ["/d", "/s", "/c", pinnedCommand],
                cwd: candidateGuestRoot,
                env: {
                  SYSTEMROOT: "C:\\Windows",
                  TEMP: "S:\\scratch",
                  TMP: "S:\\scratch",
                  CARGO_TARGET_DIR: "S:\\scratch\\cargo",
                },
              },
              timeoutMs: 1000,
              maxOutputBytes: 128,
            },
          },
        }),
      );
      const starts: Array<{ mode: string; digest: string }> = [];
      let runCount = 0;
      let startCount = 0;
      const spawn = vi.mocked(NodeChildProcess.spawn).mockImplementation(() => {
        startCount++;
        if (startCount === 1 && scenario === "replaced") {
          NodeFS.writeFileSync(supervisorFile, changed);
        }
        const stdin = new NodeStream.PassThrough();
        const stdout = new NodeEvents.EventEmitter();
        const worker = Object.assign(new NodeEvents.EventEmitter(), {
          stdin,
          stdout,
          stderr: new NodeEvents.EventEmitter(),
        });
        const chunks: Buffer[] = [];
        stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
        stdin.on("end", () => {
          try {
            const [source = "", request = ""] = Buffer.concat(chunks).toString().split("\n");
            const { mode } = JSON.parse(Buffer.from(request, "base64").toString()) as {
              mode: string;
            };
            starts.push({ mode, digest: digest(Buffer.from(source, "base64")) });
            const reply =
              mode !== "run"
                ? { cleanup: true }
                : ++runCount === 1
                  ? {
                      cleanup: true,
                      vmId: "c9370661-87ad-4710-a325-3b6529fac7d4",
                      mediaBacking: "hyper-v-virtual-dvd",
                      guestToken: read ? "local-system" : "restricted",
                      exitCode: 0,
                      stdout:
                        scenario === "invalid stdout"
                          ? "!"
                          : Buffer.from(read?.returned ?? "").toString("base64"),
                      stderr: scenario === "noncanonical stderr" ? "Zh==" : "",
                    }
                  : { cleanup: false, error: "Fixture requires recovery." };
            stdout.emit("data", Buffer.from(JSON.stringify(reply)));
            worker.emit("close", 0);
          } catch (error) {
            worker.emit("error", error);
            worker.emit("close", 1);
          }
        });
        return worker as unknown as NodeChildProcess.ChildProcess;
      });
      try {
        const outcome = yield* withHyperVCandidateRunner(
          {
            ...auth,
            pinnedCommand,
            guestHelperDigest,
            supervisorDigest,
            runnerManifestDigest: digest(selection),
          },
          inputId,
          { ...profile, manifest: selection },
          {
            restore: () =>
              restore().pipe(
                Effect.map((snapshot) => ({
                  ...snapshot,
                  candidateFiles: read
                    ? [
                        {
                          guestPath:
                            scenario === "absent sealed pathname"
                              ? candidateGuestRoot + "\\Strasse.txt"
                              : readPath,
                          mode: "100644" as const,
                          digest: digest(read.sealed),
                          size: Buffer.byteLength(read.sealed),
                        },
                      ]
                    : [],
                })),
              ),
            readArtifact: () => Effect.succeed(Buffer.from(read?.sealed ?? "")),
          },
          {
            workRoot: dir,
            imageRoot: dir,
            credentialFile: guestHelperFile,
            supervisorFile,
            guestHelperFile,
          },
          (guest) =>
            Effect.gen(function* () {
              const result = yield* read ? guest.read("fixture_read") : guest.exec("verify_cmd");
              if (scenario === "replaced") {
                const exit = yield* guest.exec("verify_cmd").pipe(Effect.exit);
                expect(Exit.findErrorOption(exit)).toMatchObject({
                  value: { detail: "Fixture requires recovery." },
                });
              }
              return result;
            }),
        ).pipe(Effect.exit);
        expect(startCount).toBe(expectedModes.length);
        expect(starts).toEqual(expectedModes.map((mode) => ({ mode, digest: supervisorDigest })));
        if (scenario === "mismatch") {
          expect(Exit.findErrorOption(outcome)).toMatchObject({
            value: {
              detail: "Installed Hyper-V helper digest does not match the approved profile.",
            },
          });
        } else if (scenario === "absent sealed pathname") {
          expect(Exit.findErrorOption(outcome)).toMatchObject({
            value: { detail: "Requested read path is absent from the sealed manifest." },
          });
        } else if (read && !read.valid) {
          expect(Exit.findErrorOption(outcome)).toMatchObject({
            value: { detail: "Hyper-V read differs from the sealed file." },
          });
        } else if (scenario === "invalid stdout" || scenario === "noncanonical stderr") {
          expect(Exit.findErrorOption(outcome)).toMatchObject({
            value: { detail: "Hyper-V supervisor returned invalid Base64 output." },
          });
        } else {
          expect(outcome).toMatchObject({ value: { exitCode: 0, cleanup: "destroyed" } });
          expect(yield* Effect.promise(() => NodeFSP.readFile(supervisorFile, "utf8"))).toBe(
            scenario === "replaced" ? changed : approved,
          );
          expect((yield* Effect.promise(() => NodeFSP.readdir(dir))).sort()).toEqual([
            "guest.ps1",
            "supervisor.ps1",
          ]);
        }
      } finally {
        spawn.mockRestore();
      }
    }).pipe(Effect.scoped),
);

const startupScenarios = [
  { mode: "preflight", end: "timeout" },
  { mode: "paths", end: "timeout" },
  { mode: "preflight", end: "interrupt" },
  { mode: "paths", end: "interrupt" },
] as const;

it.effect.each(startupScenarios)("startup $mode confirms worker closure on $end", ({ mode, end }) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const close = Promise.withResolvers<void>();
    let stopped = false;
    const fiber = yield* runHyperVHostCheck(mode, () => {
      Deferred.doneUnsafe(started, Effect.void);
      return {
        result: new Promise(() => {}),
        closed: close.promise,
        stop: () => {
          stopped = true;
        },
      };
    }).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    if (end === "interrupt") fiber.interruptUnsafe();
    yield* TestClock.adjust(end === "timeout" ? "15 seconds" : 0);

    try {
      expect(stopped).toBe(true);
      expect(fiber.pollUnsafe()).toBeUndefined();
    } finally {
      close.resolve();
    }
    const exit = yield* Fiber.await(fiber);
    if (end === "timeout") {
      expect(Exit.findErrorOption(exit)).toMatchObject({
        value: { detail: expect.stringContaining("timed out") },
      });
    } else {
      expect(Exit.hasInterrupts(exit)).toBe(true);
    }
  }),
);

it.live("recovers independently when the original worker never sends a response", () =>
  Effect.promise(async () => {
    const attempts: Array<string> = [];
    let close!: () => void;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    await recoverHyperVRun(
      {
        result: new Promise(() => {}),
        closed,
        stop: () => {
          attempts.push("stop original");
          close();
        },
      },
      () => {
        attempts.push("recover tracked VM");
        return {
          result: Promise.resolve({ cleanup: true }),
          closed: Promise.resolve(),
          stop: () => {},
        };
      },
      (work, deadline) => (deadline === 1_500 ? Promise.resolve(undefined) : work),
    );
    expect(attempts).toEqual(["recover tracked VM", "stop original"]);
  }),
);

it.effect("a recovery timeout waits for asynchronous worker closure", () =>
  Effect.promise(async () => {
    let stopped = false;
    const waiting = Promise.withResolvers<"waiting for close">();
    const close = Promise.withResolvers<void>();
    const run = recoverHyperVRun(
      {
        result: new Promise(() => {}),
        closed: new Promise(() => {}),
        stop: () => {
          throw new Error("The allocation may still be in flight.");
        },
      },
      () => ({
        result: new Promise(() => {}),
        closed: close.promise,
        stop: () => {
          stopped = true;
        },
      }),
      (work, deadline) => {
        if (deadline !== 3_000) return Promise.resolve(undefined);
        waiting.resolve("waiting for close");
        return work;
      },
    );
    const outcome = run.catch((error: unknown) => error);
    try {
      expect(await Promise.race([outcome, waiting.promise])).toBe("waiting for close");
      expect(stopped).toBe(true);
      expect(await Promise.race([outcome, Promise.resolve("still closing")])).toBe("still closing");
      close.resolve();
      expect(await outcome).toMatchObject({ detail: "Hyper-V recovery timed out." });
    } finally {
      close.resolve();
    }
  }),
);

it.effect("retains run state when the recovery worker exit is unconfirmed", () =>
  Effect.promise(async () => {
    await expect(
      recoverHyperVRun(
        {
          result: new Promise(() => {}),
          closed: new Promise(() => {}),
          stop: () => {
            throw new Error("The allocation may still be in flight.");
          },
        },
        () => ({
          result: new Promise(() => {}),
          closed: new Promise(() => {}),
          stop: () => {},
        }),
        () => Promise.resolve(undefined),
      ),
    ).rejects.toMatchObject({
      detail:
        "Hyper-V recovery worker exit could not be confirmed. The run directory was retained.",
    });
  }),
);

it.live("leaves the original worker able to journal if recovery cannot confirm removal", () =>
  Effect.promise(async () => {
    await expect(
      recoverHyperVRun(
        {
          result: new Promise(() => {}),
          closed: new Promise(() => {}),
          stop: () => {
            throw new Error("The allocation may still be in flight.");
          },
        },
        () => ({
          result: Promise.resolve({ cleanup: false, error: "VM may still exist." }),
          closed: Promise.resolve(),
          stop: () => {},
        }),
        (work, deadline) => (deadline === 1_500 ? Promise.resolve(undefined) : work),
      ),
    ).rejects.toMatchObject({ detail: "VM may still exist." });
  }),
);

const supervisorPath = NodeURL.fileURLToPath(new URL("./candidateHyperVHost.ps1", import.meta.url));

function runWindowsHostFixture(script: string, fixture: Record<string, string> = {}) {
  return new Promise<string>((resolve, reject) => {
    const env = HostProcess.Environment.defaultValue();
    const command = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ast = [Management.Automation.Language.Parser]::ParseFile($env:EC_TEST_SUPERVISOR, [ref]$null, [ref]$null)
$functions = $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)
foreach ($definition in $functions) { . ([ScriptBlock]::Create($definition.Extent.Text)) }
${script}
`;
    NodeChildProcess.execFile(
      NodePath.join(
        env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(command, "utf16le").toString("base64"),
      ],
      {
        env: { ...env, EC_TEST_SUPERVISOR: supervisorPath, ...fixture },
        windowsHide: true,
      },
      (error, stdout, stderr) =>
        error ? reject(new Error(stderr, { cause: error })) : resolve(stdout),
    );
  });
}

async function removeOpticalFixture(root: string) {
  const canonical = await NodeFSP.realpath(root);
  const relative = NodePath.relative(await NodeFSP.realpath(NodeOS.tmpdir()), canonical);
  if (!/^ec-iso-fixture-[A-Za-z0-9]+$/.test(relative)) {
    throw new Error("Unexpected optical fixture cleanup path.");
  }
  await NodeFSP.rm(canonical, { force: false, recursive: true });
}

it.effect("accepts a command deadline only from a cleaned-up VM", () =>
  Effect.sync(() => {
    const vmId = "12345678-1234-1234-1234-123456789abc";
    const deadline = { vmId, status: "command-timeout", elapsedMs: 5_001 } as const;
    expect(commandTimeoutFromHost({ ...deadline, cleanup: true }, 5_000)?.operation).toBe(
      "candidateHyperV.commandTimeout",
    );
    expect(commandTimeoutFromHost({ ...deadline, cleanup: false }, 5_000)).toBeUndefined();
    expect(
      commandTimeoutFromHost({ ...deadline, cleanup: true, elapsedMs: 19 }, 5_000),
    ).toBeUndefined();
    expect(
      commandTimeoutFromHost({ ...deadline, cleanup: true, exitCode: 23 }, 5_000),
    ).toBeUndefined();
    expect(
      commandTimeoutFromHost(
        {
          vmId,
          cleanup: true,
          error: "Guest supervisor failed, exceeded limits, or was canceled.",
        },
        5_000,
      ),
    ).toBeUndefined();
  }),
);

if (HostProcess.Platform.defaultValue() === "win32") {
  it.live("rejects a private leaf whose parent grants a different SID delete-child access", () =>
    Effect.promise(async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-iso-fixture-"));
      try {
        const leaf = NodePath.join(root, "work");
        await NodeFSP.mkdir(leaf);
        const output = await runWindowsHostFixture(
          `
$current = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$foreign = 'S-1-5-21-121212-343434-565656-1234'
function Get-OperatorDescriptor([string] $Path, [bool] $Directory) {
    $null = [EcOperatorPath]::ReadDescriptor($Path, $Directory)
    $rules = 'O:{0}D:P(A;OICI;FA;;;{0})' -f $current
    if ($Path -ieq $env:EC_TEST_PARENT) {
        $rules += $script:additionalRule
    }
    [Security.AccessControl.RawSecurityDescriptor]::new($rules)
}
$script:additionalRule = '(A;CIIO;DC;;;{0})' -f $foreign
Assert-PrivateDirectory $env:EC_TEST_LEAF
$script:additionalRule = '(A;;DC;;;{0})' -f $foreign
try {
    Assert-PrivateDirectory $env:EC_TEST_LEAF
    'accepted'
} catch {
    $_.Exception.Message
}
`,
          { EC_TEST_PARENT: root, EC_TEST_LEAF: leaf },
        );
        expect(output.trim()).toMatch(/non-operator.*directory/i);
      } finally {
        await removeOpticalFixture(root);
      }
    }),
  );

  it.live("distinguishes a running-command deadline from exit and output failure", () =>
    Effect.promise(async () => {
      const guestPath = NodeURL.fileURLToPath(new URL("./candidateGuest.ps1", import.meta.url));
      const output = await runWindowsHostFixture(
        `
$guest = [Management.Automation.Language.Parser]::ParseFile($env:EC_TEST_GUEST, [ref]$null, [ref]$null)
$source = $guest.Find({
    param($node)
    $node -is [Management.Automation.Language.StringConstantExpressionAst] -and
        $node.Value.Contains('public static class EcCandidateJob')
}, $true)
Add-Type -Language CSharp -TypeDefinition $source.Value
$method = [EcCandidateJob].GetMethod('WaitForCommand', [Reflection.BindingFlags]'Static, NonPublic')
$event = [Threading.ManualResetEvent]::new($false)
try {
    $handle = $event.SafeWaitHandle.DangerousGetHandle()
    $done = [Threading.Tasks.Task]::CompletedTask
    $deadline = $method.Invoke($null, @($handle, [Diagnostics.Stopwatch]::StartNew(), 25, $done, $done))
    if ($deadline -lt 25) { throw 'Unsignaled command did not report a measured deadline.' }
    $null = $event.Set()
    $finished = $method.Invoke($null, @($handle, [Diagnostics.Stopwatch]::StartNew(), 0, $done, $done))
    if ($null -ne $finished) { throw 'Signaled command was classified as timed out.' }
    $failure = [Threading.Tasks.TaskCompletionSource[int]]::new()
    $failure.SetException([IO.IOException]::new('Fixture output fault.'))
    try {
        $null = $method.Invoke($null, @($handle, [Diagnostics.Stopwatch]::StartNew(), 0, $failure.Task, $done))
        throw 'Output failure returned a command outcome.'
    } catch {
        if ($_.Exception.GetBaseException().Message -cne 'Guest output exceeded limits.') { throw }
    }
    'distinct'
} finally {
    $event.Dispose()
}
`,
        { EC_TEST_GUEST: guestPath },
      );
      expect(output.trim()).toBe("distinct");
    }),
  );

  it.live(
    "uses only parameters supported by the Windows PowerShell Direct VMId parameter set",
    () =>
      Effect.promise(async () => {
        const output = await runWindowsHostFixture(`
$pipeline = [PowerShell]::Create()
$vmId = [Guid]::NewGuid()
$credential = [PSCredential]::new('fixture', (ConvertTo-SecureString 'fixture' -AsPlainText -Force))
New-DirectPipeline $pipeline $vmId $credential
$bound = $pipeline.Commands.Commands[0]
$vmSet = (Get-Command New-PSSession).ParameterSets | Where-Object Name -CEQ 'VMId'
if ($bound.CommandText -cne 'New-PSSession' -or $bound.Parameters[0].Value -ne $vmId -or
    $bound.Parameters[1].Value -ne $credential) { throw 'VM identity or credentials were not bound.' }
foreach ($parameter in $bound.Parameters) {
    if ($parameter.Name -cnotin $vmSet.Parameters.Name) { throw ('Unsupported: ' + $parameter.Name) }
}
$pipeline.Dispose()
$boot = [Management.Automation.Remoting.PSRemotingTransportException]::new('A remote session might have ended.')
$auth = [Management.Automation.Remoting.PSRemotingTransportException]::new('The credential is invalid.')
$bootError = @{ Exception = $boot }
$authError = @{ Exception = $auth }
if (-not (Test-DirectBootError $bootError) -or (Test-DirectBootError $authError)) {
    throw 'Only the transient VM boot error should retry.'
}
'bound'
`);
        expect(output.trim()).toBe("bound");
      }),
  );

  it.live("writes real UDF optical media containing the staged fixture bytes", () =>
    Effect.promise(async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-iso-fixture-"));
      try {
        const source = NodePath.join(root, "source");
        const repo = NodePath.join(source, "candidate");
        const iso = NodePath.join(root, "inputs.iso");
        const content = Buffer.concat([
          Buffer.from("sealed optical fixture"),
          Buffer.from([0, 255, 10]),
        ]);
        await NodeFSP.mkdir(repo, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(repo, "Mixed-é.txt"), content);
        await runWindowsHostFixture("Write-SealedIso $env:EC_TEST_SOURCE $env:EC_TEST_ISO", {
          EC_TEST_SOURCE: source,
          EC_TEST_ISO: iso,
        });
        const bytes = await NodeFSP.readFile(iso);
        expect(bytes.byteLength % 2048).toBe(0);
        expect(bytes.includes(Buffer.from("NSR02")) || bytes.includes(Buffer.from("NSR03"))).toBe(
          true,
        );
        expect(bytes.includes(content)).toBe(true);
      } finally {
        await removeOpticalFixture(root);
      }
    }),
  );
}
