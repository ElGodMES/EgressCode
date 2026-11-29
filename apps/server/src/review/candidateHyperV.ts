// @effect-diagnostics nodeBuiltinImport:off -- Native Windows staging and a cleanup worker that outlives an interrupted Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { ReviewVerificationError } from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  CandidateGuestAdapter,
  type CandidateGuest,
  type CandidateGuestReport,
  type CandidateGuestRequest,
  type CandidateRunnerMedia,
  type CandidateRunnerProfile,
  withCandidateRunner,
} from "./candidateRunner.ts";

const isReviewVerificationError = Schema.is(ReviewVerificationError);
const SHA256 = /^[0-9a-f]{64}$/;
const GIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_HELPER_BYTES = 256 * 1024;
const MAX_BLOB = 128 * 1024 ** 2;
const MAX_TRANSFER = 2 * 1024 ** 3;
const GUEST_MEDIA_ROOT = /^C:\\EcSealed\\[a-z][a-z0-9-]{0,31}$/i;
const SCRATCH = "S:\\scratch";
const ROOT = "C:\\Windows";
const COMMAND = [
  "$ErrorActionPreference='Stop'",
  "$u=[Text.UTF8Encoding]::new($false,$true)",
  "$script=$u.GetString([Convert]::FromBase64String([Console]::ReadLine()))",
  "$data=$u.GetString([Convert]::FromBase64String([Console]::ReadLine()))",
  "& ([ScriptBlock]::Create($script)) ($data | ConvertFrom-Json)",
].join(";");

interface MediaFile {
  readonly guestPath: string;
  readonly mode: "100644" | "100755";
  readonly digest: string;
  readonly size: number;
}

interface ToolMedia {
  readonly guestRoot: string;
  readonly files: ReadonlyArray<MediaFile>;
}

// Server-owned authorization. Resolve this from the original team/item persisted policy,
// never from a candidate request or from the candidate checkout.
export interface CandidateHyperVAuthorization {
  readonly teamId: string;
  readonly checklistItemId: string;
  readonly originalRoot: string;
  readonly baseCommit: string;
  readonly pinnedCommand: string;
  readonly profileDigest: string;
  readonly runnerManifestDigest: string;
  readonly imageDigest: string;
  readonly guestHelperDigest: string;
  readonly supervisorDigest: string;
  readonly verifierDigest: string;
  readonly toolchainDigest: string;
  readonly candidateGuestRoot: string;
  readonly baseGuestRoot: string;
  readonly dependencyGuestRoot: string;
  readonly verifier: ToolMedia;
  readonly toolchain: ToolMedia;
}

interface StoredSnapshot {
  readonly inputId: string;
  readonly profileDigest: string;
  readonly baseCommit: string;
  readonly baseFiles: ReadonlyArray<MediaFile>;
  readonly candidateFiles: ReadonlyArray<MediaFile>;
  readonly externalFiles: ReadonlyArray<MediaFile>;
  readonly guestRoot: string;
}

// The host must implement restore via the sealed snapshot verifier, not by deserializing a
// caller-provided snapshot. The corresponding blob reader must be team-scoped.
export interface CandidateHyperVSnapshotHandoff<R> {
  readonly restore: (
    authorization: CandidateHyperVAuthorization,
    inputId: string,
  ) => Effect.Effect<StoredSnapshot, ReviewVerificationError, R>;
  readonly readArtifact: (digest: string) => Effect.Effect<Uint8Array, ReviewVerificationError, R>;
}

// Local operator configuration, not request fields. Use canonical fixed NTFS paths with
// protected ancestor entries and operator-owned working directories.
export interface CandidateHyperVHost {
  readonly workRoot: string;
  readonly imageRoot: string;
  readonly credentialFile: string;
  readonly supervisorFile: string;
  readonly guestHelperFile: string;
}

interface PreparedMedia {
  readonly descriptor: CandidateRunnerMedia;
  readonly files: ReadonlyArray<MediaFile>;
}

function failure(detail: string) {
  return new ReviewVerificationError({ operation: "candidateHyperV", detail });
}

