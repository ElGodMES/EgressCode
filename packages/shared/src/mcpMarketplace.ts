export interface McpMarketplaceServer {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly command: string;
  readonly args: readonly string[];
}

export interface MarketplaceStdioServer {
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/** Curated stdio servers. Egress Code did not inherit a marketplace from upstream. */
export const MCP_MARKETPLACE_SERVERS: readonly McpMarketplaceServer[] = [
  {
    id: "filesystem",
    name: "Filesystem",
    description: "Read and write files in the thread folder.",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem"],
  },
  {
    id: "memory",
    name: "Memory",
    description: "A knowledge graph the agent can keep across turns.",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
  },
  {
    id: "github",
    name: "GitHub",
    description:
      "Issues, pull requests, and repository files. Uses GITHUB_PERSONAL_ACCESS_TOKEN, or GH_TOKEN or GITHUB_TOKEN.",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
  },
  {
    id: "postgres",
    name: "Postgres",
    description: "Query a Postgres database. Uses DATABASE_URL as the connection string.",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-postgres"],
  },
];

const GITHUB_TOKEN_ENV = ["GITHUB_PERSONAL_ACCESS_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;

// A replaced child environment still has to find npx and a home directory.
const SPAWN_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "COMSPEC",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
] as const;

export function toggleMcpMarketplaceServer(
  enabled: readonly string[],
  id: string,
  on: boolean,
): string[] {
  const without = enabled.filter((existing) => existing !== id);
  if (!on) return without;
  if (!MCP_MARKETPLACE_SERVERS.some((server) => server.id === id)) return without;
  return [...without, id];
}

function githubToken(env: NodeJS.ProcessEnv): string | undefined {
  for (const name of GITHUB_TOKEN_ENV) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function githubSpawnEnv(env: NodeJS.ProcessEnv, token: string): Record<string, string> {
  const spawn: Record<string, string> = { GITHUB_PERSONAL_ACCESS_TOKEN: token };
  for (const key of SPAWN_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value.length > 0) spawn[key] = value;
  }
  return spawn;
}

/** Stdio servers a turn should start. Unknown ids are ignored. Filesystem needs the thread directory. */
export function marketplaceStdioServers(input: {
  readonly enabledIds: readonly string[];
  readonly cwd: string | null;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): readonly MarketplaceStdioServer[] {
  const env = input.env ?? {};
  const directory = input.cwd?.trim() ?? "";
  const servers: MarketplaceStdioServer[] = [];
  const seen = new Set<string>();
  for (const id of input.enabledIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const server = MCP_MARKETPLACE_SERVERS.find((entry) => entry.id === id);
    if (server === undefined) continue;
    if (id === "filesystem") {
      if (directory.length === 0) continue;
      servers.push({
        id,
        command: server.command,
        args: [...server.args, directory],
      });
      continue;
    }
    if (id === "github") {
      const token = githubToken(env);
      servers.push({
        id,
        command: server.command,
        args: [...server.args],
        ...(token === undefined ? {} : { env: githubSpawnEnv(env, token) }),
      });
      continue;
    }
    if (id === "postgres") {
      const url = env.DATABASE_URL?.trim();
      servers.push({
        id,
        command: server.command,
        args: url ? [...server.args, url] : [...server.args],
      });
      continue;
    }
    servers.push({ id, command: server.command, args: [...server.args] });
  }
  return servers;
}

export function claudeMarketplaceMcpServers(servers: readonly MarketplaceStdioServer[]) {
  return Object.fromEntries(
    servers.map((server) => [
      server.id,
      {
        type: "stdio" as const,
        command: server.command,
        args: [...server.args],
        ...(server.env === undefined ? {} : { env: { ...server.env } }),
      },
    ]),
  );
}

export function cursorMarketplaceMcpServers(servers: readonly MarketplaceStdioServer[]) {
  return Object.fromEntries(
    servers.map((server) => [
      server.id,
      {
        command: server.command,
        args: [...server.args],
        ...(server.env === undefined ? {} : { env: { ...server.env } }),
      },
    ]),
  );
}

export function codexMarketplaceConfig(servers: readonly MarketplaceStdioServer[]) {
  return Object.fromEntries(
    servers.map((server) => [
      `mcp_servers.${server.id}`,
      {
        command: server.command,
        args: [...server.args],
        ...(server.env === undefined ? {} : { env: { ...server.env } }),
      },
    ]),
  );
}

export function acpMarketplaceMcpServers(servers: readonly MarketplaceStdioServer[]) {
  return servers.map((server) => ({
    type: "stdio" as const,
    name: server.id,
    command: server.command,
    args: [...server.args],
    // v1 requires the env array even when the server inherits the process environment.
    env:
      server.env === undefined
        ? []
        : Object.entries(server.env).map(([name, value]) => ({ name, value })),
  }));
}

/** Whether an ACP agent can be given marketplace stdio servers beside another transport. */
export function acpMarketplaceStdioAdvertised(input: {
  readonly protocolVersion: number;
  readonly stdio: unknown;
}): boolean {
  if (input.stdio === false || input.stdio === null) return false;
  if (input.stdio === true || (typeof input.stdio === "object" && input.stdio !== null)) {
    return true;
  }
  // v1 treats omitted stdio as baseline. v2 normalization uses false for an absent capability.
  return input.protocolVersion !== 2;
}

function isMarketplaceStdioServer(server: object): boolean {
  return "type" in server && server.type === "stdio";
}

/** Marketplace entries are typed stdio. The untyped Egress Code bridge stays either way. */
export function acpSessionServersWithMarketplace<T extends object>(input: {
  readonly selected: readonly T[];
  readonly stdioServers: readonly T[];
  readonly advertised: boolean;
}): readonly T[] {
  if (!input.advertised) {
    return input.selected.filter((server) => !isMarketplaceStdioServer(server));
  }
  if (input.selected === input.stdioServers) return input.selected;
  const marketplace = input.stdioServers.filter(isMarketplaceStdioServer);
  return marketplace.length === 0 ? input.selected : [...input.selected, ...marketplace];
}
