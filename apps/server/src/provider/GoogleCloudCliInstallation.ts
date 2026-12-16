// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest.
import { ProviderDriverKind, type ProviderInstallState } from "@egresscode/contracts";
import { cliArchiveTarCommand } from "@egresscode/shared/cliRelease";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@egresscode/shared/shell";
import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeCrypto from "node:crypto";
import * as ServerConfig from "../config.ts";
import { openZipArchive } from "../zipArchive.ts";

const DRIVER = ProviderDriverKind.make("gemini");
const STAGING_STALE_AFTER_MS = 24 * 60 * 60_000;
// Official Google Cloud CLI bundles include bundled Python and run ~150-350 MB compressed.
const DEFAULT_MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_ARCHIVE_ENTRIES = 100_000;
const DEFAULT_MAX_EXTRACTED_BYTES = 2 * 1024 * 1024 * 1024;
const ARCHIVE_ROOT_PREFIX = "google-cloud-sdk/";
const MAX_ZIP_SYMLINK_TARGET_BYTES = 1024;
const NON_RUNTIME_ZIP_SYMLINK_PATTERN =
  /^google-cloud-sdk\/platform\/gsutil\/third_party\/([^/]+)\/(?:docs|tests)\//u;
const DOWNLOAD_TIMEOUT = "45 minutes";
const VALIDATION_TIMEOUT = "90 seconds";
const LOCAL_PROBE_TIMEOUT = "5 seconds";
const OFFICIAL_RELEASE_BASE_URL = "https://storage.googleapis.com/cloud-sdk-release";
const PINNED_VERSION = "596.0.0";

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u));
const ActiveRelease = Schema.Struct({ version: Version });
const InstalledRelease = Schema.Struct({
  version: Version,
  target: Schema.String,
  sha256: Schema.String,
});
const decodeVersion = Schema.decodeUnknownEffect(Version);
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));
const encodeActive = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));

export type GoogleCloudCliArchiveFormat = "zip" | "tar.gz";

export interface GoogleCloudCliReleaseAsset {
  readonly version: string;
  readonly target: string;
  readonly url: string;
  readonly sha256: string;
  readonly format: GoogleCloudCliArchiveFormat;
  /** Exact archive byte size when known; null caps downloads at `maxArchiveBytes`. */
  readonly archiveBytes: number | null;
}

const GOOGLE_CLOUD_CLI_RELEASES: Readonly<Record<string, GoogleCloudCliReleaseAsset>> = {
  "win32-x64": {
    version: PINNED_VERSION,
    target: "windows-x86_64",
    url: `${OFFICIAL_RELEASE_BASE_URL}/google-cloud-cli-${PINNED_VERSION}-windows-x86_64.zip`,
    sha256: "d3ec9c13944f990fc63069251175f5a431141152255ba3deac224dc1d9019bc7",
    format: "zip",
    archiveBytes: null,
  },
  "linux-x64": {
    version: PINNED_VERSION,
    target: "linux-x86_64",
    url: `${OFFICIAL_RELEASE_BASE_URL}/google-cloud-cli-${PINNED_VERSION}-linux-x86_64.tar.gz`,
    sha256: "766c7843bb19bbdad8699531532af6a7d30b7b39709a245529f92b3410fc4ea8",
    format: "tar.gz",
    archiveBytes: null,
  },
  "linux-arm64": {
    version: PINNED_VERSION,
    target: "linux-arm",
    url: `${OFFICIAL_RELEASE_BASE_URL}/google-cloud-cli-${PINNED_VERSION}-linux-arm.tar.gz`,
    sha256: "63ab26852e061b17ec864021e38ef86afc4ef0fe242fb98c786cee409851e353",
    format: "tar.gz",
    archiveBytes: null,
  },
  "darwin-x64": {
    version: PINNED_VERSION,
    target: "darwin-x86_64",
    url: `${OFFICIAL_RELEASE_BASE_URL}/google-cloud-cli-${PINNED_VERSION}-darwin-x86_64.tar.gz`,
    sha256: "4f06933431387260a2b39ed879d1ac19336226eba5b9b18735cc832daf1cdf03",
    format: "tar.gz",
    archiveBytes: null,
  },
  "darwin-arm64": {
    version: PINNED_VERSION,
    target: "darwin-arm",
    url: `${OFFICIAL_RELEASE_BASE_URL}/google-cloud-cli-${PINNED_VERSION}-darwin-arm.tar.gz`,
    sha256: "0cc416deea1cc44c5a2353d0af1e43a3d545300c49bfd39da9716f3e0a69242f",
    format: "tar.gz",
    archiveBytes: null,
  },
};

export const resolveGoogleCloudCliReleaseAsset = (
  platform: NodeJS.Platform,
  arch: string,
): GoogleCloudCliReleaseAsset | null => GOOGLE_CLOUD_CLI_RELEASES[`${platform}-${arch}`] ?? null;

function quoteShellWord(word: string, platform: NodeJS.Platform): string {
  const safeWord = platform === "win32" ? /^[\w./:\\@=-]+$/ : /^[\w./:@=-]+$/;
  if (safeWord.test(word)) return word;
  return platform === "win32"
    ? `'${word.replace(/['\u2018\u2019]/g, "$&$&")}'`
    : `'${word.replaceAll("'", "'\\''")}'`;
}

