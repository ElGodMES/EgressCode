import { describe, expect, it } from "vite-plus/test";

import { MCP_MARKETPLACE_SERVERS, toggleMcpMarketplaceServer } from "./mcpMarketplace";

describe("toggleMcpMarketplaceServer", () => {
  it("enables a catalog server and leaves the others", () => {
    expect(toggleMcpMarketplaceServer(["memory"], "filesystem", true)).toEqual([
      "memory",
      "filesystem",
    ]);
  });

  it("disables a server without dropping unknown ids", () => {
    expect(toggleMcpMarketplaceServer(["filesystem", "custom"], "filesystem", false)).toEqual([
      "custom",
    ]);
  });

  it("ignores an id that is not in the catalog", () => {
    expect(toggleMcpMarketplaceServer([], "not-a-server", true)).toEqual([]);
    expect(MCP_MARKETPLACE_SERVERS.map((server) => server.id)).toEqual([
      "filesystem",
      "memory",
      "github",
      "postgres",
    ]);
  });
});
