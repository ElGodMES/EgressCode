// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { DesktopUpdateState } from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect, test } from "vite-plus/test";
import {
  assertSentinel,
  assertUpdateState,
  assertWindowsRunner,
  resolveWindowsInstallPaths,
  runQuiet,
  selectWindowsBaseline,
  verifyInstalledWindowsPayload,
  within,
  withWindowsCleanup,
} from "./smoke-windows-upgrade.ts";

test("a Git-only predecessor requires exact bootstrap approval", async () => {
  const release = { channel: "stable", currentTag: "v0.1.41", previousTag: "v0.1.35" } as const;
  await expect(selectWindowsBaseline(release, [])).rejects.toThrow("published predecessor");
  await expect(
    selectWindowsBaseline({ ...release, bootstrapTag: "v0.1.41" }, []),
  ).resolves.toBeUndefined();
  await expect(
    selectWindowsBaseline({ ...release, bootstrapTag: "v0.1.41" }, [
      { tag_name: "v0.1.34", draft: false, prerelease: false, published_at: "2026-01-01" },
    ]),
  ).rejects.toThrow("published predecessor");
});

test("requires an exact published, earlier same-channel predecessor", async () => {
  const release = {
    channel: "nightly",
    currentTag: "v0.1.41-nightly.20261212.2",
    previousTag: "nightly-v0.1.41-nightly.20261212.1",
  } as const;
  const published = {
    tag_name: release.previousTag,
    draft: false,
    prerelease: true,
    published_at: "2026-12-12T00:00:00Z",
  };
  await expect(selectWindowsBaseline(release, [published])).resolves.toBe(release.previousTag);
  await expect(selectWindowsBaseline(release, [{ ...published, draft: true }])).rejects.toThrow(
    "published predecessor",
  );
  await expect(
    selectWindowsBaseline(release, [{ ...published, tag_name: "v0.1.40" }]),
  ).rejects.toThrow("published predecessor");
  await expect(selectWindowsBaseline(release, [published, published])).rejects.toThrow("Ambiguous");
  await expect(
    selectWindowsBaseline(release, [{ ...published, published_at: 2026 }]),
  ).rejects.toThrow("Invalid published release");
  await expect(
    selectWindowsBaseline({ ...release, channel: "preview" }, undefined),
  ).resolves.toBeUndefined();
});

it.live("preserves NSIS arguments and argv0 with spaces", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "win32") return;
    const env = yield* HostProcess.Environment;
    yield* Effect.promise(async () => {
      const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec argv "));
      try {
        const executable = NodePath.join(dir, "Argument Probe.exe");
        await NodeFSP.copyFile(process.execPath, executable);
        const script = NodePath.join(dir, "probe.cjs");
        await NodeFSP.writeFile(
          script,
          "const [, , silent, scope, ...tail] = process.argv;\n" +
            'if (silent !== "/S" || scope !== "/currentuser" || tail.join(" ") !== "_?=" + __dirname) process.exit(17);',
        );
        await runQuiet(executable, [`"${script}"`, "/S", "/currentuser", `_?=${dir}`], env, 10_000);
      } finally {
        await NodeFSP.rm(dir, { recursive: true, force: true });
      }
    });
  }),
);

test("requires a trusted native Windows release runner", () => {
  const env = {
    GITHUB_ACTIONS: "true",
    RUNNER_ENVIRONMENT: "github-hosted",
    RUNNER_OS: "Windows",
    RUNNER_ARCH: "ARM64",
    GITHUB_REPOSITORY: "ElGodMES/EgressCode",
    GITHUB_WORKFLOW_REF: "ElGodMES/EgressCode/.github/workflows/release.yml@refs/heads/main",
    GITHUB_EVENT_NAME: "workflow_dispatch",
  };
  const options = { arch: "arm64", runner: "windows-11-arm", untrustedBundle: false } as const;
  expect(() => assertWindowsRunner(options, "win32", "arm64", env)).not.toThrow();
  expect(() => assertWindowsRunner(options, "win32", "x64", env)).toThrow("trusted native");
  expect(() =>
    assertWindowsRunner(options, "win32", "arm64", { ...env, RUNNER_ARCH: "X64" }),
  ).toThrow("trusted native");
  expect(() =>
    assertWindowsRunner(options, "win32", "arm64", { ...env, RUNNER_ENVIRONMENT: "self-hosted" }),
  ).toThrow("trusted native");
  expect(() =>
    assertWindowsRunner({ ...options, untrustedBundle: true }, "win32", "arm64", env),
  ).toThrow("trusted native");
});

