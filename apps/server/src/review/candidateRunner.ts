import { ReviewVerificationError } from "@egresscode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_STAGE_MS = 10 * 60 * 1000;
const SUPERVISOR_ALLOWANCE_MS = 30_000;
const SHA256 = /^[0-9a-f]{64}$/;
const STAGE_ID = /^[a-z][a-z0-9_]{0,63}$/;
const ENV_KEYS = new Set([
  "SYSTEMROOT",
  "WINDIR",
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "CARGO_HOME",
  "CARGO_TARGET_DIR",
  "CARGO_NET_OFFLINE",
  "RUSTUP_HOME",
  "RUSTUP_TOOLCHAIN",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "CI",
  "NO_COLOR",
  "NODE_DISABLE_COMPILE_CACHE",
]);

const Launch = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("exec"),
    executable: Schema.String,
    argv: Schema.Array(Schema.String),
    cwd: Schema.String,
    env: Schema.Record(Schema.String, Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("read"), path: Schema.String }),
]);

const Stage = Schema.Struct({
  launch: Launch,
  timeoutMs: Schema.Number,
  maxOutputBytes: Schema.Number,
});

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    externalServices: Schema.Literal("none"),
    imageDigest: Schema.String,
    guestHelperDigest: Schema.String,
    supervisorDigest: Schema.String,
    windowsRoot: Schema.String,
    scratchRoot: Schema.String,
    stages: Schema.Record(Schema.String, Stage),
  }),
);

export interface CandidateRunnerMedia {
  readonly kind: "base" | "candidate" | "verifier" | "toolchain" | "dependencies";
  readonly digest: string;
  readonly sizeBytes: number;
  readonly guestRoot: string;
}

export interface CandidateRunnerSnapshot {
  readonly inputId: string;
  readonly profileDigest: string;
  readonly runnerManifestDigest: string;
  readonly pinnedCommand: string;
  readonly media: ReadonlyArray<CandidateRunnerMedia>;
}

export interface CandidateRunnerProfile {
  readonly digest: string;
  readonly manifest: Uint8Array;
}

export interface CandidateGuestRequest {
  readonly invocationId: string;
  readonly stageId: string;
  readonly inputId: string;
  readonly profileDigest: string;
  readonly runnerManifestDigest: string;
  readonly imageDigest: string;
  readonly guestHelperDigest: string;
  readonly supervisorDigest: string;
  readonly media: ReadonlyArray<CandidateRunnerMedia>;
  readonly stage: typeof Stage.Type;
  readonly scratchRoot: string;
  readonly commandLine: string | null;
  readonly limits: CandidateGuestLimits;
}

interface CandidateGuestLimits {
  readonly commandTimeoutMs: number;
  readonly lifetimeMs: number;
  readonly memoryMiB: number;
  readonly vcpus: number;
  readonly scratchBytes: number;
  readonly maxOutputBytes: number;
}

export interface CandidateGuestReport extends Omit<CandidateGuestRequest, "stage"> {
  readonly launch: typeof Launch.Type;
  readonly hypervisor: "hyper-v";
  readonly vmId: string;
  readonly osDisk: "fresh-differencing";
  readonly scratchDisk: "fresh-private";
  readonly mediaAccess: "read-only";
  readonly mediaBacking: "hyper-v-virtual-dvd";
  readonly networkAdapters: 0;
  readonly hostShares: 0;
  readonly guestToken: "restricted" | "local-system";
  readonly writableScope: "scratch-only" | "not-enforced";
  readonly ambientCredentials: "absent" | "not-evaluated";
  readonly cleanup: "destroyed";
  readonly output: "complete";
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

/**
 * Installed by trusted host composition only. The supervisor must pin and verify protected
 * backing objects through use, resolve reads without reparse escapes, and enforce quotas and
 * deadlines independently of this process. Report actual observations after VM destruction from
 * outside the guest job, never from job output.
 */
export class CandidateGuestAdapter extends Context.Service<
  CandidateGuestAdapter,
  {
    readonly setupAllowanceMs?: number;
    readonly execute: (
      request: CandidateGuestRequest,
    ) => Effect.Effect<CandidateGuestReport, ReviewVerificationError>;
    // Tombstone before acknowledging, even if execute has not started or its reply was lost.
    readonly abort: (invocationId: string) => Effect.Effect<void, ReviewVerificationError>;
  }
>()("ec/review/candidateRunner/CandidateGuestAdapter") {}

interface CandidateOutput {
  readonly bytes: Uint8Array;
  readonly digest: string;
}

export interface CandidateGuestEvidence extends Omit<CandidateGuestReport, "stdout" | "stderr"> {
  readonly stdout: CandidateOutput;
  readonly stderr: CandidateOutput;
}

export interface CandidateGuest {
  readonly exec: (
    stageId: string,
  ) => Effect.Effect<CandidateGuestEvidence, ReviewVerificationError>;
  readonly read: (
    stageId: string,
  ) => Effect.Effect<CandidateGuestEvidence, ReviewVerificationError>;
}

function runnerError(detail: string) {
  return new ReviewVerificationError({ operation: "candidateRunner", detail });
}

const digestBytes = Effect.fn("CandidateRunner.digestBytes")(function* (bytes: Uint8Array) {
  const digest = yield* Effect.tryPromise({
    try: () => crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)),
    catch: () => runnerError("Could not hash runner evidence."),
  });
  return Buffer.from(digest).toString("hex");
});

