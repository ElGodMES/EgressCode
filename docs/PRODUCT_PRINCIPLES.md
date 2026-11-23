# Egress Code Product Principles

Egress Code gives developers one open-source interface for coding agents they run with their own
provider accounts. The local server connects to provider runtimes including Codex, Claude, Cursor,
Grok, OpenCode, Antigravity, Kiro, Pi, Muse Code, and fx. Developers can use the same projects and
threads from the web, desktop, and mobile clients.

## Open at the core

We share the code, roadmap, and reasoning behind product decisions. A large part of the community
runs Egress Code from forks. Working in the open helps maintainers and fork authors make informed
changes as the product evolves.

## Performance without compromise

Users spend their workday driving agents. They notice a dropped frame, a spinner that stalls, or a
label that falls behind. We audit WebSocket payloads, rendering costs for long lists, and animations
that keep the GPU busy on high-refresh displays. Pay attention to those costs when adding features
and make it easy to tell what the agent is doing.

## Local-first and remote ready

An environment owns its workspace, provider credentials, and runtime state. The WebSocket
architecture lets people connect to that environment over a local network, through Tailscale, or
through the tunnel built into Egress Code. Build features with those connection paths in mind.

The web client supports a hosted entry point and a local instance served by the `ec` command. The
Electron desktop app bundles a server and can host remote web or mobile connections. The React
Native clients for iOS and Android connect to an Egress Code server and let users control work
remotely.

## A note from Theo on craft and product direction

I like ambitious ideas, simple systems, and software that feels obvious. Understand the real
constraint before changing the design. Look for the smallest model that makes correct behavior
unsurprising. Measure twice, keep scope tight, and honor the developer's intent.

Keep decisions easy to trace. Put provider-specific complexity in adapters so the same
orchestration rules apply across providers. Keep client behavior straightforward and give people
a clear view of what an action does and how to undo it where reversal is possible. Give security
attention in proportion to the access a feature has, including in maintainer and development tools.

## Glossary

- **Maintainers** are Theo, Julius, and the people building Egress Code.
- A **user** directs coding agents through Egress Code. An **agent** does the work using a
  **provider** runtime, such as Codex, Claude, Cursor, or OpenCode.
- A **client** is the web, desktop, or mobile UI. An **environment** is one running Egress Code
  server and the machine, filesystem, provider credentials, and state it owns.
- A **project** is an environment-local workspace record rooted at a directory. A **thread**
  holds the durable conversation and work history for that project.
- A **turn** covers one user-to-agent cycle, including follow-up work such as checkpointing.
- The **base data directory** is the runtime home. Runtime state usually lives in its
  `userdata` subdirectory.

See the [architecture glossary](internals/glossary.md) for implementation terms.