test("uses the canonical local profile and refuses a dangling install entry", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-upgrade-profile-"));
  const profile = NodePath.join(dir, "Local AppData");
  const alias = NodePath.join(dir, "alias");
  try {
    await NodeFSP.mkdir(NodePath.join(profile, "Programs"), { recursive: true });
    await NodeFSP.symlink(profile, alias, "junction");
    const canonical = await NodeFSP.realpath(profile);
    const installDir = NodePath.join(canonical, "Programs", "EgressCode");
    await NodeFSP.symlink(NodePath.join(dir, "missing"), installDir, "junction");
    expect(() => resolveWindowsInstallPaths(alias)).toThrow("Existing Egress Code installation");
    await NodeFSP.unlink(installDir);
    expect(resolveWindowsInstallPaths(alias)).toEqual({
      local: canonical,
      installDir,
      installerCache: NodePath.join(canonical, "egresscode-updater"),
    });
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

test("requires candidate payload rules only after installing the candidate", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-upgrade-payload-"));
  try {
    const executable = NodePath.join(dir, "fixture.exe");
    const pe = Buffer.alloc(70);
    pe.write("MZ");
    pe.writeUInt32LE(64, 0x3c);
    pe.write("PE", 64);
    pe.writeUInt16LE(0x8664, 68);
    await NodeFSP.writeFile(executable, pe);
    const verifyNewResources = () => NodeFSP.access(NodePath.join(dir, "new-resource.asar"));
    await expect(
      verifyInstalledWindowsPayload(executable, "x64", "0.1.40", "0.1.41", verifyNewResources),
    ).resolves.toBeUndefined();
    await expect(
      verifyInstalledWindowsPayload(executable, "arm64", "0.1.40", "0.1.41", verifyNewResources),
    ).rejects.toThrow("architecture mismatch");
    await expect(
      verifyInstalledWindowsPayload(executable, "x64", "0.1.41", "0.1.41", verifyNewResources),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await NodeFSP.writeFile(NodePath.join(dir, "new-resource.asar"), "");
    await expect(
      verifyInstalledWindowsPayload(executable, "x64", "0.1.41", "0.1.41", verifyNewResources),
    ).resolves.toBeUndefined();
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

test("rejects a wrong offer or downloaded version", () => {
  const state = {
    enabled: true,
    channel: "latest",
    status: "available",
    currentVersion: "0.1.40",
    hostArch: "x64",
    appArch: "x64",
    runningUnderArm64Translation: false,
    availableVersion: "0.1.41",
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  } satisfies DesktopUpdateState;
  assertUpdateState(state, "stable", "0.1.41", "available");
  expect(() => assertUpdateState(state, "nightly", "0.1.41", "available")).toThrow("Unexpected");
  expect(() => assertUpdateState(state, "stable", "0.1.42", "available")).toThrow("Unexpected");
  expect(() =>
    assertUpdateState(
      { ...state, status: "downloaded", downloadedVersion: "0.1.42" },
      "stable",
      "0.1.41",
      "downloaded",
    ),
  ).toThrow("Unexpected");
});

test("bounds an unresponsive UI and runs cleanup", async () => {
  let cleanedUp = false;
  await expect(
    withWindowsCleanup(
      () => within(new Promise(() => {}), 0, "Checking for update"),
      async () => {
        cleanedUp = true;
      },
    ),
  ).rejects.toThrow("Checking for update timed out");
  expect(cleanedUp).toBe(true);
});

test("reports both lost data and cleanup failure", async () => {
  const cleanup = new Error("Uninstall failed");
  await expect(
    withWindowsCleanup(
      async () => assertSentinel(null, "expected"),
      async () => {
        throw cleanup;
      },
    ),
  ).rejects.toMatchObject({
    errors: [expect.objectContaining({ message: "Renderer storage sentinel was lost" }), cleanup],
  });
});

test("rejects altered cached installer bytes with the shared release verifier", async () => {
  const { verifyWindowsUpdater } = NodeModule.createRequire(import.meta.url)(
    "../.github/scripts/verify-windows-updater.cjs",
  );
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-upgrade-hash-test-"));
  try {
    const installer = "EgressCode-0.1.41-x64.exe";
    const sha512 = NodeCrypto.createHash("sha512").update("candidate").digest("base64");
    const manifest = NodePath.join(dir, "latest.yml");
    const file = NodePath.join(dir, installer);
    await NodeFSP.writeFile(
      manifest,
      `version: 0.1.41\nfiles:\n  - url: ${installer}\n    sha512: ${sha512}\n    size: 9\nreleaseDate: 2026-12-12T00:00:00Z\n`,
    );
    await NodeFSP.writeFile(file, "candidate");
    await expect(verifyWindowsUpdater(manifest, "0.1.41", "x64")).resolves.toBeUndefined();
    await NodeFSP.writeFile(file, "altered!!");
    await expect(verifyWindowsUpdater(manifest, "0.1.41", "x64")).rejects.toThrow(
      "SHA-512 mismatch",
    );
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
