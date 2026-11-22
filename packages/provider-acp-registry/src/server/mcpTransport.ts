import type { AcpRegistrySettings } from "../settings.ts";

// AcpRegistrySupport.validateLocalExecutable refuses .cmd/.bat on Windows, so only native
// executables are launchable.
const NON_LAUNCHABLE_BATCH_SHIMS = /\.(?:cmd|bat)$/iu;
const DROPS_HTTP_MCP_AGENT_IDS = new Set(["codex-acp", "pi-acp"]);
const DROPS_HTTP_MCP_EXECUTABLES = /^(?:codex-acp|pi-acp)(?:\.exe)?$/iu;
const DROPS_HTTP_MCP_ENTRY_POINTS = /(?:^|[\\/])(?:codex-acp|pi-acp)(?:[\\/]|(?:\.m?[jt]s)?$)/iu;

/** codex-acp 1.2.0 and pi-acp drop injected HTTP MCP servers; keep them on the stdio bridge. */
export function dropsInjectedHttpMcpServers(settings: AcpRegistrySettings): boolean {
  if (settings.source !== "local") {
    return DROPS_HTTP_MCP_AGENT_IDS.has(settings.agentId);
  }
  const executable = settings.commandPath.split(/[\\/]/u).pop() ?? "";
  return (
    DROPS_HTTP_MCP_EXECUTABLES.test(executable) ||
    settings.commandArgs.some((argument) => DROPS_HTTP_MCP_ENTRY_POINTS.test(argument))
  );
}

/**
 * Prefer ACP HTTP MCP whenever the agent advertises `mcpCapabilities.http: true`, except for
 * agents known to drop injected HTTP servers or unlaunchable Windows batch shims.
 */
export function prefersHttpMcpTransport(settings: AcpRegistrySettings): boolean {
  if (settings.source === "local") {
    const executable = settings.commandPath.split(/[\\/]/u).pop() ?? "";
    if (executable.length === 0 || NON_LAUNCHABLE_BATCH_SHIMS.test(executable)) {
      return false;
    }
  }
  return !dropsInjectedHttpMcpServers(settings);
}
