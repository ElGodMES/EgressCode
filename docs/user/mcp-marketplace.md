# MCP servers

Egress Code has a small MCP server marketplace in **Settings → Providers & tools** on web and desktop (or **Settings → Git & review** on iPhone), in the **MCP servers** section. Enabled servers start
with agent sessions in that environment, on web, desktop, and mobile.

Marketplace servers run through `npx` on the machine that runs the Egress Code server.
Install Node.js (`npx`) there when the page reports a runtime as unavailable. These
servers do not need to be installed on the device in front of you when you use a remote environment.

## Available servers

- **Postgres** gives read-only query access through `@bytebase/dbhub`. Set a connection string in
  its settings page or provide `DATABASE_URL` on the server machine. Use a Postgres role with
  only the read permissions you want agents to have. Egress Code configures DBHub in read-only
  mode and passes the connection string through the child process environment.
- **DeepWiki** connects to `https://mcp.deepwiki.com/mcp` for questions and documentation about
  public repositories indexed on DeepWiki.
- **Sculta** runs headless 3D modeling, scene inspection, rendering, and mesh export directly inside
  the session workspace through `npx -y -p sculta-3d@0.4.7 sculta-mcp --root <workspace>`
  ([wrong-nebula/sculta](https://github.com/wrong-nebula/sculta)). No separate desktop 3D app or
  addon is required. Sculta starts only for sessions with a workspace directory and skips sessions
  without one. If you previously enabled the retired Blender integration, Sculta stays off after
  upgrading until you opt in by enabling **Sculta** here and restarting your agent session.

Enable only the servers you want every agent in that environment to receive. Provider support for
MCP configuration varies. Egress Code passes enabled marketplace servers to providers that accept
stdio MCP servers.

Changes apply when a new agent session starts. Use **Restart agent session** in the command palette
on web or desktop after changing the list, or start a new thread.
