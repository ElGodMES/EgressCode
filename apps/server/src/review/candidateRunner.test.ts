import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";

import {
  CandidateGuestAdapter,
  type CandidateGuestRequest,
  type CandidateGuestReport,
  withCandidateRunner,
} from "./candidateRunner.ts";

const sha = (n: string) => n.repeat(64);
const stdout = new Uint8Array([0, 255, 13, 10]);
const stderr = new TextEncoder().encode("diagnostic");

const launch = {
  kind: "exec",
  executable: "W:\\Windows\\System32\\cmd.exe",
  argv: ["/d", "/s", "/c", "exit /b 5"],
  cwd: "R:\\source",
  env: {
    SYSTEMROOT: "W:\\Windows",
    TEMP: "S:\\scratch\\temp",
    CARGO_TARGET_DIR: "S:\\scratch\\cargo-target",
  },
} as const;

const fixture = Effect.fn("candidateRunnerTest.fixture")(function* (
  options: {
    readonly readPath?: string;
    readonly command?: string;
    readonly env?: Record<string, string>;
    readonly externalServices?: string;
  } = {},
) {
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      version: 1,
      externalServices: options.externalServices ?? "none",
      imageDigest: sha("a"),
      guestHelperDigest: sha("b"),
      supervisorDigest: sha("c"),
      windowsRoot: "W:\\Windows",
      scratchRoot: "S:\\scratch",
      stages: {
        verify_cmd: {
          launch: {
            ...launch,
            argv: options.command === undefined ? launch.argv : ["/d", "/s", "/c", options.command],
            env: options.env ?? launch.env,
          },
          timeoutMs: 1000,
          maxOutputBytes: 128,
        },
        read_fixture: {
          launch: { kind: "read", path: options.readPath ?? "R:\\source\\fixture.txt" },
          timeoutMs: 1000,
          maxOutputBytes: 128,
        },
      },
    }),
  );
  const digest = Buffer.from(
    yield* Effect.promise(() => crypto.subtle.digest("SHA-256", manifest)),
  ).toString("hex");
  const profile = { digest: sha("d"), manifest };
  const snapshot = {
    inputId: sha("e"),
    profileDigest: profile.digest,
    runnerManifestDigest: digest,
    pinnedCommand: options.command ?? "exit /b 5",
    media: [
      { kind: "base", digest: sha("1"), sizeBytes: 6, guestRoot: "B:\\base" },
      { kind: "candidate", digest: sha("2"), sizeBytes: 7, guestRoot: "R:\\source" },
      { kind: "verifier", digest: sha("3"), sizeBytes: 8, guestRoot: "V:\\verifier" },
      { kind: "toolchain", digest: sha("4"), sizeBytes: 9, guestRoot: "T:\\tools" },
    ] as const,
  };
  return { snapshot, profile };
});

function report(request: CandidateGuestRequest): CandidateGuestReport {
  return {
    invocationId: request.invocationId,
    inputId: request.inputId,
    profileDigest: request.profileDigest,
    runnerManifestDigest: request.runnerManifestDigest,
    stageId: request.stageId,
    imageDigest: request.imageDigest,
    guestHelperDigest: request.guestHelperDigest,
    supervisorDigest: request.supervisorDigest,
    media: request.media,
    scratchRoot: request.scratchRoot,
    commandLine: request.commandLine,
    limits: request.limits,
    hypervisor: "hyper-v",
    vmId: "c9370661-87ad-4710-a325-3b6529fac7d4",
    osDisk: "fresh-differencing",
    scratchDisk: "fresh-private",
    mediaAccess: "read-only",
    mediaBacking: "hyper-v-virtual-dvd",
    networkAdapters: 0,
    hostShares: 0,
    guestToken: request.stage.launch.kind === "read" ? "local-system" : "restricted",
    writableScope: request.stage.launch.kind === "read" ? "not-enforced" : "scratch-only",
    ambientCredentials: request.stage.launch.kind === "read" ? "not-evaluated" : "absent",
    launch: request.stage.launch,
    cleanup: "destroyed",
    output: "complete",
    exitCode: 5,
    stdout,
    stderr,
  };
}

