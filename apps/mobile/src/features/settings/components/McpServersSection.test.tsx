import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderId,
  type EnvironmentId,
  type McpServersDiscoveryResult,
  type ServerSettings,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    navigate: vi.fn(),
    updateSettings: vi.fn(),
    refreshQuery: vi.fn(),
    refreshEnvironment: vi.fn(),
    canUpdate: true,
    discovery: {
      data: null as McpServersDiscoveryResult | null,
      error: null as string | null,
    },
    registry: { tag: "mock-registry" },
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: Children,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("@effect/atom-react", async () => {
  const React = await import("react");
  return {
    RegistryContext: React.createContext(mocks.registry),
    useAtomValue: () => mocks.canUpdate,
  };
});
vi.mock("../../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { readonly name: string }) => <span data-symbol={name} />,
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    readonly label: string;
    readonly disabled?: boolean;
    readonly onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../../components/ui/SecretTextInput", () => ({
  SecretTextInput: ({
    accessibilityLabel,
    placeholder,
    value,
    onChangeText,
    editable,
  }: {
    readonly accessibilityLabel: string;
    readonly placeholder?: string;
    readonly value: string;
    readonly onChangeText: (value: string) => void;
    readonly editable?: boolean;
  }) => (
    <input
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      value={value}
      disabled={editable === false}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../../state/mcpServers", () => ({
  mcpServersEnvironment: {
    discovery: (key: unknown) => key,
    refresh: mocks.refreshEnvironment,
  },
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: mocks.discovery.data,
    successResult: null,
    error: mocks.discovery.error,
    failure: null,
    isPending: false,
    isSuccess: mocks.discovery.data !== null,
    refresh: mocks.refreshQuery,
  }),
}));
vi.mock("../../../state/server", () => ({
  serverEnvironment: {
    updateSettings: {
      permissionAtom: (environmentId: EnvironmentId) => environmentId,
    },
  },
}));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.updateSettings,
}));
vi.mock("./SettingsSection", () => ({
  SettingsSection: ({
    title,
    footer,
    children,
  }: {
    readonly title: string;
    readonly footer?: string;
    readonly children?: ReactNode;
  }) => (
    <section data-section-title={title} data-section-footer={footer ?? ""}>
      {children}
    </section>
  ),
}));
vi.mock("./SettingsProviderRow", () => ({
  SettingsProviderRow: ({
    icon,
    label,
    description,
    status,
    ready,
    separated,
    onPress,
    toggle,
  }: {
    readonly icon: ReactNode;
    readonly label: string;
    readonly description: string;
    readonly status?: string | null;
    readonly ready: boolean;
    readonly separated: boolean;
    readonly onPress?: () => void;
    readonly toggle?: {
      readonly accessibilityLabel: string;
      readonly value: boolean;
      readonly disabled: boolean;
      readonly onValueChange: (value: boolean) => void;
    };
  }) => (
    <div
      data-row={label}
      data-ready={String(ready)}
      data-separated={String(separated)}
      data-has-press={String(onPress !== undefined)}
    >
      {icon}
      <span data-description={label}>{description}</span>
      {status ? <span data-status={label}>{status}</span> : null}
      {onPress ? (
        <button type="button" data-press={label} onClick={onPress}>
          Manage {label}
        </button>
      ) : null}
      {toggle ? (
        <button
          type="button"
          role="switch"
          aria-label={toggle.accessibilityLabel}
          aria-checked={toggle.value}
          disabled={toggle.disabled}
          onClick={() => toggle.onValueChange(!toggle.value)}
        >
          {label}
        </button>
      ) : null}
    </div>
  ),
}));

import { McpServerCredentialForm, McpServersSection } from "./McpServersSection";
import type { SettingsTarget } from "../settings-environment-filter";

function makeTarget(
  environmentId: string,
  label: string,
  settings: Partial<ServerSettings> = {},
): SettingsTarget {
  return {
    environmentId: environmentId as EnvironmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        ...settings,
      },
      environment: {
        capabilities: {},
      },
    },
  } as unknown as SettingsTarget;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.navigate.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
  mocks.refreshQuery.mockReset();
  mocks.refreshEnvironment.mockReset();
  mocks.canUpdate = true;
  mocks.discovery.error = null;
  mocks.discovery.data = {
    npxAvailable: true,
    installHint: "Install Node.js to provide npx.",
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
});

afterEach(() => {
  act(() => root.unmount());
});