function sha256(bytes: Uint8Array) {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

export const verifyCandidateArtifact = Effect.fn("CandidateHyperV.verifyArtifact")(function* (
  digest: string,
  size: number,
  bytes: Uint8Array,
) {
  if (!SHA256.test(digest) || size !== bytes.byteLength || size > MAX_BLOB) {
    return yield* failure("Candidate artifact has an invalid digest or byte length.");
  }
  const pinned = Buffer.from(bytes);
  if (sha256(pinned) !== digest) return yield* failure("Candidate artifact digest mismatch.");
  return pinned;
});

function relativeGuestPath(guestPath: string, guestRoot: string) {
  if (guestPath.slice(0, guestRoot.length + 1).toUpperCase() !== guestRoot.toUpperCase() + "\\") {
    return null;
  }
  const relative = guestPath.slice(guestRoot.length + 1);
  if (
    relative.length === 0 ||
    relative
      .split("\\")
      .some(
        (part) =>
          part.length === 0 ||
          /[. ]$|[<>:"/|?*\u0000-\u001f]/u.test(part) ||
          /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(part),
      )
  )
    return null;
  return relative;
}

function makeMedia(
  kind: CandidateRunnerMedia["kind"],
  guestRoot: string,
  input: ReadonlyArray<MediaFile>,
): PreparedMedia | null {
  if (!GUEST_MEDIA_ROOT.test(guestRoot) || input.length > 100_000) return null;
  const files = input.map(({ guestPath, mode, digest, size }) => ({
    guestPath,
    mode,
    digest,
    size,
  }));
  files.sort((left, right) =>
    Buffer.compare(Buffer.from(left.guestPath), Buffer.from(right.guestPath)),
  );
  const seen = new Set<string>();
  const directorySpellings = new Map<string, string>();
  let sizeBytes = 0;
  for (const file of files) {
    const relative = relativeGuestPath(file.guestPath, guestRoot);
    if (
      relative === null ||
      !["100644", "100755"].includes(file.mode) ||
      !SHA256.test(file.digest) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > MAX_BLOB
    )
      return null;
    const key = relative.toUpperCase();
    if (seen.has(key) || directorySpellings.has(key)) return null;
    seen.add(key);
    for (
      let index = relative.indexOf("\\");
      index >= 0;
      index = relative.indexOf("\\", index + 1)
    ) {
      const spelling = relative.slice(0, index);
      const parent = spelling.toUpperCase();
      const existing = directorySpellings.get(parent);
      if (seen.has(parent) || (existing !== undefined && existing !== spelling)) return null;
      directorySpellings.set(parent, spelling);
    }
    sizeBytes += file.size;
    if (sizeBytes > MAX_TRANSFER) return null;
  }
  // Array framing preserves every path, mode, digest and byte count, including empty files.
  const manifest = Buffer.from(JSON.stringify([1, kind, guestRoot, files]));
  return {
    descriptor: {
      kind,
      guestRoot,
      digest: sha256(manifest),
      sizeBytes: sizeBytes + manifest.length,
    },
    files,
  };
}

// Operator tooling can calculate the exact media digest with this function before approving it.
export function candidateHyperVMediaDigest(
  kind: CandidateRunnerMedia["kind"],
  guestRoot: string,
  files: ReadonlyArray<MediaFile>,
) {
  return makeMedia(kind, guestRoot, files)?.descriptor.digest;
}

function powershellExe(systemRoot: string | undefined) {
  if (!systemRoot || !/^[a-z]:\\[a-z0-9 _.-]+$/i.test(systemRoot)) return null;
  return NodePath.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

interface HostResponse {
  readonly cleanup: boolean;
  readonly status?: "command-timeout";
  readonly elapsedMs?: number;
  readonly vmId?: string;
  readonly error?: string;
  readonly mediaBacking?: "hyper-v-virtual-dvd";
  readonly guestToken?: "restricted" | "local-system";
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

interface HostWorker {
  readonly result: Promise<HostResponse>;
  readonly closed: Promise<void>;
  readonly stop: () => void;
}

function startHost(executable: string, supervisorBase64: string, data: unknown, maxBytes: number) {
  const worker = NodeChildProcess.spawn(
    executable,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", COMMAND],
    {
      cwd: NodePath.win32.dirname(executable),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const closed = new Promise<void>((resolve) => worker.once("close", () => resolve()));
  const result = new Promise<HostResponse>((resolve, reject) => {
    const parts: Buffer[] = [];
    let length = 0;
    let errors = 0;
    let processError = false;
    worker.on("error", () => {
      processError = true;
    });
    worker.stdin.on("error", () => {
      processError = true;
    });
    worker.stdout.on("data", (part: Buffer) => {
      length += part.byteLength;
      if (length <= maxBytes) parts.push(part);
    });
    worker.stderr.on("data", (part: Buffer) => {
      errors += part.byteLength;
    });
    worker.on("close", (code) => {
      if (processError || code !== 0 || length > maxBytes || errors > 0) {
        reject(failure("Hyper-V supervisor terminated without a bounded cleanup response."));
        return;
      }
      try {
        const response: unknown = JSON.parse(Buffer.concat(parts).toString("utf8").trim());
        if (
          typeof response !== "object" ||
          response === null ||
          !("cleanup" in response) ||
          typeof response.cleanup !== "boolean"
        )
          throw new Error("Malformed host response");
        resolve({ ...response, cleanup: response.cleanup });
      } catch {
        reject(failure("Hyper-V supervisor did not return a valid cleanup response."));
      }
    });
    worker.stdin.end(
      supervisorBase64 + "\n" + Buffer.from(JSON.stringify(data)).toString("base64") + "\n",
    );
  });
  // Interruptions can detach the Effect before the worker returns.
  void result.catch(() => undefined);
  return {
    result,
    closed,
    stop: () => {
      if (worker.pid !== undefined && worker.exitCode === null && worker.signalCode === null) {
        worker.kill();
      }
    },
  } satisfies HostWorker;
}

export async function recoverHyperVRun(
  worker: HostWorker,
  recover: () => HostWorker,
  within: <A>(work: Promise<A>, ms: number) => Promise<A | undefined> = withinHostDeadline,
) {
  const original = await within(
    worker.result.catch(() => undefined),
    1_500,
  );
  if (original?.cleanup === true) return;

  const cleanup = recover();
  try {
    const response = await within(cleanup.result, 20_000);
    if (!response?.cleanup || response.error !== undefined) {
      throw errorFromHost(response ?? { cleanup: false, error: "Hyper-V recovery timed out." });
    }
  } finally {
    await stopAndConfirmHostWorker(
      cleanup,
      "Hyper-V recovery worker exit could not be confirmed. The run directory was retained.",
      within,
    );
  }
  // Recovery has serialized against VM allocation. Do not unlink the abort marker while
  // the original supervisor is still able to proceed.
  await stopAndConfirmHostWorker(
    worker,
    "Hyper-V supervisor exit could not be confirmed. The run directory was retained.",
    within,
  );
}

async function stopAndConfirmHostWorker(
  worker: HostWorker,
  unconfirmed: string,
  within = withinHostDeadline,
) {
  try {
    worker.stop();
  } catch {
    // Exit can race the stop request. Confirm closure either way.
  }
  const closed = await within(
    worker.closed.then(
      () => true,
      () => false,
    ),
    3_000,
  );
  if (!closed) throw failure(unconfirmed);
}

async function withinHostDeadline<A>(work: Promise<A>, ms: number): Promise<A | undefined> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      NodeTimersPromises.setTimeout(ms, undefined, { signal: timer.signal }),
    ]);
  } finally {
    timer.abort();
  }
}

const hostEffect = Effect.fn("CandidateHyperV.hostOperation")(function* <A>(
  message: string,
  run: () => Promise<A>,
) {
  return yield* Effect.tryPromise({
    try: run,
    catch: (cause) => (isReviewVerificationError(cause) ? cause : failure(message)),
  });
});

export const runHyperVHostCheck = Effect.fn("CandidateHyperV.checkHost")(function* (
  mode: "preflight" | "paths",
  start: () => HostWorker,
) {
  const message =
    mode === "preflight"
      ? "Could not run the Hyper-V preflight."
      : "Could not validate Hyper-V operator paths.";
  const check = mode === "preflight" ? "Hyper-V preflight" : "Hyper-V operator path check";
  const unconfirmed = check + " worker exit could not be confirmed.";
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const worker = yield* Effect.try({ try: start, catch: () => failure(message) });
      return yield* restore(
        hostEffect(message, () => worker.result).pipe(
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () => failure(check + " timed out."),
          }),
        ),
      ).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : hostEffect(unconfirmed, () => stopAndConfirmHostWorker(worker, unconfirmed)),
        ),
      );
    }),
  );
});

