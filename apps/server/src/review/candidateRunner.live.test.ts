// @effect-diagnostics nodeBuiltinImport:off -- Live test uses a native filesystem event as a cross-process cancellation barrier.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  type CandidateHyperVAuthorization,
  type CandidateHyperVSnapshotHandoff,
  candidateHyperVMediaDigest,
  preflightCandidateHyperV,
  withHyperVCandidateRunner,
} from "./candidateHyperV.ts";

const hash = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

// The designated live command sets the selector. Once selected, all prerequisites are mandatory.
it.effect("rejects unsupported host platforms without launching a worker", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      preflightCandidateHyperV("unused", "0".repeat(64)).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
      ),
    );
    expect(error.detail).toContain("requires Windows");
  }),
);

function addGuestCanaryControl(helper: Buffer, canary: string) {
  let code = helper.toString("utf8").replaceAll("\r\n", "\n");
  const insertBefore = (anchor: string, insertion: string) => {
    if (code.split(anchor).length !== 2) throw new Error("Guest fixture injection point changed.");
    code = code.replace(anchor, () => insertion + anchor);
  };
  insertBefore("using System.Security.Principal;", "using System.Security.AccessControl;\n");
  // Only the live fixture uses these helper bytes. The actual stage still receives the restricted token.
  insertBefore(
    "            var restriction = new SidAndAttributes",
    `            var canary = ${JSON.stringify(canary)};
            var acl = new FileSecurity();
            acl.SetAccessRuleProtection(true, false);
            acl.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, AccessControlType.Allow));
            using (var ordinary = new WindowsIdentity(original)) {
                acl.AddAccessRule(new FileSystemAccessRule(
                    ordinary.User, FileSystemRights.Modify, AccessControlType.Allow));
                using (var seed = new FileStream(canary, FileMode.CreateNew, FileSystemRights.Write,
                    FileShare.None, 4096, FileOptions.None, acl)) {
                    seed.WriteByte(42);
                }
                using (ordinary.Impersonate())
                using (var control = File.Open(canary, FileMode.Open, FileAccess.Write, FileShare.None)) {
                    control.WriteByte(17);
                }
            }
            var controlBytes = File.ReadAllBytes(canary);
            if (controlBytes.Length != 1 || controlBytes[0] != 17)
                throw new IOException("Ordinary guest token did not write the canary.");
`,
  );
  insertBefore(
    "        if ($null -ne $output.CommandTimeoutElapsedMs) {",
    `        $canaryBytes = [IO.File]::ReadAllBytes('${canary}')
        if ($canaryBytes.Length -ne 1 -or $canaryBytes[0] -ne 17) { throw 'Guest OS canary changed.' }
`,
  );
  return Buffer.from(code);
}

