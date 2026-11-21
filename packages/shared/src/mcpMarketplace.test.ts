import { describe, expect, it } from "vite-plus/test";

import {
  MCP_MARKETPLACE_SERVERS,
  acpMarketplaceMcpServers,
  acpMarketplaceStdioAdvertised,
  acpSessionServersWithMarketplace,
  claudeMarketplaceMcpServers,
  codexMarketplaceConfig,
  cursorMarketplaceMcpServers,
  marketplaceStdioServers,
  toggleMcpMarketplaceServer,
} from "./mcpMarketplace.ts";

describe("marketplaceStdioServers", () => {
  it("starts filesystem in the thread directory and memory as cataloged", () => {
    const servers = marketplaceStdioServers({
      enabledIds: ["filesystem", "memory", "filesystem", "missing"],
      cwd: "C:/work",
    });
    expect(servers.map((server) => server.id)).toEqual(["filesystem", "memory"]);
    expect(servers[0]?.args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "C:/work"]);
    expect(claudeMarketplaceMcpServers(servers).filesystem).toMatchObject({
      type: "stdio",
      command: "npx",
    });
    expect(cursorMarketplaceMcpServers(servers).memory?.command).toBe("npx");
    expect(codexMarketplaceConfig(servers)["mcp_servers.memory"]?.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-memory",
    ]);
    expect(acpMarketplaceMcpServers(servers)[1]).toEqual({
      type: "stdio",
      name: "memory",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-memory"],
      env: [],
    });
  });

  it("skips filesystem when the turn has no directory", () => {
    expect(
      marketplaceStdioServers({ enabledIds: ["filesystem"], cwd: null }).map((server) => server.id),
    ).toEqual([]);
  });

  it("maps a GitHub token without dropping PATH, and passes DATABASE_URL to Postgres", () => {
    const servers = marketplaceStdioServers({
      enabledIds: ["github", "postgres"],
      cwd: null,
      env: { GH_TOKEN: "gh-secret", PATH: "C:/bin", DATABASE_URL: "postgres://local/db" },
    });
    expect(servers[0]?.env).toMatchObject({
      GITHUB_PERSONAL_ACCESS_TOKEN: "gh-secret",
      PATH: "C:/bin",
    });
    expect(servers[1]?.args.at(-1)).toBe("postgres://local/db");
    expect(MCP_MARKETPLACE_SERVERS.map((server) => server.id)).toEqual([
      "filesystem",
      "memory",
      "github",
      "postgres",
    ]);
  });

  it("treats omitted v1 stdio as supported and v2 false as unsupported", () => {
    expect(acpMarketplaceStdioAdvertised({ protocolVersion: 1, stdio: undefined })).toBe(true);
    expect(acpMarketplaceStdioAdvertised({ protocolVersion: 2, stdio: false })).toBe(false);
    expect(acpMarketplaceStdioAdvertised({ protocolVersion: 2, stdio: true })).toBe(true);
    expect(acpMarketplaceStdioAdvertised({ protocolVersion: 2, stdio: {} })).toBe(true);
  });

  it("drops marketplace stdio servers from the fallback list when stdio is not advertised", () => {
    type AcpServer =
      | { readonly name: string; readonly command: string }
      | { readonly type: "stdio"; readonly name: string; readonly command: string }
      | { readonly type: "http"; readonly name: string };
    const bridge: AcpServer = { name: "eccode", command: "node" };
    const marketplace: AcpServer = { type: "stdio", name: "memory", command: "npx" };
    const stdioServers: readonly AcpServer[] = [bridge, marketplace];
    expect(
      acpSessionServersWithMarketplace({
        selected: stdioServers,
        stdioServers,
        advertised: false,
      }),
    ).toEqual([bridge]);
    expect(
      acpSessionServersWithMarketplace({
        selected: [{ type: "http", name: "eccode" }],
        stdioServers,
        advertised: true,
      }),
    ).toEqual([{ type: "http", name: "eccode" }, marketplace]);
  });

  it("keeps the catalog toggle rules", () => {
    expect(toggleMcpMarketplaceServer(["memory"], "filesystem", true)).toEqual([
      "memory",
      "filesystem",
    ]);
    expect(toggleMcpMarketplaceServer([], "not-a-server", true)).toEqual([]);
  });
});