function errorFromHost(result: HostResponse) {
  // Host script emits only fixed operator diagnostics. Never forward guest/job output as errors.
  return failure(
    typeof result.error === "string" && /^[A-Za-z0-9 .:-]{1,160}$/.test(result.error)
      ? result.error
      : "Hyper-V supervisor could not complete the candidate stage.",
  );
}

export function commandTimeoutFromHost(result: HostResponse, deadlineMs: number) {
  if (
    result.cleanup !== true ||
    result.status !== "command-timeout" ||
    typeof result.vmId !== "string" ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(result.vmId) ||
    typeof result.elapsedMs !== "number" ||
    !Number.isSafeInteger(result.elapsedMs) ||
    result.elapsedMs < deadlineMs ||
    result.error !== undefined ||
    result.exitCode !== undefined ||
    result.stdout !== undefined ||
    result.stderr !== undefined
  )
    return;
  return new ReviewVerificationError({
    operation: "candidateHyperV.commandTimeout",
    detail: "Guest command deadline elapsed. Hyper-V confirmed VM destruction.",
  });
}

const readHelper = Effect.fn("CandidateHyperV.readHelper")(function* (
  file: string | URL,
  digest: string,
) {
  return yield* hostEffect("Could not read the installed Hyper-V helper.", async () => {
    const handle = await NodeFSP.open(file, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_HELPER_BYTES) {
        throw failure("Installed Hyper-V helper must be a bounded regular file.");
      }
      const buffer = Buffer.alloc(MAX_HELPER_BYTES + 1);
      let length = 0;
      while (length < buffer.byteLength) {
        const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const bytes = buffer.subarray(0, length);
      if (length > MAX_HELPER_BYTES || sha256(bytes) !== digest) {
        throw failure("Installed Hyper-V helper digest does not match the approved profile.");
      }
      return bytes;
    } finally {
      await handle.close();
    }
  });
});

