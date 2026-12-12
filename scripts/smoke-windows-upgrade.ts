// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { NodeServices } from "@effect/platform-node";
import type { Page } from "playwright-core";
import type { DesktopBridge, DesktopUpdateState } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { withMockUpdateServer } from "./mock-update-server.ts";
import { resolvePreviousReleaseTag } from "./resolve-previous-release-tag.ts";
import { windowsExecutableArchitecture } from "./smoke-cli-archive.ts";
import {
  assertDesktopFixture,
  closeDesktop,
  launchDesktop,
  seedDesktopFixture,
  STEP_TIMEOUT_MS,
} from "./smoke-desktop-app.ts";

type Channel = "stable" | "nightly" | "preview";
type Arch = "x64" | "arm64";

interface ReleaseIdentity {
  channel: Channel;
  currentTag: string;
  previousTag?: string;
  bootstrapTag?: string;
}

export interface WindowsUpgradeOptions extends ReleaseIdentity {
  version: string;
  arch: Arch;
  runner: string;
  untrustedBundle: boolean;
  candidateDirectory: string;
  baselineDirectory: string;
  mode: "upgrade" | "bootstrap" | "preview";
}

const INSTALL_TIMEOUT_MS = 120_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const runFile = NodeUtil.promisify(NodeChildProcess.execFile);
const versionOf = (tag: string) => tag.replace(/^(?:nightly-)?v/, "");
const installerName = (version: string, arch: Arch) => `EgressCode-${version}-${arch}.exe`;
const manifestName = (channel: Channel) => (channel === "nightly" ? "nightly.yml" : "latest.yml");

export async function selectWindowsBaseline(identity: ReleaseIdentity, releases: unknown) {
  if (identity.channel === "preview") return undefined;
  if (!Array.isArray(releases)) throw new Error("Expected published release list");
  const published: string[] = [];
  for (const release of releases) {
    if (
      !release ||
      typeof release.tag_name !== "string" ||
      typeof release.draft !== "boolean" ||
      typeof release.prerelease !== "boolean" ||
      (!release.draft &&
        (typeof release.published_at !== "string" ||
          !Number.isFinite(Date.parse(release.published_at))))
    ) {
      throw new Error("Invalid published release metadata");
    }
    if (!release.draft) published.push(release.tag_name);
  }
  const previous = await Effect.runPromise(
    resolvePreviousReleaseTag(identity.channel, identity.currentTag, published),
  );
  if (previous && previous === identity.previousTag) {
    if (published.filter((tag) => tag === previous).length !== 1) {
      throw new Error("Ambiguous published predecessor");
    }
    return previous;
  }
  if (!previous && identity.bootstrapTag === identity.currentTag) return undefined;
  throw new Error("Expected an earlier same-channel published predecessor matching preflight");
}

export function assertWindowsRunner(
  options: Pick<WindowsUpgradeOptions, "arch" | "runner" | "untrustedBundle">,
  platform = Effect.runSync(HostProcess.Platform),
  nodeArch = Effect.runSync(HostProcess.Architecture),
  env = process.env,
) {
  if (
    options.untrustedBundle ||
    platform !== "win32" ||
    env.GITHUB_ACTIONS !== "true" ||
    env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    env.RUNNER_OS !== "Windows" ||
    env.GITHUB_REPOSITORY !== "ElGodMES/EgressCode" ||
    !env.GITHUB_WORKFLOW_REF?.startsWith("ElGodMES/EgressCode/.github/workflows/release.yml@") ||
    !["push", "schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME ?? "") ||
    !(
      (options.arch === "x64" && options.runner === "windows-2025" && env.RUNNER_ARCH === "X64") ||
      (options.arch === "arm64" &&
        options.runner === "windows-11-arm" &&
        env.RUNNER_ARCH === "ARM64")
    ) ||
    nodeArch !== options.arch
  ) {
    throw new Error(
      "Windows installer smoke requires the trusted native GitHub-hosted release runner",
    );
  }
}

export async function within<T>(promise: Promise<T>, timeout: number, step: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      NodeTimersPromises.setTimeout(timeout, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`${step} timed out`);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

export function assertUpdateState(
  state: DesktopUpdateState,
  channel: Channel,
  version: string,
  stage: "available" | "downloaded",
) {
  if (
    !state.enabled ||
    state.channel !== (channel === "stable" ? "latest" : channel) ||
    state.status !== stage ||
    state.availableVersion !== version ||
    (stage === "downloaded" && state.downloadedVersion !== version)
  ) {
    throw new Error(`Unexpected ${stage} update state for ${channel} ${version}`);
  }
}

export function assertSentinel(actual: string | null, expected: string) {
  if (actual !== expected) throw new Error("Renderer storage sentinel was lost");
}

function cleanWindowsEnvironment() {
  const allowed = new Set([
    "APPDATA",
    "COMPUTERNAME",
    "COMSPEC",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "OS",
    "PATH",
    "PATHEXT",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "PUBLIC",
    "SYSTEMDRIVE",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "USERDOMAIN",
    "USERNAME",
    "USERPROFILE",
    "WINDIR",
  ]);
  return Object.fromEntries(
    Object.entries(process.env)
      .map(([key, value]) => [key.toUpperCase(), value] as const)
      .filter(([key]) => allowed.has(key)),
  );
}

async function terminateWindowsTree(child: NodeChildProcess.ChildProcess, env: NodeJS.ProcessEnv) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    await runFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      env,
      windowsHide: true,
      timeout: 10_000,
    }).catch(() => child.kill());
  }
}