describe("candidate runner boundary", () => {
  it.effect("fails closed without an operator adapter", () =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture();
      const error = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.exec("verify_cmd"),
      ).pipe(Effect.flip);
      expect(error.detail).toContain("operator-provisioned Windows guest");
    }),
  );

  it.effect("records actual launch and hashes raw output including binary bytes", () =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture();
      const result = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.exec("verify_cmd"),
      ).pipe(
        Effect.provideService(CandidateGuestAdapter, {
          execute: (request) => Effect.succeed(report(request)),
          abort: () => Effect.void,
        }),
      );
      const digest = Buffer.from(
        yield* Effect.promise(() => crypto.subtle.digest("SHA-256", stdout)),
      ).toString("hex");
      expect(result).toMatchObject({
        inputId: snapshot.inputId,
        launch,
        commandLine: '"W:\\Windows\\System32\\cmd.exe" /d /s /c "exit /b 5"',
        media: snapshot.media,
        exitCode: 5,
        stdout: { digest, bytes: stdout },
      });
    }),
  );

  it.effect("reads an approved sealed file without starting a command", () =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture();
      const read = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.read("read_fixture"),
      ).pipe(
        Effect.provideService(CandidateGuestAdapter, {
          execute: (request) => Effect.succeed({ ...report(request), exitCode: 0 }),
          abort: () => Effect.void,
        }),
      );
      expect(read.launch).toEqual({ kind: "read", path: "R:\\source\\fixture.txt" });
      expect(read.commandLine).toBeNull();
      expect(read.guestToken).toBe("local-system");
      expect(read.writableScope).toBe("not-enforced");
      expect(read.ambientCredentials).toBe("not-evaluated");
    }),
  );

  it.effect("rejects a privileged read misreported as a restricted process", () =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture();
      const error = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.read("read_fixture"),
      ).pipe(
        Effect.provideService(CandidateGuestAdapter, {
          execute: (request) =>
            Effect.succeed({
              ...report(request),
              exitCode: 0,
              guestToken: "restricted",
              writableScope: "scratch-only",
              ambientCredentials: "absent",
            }),
          abort: () => Effect.void,
        }),
        Effect.flip,
      );
      expect(error.detail).toContain("Guest supervisor evidence");
    }),
  );

  it.effect("rejects profile substitution, an unapproved command, and undeclared stages", () =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture();
      const attempts = [
        withCandidateRunner(snapshot, { ...profile, manifest: new Uint8Array([0]) }, (guest) =>
          guest.exec("verify_cmd"),
        ),
        withCandidateRunner({ ...snapshot, pinnedCommand: "exit /b 0" }, profile, (guest) =>
          guest.exec("verify_cmd"),
        ),
        withCandidateRunner(snapshot, profile, (guest) => guest.exec("unapproved")),
      ];
      const errors = yield* Effect.forEach(attempts, (attempt) =>
        attempt.pipe(
          Effect.provideService(CandidateGuestAdapter, {
            execute: () => Effect.die("unapproved input reached the adapter"),
            abort: () => Effect.void,
          }),
          Effect.flip,
        ),
      );
      expect(errors.map((error) => error.detail)).toEqual([
        "Runner manifest does not match the sealed snapshot.",
        "The runner stage does not execute the exact pinned command.",
        "Guest stage is not approved for this operation.",
      ]);
    }),
  );

  it.effect("rejects a pinned wrapper that omits the approved Cargo target", () =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture({
        command: "verify-rust.cmd",
        env: { SYSTEMROOT: launch.env.SYSTEMROOT, TEMP: launch.env.TEMP },
      });
      const error = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.exec("verify_cmd"),
      ).pipe(
        Effect.provideService(CandidateGuestAdapter, {
          execute: (request) => Effect.succeed(report(request)),
          abort: () => Effect.void,
        }),
        Effect.flip,
      );
      expect(error.detail).toContain("stage policy");
    }),
  );

  it.effect("passes the digest-bound scratch target to the approved wrapper unchanged", () =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture({ command: "verify-rust.cmd" });
      const result = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.exec("verify_cmd"),
      ).pipe(
        Effect.provideService(CandidateGuestAdapter, {
          execute: (request) => Effect.succeed(report(request)),
          abort: () => Effect.void,
        }),
      );
      expect(result.runnerManifestDigest).toBe(snapshot.runnerManifestDigest);
      expect(result.launch).toMatchObject({
        argv: ["/d", "/s", "/c", "verify-rust.cmd"],
        env: { CARGO_TARGET_DIR: "S:\\scratch\\cargo-target" },
      });
    }),
  );

  it.effect("rejects a profile requiring an external service", () =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture({ externalServices: "required" });
      const error = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.exec("verify_cmd"),
      ).pipe(
        Effect.provideService(CandidateGuestAdapter, {
          execute: () => Effect.die("external service policy reached the adapter"),
          abort: () => Effect.void,
        }),
        Effect.flip,
      );
      expect(error.detail).toBe("Invalid runner manifest.");
    }),
  );

  it.effect.each([
    { readPath: "R:\\source\\..\\outside.txt" },
    { readPath: "\\\\server\\share\\file" },
    { env: { ...launch.env, PATH: "T:\\tools;C:\\unsealed" } },
    { env: { ...launch.env, CARGO_TARGET_DIR: "R:\\source\\target" } },
    { env: { ...launch.env, EC_TEST_API_TOKEN: "fixture only" } },
  ])("rejects outside or ambient launch inputs (%o)", (options) =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture(options);
      const error = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.exec("verify_cmd"),
      ).pipe(
        Effect.provideService(CandidateGuestAdapter, {
          execute: () => Effect.die("unsafe policy reached the adapter"),
          abort: () => Effect.void,
        }),
        Effect.flip,
      );
      expect(error.detail).toContain("stage policy");
    }),
  );

  it.effect.each([
    { imageDigest: sha("f") },
    { launch: { ...launch, argv: ["/c", "exit 0"] } },
    { networkAdapters: 1 },
    { mediaBacking: "os-disk-acl" },
    { guestToken: "local-system" },
    { writableScope: "unrestricted" },
    { ambientCredentials: "unknown" },
    { media: [] },
    { media: undefined },
    { limits: { lifetimeMs: 0 } },
    { commandLine: "a substituted command line" },
    { output: "truncated" },
    { stdout: new Uint8Array(128) },
    { cleanup: "unknown" },
  ])("rejects incomplete or mismatched supervisor evidence (%o)", (changes) =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture();
      const aborted = yield* Deferred.make<string>();
      const error = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.exec("verify_cmd"),
      ).pipe(
        Effect.provideService(CandidateGuestAdapter, {
          execute: (request) =>
            Effect.succeed({ ...report(request), ...changes } as CandidateGuestReport),
          abort: (id) => Deferred.succeed(aborted, id).pipe(Effect.asVoid),
        }),
        Effect.flip,
      );
      expect(error.detail).toContain("Guest supervisor evidence");
      expect(yield* Deferred.isDone(aborted)).toBe(true);
    }),
  );

  it.effect("bounds a lost supervisor response and waits for abort confirmation", () =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture();
      const started = yield* Deferred.make<string>();
      const stopped = yield* Deferred.make<string>();
      const fiber = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.exec("verify_cmd"),
      ).pipe(
        Effect.provideService(CandidateGuestAdapter, {
          execute: (request) =>
            Deferred.succeed(started, request.invocationId).pipe(Effect.andThen(Effect.never)),
          abort: (id) => Deferred.succeed(stopped, id).pipe(Effect.asVoid),
        }),
        Effect.flip,
        Effect.forkChild,
      );
      const id = yield* Deferred.await(started);
      yield* TestClock.adjust("31 seconds");
      const failure = yield* Fiber.join(fiber);
      expect(failure.detail).toContain("before the deadline");
      expect(yield* Deferred.await(stopped)).toBe(id);
    }),
  );

  it.effect("tombstones an invocation when its caller is interrupted", () =>
    Effect.gen(function* () {
      const { profile, snapshot } = yield* fixture();
      const started = yield* Deferred.make<string>();
      const stopped = yield* Deferred.make<string>();
      const fiber = yield* withCandidateRunner(snapshot, profile, (guest) =>
        guest.exec("verify_cmd"),
      ).pipe(
        Effect.provideService(CandidateGuestAdapter, {
          execute: (request) =>
            Deferred.succeed(started, request.invocationId).pipe(Effect.andThen(Effect.never)),
          abort: (id) => Deferred.succeed(stopped, id).pipe(Effect.asVoid),
        }),
        Effect.forkChild,
      );
      const id = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(yield* Deferred.await(stopped)).toBe(id);
    }),
  );
});
