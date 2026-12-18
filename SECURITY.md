# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities affecting Egress Code privately through
[GitHub private vulnerability reporting](https://github.com/ElGodMES/EgressCode/security/advisories/new)
(see the [EgressCode security page](https://github.com/ElGodMES/EgressCode/security) for policy
details and safe harbor terms). Private vulnerability reporting is enabled on this repository.

**Do not open public GitHub issues** or post exploit details publicly for security vulnerabilities.
Please allow time to investigate and remediate before any public disclosure.

Include affected versions or commit SHAs, reproduction steps, potential impact, and any suggested
mitigation if known. Security fixes target `main` and upcoming releases (prebuilt `v0.1.51`
downloads are pending).

## Operational Security Guidance

- **Shell commands and local execution:** Egress Code runs coding agents, terminals, and configured
  tools with the permissions of the host account running the server. Only connect trusted
  repositories, MCP servers, and agent harnesses, and configure appropriate
  [permission modes](./docs/user/permission-modes.md).
- **Secrets and 1Password:** Do not paste API keys, tokens, or passwords into chats, issues, logs,
  or commits, and never commit `.env` files. Store credentials in the server secret store or
  reference them via 1Password (`op://...`) as described in [Secrets](./docs/user/secrets.md).
- **Remote access and tunnels:** Remote access over LAN, Tailscale, SSH, or EC Connect exposes the
  control plane for your machine. Keep pairing links and startup tokens private, enable device
  approval when using EC Connect, and do not expose an unauthenticated server to the public
  internet. See [Remote access](./docs/user/remote-access.md).
- **Development state:** Never run development servers against your live `~/.ec/userdata`
  directory. Follow the isolated state guidance in
  [development setup](./docs/operations/development.md#state-and-ports).