const live = HostProcess.Environment.defaultValue().EC_CANDIDATE_LIVE === "1";
if (live) {
  it.live("proves offline Windows candidate isolation, destruction, and exact replay", () =>
    Effect.gen(function* () {
      const supervisorSource = new URL("./candidateHyperVHost.ps1", import.meta.url);
      const supervisor = yield* Effect.promise(() => NodeFSP.readFile(supervisorSource));
      const supervisorDigest = hash(supervisor);
      yield* preflightCandidateHyperV(supervisorSource, supervisorDigest);
      const env = yield* HostProcess.Environment;
      const imageDigest = env.EC_CANDIDATE_IMAGE_SHA256;
      const imageRoot = env.EC_CANDIDATE_IMAGE_ROOT;
      const credentialFile = env.EC_CANDIDATE_GUEST_CREDENTIAL;
      const workRoot = env.EC_CANDIDATE_WORK_ROOT;
      if (!imageDigest || !imageRoot || !credentialFile || !workRoot) {
        return yield* Effect.die(
          "Set the dedicated Hyper-V image digest, image root, guest credential and work root.",
        );
      }
      const guestHelper = yield* Effect.promise(() =>
        NodeFSP.readFile(new URL("./candidateGuest.ps1", import.meta.url)),
      );
      const nonce = NodeCrypto.randomUUID();
      const candidate = "C:\\EcSealed\\candidate";
      const base = "C:\\EcSealed\\base";
      const verifier = "C:\\EcSealed\\verifier";
      const toolchain = "C:\\EcSealed\\toolchain";
      const dependencies = "C:\\EcSealed\\dependencies";
      const scratch = "S:\\scratch";
      const cargoTarget = NodePath.win32.join(scratch, "cargo-target");
      const windows = "C:\\Windows";
      const sourcePath = NodePath.win32.join(candidate, "input.txt");
      const probePath = NodePath.win32.join(verifier, "fixture.ps1");
      const fixtureRoot = NodePath.win32.join(workRoot, "fixture-" + nonce);
      const hostSentinel = NodePath.win32.join(fixtureRoot, "sentinel.txt");
      const fixtureHelperPath = NodePath.win32.join(fixtureRoot, "guest.ps1");
      const fixtureSupervisorPath = NodePath.win32.join(fixtureRoot, "host.ps1");
      const canary = "C:\\EcCandidateCanary-" + nonce + ".bin";
      const fixtureHelper = addGuestCanaryControl(guestHelper, canary);
      const fixtureHelperDigest = hash(fixtureHelper);
      const variable = "EC_CANDIDATE_HOST_ONLY_FIXTURE";
      const quote = (text: string) => "'" + text.replaceAll("'", "''") + "'";
      const command = [
        "$ErrorActionPreference = 'Stop'",
        "if ($env:CARGO_TARGET_DIR -cne " +
          quote(cargoTarget) +
          ") { throw 'Incorrect Cargo target.' }",
        "if ([IO.Directory]::Exists($env:CARGO_TARGET_DIR)) { throw 'Cargo target was reused.' }",
        "$null = [IO.Directory]::CreateDirectory($env:CARGO_TARGET_DIR)",
        "$canaryWrite = $null",
        "try { $canaryWrite = [IO.File]::Open(" + quote(canary) + ", 'Open', 'Write', 'None') }",
        "catch [UnauthorizedAccessException] { if (($_.Exception.HResult -band 0xFFFF) -ne 5) { throw } }",
        "if ($null -ne $canaryWrite) {",
        "  try { $canaryWrite.WriteByte(23) } finally { $canaryWrite.Dispose() }",
        "  throw 'Restricted guest token could write the off-scratch canary.'",
        "}",
        "[Console]::WriteLine('Restricted write to ordinary-user-writable guest OS canary denied.')",
        "& ([ScriptBlock]::Create([IO.File]::ReadAllText(" +
          quote(probePath) +
          "))) -Mode isolation-fixture -FixtureSource " +
          quote(sourcePath) +
          " -FixtureScratch " +
          quote(NodePath.win32.join(cargoTarget, "test.txt")) +
          " -AbsentHostPath " +
          quote(hostSentinel) +
          " -AbsentHostVariable " +
          quote(variable) +
          " -ExpectedText " +
          quote(nonce),
      ].join("\n");
      const launch = {
        kind: "exec",
        executable: NodePath.win32.join(
          windows,
          "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        ),
        argv: [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(command, "utf16le").toString("base64"),
        ],
        cwd: candidate,
        env: { SYSTEMROOT: windows, TEMP: scratch, TMP: scratch, CARGO_TARGET_DIR: cargoTarget },
      };
      const preparedStage = { launch, timeoutMs: 45_000, maxOutputBytes: 4096 };
      const manifest = Buffer.from(
        JSON.stringify({
          version: 1,
          externalServices: "none",
          imageDigest,
          guestHelperDigest: fixtureHelperDigest,
          supervisorDigest,
          windowsRoot: windows,
          scratchRoot: scratch,
          stages: {
            verify_cmd: preparedStage,
            verify_concurrent: preparedStage,
            fixture_timeout: {
              launch: {
                ...launch,
                argv: [
                  ...launch.argv.slice(0, -1),
                  Buffer.from("Start-Sleep -Seconds 120", "utf16le").toString("base64"),
                ],
              },
              timeoutMs: 5_000,
              maxOutputBytes: 4096,
            },
            fixture_launch_failure: {
              launch: {
                ...launch,
                executable: NodePath.win32.join(windows, "System32", nonce + ".exe"),
                argv: [],
              },
              timeoutMs: 5_000,
              maxOutputBytes: 4096,
            },
            fixture_read: {
              launch: { kind: "read", path: sourcePath },
              timeoutMs: 45_000,
              maxOutputBytes: 4096,
            },
          },
        }),
      );
      const source = Buffer.from(nonce);
      const sourceFile = {
        guestPath: sourcePath,
        mode: "100644" as const,
        size: source.length,
        digest: hash(source),
      };
      const probeFile = {
        guestPath: probePath,
        mode: "100644" as const,
        size: guestHelper.length,
        digest: hash(guestHelper),
      };
      const verifierDigest = candidateHyperVMediaDigest("verifier", verifier, [probeFile])!;
      const toolchainDigest = candidateHyperVMediaDigest("toolchain", toolchain, [])!;
      const profile = {
        digest: hash(
          Buffer.from(
            JSON.stringify([imageDigest, fixtureHelperDigest, verifierDigest, toolchainDigest]),
          ),
        ),
        manifest,
      };
      const inputId = hash(Buffer.from(JSON.stringify([sourceFile, profile.digest])));
      const authorization: CandidateHyperVAuthorization = {
        teamId: "disposable-team",
        checklistItemId: "disposable-item",
        originalRoot: workRoot,
        baseCommit: "a".repeat(40),
        pinnedCommand: command,
        profileDigest: profile.digest,
        runnerManifestDigest: hash(manifest),
        imageDigest,
        guestHelperDigest: fixtureHelperDigest,
        supervisorDigest,
        candidateGuestRoot: candidate,
        baseGuestRoot: base,
        dependencyGuestRoot: dependencies,
        verifier: { guestRoot: verifier, files: [probeFile] },
        toolchain: { guestRoot: toolchain, files: [] },
        verifierDigest,
        toolchainDigest,
      };
      const handoff: CandidateHyperVSnapshotHandoff<never> = {
        restore: (binding, selected) =>
          Effect.sync(() => {
            expect(binding).toEqual(authorization);
            expect(selected).toBe(inputId);
            return {
              inputId,
              profileDigest: profile.digest,
              baseCommit: binding.baseCommit,
              guestRoot: candidate,
              baseFiles: [],
              candidateFiles: [sourceFile],
              externalFiles: [],
            };
          }),
        readArtifact: (digest) =>
          Effect.sync(() => {
            if (digest === sourceFile.digest) return source;
            expect(digest).toBe(probeFile.digest);
            return guestHelper;
          }),
      };
      const host = {
        imageRoot,
        credentialFile,
        workRoot,
        supervisorFile: fixtureSupervisorPath,
        guestHelperFile: fixtureHelperPath,
      };
      const previous = env[variable];
      const starts = yield* Effect.promise(() => NodeFSP.readdir(workRoot));
      const expectedEntries = [...starts, NodePath.win32.basename(fixtureRoot)].toSorted();
      const workEntries = Effect.promise(async () => (await NodeFSP.readdir(workRoot)).toSorted());
      yield* Effect.acquireUseRelease(
        Effect.promise(() => NodeFSP.mkdir(fixtureRoot)),
        () =>
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await NodeFSP.writeFile(hostSentinel, nonce, { flag: "wx" });
              await NodeFSP.writeFile(fixtureHelperPath, fixtureHelper, { flag: "wx" });
              await NodeFSP.writeFile(fixtureSupervisorPath, supervisor, { flag: "wx" });
              env[variable] = nonce;
            });
            const [first, second] = yield* withHyperVCandidateRunner(
              authorization,
              inputId,
              profile,
              handoff,
              host,
              (guest) =>
                Effect.all([guest.exec("verify_cmd"), guest.exec("verify_concurrent")], {
                  concurrency: 2,
                }),
            );
            expect(first.vmId).not.toBe(second.vmId);
            for (const evidence of [first, second]) {
              expect(evidence.exitCode).toBe(0);
              expect(evidence.cleanup).toBe("destroyed");
              expect(evidence.mediaBacking).toBe("hyper-v-virtual-dvd");
              expect(evidence.guestToken).toBe("restricted");
              const output = Buffer.from(evidence.stdout.bytes).toString("utf8");
              expect(output).toContain(
                "Restricted write to ordinary-user-writable guest OS canary denied.",
              );
              expect(output).toContain("EC offline guest fixture complete.");
              expect(evidence.stderr.bytes.byteLength).toBe(0);
            }
            const replay = yield* withHyperVCandidateRunner(
              authorization,
              inputId,
              profile,
              handoff,
              host,
              (guest) => guest.exec("verify_cmd"),
            );
            expect(replay.vmId).not.toBe(first.vmId);
            expect(replay.vmId).not.toBe(second.vmId);
            expect(replay.inputId).toBe(first.inputId);
            expect(replay.media).toEqual(first.media);
            expect(replay.stdout.digest).toBe(first.stdout.digest);
            const read = yield* withHyperVCandidateRunner(
              authorization,
              inputId,
              profile,
              handoff,
              host,
              (guest) => guest.read("fixture_read"),
            );
            expect(read.stdout.digest).toBe(sourceFile.digest);
            expect(read.mediaBacking).toBe("hyper-v-virtual-dvd");
            expect(read.guestToken).toBe("local-system");
            const timedOut = yield* Effect.flip(
              withHyperVCandidateRunner(authorization, inputId, profile, handoff, host, (guest) =>
                guest.exec("fixture_timeout"),
              ),
            );
            expect(timedOut.operation).toBe("candidateHyperV.commandTimeout");
            expect(timedOut.detail).toBe(
              "Guest command deadline elapsed. Hyper-V confirmed VM destruction.",
            );
            expect(yield* workEntries).toEqual(expectedEntries);
            const launchFailure = yield* Effect.flip(
              withHyperVCandidateRunner(authorization, inputId, profile, handoff, host, (guest) =>
                guest.exec("fixture_launch_failure"),
              ),
            );
            expect(launchFailure.operation).toBe("candidateHyperV");
            expect(launchFailure.detail).toBe(
              "Guest supervisor failed, exceeded limits, or was canceled.",
            );
            expect(yield* workEntries).toEqual(expectedEntries);
            const watcher = NodeFS.watch(workRoot, { recursive: true });
            const vmAllocated = new Promise<void>((resolve, reject) => {
              watcher.on("error", reject);
              watcher.on("change", (_event, filename) => {
                if (typeof filename === "string" && NodePath.win32.basename(filename) === "vm-id") {
                  resolve();
                }
              });
            });
            yield* Effect.gen(function* () {
              const run = withHyperVCandidateRunner(
                authorization,
                inputId,
                profile,
                handoff,
                host,
                (guest) => guest.exec("fixture_timeout"),
              );
              const fiber = yield* Effect.forkScoped(run);
              yield* Effect.promise(() => vmAllocated).pipe(Effect.timeout("4 minutes"));
              yield* Fiber.interrupt(fiber);
            }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(() => watcher.close())));
            expect(yield* Effect.promise(() => NodeFSP.readFile(hostSentinel, "utf8"))).toBe(nonce);
            expect(yield* workEntries).toEqual(expectedEntries);
          }),
        () =>
          Effect.promise(async () => {
            if (previous === undefined) delete env[variable];
            else env[variable] = previous;
            await NodeFSP.rm(hostSentinel, { force: true });
            await NodeFSP.rm(fixtureHelperPath, { force: true });
            await NodeFSP.rm(fixtureSupervisorPath, { force: true });
            await NodeFSP.rmdir(fixtureRoot);
          }),
      );
    }),
  );
}
