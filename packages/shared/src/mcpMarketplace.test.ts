import {
  McpMarketplaceCredentials,
  SecretProviderId,
  ServerSettings,
  secretReferencesInSettings,
  secretSettingsFields,
} from "@egresscode/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  CORE_DEV_MCP_MARKETPLACE_IDS,
  HEAVY_SPECIALIZED_MCP_MARKETPLACE_IDS,
  MCP_MARKETPLACE_SERVERS,
  acpMarketplaceMcpServers,
  acpMarketplaceStdioAdvertised,
  acpSessionServersWithMarketplace,
  claudeMarketplaceMcpServers,
  codexMarketplaceConfig,
  cursorMarketplaceMcpServers,
  marketplaceStdioServers,
  normalizeEnabledMcpMarketplaceIds,
  openCodeMarketplaceMcpServers,
  scopeEnabledMcpMarketplaceIds,
  toggleMcpMarketplaceServer,
} from "./mcpMarketplace.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const decodeServerSettings = Schema.decodeSync(ServerSettings);

describe("marketplaceStdioServers", () => {
  it("starts filesystem in the thread directory and memory as cataloged", () => {
    const servers = marketplaceStdioServers({
      enabledIds: ["filesystem", "memory", "filesystem", "missing"],
      cwd: "C:/work",
      platform: "linux",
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
    expect(openCodeMarketplaceMcpServers(servers)).toEqual([
      {
        name: "filesystem",
        config: {
          type: "local",
          command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "C:/work"],
          enabled: true,
        },
      },
      {
        name: "memory",
        config: {
          type: "local",
          command: ["npx", "-y", "@modelcontextprotocol/server-memory"],
          enabled: true,
        },
      },
    ]);
  });

  it("emits npx.cmd on win32 and npx on POSIX across all provider helpers", () => {
    const winServers = marketplaceStdioServers({
      enabledIds: ["memory", "postgres"],
      cwd: null,
      platform: "win32",
      credentials: { postgresDatabaseUrl: "postgres://win/db" },
      env: { Path: "C:\\Program Files\\nodejs" },
    });
    expect(winServers.map((server) => server.command)).toEqual(["npx.cmd", "npx.cmd"]);
    expect(claudeMarketplaceMcpServers(winServers).memory?.command).toBe("npx.cmd");
    expect(cursorMarketplaceMcpServers(winServers).postgres?.command).toBe("npx.cmd");
    expect(codexMarketplaceConfig(winServers)["mcp_servers.postgres"]?.command).toBe("npx.cmd");
    expect(acpMarketplaceMcpServers(winServers)[0]?.command).toBe("npx.cmd");
    expect(openCodeMarketplaceMcpServers(winServers)[1]).toEqual({
      name: "postgres",
      config: {
        type: "local",
        command: ["npx.cmd", "-y", "@bytebase/dbhub", "--transport", "stdio", "--readonly"],
        environment: {
          Path: "C:\\Program Files\\nodejs",
          DSN: "postgres://win/db",
          DATABASE_URL: "postgres://win/db",
        },
        enabled: true,
      },
    });

    const darwinServers = marketplaceStdioServers({
      enabledIds: ["memory"],
      cwd: null,
      platform: "darwin",
    });
    expect(darwinServers[0]?.command).toBe("npx");
  });

  it("returns no npx-backed servers and empty provider configs when npxAvailable is false", () => {
    const servers = marketplaceStdioServers({
      enabledIds: ["filesystem", "memory", "postgres"],
      cwd: "/repo",
      platform: "linux",
      npxAvailable: false,
      credentials: {
        postgresDatabaseUrl: "postgres://user:pass@localhost:5432/app",
      },
    });
    expect(servers).toEqual([]);
    expect(claudeMarketplaceMcpServers(servers)).toEqual({});
    expect(cursorMarketplaceMcpServers(servers)).toEqual({});
    expect(codexMarketplaceConfig(servers)).toEqual({});
    expect(acpMarketplaceMcpServers(servers)).toEqual([]);
    expect(openCodeMarketplaceMcpServers(servers)).toEqual([]);
  });

  it("keeps embedded servers when npx is unavailable and catalogs the requested MCP servers", () => {
    const servers = marketplaceStdioServers({
      enabledIds: ["ponytail", "superpowers", "playwright", "deepwiki"],
      cwd: null,
      platform: "linux",
      npxAvailable: false,
    });
    expect(servers).toEqual([
      {
        id: "ponytail",
        command: "ec",
        args: ["__mcp-ponytail"],
        runtime: "embedded",
        env: { ELECTRON_RUN_AS_NODE: "1" },
      },
    ]);
    expect(claudeMarketplaceMcpServers(servers, { npxAvailable: false }).ponytail).toMatchObject({
      type: "stdio",
      command: "ec",
      args: ["__mcp-ponytail"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });

    const ponytailWithEnv = marketplaceStdioServers({
      enabledIds: ["ponytail"],
      cwd: null,
      platform: "win32",
      env: {
        Path: "C:\\Windows\\System32",
        APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
        ponytail_default_mode: "ultra",
        UNRELATED_SECRET: "do-not-leak",
      },
    });
    expect(ponytailWithEnv).toEqual([
      {
        id: "ponytail",
        command: "ec",
        args: ["__mcp-ponytail"],
        runtime: "embedded",
        env: {
          Path: "C:\\Windows\\System32",
          APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
          ELECTRON_RUN_AS_NODE: "1",
          PONYTAIL_DEFAULT_MODE: "ultra",
        },
      },
    ]);
    expect(claudeMarketplaceMcpServers(ponytailWithEnv).ponytail?.env).toEqual({
      Path: "C:\\Windows\\System32",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      ELECTRON_RUN_AS_NODE: "1",
      PONYTAIL_DEFAULT_MODE: "ultra",
    });
    expect(cursorMarketplaceMcpServers(ponytailWithEnv).ponytail?.env).toEqual({
      Path: "C:\\Windows\\System32",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      ELECTRON_RUN_AS_NODE: "1",
      PONYTAIL_DEFAULT_MODE: "ultra",
    });
    expect(codexMarketplaceConfig(ponytailWithEnv)["mcp_servers.ponytail"]?.env).toEqual({
      Path: "C:\\Windows\\System32",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      ELECTRON_RUN_AS_NODE: "1",
      PONYTAIL_DEFAULT_MODE: "ultra",
    });
    expect(acpMarketplaceMcpServers(ponytailWithEnv)[0]?.env).toEqual([
      { name: "Path", value: "C:\\Windows\\System32" },
      { name: "APPDATA", value: "C:\\Users\\dev\\AppData\\Roaming" },
      { name: "ELECTRON_RUN_AS_NODE", value: "1" },
      { name: "PONYTAIL_DEFAULT_MODE", value: "ultra" },
    ]);
    expect(openCodeMarketplaceMcpServers(ponytailWithEnv)[0]?.config.environment).toEqual({
      Path: "C:\\Windows\\System32",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      ELECTRON_RUN_AS_NODE: "1",
      PONYTAIL_DEFAULT_MODE: "ultra",
    });

    const withNpx = marketplaceStdioServers({
      enabledIds: ["superpowers", "playwright", "deepwiki"],
      cwd: null,
      platform: "linux",
    });
    expect(withNpx.map((server) => [server.id, server.args])).toEqual([
      ["superpowers", ["-y", "superpowers-mcp@6.5.1"]],
      ["playwright", ["-y", "@playwright/mcp@0.0.86"]],
      ["deepwiki", ["-y", "mcp-remote@0.17.2", "https://mcp.deepwiki.com/mcp"]],
    ]);
  });

  it("skips filesystem without cwd and strictly gates postgres without credentials", () => {
    expect(
      marketplaceStdioServers({
        enabledIds: ["filesystem", "postgres", "memory"],
        cwd: "   ",
        platform: "linux",
        env: {},
        credentials: {
          postgresDatabaseUrl: "",
        },
      }).map((server) => server.id),
    ).toEqual(["memory"]);

    expect(
      marketplaceStdioServers({ enabledIds: ["filesystem"], cwd: null, platform: "linux" }),
    ).toEqual([]);
  });

  it("uses @bytebase/dbhub with --readonly and passes DSN/DATABASE_URL via env rather than args", () => {
    const url = "postgres://reader:secret@db.internal:5432/prod";
    const servers = marketplaceStdioServers({
      enabledIds: ["postgres"],
      cwd: null,
      platform: "linux",
      env: { PATH: "/usr/local/bin", DATABASE_URL: url },
    });
    expect(servers[0]).toEqual({
      id: "postgres",
      command: "npx",
      args: ["-y", "@bytebase/dbhub", "--transport", "stdio", "--readonly"],
      runtime: "npx",
      env: {
        PATH: "/usr/local/bin",
        DSN: url,
        DATABASE_URL: url,
      },
    });
    expect(servers[0]?.args.join(" ")).not.toContain(url);
    expect(MCP_MARKETPLACE_SERVERS.map((server) => server.id)).toEqual([
      "filesystem",
      "memory",
      "postgres",
      "ponytail",
      "superpowers",
      "playwright",
      "deepwiki",
    ]);
    const postgresEntry = MCP_MARKETPLACE_SERVERS.find((server) => server.id === "postgres");
    expect(postgresEntry?.args).toEqual([
      "-y",
      "@bytebase/dbhub",
      "--transport",
      "stdio",
      "--readonly",
    ]);
    expect(postgresEntry?.description).toContain("@bytebase/dbhub");
  });

  it("prefers explicit credentials over environment variables and falls back when blank", () => {
    const servers = marketplaceStdioServers({
      enabledIds: ["postgres"],
      cwd: null,
      platform: "linux",
      env: {
        DATABASE_URL: "postgres://env/db",
      },
      credentials: {
        postgresDatabaseUrl: "  postgres://settings/db  ",
      },
    });
    expect(servers[0]?.env?.DSN).toBe("postgres://settings/db");
    expect(servers[0]?.env?.DATABASE_URL).toBe("postgres://settings/db");

    const fallbackServers = marketplaceStdioServers({
      enabledIds: ["postgres"],
      cwd: null,
      platform: "linux",
      env: {
        DATABASE_URL: "postgres://env-fallback/db",
      },
      credentials: {
        postgresDatabaseUrl: null,
      },
    });
    expect(fallbackServers[0]?.env?.DSN).toBe("postgres://env-fallback/db");
  });

  it("preserves Windows, POSIX/XDG, proxy, TLS, npm, and Node manager env vars case-insensitively on win32", () => {
    const winEnv: NodeJS.ProcessEnv = {
      Path: "C:\\Program Files\\nodejs",
      appdata: "C:\\Users\\dev\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      USERPROFILE: "C:\\Users\\dev",
      "programfiles(x86)": "C:\\Program Files (x86)",
      ProgramFiles: "C:\\Program Files",
      CommonProgramFiles: "C:\\Program Files\\Common Files",
      SystemDrive: "C:",
      SystemRoot: "C:\\Windows",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      TEMP: "C:\\Temp",
      TMP: "C:\\Temp",
      npm_config_cache: "C:\\npm-cache",
      https_proxy: "http://proxy.corp:8080",
      HTTP_PROXY: "http://proxy.corp:8080",
      NO_PROXY: "localhost,127.0.0.1",
      ALL_PROXY: "socks5://proxy.corp:1080",
      NODE_EXTRA_CA_CERTS: "C:\\certs\\corp.pem",
      SSL_CERT_FILE: "C:\\certs\\ca.pem",
      SSL_CERT_DIR: "C:\\certs",
      NVM_DIR: "C:\\nvm",
      FNM_DIR: "C:\\fnm",
      VOLTA_HOME: "C:\\volta",
      ASDF_DATA_DIR: "C:\\asdf",
      MISE_DATA_DIR: "C:\\mise",
      UNRELATED_SECRET: "do-not-forward",
    };
    const [winPostgres] = marketplaceStdioServers({
      enabledIds: ["postgres"],
      cwd: null,
      platform: "win32",
      env: winEnv,
      credentials: { postgresDatabaseUrl: "postgres://localhost/win" },
    });
    expect(winPostgres?.env).toEqual({
      ...Object.fromEntries(Object.entries(winEnv).filter(([key]) => key !== "UNRELATED_SECRET")),
      DSN: "postgres://localhost/win",
      DATABASE_URL: "postgres://localhost/win",
    });

    const posixEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/dev",
      XDG_CONFIG_HOME: "/home/dev/.config",
      XDG_CACHE_HOME: "/home/dev/.cache",
      XDG_DATA_HOME: "/home/dev/.local/share",
      http_proxy: "http://proxy:8080",
      https_proxy: "http://proxy:8080",
      no_proxy: "localhost",
      all_proxy: "socks5://proxy:1080",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/corp.pem",
      VOLTA_HOME: "/home/dev/.volta",
      appdata: "should-not-match-on-posix",
      UNRELATED_SECRET: "do-not-forward",
    };
    const [posixPostgres] = marketplaceStdioServers({
      enabledIds: ["postgres"],
      cwd: null,
      platform: "linux",
      env: posixEnv,
      credentials: { postgresDatabaseUrl: "postgres://localhost/test" },
    });
    expect(posixPostgres?.env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/dev",
      XDG_CONFIG_HOME: "/home/dev/.config",
      XDG_CACHE_HOME: "/home/dev/.cache",
      XDG_DATA_HOME: "/home/dev/.local/share",
      http_proxy: "http://proxy:8080",
      https_proxy: "http://proxy:8080",
      no_proxy: "localhost",
      all_proxy: "socks5://proxy:1080",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/corp.pem",
      VOLTA_HOME: "/home/dev/.volta",
      DSN: "postgres://localhost/test",
      DATABASE_URL: "postgres://localhost/test",
    });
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

  it("normalizes and toggles enabled MCP marketplace IDs", () => {
    expect(normalizeEnabledMcpMarketplaceIds(undefined)).toEqual([]);
    expect(normalizeEnabledMcpMarketplaceIds(["github", "filesystem", "memory"])).toEqual([
      "filesystem",
      "memory",
    ]);
    expect(
      normalizeEnabledMcpMarketplaceIds([
        "postgres",
        "unknown",
        "memory",
        "postgres",
        "github",
        "filesystem",
        "memory",
      ]),
    ).toEqual(["postgres", "memory", "filesystem"]);
    expect(toggleMcpMarketplaceServer(["memory"], "filesystem", true)).toEqual([
      "memory",
      "filesystem",
    ]);
    expect(toggleMcpMarketplaceServer([], "not-a-server", true)).toEqual([]);
    expect(toggleMcpMarketplaceServer([], "github", true)).toEqual([]);
    expect(toggleMcpMarketplaceServer(["memory", "filesystem"], "memory", false)).toEqual([
      "filesystem",
    ]);
  });
});

describe("McpMarketplaceCredentials schema & ServerSettingsPatch merge", () => {
  it("exposes secret field and secret reference annotations on McpMarketplaceCredentials", () => {
    expect(secretSettingsFields(McpMarketplaceCredentials)).toEqual(["postgresDatabaseUrl"]);
    const ref = {
      kind: "secret-ref" as const,
      provider: SecretProviderId.make("op-1"),
      reference: "op://vault/postgres/dsn",
    };
    expect(
      secretReferencesInSettings(McpMarketplaceCredentials, {
        postgresDatabaseUrl: ref,
      }),
    ).toEqual([{ field: "postgresDatabaseUrl", key: undefined, reference: ref }]);
  });

  it("partially merges mcpMarketplaceCredentials while preserving empty-string clears", () => {
    const base = decodeServerSettings({
      enabledMcpMarketplaceIds: ["filesystem", "postgres"],
      mcpMarketplaceCredentials: {
        postgresDatabaseUrl: "postgres://initial/db",
      },
    });

    const updatedPostgres = applyServerSettingsPatch(base, {
      mcpMarketplaceCredentials: {
        postgresDatabaseUrl: "postgres://updated/db",
      },
    });
    expect(updatedPostgres.mcpMarketplaceCredentials).toEqual({
      postgresDatabaseUrl: "postgres://updated/db",
    });

    const clearedPostgres = applyServerSettingsPatch(updatedPostgres, {
      mcpMarketplaceCredentials: {
        postgresDatabaseUrl: "",
      },
    });
    expect(clearedPostgres.mcpMarketplaceCredentials).toEqual({
      postgresDatabaseUrl: "",
    });

    const clearedEnabled = applyServerSettingsPatch(clearedPostgres, {
      enabledMcpMarketplaceIds: [],
    });
    expect(clearedEnabled.enabledMcpMarketplaceIds).toEqual([]);
  });
});

describe("scopeEnabledMcpMarketplaceIds", () => {
  const allIds = MCP_MARKETPLACE_SERVERS.map((server) => server.id);

  it("preserves all normalized ids when scope is omitted", () => {
    expect(scopeEnabledMcpMarketplaceIds(allIds)).toEqual(allIds);
    const servers = marketplaceStdioServers({
      enabledIds: allIds,
      cwd: "/repo",
      platform: "linux",
      env: { DATABASE_URL: "postgres://ro:pw@localhost/app" },
    });
    expect(servers.map((server) => server.id)).toEqual(allIds);
  });

  it("keeps all enabled servers on root threads unless browserToolsAvailable is false", () => {
    expect(scopeEnabledMcpMarketplaceIds(allIds, {})).toEqual(allIds);
    expect(scopeEnabledMcpMarketplaceIds(allIds, { role: "orchestrator" })).toEqual(allIds);
    expect(scopeEnabledMcpMarketplaceIds(allIds, { role: "root" })).toEqual(allIds);
    expect(scopeEnabledMcpMarketplaceIds(allIds, { browserToolsAvailable: false })).toEqual(
      allIds.filter((id) => id !== "playwright"),
    );
    expect(
      scopeEnabledMcpMarketplaceIds(allIds, {
        allowedMarketplaceIds: ["filesystem", "postgres"],
      }),
    ).toEqual(["filesystem", "postgres"]);
  });

  it("restricts delegated dev, review, planning, and generic subagent roles to core dev servers", () => {
    const restrictedRoles = [
      "coder",
      "implementation",
      "implementer",
      "debugger",
      "reviewer",
      "review",
      "security-reviewer",
      "integration",
      "integration-specialist",
      "test",
      "test-engineer",
      "inspector",
      "planner",
      "architect",
      "performance-specialist",
      "general",
    ];
    for (const role of restrictedRoles) {
      const scoped = scopeEnabledMcpMarketplaceIds(allIds, {
        role,
        browserToolsAvailable: true,
      });
      expect(scoped).toEqual(CORE_DEV_MCP_MARKETPLACE_IDS);
      for (const heavy of HEAVY_SPECIALIZED_MCP_MARKETPLACE_IDS) {
        expect(scoped).not.toContain(heavy);
      }
    }
    expect(
      scopeEnabledMcpMarketplaceIds(allIds, { subagent: true, browserToolsAvailable: true }),
    ).toEqual(CORE_DEV_MCP_MARKETPLACE_IDS);
  });

  it("allows playwright for designer/design unless browserToolsAvailable is false and deepwiki for researcher", () => {
    expect(scopeEnabledMcpMarketplaceIds(allIds, { role: "designer" })).toEqual([
      "filesystem",
      "ponytail",
      "superpowers",
      "playwright",
    ]);
    expect(
      scopeEnabledMcpMarketplaceIds(allIds, { role: "design", browserToolsAvailable: true }),
    ).toEqual(["filesystem", "ponytail", "superpowers", "playwright"]);
    expect(
      scopeEnabledMcpMarketplaceIds(allIds, { role: "designer", browserToolsAvailable: false }),
    ).toEqual(CORE_DEV_MCP_MARKETPLACE_IDS);
    expect(scopeEnabledMcpMarketplaceIds(allIds, { role: "researcher" })).toEqual([
      "filesystem",
      "ponytail",
      "superpowers",
      "deepwiki",
    ]);
    expect(scopeEnabledMcpMarketplaceIds(allIds, { role: "research" })).toEqual([
      "filesystem",
      "ponytail",
      "superpowers",
      "deepwiki",
    ]);
  });

  it("allows explicit allowedMarketplaceIds to attach heavy servers on demand for delegated roles", () => {
    expect(
      scopeEnabledMcpMarketplaceIds(allIds, {
        subagent: true,
        role: "coder",
        allowedMarketplaceIds: ["filesystem", "postgres"],
      }),
    ).toEqual(["filesystem", "postgres"]);
    expect(
      scopeEnabledMcpMarketplaceIds(["filesystem", "ponytail"], {
        subagent: true,
        role: "coder",
        allowedMarketplaceIds: ["filesystem", "postgres"],
      }),
    ).toEqual(["filesystem"]);
    expect(
      scopeEnabledMcpMarketplaceIds(allIds, {
        subagent: true,
        role: "coder",
        allowedMarketplaceIds: [],
      }),
    ).toEqual([]);
    expect(
      scopeEnabledMcpMarketplaceIds(allIds, {
        allowedMarketplaceIds: [],
      }),
    ).toEqual([]);
    expect(scopeEnabledMcpMarketplaceIds(allIds, { subagent: true, role: "orchestrator" })).toEqual(
      CORE_DEV_MCP_MARKETPLACE_IDS,
    );
    expect(scopeEnabledMcpMarketplaceIds(allIds, { subagent: true, role: "root" })).toEqual(
      CORE_DEV_MCP_MARKETPLACE_IDS,
    );
    const servers = marketplaceStdioServers({
      enabledIds: allIds,
      cwd: "/repo",
      platform: "linux",
      env: { DATABASE_URL: "postgres://ro:pw@localhost/app" },
      subagent: true,
      role: "coder",
      allowedMarketplaceIds: ["filesystem", "postgres"],
    });
    expect(servers.map((server) => server.id)).toEqual(["filesystem", "postgres"]);
  });
});