export function formatGoogleCloudAdcLoginCommand(
  executablePath: string,
  platform: NodeJS.Platform,
): string {
  const quoted = quoteShellWord(executablePath, platform);
  // Windows terminals default to PowerShell, where a quoted executable needs &.
  const runnable = platform === "win32" && quoted !== executablePath ? `& ${quoted}` : quoted;
  return `${runnable} auth application-default login`;
}

export function googleCloudAdcLoginCommand(
  state: Pick<ProviderInstallState, "executablePath" | "source">,
  platform: NodeJS.Platform,
): string {
  if (state.source === "managed" && state.executablePath) {
    return formatGoogleCloudAdcLoginCommand(state.executablePath, platform);
  }
  return "gcloud auth application-default login";
}

function loginReadyMessage(
  executable: Pick<GoogleCloudCliExecutable, "executablePath" | "source">,
  platform: NodeJS.Platform,
): string {
  const command = googleCloudAdcLoginCommand(
    { executablePath: executable.executablePath, source: executable.source },
    platform,
  );
  return `Run ${command} to sign in with Google Cloud.`;
}

function parseGcloudVersion(output: string): string | null {
  return /Google Cloud SDK (\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)/u.exec(output)?.[1] ?? null;
}

function isSafeArchiveRelativePath(rawEntry: string): boolean {
  const normalized = rawEntry.replace(/\/+$/u, "");
  if (!normalized || rawEntry.includes("\\") || rawEntry.startsWith("/")) return false;
  if (normalized !== "google-cloud-sdk" && !normalized.startsWith(ARCHIVE_ROOT_PREFIX)) {
    return false;
  }
  const parts = normalized.split("/");
  return !parts.some((part) => part === ".." || part === "." || part === "" || part.includes(":"));
}

function resolveInternalSymlinkTarget(entryPath: string, linkTarget: string): string | null {
  if (
    !linkTarget ||
    linkTarget.startsWith("/") ||
    linkTarget.includes("\\") ||
    linkTarget.includes(":") ||
    /[\0\r\n]/u.test(linkTarget)
  ) {
    return null;
  }
  const parentParts = entryPath.replace(/\/+$/u, "").split("/").slice(0, -1);
  const stack = [...parentParts];
  for (const segment of linkTarget.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length <= 1) return null;
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return stack[0] === "google-cloud-sdk" ? stack.join("/") : null;
}

function isSafeInternalSymlink(entryPath: string, linkTarget: string): boolean {
  return resolveInternalSymlinkTarget(entryPath, linkTarget) !== null;
}

function isSkippableNonRuntimeZipSymlink(entryPath: string, linkTarget: string): boolean {
  const match = NON_RUNTIME_ZIP_SYMLINK_PATTERN.exec(entryPath);
  if (!match?.[1]) return false;
  const resolved = resolveInternalSymlinkTarget(entryPath, linkTarget);
  if (resolved === null) return false;
  return resolved.startsWith(`google-cloud-sdk/platform/gsutil/third_party/${match[1]}/`);
}

