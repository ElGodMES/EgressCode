import { describe, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  makeProviderSettingsSchema,
  SourceControlProviderKind,
} from "@egresscode/contracts";
import { UNKNOWN_SOURCE_CONTROL_CLIENT } from "@egresscode/client-runtime/source-control-clients";
import * as Schema from "effect/Schema";
import { decodeMsg } from "gt-react";
import { createHashHistory } from "@tanstack/react-router";
import { getRouter } from "../../router";

import {
  filterAvailableSettingsSearchItems,
  getSettingsSearchTargetScope,
  getThreadAutoSettlementSearchAvailability,
  isSettingsSearchScopeAvailable,
  mcpServerSettingsSearchId,
  movedSettingsPath,
  searchSettings,
  SETTINGS_NAV_GROUPS,
  SETTINGS_SEARCH_ITEMS,
  sourceControlHostSearchItems,
  sourceControlHostSettingsSearchId,
  type SettingsSearchItem,
} from "./settingsSearch";

vi.mock("~/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/env")>()),
  isSecretsFeatureEnabled: false,
}));

const ITEMS: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "word-wrap",
    title: "Word wrap",
    to: "/settings/general",
    searchTerms: ["long lines in code previews"],
  },
  {
    id: "network-access",
    title: "Network access",
    to: "/settings/maintenance",
    searchTerms: ["remote pairing backend"],
  },
  {
    id: "providers",
    title: "Providers",
    to: "/settings/providers",
    searchTerms: ["claude codex agents"],
  },
  {
    id: "provider-updates",
    title: "Update checks",
    to: "/settings/general",
  },
  {
    id: "automatic-updates",
    title: "Automatic updates",
    to: "/settings/general",
  },
];

