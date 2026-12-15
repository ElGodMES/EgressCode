import { describe, expect, it } from "vite-plus/test";

import {
  MCP_MARKETPLACE_SERVERS,
  normalizeEnabledMcpMarketplaceIds,
  toggleMcpMarketplaceServer,
} from "./mcpMarketplace";

describe("toggleMcpMarketplaceServer", () => {
  it("enables a catalog server and leaves the others", () => {
    expect(toggleMcpMarketplaceServer(["playwright"], "deepwiki", true)).toEqual([
      "playwright",
      "deepwiki",
    ]);
  });

  it("disables a server and deduplicates without dropping unrelated ids", () => {
    expect(
      toggleMcpMarketplaceServer(["sculta", "deepwiki", "custom", "deepwiki"], "sculta", false),
    ).toEqual(["deepwiki", "custom"]);
  });

  it("ignores an id that is not in the catalog", () => {
    expect(toggleMcpMarketplaceServer([], "not-a-server", true)).toEqual([]);
    expect(
      normalizeEnabledMcpMarketplaceIds([
        "github",
        "ponytail",
        "playwright",
        "superpowers",
        "filesystem",
        "memory",
        "blender",
        "postgres",
        "unknown",
        "postgres",
      ]),
    ).toEqual(["postgres"]);
    expect(MCP_MARKETPLACE_SERVERS.map((server) => server.id)).toEqual([
      "postgres",
      "deepwiki",
      "sculta",
    ]);
  });
});
