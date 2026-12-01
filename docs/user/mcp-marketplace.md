# MCP servers

Egress Code has a small MCP server marketplace in **Settings → Source control & issues** (in the **MCP servers** section). Enabled servers start
with agent sessions in that environment, on web, desktop, and mobile.

Most marketplace servers run through `npx` on the machine that runs the Egress Code server. Install
Node.js there when the page says `npx` is unavailable. These servers do not need to be installed on
the device in front of you when you use a remote environment.

## Available servers

- **Filesystem** reads and writes files in the thread folder.
- **Memory** keeps a knowledge graph across turns.
- **Postgres** gives read-only query access through `@bytebase/dbhub`. Set a connection string in
  its settings page or provide `DATABASE_URL` on the server machine.
- **Ponytail** is embedded in Egress Code and does not need `npx`. It provides the Ponytail
  instructions as a prompt and a read-only tool, with lite, full, and ultra modes.
- **Superpowers** provides disciplined engineering skills and workflows through `superpowers-mcp`.
- **Playwright** provides browser automation through `@playwright/mcp`.
- **DeepWiki** connects to `https://mcp.deepwiki.com/mcp` for questions and documentation about
  public repositories indexed by DeepWiki.

Enable only the servers you want every agent in that environment to receive. Provider support for
MCP configuration varies; Egress Code passes enabled marketplace servers to providers that accept
stdio MCP servers.

Changes apply when a new agent session starts. Use **Restart agent session** in the command palette
on web or desktop after changing the list, or start a new thread.
