import { describe, expect, it } from "vite-plus/test";

import {
  MCP_MARKETPLACE_SERVERS,
  normalizeEnabledMcpMarketplaceIds,
  toggleMcpMarketplaceServer,
} from "./mcpMarketplace";

describe("toggleMcpMarketplaceServer", () => {
  it("enables a catalog server and leaves the others", () => {
    expect(toggleMcpMarketplaceServer(["memory"], "filesystem", true)).toEqual([
      "memory",
      "filesystem",
    ]);
  });

  it("disables a server and drops unknown or duplicate ids", () => {
    expect(
      toggleMcpMarketplaceServer(["filesystem", "memory", "custom", "memory"], "filesystem", false),
    ).toEqual(["memory"]);
  });

  it("ignores an id that is not in the catalog", () => {
    expect(toggleMcpMarketplaceServer([], "not-a-server", true)).toEqual([]);
    expect(
      normalizeEnabledMcpMarketplaceIds([
        "github",
        "ponytail",
        "superpowers",
        "postgres",
        "unknown",
        "postgres",
      ]),
    ).toEqual(["postgres"]);
    expect(MCP_MARKETPLACE_SERVERS.map((server) => server.id)).toEqual([
      "filesystem",
      "memory",
      "postgres",
      "playwright",
      "deepwiki",
    ]);
  });
});
