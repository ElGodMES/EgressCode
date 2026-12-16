// @effect-diagnostics nodeBuiltinImport:off - In-memory archive fixtures need Node zlib and crypto.
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, describe } from "@effect/vitest";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import * as GoogleCloudCliInstallation from "./GoogleCloudCliInstallation.ts";

const hostPlatform: NodeJS.Platform = HostProcess.Platform.defaultValue();
const executableName = hostPlatform === "win32" ? "gcloud.cmd" : "gcloud";
const FIXTURE_VERSION = "596.0.0";

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface FixtureArchiveEntry {
  readonly name: string;
  readonly content?: string | Uint8Array;
  readonly mode?: number;
  readonly symlinkTarget?: string;
  readonly compressionMethod?: 0 | 8;
}

function buildZipFixture(entries: ReadonlyArray<FixtureArchiveEntry>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const isDir = entry.name.endsWith("/");
    const isSymlink = entry.symlinkTarget !== undefined;
    const rawData = isDir
      ? Buffer.alloc(0)
      : isSymlink
        ? Buffer.from(entry.symlinkTarget, "utf8")
        : typeof entry.content === "string"
          ? Buffer.from(entry.content, "utf8")
          : Buffer.from(entry.content ?? []);
    const compressionMethod = entry.compressionMethod ?? 0;
    const compressedData = compressionMethod === 8 ? NodeZlib.deflateRawSync(rawData) : rawData;
    const checksum = crc32(rawData);
    const externalAttrs =
      ((entry.mode ?? (isDir ? 0o040755 : isSymlink ? 0o120777 : 0o100755)) << 16) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(compressionMethod, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressedData.length, 18);
    local.writeUInt32LE(rawData.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, compressedData);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(compressionMethod, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressedData.length, 20);
    central.writeUInt32LE(rawData.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(externalAttrs, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + compressedData.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function writeTarOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0");
  buffer.write(text, offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function buildTarGzFixture(entries: ReadonlyArray<FixtureArchiveEntry>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    const isDir = entry.name.endsWith("/");
    const isSymlink = entry.symlinkTarget !== undefined;
    const data =
      isDir || isSymlink
        ? Buffer.alloc(0)
        : typeof entry.content === "string"
          ? Buffer.from(entry.content, "utf8")
          : Buffer.from(entry.content ?? []);
    header.write(entry.name, 0, Math.min(entry.name.length, 100), "utf8");
    writeTarOctal(header, 100, 8, entry.mode ?? (isDir ? 0o755 : isSymlink ? 0o777 : 0o755));
    writeTarOctal(header, 108, 8, 0);
    writeTarOctal(header, 116, 8, 0);
    writeTarOctal(header, 124, 12, data.length);
    writeTarOctal(header, 136, 12, 1_700_000_000);
    header.fill(0x20, 148, 156);
    header[156] = isSymlink ? 0x32 : isDir ? 0x35 : 0x30;
    if (isSymlink) {
      header.write(entry.symlinkTarget!, 157, Math.min(entry.symlinkTarget!.length, 100), "utf8");
    }
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    writeTarOctal(header, 148, 7, checksum);
    header[155] = 0x20;
    blocks.push(header);
    if (data.length > 0) {
      const paddedLength = Math.ceil(data.length / 512) * 512;
      const padded = Buffer.alloc(paddedLength);
      data.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024));
  return NodeZlib.gzipSync(Buffer.concat(blocks));
}

function sha256Hex(buffer: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(buffer).digest("hex");
}

function gcloudScript(platform: NodeJS.Platform, version: string, fail = false): string {
  if (platform === "win32") {
    return [
      "@echo off",
      fail ? "exit /b 1" : `echo Google Cloud SDK ${version}`,
      "exit /b 0",
      "",
    ].join("\r\n");
  }
  return `#!/bin/sh\n${fail ? "exit 1" : `printf 'Google Cloud SDK %s\\n' '${version}'`}\n`;
}

function validArchiveFixture(
  format: GoogleCloudCliInstallation.GoogleCloudCliArchiveFormat,
  version = FIXTURE_VERSION,
  extraEntries: ReadonlyArray<FixtureArchiveEntry> = [],
): Buffer {
  const entries: FixtureArchiveEntry[] = [
    { name: "google-cloud-sdk/" },
    { name: "google-cloud-sdk/bin/" },
    {
      name: `google-cloud-sdk/bin/${executableName}`,
      content: gcloudScript(hostPlatform, version),
      mode: 0o100755,
    },
    ...extraEntries,
  ];
  return format === "zip" ? buildZipFixture(entries) : buildTarGzFixture(entries);
}

const terminalState = (
  installation: GoogleCloudCliInstallation.GoogleCloudCliInstallation["Service"],
) =>
  installation.changes.pipe(
    Stream.filter((current) => ["succeeded", "failed", "cancelled"].includes(current.phase)),
    Stream.runHead,
    Effect.map((result) => {
      if (result._tag !== "Some") throw new Error("Expected a terminal install state.");
      return result.value;
    }),
  );

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer);

const makeHarness = Effect.fn("test.makeGoogleCloudCliInstallation")(function* (
  input: {
    readonly format?: GoogleCloudCliInstallation.GoogleCloudCliArchiveFormat;
    readonly archive?: Buffer;
    readonly sha256Override?: string;
    readonly archiveBytes?: number | null;
    readonly releaseAsset?: GoogleCloudCliInstallation.GoogleCloudCliReleaseAsset | null;
    readonly maxArchiveBytes?: number;
    readonly maxArchiveEntries?: number;
    readonly maxExtractedBytes?: number;
    readonly body?: () => ReadableStream<Uint8Array>;
    readonly downloadStatus?: number;
    readonly downloadResponses?: ReadonlyArray<() => Response>;
    readonly baseDir?: string;
    readonly baseDirWithSpaces?: boolean;
    readonly localGcloud?: { readonly version: string; readonly fail?: boolean };
    readonly platform?: NodeJS.Platform;
    readonly arch?: NodeJS.Architecture;
    readonly validate?: GoogleCloudCliInstallation.GoogleCloudCliInstallationOptions["validate"];
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = input.platform ?? hostPlatform;
  const arch = input.arch ?? (platform === "win32" ? "x64" : "arm64");
  const rootTemp = yield* fs.makeTempDirectoryScoped({ prefix: "ec-gcloud-install-test-" });
  const baseDir =
    input.baseDir ??
    (input.baseDirWithSpaces ? path.join(rootTemp, "User Space", "ec state") : rootTemp);
  yield* fs.makeDirectory(baseDir, { recursive: true });

  const localDirectory = path.join(rootTemp, "system-bin");
  const localBinaryPath = path.join(localDirectory, platform === "win32" ? "gcloud.CMD" : "gcloud");
  if (input.localGcloud) {
    yield* fs.makeDirectory(localDirectory, { recursive: true });
    yield* fs.writeFileString(
      localBinaryPath,
      gcloudScript(platform, input.localGcloud.version, input.localGcloud.fail),
      { mode: 0o755 },
    );
  }

  const format = input.format ?? (platform === "win32" ? "zip" : "tar.gz");
  const archive = input.archive ?? validArchiveFixture(format);
  const sha256 = input.sha256Override ?? sha256Hex(archive);
  const releaseAsset: GoogleCloudCliInstallation.GoogleCloudCliReleaseAsset | null =
    input.releaseAsset !== undefined
      ? input.releaseAsset
      : {
          version: FIXTURE_VERSION,
          target: platform === "win32" ? "windows-x86_64" : "linux-x86_64",
          url: `https://storage.googleapis.com/cloud-sdk-release/google-cloud-cli-${FIXTURE_VERSION}-fixture.${format}`,
          sha256,
          format,
          archiveBytes: input.archiveBytes === undefined ? archive.length : input.archiveBytes,
        };

  let downloads = 0;
  let responseIndex = 0;
  const httpClient = HttpClient.make((request) =>
    Effect.suspend(() => {
      downloads += 1;
      if (input.downloadResponses && input.downloadResponses.length > 0) {
        const factory =
          input.downloadResponses[Math.min(responseIndex++, input.downloadResponses.length - 1)]!;
        return Effect.succeed(HttpClientResponse.fromWeb(request, factory()));
      }
      if (input.body) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(input.body(), {
              status: input.downloadStatus ?? 200,
              headers: { "content-length": String(archive.length) },
            }),
          ),
        );
      }
      const status = input.downloadStatus ?? 200;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(status === 200 ? new Uint8Array(archive) : "unavailable", {
            status,
            headers: status === 200 ? { "content-length": String(archive.length) } : {},
          }),
        ),
      );
    }),
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: input.localGcloud ? localDirectory : "",
    ...(platform === "win32" ? { PATHEXT: ".CMD;.EXE;.BAT" } : {}),
  };

  const installation = yield* GoogleCloudCliInstallation.makeGoogleCloudCliInstallation({
    baseDir,
    releaseAsset,
    ...(input.maxArchiveBytes !== undefined ? { maxArchiveBytes: input.maxArchiveBytes } : {}),
    ...(input.maxArchiveEntries !== undefined
      ? { maxArchiveEntries: input.maxArchiveEntries }
      : {}),
    ...(input.maxExtractedBytes !== undefined
      ? { maxExtractedBytes: input.maxExtractedBytes }
      : {}),
    ...(input.validate ? { validate: input.validate } : {}),
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(HostProcess.Platform, platform),
        Layer.succeed(HostProcess.Architecture, arch),
        Layer.succeed(HostProcess.Environment, env),
      ),
    ),
  );

  return {
    baseDir,
    localBinaryPath,
    installation,
    downloads: () => downloads,
  };
});

