# Install Egress Code

Egress Code runs coding agents on your computer and lets you control them from its
desktop, web, or mobile app. Set up the machine where the agents will work first.

## Requirements

You need an installed, authenticated provider before starting a thread. You can
launch Egress Code and configure providers afterwards.

## Command line

Public [GitHub Releases](https://github.com/ElGodMES/EgressCode/releases) do not
currently publish prebuilt standalone `ec` archives. To run Egress Code now,
[build and run from source](../../README.md#build-and-run-from-source).

Once prebuilt standalone `ec` archives are published for Windows (`x64` and
`arm64`), Linux (`x64` and `arm64`), and Apple Silicon (`arm64`), installers and
`npx ec` resolve the archive for your platform and architecture:

```bash
curl -fsSL https://raw.githubusercontent.com/ElGodMES/EgressCode/main/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/ElGodMES/EgressCode/main/scripts/install.ps1 | iex
```

This installs the `ec` command to `~/.local/bin`. If that folder is not on your
`PATH` yet, the installer says so and, for zsh, bash on Linux, and fish, prints
a command to add it. On Windows, `ec` works in the same PowerShell window right
away; add the folder to your `PATH` for new windows. If an `ec` that the
installer or the desktop app did not create is already there, it leaves that
one alone and stops. Set `ECCODE_CHANNEL=nightly` to install the nightly train, or
`ECCODE_VERSION` to pin an exact version.

| Task                                  | Command                                                                 |
| ------------------------------------- | ----------------------------------------------------------------------- |
| Start the server and open the web app | `ec`                                                                    |
| Start the server without a browser    | `ec serve`                                                              |
| Use it from your other devices        | `ec up` ([details](./remote-access.md))                                 |
| Keep it running in the background     | `ec service install` ([details](./background-service.md))               |
| Move to the newest release            | `ec update`                                                             |
| Reclaim database space                | `ec doctor` ([details](./background-service.md#reclaim-database-space)) |
| Remove it again                       | `ec uninstall`                                                          |

Run `ec help` or `ec --help` for the full reference. To start in a new working
directory, use an explicit path such as `ec ./my-project`. A bare directory name
is accepted only if it already exists.

If `ec` or `ec start` reports an already running server, run the `ec pair`
command it names and open the pairing URL to connect to that server. Stop it
before starting a replacement, or use a different `--base-dir` for an
independent server.

### Intel Macs

There is no packaged `ec` executable for Intel Macs. To
run a server there, build it from source with `vp`, which provides the Node version it needs
([Install vp](../operations/development.md#first-checkout)):

```bash
git clone https://github.com/ElGodMES/EgressCode
cd EgressCode && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

`ec update` and the background service do not apply to a server run this way;
update it with `git pull` and a rebuild.

## Desktop app

Public [GitHub Releases](https://github.com/ElGodMES/EgressCode/releases) do not
currently publish prebuilt desktop installers. To run Egress Code now,
[build and run from source](../../README.md#build-and-run-from-source), or package
a Windows installer from source with `vp run dist:desktop:win`,
`vp run dist:desktop:win:x64`, or `vp run dist:desktop:win:arm64` (see the
[development runbook](../operations/development.md#desktop-artifacts)).

Once prebuilt desktop installers are published on
[GitHub Releases](https://github.com/ElGodMES/EgressCode/releases), download the
Windows `x64` or `arm64` NSIS installer (`.exe`). It bundles the local server
and the `ec` command and supports WSL environments. On macOS and Linux, use the
web app from source (or the standalone CLI once published).

### The `ec` command

The desktop app includes the `ec` command-line tool. A new install sets it up
on first launch. After an update or any time, choose **Install** under
**Settings → System & iPhone → ec command** (`/settings/maintenance`). The desktop app adds its command folder
to your `PATH`. Open a new terminal afterwards. Choose **Remove** in the same
settings section to take it off. If you already have another `ec`, it stays as it is.

### Windows Subsystem for Linux

Choose a WSL distro in **Settings → System & iPhone → Advanced → WSL backend** (`/settings/maintenance`) to run agents and projects
there. Install the provider CLIs inside that distro. Egress Code installs its own
server runtime there automatically; the first launch after an app update can
take longer.

### Open a project from a terminal

With the desktop app already running on the same machine:

```bash
ec app
```

This opens a new thread for the current directory, adding the project if needed.
Pass a path, such as `ec app ../my-project`, to open another directory. It requires
the desktop app, so a standalone server or an SSH session is not enough. If the
command cannot reach the app, start or update the desktop app and try again.

### Drop a folder on the sidebar

Drag one or more folders from File Explorer onto the
sidebar. Each one opens as a project on this computer, the same as `ec app`.
Files dropped on a thread still attach to that thread. Browsers do not share
folder paths, so in the web app use **Add project** instead.

## Mobile app

The native iPhone companion in [`apps/mobile`](../../apps/mobile) pairs
with any running Desktop or CLI server via `ec up` or `ec pair` over LAN,
Tailscale, or the built-in tunnel ([remote access](./remote-access.md)).

- **App Store:** [Get Egress Code for iPhone](https://apps.apple.com/us/app/eccode-remote-claude-more/id6787819824).
- **Build from source:** On a Mac, use `vp run mobile:install ios` for an iOS Simulator,
  or run `vp run ios:dev` from `apps/mobile` for a physical iPhone. See
  [`apps/mobile/README.md`](../../apps/mobile/README.md).

If the app crashes during launch, open Settings → Diagnostics on the next launch
that succeeds. It lists startup crashes from the last 7 days with the error and
component stack. Copy the report and paste it into a GitHub issue. Error
messages can quote values from the app, so read it over before sharing.

## Providers

Open **Settings → Providers & tools** (`/settings/providers`) in the web or desktop app, select the environment,
and enable the provider you want. Installation, login, and configuration belong
to that environment's machine, even when you connect from a phone or another
computer.

| Provider    | Install and authenticate                                                                                                                                                      |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | [Connect with ChatGPT](./providers-codex.md#connect-with-chatgpt), or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.                     |
| Claude      | Install [Claude Code](https://claude.com/product/claude-code), then run `claude auth login`.                                                                                  |
| Cursor      | Install [Cursor CLI](https://cursor.com/cli), then run `agent login`.                                                                                                         |
| Grok Build  | Install [Grok Build CLI](https://x.ai/cli), then run `grok login`.                                                                                                            |
| Kiro        | Install [Kiro CLI](https://kiro.dev/docs/cli/), then run `kiro-cli login`.                                                                                                    |
| OpenAI API  | Opt-in direct API provider in **Settings → Providers & tools**; see [OpenAI API](./providers-openai.md).                                                                      |
| Gemini API  | Opt-in direct Vertex AI provider using a Google Cloud API key (no CLI required) or server ADC with automatic Google Cloud CLI setup; see [Gemini API](./providers-gemini.md). |
| OpenCode    | Install [OpenCode](https://opencode.ai), then run `opencode auth login`.                                                                                                      |
| Antigravity | Install and sign in with Google from Egress Code's provider settings.                                                                                                         |
| Pi          | Install [Pi](./providers-pi.md#set-up-pi) with Node.js 22.19 or newer, then run `pi` and `/login`.                                                                            |
| Muse Code   | Install [Muse Code](https://dev.meta.ai/docs/muse-code) on the server, run `muse login`, then enable it in **Settings → Providers & tools**.                                  |
| fx          | Install [fx](https://fx.sh) with `curl -fsSL https://fx.sh/setup.sh \| bash`, then run `fx login`.                                                                            |

Provider CLIs must be on the server's `PATH`. If Egress Code cannot find one, set its
**Binary path** in provider settings, especially when using a version manager.
Cursor's executable is `cursor-agent`, although its login command is
`agent login`. Codex connected through ChatGPT, Antigravity, and Gemini API in
Google Cloud ADC mode can use their managed runtimes without a `PATH` entry.

Egress Code warns when a provider version has known compatibility problems with your
release. Check **Settings → Providers & tools** on that environment for the recommended
version or range. When its package manager supports installing a specific version,
you can install the recommendation there. Otherwise use the provider's installer
on the environment's machine. An unlisted version is unverified.

When a provider CLI is behind its latest release, **Settings → Providers & tools**
shows an **Update** button on eligible provider rows and in the detail header.
Open the update icon beside the version to see details, **Update now**, and
manual update instructions or a command when available. Updating runs the
installer that owns the CLI (Homebrew, mise, a per-user WinGet Claude install on
Windows, or a global npm, pnpm, Yarn, Bun, Volta, or Vite+ install), or the
CLI's own update command when Egress Code cannot tell. Claude, Codex, and
OpenCode installs Egress Code cannot identify, including machine-wide or
unverified WinGet installs, stay manual. Update them through the installer you
used. Egress Code runs `mise upgrade` only for a tool your mise config requests
as `latest` when the provider's binary path is a mise shim or under the tool's
`installs/<tool>/latest` link. Update a pinned version, or a path into one
version's directory, through mise yourself. Update a CLI installed with Nix
through Nix. Cursor and Antigravity update with Egress Code. Homebrew, WinGet,
and Chocolatey installs compare against the version their package manager
offers, which can trail the npm release. Update Claude installed with Chocolatey
or machine-wide WinGet through that package manager on the host machine.

The managed runtimes for Antigravity and for Codex connected through ChatGPT
first install the release Egress Code tested. When Egress Code finds a newer compatible
release, their setup in **Settings → Providers & tools** offers an update.

Add another provider instance for a separate account or configuration. Each
instance can have its own environment variables, such as API keys or a custom
base URL. Mark secret values as sensitive; after saving, Egress Code does not display
their original values.

For provider-specific setup and accounts, see [Codex](./providers-codex.md),
[Claude](./providers-claude.md), [OpenAI API](./providers-openai.md),
[Gemini API](./providers-gemini.md), [OpenCode](./providers-opencode.md),
[Antigravity](./providers-antigravity.md), [Kiro](./providers-kiro.md),
[Pi](./providers-pi.md), [Muse Code](./providers-muse.md), [fx](./providers-fx.md), and [ACP Registry](./providers-acp.md).

### Provider check timeouts

If a provider works in its CLI but Egress Code reports a timeout while checking it,
allow more time in the Egress Code server's environment. For example, give Codex and
Claude readiness checks 60 seconds:

```bash
ECCODE_CODEX_PROBE_TIMEOUT_MS=60000 ECCODE_CLAUDE_PROBE_TIMEOUT_MS=60000 ec serve
```

For a remote environment, set these on the machine running the Egress Code server.
Keep them in your launcher or service configuration to retain them across
updates, then restart the server. For systemd, add
`Environment=ECCODE_CODEX_PROBE_TIMEOUT_MS=60000` under `[Service]` in a service
override, reload systemd, and restart the service. Provider instances can also
set their own overrides in **Settings → Providers & tools**.

Each variable extends that provider's readiness-probe deadlines; a phase whose
default is already longer keeps its default. Providers with several phases can
take longer than one deadline in total. Values must be whole milliseconds no
greater than 2147483647; unset or invalid values keep the defaults.

| Provider            | Environment variable                   |
| ------------------- | -------------------------------------- |
| Codex               | `ECCODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude              | `ECCODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Cursor              | `ECCODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity         | `ECCODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Grok                | `ECCODE_GROK_PROBE_TIMEOUT_MS`         |
| Kiro                | `ECCODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx                  | `ECCODE_FX_PROBE_TIMEOUT_MS`           |
| Pi                  | `ECCODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code           | `ECCODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode            | `ECCODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry agents | `ECCODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

Longer deadlines also take longer to report a stalled check. These overrides
cover readiness and discovery, including OpenCode server startup. Usage and
config enrichment retain their own shorter limits. Turn execution, package
installation, update checks, and shutdown limits keep their existing behavior.

## Next steps

- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): choose when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Running in the background](./background-service.md): keep a host available.
- [Updating Egress Code](./updating.md): update the app and connected servers.
- [Managed policy](./managed-policy.md): configure Egress Code for everyone on a machine.
