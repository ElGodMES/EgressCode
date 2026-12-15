import {
  EnvironmentId,
  SecretProviderId,
  type McpMarketplaceCredentials,
  type McpServersDiscoveryResult,
  type SecretReference,
} from "@egresscode/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { McpServersSettings } from "./McpServersSettings";
import { mcpServerSettingsSearchId } from "./settingsSearch";

const envId = EnvironmentId.make("env-1");
const SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

const state = vi.hoisted(() => ({
  discovery: {
    data: null as McpServersDiscoveryResult | null,
    error: null as string | null,
    isPending: false,
    refresh: vi.fn(),
  },
  enabledIds: [] as ReadonlyArray<string>,
  credentials: undefined as McpMarketplaceCredentials | undefined,
  canUpdateSettings: true,
  searchTargetId: null as string | null,
  secretSources: [] as ReadonlyArray<{
    readonly id: SecretProviderId;
    readonly kind: "onepassword";
    readonly label: string;
  }>,
  updateSettings: vi.fn(async (_args: unknown) => ({ _tag: "Success" as const, value: {} })),
  refreshDiscovery: vi.fn(),
}));

const permissionAtom = Atom.make(true);

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: state.discovery.data,
    dataUpdatedAt: 0,
    error: state.discovery.error,
    failure: null,
    isPending: state.discovery.isPending,
    isSuccess: state.discovery.data !== null,
    refresh: state.discovery.refresh,
  })) as never,
}));

vi.mock(import("../../state/mcpServers"), async (original) => ({
  ...(await original()),
  mcpServersEnvironment: {
    discovery: vi.fn(() => Atom.make(null)) as never,
    refresh: ((...args: unknown[]) => state.refreshDiscovery(...args)) as never,
  },
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((
    _environmentId: EnvironmentId,
    selector?: (settings: never) => unknown,
  ) => {
    const fakeSettings = {
      enabledMcpMarketplaceIds: state.enabledIds,
      mcpMarketplaceCredentials: state.credentials,
      secretProviders: {},
    };
    return selector ? selector(fakeSettings as never) : fakeSettings;
  }) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: Object.assign(vi.fn(), {
        permissionAtom: () => permissionAtom,
      }) as never,
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown, ...rest: unknown[]) => {
      if (atom === permissionAtom) return state.canUpdateSettings;
      return (actual.useAtomValue as (...args: unknown[]) => unknown)(atom, ...rest);
    }) as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.updateSettings) as never,
}));

vi.mock(import("./SecretSourceInput"), async (original) => ({
  ...(await original()),
  useSecretSources: (() => state.secretSources) as never,
}));

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
}));

const READY_DISCOVERY: McpServersDiscoveryResult = {
  npxAvailable: true,
  installHint: "Install Node.js so npx is on PATH on the server host.",
  servers: [
    {
      id: "postgres",
      runtimeAvailable: true,
      configStatus: "not_configured",
      credentialSource: "none",
    },
    {
      id: "deepwiki",
      runtimeAvailable: true,
      configStatus: "ready",
      credentialSource: "none",
    },
    {
      id: "sculta",
      runtimeAvailable: true,
      configStatus: "ready",
      credentialSource: "none",
    },
  ],
};

function renderSection() {
  return render(
    <AppAtomRegistryProvider>
      <McpServersSettings environmentId={envId} />
    </AppAtomRegistryProvider>,
  );
}

function setup() {
  state.discovery.data = READY_DISCOVERY;
  state.discovery.error = null;
  state.discovery.isPending = false;
  state.discovery.refresh.mockReset();
  state.enabledIds = [];
  state.credentials = undefined;
  state.canUpdateSettings = true;
  state.searchTargetId = null;
  state.secretSources = [];
  state.updateSettings.mockReset();
  state.updateSettings.mockResolvedValue({ _tag: "Success", value: {} });
  state.refreshDiscovery.mockReset();
}

