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
  <strong>Run every coding agent you already pay for from one Windows-first open-source control plane on desktop and web.</strong>
</p>

<p align="center">
  <a href="#download-and-install"><strong>Download &amp; Install</strong></a> ·
  <a href="#what-is-egress-code">What &amp; Why</a> ·
  <a href="#features">Features</a> ·
  <a href="#adaptive-agent-teams-and-mission-control">Agent Teams</a> ·
  <a href="#sim-memory-and-cross-model-lesson-transfer">SIM Memory</a> ·
  <a href="#connect-a-coding-agent">Supported Agents</a> ·
  <a href="#zero-token-dev-and-ai-testing">Zero-Token Testing</a> ·
  <a href="#credits-and-acknowledgments">Credits</a> ·
  <a href="./docs/README.md">Docs</a>
</p>

<p align="center">
  <a href="./.github/readme/egress-code-trailer.mp4">
    <img src="./.github/readme/trailer-cover.png" width="100%" alt="Egress Code trailer cover reading Your coding agents. One workspace. with a Watch the trailer (00:43) button and a diagram connecting Orchestrator, Coder, and Reviewer." />
  </a>
  <br />
  <a href="./.github/readme/egress-code-trailer.mp4"><strong>Open the extended trailer (MP4, 42.7 seconds · 16.2 MB)</strong></a>
  <br />
  <sub>See a mixed-model team at work, check provider limits and estimated cache savings, and explore MCP tools.</sub>
</p>

<details>
  <summary>View the full desktop workspace screenshot</summary>
  <p align="center">
    <img src="./.github/readme/workspace-hero.webp" width="100%" alt="Egress Code workspace showing demo projects acme-api, checkout-web, and mobile-client, a simulated Showcase replay turn with a 12 passed summary and TypeScript snippet, composer controls for Execution mode, Showcase, and voice input, and an independent acme-api src math.ts example open in the right-hand inspector" />
    <br />
    <sub>Workspace screenshot with <code>acme-api</code>, <code>checkout-web</code>, and <code>mobile-client</code>, a simulated <code>Showcase</code> replay turn (<code>12 passed</code>) displayed alongside an independent <code>acme-api &gt; src &gt; math.ts</code> example in the right-hand inspector (the replay does not edit the displayed file), and composer controls for <code>Execution mode</code>, <code>Showcase</code>, and voice input.</sub>
  </p>
</details>

## What is Egress Code

Egress Code is an open-source, local-first control plane for coding agents built primarily for **Windows** (with macOS, Linux, and WSL support). A local WebSocket server drives agents on your Windows workstation, WSL environment, or remote host while the **Desktop** (Electron) and **Web** apps stay live-synced on the exact same threads.

### Why Egress Code

- **Bring your own subscription — zero token tax:** Drive Claude Code, Codex, Antigravity, Cursor, OpenCode, Grok Build, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent with the accounts you already pay for. Switch models mid-thread or pair multiple providers on one task without paying a reseller markup.
- **Structured engineering, not just a chat box:** Real multi-file changes fail when single prompts drift, clobber files, or skip verification. Egress Code adds adaptive execution modes, isolated Git worktrees, shared visual Scratchpad memory, evidence-gated Checklist DAGs, zero-context independent code reviews, per-turn hidden Git checkpoints, and Usage Saver budgets.
- **Local-first and remote-ready:** Execution, credentials, and files stay on your Windows machine, WSL environment, or remote Linux, macOS, or SSH server. Start a build at your desk, check progress from the web, and connect across machines over LAN, Tailscale, or the built-in EC Connect tunnel.
- **Truly open (MIT):** Inspect every provider adapter and orchestration rule, add custom tools or MCP servers, restyle the UI, and fork or ship your own build.

## Download and Install

### Desktop App (Coming Soon)