describe("McpServersSection", () => {
  it("renders all catalog servers and only attaches navigation to configurable rows", () => {
    const target = makeTarget("env-1", "Local", {
      enabledMcpMarketplaceIds: ["deepwiki", "postgres"],
    });
    act(() => root.render(<McpServersSection environments={[target]} canWrite={() => true} />));

    const section = container.querySelector("section");
    expect(section?.getAttribute("data-section-title")).toBe("MCP servers");
    expect(section?.getAttribute("data-section-footer")).toBe(
      "Enabled stdio servers start with agent sessions.",
    );

    const row = (name: string) => container.querySelector(`[data-row="${name}"]`)!;
    expect(container.querySelector('[data-row="Playwright"]')).toBeNull();
    expect(container.querySelector('[data-row="Blender"]')).toBeNull();
    expect(row("DeepWiki").getAttribute("data-has-press")).toBe("false");
    expect(row("DeepWiki").getAttribute("data-ready")).toBe("true");
    expect(row("DeepWiki").getAttribute("data-separated")).toBe("true");
    expect(row("Sculta").getAttribute("data-has-press")).toBe("false");
    expect(row("Sculta").getAttribute("data-ready")).toBe("false");
    expect(row("Postgres").getAttribute("data-separated")).toBe("false");
    expect(container.querySelector('[data-row="Filesystem"]')).toBeNull();
    expect(container.querySelector('[data-row="Memory"]')).toBeNull();
    expect(container.querySelector('[data-row="GitHub"]')).toBeNull();
    expect(row("Postgres").getAttribute("data-has-press")).toBe("true");
    expect(row("Postgres").getAttribute("data-ready")).toBe("false");
    expect(container.querySelector('[data-row="Ponytail"]')).toBeNull();
    expect(container.querySelector('[data-row="Superpowers"]')).toBeNull();
    expect(row("DeepWiki").querySelector('[data-symbol="globe"]')).not.toBeNull();
    expect(row("Sculta").querySelector('[data-symbol="cube"]')).not.toBeNull();

    // Enabled rows show both what the server does and its status.
    expect(container.querySelector('[data-description="DeepWiki"]')?.textContent).toBe(
      "Ask questions and read documentation for public repositories indexed on DeepWiki.",
    );
    expect(container.querySelector('[data-status="DeepWiki"]')?.textContent).toBe(
      "Enabled · starts with agent sessions",
    );
    expect(container.querySelector('[data-description="Postgres"]')?.textContent).toBe(
      "Read-only Postgres query access via @bytebase/dbhub. Uses DATABASE_URL as the connection string.",
    );
    expect(container.querySelector('[data-status="Postgres"]')?.textContent).toBe(
      "Enabled, but not configured. Add a Postgres connection string to start this server.",
    );

    // Disabled ready rows with no credentials show their catalog description and omit status.
    expect(container.querySelector('[data-description="Sculta"]')?.textContent).toBe(
      "Headless 3D modeling, scene inspection, and rendering in the workspace via sculta-3d.",
    );
    expect(container.querySelector('[data-status="Sculta"]')).toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('[data-press="Postgres"]')?.click());
    expect(mocks.navigate).toHaveBeenCalledWith("SettingsMcpServer", {
      environmentId: "env-1",
      serverId: "postgres",
    });
  });

  it("persists enabledMcpMarketplaceIds via serverEnvironment.updateSettings on toggle", () => {
    const target = makeTarget("env-1", "Local", {
      enabledMcpMarketplaceIds: ["deepwiki"],
    });
    act(() => root.render(<McpServersSection environments={[target]} canWrite={() => true} />));

    const scultaSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable Sculta MCP server"]',
    )!;
    act(() => scultaSwitch.click());

    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: {
        patch: {
          enabledMcpMarketplaceIds: ["deepwiki", "sculta"],
        },
      },
    });
  });

  it("preserves a legacy host's Playwright setting when enabling DeepWiki", async () => {
    const target = makeTarget("env-1", "Local", {
      enabledMcpMarketplaceIds: ["playwright"],
    });
    act(() => root.render(<McpServersSection environments={[target]} canWrite={() => true} />));

    const deepwikiSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable DeepWiki MCP server"]',
    )!;
    await act(async () => deepwikiSwitch.click());

    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: { patch: { enabledMcpMarketplaceIds: ["playwright", "deepwiki"] } },
    });
  });

  it("reconciles Sculta when an older host saves only supported IDs", async () => {
    const discovery = mocks.discovery.data!;
    mocks.discovery.data = {
      ...discovery,
      servers: discovery.servers.filter((item) => item.id !== "sculta"),
    };
    const target = makeTarget("env-1", "Local", {
      enabledMcpMarketplaceIds: ["playwright"],
    });
    mocks.updateSettings.mockResolvedValueOnce(
      AsyncResult.success({ enabledMcpMarketplaceIds: ["playwright"] }),
    );
    act(() => root.render(<McpServersSection environments={[target]} canWrite={() => true} />));

    const scultaSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable Sculta MCP server"]',
    )!;
    await act(async () => scultaSwitch.click());
    expect(mocks.updateSettings).toHaveBeenNthCalledWith(1, {
      environmentId: "env-1",
      input: { patch: { enabledMcpMarketplaceIds: ["playwright", "sculta"] } },
    });
    expect(scultaSwitch.getAttribute("aria-checked")).toBe("false");

    const deepWikiSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable DeepWiki MCP server"]',
    )!;
    await act(async () => deepWikiSwitch.click());
    expect(mocks.updateSettings).toHaveBeenNthCalledWith(2, {
      environmentId: "env-1",
      input: { patch: { enabledMcpMarketplaceIds: ["playwright", "deepwiki"] } },
    });
  });

  it("keeps toggles enabled and persists changes even when npx is unavailable", () => {
    mocks.discovery.data = {
      npxAvailable: false,
      installHint: "Install Node.js to provide npx.",
      servers: [
        {
          id: "deepwiki",
          runtimeAvailable: false,
          configStatus: "unavailable",
          credentialSource: "none",
        },
        {
          id: "sculta",
          runtimeAvailable: false,
          configStatus: "unavailable",
          credentialSource: "none",
        },
      ],
    };
    const target = makeTarget("env-1", "Local", {
      enabledMcpMarketplaceIds: ["deepwiki"],
    });
    act(() => root.render(<McpServersSection environments={[target]} canWrite={() => true} />));

    const deepWikiSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable DeepWiki MCP server"]',
    )!;
    const scultaSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable Sculta MCP server"]',
    )!;
    expect(deepWikiSwitch.disabled).toBe(false);
    expect(scultaSwitch.disabled).toBe(false);
    expect(container.querySelector('[data-description="Postgres"]')?.textContent).toBe(
      "Read-only Postgres query access via @bytebase/dbhub. Uses DATABASE_URL as the connection string.",
    );
    expect(container.querySelector('[data-status="Postgres"]')?.textContent).toContain(
      "Install Node.js to provide npx.",
    );
    expect(container.querySelector('[data-status="Sculta"]')?.textContent).toContain(
      "Install Node.js to provide npx.",
    );

    act(() => scultaSwitch.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: {
        patch: {
          enabledMcpMarketplaceIds: ["deepwiki", "sculta"],
        },
      },
    });
  });

  it("flips switches optimistically, composes rapid back-to-back toggles, and rolls back on failure", async () => {
    let resolveFirst!: (value: AsyncResult.AsyncResult<undefined, Error>) => void;
    let resolveSecond!: (value: AsyncResult.AsyncResult<undefined, Error>) => void;
    mocks.updateSettings
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const target = makeTarget("env-1", "Local", { enabledMcpMarketplaceIds: [] });
    act(() => root.render(<McpServersSection environments={[target]} canWrite={() => true} />));

    const deepWikiSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable DeepWiki MCP server"]',
    )!;
    const scultaSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable Sculta MCP server"]',
    )!;

    act(() => deepWikiSwitch.click());
    expect(deepWikiSwitch.getAttribute("aria-checked")).toBe("true");

    act(() => scultaSwitch.click());
    expect(scultaSwitch.getAttribute("aria-checked")).toBe("true");

    expect(mocks.updateSettings).toHaveBeenNthCalledWith(1, {
      environmentId: "env-1",
      input: { patch: { enabledMcpMarketplaceIds: ["deepwiki"] } },
    });
    expect(mocks.updateSettings).toHaveBeenNthCalledWith(2, {
      environmentId: "env-1",
      input: { patch: { enabledMcpMarketplaceIds: ["deepwiki", "sculta"] } },
    });

    await act(async () => {
      resolveFirst(AsyncResult.success(undefined));
      resolveSecond(AsyncResult.failure(Cause.fail(new Error("Save failed"))));
    });

    expect(deepWikiSwitch.getAttribute("aria-checked")).toBe("true");
    expect(scultaSwitch.getAttribute("aria-checked")).toBe("false");
  });

  it("keeps rendering server rows with working switches when discovery fails", () => {
    mocks.discovery.data = null;
    mocks.discovery.error = "Discovery RPC failed";
    const target = makeTarget("env-1", "Local");
    act(() => root.render(<McpServersSection environments={[target]} canWrite={() => true} />));

    const section = container.querySelector("section");
    expect(section?.getAttribute("data-section-footer")).toBe("Discovery RPC failed");
    expect(container.querySelector('[data-row="DeepWiki"]')).not.toBeNull();
    expect(container.querySelector('[data-row="Sculta"]')).not.toBeNull();
    expect(container.querySelector('[data-row="Postgres"]')).not.toBeNull();

    const deepWikiSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable DeepWiki MCP server"]',
    )!;
    expect(deepWikiSwitch.disabled).toBe(false);
    act(() => deepWikiSwitch.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: { patch: { enabledMcpMarketplaceIds: ["deepwiki"] } },
    });

    const scanAgain = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Scan again",
    )!;
    act(() => scanAgain.click());
    expect(mocks.refreshQuery).toHaveBeenCalledOnce();
  });

  it("qualifies section titles when multiple environments are selected", () => {
    const targets = [makeTarget("env-1", "Mac"), makeTarget("env-2", "Linux")];
    act(() => root.render(<McpServersSection environments={targets} canWrite={() => true} />));

    const titles = [...container.querySelectorAll("section")].map((node) =>
      node.getAttribute("data-section-title"),
    );
    expect(titles).toEqual(["MCP servers · Mac", "MCP servers · Linux"]);
  });
});