describe("McpServersSettings", () => {
  it("renders all catalog servers with truthful status dots, badges, and chevrons only on configurable rows", async () => {
    setup();
    state.enabledIds = ["deepwiki", "postgres"];
    await using screen = await renderSection();

    expect(screen.container.querySelector("section#mcp-servers")).not.toBeNull();
    expect(screen.getByText("Filesystem", { exact: true }).query()).toBeNull();
    expect(screen.getByText("Memory", { exact: true }).query()).toBeNull();
    expect(screen.getByText("Playwright", { exact: true }).query()).toBeNull();
    await expect.element(screen.getByText("Postgres")).toBeVisible();
    expect(screen.getByText("Ponytail").query()).toBeNull();
    expect(screen.getByText("Superpowers").query()).toBeNull();
    await expect.element(screen.getByText("DeepWiki")).toBeVisible();
    await expect.element(screen.getByText("Sculta")).toBeVisible();
    expect(screen.getByText("Blender").query()).toBeNull();
    expect(screen.getByText("GitHub").query()).toBeNull();

    // Enabled rows still show what the server does alongside their runtime status.
    await expect
      .element(
        screen.getByText(
          "Ask questions and read documentation for public repositories indexed on DeepWiki.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByText("Enabled · starts with agent sessions")).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Read-only Postgres query access via @bytebase/dbhub. Uses DATABASE_URL as the connection string.",
        ),
      )
      .toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Enabled, but not configured. Add a Postgres connection string to start this server.",
        ),
      )
      .toBeVisible();

    // Disabled ready rows with no saved credentials show their catalog description without duplicate status text.
    await expect
      .element(
        screen.getByText(
          "Headless 3D modeling, scene inspection, and rendering in the workspace via sculta-3d.",
        ),
      )
      .toBeVisible();
    const scultaRowText =
      screen.getByText("Sculta").element().closest("div.space-y-1")?.textContent ?? "";
    expect(scultaRowText).toBe(
      "ScultaHeadless 3D modeling, scene inspection, and rendering in the workspace via sculta-3d.",
    );
    expect(screen.getByText("Blender").query()).toBeNull();

    await expect.element(screen.getByText("Not configured")).toBeVisible();

    // Only Postgres renders a chevron disclosure button.
    expect(screen.getByRole("button", { name: "Toggle DeepWiki details" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Toggle Sculta details" }).query()).toBeNull();
    await expect
      .element(screen.getByRole("button", { name: "Toggle Postgres details" }))
      .toBeVisible();

    // Status dots: enabled+ready -> bg-success, disabled -> bg-muted-foreground/35, enabled+not_configured -> bg-warning.
    const dots = [...screen.container.querySelectorAll("span.rounded-full.size-2")].map(
      (el) => el.className,
    );
    expect(dots).toHaveLength(3);
    expect(dots[0]).toContain("bg-warning");
    expect(dots[1]).toContain("bg-success");
    for (const dot of dots.slice(2)) {
      expect(dot).toContain("bg-muted-foreground/35");
    }
  });

  it("persists switch toggles via serverEnvironment.updateSettings and auto-expands unconfigured drawers", async () => {
    setup();
    await using screen = await renderSection();

    await userEvent.click(screen.getByRole("switch", { name: "Enable DeepWiki MCP server" }));
    expect(state.updateSettings).toHaveBeenCalledWith({
      environmentId: envId,
      input: { patch: { enabledMcpMarketplaceIds: ["deepwiki"] } },
    });

    const postgresToggle = screen.getByRole("button", { name: "Toggle Postgres details" });
    await expect.element(postgresToggle).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(screen.getByRole("switch", { name: "Enable Postgres MCP server" }));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: envId,
      input: { patch: { enabledMcpMarketplaceIds: ["deepwiki", "postgres"] } },
    });
    await expect.element(postgresToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByLabelText("Postgres MCP connection string")).toBeVisible();
  });

  it("preserves a legacy host's Playwright setting when enabling DeepWiki", async () => {
    setup();
    state.enabledIds = ["playwright"];
    await using screen = await renderSection();

    await userEvent.click(screen.getByRole("switch", { name: "Enable DeepWiki MCP server" }));
    expect(state.updateSettings).toHaveBeenCalledWith({
      environmentId: envId,
      input: { patch: { enabledMcpMarketplaceIds: ["playwright", "deepwiki"] } },
    });
  });

  it("reconciles Sculta when an older host saves only supported IDs", async () => {
    setup();
    state.enabledIds = ["playwright"];
    state.discovery.data = {
      ...READY_DISCOVERY,
      servers: READY_DISCOVERY.servers.filter((item) => item.id !== "sculta"),
    };
    state.updateSettings.mockResolvedValueOnce({
      _tag: "Success",
      value: { enabledMcpMarketplaceIds: ["playwright"] },
    });
    await using screen = await renderSection();

    const scultaSwitch = screen.getByRole("switch", { name: "Enable Sculta MCP server" });
    await userEvent.click(scultaSwitch);
    expect(state.updateSettings).toHaveBeenNthCalledWith(1, {
      environmentId: envId,
      input: { patch: { enabledMcpMarketplaceIds: ["playwright", "sculta"] } },
    });
    await expect.element(scultaSwitch).toHaveAttribute("aria-checked", "false");

    await userEvent.click(screen.getByRole("switch", { name: "Enable DeepWiki MCP server" }));
    expect(state.updateSettings).toHaveBeenNthCalledWith(2, {
      environmentId: envId,
      input: { patch: { enabledMcpMarketplaceIds: ["playwright", "deepwiki"] } },
    });
  });

  it("auto-expands a configurable server drawer when targeted by Settings search", async () => {
    setup();
    state.searchTargetId = mcpServerSettingsSearchId("postgres");
    await using screen = await renderSection();

    await expect
      .element(screen.getByRole("button", { name: "Toggle Postgres details" }))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByLabelText("Postgres MCP connection string")).toBeVisible();
    expect(
      screen.container.querySelector(`#${mcpServerSettingsSearchId("postgres")}`),
    ).not.toBeNull();
  });

  it("saves literal credentials, supports redacted replacement and removal, and refreshes discovery", async () => {
    setup();
    await using screen = await renderSection();

    await userEvent.click(screen.getByRole("button", { name: "Toggle Postgres details" }));
    const input = screen.getByLabelText("Postgres MCP connection string");
    await userEvent.fill(input, "postgresql://reader:secret@localhost:5432/app");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(state.updateSettings).toHaveBeenCalledWith({
      environmentId: envId,
      input: {
        patch: {
          mcpMarketplaceCredentials: {
            postgresDatabaseUrl: "postgresql://reader:secret@localhost:5432/app",
          },
        },
      },
    });
    expect(state.refreshDiscovery).toHaveBeenCalledTimes(1);
    expect(state.refreshDiscovery).toHaveBeenCalledWith(expect.anything(), envId);

    // Rerender with server-redacted stored secret to verify placeholder + Remove flow.
    state.credentials = { postgresDatabaseUrl: SECRET_REDACTED };
    state.discovery.data = {
      ...READY_DISCOVERY,
      servers: READY_DISCOVERY.servers.map((item) =>
        item.id === "postgres"
          ? { ...item, configStatus: "ready", credentialSource: "settings" }
          : item,
      ),
    };
    await screen.rerender(
      <AppAtomRegistryProvider>
        <McpServersSettings environmentId={envId} />
      </AppAtomRegistryProvider>,
    );

    await expect
      .element(screen.getByLabelText("Postgres MCP connection string"))
      .toHaveAttribute("placeholder", "Stored secret, enter a new value to replace");
    await expect.element(screen.getByText("Saved on the server.")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: envId,
      input: {
        patch: {
          mcpMarketplaceCredentials: {
            postgresDatabaseUrl: "",
          },
        },
      },
    });
    expect(state.refreshDiscovery).toHaveBeenCalledTimes(2);
  });

  it("preserves saved SecretReference values and shows environment fallback notes", async () => {
    setup();
    const secretRef: SecretReference = {
      provider: SecretProviderId.make("op-main"),
      reference: "op://Engineering/Postgres/dsn",
    };
    state.secretSources = [
      { id: SecretProviderId.make("op-main"), kind: "onepassword", label: "1Password" },
    ];
    state.credentials = { postgresDatabaseUrl: secretRef };
    state.discovery.data = {
      ...READY_DISCOVERY,
      servers: READY_DISCOVERY.servers.map((item) =>
        item.id === "postgres"
          ? { ...item, configStatus: "ready", credentialSource: "settings" }
          : item,
      ),
    };

    await using screen = await renderSection();

    await userEvent.click(screen.getByRole("button", { name: "Toggle Postgres details" }));
    await expect.element(screen.getByText("Saved secret reference.")).toBeVisible();
    await expect
      .element(screen.getByLabelText("Postgres MCP connection string reference"))
      .toHaveValue("op://Engineering/Postgres/dsn");

    state.credentials = undefined;
    state.discovery.data = {
      ...READY_DISCOVERY,
      servers: READY_DISCOVERY.servers.map((item) =>
        item.id === "postgres"
          ? {
              ...item,
              configStatus: "ready",
              credentialSource: "environment",
              detail: "DATABASE_URL",
            }
          : item,
      ),
    };
    await screen.rerender(
      <AppAtomRegistryProvider>
        <McpServersSettings environmentId={envId} />
      </AppAtomRegistryProvider>,
    );

    await expect
      .element(
        screen.getByText(
          "Using DATABASE_URL from the server environment. Save a value here to override it.",
        ),
      )
      .toBeVisible();
  });

  it("shows Unavailable badges and install hints while keeping toggles enabled when npx is unavailable", async () => {
    setup();
    state.enabledIds = ["deepwiki"];
    state.discovery.data = {
      npxAvailable: false,
      installHint: "Install Node.js 20+ on the server host to enable npx.",
      servers: READY_DISCOVERY.servers.map((item) => ({
        ...item,
        runtimeAvailable: false,
        configStatus: "unavailable",
        credentialSource: "none",
      })),
    };

    await using screen = await renderSection();

    const badges = screen.container.querySelectorAll('[data-slot="badge"]');
    expect(badges.length).toBe(3);
    for (const badge of badges) {
      expect(badge.textContent).toBe("Unavailable");
    }
    expect(screen.container.textContent).toContain(
      "Install Node.js 20+ on the server host to enable npx.",
    );
    await expect
      .element(
        screen.getByText(
          "Ask questions and read documentation for public repositories indexed on DeepWiki.",
        ),
      )
      .toBeVisible();
    const dots = [...screen.container.querySelectorAll("span.rounded-full.size-2")];
    expect(dots).toHaveLength(3);
    for (const dot of dots) {
      expect(dot.className).toContain("bg-warning");
    }

    // Both already-enabled and disabled servers stay toggleable even when npx is unavailable.
    await expect
      .element(screen.getByRole("switch", { name: "Enable DeepWiki MCP server" }))
      .toBeEnabled();
    const scultaSwitch = screen.getByRole("switch", { name: "Enable Sculta MCP server" });
    await expect.element(scultaSwitch).toBeEnabled();
    await userEvent.click(scultaSwitch);
    expect(state.updateSettings).toHaveBeenCalledWith({
      environmentId: envId,
      input: { patch: { enabledMcpMarketplaceIds: ["deepwiki", "sculta"] } },
    });
  });

  it("flips switches optimistically, composes rapid back-to-back toggles, and rolls back on failure", async () => {
    setup();
    let resolveFirst!: (value: { _tag: "Success"; value: object } | { _tag: "Failure" }) => void;
    let resolveSecond!: (value: { _tag: "Success"; value: object } | { _tag: "Failure" }) => void;
    state.updateSettings
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve as typeof resolveFirst;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve as typeof resolveSecond;
          }),
      );

    await using screen = await renderSection();

    const deepWikiSwitch = screen.getByRole("switch", { name: "Enable DeepWiki MCP server" });
    const scultaSwitch = screen.getByRole("switch", { name: "Enable Sculta MCP server" });

    await userEvent.click(deepWikiSwitch);
    await expect.element(deepWikiSwitch).toHaveAttribute("aria-checked", "true");

    await userEvent.click(scultaSwitch);
    await expect.element(scultaSwitch).toHaveAttribute("aria-checked", "true");

    expect(state.updateSettings).toHaveBeenNthCalledWith(1, {
      environmentId: envId,
      input: { patch: { enabledMcpMarketplaceIds: ["deepwiki"] } },
    });
    expect(state.updateSettings).toHaveBeenNthCalledWith(2, {
      environmentId: envId,
      input: { patch: { enabledMcpMarketplaceIds: ["deepwiki", "sculta"] } },
    });

    resolveFirst({ _tag: "Success", value: {} });
    resolveSecond({ _tag: "Failure" });

    await expect.element(deepWikiSwitch).toHaveAttribute("aria-checked", "true");
    await expect.element(scultaSwitch).toHaveAttribute("aria-checked", "false");
  });

  it("supports keyboard toggling on Sculta and fits cleanly in a narrow layout", async () => {
    setup();
    await using screen = await renderSection();

    screen.container.style.width = "340px";
    const scultaSwitch = screen.getByRole("switch", { name: "Enable Sculta MCP server" });
    const switchEl = scultaSwitch.element() as HTMLElement;
    switchEl.focus();
    expect(document.activeElement).toBe(switchEl);

    await userEvent.keyboard(" ");
    await expect.element(scultaSwitch).toHaveAttribute("aria-checked", "true");
    expect(state.updateSettings).toHaveBeenCalledWith({
      environmentId: envId,
      input: { patch: { enabledMcpMarketplaceIds: ["sculta"] } },
    });

    expect(screen.container.scrollWidth).toBeLessThanOrEqual(screen.container.clientWidth + 1);
  });

  it("keeps rendering server rows and working switches when discovery fails", async () => {
    setup();
    state.discovery.data = null;
    state.discovery.error = "MCP discovery RPC timed out";

    await using screen = await renderSection();

    await expect.element(screen.getByText("Could not inspect MCP servers")).toBeVisible();
    await expect.element(screen.getByText("MCP discovery RPC timed out")).toBeVisible();
    await expect.element(screen.getByText("DeepWiki")).toBeVisible();
    await expect.element(screen.getByText("Sculta")).toBeVisible();
    await expect.element(screen.getByText("Postgres")).toBeVisible();

    const deepWikiSwitch = screen.getByRole("switch", { name: "Enable DeepWiki MCP server" });
    await expect.element(deepWikiSwitch).toBeEnabled();
    await userEvent.click(deepWikiSwitch);
    expect(state.updateSettings).toHaveBeenCalledWith({
      environmentId: envId,
      input: { patch: { enabledMcpMarketplaceIds: ["deepwiki"] } },
    });

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(state.discovery.refresh).toHaveBeenCalledTimes(1);
  });

  it("disables switches and credential inputs when the environment is read-only", async () => {
    setup();
    state.canUpdateSettings = false;
    state.credentials = { postgresDatabaseUrl: SECRET_REDACTED };

    await using screen = await renderSection();

    await expect
      .element(screen.getByRole("switch", { name: "Enable DeepWiki MCP server" }))
      .toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Toggle Postgres details" }));
    await expect.element(screen.getByLabelText("Postgres MCP connection string")).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});
