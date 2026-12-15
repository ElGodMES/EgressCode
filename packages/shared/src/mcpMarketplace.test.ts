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
  it("starts active servers as cataloged and ignores retired IDs", () => {
    const workspace = "/workspace/my 3d project";
    const expectedScultaArgs = ["-y", "-p", "sculta-3d@0.4.7", "sculta-mcp", "--root", workspace];
    const expectedDeepWikiArgs = ["-y", "mcp-remote@0.17.2", "https://mcp.deepwiki.com/mcp"];
    const servers = marketplaceStdioServers({
      enabledIds: [
        "filesystem",
        "playwright",
        "blender",
        "sculta",
        "memory",
        "deepwiki",
        "ponytail",
        "superpowers",
        "sculta",
        "missing",
      ],
      cwd: workspace,
      platform: "linux",
    });
    expect(servers.map((server) => server.id)).toEqual(["sculta", "deepwiki"]);
    expect(servers[0]?.args).toEqual(expectedScultaArgs);
    expect(claudeMarketplaceMcpServers(servers).sculta).toMatchObject({
      type: "stdio",
      command: "npx",
      args: expectedScultaArgs,
    });
    expect(cursorMarketplaceMcpServers(servers).deepwiki?.command).toBe("npx");
    expect(codexMarketplaceConfig(servers)["mcp_servers.sculta"]?.args).toEqual(expectedScultaArgs);
    expect(codexMarketplaceConfig(servers)["mcp_servers.deepwiki"]?.args).toEqual(
      expectedDeepWikiArgs,
    );
    expect(acpMarketplaceMcpServers(servers)[0]).toEqual({
      type: "stdio",
      name: "sculta",
      command: "npx",
      args: expectedScultaArgs,
      env: [],
    });
    expect(acpMarketplaceMcpServers(servers)[1]).toEqual({
      type: "stdio",
      name: "deepwiki",
      command: "npx",
      args: expectedDeepWikiArgs,
      env: [],
    });
    expect(openCodeMarketplaceMcpServers(servers)).toEqual([
      {
        name: "sculta",
        config: {
          type: "local",
          command: ["npx", ...expectedScultaArgs],
          enabled: true,
        },
      },
      {
        name: "deepwiki",
        config: {
          type: "local",
          command: ["npx", ...expectedDeepWikiArgs],
          enabled: true,
        },
      },
    ]);
  });

  it("passes Windows workspace paths with spaces to Sculta as one discrete --root arg using npx.cmd", () => {
    const workspace = "C:\\Users\\Alice Smith\\My 3D Project";
    const servers = marketplaceStdioServers({
      enabledIds: ["sculta"],
      cwd: workspace,
      platform: "win32",
    });
    const expectedArgs = ["-y", "-p", "sculta-3d@0.4.7", "sculta-mcp", "--root", workspace];
    expect(servers).toEqual([
      {
        id: "sculta",
        command: "npx.cmd",
        args: expectedArgs,
        runtime: "npx",
      },
    ]);
    expect(claudeMarketplaceMcpServers(servers, { platform: "win32" }).sculta).toEqual({
      type: "stdio",
      command: "npx.cmd",
      args: expectedArgs,
    });
    expect(cursorMarketplaceMcpServers(servers, { platform: "win32" }).sculta).toEqual({
      command: "npx.cmd",
      args: expectedArgs,
    });
    expect(codexMarketplaceConfig(servers, { platform: "win32" })["mcp_servers.sculta"]).toEqual({
      command: "npx.cmd",
      args: expectedArgs,
    });
    expect(acpMarketplaceMcpServers(servers, { platform: "win32" })).toEqual([
      {
        type: "stdio",
        name: "sculta",
        command: "npx.cmd",
        args: expectedArgs,
        env: [],
      },
    ]);
    expect(openCodeMarketplaceMcpServers(servers, { platform: "win32" })).toEqual([
      {
        name: "sculta",
        config: {
          type: "local",
          command: ["npx.cmd", ...expectedArgs],
          enabled: true,
        },
      },
    ]);
  });

  it("emits npx.cmd on win32 and npx on POSIX across all provider helpers", () => {
    const winServers = marketplaceStdioServers({
      enabledIds: ["deepwiki", "postgres"],
      cwd: null,
      platform: "win32",
      credentials: { postgresDatabaseUrl: "postgres://win/db" },
      postgresConfigPath: "C:\\temp\\dbhub.toml",
      env: { Path: "C:\\Program Files\\nodejs" },
    });
    expect(winServers.map((server) => server.command)).toEqual(["npx.cmd", "npx.cmd"]);
    expect(claudeMarketplaceMcpServers(winServers).deepwiki?.command).toBe("npx.cmd");
    expect(cursorMarketplaceMcpServers(winServers).postgres?.command).toBe("npx.cmd");
    expect(codexMarketplaceConfig(winServers)["mcp_servers.postgres"]?.command).toBe("npx.cmd");
    expect(acpMarketplaceMcpServers(winServers)[0]?.command).toBe("npx.cmd");
    expect(openCodeMarketplaceMcpServers(winServers)[1]).toEqual({
      name: "postgres",
      config: {
        type: "local",
        command: [
          "npx.cmd",
          "-y",
          "@bytebase/dbhub@2.1.0",
          "--transport",
          "stdio",
          "--config",
          "C:\\temp\\dbhub.toml",
        ],
        environment: {
          Path: "C:\\Program Files\\nodejs",
          DSN: "postgres://win/db",
          DATABASE_URL: "postgres://win/db",
        },
        enabled: true,
      },
    });

    const darwinServers = marketplaceStdioServers({
      enabledIds: ["deepwiki"],
      cwd: null,
      platform: "darwin",
    });
    expect(darwinServers[0]?.command).toBe("npx");
  });

  it("returns no npx-backed servers and empty provider configs when npxAvailable is false", () => {
    const servers = marketplaceStdioServers({
      enabledIds: ["deepwiki", "postgres", "sculta"],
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

  it("skips retired marketplace IDs and requires npx for the remaining servers", () => {
    const input = {
      enabledIds: ["ponytail", "playwright", "superpowers", "blender", "deepwiki", "sculta"],
      cwd: "/workspace",
      platform: "linux",
    } as const;

    expect(marketplaceStdioServers({ ...input, npxAvailable: false })).toEqual([]);
    expect(marketplaceStdioServers(input).map((server) => [server.id, server.args])).toEqual([
      ["deepwiki", ["-y", "mcp-remote@0.17.2", "https://mcp.deepwiki.com/mcp"]],
      ["sculta", ["-y", "-p", "sculta-3d@0.4.7", "sculta-mcp", "--root", "/workspace"]],
    ]);
  });

  it("gates postgres without a read-only config without affecting other servers", () => {
    expect(
      marketplaceStdioServers({
        enabledIds: ["postgres", "deepwiki"],
        cwd: null,
        env: { DATABASE_URL: "postgres://localhost/app" },
      }).map((server) => server.id),
    ).toEqual(["deepwiki"]);
  });

  it("gates postgres without credentials without affecting other servers", () => {
    expect(
      marketplaceStdioServers({
        enabledIds: ["postgres", "deepwiki"],
        cwd: null,
        platform: "linux",
        env: {},
        postgresConfigPath: "/tmp/dbhub.toml",
        credentials: {
          postgresDatabaseUrl: "",
        },
      }).map((server) => server.id),
    ).toEqual(["deepwiki"]);
  });

  it("uses a pinned DBHub config and passes DSN/DATABASE_URL via env rather than args", () => {
    const url = "postgres://reader:secret@db.internal:5432/prod";
    const servers = marketplaceStdioServers({
      enabledIds: ["postgres"],
      cwd: null,
      platform: "linux",
      env: { PATH: "/usr/local/bin", DATABASE_URL: url },
      postgresConfigPath: "/tmp/dbhub.toml",
    });
    expect(servers[0]).toEqual({
      id: "postgres",
      command: "npx",
      args: ["-y", "@bytebase/dbhub@2.1.0", "--transport", "stdio", "--config", "/tmp/dbhub.toml"],
      runtime: "npx",
      env: {
        PATH: "/usr/local/bin",
        DSN: url,
        DATABASE_URL: url,
      },
    });
    expect(servers[0]?.args.join(" ")).not.toContain(url);
    expect(MCP_MARKETPLACE_SERVERS.map((server) => server.id)).toEqual([
      "postgres",
      "deepwiki",
      "sculta",
    ]);
  });

  it("skips Sculta when cwd is null or blank without affecting other servers", () => {
    for (const cwd of [null, "", "   "]) {
      const servers = marketplaceStdioServers({
        enabledIds: ["deepwiki", "sculta"],
        cwd,
        platform: "linux",
      });
      expect(servers.map((server) => server.id)).toEqual(["deepwiki"]);
    }
  });

  it("prefers explicit credentials over environment variables and falls back when blank", () => {
    const servers = marketplaceStdioServers({
      enabledIds: ["postgres"],
      cwd: null,
      platform: "linux",
      env: {
        DATABASE_URL: "postgres://env/db",
      },
      postgresConfigPath: "/tmp/dbhub.toml",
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
      postgresConfigPath: "/tmp/dbhub.toml",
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
      postgresConfigPath: "C:\\temp\\dbhub.toml",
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
      postgresConfigPath: "/tmp/dbhub.toml",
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
    const marketplace: AcpServer = { type: "stdio", name: "deepwiki", command: "npx" };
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
    const retired = ["filesystem", "memory", "playwright", "ponytail", "superpowers", "blender"];
    expect(normalizeEnabledMcpMarketplaceIds(undefined)).toEqual([]);
    expect(normalizeEnabledMcpMarketplaceIds([...retired, "github"])).toEqual([]);
    expect(normalizeEnabledMcpMarketplaceIds(["postgres", ...retired, "postgres"])).toEqual([
      "postgres",
    ]);
    for (const id of [...retired, "github", "not-a-server"]) {
      expect(toggleMcpMarketplaceServer([...retired, "postgres"], id, true)).toEqual([
        ...retired,
        "postgres",
      ]);
    }
    expect(toggleMcpMarketplaceServer(["playwright"], "deepwiki", true)).toEqual([
      "playwright",
      "deepwiki",
    ]);
    expect(
      toggleMcpMarketplaceServer(["sculta", "deepwiki", "custom", "deepwiki"], "sculta", false),
    ).toEqual(["deepwiki", "custom"]);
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
      enabledMcpMarketplaceIds: ["deepwiki", "postgres"],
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
      postgresConfigPath: "/tmp/dbhub.toml",
    });
    expect(servers.map((server) => server.id)).toEqual(allIds);
  });

  it("keeps all enabled servers on root threads", () => {
    expect(scopeEnabledMcpMarketplaceIds(allIds, {})).toEqual(allIds);
    expect(scopeEnabledMcpMarketplaceIds(allIds, { role: "orchestrator" })).toEqual(allIds);
    expect(scopeEnabledMcpMarketplaceIds(allIds, { role: "root" })).toEqual(allIds);
    expect(scopeEnabledMcpMarketplaceIds(allIds, { browserToolsAvailable: false })).toEqual(allIds);
    expect(
      scopeEnabledMcpMarketplaceIds(["filesystem", "memory", ...allIds], {
        allowedMarketplaceIds: ["filesystem", "memory", "postgres"],
      }),
    ).toEqual(["postgres"]);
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

  it("allows deepwiki for researcher roles", () => {
    expect(scopeEnabledMcpMarketplaceIds(allIds, { role: "designer" })).toEqual(
      CORE_DEV_MCP_MARKETPLACE_IDS,
    );
    expect(scopeEnabledMcpMarketplaceIds(allIds, { role: "researcher" })).toEqual(["deepwiki"]);
    expect(scopeEnabledMcpMarketplaceIds(allIds, { role: "research" })).toEqual(["deepwiki"]);
  });

  it("ignores retired marketplace IDs when applying role scope", () => {
    expect(
      scopeEnabledMcpMarketplaceIds(
        ["filesystem", "memory", "ponytail", "superpowers", "blender"],
        {
          role: "coder",
        },
      ),
    ).toEqual([]);
  });

  it("allows explicit allowedMarketplaceIds to attach heavy servers on demand for delegated roles", () => {
    expect(
      scopeEnabledMcpMarketplaceIds(allIds, {
        subagent: true,
        role: "coder",
        allowedMarketplaceIds: ["deepwiki", "postgres", "sculta"],
      }),
    ).toEqual(["postgres", "deepwiki", "sculta"]);
    expect(
      scopeEnabledMcpMarketplaceIds(["deepwiki", "ponytail", "blender"], {
        subagent: true,
        role: "coder",
        allowedMarketplaceIds: ["deepwiki", "postgres", "sculta"],
      }),
    ).toEqual(["deepwiki"]);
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
      postgresConfigPath: "/tmp/dbhub.toml",
      subagent: true,
      role: "coder",
      allowedMarketplaceIds: ["deepwiki", "postgres", "sculta"],
    });
    expect(servers.map((server) => server.id)).toEqual(["postgres", "deepwiki", "sculta"]);
  });
});
