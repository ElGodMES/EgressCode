import type { McpMarketplaceServerId } from "@egresscode/contracts";

export interface McpMarketplaceServer {
  readonly id: McpMarketplaceServerId;
  readonly name: string;
  readonly description: string;
  readonly command: string;
  readonly args: readonly string[];
}

export interface MarketplaceStdioServer {
  readonly id: McpMarketplaceServerId;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface McpMarketplaceResolvedCredentials {
  readonly postgresDatabaseUrl?: string | null | undefined;
}

export interface MarketplaceHelperOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly npxAvailable?: boolean | undefined;
}

export interface OpenCodeMarketplaceMcpServer {
  readonly name: McpMarketplaceServerId;
  readonly config: {
    readonly type: "local";
    readonly command: string[];
    readonly environment?: Record<string, string>;
    readonly enabled: true;
  };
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
    id: "postgres",
    name: "Postgres",
    description:
      "Read-only Postgres query access via @bytebase/dbhub. Uses DATABASE_URL as the connection string.",
    command: "npx",
    args: ["-y", "@bytebase/dbhub", "--transport", "stdio", "--readonly"],
  },
];

const MCP_MARKETPLACE_SERVER_BY_ID = new Map<string, McpMarketplaceServer>(
  MCP_MARKETPLACE_SERVERS.map((server) => [server.id, server]),
);

// A replaced child environment still needs PATH, Windows/POSIX dirs, npm cache, proxies, TLS CAs, and Node managers.
const SPAWN_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemDrive",
  "SystemRoot",
  "ComSpec",
  "COMSPEC",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "ProgramFiles",
  "PROGRAMFILES(X86)",
  "ProgramFiles(x86)",
  "CommonProgramFiles",
  "COMMONPROGRAMFILES",
  "TEMP",
  "TMP",
  "npm_config_cache",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NVM_DIR",
  "FNM_DIR",
  "VOLTA_HOME",
  "ASDF_DATA_DIR",
  "MISE_DATA_DIR",
] as const;

const SPAWN_ENV_KEYS_EXACT = new Set<string>(SPAWN_ENV_KEYS);
const SPAWN_ENV_KEYS_LOWERCASE = new Set<string>(SPAWN_ENV_KEYS.map((key) => key.toLowerCase()));

export function normalizeEnabledMcpMarketplaceIds(
  ids: ReadonlyArray<string> | undefined,
): ReadonlyArray<McpMarketplaceServerId> {
  if (ids === undefined || ids.length === 0) return [];
  const normalized: McpMarketplaceServerId[] = [];
  const seen = new Set<McpMarketplaceServerId>();
  for (const id of ids) {
    const server = MCP_MARKETPLACE_SERVER_BY_ID.get(id);
    if (server === undefined || seen.has(server.id)) continue;
    seen.add(server.id);
    normalized.push(server.id);
  }
  return normalized;
}

export function toggleMcpMarketplaceServer(
  enabled: readonly string[],
  id: string,
  on: boolean,
): McpMarketplaceServerId[] {
  const without = normalizeEnabledMcpMarketplaceIds(enabled).filter((existing) => existing !== id);
  if (!on) return without;
  const server = MCP_MARKETPLACE_SERVER_BY_ID.get(id);
  if (server === undefined) return without;
  return [...without, server.id];
}

function resolveMarketplaceCommand(command: string, platform: NodeJS.Platform): string {
  if (platform === "win32" && command === "npx") return "npx.cmd";
  return command;
}

type MarketplaceEnv = Readonly<Record<string, string | undefined>>;

function readTrimmedEnv(
  env: MarketplaceEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[name]?.trim();
  if (direct) return direct;
  if (platform !== "win32") return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== lower) continue;
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function resolvePostgresUrl(
  env: MarketplaceEnv,
  platform: NodeJS.Platform,
  credentials: McpMarketplaceResolvedCredentials | undefined,
): string | undefined {
  const explicit = credentials?.postgresDatabaseUrl?.trim();
  if (explicit) return explicit;
  return readTrimmedEnv(env, "DATABASE_URL", platform);
}

function buildSpawnEnv(
  env: MarketplaceEnv,
  platform: NodeJS.Platform,
  extra: Readonly<Record<string, string>>,
): Record<string, string> {
  const spawn: Record<string, string> = {};
  const caseInsensitive = platform === "win32";
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value.length === 0) continue;
    const allowed = caseInsensitive
      ? SPAWN_ENV_KEYS_LOWERCASE.has(key.toLowerCase())
      : SPAWN_ENV_KEYS_EXACT.has(key);
    if (allowed) {
      spawn[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    spawn[key] = value;
  }
  return spawn;
}