describe("McpServerCredentialForm", () => {
  it("saves a trimmed Postgres connection string and refreshes MCP discovery", async () => {
    const target = makeTarget("env-1", "Local");
    act(() =>
      root.render(
        <McpServerCredentialForm
          environment={target}
          serverId="postgres"
          discoveryItem={mocks.discovery.data?.servers.find((item) => item.id === "postgres")}
          disabled={false}
        />,
      ),
    );

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Postgres connection string"]',
    )!;
    const saveButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Save",
    )!;

    expect(saveButton.disabled).toBe(true);
    expect(
      [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Create a token",
      ),
    ).toBeUndefined();

    act(() => setInputValue(input, "  postgresql://reader:secret@localhost:5432/app  "));
    expect(saveButton.disabled).toBe(false);

    await act(async () => {
      saveButton.click();
    });

    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: {
        patch: {
          mcpMarketplaceCredentials: {
            postgresDatabaseUrl: "postgresql://reader:secret@localhost:5432/app",
          },
        },
      },
    });
    expect(mocks.refreshEnvironment).toHaveBeenCalledWith(mocks.registry, "env-1");
  });

  it("handles SECRET_REDACTED and removes saved Postgres credentials with an empty string patch", async () => {
    const target = makeTarget("env-1", "Local", {
      mcpMarketplaceCredentials: {
        postgresDatabaseUrl: SECRET_REDACTED,
      },
    });
    act(() =>
      root.render(
        <McpServerCredentialForm
          environment={target}
          serverId="postgres"
          discoveryItem={{
            id: "postgres",
            runtimeAvailable: true,
            configStatus: "ready",
            credentialSource: "settings",
          }}
          disabled={false}
        />,
      ),
    );

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Postgres connection string"]',
    )!;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Saved. Enter a new value to replace it");

    const removeButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Remove",
    )!;
    await act(async () => {
      removeButton.click();
    });

    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: {
        patch: {
          mcpMarketplaceCredentials: {
            postgresDatabaseUrl: "",
          },
        },
      },
    });
    expect(mocks.refreshEnvironment).toHaveBeenCalledWith(mocks.registry, "env-1");
  });

  it("preserves external SecretReference values until the user explicitly enters a replacement", () => {
    const target = makeTarget("env-1", "Local", {
      mcpMarketplaceCredentials: {
        postgresDatabaseUrl: {
          provider: SecretProviderId.make("env"),
          reference: "CORP_DATABASE_URL",
        },
      },
    });
    act(() =>
      root.render(
        <McpServerCredentialForm
          environment={target}
          serverId="postgres"
          discoveryItem={{
            id: "postgres",
            runtimeAvailable: true,
            configStatus: "ready",
            credentialSource: "settings",
          }}
          disabled={false}
        />,
      ),
    );

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Postgres connection string"]',
    )!;
    const saveButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Save",
    )!;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Saved secret reference. Enter a new value to replace it");
    expect(saveButton.disabled).toBe(true);
    expect(container.textContent).toContain("external secret reference");
  });

  it("displays an inline error without refreshing discovery when saving fails", async () => {
    mocks.updateSettings.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Permission denied"))),
    );
    const target = makeTarget("env-1", "Local");
    act(() =>
      root.render(
        <McpServerCredentialForm
          environment={target}
          serverId="postgres"
          discoveryItem={mocks.discovery.data?.servers.find((item) => item.id === "postgres")}
          disabled={false}
        />,
      ),
    );

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Postgres connection string"]',
    )!;
    const saveButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Save",
    )!;
    act(() => setInputValue(input, "postgres://user:pass@localhost:5432/app"));
    await act(async () => {
      saveButton.click();
    });

    expect(container.textContent).toContain("Permission denied");
    expect(mocks.refreshEnvironment).not.toHaveBeenCalled();
  });
});
