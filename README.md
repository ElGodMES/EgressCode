<p align="center">
  <a href="https://github.com/ElGodMES/EgressCode">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/logo-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/readme/logo-light.svg" />
      <img alt="Egress Code banner: the geometric E app icon next to the Egress Code wordmark, labeled open-source agent control plane, with pills for 10+ harnesses plus ACP, desktop, web and mobile, and bring your own subscription under MIT" src="./.github/readme/logo-dark.svg" width="100%" />
    </picture>
  </a>
</p>

<p align="center">
  <strong>Run every coding agent you already pay for from one open-source app, on desktop, web, and phone.</strong>
</p>

<p align="center">
  <a href="https://github.com/ElGodMES/EgressCode/releases"><strong>Download</strong></a> ·
  <a href="#for-vibe-coders-60-second-quickstart">Quickstart</a> ·
  <a href="#how-egress-code-differs-from-t3-code">Egress Code vs T3 Code</a> ·
  <a href="#for-ai-testers-and-contributors-zero-token-workflow">AI Testing ($0)</a> ·
  <a href="https://apps.apple.com/us/app/eccode-remote-claude-more/id6787819824">iOS</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.egresscode.app">Android</a> ·
  <a href="./docs/README.md">Docs</a>
</p>

<p align="center">
  <img src="./.github/readme/hero.webp" width="100%" alt="The Egress Code desktop app showing a finished agent thread with test results and a diff summary, next to the Egress Code phone app asking to approve a command" />
</p>

## What is Egress Code

Egress Code is an open-source control plane for coding agents. A local server runs the agents on
your machine and every client, desktop, web, iOS, and Android, shows the same live threads. Start
a task at your desk, review the diff on the couch, and approve the next command from your phone.

- **10+ native harnesses.** Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro,
  Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on
  your computer, Egress Code can drive it.
- **Bring your own subscription.** Egress Code never resells tokens. It uses the agents you are
  already signed in to, so you pay your provider and nobody else.
- **Agent teams, not just chats.** Change models mid-thread, let Claude hand work to Codex, or run
  a planner, inspector, coder, and reviewer in parallel worktrees with a shared checklist.
- **Remote ready.** Run agents on any machine and connect over your local network, Tailscale, or
  the [tunnel](./docs/user/remote-access.md).
- **Truly open.** MIT licensed. Fork it and build the tool you want.

## See It in Action

> One prompt, four surfaces: an agent team dispatches across providers, answers with a live visual
> reply, verifies itself for free, and opens a pull request on your forge.

<p align="center">
  <img src="./.github/readme/egress-demo.gif" width="100%" alt="Animated Egress Code walkthrough in four scenes: an orchestrator dispatches Claude Code, Codex, Antigravity, and Cursor subagents into isolated worktrees while a shared checklist fills up; an agent replies with an inline interactive HTML benchmark chart; a zero-cost Replay (dev) turn streams next to Browser and mobile Device verification badges; and a checkpoint diff opens a pull request with GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo, and GitCafe options before showing a linked PR confirmation" />
</p>

## How Egress Code Differs from T3 Code

Egress Code started from T3 Code, the open-source agent GUI that
made a fast, local-first coding agent interface possible. We are grateful for that foundation.
Egress Code keeps the speed and grows it into a multi-agent, multi-device control plane.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/egress-vs-t3-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/readme/egress-vs-t3-light.svg" />
    <img alt="Side-by-side comparison card of the upstream T3 Code baseline and Egress Code across six areas: harnesses, orchestration, visual surfaces, clients and remote, source control, and AI testing" src="./.github/readme/egress-vs-t3-dark.svg" width="100%" />
  </picture>
</p>

| Capability                      | Upstream T3 Code baseline | Egress Code                                                                                                |
| ------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Harnesses**                   | Codex and Claude focus    | 10+ native adapters plus the full ACP Registry                                                             |
| **Agent teams and delegation**  | One agent per thread      | Cross-provider `delegate_task` with Planner, Inspector, Coder, and Reviewer roles, worktrees, and failover |
| **Vibe and visual surfaces**    | Text and diff feed        | Inline HTML visual replies, MCP Apps, Browser panel, Component Workbench, and local voice input            |
| **Mobile and remote**           | Desktop and local web     | Native iOS and Android apps, Device panel, linked SSH and Tailscale hosts, and the tunnel                  |
| **Checkpoints and 6-forge Git** | GitHub-centric flow       | Per-turn hidden Git checkpoints and one-click PRs on 6 forges, plus Linear                                 |
| **Zero-token AI testing**       | Live token runs           | Deterministic `Replay (dev)` streaming, `scenarios:prove`, and Browser and Device verification             |

<p align="center">
  <img src="./.github/readme/app-desktop.webp" width="100%" alt="Egress Code desktop app showing an orchestrator thread coordinating several subagents, each with its own provider, model, and progress" />
</p>

## For Vibe Coders: 60-Second Quickstart

### 1. Sign in to an agent you already use

