<p align="center">
  <a href="https://github.com/ElGodMES/EgressCode">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/logo-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/readme/logo-light.svg" />
      <img alt="Egress Code banner: machined obsidian squircle emblem with a chamfered white E portal and signal-orange breakout chevron next to the Egress Code wordmark, labeled OPEN-SOURCE AGENT CONTROL PLANE, with capability pills for 10+ harnesses plus ACP, adaptive agent teams, desktop, web and mobile, and BYO subscription under MIT" src="./.github/readme/logo-dark.svg" width="100%" />
    </picture>
  </a>
</p>

<p align="center">
  <strong>Run every coding agent you already pay for from one open-source control plane on desktop, web, and mobile.</strong>
</p>

<p align="center">
  <a href="#download-and-install"><strong>Download &amp; Install</strong></a> ·
  <a href="#what-is-egress-code">What &amp; Why</a> ·
  <a href="#features">Features</a> ·
  <a href="#adaptive-agent-teams-and-mission-control">Agent Teams</a> ·
  <a href="#connect-a-coding-agent">Supported Agents</a> ·
  <a href="#zero-token-dev-and-ai-testing">Zero-Token Testing</a> ·
  <a href="#credits-and-acknowledgments">Credits</a> ·
  <a href="./docs/README.md">Docs</a>
</p>

<p align="center">
  <img src="./.github/readme/workspace-hero.webp" width="100%" alt="Live Egress Code workspace showing clean demo projects acme-api, checkout-web, and mobile-client, a completed Showcase turn with a 12 passed test summary and TypeScript code block, composer controls for Execution mode, Showcase, and voice input, and acme-api > src > math.ts open in the right-hand Diff and file inspector" />
  <br />
  <sub>Live workspace with <code>acme-api</code>, <code>checkout-web</code>, and <code>mobile-client</code>, a completed <code>Showcase</code> turn (<code>12 passed</code>), composer controls (<code>Execution mode</code>, <code>Showcase</code>, voice input), and <code>acme-api &gt; src &gt; math.ts</code> open in the right-hand inspector.</sub>
</p>

## What is Egress Code

Egress Code is an open-source, local-first control plane for coding agents. A local WebSocket server drives the agents on your workstation, Linux host, or WSL environment while **Desktop** (Electron), **Web**, and **Mobile** (React Native iOS and Android) clients stay live-synced on the exact same threads.

### Why Egress Code

- **Bring your own subscription — zero token tax:** Drive Claude Code, Codex, Antigravity, Cursor, OpenCode, Grok Build, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent with the accounts you already pay for. Switch models mid-thread or pair multiple providers on one task without paying a reseller markup.
- **Structured engineering, not just a chat box:** Real multi-file changes fail when single prompts drift, clobber files, or skip verification. Egress Code adds adaptive execution modes, isolated Git worktrees, shared visual Scratchpad memory, evidence-gated Checklist DAGs, zero-context independent code reviews, per-turn hidden Git checkpoints, and Usage Saver budgets.
- **Local-first, multi-surface, and remote-ready:** Execution, credentials, and files stay on your own machine or remote Linux, WSL, or SSH server. Start a build at your desk, check progress from the web, and inspect diffs or approve commands from your phone over LAN, Tailscale, or the built-in EC Connect tunnel.
- **Truly open (MIT):** Inspect every provider adapter and orchestration rule, add custom tools or MCP servers, restyle the UI, and fork or ship your own build.

## Download and Install

### Desktop App (Recommended)

