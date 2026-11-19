<p align="center">
  <a href="https://github.com/ElGodMES/EgressCode">
    <img src="./assets/prod/black-web-icon-192x192.png" width="80" height="80" alt="Egress Code logo" />
  </a>
</p>

<h1 align="center">Egress Code</h1>

<p align="center">The open-source control plane for coding agents.</p>

<p align="center">
  <a href="https://github.com/ElGodMES/EgressCode/releases"><strong>Download</strong></a> ·
  <a href="https://github.com/ElGodMES/EgressCode">Web</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://discord.gg/jn4EGJjrvv">Discord</a>
</p>

<p align="center">
  <a href="https://github.com/ElGodMES/EgressCode">
    <img src="./.github/readme/hero.webp" width="100%" alt="The desktop app showing a finished agent thread with test results and a diff summary, next to the phone app asking to approve a command" />
  </a>
</p>

## Overview

Egress Code runs the coding agents on your machine and gives them one interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, Egress Code can control it.

## Key capabilities

- **Your subscriptions.** Egress Code does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads. There are apps for iOS and Android.
- **Remote ready.** Run agents on any machine. Connect over your local network, Tailscale, or the [tunnel](./docs/user/remote-access.md).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Fast.** Performance is a feature here. We measure it, and we treat a dropped frame as a bug.

## Prerequisites

Egress Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent.

## Install

### Desktop app

[Download Egress Code](https://github.com/ElGodMES/EgressCode/releases) for macOS, Windows, or Linux. You can also use a package manager:

| Platform       | Command                                                                 |
| -------------- | ----------------------------------------------------------------------- |
| macOS          | `brew install --cask eccode`                                            |
| Windows        | `winget install EgressCode.EgressCode` or `scoop install extras/eccode` |
| Arch Linux     | `yay -S eccode-bin`                                                     |
| Nix            | `nix profile add github:NixOS/nixpkgs/nixos-unstable#eccode`            |
| Debian, Ubuntu | `.deb` from [Releases](https://github.com/ElGodMES/EgressCode/releases) |

### Command line

This installs the `ec` command. Run `ec` to start the server and open the web app.

```bash
curl -fsSL https://github.com/ElGodMES/EgressCode/blob/cursor/antigravity-extra-workspace-roots/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://github.com/ElGodMES/EgressCode/blob/cursor/antigravity-extra-workspace-roots/scripts/install.ps1 | iex
```

To try it once without an install, run `npx -p t3@latest ec`.

### Phone

Get the app from the [App Store](https://apps.apple.com/us/app/eccode-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.egresscode.app). Then follow [remote access](./docs/user/remote-access.md) to connect it to your computer.

## Why it is free

Nothing is being sold. Egress Code was built to be performant, remote-ready, and truly open, inspired by the Codex desktop app, Conductor, Claude Desktop, and Cursor Glass. It is MIT licensed so you can fork it and build the tool you want.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/ElGodMES/EgressCode/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/development.md#first-checkout). The [architecture overview](./docs/internals/overview.md) explains how it works.
- Get help in [Discord](https://discord.gg/jn4EGJjrvv).

## License

[MIT](./LICENSE)