Egress Code needs one agent that is installed and signed in. For example, install
[Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install
[Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. Cursor, OpenCode,
Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any
[ACP Registry](./docs/user/providers-acp.md) agent work too.
[Provider setup](./docs/user/install.md#providers) has the steps for each one.

### 2. Install Egress Code

**Desktop app.** [Download from GitHub Releases](https://github.com/ElGodMES/EgressCode/releases)
for macOS, Windows, or Linux, or use a package manager:

| Platform       | Command                                                                 |
| -------------- | ----------------------------------------------------------------------- |
| macOS          | `brew install --cask eccode`                                            |
| Windows        | `winget install EgressCode.EgressCode` or `scoop install extras/eccode` |
| Arch Linux     | `yay -S eccode-bin`                                                     |
| Nix            | `nix profile add github:NixOS/nixpkgs/nixos-unstable#eccode`            |
| Debian, Ubuntu | `.deb` from [Releases](https://github.com/ElGodMES/EgressCode/releases) |

**Command line.** This installs the `ec` command. On macOS or Linux:

```bash
curl -fsSL \
  https://raw.githubusercontent.com/ElGodMES/EgressCode/main/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/ElGodMES/EgressCode/main/scripts/install.ps1 | iex
```

| Task                                    | Command                                                             |
| --------------------------------------- | ------------------------------------------------------------------- |
| Start the server and open the web app   | `ec`                                                                |
| Start in a specific project             | `ec ./my-project`                                                   |
| Use it from your phone or other devices | `ec up` ([remote access](./docs/user/remote-access.md))             |
| Connect to a server that already runs   | `ec pair`                                                           |
| Keep it running in the background       | `ec service install` ([details](./docs/user/background-service.md)) |

[Install and first run](./docs/user/install.md) covers every option.

### 3. Use the superpowers

- **Visual replies.** Agents answer with inline, theme-aware charts, diagrams, and
  [MCP Apps](./docs/user/html-renders.md) through `html_render`.
- **Local voice input.** Talk to your agents with on-device
  [transcription](./docs/user/voice-input.md).
- **Browser panel and Component Workbench.** Watch and steer a real browser next to the thread.
- **Per-turn checkpoints.** Every turn gets a hidden Git checkpoint, so you can diff or restore
  instantly.
- **One-click pull requests.** Commit, push, and open a PR on GitHub, GitLab, Bitbucket,
  Azure DevOps, Forgejo, or GitCafe, and link Linear issues. See
  [Source control](./docs/user/source-control.md).

## For AI Testers and Contributors: Zero-Token Workflow

### 1. Run an isolated dev build

```bash
git clone https://github.com/ElGodMES/EgressCode
cd EgressCode
vp i
vp run dev
```

On Windows, use `node_modules\.bin\vp.cmd` if `vp` is not on your `PATH`. Dev mode keeps its
state in `~/.ec/dev` on a main checkout (`<worktree>/.ec` in a linked Git worktree, or pass
`--home-dir .t3` to pin the checkout's gitignored `.t3` folder) and never touches your live
`~/.ec/userdata`. Run `vp run dev --share` to publish over your tailnet and pair a phone. The
[development runbook](./docs/operations/development.md#first-checkout) has the details.

### 2. Stream turns for free with Replay (dev)

`vp run dev` registers the **Replay (dev)** provider. It replays recorded turns through the real
adapter and orchestration with simulated streaming, so you can test the UI without a paid model.
The `showcase` scenario covers thinking, a plan, tool calls, an approval, and rich markdown.

- Press `Ctrl+Alt+Shift+R` and pick `showcase`.
- Or call `window.t3dev.replay("showcase")` from the browser console.
- Or start dev with `vp run dev --home-dir .t3` (in a linked worktree, pass `--base-dir .ec`
  instead) and launch a thread from another terminal:

```bash
node apps/server/src/bin.ts thread start --base-dir .t3 \
  --provider devReplay --model showcase <project> "go"
```

### 3. Prove fixes and verify every surface

- `vp run scenarios` runs the real-app scenarios in `scripts/scenarios`, and
  `vp run scenarios:prove scripts/scenarios/<name>.e2e.ts --base main` records before and after
  proof for a fix. See [Scenarios](./docs/operations/scenarios.md).
- Drive the web and desktop UI through the built-in Browser panel with the
  [test-t3-app skill](./.agents/skills/test-t3-app/SKILL.md).
- Verify native clients with `vp run mobile:install <ios|android>` and the
  [test-t3-mobile skill](./.agents/skills/test-t3-mobile/SKILL.md).
- Run `vp run check:changed` before you push.

## Why It Is Free

Nothing is being sold. Egress Code was built to be performant, remote-ready, and truly open,
inspired by the Codex desktop app, Conductor, Claude Desktop, and Cursor Glass. It is MIT licensed
so you can fork it and build the tool you want.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Visual replies](./docs/user/html-renders.md)
- [ACP agents](./docs/user/providers-acp.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features
need an approved discussion first.

- Put feature requests in [Ideas](https://github.com/ElGodMES/EgressCode/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/development.md#first-checkout).
  The [architecture overview](./docs/internals/overview.md) explains how it works.

## License

[MIT](./LICENSE)
