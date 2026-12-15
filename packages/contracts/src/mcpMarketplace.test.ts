import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { McpServersDiscoveryResult } from "./mcpMarketplace.ts";

const decodeDiscovery = Schema.decodeUnknownSync(McpServersDiscoveryResult);
const encodeDiscovery = Schema.encodeSync(McpServersDiscoveryResult);

const available = {
  runtimeAvailable: true,
  configStatus: "ready",
  credentialSource: "none",
} as const;

const activeDiscovery = {
  npxAvailable: true,
  installHint: "Install Node.js",
  servers: [
    {
      ...available,
      id: "postgres",
      credentialSource: "environment",
      detail: "Database URL configured",
    },
    { ...available, id: "deepwiki", configStatus: "not_configured" },
    { ...available, id: "sculta", runtimeAvailable: false, configStatus: "unavailable" },
  ],
} satisfies McpServersDiscoveryResult;

describe("McpServersDiscoveryResult", () => {
  it("drops retired rows from a legacy discovery response while preserving active rows", () => {
    const legacyDiscovery = {
      ...activeDiscovery,
      servers: [
        { ...available, id: "filesystem" },
        ...activeDiscovery.servers,
        { ...available, id: "memory" },
        { ...available, id: "ponytail" },
        { ...available, id: "playwright" },
        { ...available, id: "superpowers" },
        { ...available, id: "blender" },
      ],
    };
    expect(decodeDiscovery(legacyDiscovery)).toEqual(activeDiscovery);
  });

  it("drops discovery rows for unknown future servers", () => {
    expect(
      decodeDiscovery({
        ...activeDiscovery,
        servers: [{ ...available, id: "future-server" }],
      }).servers,
    ).toEqual([]);
  });

  it("round-trips active rows without changing the wire format", () => {
    expect(encodeDiscovery(decodeDiscovery(activeDiscovery))).toEqual(activeDiscovery);
  });

  it.each([
    { id: 123 },
    { runtimeAvailable: "true" },
    { configStatus: "invalid" },
    { credentialSource: "invalid" },
    { detail: " " },
    { id: "filesystem", runtimeAvailable: null },
  ])("rejects a malformed discovery row (%j)", (fields) => {
    expect(() =>
      decodeDiscovery({
        ...activeDiscovery,
        servers: [{ ...available, id: "postgres", ...fields }],
      }),
    ).toThrow();
  });
});