Download the latest release from [GitHub Releases](https://github.com/ElGodMES/EgressCode/releases):

| Platform    | Architectures                          | Package & Notes                                                                                   |
| ----------- | -------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **Windows** | `x64`, `arm64`                         | NSIS installer (`.exe`), bundles local server, installs `ec` CLI, supports WSL environments.      |
| **macOS**   | `arm64` (Apple Silicon), `x64` (Intel) | Disk image (`.dmg`), bundles local server and `ec` CLI (`ec app` opens any folder from terminal). |
| **Linux**   | `x86_64`, `arm64`                      | AppImage (`.AppImage`), bundles local server and `ec` CLI.                                        |

On Linux, make the downloaded AppImage executable and run it:

```bash
chmod +x ./EgressCode-*.AppImage
./EgressCode-*.AppImage
```

### Standalone CLI (`ec`)

The standalone CLI needs no Node.js, npm, or compiler. It downloads the standalone runtime archive from GitHub Releases into `~/.ec/runtime` and links `ec` into `~/.local/bin`:

**macOS (Apple Silicon) and Linux (`x64` / `arm64`):**

```bash
curl -fsSL https://raw.githubusercontent.com/ElGodMES/EgressCode/main/scripts/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/ElGodMES/EgressCode/main/scripts/install.ps1 | iex
```

Set `ECCODE_CHANNEL=nightly` to track nightly builds or `ECCODE_VERSION` to pin a release. Intel Macs use the macOS `x64` `.dmg` desktop app or build from source.

| Command              | Action                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `ec`                 | Start the local server and open the web app                                                |
| `ec ./my-project`    | Open or create a project in a specific folder                                              |
| `ec serve`           | Start the server without opening a browser                                                 |
| `ec app`             | Open a folder in the Desktop app from your terminal                                        |
| `ec up`              | Start and expose pairing for other devices ([remote access](./docs/user/remote-access.md)) |
| `ec pair`            | Print a fresh pairing link for a running server                                            |
| `ec service install` | Run Egress Code as a background daemon ([details](./docs/user/background-service.md))      |
| `ec update`          | Upgrade to the newest release on your channel                                              |
| `ec doctor`          | Check runtime health and reclaim database space                                            |

### Build and Run from Source

Install [Vite+](https://viteplus.dev/guide/) (`vp`), which supplies the pinned Node 26 runtime automatically:

**macOS / Linux:**

```bash
curl -fsSL https://vite.plus | bash
```

**Windows (PowerShell):**

```powershell
irm https://vite.plus/ps1 | iex
```

Clone the repository, install dependencies, and start the dev server:

```bash
git clone https://github.com/ElGodMES/EgressCode.git
cd EgressCode
vp i
vp run dev
```

On Windows, use `node_modules\.bin\vp.cmd` if `vp` is not on your `PATH`. To package local desktop installers from source, run `vp run dist:desktop:win`, `vp run dist:desktop:dmg`, or `vp run dist:desktop:linux`.

### Mobile Companion (iOS and Android)

The native React Native companion in [`./apps/mobile`](./apps/mobile) pairs with any running Desktop or CLI server via `ec up` or `ec pair` over LAN, Tailscale, or the built-in tunnel ([remote access](./docs/user/remote-access.md)).

- **Android beta APKs:** Published on [GitHub Releases](https://github.com/ElGodMES/EgressCode/releases?q=android-beta-) when available.
- **Build from source:** Install locally onto a simulator, emulator, or connected device with `vp run mobile:install <ios|android>` (see the [development runbook](./docs/operations/development.md)).

### Connect a Coding Agent

Open **Settings → Providers**, choose an environment, and enable any installed and authenticated harness. See [Provider setup](./docs/user/install.md#providers) for full environment and timeout options.

| Agent            | Install & Authenticate                                                                                                  | Guide                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| **Codex**        | Connect with ChatGPT in settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login` | [Codex](./docs/user/providers-codex.md)             |
| **Claude Code**  | Install [Claude Code](https://claude.com/product/claude-code), then run `claude auth login`                             | [Claude](./docs/user/providers-claude.md)           |
| **Cursor**       | Install [Cursor CLI](https://cursor.com/cli), then run `agent login`                                                    | [Cursor](./docs/user/cursor.md)                     |
| **Antigravity**  | Install and sign in with Google directly from **Settings → Providers**                                                  | [Antigravity](./docs/user/providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai), then run `opencode auth login`                                                 | [OpenCode](./docs/user/providers-opencode.md)       |
| **Grok Build**   | Install [Grok Build CLI](https://x.ai/cli), then run `grok login`                                                       | [Providers](./docs/user/install.md#providers)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/), then run `kiro-cli login`                                               | [Kiro](./docs/user/providers-kiro.md)               |
| **Pi**           | Install Pi with Node.js 22.19+, then run `pi` and `/login`                                                              | [Pi](./docs/user/providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code), run `muse login`, and enable in **Settings → Providers**       | [Muse Code](./docs/user/providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) with `curl -fsSL https://fx.sh/setup.sh \| bash`, then run `fx login`                       | [fx](./docs/user/providers-fx.md)                   |
| **ACP Registry** | Connect any Agent Client Protocol compatible agent                                                                      | [ACP agents](./docs/user/providers-acp.md)          |

## Features

### Adaptive Agent Teams and Mission Control

Egress Code replaces fragile single-prompt loops with structured multi-agent orchestration ([adaptive execution & Usage Saver](./docs/user/adaptive-execution-and-usage-saver.md)):

- **6 execution modes:** `auto`, `native`, `augmented`, `team`, `hybrid`, and `manual`, paired with selective capability policies for `Scratchpad`, `Checklist`, and `Agent team`.
- **Prioritized team rosters & specialist roles:** Configure `Preferred` and `Fallback` teams including `Orchestrator`, `Planner`, `Coder`, `Architect`, `Researcher`, `Inspector`, `Implementer`, `Reviewer`, `Security Reviewer`, `Debugger`, `Designer`, `Test Engineer`, `Performance Specialist`, and `Integration Specialist`.
- **Evidence-gated coordination:** Checklist DAGs track dependencies and verification evidence; the Visual Scratchpad detects stale notes via file hashes; Candidate Verification Receipts and Zero-Context Independent Reviews catch regressions before landing; persistent repo lessons live in `.agents/lessons.md`.
- **Safe concurrency & resilience:** Isolated Git worktrees, file reservations (`advisory` or `enforce`), automatic provider failover on usage limits, and operator-approved cap extensions.

<p align="center">
  <img src="./.github/readme/adaptive-teams.webp" width="100%" alt="Egress Code Settings > Threads > Agent team panel showing Team priority with Team 1 Preferred and Team 2 Fallback, and Team 1 expanded with configurable Orchestrator and Planner roles" />
  <br />
  <sub><code>Settings → Threads → Agent team</code>: <code>Team priority</code> with <code>Team 1 Preferred</code> / <code>Team 2 Fallback</code> and configurable <code>Orchestrator</code> and <code>Planner</code> roles.</sub>
</p>

### Multi-Provider Control Plane and Usage Saver

Manage every local and remote harness from one place without token markups:

- **10+ native adapters + ACP Registry:** Run multiple accounts per provider with isolated homes, shadow homes, masked environment secrets, managed runtimes, and version compatibility warnings.
- **Usage Saver & execution budgets:** Choose `efficiency-first`, `balanced`, `quality-first`, `maximum-verification`, or `custom` ceilings—with **Preserve Verification Quality** keeping review and test gates intact.
- **Usage & Limits analytics:** Track cross-provider tokens, cache savings, and cumulative subagent time with 92-day local retention ([usage analytics](./docs/user/usage.md), [ACP agents](./docs/user/providers-acp.md)).

<p align="center">
  <img src="./.github/readme/providers-control-plane.webp" width="100%" alt="Egress Code Settings > Providers panel on Workstation showing authenticated Codex and Claude instances alongside Replay (dev), + Add provider, and per-instance runtime and shadow-home paths" />
  <br />
  <sub><code>Settings → Providers</code> on <code>Workstation</code>: authenticated BYO-subscription <code>Codex</code> and <code>Claude</code> instances alongside <code>Replay (dev)</code>, <code>+ Add provider</code>, and per-instance runtime/shadow-home paths.</sub>
</p>

### MCP Marketplace, Checkpoints, and 6-Forge Source Control

Keep tools, secrets, checkpoints, and pull requests tightly integrated:

- **Built-in MCP servers marketplace:** One-click toggles for **Filesystem**, **Memory**, **Postgres**, **Ponytail** (embedded), **Superpowers**, **Playwright**, and **DeepWiki** ([MCP marketplace](./docs/user/mcp-marketplace.md)).
- **Per-turn hidden Git checkpoints:** Every turn captures an automatic checkpoint for instant diff inspection and rollback.
- **6-forge source control, Linear, and 1Password:** Commit, push, open PRs, and watch PR checks across **GitHub**, **GitLab**, **Bitbucket**, **Azure DevOps**, **Forgejo**, and **GitCafe** ([source control](./docs/user/source-control.md)), link **Linear** issues, resolve secrets via **1Password** ([secrets](./docs/user/secrets.md)), and enforce granular [permission modes](./docs/user/permission-modes.md).

<p align="center">
  <img src="./.github/readme/mcp-and-source-control.webp" width="100%" alt="Egress Code Settings > Source control & issues panel showing Issue trackers (Linear) and all 7 built-in MCP servers (Filesystem, Memory, Postgres, Ponytail, Superpowers, Playwright, DeepWiki)" />
  <br />
  <sub><code>Settings → Source control &amp; issues</code>: <code>Issue trackers</code> (<code>Linear</code>) and all 7 built-in <code>MCP servers</code>.</sub>
</p>

### Visual Surfaces, Devices, and Remote Access

| Capability                                    | What It Does                                                                                                                                    | Docs                                                                                                                                              |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Visual Replies & MCP Apps**                 | Render sandboxed, theme-aware inline HTML charts, diagrams, and interactive views above replies via `html_render` / `html_preview`.             | [Visual replies](./docs/user/html-renders.md)                                                                                                     |
| **Browser Panel & Component Workbench**       | Inspect and automate a live browser tab or interactive component preview side-by-side with your thread.                                         | [Default browser](./docs/user/default-browser.md), [Browser import](./docs/user/browser-import.md)                                                |
| **Native Device Panel**                       | Stream and control live iOS Simulators and Android Emulators locally or over SSH via `agent-device`.                                            | [Device panel](./docs/user/devices.md)                                                                                                            |
| **Side Chats, Voice Input & Scheduled Tasks** | Ask quick side questions without derailing a thread, dictate with on-device transcription, and run recurring schedules.                         | [Voice input](./docs/user/voice-input.md)                                                                                                         |
| **Remote Access & Guest Links**               | Connect over LAN, Tailscale, linked SSH hosts, WSL, or the built-in EC Connect tunnel; share read-only Guest Links or run `ec service install`. | [Remote access](./docs/user/remote-access.md), [Guest links](./docs/user/guest-links.md), [Background service](./docs/user/background-service.md) |

## Zero-Token Dev and AI Testing

Test UI changes, streaming turns, and end-to-end flows with **$0 in model tokens**:

- **Isolated dev state:** `vp run dev` stores state in `~/.ec/dev` on a main checkout (or `<worktree>/.ec` in a linked Git worktree; pass `--home-dir .ec` to pin the checkout's `.ec` folder) and never touches `~/.ec/userdata`.
- **Replay (dev) `showcase` scenario:** Trigger deterministic simulated streaming through the real adapter and orchestrator via `Ctrl+Alt+Shift+R` → `showcase`, `window.ecdev.replay("showcase")` in the browser console, or from a terminal:

```bash
node apps/server/src/bin.ts thread start --base-dir .ec \
  --provider devReplay --model showcase <project> "go"
```

- **Real-app scenarios & surface checks:** Run `vp run scenarios` or record before/after proof with `vp run scenarios:prove scripts/scenarios/<name>.e2e.ts --base main` ([scenarios guide](./docs/operations/scenarios.md)). Verify web and desktop UI through [test-ec-app](./.agents/skills/test-ec-app/SKILL.md), native mobile through [test-ec-mobile](./.agents/skills/test-ec-mobile/SKILL.md), and run `vp run check:changed` before pushing.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Adaptive execution & Usage Saver](./docs/user/adaptive-execution-and-usage-saver.md)
- [Remote access](./docs/user/remote-access.md) & [Background service](./docs/user/background-service.md)
- [Source control](./docs/user/source-control.md) & [MCP marketplace](./docs/user/mcp-marketplace.md)
- [Visual replies](./docs/user/html-renders.md), [Device panel](./docs/user/devices.md) & [Voice input](./docs/user/voice-input.md)
- [Permission modes](./docs/user/permission-modes.md) & [Secrets](./docs/user/secrets.md)
- [Usage analytics](./docs/user/usage.md) & [FAQ](./docs/user/faq.md)
- [Architecture overview](./docs/internals/overview.md) & [All docs](./docs/README.md)

## Contributing

Small, focused fixes are the easiest to review and merge. Larger features start with an approved discussion:

- Propose features in [GitHub Discussions (Ideas)](https://github.com/ElGodMES/EgressCode/discussions/categories/ideas).
- Read [AGENTS.md](./AGENTS.md) for contributor guardrails and set up your environment with the [development runbook](./docs/operations/development.md#first-checkout).
- Explore the system design in the [architecture overview](./docs/internals/overview.md).

## Credits and Acknowledgments

### Upstream Foundation

- **[T3 Code](https://github.com/pingdotgg/t3code)** ([t3.codes](https://t3.codes), MIT License, Copyright (c) 2026 T3 Tools Inc.) — the open-source coding-agent control plane codebase that Egress Code was forked from and builds upon. Egress Code is an independent, unofficial project and is not affiliated with or endorsed by T3 Tools, Inc.

### Curated & Embedded MCP Servers

See the [MCP marketplace](./docs/user/mcp-marketplace.md) for configuration and usage details:

- **[Model Context Protocol Reference Servers](https://github.com/modelcontextprotocol/servers)** (`@modelcontextprotocol/server-filesystem` and `@modelcontextprotocol/server-memory`, Model Context Protocol / LF Projects, LLC, MIT / Apache-2.0) — Filesystem and Memory knowledge-graph servers.
- **[DBHub](https://github.com/bytebase/dbhub)** (`@bytebase/dbhub`, Bytebase, MIT) — read-only Postgres database MCP server.
- **[Ponytail](https://github.com/dietrichgebert/ponytail)** (DietrichGebert, MIT) — embedded Ponytail MCP server adapted from `DietrichGebert/ponytail` v4.13.0.
- **[Superpowers MCP](https://github.com/Poseidoncode/superpowers-mcp)** (`superpowers-mcp`, Poseidoncode, MIT), adapted from **[Superpowers](https://github.com/obra/superpowers)** by [obra](https://github.com/obra) (MIT) — disciplined engineering skills and workflows over MCP.
- **[Playwright MCP](https://github.com/microsoft/playwright-mcp)** (`@playwright/mcp`, Microsoft Corporation, Apache-2.0) — browser automation through accessibility snapshots.
- **[DeepWiki](https://deepwiki.com)** (`https://mcp.deepwiki.com/mcp`) and **[mcp-remote](https://github.com/punkpeye/mcp-remote)** (`mcp-remote`, Glen Maddern, MIT) — public repository documentation and Q&A over remote MCP.

### Protocols & Open-Source Components

- **[Model Context Protocol (MCP)](https://modelcontextprotocol.io)** and **[Agent Client Protocol (ACP)](https://agentclientprotocol.com/get-started/registry)** for standardized tool and agent interoperability.
- **[agent-device](https://github.com/callstack/agent-device)** (Callstack, MIT) and **[expo-device-hub](https://github.com/expo/expo-device-hub)** (Expo, MIT / Apache-2.0 / BSD-3-Clause) for native iOS Simulator and Android Emulator control.
- **[Ghostty / libghostty-vt](https://github.com/ghostty-org/ghostty)** (Ghostty contributors, MIT) for terminal emulation primitives.
- See [third-party-licenses.config.json](./third-party-licenses.config.json) for full bundled third-party notices.

## License

[MIT](./LICENSE)