describe("searchSettings", () => {
  it("matches titles, sections, and remembered setting details", () => {
    expect(searchSettings("word", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("network", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("system", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("claude", ITEMS).map((item) => item.id)).toEqual(["providers"]);
    expect(searchSettings("long lines", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    const spanish = (message: string) => (message === "Word wrap" ? "Ajuste de línea" : message);
    expect(searchSettings("ajuste", ITEMS, spanish).map((item) => item.id)).toEqual(["word-wrap"]);
    for (const query of ["fallback", "fallback agent", "fallback model"]) {
      expect(searchSettings(query)[0]).toMatchObject({
        id: "fallback-model",
        to: "/settings/projects",
        scope: "environment-defaults",
      });
    }
  });

  it("hides the Secrets page from nav and search while the secrets feature is disabled", () => {
    expect(SETTINGS_NAV_GROUPS.flatMap((group) => group.paths)).not.toContain("/settings/secrets");
    expect(searchSettings("1password").map((item) => item.id)).not.toContain("secret-providers");
  });

  it("finds the Scheduled tasks page", () => {
    expect(searchSettings("scheduled tasks")[0]).toMatchObject({
      id: "scheduled-tasks",
      to: "/settings/maintenance",
    });
  });

  it.each(["memory", "sim", "lessons"])("finds SIM memory for %s", (query) => {
    expect(searchSettings(query)[0]).toMatchObject({
      id: "sim-memory",
      to: "/settings/memory",
    });
  });

  it("matches normalized title substrings", () => {
    expect(searchSettings("  WORD   WRAP  ", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("glass").map((item) => item.id)).toEqual(["setting-glass-opacity"]);
    expect(searchSettings("panel animations").map((item) => item.id)).toEqual(["panel-animations"]);
    expect(searchSettings("thè\u{1ab0}mes")[0]?.id).toBe("theme");
    const localeLowerCase = vi.spyOn(String.prototype, "toLocaleLowerCase").mockReturnValue("gıt");
    try {
      expect(searchSettings("GIT")[0]?.id).toBe("git-fetch-interval");
      expect(localeLowerCase).not.toHaveBeenCalled();
    } finally {
      localeLowerCase.mockRestore();
    }
    expect(searchSettings("xyzzy")).toEqual([]);
  });

  it("matches query words across fields and ranks the strongest result first", () => {
    expect(searchSettings("pairing remote", ITEMS).map((item) => item.id)).toEqual([
      "network-access",
    ]);
    expect(
      searchSettings("remote pairing")
        .slice(0, 2)
        .map((item) => item.id),
    ).toEqual(["network-access", "connections-environment"]);
  });

  it("hides desktop-only settings from browser search", () => {
    expect(SETTINGS_SEARCH_ITEMS.some((item) => item.id === "quit-confirmation")).toBe(true);
    expect(searchSettings("hold to quit")).toEqual([]);
    expect(searchSettings("wsl")).toEqual([]);
    expect(searchSettings("update track")).toEqual([]);
  });

  it("hides settings whose controls are unavailable", () => {
    const available = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: false,
      hasProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    });

    const gatedIds = new Set<string>([
      "follow-change-request-templates",
      "git-fetch-interval",
      "network-access",
      "publish-agent-activity",
      "provider-health-check-interval",
      "source-control-writer-model",
      "review-guide-model",
      "review-guide-instructions",
      "source-control-writing-style",
      "ec-connect",
      "hold-webhooks-while-offline",
      "tailscale-https",
      "wsl-backend",
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "linked-environments",
    ]);
    expect(available.map((item) => item.id).filter((id) => gatedIds.has(id))).toEqual([]);
  });

  it("finds linked environments on a remote host without local maintenance access", () => {
    const availability = {
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      localEnvironmentDisabled: true,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    };
    const results = (hasPeerLinkHost: boolean) =>
      searchSettings(
        "linked environments",
        filterAvailableSettingsSearchItems({ ...availability, hasPeerLinkHost }),
      );
    expect(results(false).map((item) => item.id)).not.toContain("linked-environments");
    expect(results(true)).toContainEqual(
      expect.objectContaining({
        id: "linked-environments",
        to: "/settings/maintenance",
        targetId: "linked-environments",
      }),
    );
  });

  it("keeps the Device opt-in searchable without indexing disabled Device controls", () => {
    const availability = {
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    };
    const ids = (hasDeviceSupport: boolean) =>
      filterAvailableSettingsSearchItems({ ...availability, hasDeviceSupport }).map(
        (item) => item.id,
      );
    expect(ids(false)).toContain("device-hub");
    expect(ids(false)).not.toContain("device-sources");
    expect(ids(true)).toContain("device-sources");
  });

  it("finds the Welcome page only where a primary computer can open it", () => {
    const availability = {
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    };
    const ids = (hasPrimaryEnvironment: boolean) =>
      searchSettings(
        "welcome page",
        filterAvailableSettingsSearchItems({ ...availability, hasPrimaryEnvironment }),
      ).map((item) => item.id);
    // Hosted web reaches remote computers but has no primary one to set up.
    expect(ids(false)).not.toContain("welcome-page");
    expect(ids(true)).toContain("welcome-page");
  });

  it("finds keybinding commands by label, command id, and default key", () => {
    expect(searchSettings("toggle sidebar")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("sidebar.toggle")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("mod+b")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("copy link")[0]).toMatchObject({
      id: "keybinding-thread.copyReference",
      to: "/settings/general",
    });
  });

  it("sends commands without a default binding to the section", () => {
    expect(searchSettings("thread.stop")[0]).toMatchObject({
      id: "keybinding-thread.stop",
      targetId: "keybindings",
    });
    expect(searchSettings("sidebar.toggle")[0]?.targetId).toBeUndefined();
  });

  it("finds rows by the titles shown on their pages", () => {
    for (const [title, id] of [
      ["Automatic worktree cleanup", "storage-worktrees"],
      ["Delete settled worktrees", "storage-worktrees"],
      ["Delete old browser artifacts", "storage-artifacts"],
      ["Delete old rotated logs", "storage-artifacts"],
      ["Custom search URL", "browser-search-engine"],
      ["Native sessions", "providers"],
      ["CODEX_HOME path", "providers"],
      ["Shadow home path", "providers"],
    ] as const) {
      expect(searchSettings(title)[0]?.id, title).toBe(id);
    }
  });

  it("keeps catalog result ids unique", () => {
    const ids = SETTINGS_SEARCH_ITEMS.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("settings search targets", () => {
  it("requires an environment for the resolved telemetry export destination", () => {
    const result = searchSettings("OpenTelemetry export").find(
      (item) => item.id === "telemetry-export",
    )!;
    const target = getSettingsSearchTargetScope(result.targetId ?? result.id)!;
    expect(isSettingsSearchScopeAvailable(target.scope, "all")).toBe(false);
    expect(isSettingsSearchScopeAvailable(target.scope, "project")).toBe(false);
    expect(isSettingsSearchScopeAvailable(target.scope, "environment")).toBe(true);
  });

  it("keeps environment-wide settings out of project scopes", () => {
    const updates = getSettingsSearchTargetScope("provider-update-checks")!;
    expect(updates.scope).toBe("environment-defaults");
    expect(isSettingsSearchScopeAvailable(updates.scope, "environment")).toBe(true);
    expect(isSettingsSearchScopeAvailable(updates.scope, "all")).toBe(true);
    expect(isSettingsSearchScopeAvailable(updates.scope, "project")).toBe(false);
    const fallback = getSettingsSearchTargetScope("fallback-model")!;
    expect(fallback.scope).toBe("environment-defaults");
    expect(isSettingsSearchScopeAvailable(fallback.scope, "environment")).toBe(true);
    expect(isSettingsSearchScopeAvailable(fallback.scope, "all")).toBe(true);
    expect(isSettingsSearchScopeAvailable(fallback.scope, "project")).toBe(false);
    for (const id of ["response-streaming", "speech-project-dictionary"]) {
      expect(getSettingsSearchTargetScope(id)?.scope).toBe("project-defaults");
    }
    for (const scope of ["all", "environment", "project"] as const) {
      expect(isSettingsSearchScopeAvailable("project-defaults", scope)).toBe(true);
    }
    for (const id of ["tool-call-visibility", "boring-sidebar"]) {
      expect(getSettingsSearchTargetScope(id)!.scope).toBeNull();
    }
  });
});

describe("auto-settlement search availability", () => {
  function environment(id: string, { connected = true, loaded = true } = {}) {
    return {
      environmentId: EnvironmentId.make(id),
      connection: { phase: connected ? ("connected" as const) : ("offline" as const) },
      serverConfig: loaded ? { environment: { capabilities: {} } } : null,
    };
  }

  const capable = environment("capable");
  const offline = environment("offline", { connected: false });
  const loading = environment("loading", { loaded: false });
  const environments = [capable, offline, loading];

  it("keeps results discoverable when one connected environment supports them", () => {
    const availability = getThreadAutoSettlementSearchAvailability(environments);
    expect(availability.eligibleEnvironmentIds).toEqual([capable.environmentId]);
    const items = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: availability.eligibleEnvironmentIds.length > 0,
    });
    expect(searchSettings("auto-settle", items).map((item) => item.id)).toEqual([
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "keep-threads-with-pull-requests",
    ]);
  });

  it.each([offline, loading])(
    "does not render the target on $environmentId or silently fall back",
    (selected) => {
      expect(
        getThreadAutoSettlementSearchAvailability(environments, {
          kind: "environment",
          environmentIds: [selected.environmentId],
        }),
      ).toEqual({ eligibleEnvironmentIds: [capable.environmentId], isTargetAvailable: false });
    },
  );

  it("ignores offline and unloaded targets when all connected targets support the setting", () => {
    const selected = [capable, offline, loading];
    expect(
      getThreadAutoSettlementSearchAvailability(selected, {
        kind: "all",
        environmentIds: selected.map((entry) => entry.environmentId),
      }).isTargetAvailable,
    ).toBe(true);
  });
});

describe("source control host search items", () => {
  const definition = {
    ...UNKNOWN_SOURCE_CONTROL_CLIENT,
    kind: SourceControlProviderKind.make("example"),
    label: "Example",
    searchKeywords: ["sample"],
    settings: makeProviderSettingsSchema({ apiToken: Schema.String }),
  };

  it("lists a host by its label, its keywords, and its settings fields", () => {
    const items = sourceControlHostSearchItems([UNKNOWN_SOURCE_CONTROL_CLIENT, definition]);
    expect(items.map((item) => decodeMsg(item.title))).toEqual(["Example credentials"]);
    expect(searchSettings("sample apitoken", items).map((item) => item.id)).toEqual([
      sourceControlHostSettingsSearchId("example"),
    ]);
  });

  it("lists a host with credentials by its accounts, token and CLI", () => {
    const items = sourceControlHostSearchItems([
      {
        ...definition,
        credentials: {
          cliName: "ex",
          cliLabel: "Example CLI",
          loginCommand: "ex login",
          tokenEnvVar: "EX_TOKEN",
          tokenAccess: "access",
          newTokenUrl: (host) => `https://${host}/tokens`,
        },
      },
    ]);
    expect(items.map((item) => decodeMsg(item.title))).toEqual(["Example accounts and token"]);
    expect(searchSettings("ex switch accounts", items)).toHaveLength(1);
  });

  it("finds the built-in hosts by their own words", () => {
    expect(searchSettings("codeberg").map((item) => item.id)).toContain("source-control");
    expect(searchSettings("ghes").map((item) => item.id)).toContain(
      sourceControlHostSettingsSearchId("github"),
    );
  });
});

describe("MCP server search items", () => {
  it.each(["filesystem", "memory", "blender", "uvx"])(
    "does not find retired MCP servers for %s",
    (query) => {
      expect(searchSettings(query).map((item) => item.id)).not.toContain("mcp-servers");
    },
  );

  it("routes MCP server searches to Providers & tools", () => {
    for (const query of ["mcp", "marketplace", "postgres", "deepwiki", "sculta", "sculta-3d"]) {
      const results = searchSettings(query);
      expect(results).toContainEqual(
        expect.objectContaining({
          id: "mcp-servers",
          to: "/settings/providers",
          scope: "environment-defaults",
        }),
      );
    }
  });

  it("deep-links the Postgres MCP credential target and omits removed GitHub MCP", () => {
    expect(
      searchSettings("github mcp").some((item) => item.id === mcpServerSettingsSearchId("github")),
    ).toBe(false);
    expect(searchSettings("postgres mcp")[0]).toMatchObject({
      id: mcpServerSettingsSearchId("postgres"),
      to: "/settings/providers",
      scope: "environment-defaults",
      environmentOnly: true,
    });
  });

  it("does not match retired marketplace servers", () => {
    for (const query of ["filesystem", "memory", "ponytail", "superpowers", "blender"]) {
      expect(searchSettings(query)).not.toContainEqual(
        expect.objectContaining({ id: "mcp-servers" }),
      );
    }
  });
});

describe("Memory settings route", () => {
  it("canonicalizes a legacy record link without losing the desktop hash anchor on reload", async () => {
    const { configuredHostedAppUrl } = await import("../../hostedPairing");
    const url = new URL(
      "/index.html#/settings/memory?environmentId=remote&recordId=lesson-1#sim-memory",
      configuredHostedAppUrl(),
    );
    const browser = {
      location: url,
      history: {
        state: {},
        replaceState(state: object, _title: string, href?: string) {
          browser.history.state = state;
          if (href !== undefined) url.href = new URL(href, url).href;
        },
        pushState: vi.fn(),
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const history = createHashHistory({ window: browser });
    vi.stubGlobal("window", browser);
    try {
      const router = getRouter(history);
      await router.load();
      const canonical = router.state.redirect?.options.href;
      expect(canonical).toBeDefined();
      const destination = new URL(canonical!, url);
      expect(destination.pathname).toBe("/settings/memory");
      expect(Object.fromEntries(destination.searchParams)).toEqual({
        recordEnvironmentId: "remote",
        recordId: "lesson-1",
      });
      expect(destination.hash).toBe("#sim-memory");

      await router.navigate({ href: canonical!, replace: true });
      history.flush();
      expect(url.hash).toBe(`#${destination.pathname}${destination.search}${destination.hash}`);

      const reloadedHistory = createHashHistory({ window: browser });
      try {
        const reloaded = getRouter(reloadedHistory);
        await reloaded.load();
        expect(reloaded.state.redirect).toBeUndefined();
        expect(reloaded.state.location.pathname).toBe("/settings/memory");
        expect(reloaded.state.location.hash).toBe("sim-memory");
        expect(reloaded.state.matches.at(-1)?.search).toEqual({
          recordEnvironmentId: "remote",
          recordId: "lesson-1",
        });
      } finally {
        reloadedHistory.destroy();
      }
    } finally {
      history.destroy();
      vi.unstubAllGlobals();
    }
  });
});

describe("movedSettingsPath", () => {
  it.each(["/settings/general", "/settings/threads", "/settings/teams"])(
    "redirects %s default permissions to the project control when scoped to a project",
    (path) => {
      expect(movedSettingsPath(path, "#default-permissions", { project: "P" })).toEqual({
        to: "/settings/projects",
        hash: "project-default-permissions",
      });
    },
  );

  it("opens Browsing from the bare Integrations alias", () => {
    expect(movedSettingsPath("/settings/integrations", "")).toEqual({
      to: "/settings/providers",
      hash: "browser",
    });
  });

  it("redirects the old mobile app promo to Pair iPhone", () => {
    expect(movedSettingsPath("/settings/about", "#mobile-app")).toEqual({
      to: "/settings/maintenance",
      hash: "pair-iphone",
    });
  });

  it.each([
    ["/settings", "", "/settings/teams"],
    ["/settings/appearance", "theme", "/settings/general"],
    ["/settings/appearance", "diff-color-scheme", "/settings/source-control"],
    ["/settings/connections", "authorized-clients", "/settings/maintenance"],
    ["/settings/source-control", "worktree-branch-naming", "/settings/projects"],
    ["/settings/storage", "storage-worktrees", "/settings/projects"],
    ["/settings/integrations", "devices", "/settings/providers"],
    ["/settings/providers", "usage-saver-budgets", "/settings/teams"],
    ["/settings/labs", "mcp-marketplace", "/settings/providers"],
    ["/settings/about", "legal", "/settings/maintenance"],
    ["/settings/general", "time-format", null],
    ["/settings/projects", "project-defaults", null],
  ] as const)("redirects %s with anchor %s to %s", (path, anchor, destination) => {
    expect(movedSettingsPath(path, anchor)).toEqual(
      destination
        ? { to: destination, hash: anchor === "mcp-marketplace" ? "mcp-servers" : anchor }
        : null,
    );
  });
});
