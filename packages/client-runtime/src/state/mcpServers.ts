import { WS_METHODS, type EnvironmentId, type McpServerDiscoveryItem } from "@egresscode/contracts";
import type { McpMarketplaceServer } from "@egresscode/shared/mcpMarketplace";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * Curated stdio MCP server discovery per environment: whether `npx` is available on the host and
 * each server's configuration/credential readiness (without exposing any secret values).
 */
export function createMcpServersEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const discovery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:server:mcp-servers-discovery",
    tag: WS_METHODS.mcpServersDiscovery,
  });
  return {
    discovery,
    /** Refreshes the cached MCP server discovery query for an environment. */
    refresh: (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
      registry.refresh(discovery({ environmentId, input: {} }));
    },
  };
}

const KNOWN_CATALOG_DESCRIPTIONS = [
  msg("Read and write files in the thread folder."),
  msg("A knowledge graph the agent can keep across turns."),
  msg(
    "Read-only Postgres query access via @bytebase/dbhub. Uses DATABASE_URL as the connection string.",
  ),
  msg("Embedded lazy senior dev instructions as a prompt and read-only tool."),
  msg("Disciplined engineering skills and workflows through Superpowers MCP."),
  msg("Browser automation through accessibility snapshots with Playwright MCP."),
  msg("Ask questions and read documentation for public repositories indexed on DeepWiki."),
] as const;

function translateCatalogDescription(description: string, resolve: MFunctionType): string {
  const known = KNOWN_CATALOG_DESCRIPTIONS.find(
    (candidate) => mFallback(candidate) === description,
  );
  return known === undefined ? description : resolve(known);
}

/** Translated catalog description explaining what an MCP server is and does. */
export function mcpServerDescription(
  server: Pick<McpMarketplaceServer, "description">,
  resolve: MFunctionType = mFallback,
): string {
  return translateCatalogDescription(server.description, resolve);
}

/**
 * Shared runtime and credential status line for an MCP server row across web and mobile.
 * Returns `null` when there is no status beyond the catalog description.
 */
export function mcpServerStatus(
  server: Pick<McpMarketplaceServer, "id">,
  discoveryItem: McpServerDiscoveryItem | undefined,
  isEnabled: boolean,
  resolve: MFunctionType = mFallback,
): string | null {
  if (discoveryItem === undefined) {
    return null;
  }
  if (!discoveryItem.runtimeAvailable || discoveryItem.configStatus === "unavailable") {
    return (
      discoveryItem.detail ??
      resolve(msg("npx is not available on the server host. Install Node.js to run this server."))
    );
  }
  if (discoveryItem.configStatus === "not_configured") {
    if (server.id === "postgres") {
      return isEnabled
        ? resolve(
            msg(
              "Enabled, but not configured. Add a Postgres connection string to start this server.",
            ),
          )
        : resolve(msg("Not configured. Add a Postgres connection string or set DATABASE_URL."));
    }
    return discoveryItem.detail ?? null;
  }

  if (isEnabled) {
    switch (discoveryItem.credentialSource) {
      case "settings":
        return resolve(msg("Enabled · using saved credential"));
      case "environment":
        return discoveryItem.detail
          ? resolve(
              msg("Enabled · using {variable} from environment", {
                variable: discoveryItem.detail,
              }),
            )
          : resolve(msg("Enabled · using environment credential"));
      case "none":
        return resolve(msg("Enabled · starts with agent sessions"));
    }
  }

  switch (discoveryItem.credentialSource) {
    case "settings":
      return resolve(msg("Disabled · saved credential ready"));
    case "environment":
      return discoveryItem.detail
        ? resolve(
            msg("Disabled · {variable} detected in environment", {
              variable: discoveryItem.detail,
            }),
          )
        : resolve(msg("Disabled · environment credential ready"));
    case "none":
      return null;
  }
}