export const preflightCandidateHyperV = Effect.fn("CandidateHyperV.preflight")(function* (
  file: string | URL,
  approvedDigest: string,
) {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const executable = powershellExe(env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR);
  if (platform !== "win32" || executable === null) {
    return yield* failure("Candidate Hyper-V requires Windows and Windows PowerShell.");
  }
  const supervisor = (yield* readHelper(file, approvedDigest)).toString("base64");
  // Hold the authenticated source, not its pathname, even for a later recovery worker.
  const start = (data: unknown, maxBytes: number) =>
    startHost(executable, supervisor, data, maxBytes);
  const result = yield* runHyperVHostCheck("preflight", () => start({ mode: "preflight" }, 4096));
  if (result.cleanup !== true || result.error !== undefined) return yield* errorFromHost(result);
  return start;
});

async function removeRunDirectory(root: string, directory: string) {
  const relative = NodePath.win32.relative(root, directory);
  if (!/^ec-candidate-[A-Za-z0-9]+$/.test(relative)) {
    throw failure("The candidate stage directory is outside its dedicated working root.");
  }
  const canonical = await NodeFSP.realpath(directory).catch(() => undefined);
  if (canonical === undefined) {
    // A previous abort or the stage finalizer may have already removed it.
    await NodeFSP.lstat(directory).then(
      () => {
        throw failure("The candidate stage directory cannot be resolved.");
      },
      (cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
      },
    );
    return;
  }
  if (canonical.toUpperCase() !== directory.toUpperCase()) {
    throw failure("The candidate stage directory is a redirected path.");
  }
  await NodeFSP.rm(canonical, { recursive: true, force: false });
}