describe("GoogleCloudCliInstallation", () => {
  it.effect.each([
    {
      platform: "win32" as const,
      arch: "x64",
      file: "google-cloud-cli-596.0.0-windows-x86_64.zip",
      sha256: "d3ec9c13944f990fc63069251175f5a431141152255ba3deac224dc1d9019bc7",
      format: "zip" as const,
    },
    {
      platform: "linux" as const,
      arch: "x64",
      file: "google-cloud-cli-596.0.0-linux-x86_64.tar.gz",
      sha256: "766c7843bb19bbdad8699531532af6a7d30b7b39709a245529f92b3410fc4ea8",
      format: "tar.gz" as const,
    },
    {
      platform: "linux" as const,
      arch: "arm64",
      file: "google-cloud-cli-596.0.0-linux-arm.tar.gz",
      sha256: "63ab26852e061b17ec864021e38ef86afc4ef0fe242fb98c786cee409851e353",
      format: "tar.gz" as const,
    },
    {
      platform: "darwin" as const,
      arch: "x64",
      file: "google-cloud-cli-596.0.0-darwin-x86_64.tar.gz",
      sha256: "4f06933431387260a2b39ed879d1ac19336226eba5b9b18735cc832daf1cdf03",
      format: "tar.gz" as const,
    },
    {
      platform: "darwin" as const,
      arch: "arm64",
      file: "google-cloud-cli-596.0.0-darwin-arm.tar.gz",
      sha256: "0cc416deea1cc44c5a2353d0af1e43a3d545300c49bfd39da9716f3e0a69242f",
      format: "tar.gz" as const,
    },
  ])(
    "pins official archive URL and SHA-256 for $platform-$arch",
    ({ platform, arch, file, sha256, format }) =>
      Effect.sync(() => {
        const asset = GoogleCloudCliInstallation.resolveGoogleCloudCliReleaseAsset(platform, arch);
        expect(asset).toEqual({
          version: "596.0.0",
          target: expect.any(String),
          url: `https://storage.googleapis.com/cloud-sdk-release/${file}`,
          sha256,
          format,
          archiveBytes: null,
        });
        expect(
          GoogleCloudCliInstallation.resolveGoogleCloudCliReleaseAsset("win32", "arm64"),
        ).toBeNull();
      }),
  );

  it.effect(
    "formats runnable login commands for managed binaries including paths with spaces",
    () =>
      Effect.sync(() => {
        expect(
          GoogleCloudCliInstallation.formatGoogleCloudAdcLoginCommand(
            "C:\\Users\\First Last\\.ec\\tools\\google-cloud-cli\\596.0.0\\google-cloud-sdk\\bin\\gcloud.cmd",
            "win32",
          ),
        ).toBe(
          "& 'C:\\Users\\First Last\\.ec\\tools\\google-cloud-cli\\596.0.0\\google-cloud-sdk\\bin\\gcloud.cmd' auth application-default login",
        );
        expect(
          GoogleCloudCliInstallation.formatGoogleCloudAdcLoginCommand(
            "C:\\ec\\tools\\google-cloud-cli\\596.0.0\\google-cloud-sdk\\bin\\gcloud.cmd",
            "win32",
          ),
        ).toBe(
          "C:\\ec\\tools\\google-cloud-cli\\596.0.0\\google-cloud-sdk\\bin\\gcloud.cmd auth application-default login",
        );
        expect(
          GoogleCloudCliInstallation.formatGoogleCloudAdcLoginCommand(
            "/Users/O'Connor Work/.ec/tools/google-cloud-cli/596.0.0/google-cloud-sdk/bin/gcloud",
            "darwin",
          ),
        ).toBe(
          "'/Users/O'\\''Connor Work/.ec/tools/google-cloud-cli/596.0.0/google-cloud-sdk/bin/gcloud' auth application-default login",
        );
        expect(
          GoogleCloudCliInstallation.googleCloudAdcLoginCommand(
            { executablePath: "/usr/local/bin/gcloud", source: "local" },
            "linux",
          ),
        ).toBe("gcloud auth application-default login");
      }),
  );

  it.effect("never downloads on startup and detects an existing local gcloud installation", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ localGcloud: { version: "590.0.0" } });
      const initial = yield* harness.installation.state;
      expect(initial).toMatchObject({
        driver: "gemini",
        phase: "succeeded",
        source: "local",
        installedVersion: "590.0.0",
        executablePath: harness.localBinaryPath,
        canRemove: false,
      });
      expect(harness.downloads()).toBe(0);

      const started = yield* harness.installation.start;
      expect(started.source).toBe("local");
      expect(started.phase).toBe("succeeded");
      expect(harness.downloads()).toBe(0);

      const removeError = yield* Effect.flip(harness.installation.remove());
      expect(removeError.operation).toBe("remove");
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(harness.localBinaryPath)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "downloads, verifies, extracts zip, atomically promotes, and exposes runnable login command with spaces",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          format: "zip",
          baseDirWithSpaces: true,
          validate: () => Effect.void,
        });
        expect((yield* harness.installation.state).phase).toBe("idle");
        expect(harness.downloads()).toBe(0);

        const [first, second] = yield* Effect.all(
          [harness.installation.start, harness.installation.start],
          { concurrency: "unbounded" },
        );
        expect(first.phase).toBe("downloading");
        expect(second.operationId).toBe(first.operationId);

        const finished = yield* terminalState(harness.installation);
        expect(finished).toMatchObject({
          driver: "gemini",
          phase: "succeeded",
          source: "managed",
          installedVersion: FIXTURE_VERSION,
          canRemove: true,
        });
        expect(finished.executablePath).toContain("User Space");
        expect(finished.executablePath).toContain(executableName);
        const expectedCommand = GoogleCloudCliInstallation.formatGoogleCloudAdcLoginCommand(
          finished.executablePath!,
          hostPlatform,
        );
        expect(yield* harness.installation.loginCommand).toBe(expectedCommand);
        expect(finished.message).toContain(expectedCommand);
        expect(harness.downloads()).toBe(1);

        // Re-invoking start skips downloading once a valid managed install exists.
        const rerun = yield* harness.installation.start;
        expect(rerun.phase).toBe("succeeded");
        expect(rerun.source).toBe("managed");
        expect(harness.downloads()).toBe(1);

        // Removing deletes only the Egress-managed directory and resets state.
        yield* harness.installation.remove();
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(harness.installation.managedDirectory)).toBe(false);
        expect(yield* harness.installation.state).toMatchObject({
          phase: "idle",
          source: null,
          installedVersion: null,
          executablePath: null,
          canRemove: false,
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("extracts tar.gz archives and rejects unsafe tar symlinks or traversal entries", () =>
    Effect.gen(function* () {
      const validTar = validArchiveFixture("tar.gz");
      const validHarness = yield* makeHarness({
        format: "tar.gz",
        archive: validTar,
        validate: () => Effect.void,
      });
      yield* validHarness.installation.start;
      const done = yield* terminalState(validHarness.installation);
      expect(done.phase).toBe("succeeded");
      expect(done.source).toBe("managed");

      const traversalTar = buildTarGzFixture([
        { name: "google-cloud-sdk/bin/../../escape.txt", content: "bad" },
      ]);
      const traversalHarness = yield* makeHarness({
        format: "tar.gz",
        archive: traversalTar,
        validate: () => Effect.void,
      });
      yield* traversalHarness.installation.start;
      const traversalResult = yield* terminalState(traversalHarness.installation);
      expect(traversalResult.phase).toBe("failed");
      expect(traversalResult.message).toContain("unsafe");

      const escapingSymlinkTar = buildTarGzFixture([
        { name: "google-cloud-sdk/bin/evil", symlinkTarget: "../../../etc/passwd" },
      ]);
      const symlinkHarness = yield* makeHarness({
        format: "tar.gz",
        archive: escapingSymlinkTar,
        validate: () => Effect.void,
      });
      yield* symlinkHarness.installation.start;
      const symlinkResult = yield* terminalState(symlinkHarness.installation);
      expect(symlinkResult.phase).toBe("failed");
      expect(symlinkResult.message).toContain("unsafe");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "rejects SHA-256 mismatch, oversized downloads, and unsafe zip entries before promotion",
    () =>
      Effect.gen(function* () {
        const badSha = yield* makeHarness({
          format: "zip",
          sha256Override: "0".repeat(64),
          validate: () => Effect.void,
        });
        yield* badSha.installation.start;
        const badShaState = yield* terminalState(badSha.installation);
        expect(badShaState.phase).toBe("failed");
        expect(badShaState.message).toContain("SHA-256");
        expect(badShaState.installedVersion).toBeNull();

        const oversized = yield* makeHarness({
          format: "zip",
          archiveBytes: null,
          maxArchiveBytes: 32,
          validate: () => Effect.void,
        });
        yield* oversized.installation.start;
        const oversizedState = yield* terminalState(oversized.installation);
        expect(oversizedState.phase).toBe("failed");
        expect(oversizedState.installedVersion).toBeNull();

        const traversalZip = buildZipFixture([{ name: "../outside.txt", content: "nope" }]);
        const badZip = yield* makeHarness({
          format: "zip",
          archive: traversalZip,
          validate: () => Effect.void,
        });
        yield* badZip.installation.start;
        const badZipState = yield* terminalState(badZip.installation);
        expect(badZipState.phase).toBe("failed");
        expect(badZipState.installedVersion).toBeNull();

        const unexpectedRootZip = buildZipFixture([
          { name: "other-root/bin/gcloud.cmd", content: "nope" },
        ]);
        const badRootZip = yield* makeHarness({
          format: "zip",
          archive: unexpectedRootZip,
          validate: () => Effect.void,
        });
        yield* badRootZip.installation.start;
        const badRootZipState = yield* terminalState(badRootZip.installation);
        expect(badRootZipState.phase).toBe("failed");
        expect(badRootZipState.message).toContain("unsafe");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "skips validated non-runtime gsutil third_party zip symlinks while preserving ordinary files and bundled Python",
    () =>
      Effect.gen(function* () {
        const safeSymlinks: ReadonlyArray<FixtureArchiveEntry> = [
          {
            name: "google-cloud-sdk/platform/gsutil/third_party/funcsigs/docs/index.rst",
            symlinkTarget: "../README.rst",
          },
          {
            name: "google-cloud-sdk/platform/gsutil/third_party/google-auth-library-python-httplib2/docs/CHANGELOG.md",
            symlinkTarget: "../CHANGELOG.md",
          },
          {
            name: "google-cloud-sdk/platform/gsutil/third_party/google-auth-library-python-httplib2/docs/README.rst",
            symlinkTarget: "../README.rst",
          },
          {
            name: "google-cloud-sdk/platform/gsutil/third_party/mock/docs/changelog.txt",
            symlinkTarget: "../ChangeLog",
          },
          {
            name: "google-cloud-sdk/platform/gsutil/third_party/requests/tests/certs/mtls/client/ca",
            symlinkTarget: "../../expired/ca",
          },
          {
            name: "google-cloud-sdk/platform/gsutil/third_party/requests/tests/certs/valid/ca",
            symlinkTarget: "../expired/ca",
          },
        ];
        const archive = validArchiveFixture("zip", FIXTURE_VERSION, [
          { name: "google-cloud-sdk/platform/bundledpython/" },
          {
            name: "google-cloud-sdk/platform/bundledpython/python.exe",
            content: "bundled-python",
            mode: 0o100755,
          },
          {
            name: "google-cloud-sdk/platform/gsutil/third_party/funcsigs/README.rst",
            content: "funcsigs-readme",
            mode: 0o100644,
          },
          {
            name: "google-cloud-sdk/platform/gsutil/third_party/requests/tests/certs/expired/ca",
            content: "expired-ca",
            mode: 0o100644,
          },
          ...safeSymlinks,
        ]);
        const harness = yield* makeHarness({
          format: "zip",
          archive,
          validate: () => Effect.void,
        });
        yield* harness.installation.start;
        const finished = yield* terminalState(harness.installation);
        expect(finished).toMatchObject({
          phase: "succeeded",
          source: "managed",
          installedVersion: FIXTURE_VERSION,
        });

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const versionDir = path.join(harness.installation.managedDirectory, FIXTURE_VERSION);
        expect(
          yield* fs.readFileString(
            path.join(versionDir, "google-cloud-sdk", "platform", "bundledpython", "python.exe"),
          ),
        ).toBe("bundled-python");
        expect(
          yield* fs.readFileString(
            path.join(
              versionDir,
              "google-cloud-sdk",
              "platform",
              "gsutil",
              "third_party",
              "funcsigs",
              "README.rst",
            ),
          ),
        ).toBe("funcsigs-readme");
        expect(
          yield* fs.readFileString(
            path.join(
              versionDir,
              "google-cloud-sdk",
              "platform",
              "gsutil",
              "third_party",
              "requests",
              "tests",
              "certs",
              "expired",
              "ca",
            ),
          ),
        ).toBe("expired-ca");

        for (const link of safeSymlinks) {
          const linkPath = path.join(versionDir, ...link.name.split("/"));
          expect(yield* fs.exists(linkPath)).toBe(false);
        }
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    {
      label: "runtime binary symlink",
      entry: {
        name: "google-cloud-sdk/bin/alt-gcloud",
        symlinkTarget: "gcloud.cmd",
      } satisfies FixtureArchiveEntry,
    },
    {
      label: "bundled python symlink",
      entry: {
        name: "google-cloud-sdk/platform/bundledpython/python3.exe",
        symlinkTarget: "python.exe",
      } satisfies FixtureArchiveEntry,
    },
    {
      label: "third_party runtime code symlink",
      entry: {
        name: "google-cloud-sdk/platform/gsutil/third_party/funcsigs/funcsigs/link.py",
        symlinkTarget: "__init__.py",
      } satisfies FixtureArchiveEntry,
    },
    {
      label: "archive-escaping docs symlink",
      entry: {
        name: "google-cloud-sdk/platform/gsutil/third_party/funcsigs/docs/escape.rst",
        symlinkTarget: "../../../../../../../etc/passwd",
      } satisfies FixtureArchiveEntry,
    },
    {
      label: "cross-package docs symlink",
      entry: {
        name: "google-cloud-sdk/platform/gsutil/third_party/funcsigs/docs/cross.rst",
        symlinkTarget: "../../mock/ChangeLog",
      } satisfies FixtureArchiveEntry,
    },
    {
      label: "absolute target docs symlink",
      entry: {
        name: "google-cloud-sdk/platform/gsutil/third_party/funcsigs/docs/abs.rst",
        symlinkTarget: "/etc/passwd",
      } satisfies FixtureArchiveEntry,
    },
    {
      label: "backslash target docs symlink",
      entry: {
        name: "google-cloud-sdk/platform/gsutil/third_party/funcsigs/docs/win.rst",
        symlinkTarget: "..\\README.rst",
      } satisfies FixtureArchiveEntry,
    },
    {
      label: "compressed docs symlink",
      entry: {
        name: "google-cloud-sdk/platform/gsutil/third_party/funcsigs/docs/index.rst",
        symlinkTarget: "../README.rst",
        compressionMethod: 8 as const,
      } satisfies FixtureArchiveEntry,
    },
    {
      label: "empty target docs symlink",
      entry: {
        name: "google-cloud-sdk/platform/gsutil/third_party/funcsigs/docs/empty.rst",
        symlinkTarget: "",
      } satisfies FixtureArchiveEntry,
    },
    {
      label: "non-symlink special unix mode",
      entry: {
        name: "google-cloud-sdk/platform/gsutil/third_party/funcsigs/docs/pipe",
        content: "",
        mode: 0o010644,
      } satisfies FixtureArchiveEntry,
    },
  ])("rejects unsafe zip symlink or special entry: $label", ({ entry }) =>
    Effect.gen(function* () {
      const archive = validArchiveFixture("zip", FIXTURE_VERSION, [entry]);
      const harness = yield* makeHarness({
        format: "zip",
        archive,
        validate: () => Effect.void,
      });
      yield* harness.installation.start;
      const result = yield* terminalState(harness.installation);
      expect(result.phase).toBe("failed");
      expect(result.message).toContain("unsafe");
      expect(result.installedVersion).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("supports cancellation during download and clean retry recovery after failure", () =>
    Effect.gen(function* () {
      const startedChunk = yield* Deferred.make<void>();
      const streamCancelled = yield* Deferred.make<void>();
      let pulled = false;
      const cancelHarness = yield* makeHarness({
        format: "zip",
        body: () =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!pulled) {
                pulled = true;
                controller.enqueue(new Uint8Array([1, 2, 3, 4]));
                Deferred.doneUnsafe(startedChunk, Exit.void);
                return;
              }
              return new Promise<void>(() => {});
            },
            cancel() {
              Deferred.doneUnsafe(streamCancelled, Exit.void);
            },
          }),
        validate: () => Effect.void,
      });
      const started = yield* cancelHarness.installation.start;
      yield* Deferred.await(startedChunk);
      const cancelled = yield* cancelHarness.installation.cancel(started.operationId!);
      yield* Deferred.await(streamCancelled);
      expect(cancelled.phase).toBe("cancelled");
      expect(cancelled.installedVersion).toBeNull();

      // Retry after transient HTTP failure recovers cleanly.
      const archive = validArchiveFixture("zip");
      const retryHarness = yield* makeHarness({
        format: "zip",
        archive,
        downloadResponses: [
          () => new Response("server busy", { status: 503 }),
          () =>
            new Response(new Uint8Array(archive), {
              status: 200,
              headers: { "content-length": String(archive.length) },
            }),
        ],
        validate: () => Effect.void,
      });
      yield* retryHarness.installation.start;
      const failed = yield* terminalState(retryHarness.installation);
      expect(failed.phase).toBe("failed");
      expect(failed.message).toContain("HTTP 503");

      yield* retryHarness.installation.start;
      const recovered = yield* terminalState(retryHarness.installation);
      expect(recovered.phase).toBe("succeeded");
      expect(recovered.source).toBe("managed");
      expect(retryHarness.downloads()).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "blocks removal while leased and preserves local gcloud when removing managed copy",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ format: "zip", validate: () => Effect.void });
        yield* harness.installation.start;
        expect((yield* terminalState(harness.installation)).phase).toBe("succeeded");

        const leaseScope = yield* Scope.make();
        yield* harness.installation.acquire().pipe(Scope.provide(leaseScope));
        const leasedErr = yield* Effect.flip(harness.installation.remove());
        expect(leasedErr.operation).toBe("remove");
        yield* Scope.close(leaseScope, Exit.void);

        yield* harness.installation.remove();
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(harness.installation.managedDirectory)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