/**
 * Stdio servers a turn should start. Unknown ids are ignored. Returns `[]` when `npxAvailable` is
 * false, skips `filesystem` without a directory, and skips `postgres` when no credential is
 * available from settings or environment.
 */
export function marketplaceStdioServers(input: {
  readonly enabledIds: readonly string[];
  readonly cwd: string | null;
  readonly env?: MarketplaceEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly npxAvailable?: boolean | undefined;
  readonly credentials?: McpMarketplaceResolvedCredentials | undefined;
}): readonly MarketplaceStdioServer[] {
  if (input.npxAvailable === false) return [];
  // Pure/browser-safe default; Effect callers inject `yield* HostProcess.Platform`.
  const platform: NodeJS.Platform = input.platform ?? "linux";
  const env: MarketplaceEnv = input.env ?? {};
  const directory = input.cwd?.trim() ?? "";
  const servers: MarketplaceStdioServer[] = [];
  for (const id of normalizeEnabledMcpMarketplaceIds(input.enabledIds)) {
    const server = MCP_MARKETPLACE_SERVER_BY_ID.get(id);
    if (server === undefined) continue;
    const command = resolveMarketplaceCommand(server.command, platform);
    if (id === "filesystem") {
      if (directory.length === 0) continue;
      servers.push({
        id,
        command,
        args: [...server.args, directory],
      });
      continue;
    }
    if (id === "postgres") {
      const url = resolvePostgresUrl(env, platform, input.credentials);
      if (url === undefined) continue;
      servers.push({
        id,
        command,
        args: [...server.args],
        env: buildSpawnEnv(env, platform, { DSN: url, DATABASE_URL: url }),
      });
      continue;
    }
    servers.push({ id, command, args: [...server.args] });
  }
  return servers;
}

function serverCommandForHelper(
  server: MarketplaceStdioServer,
  options: MarketplaceHelperOptions | undefined,
): string {
  return options?.platform !== undefined
    ? resolveMarketplaceCommand(server.command, options.platform)
    : server.command;
}

export function claudeMarketplaceMcpServers(
  servers: readonly MarketplaceStdioServer[],
  options?: MarketplaceHelperOptions,
) {
  if (options?.npxAvailable === false) return {};
  return Object.fromEntries(
    servers.map((server) => [
      server.id,
      {
        type: "stdio" as const,
        command: serverCommandForHelper(server, options),
        args: [...server.args],
        ...(server.env === undefined ? {} : { env: { ...server.env } }),
      },
    ]),
  );
}

export function cursorMarketplaceMcpServers(
  servers: readonly MarketplaceStdioServer[],
  options?: MarketplaceHelperOptions,
) {
  if (options?.npxAvailable === false) return {};
  return Object.fromEntries(
    servers.map((server) => [
      server.id,
      {
        command: serverCommandForHelper(server, options),
        args: [...server.args],
        ...(server.env === undefined ? {} : { env: { ...server.env } }),
      },
    ]),
  );
}

export function codexMarketplaceConfig(
  servers: readonly MarketplaceStdioServer[],
  options?: MarketplaceHelperOptions,
) {
  if (options?.npxAvailable === false) return {};
  return Object.fromEntries(
    servers.map((server) => [
      `mcp_servers.${server.id}`,
      {
        command: serverCommandForHelper(server, options),
        args: [...server.args],
        ...(server.env === undefined ? {} : { env: { ...server.env } }),
      },
    ]),
  );
}

export function acpMarketplaceMcpServers(
  servers: readonly MarketplaceStdioServer[],
  options?: MarketplaceHelperOptions,
) {
  if (options?.npxAvailable === false) return [];
  return servers.map((server) => ({
    type: "stdio" as const,
    name: server.id,
    command: serverCommandForHelper(server, options),
    args: [...server.args],
    // v1 requires the env array even when the server inherits the process environment.
    env:
      server.env === undefined
        ? []
        : Object.entries(server.env).map(([name, value]) => ({ name, value })),
  }));
}

export function openCodeMarketplaceMcpServers(
  servers: readonly MarketplaceStdioServer[],
  options?: MarketplaceHelperOptions,
): readonly OpenCodeMarketplaceMcpServer[] {
  if (options?.npxAvailable === false) return [];
  return servers.map((server) => ({
    name: server.id,
    config: {
      type: "local" as const,
      command: [serverCommandForHelper(server, options), ...server.args],
      ...(server.env === undefined ? {} : { environment: { ...server.env } }),
      enabled: true as const,
    },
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