export async function runQuiet(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
) {
  const uninstaller = args.at(-1)?.startsWith("_?=") ?? false;
  const child = NodeChildProcess.spawn(file, args, {
    env,
    windowsHide: true,
    stdio: "ignore",
    ...(uninstaller ? { windowsVerbatimArguments: true, argv0: `"${file}"` } : {}),
  });
  const operation = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(Object.assign(new Error("Child exited unsuccessfully"), { code: code ?? signal }));
    });
  });
  // NSIS can spawn a helper, so a timeout must terminate the owned process tree.
  try {
    await within(operation, timeout, NodePath.basename(file));
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await terminateWindowsTree(child, env);
      await within(
        operation.catch(() => undefined),
        10_000,
        "Process cleanup",
      );
    }
    throw new Error(
      `${NodePath.basename(file)} failed: ${(error as NodeJS.ErrnoException).code ?? "timeout"}`,
      { cause: error },
    );
  }
}

const UNINSTALL_KEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";

async function readUninstallRegistry(hive: string, view: string, env: NodeJS.ProcessEnv) {
  try {
    const { stdout } = await runFile(
      "reg.exe",
      ["query", `${hive}\\${UNINSTALL_KEY}`, "/s", view],
      {
        env,
        windowsHide: true,
        timeout: STEP_TIMEOUT_MS,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    return stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (
      String(failure.code) === "1" &&
      failure.stderr?.trim() ===
        "ERROR: The system was unable to find the specified registry key or value."
    ) {
      return "";
    }
    throw new Error("Could not inspect Windows uninstall registry", { cause: error });
  }
}

async function registrations(env: NodeJS.ProcessEnv) {
  const locations = await Promise.all(
    ["HKCU", "HKLM"].flatMap((hive) =>
      ["/reg:32", "/reg:64"].map(async (view) => {
        const stdout = await readUninstallRegistry(hive, view, env);
        return stdout
          .split(/\r?\n\r?\n/)
          .filter((entry) =>
            /^\s*(DisplayName|UninstallString)\s+REG_\w+\s+.*\bEgress ?Code\b/im.test(entry),
          )
          .map((entry) => ({ hive, entry }));
      }),
    ),
  );
  return locations.flat();
}

export async function withWindowsCleanup<T>(use: () => Promise<T>, cleanup: () => Promise<void>) {
  const result = await Promise.resolve()
    .then(use)
    .then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  try {
    await cleanup();
  } catch (error) {
    if (!result.ok)
      throw new AggregateError([result.error, error], "Smoke and cleanup failed", { cause: error });
    throw error;
  }
  if (!result.ok) throw result.error;
  return result.value;
}

async function withInstalledWindow(
  executable: string,
  version: string,
  arch: Arch,
  env: NodeJS.ProcessEnv,
  use: (page: Page) => Promise<void>,
) {
  const app = await launchDesktop(executable, env).catch((error: unknown) => {
    throw new Error("Could not launch installed Electron", { cause: error });
  });
  await withWindowsCleanup(
    async () => {
      const runtimeVersion = await within(
        app.evaluate(({ app }) => app.getVersion()),
        STEP_TIMEOUT_MS,
        "Reading installed version",
      );
      if (runtimeVersion !== version) throw new Error("Unexpected installed Electron version");
      const page = await app.firstWindow({ timeout: STEP_TIMEOUT_MS });
      await assertDesktopFixture(page).catch(() => {
        throw new Error("Installed desktop could not reopen the seeded thread and message");
      });
      const runtimeArch = await within(
        page.evaluate(async () => {
          const bridge = (window as unknown as { desktopBridge: DesktopBridge }).desktopBridge;
          return (await bridge.getUpdateState()).appArch;
        }),
        STEP_TIMEOUT_MS,
        "Reading installed runtime architecture",
      );
      if (runtimeArch !== arch) throw new Error("Unexpected installed Electron architecture");
      await use(page);
    },
    () => closeDesktop(app, (child) => terminateWindowsTree(child, env)),
  );
}

export async function verifyInstalledWindowsPayload(
  executable: string,
  arch: Arch,
  installedVersion: string,
  candidateVersion: string,
  verifyCandidate: () => Promise<void>,
) {
  const installedArch = await Effect.runPromise(
    windowsExecutableArchitecture(executable).pipe(Effect.provide(NodeServices.layer)),
  );
  if (installedArch !== arch) throw new Error("Installed executable architecture mismatch");
  if (installedVersion === candidateVersion) await verifyCandidate();
}

export function resolveWindowsInstallPaths(localAppData: string) {
  const local = NodeFS.realpathSync(localAppData);
  const installDir = NodePath.join(local, "Programs", "EgressCode");
  if (NodeFS.lstatSync(installDir, { throwIfNoEntry: false })) {
    throw new Error("Existing Egress Code installation on Windows runner");
  }
  return { local, installDir, installerCache: NodePath.join(local, "egresscode-updater") };
}

export async function smokeWindowsUpgrade(options: WindowsUpgradeOptions): Promise<void> {
  assertWindowsRunner(options);
  const { arch, channel, version, mode } = options;
  if (
    options.currentTag !== `v${version}` ||
    !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version) ||
    (channel === "preview") !== (mode === "preview") ||
    (mode === "bootstrap" && options.bootstrapTag !== options.currentTag)
  )
    throw new Error("Invalid Windows release smoke mode or version");

  const installEnv = cleanWindowsEnvironment();
  const realLocal = process.env.LOCALAPPDATA;
  const runnerTemp = process.env.RUNNER_TEMP;
  if (
    !realLocal ||
    !runnerTemp ||
    !NodePath.isAbsolute(realLocal) ||
    !NodePath.isAbsolute(runnerTemp)
  ) {
    throw new Error("Missing disposable runner directories");
  }
  const { local, installDir, installerCache } = resolveWindowsInstallPaths(realLocal);
  installEnv.LOCALAPPDATA = local;
  if ((await registrations(installEnv)).length) {
    throw new Error("Existing Egress Code installation on Windows runner");
  }

  if (NodeFS.lstatSync(installerCache, { throwIfNoEntry: false })) {
    throw new Error("Existing Egress Code installer cache on Windows runner");
  }

  const tools = import.meta.dirname;
  const candidateName = installerName(version, arch);
  const candidate = NodePath.resolve(options.candidateDirectory, candidateName);
  const candidateManifest = NodePath.resolve(
    options.candidateDirectory,
    manifestName(channel).replace(".yml", `-win-${arch}.yml`),
  );
  const verify = (manifest: string, version: string, target: Arch | "both") =>
    runQuiet(
      process.execPath,
      [NodePath.join(tools, "verify-windows-updater.cjs"), manifest, version, target],
      installEnv,
      INSTALL_TIMEOUT_MS,
    );
  if (!NodeFS.existsSync(candidate)) throw new Error("Candidate installer is missing");
  if (channel !== "preview") await verify(candidateManifest, version, arch);
  if (mode !== "preview") {
    const tag = await selectWindowsBaseline(
      options,
      readPublishedReleasePages(NodePath.resolve(options.baselineDirectory, "releases.json")),
    );
    if ((tag === undefined) !== (mode === "bootstrap")) {
      throw new Error("Selected Windows smoke mode does not match published release evidence");
    }
  }
  let baseline: string | undefined;
  let initialVersion = version;
  if (mode === "upgrade") {
    const tag = options.previousTag;
    if (
      !tag ||
      (await Effect.runPromise(resolvePreviousReleaseTag(channel, options.currentTag, [tag]))) !==
        tag
    ) {
      throw new Error("Invalid Windows upgrade baseline");
    }
    initialVersion = versionOf(tag);
    await verify(
      NodePath.resolve(options.baselineDirectory, manifestName(channel)),
      initialVersion,
      "both",
    );
    baseline = NodePath.resolve(options.baselineDirectory, installerName(initialVersion, arch));
  }

  const home = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(runnerTemp), "ec-windows-upgrade-"),
  );
  const setupTemp = NodePath.join(home, "setup-temp");
  const executable = NodePath.join(installDir, "EgressCode.exe");
  let installAttempted = false;
  const install = async (file: string, expected: string) => {
    installAttempted = true;
    await runQuiet(file, ["/S", "/currentuser"], installEnv, INSTALL_TIMEOUT_MS);
    await findUninstaller();
    await verifyInstalledWindowsPayload(executable, arch, expected, version, () =>
      runQuiet(
        process.execPath,
        [
          NodePath.join(tools, "verify-windows-desktop-artifact.mjs"),
          "--app-dir",
          installDir,
          "--arch",
          arch,
          "--build-version",
          version,
          "--expect-wsl-runtime",
        ],
        installEnv,
        INSTALL_TIMEOUT_MS,
      ),
    );
    console.log(`Verified installed ${expected} (${arch}).`);
  };
  const findUninstaller = async () => {
    const entries = await registrations(installEnv);
    const paths = new Set(
      entries.map(({ hive, entry }) => {
        const file = /^\s*UninstallString\s+REG_\w+\s+"([^"]+)"[ \t]+\/currentuser\s*$/im.exec(
          entry,
        )?.[1];
        if (
          !file ||
          hive !== "HKCU" ||
          NodePath.dirname(file).toLowerCase() !== installDir.toLowerCase() ||
          !/^Uninstall .+\.exe$/i.test(NodePath.basename(file)) ||
          !NodeFS.existsSync(file) ||
          NodeFS.realpathSync(file).toLowerCase() !== file.toLowerCase()
        ) {
          throw new Error("Unexpected Windows uninstall registration");
        }
        return file;
      }),
    );
    if (paths.size !== 1) throw new Error("Missing or ambiguous per-user uninstall registration");
    return [...paths][0]!;
  };

  await withWindowsCleanup(
    async () => {
      NodeFS.mkdirSync(setupTemp);
      installEnv.TEMP = setupTemp;
      installEnv.TMP = setupTemp;
      const env = {
        ...installEnv,
        APPDATA: NodePath.join(home, "roaming"),
        LOCALAPPDATA: NodePath.join(home, "local"),
        TEMP: NodePath.join(home, "temp"),
        TMP: NodePath.join(home, "temp"),
        ECCODE_HOME: NodePath.join(home, "ec"),
        ECCODE_TELEMETRY_ENABLED: "false",
      };
      for (const path of [env.APPDATA, env.LOCALAPPDATA, env.TEMP]) NodeFS.mkdirSync(path);
      seedDesktopFixture(env.ECCODE_HOME);
      NodeFS.writeFileSync(
        NodePath.join(env.ECCODE_HOME, "userdata", "cli-command-first-launch"),
        "",
      );
      const sentinel = NodeCrypto.randomUUID();
      const remember = async (page: Page) => {
        await within(
          page.evaluate((value) => localStorage.setItem("release-smoke", value), sentinel),
          STEP_TIMEOUT_MS,
          "Persisting storage sentinel",
        );
      };
      await install(baseline ?? candidate, initialVersion);
      const updatesDisabled = { ...env, ECCODE_DISABLE_AUTO_UPDATE: "true" };
      if (baseline) {
        const feed = NodePath.join(home, "feed");
        NodeFS.mkdirSync(feed);
        const manifest = manifestName(channel);
        NodeFS.copyFileSync(candidateManifest, NodePath.join(feed, manifest));
        for (const suffix of ["", ".blockmap"])
          NodeFS.copyFileSync(candidate + suffix, NodePath.join(feed, candidateName + suffix));
        await Effect.runPromise(
          withMockUpdateServer(feed, (port, served) =>
            Effect.promise(async () => {
              await withInstalledWindow(
                executable,
                initialVersion,
                arch,
                {
                  ...env,
                  ECCODE_DESKTOP_MOCK_UPDATES: "true",
                  ECCODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: String(port),
                },
                async (page) => {
                  await remember(page);
                  const offer = await within(
                    page.evaluate(async () => {
                      const bridge = (window as unknown as { desktopBridge: DesktopBridge })
                        .desktopBridge;
                      const check = await bridge.checkForUpdate();
                      if (check.checked || check.state.status !== "checking") return check.state;
                      // The startup check can hold the reservation when the renderer opens.
                      return new Promise<DesktopUpdateState>((resolve, reject) => {
                        const finish = (state: DesktopUpdateState) => {
                          if (state.status === "checking") return;
                          unsubscribe();
                          resolve(state);
                        };
                        const unsubscribe = bridge.onUpdateState(finish);
                        void bridge.getUpdateState().then(finish, (error: unknown) => {
                          unsubscribe();
                          reject(error);
                        });
                      });
                    }),
                    STEP_TIMEOUT_MS,
                    "Checking for update",
                  );
                  assertUpdateState(offer, channel, version, "available");
                  const download = await within(
                    page.evaluate(() =>
                      (
                        window as unknown as { desktopBridge: DesktopBridge }
                      ).desktopBridge.downloadUpdate(),
                    ),
                    DOWNLOAD_TIMEOUT_MS,
                    "Downloading update",
                  );
                  if (!download.accepted || !download.completed)
                    throw new Error("Update download did not complete");
                  assertUpdateState(download.state, channel, version, "downloaded");
                  if (!served.has(`/${manifest}`) || !served.has(`/${candidateName}`)) {
                    throw new Error("Loopback updater manifest or installer request was missing");
                  }
                },
              );
            }),
          ),
        );
        const pending = NodePath.join(env.LOCALAPPDATA, "egresscode-updater", "pending");
        const downloadedManifest = NodePath.join(pending, manifest);
        NodeFS.copyFileSync(candidateManifest, downloadedManifest);
        await verify(downloadedManifest, version, arch);
        await install(NodePath.join(pending, candidateName), version);
      } else {
        await withInstalledWindow(executable, version, arch, updatesDisabled, remember);
        console.log(`Upgrade skipped (${mode}).`);
      }
      await withInstalledWindow(executable, version, arch, updatesDisabled, async (page) => {
        const actual = await within(
          page.evaluate(() => localStorage.getItem("release-smoke")),
          STEP_TIMEOUT_MS,
          "Reading storage sentinel",
        );
        assertSentinel(actual, sentinel);
      });
      console.log("Installed app reopened the fixture and retained renderer storage.");
    },
    async () => {
      try {
        if (
          installAttempted &&
          (NodeFS.existsSync(installDir) || (await registrations(installEnv)).length)
        ) {
          const uninstaller = await findUninstaller();
          // Wait for the real uninstaller instead of the launcher that copies itself to TEMP.
          await runQuiet(
            uninstaller,
            ["/S", "/currentuser", `_?=${installDir}`],
            installEnv,
            INSTALL_TIMEOUT_MS,
          );
          if (NodeFS.existsSync(executable) || (await registrations(installEnv)).length) {
            throw new Error("Windows uninstall did not remove the executable and registration");
          }
          NodeFS.rmSync(installDir, { recursive: true, force: true, maxRetries: 5 });
        }
      } finally {
        try {
          if (installAttempted) {
            NodeFS.rmSync(installerCache, { recursive: true, force: true, maxRetries: 5 });
          }
        } finally {
          NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
        }
      }
    },
  );
}

