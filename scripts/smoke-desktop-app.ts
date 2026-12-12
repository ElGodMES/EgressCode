// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// Launches a packaged desktop app against a seeded EC home, opens a thread, and checks its
// messages render. Release jobs run it so a build whose backend or bundle cannot start fails
// before it is published.
import type * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

// A snapshot from an older build on purpose: the packaged server must migrate it forward, as it
// does for every upgrading user. It holds one project and two threads, nothing else.
export const FIXTURE_DB = NodePath.join(
  import.meta.dirname,
  "fixtures/desktop-launch/statev2.sqlite",
);
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
export const STEP_TIMEOUT_MS = 60_000;

export function seedDesktopFixture(ecHome: string) {
  const userdata = NodePath.join(ecHome, "userdata");
  NodeFS.mkdirSync(userdata, { recursive: true });
  NodeFS.copyFileSync(
    FIXTURE_DB,
    NodePath.join(userdata, "statev2.sqlite"),
    NodeFS.constants.COPYFILE_EXCL,
  );
}

export const launchDesktop = (
  executablePath: string,
  env: NodeJS.ProcessEnv,
  args: string[] = [],
) =>
  _electron.launch({
    executablePath,
    args: [...args, "--no-sandbox"],
    env: Object.fromEntries(
      Object.entries(env).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
    timeout: STEP_TIMEOUT_MS,
  });

export async function assertDesktopFixture(page: Page) {
  const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
  await thread.click({ timeout: STEP_TIMEOUT_MS });
  await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
}

export async function closeDesktop(
  app: ElectronApplication,
  forceClose: (child: NodeChildProcess.ChildProcess) => void | Promise<void> = (child) => {
    child.kill("SIGKILL");
  },
) {
  const child = app.process();
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  void app.close().catch(() => {});
  const timeout = () => NodeTimersPromises.setTimeout(10_000, false, { ref: false });
  if (await Promise.race([exited.then(() => true), timeout()])) return;
  await forceClose(child);
  if (!(await Promise.race([exited.then(() => true), timeout()]))) {
    throw new Error("Desktop process did not exit");
  }
}

async function runDesktopLaunchCli() {
  const { values } = NodeUtil.parseArgs({
    options: {
      executable: { type: "string" },
      // An unpackaged app directory for a plain Electron executable, as PR CI runs it.
      app: { type: "string" },
      "artifacts-dir": { type: "string" },
    },
  });
  const executable = values.executable;
  if (!executable)
    throw new Error(
      "Usage: smoke-desktop-app.ts --executable <app> [--app <dir>] [--artifacts-dir <dir>]",
    );
  const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "desktop-launch-check");

  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ec-desktop-launch-"));
  const ecHome = NodePath.join(home, "ec");
  seedDesktopFixture(ecHome);

  let step = "launching the app";
  let app: ElectronApplication | undefined;
  try {
    // Keep the runner's HOME for the macOS login keychain.
    app = await launchDesktop(
      executable,
      {
        ...process.env,
        XDG_CONFIG_HOME: NodePath.join(home, ".config"),
        XDG_DATA_HOME: NodePath.join(home, ".local/share"),
        ECCODE_HOME: ecHome,
        ECCODE_TELEMETRY_ENABLED: "false",
        ECCODE_DISABLE_AUTO_UPDATE: "true",
      },
      values.app ? [NodePath.resolve(values.app)] : [],
    );
    // A backend that never starts leaves no window, or only the "could not start" window, so the
    // thread wait below fails either way and its screenshot shows the startup error.
    step = "waiting for the first window";
    const page = await app.firstWindow({ timeout: STEP_TIMEOUT_MS });
    try {
      step = "opening the seeded thread";
      await assertDesktopFixture(page);
    } catch (error) {
      NodeFS.mkdirSync(artifactsDir, { recursive: true });
      await page
        .screenshot({ path: NodePath.join(artifactsDir, "window.png"), timeout: 10_000 })
        .catch(() => {});
      throw error;
    }
    console.log("Desktop launch check passed: the app opened and showed the seeded thread.");
  } catch (error) {
    console.error(`Desktop launch check failed while ${step}.`);
    NodeFS.mkdirSync(artifactsDir, { recursive: true });
    console.error(error instanceof Error ? error.message : error);
    const logs = NodePath.join(ecHome, "userdata/logs");
    if (NodeFS.existsSync(logs)) {
      NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
      const serverLog = NodePath.join(logs, "server-child.log");
      if (NodeFS.existsSync(serverLog)) {
        console.error("\nLast backend output (server-child.log):");
        console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n"));
      }
    }
    process.exitCode = 1;
  } finally {
    try {
      if (app) await closeDesktop(app);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

if (import.meta.main) await runDesktopLaunchCli();