interface Invocation {
  canceled: boolean;
  directory?: string;
  worker?: HostWorker;
  confirmed: boolean;
}

export const withHyperVCandidateRunner = Effect.fn("CandidateHyperV.withRunner")(function* <
  A,
  R,
  S,
>(
  authorization: CandidateHyperVAuthorization,
  inputId: string,
  profile: CandidateRunnerProfile,
  handoff: CandidateHyperVSnapshotHandoff<S>,
  hostConfig: CandidateHyperVHost,
  run: (guest: CandidateGuest) => Effect.Effect<A, ReviewVerificationError, R>,
) {
  const host = { ...hostConfig };
  const auth = structuredClone(authorization);
  const approvedProfile = { digest: profile.digest, manifest: Uint8Array.from(profile.manifest) };
  if (
    !auth.teamId ||
    !auth.checklistItemId ||
    !NodePath.win32.isAbsolute(auth.originalRoot) ||
    !auth.pinnedCommand ||
    !GIT_OID.test(auth.baseCommit) ||
    ![
      inputId,
      auth.profileDigest,
      auth.runnerManifestDigest,
      auth.imageDigest,
      auth.guestHelperDigest,
      auth.supervisorDigest,
      auth.verifierDigest,
      auth.toolchainDigest,
    ].every((digest) => SHA256.test(digest)) ||
    auth.profileDigest !== approvedProfile.digest ||
    sha256(approvedProfile.manifest) !== auth.runnerManifestDigest
  )
    return yield* failure("Candidate profile is not authorized for the original team and item.");

  const snapshot = yield* handoff.restore(auth, inputId);
  if (
    snapshot.inputId !== inputId ||
    snapshot.profileDigest !== auth.profileDigest ||
    snapshot.baseCommit !== auth.baseCommit ||
    snapshot.guestRoot !== auth.candidateGuestRoot
  )
    return yield* failure("The restored snapshot does not match the authorized candidate binding.");

  const prepared = [
    makeMedia(
      "base",
      auth.baseGuestRoot,
      snapshot.baseFiles.map((file) => ({
        ...file,
        guestPath:
          relativeGuestPath(file.guestPath, auth.candidateGuestRoot) === null
            ? file.guestPath
            : auth.baseGuestRoot + file.guestPath.slice(auth.candidateGuestRoot.length),
      })),
    ),
    makeMedia("candidate", auth.candidateGuestRoot, snapshot.candidateFiles),
    makeMedia("verifier", auth.verifier.guestRoot, auth.verifier.files),
    makeMedia("toolchain", auth.toolchain.guestRoot, auth.toolchain.files),
    ...(snapshot.externalFiles.length > 0
      ? [makeMedia("dependencies", auth.dependencyGuestRoot, snapshot.externalFiles)]
      : []),
  ];
  if (
    prepared.some((medium) => medium === null) ||
    prepared.reduce((sum, medium) => sum + (medium?.descriptor.sizeBytes ?? 0), 0) > MAX_TRANSFER
  )
    return yield* failure("The restored snapshot has unsupported guest media.");

  const media = prepared.filter((medium) => medium !== null);
  if (
    media.find(({ descriptor }) => descriptor.kind === "verifier")?.descriptor.digest !==
      auth.verifierDigest ||
    media.find(({ descriptor }) => descriptor.kind === "toolchain")?.descriptor.digest !==
      auth.toolchainDigest
  ) {
    return yield* failure(
      "Verifier or toolchain media do not match the authorized snapshot profile.",
    );
  }
  if (
    ![
      host.workRoot,
      host.imageRoot,
      host.credentialFile,
      host.supervisorFile,
      host.guestHelperFile,
    ].every((value) => /^[A-Z]:\\[^:*?"<>|]+$/i.test(value))
  ) {
    return yield* failure("Hyper-V operator paths must be local absolute paths.");
  }
  const start = yield* preflightCandidateHyperV(host.supervisorFile, auth.supervisorDigest);
  const paths = yield* runHyperVHostCheck("paths", () => start({ mode: "paths", host }, 4096));
  if (!paths.cleanup || paths.error !== undefined) return yield* errorFromHost(paths);
  const guestHelper = yield* readHelper(host.guestHelperFile, auth.guestHelperDigest);

  const invocations = new Map<string, Invocation>();
  const getInvocation = (id: string) => {
    const prior = invocations.get(id);
    if (prior) return prior;
    const invocation: Invocation = { canceled: false, confirmed: false };
    invocations.set(id, invocation);
    return invocation;
  };

  const execute = Effect.fn("CandidateHyperV.execute")(function* (request: CandidateGuestRequest) {
    const { stage, ...identity } = request;
    const invocation = getInvocation(request.invocationId);
    if (
      invocation.canceled ||
      invocation.directory !== undefined ||
      identity.imageDigest !== auth.imageDigest ||
      identity.guestHelperDigest !== auth.guestHelperDigest ||
      identity.supervisorDigest !== auth.supervisorDigest ||
      identity.scratchRoot !== SCRATCH ||
      (stage.launch.kind === "exec" &&
        (stage.launch.env.SYSTEMROOT !== ROOT ||
          stage.launch.env.TEMP !== SCRATCH ||
          stage.launch.env.TMP !== SCRATCH))
    )
      return yield* failure("The run does not match the approved Hyper-V image or stage policy.");

    const provision = Effect.gen(function* () {
      const directory = yield* hostEffect(
        "Could not reserve a private VM run directory.",
        async () => {
          const canonical = await NodeFSP.realpath(host.workRoot);
          if (canonical.toUpperCase() !== NodePath.win32.resolve(host.workRoot).toUpperCase()) {
            throw failure("Hyper-V staging root cannot be a redirected path.");
          }
          const reserved = await NodeFSP.mkdtemp(NodePath.win32.join(canonical, "ec-candidate-"));
          invocation.directory = reserved;
          return reserved;
        },
      ).pipe(Effect.uninterruptible);
      yield* hostEffect("Could not stage the pinned guest helper.", () =>
        NodeFSP.writeFile(NodePath.win32.join(directory, "guest.ps1"), guestHelper, { flag: "wx" }),
      ).pipe(Effect.uninterruptible);
      let index = 0;
      const transfers: Array<Pick<MediaFile, "guestPath" | "digest" | "size"> & { name: string }> =
        [];
      for (const medium of media) {
        for (const file of medium.files) {
          if (invocation.canceled)
            return yield* failure("Candidate stage was canceled during staging.");
          const bytes = yield* handoff.readArtifact(file.digest);
          const pinned = yield* verifyCandidateArtifact(file.digest, file.size, bytes);
          const name = "blob-" + index++;
          yield* hostEffect("Could not stage sealed candidate bytes.", () =>
            NodeFSP.writeFile(NodePath.win32.join(directory, name), pinned, { flag: "wx" }),
          ).pipe(Effect.uninterruptible);
          transfers.push({ name, guestPath: file.guestPath, digest: file.digest, size: file.size });
        }
      }
      if (invocation.canceled)
        return yield* failure("Candidate stage was canceled before VM creation.");
      const readPath = stage.launch.kind === "read" ? stage.launch.path : undefined;
      const readFile =
        readPath === undefined ? undefined : transfers.find((file) => file.guestPath === readPath);
      if (readPath !== undefined && !readFile)
        return yield* failure("Requested read path is absent from the sealed manifest.");
      const result = yield* hostEffect("Candidate Hyper-V stage execution failed.", () => {
        invocation.worker = start(
          {
            mode: "run",
            host,
            directory,
            request,
            transfers,
          },
          8192 + 2 * request.limits.maxOutputBytes,
        );
        return invocation.worker.result.then((report) => {
          invocation.confirmed = report.cleanup;
          return report;
        });
      });
      if (stage.launch.kind === "exec") {
        const timeout = commandTimeoutFromHost(result, request.limits.commandTimeoutMs);
        if (timeout) return yield* timeout;
      }
      if (
        !result.cleanup ||
        result.status !== undefined ||
        result.error !== undefined ||
        typeof result.vmId !== "string" ||
        result.mediaBacking !== "hyper-v-virtual-dvd" ||
        result.guestToken !== (stage.launch.kind === "read" ? "local-system" : "restricted") ||
        typeof result.stdout !== "string" ||
        typeof result.stderr !== "string" ||
        typeof result.exitCode !== "number"
      )
        return yield* errorFromHost(result);
      const stdout = Buffer.from(result.stdout, "base64");
      const stderr = Buffer.from(result.stderr, "base64");
      if (
        stdout.toString("base64") !== result.stdout ||
        stderr.toString("base64") !== result.stderr
      )
        return yield* failure("Hyper-V supervisor returned invalid Base64 output.");
      if (readFile && (stdout.byteLength !== readFile.size || sha256(stdout) !== readFile.digest))
        return yield* failure("Hyper-V read differs from the sealed file.");
      return {
        ...identity,
        launch: stage.launch,
        hypervisor: "hyper-v",
        vmId: result.vmId,
        osDisk: "fresh-differencing",
        scratchDisk: "fresh-private",
        mediaAccess: "read-only",
        mediaBacking: result.mediaBacking,
        networkAdapters: 0,
        hostShares: 0,
        guestToken: result.guestToken,
        writableScope: result.guestToken === "restricted" ? "scratch-only" : "not-enforced",
        ambientCredentials: result.guestToken === "restricted" ? "absent" : "not-evaluated",
        cleanup: "destroyed",
        output: "complete",
        exitCode: result.exitCode,
        stdout,
        stderr,
      } satisfies CandidateGuestReport;
    });
    return yield* provision.pipe(
      Effect.onExit(() => {
        const directory = invocation.directory;
        if (directory === undefined || (invocation.worker !== undefined && !invocation.confirmed)) {
          return Effect.void;
        }
        return hostEffect("Could not remove the private Hyper-V staging directory.", () =>
          removeRunDirectory(host.workRoot, directory),
        );
      }),
    );
  });

  const abort = Effect.fn("CandidateHyperV.abort")(function* (id: string) {
    const invocation = getInvocation(id);
    invocation.canceled = true;
    const directory = invocation.directory;
    const worker = invocation.worker;
    if (directory === undefined || worker === undefined) return;
    yield* hostEffect("Hyper-V supervisor could not confirm cancellation cleanup.", async () => {
      try {
        await NodeFSP.writeFile(NodePath.win32.join(directory, "abort"), "", { flag: "wx" });
      } catch (cause) {
        if (!invocation.confirmed && (cause as NodeJS.ErrnoException).code !== "EEXIST")
          throw cause;
      }
      await recoverHyperVRun(worker, () =>
        start(
          {
            mode: "cleanup",
            invocationId: id,
            workRoot: host.workRoot,
            directory,
          },
          4096,
        ),
      );
      invocation.confirmed = true;
      await removeRunDirectory(host.workRoot, directory);
    });
  });

  // The handoff environment belongs to trusted composition. Capture it for the adapter port.
  const context = yield* Effect.context<S>();
  return yield* withCandidateRunner(
    {
      inputId,
      profileDigest: auth.profileDigest,
      runnerManifestDigest: auth.runnerManifestDigest,
      pinnedCommand: auth.pinnedCommand,
      media: media.map((medium) => medium.descriptor),
    },
    approvedProfile,
    run,
  ).pipe(
    Effect.provideService(CandidateGuestAdapter, {
      execute: (request) => execute(request).pipe(Effect.provide(context)),
      abort,
      setupAllowanceMs: 240_000,
    }),
  );
});