Check [GitHub Releases](https://github.com/ElGodMES/EgressCode/releases) for available prebuilt desktop
installers. If none are available yet, use
[Build and Run from Source](#build-and-run-from-source).

Once published, choose the Windows `x64` or `arm64` NSIS installer (`.exe`) for your machine. It includes the local server and `ec` command, with support for WSL environments. On macOS and Linux, use the standalone CLI and web app.

### Standalone CLI (`ec`) (Coming Soon)

Prebuilt standalone CLI downloads are coming soon. Until then, use
[Build and Run from Source](#build-and-run-from-source).

Once published, the standalone CLI needs no Node.js, npm, or compiler. It downloads the standalone runtime archive from [GitHub Releases](https://github.com/ElGodMES/EgressCode/releases) into `~/.ec/runtime` and links `ec` into `~/.local/bin`:

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/ElGodMES/EgressCode/main/scripts/install.ps1 | iex
```

**macOS (Apple Silicon) and Linux (`x64` / `arm64`):**

```bash
curl -fsSL https://raw.githubusercontent.com/ElGodMES/EgressCode/main/scripts/install.sh | sh
```

Set `ECCODE_CHANNEL=nightly` to track nightly builds or `ECCODE_VERSION` to pin a release. Intel Macs can [run the server from source](./docs/user/install.md#intel-macs).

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

Install **Git** and [Vite+](https://viteplus.dev/guide/) (`vp`), which supplies the pinned **Node 26** runtime automatically (`package.json` pins `26.13.1`):

**Windows (PowerShell):**

```powershell
irm https://vite.plus/ps1 | iex
```

**macOS / Linux:**

```bash
curl -fsSL https://vite.plus | bash
```

Clone the repository, install dependencies, and start the dev server:

```bash
git clone https://github.com/ElGodMES/EgressCode.git
cd EgressCode
vp i
vp run dev
```

Open the pairing URL printed by the dev runner to authenticate a new browser; the bare origin does not sign you in. Optionally copy `.env.example` to `.env` if you want to configure EC Connect or mobile/hosted settings; it is not required for local development (never commit `.env`). On Windows, use `node_modules\.bin\vp.cmd` if `vp` is not on your `PATH`. To package local desktop installers from source, run `vp run dist:desktop:win` (or append `:x64` or `:arm64` to select the architecture).

### Developing iPhone Apps from Windows (Optional)

If you are building an iPhone app from Windows, keep editing and running your coding agents on Windows, and use a **Mac with Xcode** for iOS builds and the iOS Simulator.

Egress Code's **Device panel** can stream and control an iOS Simulator from a Mac configured as an SSH device host (**Settings → Providers & tools → Device testing**, turn on **Use devices**, then **Add source → Machine over SSH**; requires **macOS with Xcode**, Node **22.12+**, and npm available to non-interactive SSH commands, with key-based auth). Egress Code handles discovery, streaming, and control; arrange iOS app builds, installation, and any dev-server forwarding on the Mac separately. See [Device panel](./docs/user/devices.md) for setup, remote video, and agent access details.

### Connect a Coding Agent

Open **Settings → Providers & tools**, choose an environment, and enable any installed and authenticated harness. See [Provider setup](./docs/user/install.md#providers) for full environment and timeout options.

| Agent            | Install & Authenticate                                                                                                    | Guide                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| **Codex**        | Connect with ChatGPT in settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`   | [Codex](./docs/user/providers-codex.md)             |
| **Claude Code**  | Install [Claude Code](https://claude.com/product/claude-code), then run `claude auth login`                               | [Claude](./docs/user/providers-claude.md)           |
| **Cursor**       | Install [Cursor CLI](https://cursor.com/cli), then run `agent login`                                                      | [Cursor](./docs/user/cursor.md)                     |
| **Antigravity**  | Install and sign in with Google directly from **Settings → Providers & tools**                                            | [Antigravity](./docs/user/providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai), then run `opencode auth login`                                                   | [OpenCode](./docs/user/providers-opencode.md)       |
| **Grok Build**   | Install [Grok Build CLI][grok-cli], then run `grok login`                                                                 | [Providers](./docs/user/install.md#providers)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/), then run `kiro-cli login`                                                 | [Kiro](./docs/user/providers-kiro.md)               |
| **Pi**           | Install Pi with Node.js 22.19+, then run `pi` and `/login`                                                                | [Pi](./docs/user/providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code), run `muse login`, and enable in **Settings → Providers & tools** | [Muse Code](./docs/user/providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) with `curl -fsSL https://fx.sh/setup.sh \| bash`, then run `fx login`                         | [fx](./docs/user/providers-fx.md)                   |
| **ACP Registry** | Connect any Agent Client Protocol compatible agent                                                                        | [ACP agents](./docs/user/providers-acp.md)          |

## Features

### Adaptive Agent Teams and Mission Control

Egress Code replaces fragile single-prompt loops with structured multi-agent orchestration ([adaptive execution & Usage Saver](./docs/user/adaptive-execution-and-usage-saver.md)):

- **6 execution modes:** `auto`, `native`, `augmented`, `team`, `hybrid`, and `manual`, paired with selective capability policies for `Scratchpad`, `Checklist`, and `Agent team`.
- **Three standard roles plus custom teams:** Configure ordered `Preferred` and `Fallback` teams in **Settings → Agent Teams** with the standard `Orchestrator`, `Coder`, and `Reviewer` roles, or add custom roles and customize role prompts and assignments to fit your workflow.
- **Evidence-gated coordination:** Checklist DAGs track dependencies and verification evidence; the Visual Scratchpad detects stale notes via file hashes; Candidate Verification Receipts and Zero-Context Independent Reviews catch regressions before landing; persistent repo lessons live in `.agents/lessons.md`.
- **Safe concurrency & resilience:** Isolated Git worktrees, file reservations (`advisory` or `enforce`), automatic provider failover on usage limits, and operator-approved cap extensions.

<p align="center">
  <img src="./.github/readme/team-priority.png" width="100%" alt="Settings Agent Teams showing All roles ready and two ordered teams under Team priority: Team 1 marked Preferred and Team 2 marked Fallback, with Team 1 selected below." />
  <br />
  <sub>Order <code>Preferred</code> and <code>Fallback</code> teams by priority in <code>Settings → Agent Teams</code>. The card shows <code>All roles ready</code>, and reordering keeps existing threads on their assigned team.</sub>
</p>

### SIM Memory and Cross-Model Lesson Transfer

SIM memory carries lessons into future agent turns and shows which lessons hold up across models.

- **Live lesson ledger (`Settings → Memory`):** On web and desktop, browse, search, group, and filter lessons from project seeds (`.agents/lessons.md`), private project overlays, and environment-wide global rules. Create, revise, supersede, promote to global, retire, or reactivate records. [SIM memory](./docs/user/sim-memory.md)
- **Automatic turn injection & MCP sync:** SIM memory injects relevant lessons into live turns and stays in sync with `ec_lesson_read`, `ec_lesson_search`, `ec_lesson_add`, `ec_lesson_revise`, and `ec_lesson_record_observation`.
- **Cross-model transfer evidence:** Track active and global rule counts, confirmed transfers, regressions, and per-model pass rates. Evidence comes from verification runs, reviews, completion receipts, and manual observations.

<p align="center">
  <img src="./.github/readme/sim-memory.png" width="100%" alt="Settings Memory showing SIM memory with 3 active example project lessons, 0 global rules, 0 confirmed transfer, 0 regressed rules, no pass/fail verdicts yet, search, Grouped and List views, filters including Problem group and Transfer status, and records for Boundary values, Currency rounding, and Pagination." />
  <br />
  <sub><code>Settings → Memory</code> showing three example project lessons with search, <code>Grouped</code>/<code>List</code> views, and group and transfer filters.</sub>
</p>

### Multi-Provider Control Plane and Usage Saver

Manage every local and remote harness from one place without token markups:

- **10+ native adapters + ACP Registry:** Run multiple accounts per provider with isolated homes, shadow homes, masked environment secrets, managed runtimes, and version compatibility warnings.
- **Usage Saver & execution budgets:** Choose `efficiency-first`, `balanced`, `quality-first`, `maximum-verification`, or `custom` ceilings—with **Preserve Verification Quality** keeping review and test gates intact.
- **Usage, limits, and cache estimates:** Track cross-provider tokens, cumulative agent time, and pooled subscription limits for supported providers with 92-day local retention. Usage estimates cache savings and API-equivalent costs at API rates. Your actual bill may differ ([usage analytics](./docs/user/usage.md), [ACP agents](./docs/user/providers-acp.md)).

<p align="center">
  <img src="./.github/readme/usage-showcase.webp" width="100%" alt="Usage Limits view showing remaining provider limits and reset timers across Codex, Claude, Cursor, Antigravity, and Devin." />
  <br />
  <sub>Check remaining allowances and reset times in <code>Usage → Limits</code>. Switch to <code>Tokens</code> to see cached input and estimated savings.</sub>
</p>

### MCP Marketplace, Checkpoints, and Multi-Forge Source Control

Keep tools, secrets, checkpoints, and pull requests tightly integrated:

- **Built-in MCP servers marketplace:** Enable **Postgres**, **DeepWiki**, and **Sculta** in **Settings → Providers & tools**, alongside the shared **Agent browser access** toggle ([MCP marketplace](./docs/user/mcp-marketplace.md)).
- **Per-turn hidden Git checkpoints:** Every turn captures an automatic checkpoint for instant diff inspection and rollback.
- **Multi-forge source control, Linear, and 1Password:** Commit, push, open PRs, and watch PR checks across **GitHub**, **GitLab**, **Bitbucket**, **Azure DevOps**, **Forgejo/Gitea**, **GitCafe**, and **Cursor Origin** ([source control](./docs/user/source-control.md)), link **Linear** issues, resolve secrets via **1Password** ([secrets](./docs/user/secrets.md)), and enforce granular [permission modes](./docs/user/permission-modes.md).

<p align="center">
  <img src="./.github/readme/mcp-servers.webp" width="880" alt="MCP servers list with Sculta enabled and Postgres and DeepWiki off, above a separate enabled Agent browser access toggle." />
  <br />
  <sub>Toggle built-in MCP servers for an environment, with shared <code>Agent browser access</code> configured separately below.</sub>
</p>

### Visual Surfaces, Devices, and Remote Access

| Capability                                    | What It Does                                                                                                                                    | Docs                                                                                                                                              |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Visual Replies & MCP Apps**                 | Render sandboxed, theme-aware inline HTML charts, diagrams, and interactive views above replies via `html_render` / `html_preview`.             | [Visual replies](./docs/user/html-renders.md)                                                                                                     |
| **Browser Panel & Component Workbench**       | Inspect and automate a live browser tab or interactive component preview side-by-side with your thread.                                         | [Default browser](./docs/user/default-browser.md), [Browser import](./docs/user/browser-import.md)                                                |
| **Native Device Panel**                       | Stream and control live iOS Simulators and Android Emulators locally or over SSH via `agent-device`.                                            | [Device panel](./docs/user/devices.md)                                                                                                            |
| **Side Chats, Voice Input & Scheduled Tasks** | Ask quick side questions without derailing a thread, dictate with on-device transcription, and run recurring schedules.                         | [Voice input](./docs/user/voice-input.md)                                                                                                         |
| **Remote Access & Guest Links**               | Connect over LAN, Tailscale, linked SSH hosts, WSL, or the built-in EC Connect tunnel; share read-only Guest Links or run `ec service install`. | [Remote access](./docs/user/remote-access.md), [Guest links](./docs/user/guest-links.md), [Background service](./docs/user/background-service.md) |

<p align="center">
  <img src="./.github/readme/tide-loom-showcase.webp" width="100%" alt="Tide-Loom start screen with a gold anchor, glowing jellyfish and a Start Game button." />
  <br />
  <sub>The team built <code>Tide-Loom</code> in Egress Code. The <a href="./.github/readme/egress-code-trailer.mp4">extended trailer</a> shows the game board and the results of all 22 tests.</sub>
</p>

## Zero-Token Dev and AI Testing

Test UI changes, streaming turns, and end-to-end flows with **$0 in model tokens**:

- **Isolated dev state:** On a main checkout or plain `git clone`, `vp run dev` stores state in `~/.ec/dev` (or `ECCODE_HOME`) unless you pass `--home-dir .ec`. Linked Git worktrees default to `<worktree>/.ec` and may seed a missing dev database from a read-only snapshot of `~/.ec/userdata/statev2.sqlite` on first run (when at most 500 MiB); skip seeding with `--no-seed` or `ECCODE_DEV_SEED=0`. Dev runs never write to `~/.ec/userdata`.
- **Replay (dev) `showcase` scenario:** Trigger deterministic simulated streaming through the real adapter and orchestrator via `Ctrl+Alt+Shift+R` → `showcase`, `window.ecdev.replay("showcase")` in the browser console, or from a terminal with `vp run dev --home-dir .ec` running and this repository added as a project:

```bash
vp exec node apps/server/src/bin.ts thread start --base-dir .ec \
  --provider devReplay --model showcase . "go"
```

- **Real-app scenarios & surface checks:** Run `vp run scenarios` or record before/after proof with `vp run scenarios:prove scripts/scenarios/<name>.e2e.ts --base main` ([scenarios guide](./docs/operations/scenarios.md)). Verify web and desktop UI through [test-ec-app](./.agents/skills/test-ec-app/SKILL.md), native mobile through [test-ec-mobile](./.agents/skills/test-ec-mobile/SKILL.md), and run `vp run check:changed` before pushing.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Adaptive execution & Usage Saver](./docs/user/adaptive-execution-and-usage-saver.md) & [SIM memory](./docs/user/sim-memory.md)
- [Remote access](./docs/user/remote-access.md) & [Background service](./docs/user/background-service.md)
- [Source control](./docs/user/source-control.md) & [MCP marketplace](./docs/user/mcp-marketplace.md)
- [Visual replies](./docs/user/html-renders.md), [Device panel](./docs/user/devices.md) & [Voice input](./docs/user/voice-input.md)
- [Permission modes](./docs/user/permission-modes.md) & [Secrets](./docs/user/secrets.md)
- [Usage analytics](./docs/user/usage.md) & [FAQ](./docs/user/faq.md)
- [Architecture overview](./docs/internals/overview.md) & [All docs](./docs/README.md)

## Contributing

Small, focused bug fixes are the easiest to review and merge. Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request:

- Report bugs in [GitHub Issues](https://github.com/ElGodMES/EgressCode/issues) (GitHub Discussions are disabled).
- Read [AGENTS.md](./AGENTS.md) for contributor guardrails and set up your environment with the [development runbook](./docs/operations/development.md#first-checkout).
- Explore the system design in the [architecture overview](./docs/internals/overview.md).

## Security

Report security vulnerabilities privately through [GitHub private vulnerability reporting](https://github.com/ElGodMES/EgressCode/security/advisories/new) and do **not** open public issues for security bugs. See [SECURITY.md](./SECURITY.md) for reporting details and operational guidance covering shell execution, secrets/1Password, and remote tunnels.

## Credits and Acknowledgments

### Upstream Foundation

- **[T3 Code](https://github.com/pingdotgg/t3code)** ([t3.codes](https://t3.codes), MIT License, Copyright (c) 2026 T3 Tools Inc.) — the open-source coding-agent control plane codebase that Egress Code was forked from and builds upon. Egress Code is an independent, unofficial project and is not affiliated with or endorsed by T3 Tools, Inc.

### Provider Notice

Third-party provider, tool, and service names mentioned in this repository (including Codex/OpenAI, Claude/Anthropic, Cursor, Antigravity/Google, OpenCode, Grok Build/xAI, Kiro, Pi, Muse Code, fx, and ACP agents) are trademarks or names of their respective owners. Egress Code is an independent project and is not affiliated with, sponsored by, or endorsed by any of those providers.

### Curated MCP Servers

See the [MCP marketplace](./docs/user/mcp-marketplace.md) for configuration and usage details.

- **[DBHub](https://github.com/bytebase/dbhub)** (`@bytebase/dbhub`, Bytebase, MIT) — read-only Postgres database MCP server.
- **[DeepWiki](https://docs.devin.ai/work-with-devin/deepwiki-mcp)** (`https://mcp.deepwiki.com/mcp`) and **[mcp-remote](https://github.com/punkpeye/mcp-remote)** (`mcp-remote`, Glen Maddern, MIT) — public repository documentation and Q&A over remote MCP.
- **[Sculta](https://github.com/wrong-nebula/sculta)** (`sculta-3d`, wrong-nebula, **GPL-3.0-or-later**) — optional external MCP server for headless 3D modeling, scene inspection, rendering, and mesh export via `npx`; licensed separately from Egress Code.

### Protocols & Open-Source Components

- **[Model Context Protocol (MCP)](https://modelcontextprotocol.io)** and **[Agent Client Protocol (ACP)](https://agentclientprotocol.com/get-started/registry)** for standardized tool and agent interoperability.
- **[agent-device](https://github.com/callstack/agent-device)** (Callstack, MIT) and **[expo-device-hub](https://github.com/expo/expo-device-hub)** (Expo, MIT / Apache-2.0 / BSD-3-Clause) for native iOS Simulator and Android Emulator control.
- **[Ghostty / libghostty-vt](https://github.com/ghostty-org/ghostty)** (Ghostty contributors, MIT) for terminal emulation primitives.
- See [third-party-licenses.config.json](./third-party-licenses.config.json) for full bundled third-party notices.

## License

Egress Code itself is licensed under the [MIT License](./LICENSE).

Optional external tools launched separately are covered by their own licenses and are not distributed under Egress Code's MIT license. In particular, **[Sculta](https://github.com/wrong-nebula/sculta)** (`sculta-3d`, invoked optionally via `npx`) is licensed under **GPL-3.0-or-later**. See [third-party-licenses.config.json](./third-party-licenses.config.json) for bundled third-party notices.

[grok-cli]: https://github.com/xai-org/grok-build#installing-the-released-binary
