# MCP servers

Egress Code has a small MCP server marketplace in **Settings → Source control & issues** (in the **MCP servers** section). Enabled servers start
with agent sessions in that environment, on web, desktop, and mobile.

Marketplace servers run through `npx` on the machine that runs the Egress Code server. Install
Node.js there when the page says `npx` is unavailable. These servers do not need to be installed on
the device in front of you when you use a remote environment.

## Available servers

- **Postgres** gives read-only query access through `@bytebase/dbhub`. Set a connection string in
  its settings page or provide `DATABASE_URL` on the server machine. Use a Postgres role with
  only the read permissions you want agents to have. Egress Code configures DBHub in read-only
  mode and passes the connection string through the child process environment.
- **Playwright** provides browser automation through `@playwright/mcp`.
- **DeepWiki** connects to `https://mcp.deepwiki.com/mcp` for questions and documentation about
  public repositories indexed by DeepWiki.

Enable only the servers you want every agent in that environment to receive. Provider support for
MCP configuration varies; Egress Code passes enabled marketplace servers to providers that accept
stdio MCP servers.

Changes apply when a new agent session starts. Use **Restart agent session** in the command palette
on web or desktop after changing the list, or start a new thread.