function validGuestPath(path: string): boolean {
  if (!/^[A-Z]:\\/i.test(path)) return false;
  return path
    .slice(3)
    .split("\\")
    .every(
      (part) =>
        part.length > 0 &&
        !/[. ]$|[<>:"/|?*\u0000-\u001f]/u.test(part) &&
        !/^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(part),
    );
}

function isUnder(path: string, root: string): boolean {
  const normalized = path.toUpperCase();
  const anchor = root.toUpperCase();
  return normalized === anchor || normalized.startsWith(anchor + "\\");
}

function positiveWithin(value: number, limit: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= limit;
}

function validMedia(media: ReadonlyArray<CandidateRunnerMedia>, windowsRoot: string): boolean {
  const kinds = new Set(media.map((entry) => entry.kind));
  if (
    media.length > 64 ||
    !["base", "candidate", "verifier", "toolchain"].every(
      (kind) => media.filter((entry) => entry.kind === kind).length === 1,
    )
  )
    return false;
  if (
    Array.from(kinds).some(
      (kind) => !["base", "candidate", "verifier", "toolchain", "dependencies"].includes(kind),
    )
  )
    return false;
  return media.every(
    (entry, index) =>
      SHA256.test(entry.digest) &&
      positiveWithin(entry.sizeBytes, Number.MAX_SAFE_INTEGER) &&
      validGuestPath(entry.guestRoot) &&
      !isUnder(entry.guestRoot, windowsRoot) &&
      !isUnder(windowsRoot, entry.guestRoot) &&
      !media
        .slice(0, index)
        .some(
          (other) =>
            isUnder(entry.guestRoot, other.guestRoot) || isUnder(other.guestRoot, entry.guestRoot),
        ),
  );
}

function validStage(
  stage: typeof Stage.Type,
  manifest: typeof Manifest.Type,
  media: ReadonlyArray<CandidateRunnerMedia>,
): boolean {
  if (
    !positiveWithin(stage.timeoutMs, MAX_STAGE_MS) ||
    !positiveWithin(stage.maxOutputBytes, MAX_OUTPUT_BYTES)
  )
    return false;
  const launch = stage.launch;
  const withinMedia = (path: string) =>
    validGuestPath(path) && media.some((entry) => isUnder(path, entry.guestRoot));
  if (launch.kind === "read") return withinMedia(launch.path);
  const isToolPath = (path: string) =>
    validGuestPath(path) &&
    (isUnder(path, manifest.windowsRoot) ||
      media.some(
        (entry) =>
          (entry.kind === "verifier" || entry.kind === "toolchain") &&
          isUnder(path, entry.guestRoot),
      ));
  const validEnv = (key: string, value: string) => {
    if (!ENV_KEYS.has(key) || value.includes("\0")) return false;
    if (key === "PATH") return value.split(";").every(isToolPath);
    if (key === "COMSPEC") return isToolPath(value);
    if (key === "SYSTEMROOT" || key === "WINDIR") return value === manifest.windowsRoot;
    if (
      ["TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CARGO_TARGET_DIR"].includes(key)
    ) {
      return validGuestPath(value) && isUnder(value, manifest.scratchRoot);
    }
    if (["CARGO_HOME", "RUSTUP_HOME", "GIT_CONFIG_GLOBAL"].includes(key)) return withinMedia(value);
    if (key === "CARGO_NET_OFFLINE") return value === "true";
    return true;
  };
  // Even a stage whose command does not mention Cargo can invoke it through a wrapper.
  return (
    Object.hasOwn(launch.env, "CARGO_TARGET_DIR") &&
    validGuestPath(launch.executable) &&
    (isUnder(launch.executable, manifest.windowsRoot) ||
      media.some(
        (entry) =>
          (entry.kind === "verifier" || entry.kind === "toolchain") &&
          isUnder(launch.executable, entry.guestRoot),
      )) &&
    withinMedia(launch.cwd) &&
    launch.argv.length <= 256 &&
    launch.argv.every((arg) => !arg.includes("\0")) &&
    Object.entries(launch.env).every(([key, value]) => validEnv(key, value))
  );
}

function matchesPinnedCommand(
  stage: typeof Stage.Type | undefined,
  windowsRoot: string,
  command: string,
): boolean {
  if (stage?.launch.kind !== "exec" || !command) return false;
  const { executable, argv } = stage.launch;
  const cmd = windowsRoot + "\\System32\\cmd.exe";
  const powershell = windowsRoot + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  if (executable.toUpperCase() === cmd.toUpperCase()) {
    return sameStrings(argv, ["/d", "/s", "/c", command]);
  }
  return (
    executable.toUpperCase() === powershell.toUpperCase() &&
    sameStrings(argv, [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(command, "utf16le").toString("base64"),
    ])
  );
}

function windowsCommandLine(launch: typeof Launch.Type, windowsRoot: string): string | null {
  if (launch.kind === "read") return null;
  const { executable, argv } = launch;
  if (executable.toUpperCase() === (windowsRoot + "\\System32\\cmd.exe").toUpperCase()) {
    // cmd /s strips the outer pair around /c. Its payload is not a CRT-escaped argument.
    if (argv.length !== 4 || !sameStrings(argv.slice(0, 3), ["/d", "/s", "/c"])) return null;
    return '"' + executable + '" /d /s /c "' + argv[3] + '"';
  }
  const quote = (arg: string) =>
    '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
  return [executable, ...argv].map(quote).join(" ");
}

function sameStrings(actual: ReadonlyArray<string>, expected: ReadonlyArray<string>): boolean {
  return (
    actual.length === expected.length && expected.every((value, index) => value === actual[index])
  );
}

function sameLaunch(actual: typeof Launch.Type, expected: typeof Launch.Type): boolean {
  if (actual.kind === "read" && expected.kind === "read") return actual.path === expected.path;
  if (actual.kind !== "exec" || expected.kind !== "exec") return false;
  return (
    actual.executable === expected.executable &&
    actual.cwd === expected.cwd &&
    sameStrings(actual.argv, expected.argv) &&
    Object.keys(actual.env).length === Object.keys(expected.env).length &&
    Object.entries(expected.env).every(
      ([key, value]) => Object.hasOwn(actual.env, key) && actual.env[key] === value,
    )
  );
}

function sameMedia(
  actual: ReadonlyArray<CandidateRunnerMedia>,
  expected: ReadonlyArray<CandidateRunnerMedia>,
): boolean {
  return (
    actual.length === expected.length &&
    expected.every((entry, index) => {
      const other = actual[index];
      return (
        other?.kind === entry.kind &&
        other.digest === entry.digest &&
        other.sizeBytes === entry.sizeBytes &&
        other.guestRoot === entry.guestRoot
      );
    })
  );
}

function validEvidence(report: CandidateGuestReport, expected: CandidateGuestRequest): boolean {
  return (
    report.invocationId === expected.invocationId &&
    report.stageId === expected.stageId &&
    report.inputId === expected.inputId &&
    report.profileDigest === expected.profileDigest &&
    report.runnerManifestDigest === expected.runnerManifestDigest &&
    report.imageDigest === expected.imageDigest &&
    report.guestHelperDigest === expected.guestHelperDigest &&
    report.supervisorDigest === expected.supervisorDigest &&
    sameMedia(report.media, expected.media) &&
    sameLaunch(report.launch, expected.stage.launch) &&
    report.commandLine === expected.commandLine &&
    report.scratchRoot === expected.scratchRoot &&
    report.limits.commandTimeoutMs === expected.limits.commandTimeoutMs &&
    report.limits.lifetimeMs === expected.limits.lifetimeMs &&
    report.limits.memoryMiB === expected.limits.memoryMiB &&
    report.limits.vcpus === expected.limits.vcpus &&
    report.limits.scratchBytes === expected.limits.scratchBytes &&
    report.limits.maxOutputBytes === expected.limits.maxOutputBytes &&
    report.hypervisor === "hyper-v" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(report.vmId) &&
    report.osDisk === "fresh-differencing" &&
    report.scratchDisk === "fresh-private" &&
    report.mediaAccess === "read-only" &&
    report.mediaBacking === "hyper-v-virtual-dvd" &&
    report.networkAdapters === 0 &&
    report.hostShares === 0 &&
    (expected.stage.launch.kind === "exec"
      ? report.guestToken === "restricted" &&
        report.writableScope === "scratch-only" &&
        report.ambientCredentials === "absent"
      : report.guestToken === "local-system" &&
        report.writableScope === "not-enforced" &&
        report.ambientCredentials === "not-evaluated") &&
    report.cleanup === "destroyed" &&
    report.output === "complete" &&
    Number.isSafeInteger(report.exitCode) &&
    report.exitCode >= -0x80000000 &&
    report.exitCode <= 0xffffffff &&
    (report.launch.kind === "exec" || report.exitCode === 0) &&
    report.stdout instanceof Uint8Array &&
    report.stderr instanceof Uint8Array &&
    report.stdout.byteLength + report.stderr.byteLength <= expected.stage.maxOutputBytes
  );
}

const runStage = Effect.fn("CandidateRunner.runStage")(function* (
  adapter: CandidateGuestAdapter["Service"],
  request: CandidateGuestRequest,
) {
  const supervise = Effect.gen(function* () {
    const report = yield* adapter.execute(structuredClone(request));
    const valid = yield* Effect.try({
      try: () => validEvidence(report, request),
      catch: () => runnerError("Guest supervisor evidence is malformed."),
    });
    if (!valid) {
      return yield* runnerError(
        "Guest supervisor evidence is incomplete or does not match the sealed launch.",
      );
    }
    const rawStdout = Uint8Array.from(report.stdout);
    const rawStderr = Uint8Array.from(report.stderr);
    const { stage, ...identity } = request;
    const provenance = structuredClone({
      ...identity,
      launch: stage.launch,
      hypervisor: report.hypervisor,
      vmId: report.vmId,
      osDisk: report.osDisk,
      scratchDisk: report.scratchDisk,
      mediaAccess: report.mediaAccess,
      mediaBacking: report.mediaBacking,
      networkAdapters: report.networkAdapters,
      hostShares: report.hostShares,
      guestToken: report.guestToken,
      writableScope: report.writableScope,
      ambientCredentials: report.ambientCredentials,
      cleanup: report.cleanup,
      output: report.output,
      exitCode: report.exitCode,
    });
    const stdout = { bytes: rawStdout, digest: yield* digestBytes(rawStdout) };
    const stderr = { bytes: rawStderr, digest: yield* digestBytes(rawStderr) };
    return { ...provenance, stdout, stderr } satisfies CandidateGuestEvidence;
  });
  return yield* supervise.pipe(
    Effect.timeoutOrElse({
      duration: request.limits.lifetimeMs,
      orElse: () =>
        runnerError("Guest supervisor did not deliver a complete result before the deadline."),
    }),
    Effect.onExit((exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : Effect.suspend(() => adapter.abort(request.invocationId)).pipe(
            Effect.timeoutOrElse({
              duration: SUPERVISOR_ALLOWANCE_MS,
              orElse: () => runnerError("Guest supervisor could not confirm cleanup."),
            }),
          ),
    ),
  );
});

export const withCandidateRunner = Effect.fn("CandidateRunner.withCandidateRunner")(function* <
  A,
  R,
>(
  snapshot: CandidateRunnerSnapshot,
  profile: CandidateRunnerProfile,
  run: (guest: CandidateGuest) => Effect.Effect<A, ReviewVerificationError, R>,
) {
  const backend = yield* Effect.serviceOption(CandidateGuestAdapter);
  if (Option.isNone(backend)) {
    return yield* runnerError("No operator-provisioned Windows guest adapter is configured.");
  }
  const sealed = structuredClone(snapshot);
  if (
    !SHA256.test(sealed.inputId) ||
    !SHA256.test(profile.digest) ||
    sealed.profileDigest !== profile.digest ||
    !SHA256.test(sealed.runnerManifestDigest) ||
    !positiveWithin(profile.manifest.byteLength, MAX_MANIFEST_BYTES)
  ) {
    return yield* runnerError("Invalid sealed guest input or approved profile identity.");
  }
  const manifestBytes = Uint8Array.from(profile.manifest);
  if ((yield* digestBytes(manifestBytes)) !== sealed.runnerManifestDigest) {
    return yield* runnerError("Runner manifest does not match the sealed snapshot.");
  }
  const manifest = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes),
    catch: () => runnerError("Runner manifest is not UTF-8."),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Manifest, { onExcessProperty: "error" })),
    Effect.mapError(() => runnerError("Invalid runner manifest.")),
  );
  if (
    ![manifest.imageDigest, manifest.guestHelperDigest, manifest.supervisorDigest].every((digest) =>
      SHA256.test(digest),
    ) ||
    !validGuestPath(manifest.windowsRoot) ||
    !validMedia(sealed.media, manifest.windowsRoot) ||
    !validGuestPath(manifest.scratchRoot) ||
    [manifest.windowsRoot, ...sealed.media.map((entry) => entry.guestRoot)].some(
      (root) => isUnder(root, manifest.scratchRoot) || isUnder(manifest.scratchRoot, root),
    ) ||
    Object.keys(manifest.stages).length > 128 ||
    !Object.entries(manifest.stages).every(
      ([id, stage]) => STAGE_ID.test(id) && validStage(stage, manifest, sealed.media),
    )
  ) {
    return yield* runnerError("Invalid guest backing objects, paths, or stage policy.");
  }
  if (
    !matchesPinnedCommand(manifest.stages.verify_cmd, manifest.windowsRoot, sealed.pinnedCommand)
  ) {
    return yield* runnerError("The runner stage does not execute the exact pinned command.");
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const execute = Effect.fn("CandidateRunner.executeApprovedStage")(function* (
        stageId: string,
        kind: (typeof Launch.Type)["kind"],
      ) {
        const stage = Object.hasOwn(manifest.stages, stageId)
          ? manifest.stages[stageId]
          : undefined;
        if (stage?.launch.kind !== kind) {
          return yield* runnerError("Guest stage is not approved for this operation.");
        }
        const commandLine = windowsCommandLine(stage.launch, manifest.windowsRoot);
        if (kind === "exec" && (commandLine === null || commandLine.length > 32766)) {
          return yield* runnerError("Guest stage has an unsupported Windows command line.");
        }
        const invocationId = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
          Effect.provide(SecureRandom.layerWebCrypto),
        );
        const fiber = yield* runStage(backend.value, {
          invocationId,
          stageId,
          inputId: sealed.inputId,
          profileDigest: sealed.profileDigest,
          runnerManifestDigest: sealed.runnerManifestDigest,
          imageDigest: manifest.imageDigest,
          guestHelperDigest: manifest.guestHelperDigest,
          supervisorDigest: manifest.supervisorDigest,
          media: sealed.media,
          scratchRoot: manifest.scratchRoot,
          commandLine,
          limits: {
            commandTimeoutMs: stage.timeoutMs,
            lifetimeMs:
              stage.timeoutMs + (backend.value.setupAllowanceMs ?? SUPERVISOR_ALLOWANCE_MS),
            memoryMiB: 8192,
            vcpus: 4,
            scratchBytes: 16 * 1024 ** 3,
            maxOutputBytes: stage.maxOutputBytes,
          },
          stage,
        }).pipe(Effect.forkIn(scope));
        return yield* Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));
      });
      return yield* run({
        exec: (id) => execute(id, "exec"),
        read: (id) => execute(id, "read"),
      });
    }),
  );
});
