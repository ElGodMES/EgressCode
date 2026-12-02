import type { McpMarketplaceServerId } from "@egresscode/contracts";

export type McpMarketplaceServerRuntime = "npx" | "embedded";

export interface McpMarketplaceServer {
  readonly id: McpMarketplaceServerId;
  readonly name: string;
  readonly description: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly runtime: McpMarketplaceServerRuntime;
}

export interface MarketplaceStdioServer {
  readonly id: McpMarketplaceServerId;
  readonly command: string;
  readonly args: readonly string[];
  readonly runtime: McpMarketplaceServerRuntime;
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
    runtime: "npx",
  },
  {
    id: "memory",
    name: "Memory",
    description: "A knowledge graph the agent can keep across turns.",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    runtime: "npx",
  },
  {
    id: "postgres",
    name: "Postgres",
    description:
      "Read-only Postgres query access via @bytebase/dbhub. Uses DATABASE_URL as the connection string.",
    command: "npx",
    args: ["-y", "@bytebase/dbhub", "--transport", "stdio", "--readonly"],
    runtime: "npx",
  },
  {
    id: "ponytail",
    name: "Ponytail",
    description: "Embedded lazy senior dev instructions as a prompt and read-only tool.",
    command: "ec",
    args: ["__mcp-ponytail"],
    runtime: "embedded",
  },
  {
    id: "superpowers",
    name: "Superpowers",
    description: "Disciplined engineering skills and workflows through Superpowers MCP.",
    command: "npx",
    args: ["-y", "superpowers-mcp@6.5.1"],
    runtime: "npx",
  },
  {
    id: "playwright",
    name: "Playwright",
    description: "Browser automation through accessibility snapshots with Playwright MCP.",
    command: "npx",
    args: ["-y", "@playwright/mcp@0.0.86"],
    runtime: "npx",
  },
  {
    id: "deepwiki",
    name: "DeepWiki",
    description:
      "Ask questions and read documentation for public repositories indexed on DeepWiki.",
    command: "npx",
    args: ["-y", "mcp-remote@0.17.2", "https://mcp.deepwiki.com/mcp"],
    runtime: "npx",
  },
];

const MCP_MARKETPLACE_SERVER_BY_ID = new Map<string, McpMarketplaceServer>(
  MCP_MARKETPLACE_SERVERS.map((server) => [server.id, server]),
);

export const CORE_DEV_MCP_MARKETPLACE_IDS: readonly McpMarketplaceServerId[] = [
  "filesystem",
  "ponytail",
  "superpowers",
];

export const HEAVY_SPECIALIZED_MCP_MARKETPLACE_IDS: readonly McpMarketplaceServerId[] = [
  "playwright",
  "postgres",
  "deepwiki",
  "memory",
];

export interface McpMarketplaceScopeInput {
  readonly role?: string | undefined;
  readonly subagent?: boolean | undefined;
  readonly allowedMarketplaceIds?: ReadonlyArray<string> | undefined;
  readonly browserToolsAvailable?: boolean | undefined;
  readonly deviceToolsAvailable?: boolean | undefined;
}

export function scopeEnabledMcpMarketplaceIds(
  enabledIds: readonly string[],
  scope?: McpMarketplaceScopeInput,
): readonly McpMarketplaceServerId[] {
  const normalized = normalizeEnabledMcpMarketplaceIds(enabledIds);
  if (scope === undefined) return normalized;

  if (scope.allowedMarketplaceIds !== undefined) {
    const allow = new Set(normalizeEnabledMcpMarketplaceIds(scope.allowedMarketplaceIds));
    return normalized.filter((id) => allow.has(id));
  }

  const role = scope.role?.trim().toLowerCase();
  const isDelegated =
    scope.subagent === true ||
    (role !== undefined && role.length > 0 && role !== "orchestrator" && role !== "root");
  if (!isDelegated) {
    return scope.browserToolsAvailable === false
      ? normalized.filter((id) => id !== "playwright")
      : normalized;
  }

  const allowed = new Set<McpMarketplaceServerId>(CORE_DEV_MCP_MARKETPLACE_IDS);
  if ((role === "designer" || role === "design") && scope.browserToolsAvailable !== false) {
    allowed.add("playwright");
  }
  if (role === "research" || role === "researcher") {
    allowed.add("deepwiki");
  }
  return normalized.filter((id) => allowed.has(id));
}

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
 * Stdio servers a turn should start. Unknown ids are ignored. When `npxAvailable` is false,
 * npx-backed entries are skipped while embedded entries remain available. Also skips `filesystem`
 * without a directory and `postgres` without a credential from settings or environment.
 */
export function marketplaceStdioServers(
  input: {
    readonly enabledIds: readonly string[];
    readonly cwd: string | null;
    readonly env?: MarketplaceEnv | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly npxAvailable?: boolean | undefined;
    readonly credentials?: McpMarketplaceResolvedCredentials | undefined;
  } & McpMarketplaceScopeInput,
): readonly MarketplaceStdioServer[] {
  // Pure/browser-safe default; Effect callers inject `yield* HostProcess.Platform`.
  const platform: NodeJS.Platform = input.platform ?? "linux";
  const env: MarketplaceEnv = input.env ?? {};
  const directory = input.cwd?.trim() ?? "";
  const servers: MarketplaceStdioServer[] = [];
  for (const id of scopeEnabledMcpMarketplaceIds(input.enabledIds, input)) {
    const server = MCP_MARKETPLACE_SERVER_BY_ID.get(id);
    if (server === undefined) continue;
    if (server.runtime === "npx" && input.npxAvailable === false) continue;
    const command = resolveMarketplaceCommand(server.command, platform);
    if (id === "filesystem") {
      if (directory.length === 0) continue;
      servers.push({
        id,
        command,
        args: [...server.args, directory],
        runtime: server.runtime,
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
        runtime: server.runtime,
        env: buildSpawnEnv(env, platform, { DSN: url, DATABASE_URL: url }),
      });
      continue;
    }
    if (id === "ponytail") {
      const defaultMode = readTrimmedEnv(env, "PONYTAIL_DEFAULT_MODE", platform);
      servers.push({
        id,
        command,
        args: [...server.args],
        runtime: server.runtime,
        env: buildSpawnEnv(env, platform, {
          ELECTRON_RUN_AS_NODE: "1",
          ...(defaultMode === undefined ? {} : { PONYTAIL_DEFAULT_MODE: defaultMode }),
        }),
      });
      continue;
    }
    servers.push({ id, command, args: [...server.args], runtime: server.runtime });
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

function availableForHelper(
  servers: readonly MarketplaceStdioServer[],
  options: MarketplaceHelperOptions | undefined,
): readonly MarketplaceStdioServer[] {
  return options?.npxAvailable === false
    ? servers.filter((server) => server.runtime === "embedded")
    : servers;
}

export function claudeMarketplaceMcpServers(
  servers: readonly MarketplaceStdioServer[],
  options?: MarketplaceHelperOptions,
) {
  return Object.fromEntries(
    availableForHelper(servers, options).map((server) => [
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
  return Object.fromEntries(
    availableForHelper(servers, options).map((server) => [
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
  return Object.fromEntries(
    availableForHelper(servers, options).map((server) => [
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
  return availableForHelper(servers, options).map((server) => ({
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
  return availableForHelper(servers, options).map((server) => ({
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