function parseTarVerboseFileSize(line: string): number {
  const match = /\s(\d+)\s+(?:\d{4}-\d{2}-\d{2}|[A-Z][a-z]{2}\s+\d+)/u.exec(line);
  if (!match?.[1]) return 0;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export class GoogleCloudCliInstallationError extends Schema.TaggedError<GoogleCloudCliInstallationError>()(
  "GoogleCloudCliInstallationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}

const isInstallationError = Schema.is(GoogleCloudCliInstallationError);
const installationError = (operation: string, detail: string, cause?: unknown) =>
  new GoogleCloudCliInstallationError({
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);

export const installationRefreshChanges = (changes: Stream.Stream<ProviderInstallState>) =>
  changes.pipe(
    Stream.zipWithPrevious,
    Stream.filter(([previous, current]) => {
      if (Option.isNone(previous)) return false;
      const before = previous.value;
      const executableChanged =
        before.installedVersion !== current.installedVersion ||
        before.executablePath !== current.executablePath ||
        before.source !== current.source;
      if (current.phase === "idle") return executableChanged;
      return (
        current.phase === "succeeded" &&
        (executableChanged ||
          before.phase !== "succeeded" ||
          before.operationId !== current.operationId)
      );
    }),
    Stream.map(([, current]) => current),
  );

export interface GoogleCloudCliExecutable {
  readonly executablePath: string;
  readonly source: "managed" | "local";
  readonly version: string;
  readonly managedVersionDirectory: string | null;
  readonly loginCommand: string;
}

export interface GoogleCloudCliInstallationService {
  readonly managedDirectory: string;
  readonly resolve: () => Effect.Effect<GoogleCloudCliExecutable, GoogleCloudCliInstallationError>;
  readonly acquire: () => Effect.Effect<
    GoogleCloudCliExecutable,
    GoogleCloudCliInstallationError,
    Scope.Scope
  >;
  readonly loginCommand: Effect.Effect<string>;
  readonly start: Effect.Effect<ProviderInstallState, GoogleCloudCliInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, GoogleCloudCliInstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, GoogleCloudCliInstallationError>;
}

export class GoogleCloudCliInstallation extends Context.Service<
  GoogleCloudCliInstallation,
  GoogleCloudCliInstallationService
>()("ec/provider/GoogleCloudCliInstallation") {
  static readonly layer = Layer.effect(
    GoogleCloudCliInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return yield* makeGoogleCloudCliInstallation({ baseDir: config.baseDir });
    }),
  );
}

export interface GoogleCloudCliInstallationOptions {
  readonly baseDir: string;
  readonly releaseAsset?: GoogleCloudCliReleaseAsset | null;
  readonly maxArchiveBytes?: number;
  readonly maxArchiveEntries?: number;
  readonly maxExtractedBytes?: number;
  readonly validate?: (
    executable: GoogleCloudCliExecutable,
    expectedVersion: string,
  ) => Effect.Effect<void, GoogleCloudCliInstallationError, Scope.Scope>;
}

const isRunning = (state: ProviderInstallState) =>
  ["downloading", "extracting", "verifying"].includes(state.phase);

export const makeGoogleCloudCliInstallation = Effect.fn("makeGoogleCloudCliInstallation")(
  function* (options: GoogleCloudCliInstallationOptions) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const http = yield* HttpClient.HttpClient;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const serviceScope = yield* Effect.scope;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const arch = yield* HostProcess.Architecture;

    const asset =
      options.releaseAsset === undefined
        ? resolveGoogleCloudCliReleaseAsset(platform, arch)
        : options.releaseAsset;
    const maxArchiveBytesLimit = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
    const maxArchiveEntriesLimit = options.maxArchiveEntries ?? DEFAULT_MAX_ARCHIVE_ENTRIES;
    const maxExtractedBytesLimit = options.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES;

    const managedDirectory = path.join(options.baseDir, "tools", "google-cloud-cli");
    const activePath = path.join(managedDirectory, "active.json");
    const executableName = platform === "win32" ? "gcloud.cmd" : "gcloud";
    const gate = yield* Semaphore.make(1);
    const leases = new Map<string, number>();
    let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;

    const offer = (installedVersion: string | null) => ({
      version: asset?.version ?? installedVersion,
      totalBytes: asset?.archiveBytes ?? null,
    });

    const state = yield* SubscriptionRef.make<ProviderInstallState>({
      driver: DRIVER,
      operationId: null,
      phase: "idle",
      downloadedBytes: 0,
      ...offer(null),
      installedVersion: null,
      executablePath: null,
      source: null,
      canRemove: false,
      message: null,
    });

    const hasManagedFiles = Effect.gen(function* () {
      if (!(yield* fs.exists(managedDirectory))) return false;
      const entries = yield* fs.readDirectory(managedDirectory).pipe(Effect.option);
      return Option.isNone(entries) || entries.value.length > 0;
    }).pipe(Effect.orElseSucceed(() => false));

    const readRecord = Effect.fn("GoogleCloudCliInstallation.readRecord")(function* <A>(
      file: string,
      schema: Schema.Codec<A>,
    ) {
      const info = yield* fs.stat(file);
      if (info.type !== "File" || Number(info.size) > 8192) {
        return yield* installationError(
          "resolve",
          "The managed Google Cloud CLI installation record is invalid. Remove it and reinstall.",
        );
      }
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
        yield* fs.readFileString(file),
      );
    });

    const fromDirectory = Effect.fn("GoogleCloudCliInstallation.fromDirectory")(function* (
      directory: string,
      version: string,
    ) {
      const executablePath = path.join(directory, "google-cloud-sdk", "bin", executableName);
      const info = yield* fs.stat(executablePath);
      if (
        info.type !== "File" ||
        Number(info.size) === 0 ||
        (platform !== "win32" && (info.mode & 0o111) === 0)
      ) {
        return yield* installationError(
          "verify",
          "The managed Google Cloud CLI package is incomplete. Remove it and reinstall.",
        );
      }
      return {
        executablePath,
        source: "managed",
        version,
        managedVersionDirectory: directory,
        loginCommand: formatGoogleCloudAdcLoginCommand(executablePath, platform),
      } satisfies GoogleCloudCliExecutable;
    });

    const completedRelease = Effect.fn("GoogleCloudCliInstallation.completedRelease")(function* (
      version: string,
    ) {
      yield* decodeVersion(version);
      const directory = path.join(managedDirectory, version);
      const record = yield* readRecord(
        path.join(directory, ".install-complete.json"),
        InstalledRelease,
      );
      if (record.version !== version) {
        return yield* installationError(
          "resolve",
          "The managed Google Cloud CLI installation record has the wrong version.",
        );
      }
      return yield* fromDirectory(directory, version);
    });

    const resolveManaged = Effect.fn("GoogleCloudCliInstallation.resolveManaged")(
      function* () {
        const active = yield* readRecord(activePath, ActiveRelease);
        return yield* completedRelease(active.version);
      },
      Effect.mapError(
        wrapFailure(
          "resolve",
          "Google Cloud CLI is not installed in Egress Code. Install it to continue.",
        ),
      ),
    );

    const runCommand = Effect.fn("GoogleCloudCliInstallation.runCommand")(function* (
      command: string,
      args: ReadonlyArray<string>,
    ) {
      const resolved = yield* resolveSpawnCommand(command, args).pipe(
        Effect.provideService(HostProcess.Platform, platform),
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, { shell: resolved.shell }),
      );
      const [output, , exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.runDrain),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* installationError(
          "verify",
          "Could not unpack or start the Google Cloud CLI package.",
        );
      }
      return output;
    }, Effect.scoped);

    const localCache = new Map<
      string,
      { fingerprint: string; executable: GoogleCloudCliExecutable | null }
    >();

    const resolveLocal = Effect.fn("GoogleCloudCliInstallation.resolveLocal")(
      function* (fresh: boolean) {
        const executablePath = yield* resolveCommandPath("gcloud", {
          env: environment,
          fresh,
        }).pipe(
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        if (executablePath === null) return null;
        const realExecutablePath = yield* fs.realPath(executablePath);
        const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
        const managedPrefix = `${Option.getOrElse(realManaged, () => managedDirectory)}${path.sep}`;
        if (
          platform === "win32"
            ? realExecutablePath.toLowerCase().startsWith(managedPrefix.toLowerCase())
            : realExecutablePath.startsWith(managedPrefix)
        ) {
          return null;
        }
        const info = yield* fs.stat(executablePath);
        const fingerprint = `${realExecutablePath}:${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}:${Option.getOrUndefined(info.ino)}`;
        const cached = fresh ? undefined : localCache.get(executablePath);
        const executable =
          cached?.fingerprint === fingerprint
            ? cached.executable
            : yield* Effect.gen(function* () {
                const output = yield* runCommand(executablePath, ["--version"]);
                const version = parseGcloudVersion(output);
                if (!version) return null;
                return {
                  executablePath,
                  source: "local",
                  version,
                  managedVersionDirectory: null,
                  loginCommand: "gcloud auth application-default login",
                } satisfies GoogleCloudCliExecutable;
              }).pipe(
                Effect.timeout(LOCAL_PROBE_TIMEOUT),
                Effect.orElseSucceed(() => null),
              );
        localCache.set(executablePath, { fingerprint, executable });
        return executable;
      },
      Effect.orElseSucceed(() => null),
    );

    const resolve = Effect.fn("GoogleCloudCliInstallation.resolve")(function* () {
      const local = yield* resolveLocal(false);
      return local ?? (yield* resolveManaged());
    });

    const acquire = Effect.fn("GoogleCloudCliInstallation.acquire")(function* () {
      return yield* Effect.acquireRelease(
        gate.withPermit(
          resolve().pipe(
            Effect.tap((executable) =>
              Effect.sync(() => {
                const key = executable.managedVersionDirectory ?? executable.executablePath;
                leases.set(key, (leases.get(key) ?? 0) + 1);
              }),
            ),
          ),
        ),
        (executable) =>
          Effect.sync(() => {
            const key = executable.managedVersionDirectory ?? executable.executablePath;
            const remaining = (leases.get(key) ?? 1) - 1;
            if (remaining > 0) leases.set(key, remaining);
            else leases.delete(key);
          }),
      );
    });

    const reuseLocal = Effect.fn("GoogleCloudCliInstallation.reuseLocal")(function* () {
      const local = yield* resolveLocal(true);
      if (!local) return false;
      const canRemove = yield* hasManagedFiles;
      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "succeeded",
            source: "local",
            operationId: null,
            installedVersion: local.version,
            executablePath: local.executablePath,
            downloadedBytes: 0,
            totalBytes: null,
            canRemove,
            message: loginReadyMessage(local, platform),
          }) satisfies ProviderInstallState,
      );
      return true;
    });

    const withValidationTimeout = Effect.timeoutOrElse({
      duration: VALIDATION_TIMEOUT,
      orElse: () =>
        Effect.fail(
          installationError(
            "verify",
            "Google Cloud CLI verification timed out after 90 seconds. Check this environment's server logs, then retry installation.",
          ),
        ),
    });

    const validate =
      options.validate ??
      Effect.fn("GoogleCloudCliInstallation.validate")(
        function* (executable: GoogleCloudCliExecutable, expectedVersion: string) {
          const output = yield* runCommand(executable.executablePath, ["--version"]);
          const detected = parseGcloudVersion(output);
          if (detected !== expectedVersion) {
            return yield* installationError(
              "verify",
              "The downloaded Google Cloud CLI executable did not report the expected version.",
            );
          }
        },
        Effect.mapError(
          wrapFailure("verify", "The downloaded Google Cloud CLI runtime could not start."),
        ),
      );

    const pruneInactiveReleases = Effect.gen(function* () {
      const active = yield* readRecord(activePath, ActiveRelease);
      for (const entry of yield* fs.readDirectory(managedDirectory)) {
        if (
          entry === active.version ||
          Option.isNone(yield* decodeVersion(entry).pipe(Effect.option))
        ) {
          continue;
        }
        const directory = path.join(managedDirectory, entry);
        if (leases.has(directory)) continue;
        yield* fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore);
      }
    }).pipe(
      gate.withPermitsIfAvailable(1),
      Effect.ignore,
      Effect.withSpan("GoogleCloudCliInstallation.pruneInactiveReleases"),
    );

    const extractZip = Effect.fn("GoogleCloudCliInstallation.extractZip")(function* (
      archivePath: string,
      destination: string,
    ) {
      const archive = yield* openZipArchive(archivePath, (detail, cause) =>
        installationError("extract", detail, cause),
      );
      if (archive.entryCount > maxArchiveEntriesLimit) {
        return yield* installationError(
          "extract",
          "The Google Cloud CLI archive exceeds the maximum allowed file count.",
        );
      }
      const resolvedDestination = path.resolve(destination);
      let entryCount = 0;
      let extractedBytes = 0;
      for (;;) {
        const entry = yield* archive.next;
        if (!entry) break;
        entryCount += 1;
        if (entryCount > maxArchiveEntriesLimit) {
          return yield* installationError(
            "extract",
            "The Google Cloud CLI archive exceeds the maximum allowed file count.",
          );
        }
        const unixMode = entry.externalFileAttributes >>> 16;
        const unixType = unixMode & 0o170000;
        const isDirectory = entry.fileName.endsWith("/");
        const isSymlink = unixType === 0o120000;
        const target = path.resolve(resolvedDestination, entry.fileName);
        if (
          !isSafeArchiveRelativePath(entry.fileName) ||
          (target !== resolvedDestination &&
            !target.startsWith(`${resolvedDestination}${path.sep}`)) ||
          (entry.generalPurposeBitFlag & 1) !== 0
        ) {
          return yield* installationError(
            "extract",
            "The Google Cloud CLI archive contains unsafe entries.",
          );
        }
        if (isSymlink) {
          if (
            isDirectory ||
            entry.compressionMethod !== 0 ||
            !NON_RUNTIME_ZIP_SYMLINK_PATTERN.test(entry.fileName) ||
            entry.uncompressedSize === 0 ||
            entry.uncompressedSize > MAX_ZIP_SYMLINK_TARGET_BYTES
          ) {
            return yield* installationError(
              "extract",
              "The Google Cloud CLI archive contains an unsafe symlink.",
            );
          }
          const linkTarget = yield* Effect.gen(function* () {
            const readable = yield* archive.streamEntry(entry);
            const chunks: Uint8Array[] = [];
            let linkBytes = 0;
            yield* EffectNodeStream.fromReadable<Uint8Array, GoogleCloudCliInstallationError>({
              evaluate: () => readable,
              onError: wrapFailure("extract", "Could not unpack the Google Cloud CLI archive."),
            }).pipe(
              Stream.runForEach((chunk) =>
                Effect.suspend(() => {
                  linkBytes += chunk.byteLength;
                  if (linkBytes > MAX_ZIP_SYMLINK_TARGET_BYTES) {
                    return Effect.fail(
                      installationError(
                        "extract",
                        "The Google Cloud CLI archive contains an unsafe symlink.",
                      ),
                    );
                  }
                  chunks.push(chunk);
                  return Effect.void;
                }),
              ),
            );
            const combined = new Uint8Array(linkBytes);
            let cursor = 0;
            for (const chunk of chunks) {
              combined.set(chunk, cursor);
              cursor += chunk.byteLength;
            }
            return yield* Effect.try({
              try: () => new TextDecoder("utf-8", { fatal: true }).decode(combined),
              catch: (cause) =>
                installationError(
                  "extract",
                  "The Google Cloud CLI archive contains an unsafe symlink.",
                  cause,
                ),
            });
          }).pipe(Effect.scoped);
          if (!isSkippableNonRuntimeZipSymlink(entry.fileName, linkTarget)) {
            return yield* installationError(
              "extract",
              "The Google Cloud CLI archive contains an unsafe symlink.",
            );
          }
          continue;
        }
        if (
          (unixType !== 0 && unixType !== (isDirectory ? 0o040000 : 0o100000)) ||
          ![0, 8].includes(entry.compressionMethod)
        ) {
          return yield* installationError(
            "extract",
            "The Google Cloud CLI archive contains unsafe entries.",
          );
        }
        if (isDirectory) {
          yield* fs.makeDirectory(target, { recursive: true });
          continue;
        }
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* Effect.gen(function* () {
          const readable = yield* archive.streamEntry(entry);
          yield* EffectNodeStream.fromReadable<Uint8Array, GoogleCloudCliInstallationError>({
            evaluate: () => readable,
            onError: wrapFailure("extract", "Could not unpack the Google Cloud CLI archive."),
          }).pipe(
            Stream.tap((chunk) =>
              Effect.suspend(() => {
                extractedBytes += chunk.byteLength;
                return extractedBytes > maxExtractedBytesLimit
                  ? Effect.fail(
                      installationError(
                        "extract",
                        "The extracted Google Cloud CLI exceeded the maximum allowed size.",
                      ),
                    )
                  : Effect.void;
              }),
            ),
            Stream.run(fs.sink(target, { flag: "wx" })),
          );
        }).pipe(Effect.scoped);
        if (platform !== "win32" && (unixMode & 0o777) !== 0) {
          yield* fs.chmod(target, unixMode & 0o777);
        }
      }
    }, Effect.scoped);

    const extractTarGz = Effect.fn("GoogleCloudCliInstallation.extractTarGz")(function* (
      archivePath: string,
      destination: string,
    ) {
      const tarCommand = cliArchiveTarCommand(platform, environment);
      const rawEntries = (yield* runCommand(tarCommand, ["-tzf", archivePath])).trim();
      const rawTypes = (yield* runCommand(tarCommand, ["-tvzf", archivePath])).trim();
      const entries = rawEntries ? rawEntries.split(/\r?\n/u) : [];
      const types = rawTypes ? rawTypes.split(/\r?\n/u) : [];
      if (
        entries.length === 0 ||
        entries.length > maxArchiveEntriesLimit ||
        entries.length !== types.length
      ) {
        return yield* installationError(
          "extract",
          "The Google Cloud CLI archive contains unsafe or excessive entries.",
        );
      }
      let totalExtractedBytes = 0;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        const line = types[i]!;
        const entryType = line[0] ?? "";
        if (!isSafeArchiveRelativePath(entry)) {
          return yield* installationError(
            "extract",
            "The Google Cloud CLI archive contains unsafe entries.",
          );
        }
        if (entryType === "l") {
          const arrowMarker = `${entry} -> `;
          const markerIndex = line.lastIndexOf(arrowMarker);
          const linkTarget = markerIndex === -1 ? "" : line.slice(markerIndex + arrowMarker.length);
          if (!isSafeInternalSymlink(entry, linkTarget)) {
            return yield* installationError(
              "extract",
              "The Google Cloud CLI archive contains an unsafe symlink.",
            );
          }
          continue;
        }
        if (entryType !== "-" && entryType !== "d") {
          return yield* installationError(
            "extract",
            "The Google Cloud CLI archive contains unsafe entries.",
          );
        }
        if (entryType === "-") {
          totalExtractedBytes += parseTarVerboseFileSize(line);
          if (totalExtractedBytes > maxExtractedBytesLimit) {
            return yield* installationError(
              "extract",
              "The extracted Google Cloud CLI exceeded the maximum allowed size.",
            );
          }
        }
      }
      yield* runCommand(tarCommand, ["-xzf", archivePath, "-C", destination]);
    });

    const install = Effect.fn("GoogleCloudCliInstallation.install")(
      function* (release: GoogleCloudCliReleaseAsset) {
        yield* decodeVersion(release.version);
        yield* fs.makeDirectory(managedDirectory, { recursive: true });
        yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: true }));
        const destination = path.join(managedDirectory, release.version);

        const activate = Effect.fn("GoogleCloudCliInstallation.activate")(
          function* () {
            const executable = yield* completedRelease(release.version);
            const temporary = yield* fs.makeTempDirectoryScoped({
              directory: managedDirectory,
              prefix: ".active-",
            });
            const pointer = path.join(temporary, "active.json");
            yield* fs.writeFileString(pointer, yield* encodeActive({ version: release.version }), {
              mode: 0o600,
              flag: "wx",
            });
            yield* fs.rename(pointer, activePath);
            yield* pruneInactiveReleases;
            yield* SubscriptionRef.update(
              state,
              (current) =>
                ({
                  ...current,
                  ...offer(release.version),
                  phase: "succeeded",
                  source: "managed",
                  installedVersion: release.version,
                  executablePath: executable.executablePath,
                  canRemove: true,
                  message: loginReadyMessage(executable, platform),
                }) satisfies ProviderInstallState,
            );
          },
          Effect.scoped,
          Effect.uninterruptible,
        );

        if (yield* fs.exists(destination)) {
          const existingRecord = yield* readRecord(
            path.join(destination, ".install-complete.json"),
            InstalledRelease,
          ).pipe(Effect.option);
          if (Option.isSome(existingRecord)) {
            if (
              existingRecord.value.sha256 !== release.sha256 ||
              existingRecord.value.target !== release.target
            ) {
              return yield* installationError(
                "verify",
                "The existing managed Google Cloud CLI release differs from the official package. Remove it and reinstall.",
              );
            }
            const existing = yield* completedRelease(release.version);
            yield* validate(existing, release.version).pipe(Effect.scoped, withValidationTimeout);
            yield* activate();
            return;
          }
          if (leases.has(destination)) {
            return yield* installationError(
              "install",
              "An active Google Cloud CLI process is using an incomplete managed directory.",
            );
          }
          yield* fs.remove(destination, { recursive: true, force: true });
        }

        const staging = yield* fs.makeTempDirectoryScoped({
          directory: managedDirectory,
          prefix: ".install-",
        });
        const archivePath = path.join(
          staging,
          release.format === "zip" ? "download.zip" : "download.tar.gz",
        );
        const runtime = path.join(staging, "runtime");
        yield* fs.makeDirectory(runtime);

        const hash = NodeCrypto.createHash("sha256");
        const maxBytes = release.archiveBytes ?? maxArchiveBytesLimit;
        let downloadedBytes = 0;
        let lastProgressAt = yield* Clock.currentTimeMillis;

        const response = yield* http
          .execute(HttpClientRequest.get(release.url))
          .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));

        const contentLengthHeader = response.headers["content-length"];
        const contentEncoding = response.headers["content-encoding"]?.trim().toLowerCase();
        const advertisedBytes =
          (contentEncoding === undefined || contentEncoding === "identity") &&
          contentLengthHeader !== undefined &&
          /^\d+$/u.test(contentLengthHeader.trim())
            ? Number(contentLengthHeader.trim())
            : null;
        if (advertisedBytes !== null) {
          if (
            (release.archiveBytes !== null && advertisedBytes !== release.archiveBytes) ||
            advertisedBytes > maxBytes
          ) {
            return yield* installationError(
              "download",
              "The Google Cloud CLI download size did not match the allowed release bounds.",
            );
          }
          if (release.archiveBytes === null) {
            yield* SubscriptionRef.update(state, (current) => ({
              ...current,
              totalBytes: advertisedBytes,
            }));
          }
        }

        yield* response.stream.pipe(
          Stream.tap((chunk) =>
            Effect.gen(function* () {
              downloadedBytes += chunk.byteLength;
              if (downloadedBytes > maxBytes) {
                return yield* installationError(
                  "download",
                  "The Google Cloud CLI download exceeded the expected release size.",
                );
              }
              hash.update(chunk);
              const now = yield* Clock.currentTimeMillis;
              if (
                now - lastProgressAt >= 250 ||
                downloadedBytes === release.archiveBytes ||
                downloadedBytes === advertisedBytes
              ) {
                lastProgressAt = now;
                yield* SubscriptionRef.update(state, (current) => ({
                  ...current,
                  downloadedBytes,
                }));
              }
            }),
          ),
          Stream.run(fs.sink(archivePath, { flag: "wx", mode: 0o600 })),
          Effect.timeout(DOWNLOAD_TIMEOUT),
          Effect.catchTags({
            TimeoutError: (cause) =>
              installationError(
                "download",
                "The Google Cloud CLI download timed out. Retry installation.",
                cause,
              ),
          }),
        );

        const actualSha256 = hash.digest("hex");
        if (
          (release.archiveBytes !== null && downloadedBytes !== release.archiveBytes) ||
          actualSha256 !== release.sha256
        ) {
          return yield* installationError(
            "download",
            "The Google Cloud CLI download failed its size or SHA-256 check. Nothing was installed.",
          );
        }

        yield* SubscriptionRef.update(
          state,
          (current) =>
            ({
              ...current,
              downloadedBytes,
              phase: "extracting",
              message: "Extracting Google Cloud CLI.",
            }) satisfies ProviderInstallState,
        );

        if (release.format === "zip") {
          yield* extractZip(archivePath, runtime);
        } else {
          yield* extractTarGz(archivePath, runtime);
        }

        yield* SubscriptionRef.update(
          state,
          (current) =>
            ({
              ...current,
              phase: "verifying",
              message: "Checking Google Cloud CLI.",
            }) satisfies ProviderInstallState,
        );

        const executable = yield* fromDirectory(runtime, release.version);
        yield* validate(executable, release.version).pipe(Effect.scoped, withValidationTimeout);
        yield* fs.writeFileString(
          path.join(runtime, ".install-complete.json"),
          yield* encodeRecord({
            version: release.version,
            target: release.target,
            sha256: release.sha256,
          }),
          { flag: "wx", mode: 0o600 },
        );

        const renameRuntime = fs.rename(runtime, destination);
        yield* platform === "win32"
          ? renameRuntime.pipe(Effect.retry({ times: 10, schedule: Schedule.spaced("100 millis") }))
          : renameRuntime;
        yield* activate();
      },
      Effect.scoped,
      Effect.catchTags({
        HttpClientError: (cause) => {
          const httpStatus =
            cause.reason._tag === "StatusCodeError" ? cause.reason.response.status : undefined;
          return new GoogleCloudCliInstallationError({
            operation: "download",
            detail:
              httpStatus === undefined
                ? "The Google Cloud CLI download was interrupted. Check your internet connection, then retry installation."
                : `The Google Cloud CLI download server returned HTTP ${httpStatus}. Try again later.`,
            cause,
          });
        },
      }),
      Effect.mapError(
        wrapFailure(
          "install",
          "Could not install Google Cloud CLI. Check disk space and directory access, then try again.",
        ),
      ),
    );

    const start = gate
      .withPermit(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          if (isRunning(current)) return current;
          if (yield* reuseLocal()) return yield* SubscriptionRef.get(state);

          const existingManaged = yield* resolveManaged().pipe(
            Effect.tap((executable) =>
              validate(executable, executable.version).pipe(Effect.scoped, withValidationTimeout),
            ),
            Effect.option,
          );
          if (Option.isSome(existingManaged)) {
            const installed = existingManaged.value;
            const ready: ProviderInstallState = {
              ...current,
              ...offer(installed.version),
              operationId: null,
              phase: "succeeded",
              source: "managed",
              installedVersion: installed.version,
              executablePath: installed.executablePath,
              downloadedBytes: 0,
              totalBytes: null,
              canRemove: true,
              message: loginReadyMessage(installed, platform),
            };
            yield* SubscriptionRef.set(state, ready);
            return ready;
          }

          if (!asset) {
            const detail = `Google does not publish a managed Google Cloud CLI archive for ${platform}-${arch}. Install gcloud manually on this server.`;
            yield* SubscriptionRef.update(
              state,
              (value) =>
                ({
                  ...value,
                  phase: "failed",
                  operationId: null,
                  message: detail,
                }) satisfies ProviderInstallState,
            );
            return yield* installationError("start", detail);
          }

          const operationId = yield* random.uuidV4();
          const next: ProviderInstallState = {
            ...current,
            operationId,
            phase: "downloading",
            downloadedBytes: 0,
            ...offer(current.source === "managed" ? current.installedVersion : null),
            message: "Downloading Google Cloud CLI.",
          };
          yield* SubscriptionRef.set(state, next);

          const work = install(asset).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? Effect.gen(function* () {
                    const canRemove = yield* hasManagedFiles;
                    yield* SubscriptionRef.update(state, (value) => {
                      if (value.operationId !== operationId || value.phase === "succeeded") {
                        return value;
                      }
                      const error = Cause.findErrorOption(exit.cause);
                      const cancelled = Cause.hasInterruptsOnly(exit.cause);
                      return {
                        ...value,
                        canRemove,
                        phase: cancelled ? "cancelled" : "failed",
                        message: cancelled
                          ? "Installation cancelled. The previous Google Cloud CLI installation is unchanged."
                          : Option.isSome(error)
                            ? error.value.detail
                            : "Could not finish the Google Cloud CLI installation. Check disk space and directory access.",
                      } satisfies ProviderInstallState;
                    });
                  })
                : Effect.void,
            ),
            Effect.ignoreCause,
            Effect.ensuring(
              Effect.sync(() => {
                if (running?.operationId === operationId) running = undefined;
              }),
            ),
          );

          const fiber = yield* Effect.forkIn(Effect.interruptible(work), serviceScope);
          running = { operationId, fiber };
          return next;
        }).pipe(Effect.uninterruptible),
      )
      .pipe(
        Effect.mapError(wrapFailure("start", "Could not start the Google Cloud CLI installation.")),
      );

    const cancel = Effect.fn("GoogleCloudCliInstallation.cancel")(function* (operationId: string) {
      return yield* gate.withPermit(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          if (current.operationId !== operationId) {
            return yield* installationError(
              "cancel",
              "This installation is no longer current. Refresh its status before cancelling.",
            );
          }
          if (running?.operationId === operationId && isRunning(current)) {
            yield* Fiber.interrupt(running.fiber);
          }
          return yield* SubscriptionRef.get(state);
        }),
      );
    });

    const remove = Effect.fn("GoogleCloudCliInstallation.remove")(
      function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
        yield* gate.withPermit(
          Effect.gen(function* () {
            if (isRunning(yield* SubscriptionRef.get(state)) || leases.size > 0) {
              return yield* installationError(
                "remove",
                "Cancel the Google Cloud CLI installation and wait for active commands before removing it.",
              );
            }
            if (!(yield* fs.exists(managedDirectory))) {
              return yield* installationError(
                "remove",
                "No Egress-managed Google Cloud CLI installation is present on this server.",
              );
            }
            const managedInfo = yield* fs.lstat(managedDirectory);
            if (managedInfo.type === "SymbolicLink") {
              return yield* installationError(
                "remove",
                "Refusing to remove Google Cloud CLI because the managed directory is a symbolic link.",
              );
            }
            const realBaseDir = yield* fs.realPath(options.baseDir);
            const expectedManaged = path.resolve(realBaseDir, "tools", "google-cloud-cli");
            const realManaged = yield* fs.realPath(managedDirectory);
            const matchesManaged =
              platform === "win32"
                ? realManaged.toLowerCase() === expectedManaged.toLowerCase()
                : realManaged === expectedManaged;
            if (!matchesManaged) {
              return yield* installationError(
                "remove",
                "Refusing to remove Google Cloud CLI outside Egress Code's managed directory.",
              );
            }
            for (const binary of protectedBinaryPaths) {
              const resolved = yield* fs.realPath(binary).pipe(Effect.option);
              const candidate = Option.getOrElse(resolved, () => path.resolve(binary));
              const prefix = `${realManaged}${path.sep}`;
              const isInsideManaged =
                platform === "win32"
                  ? candidate.toLowerCase().startsWith(prefix.toLowerCase())
                  : candidate.startsWith(prefix);
              if (isInsideManaged) {
                return yield* installationError(
                  "remove",
                  "A provider instance uses a custom path inside managed Google Cloud CLI. Clear that path before removing it.",
                );
              }
            }
            yield* fs.remove(managedDirectory, { recursive: true, force: true });
            yield* SubscriptionRef.update(
              state,
              (current) =>
                ({
                  ...current,
                  ...offer(null),
                  operationId: null,
                  phase: "idle",
                  downloadedBytes: 0,
                  installedVersion: null,
                  executablePath: null,
                  source: null,
                  canRemove: false,
                  message: null,
                }) satisfies ProviderInstallState,
            );
            yield* reuseLocal();
          }).pipe(Effect.uninterruptible),
        );
      },
      Effect.mapError(
        wrapFailure(
          "remove",
          "Could not remove the managed Google Cloud CLI installation. Check for open processes and try again.",
        ),
      ),
    );

    // Passive startup initialization: clean stale staging directories and report existing local/managed CLI,
    // never download or install automatically on startup.
    yield* Effect.gen(function* () {
      let canRemove = false;
      if (yield* fs.exists(managedDirectory)) {
        const entries = yield* fs
          .readDirectory(managedDirectory)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        const now = yield* Clock.currentTimeMillis;
        for (const entry of entries) {
          if (!entry.startsWith(".install-") && !entry.startsWith(".active-")) continue;
          const target = path.join(managedDirectory, entry);
          const info = yield* fs.stat(target).pipe(Effect.option);
          if (Option.isNone(info)) continue;
          const modifiedAt = Option.match(info.value.mtime, {
            onNone: () => now,
            onSome: (date) => date.getTime(),
          });
          if (now - modifiedAt < STAGING_STALE_AFTER_MS) continue;
          yield* fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore);
        }
        canRemove = yield* hasManagedFiles;
      }
      yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove }));
      if (yield* reuseLocal()) return;
      if (!(yield* fs.exists(activePath))) return;
      const active = yield* readRecord(activePath, ActiveRelease);
      const installed = yield* completedRelease(active.version);
      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            ...offer(installed.version),
            phase: "succeeded",
            installedVersion: installed.version,
            executablePath: installed.executablePath,
            source: "managed",
            canRemove: true,
            message: loginReadyMessage(installed, platform),
          }) satisfies ProviderInstallState,
      );
    }).pipe(
      Effect.catch(() =>
        SubscriptionRef.update(
          state,
          (current) =>
            ({
              ...current,
              phase: "failed",
              message:
                "The managed Google Cloud CLI installation is incomplete. Remove it and reinstall.",
            }) satisfies ProviderInstallState,
        ),
      ),
    );

    if (!isRunning(yield* SubscriptionRef.get(state))) yield* pruneInactiveReleases;

    const loginCommand = SubscriptionRef.get(state).pipe(
      Effect.map((current) => googleCloudAdcLoginCommand(current, platform)),
    );

    return GoogleCloudCliInstallation.of({
      managedDirectory,
      resolve,
      acquire,
      loginCommand,
      start,
      cancel,
      state: SubscriptionRef.get(state),
      changes: SubscriptionRef.changes(state),
      remove,
    });
  },
);