function readPublishedReleasePages(file: string): unknown[] {
  const pages: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) {
    throw new Error("Invalid paginated published release list");
  }
  return pages.flat();
}

export async function runWindowsUpgradeCli(args = process.argv.slice(2)) {
  const env = process.env;
  const channel = env.RELEASE_CHANNEL;
  const arch = env.RELEASE_ARCH;
  const version = env.RELEASE_VERSION ?? "";
  if (
    (channel !== "stable" && channel !== "nightly" && channel !== "preview") ||
    (arch !== "arm64" && arch !== "x64")
  )
    throw new Error("Invalid Windows release channel or architecture");
  const options = {
    channel,
    arch,
    version,
    currentTag: `v${version}`,
    previousTag: env.PREVIOUS_TAG ?? "",
    bootstrapTag: env.WINDOWS_UPGRADE_BOOTSTRAP_TAG ?? "",
    runner: env.VERIFY_RUNNER ?? "",
    untrustedBundle: env.UNTRUSTED_BUNDLE !== "false",
  };
  const [command, value] = args;
  assertWindowsRunner(options);
  if (command === "guard") return;
  if (command === "baseline") {
    if (channel === "preview") return;
    if (!value) throw new Error("Missing published release list");
    const tag = await selectWindowsBaseline(options, readPublishedReleasePages(value));
    if (tag) console.log(tag);
    return;
  }
  if (
    command !== "smoke" ||
    (value !== "upgrade" && value !== "bootstrap" && value !== "preview")
  ) {
    throw new Error("Expected a Windows smoke mode");
  }
  await smokeWindowsUpgrade({
    ...options,
    mode: value,
    candidateDirectory: "release-desktop",
    baselineDirectory: "verify/baseline",
  });
}
