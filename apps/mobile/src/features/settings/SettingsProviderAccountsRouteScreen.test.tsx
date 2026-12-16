// oxlint-disable-next-line eccode/no-dom-test-environment -- apps/mobile/vite.config.ts reactTests is outside assigned scope
// @vitest-environment jsdom
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ServerProvider,
} from "@egresscode/contracts";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionCatalogEntry,
  type ConnectionTarget,
  type PreparedConnection,
} from "@egresscode/client-runtime/connection";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { RegistryContext } from "@effect/atom-react";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile");
const INSTANCE_ID = ProviderInstanceId.make("openai_ios");

const mocks = vi.hoisted(() => ({
  envId: "env-mobile" as EnvironmentId,
  alertPrompt: vi.fn(),
  alertAlert: vi.fn(),
  authState: {
    instanceId: "openai_ios" as ProviderInstanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
  } as ProviderAuthState,
  providers: [] as Array<ServerProvider>,
  entry: null as ConnectionCatalogEntry | null,
  connectionPhase: "connected" as "connected" | "offline",
  prepared: null as PreparedConnection | null,
  permissions: {
    start: true,
    respond: true,
    cancel: true,
    logout: true,
    refresh: true,
    removeMethod: true,
    updateSettings: true,
  },
  start: vi.fn(),
  respond: vi.fn(),
  complete: vi.fn(),
  cancel: vi.fn(),
  logout: vi.fn(),
  refresh: vi.fn(),
  removeMethod: vi.fn(),
  updateSettings: vi.fn(),
}));

vi.mock("react-native", () => ({
  Alert: {
    alert: (...args: unknown[]) => mocks.alertAlert(...args),
    prompt: (...args: unknown[]) => mocks.alertPrompt(...args),
  },
  Linking: { openURL: vi.fn() },
  Platform: { OS: "ios" },
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Switch: ({
    accessibilityLabel,
    disabled,
    value,
    onValueChange,
  }: {
    accessibilityLabel?: string;
    disabled?: boolean;
    value?: boolean;
    onValueChange?: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={accessibilityLabel}
      disabled={disabled}
      checked={Boolean(value)}
      onChange={(event) => onValueChange?.(event.target.checked)}
    />
  ),
  TextInput: ({
    accessibilityLabel,
    value,
    editable,
    onChangeText,
  }: {
    accessibilityLabel?: string;
    value?: string;
    editable?: boolean;
    onChangeText?: (value: string) => void;
  }) => (
    <input
      data-rn-text-input="true"
      aria-label={accessibilityLabel}
      value={value ?? ""}
      disabled={editable === false}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
  }) => <span role={accessibilityRole}>{children}</span>,
}));

vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <span>loading</span>,
}));

vi.mock("../../components/ui/ControlPill", () => ({
  ControlPill: ({
    label,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    label?: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel ?? label}
      disabled={disabled}
      onClick={onPress}
    >
      {label ?? accessibilityLabel}
    </button>
  ),
}));

vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    actions,
    onPressAction,
    children,
  }: {
    actions: ReadonlyArray<{ id: string; title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children?: ReactNode;
  }) => (
    <div>
      {children}
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          onClick={() => onPressAction({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));

vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));

vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => null,
}));

vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title: string; children?: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));

vi.mock("./ClaudeAccounts", () => ({
  AddClaudeAccount: () => null,
  ClaudeAccount: () => null,
}));

vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () => new Set([mocks.envId]),
  usePreparedConnection: () => Option.fromNullishOr(mocks.prepared),
}));

vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    providersByEnvironmentAtom: Atom.make(
      new Map([[mocks.envId, [] as ReadonlyArray<ServerProvider>]]),
    ),
  },
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: mocks.authState, error: null, isPending: false }),
}));

vi.mock("../../state/server", () => {
  const cmd = (key: keyof typeof mocks.permissions, name: string) => ({
    __name: name,
    permissionAtom: () => Atom.make(mocks.permissions[key]),
  });
  return {
    serverEnvironment: {
      providerAuthState: () => Atom.make(AsyncResult.success(mocks.authState)),
      startProviderAuth: cmd("start", "start"),
      respondProviderAuth: cmd("respond", "respond"),
      completeProviderAuth: cmd("respond", "complete"),
      cancelProviderAuth: cmd("cancel", "cancel"),
      logoutProviderAuth: cmd("logout", "logout"),
      refreshProviders: cmd("refresh", "refresh"),
      removeProviderAuthMethod: cmd("removeMethod", "removeMethod"),
      mutateProviderInstance: cmd("updateSettings", "mutateProviderInstance"),
      updateSettings: cmd("updateSettings", "updateSettings"),
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly __name?: string }) => {
    switch (command.__name) {
      case "start":
        return mocks.start;
      case "respond":
        return mocks.respond;
      case "complete":
        return mocks.complete;
      case "cancel":
        return mocks.cancel;
      case "logout":
        return mocks.logout;
      case "refresh":
        return mocks.refresh;
      case "removeMethod":
        return mocks.removeMethod;
      case "updateSettings":
        return mocks.updateSettings;
      default:
        return vi.fn();
    }
  },
}));

vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: [
      {
        environmentId: ENV_ID,
        label: "Office Mac",
        entry: mocks.entry,
        connection: { phase: mocks.connectionPhase, error: null, traceId: null },
        refusedRouteIds: [],
        serverConfig: {
          managedPolicy: null,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [INSTANCE_ID]: {
                driver: ProviderDriverKind.make("openai"),
                enabled: true,
                config: { enabled: true, organizationId: "org-mobile", projectId: "proj_ios" },
              },
            },
          },
        },
      },
    ],
  }),
}));

import { environmentPresentations } from "../../state/presentation";
import { SettingsProviderAccountsRouteScreen } from "./SettingsProviderAccountsRouteScreen";

function makeOpenAIProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: INSTANCE_ID,
    driver: ProviderDriverKind.make("openai"),
    displayName: "OpenAI iOS",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "unauthenticated", canLogout: false },
    setup: { canAuthenticate: true, canInstall: false },
    checkedAt: "2026-12-15T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeAuthState(overrides: Partial<ProviderAuthState> = {}): ProviderAuthState {
  return {
    instanceId: INSTANCE_ID,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    ...overrides,
  };
}

function makePrepared(
  target: ConnectionTarget,
  httpBaseUrl: string,
  socketUrl: string,
): PreparedConnection {
  return {
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl,
    socketUrl,
    httpAuthorization: null,
    target,
  };
}

function makeLocalEntry(): ConnectionCatalogEntry {
  return {
    target: new PrimaryConnectionTarget({
      environmentId: ENV_ID,
      label: "Office Mac",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    }),
    profile: Option.none(),
    enabled: true,
  };
}

function makeHttpsTarget(connectionId = "conn-https"): BearerConnectionTarget {
  return new BearerConnectionTarget({
    environmentId: ENV_ID,
    label: "HTTPS Office",
    connectionId,
  });
}

function makeHttpsProfile(connectionId = "conn-https"): Option.Option<BearerConnectionProfile> {
  return Option.some(
    new BearerConnectionProfile({
      connectionId,
      environmentId: ENV_ID,
      label: "HTTPS Office",
      httpBaseUrl: "https://office.example.test",
      wsBaseUrl: "wss://office.example.test",
    }),
  );
}

function makeLanTarget(connectionId = "conn-lan"): BearerConnectionTarget {
  return new BearerConnectionTarget({
    environmentId: ENV_ID,
    label: "Plain LAN",
    connectionId,
  });
}

function makeLanProfile(connectionId = "conn-lan"): Option.Option<BearerConnectionProfile> {
  return Option.some(
    new BearerConnectionProfile({
      connectionId,
      environmentId: ENV_ID,
      label: "Plain LAN",
      httpBaseUrl: "http://192.168.1.99:3773",
      wsBaseUrl: "ws://192.168.1.99:3773",
    }),
  );
}

function renderScreen(providers: ReadonlyArray<ServerProvider>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const providersAtom = environmentPresentations.providersByEnvironmentAtom as Atom.Writable<
    ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>,
    ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>
  >;
  registry.set(providersAtom, new Map([[ENV_ID, providers]]));
  const container = document.createElement("div");
  const root = createRoot(container);
  const renderElement = () => (
    <RegistryContext.Provider value={registry}>
      <SettingsProviderAccountsRouteScreen />
    </RegistryContext.Provider>
  );
  act(() => {
    root.render(renderElement());
  });
  return {
    container,
    rerender(nextProviders: ReadonlyArray<ServerProvider> = providers) {
      act(() => {
        registry.set(providersAtom, new Map([[ENV_ID, nextProviders]]));
        root.render(renderElement());
      });
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
      vi.unstubAllGlobals();
    },
  };
}

beforeEach(() => {
  mocks.alertPrompt.mockReset();
  mocks.alertAlert.mockReset();
  mocks.start.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.cancel.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.logout.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.refresh.mockReset().mockResolvedValue(AsyncResult.success({ providers: [] }));
  mocks.updateSettings.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.authState = makeAuthState();
  const localEntry = makeLocalEntry();
  mocks.entry = localEntry;
  mocks.connectionPhase = "connected";
  mocks.prepared = makePrepared(
    localEntry.target,
    "http://127.0.0.1:3773",
    "ws://127.0.0.1:3773/ws",
  );
  mocks.permissions = {
    start: true,
    respond: true,
    cancel: true,
    logout: true,
    refresh: true,
    removeMethod: true,
    updateSettings: true,
  };
});

describe("SettingsProviderAccountsRouteScreen OpenAI secure flow", () => {
  it("uses native Alert.prompt secure-text with empty initial value, never leaks sentinel, and cancels cleanly", async () => {
    const sentinel = "sk-sentinel-ios-never-leak-77";
    mocks.authState = makeAuthState({
      flowId: "flow-ios",
      phase: "waiting",
      interaction: {
        id: "int-ios",
        type: "credentials",
        fields: [{ name: "apiKey", label: "API key", secret: true }],
      },
    });
    mocks.respond.mockResolvedValueOnce(AsyncResult.fail(new Error(`401 ${sentinel}`)));

    using screen = renderScreen([makeOpenAIProvider()]);

    expect(mocks.alertPrompt).toHaveBeenCalledTimes(1);
    const [title, message, buttons, promptType, initialValue] = mocks.alertPrompt.mock.calls[0]!;
    expect(title).toContain("OpenAI API key");
    expect(message).toContain("Office Mac (org-mobile / proj_ios)");
    expect(promptType).toBe("secure-text");
    expect(initialValue).toBe("");

    await act(async () => {
      buttons[1].onPress(sentinel);
    });

    expect(mocks.respond).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        instanceId: INSTANCE_ID,
        flowId: "flow-ios",
        interactionId: "int-ios",
        response: { type: "credentials", values: { apiKey: sentinel } },
      },
    });
    expect(screen.container.textContent).not.toContain(sentinel);
    expect(screen.container.querySelector("[role='alert']")?.textContent).toContain(
      "OpenAI rejected",
    );

    await act(async () => {
      buttons[0].onPress();
    });
    expect(mocks.cancel).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { instanceId: INSTANCE_ID, flowId: "flow-ios" },
    });
  });

  it("blocks unprotected remote HTTP transport for OpenAI key entry", () => {
    const lanTarget = makeLanTarget();
    mocks.entry = {
      target: lanTarget,
      profile: makeLanProfile(),
      enabled: true,
    };
    mocks.prepared = makePrepared(
      lanTarget,
      "http://192.168.1.99:3773",
      "ws://192.168.1.99:3773/ws",
    );
    mocks.authState = makeAuthState({
      flowId: "flow-unprotected",
      phase: "waiting",
      interaction: {
        id: "int-unprotected",
        type: "credentials",
        fields: [{ name: "apiKey", label: "API key", secret: true }],
      },
    });

    using screen = renderScreen([makeOpenAIProvider()]);
    expect(mocks.alertPrompt).not.toHaveBeenCalled();
    expect(screen.container.querySelector("[role='alert']")?.textContent).toContain(
      "HTTPS, SSH, relay, or localhost",
    );
  });

  it("validates active alternate routes and blocks delayed native prompt callbacks after failover, disconnect, or permission loss", async () => {
    const httpsTarget = makeHttpsTarget();
    const lanTarget = makeLanTarget();
    const relayTarget = new RelayConnectionTarget({ environmentId: ENV_ID, label: "Relay" });
    const sshTarget = new SshConnectionTarget({
      environmentId: ENV_ID,
      label: "SSH",
      connectionId: "conn-ssh",
    });

    // 1. Permissive primary (HTTPS) with insecure active alternate (plain LAN) -> blocked.
    mocks.entry = {
      target: httpsTarget,
      profile: makeHttpsProfile(),
      alternateRoutes: [{ target: lanTarget, profile: makeLanProfile() }],
      enabled: true,
    };
    mocks.prepared = makePrepared(
      lanTarget,
      "http://192.168.1.99:3773",
      "ws://192.168.1.99:3773/ws",
    );
    mocks.authState = makeAuthState({
      flowId: "flow-alt",
      phase: "waiting",
      interaction: {
        id: "int-alt",
        type: "credentials",
        fields: [{ name: "apiKey", label: "API key", secret: true }],
      },
    });
    {
      using screen = renderScreen([makeOpenAIProvider()]);
      expect(mocks.alertPrompt).not.toHaveBeenCalled();
      expect(screen.container.querySelector("[role='alert']")?.textContent).toContain(
        "HTTPS, SSH, relay, or localhost",
      );
      expect(mocks.respond).not.toHaveBeenCalled();
    }

    // 2. Disconnected even with HTTPS primary -> blocked.
    mocks.connectionPhase = "offline";
    mocks.prepared = null;
    {
      using screen = renderScreen([makeOpenAIProvider()]);
      expect(mocks.alertPrompt).not.toHaveBeenCalled();
      expect(screen.container.querySelector("[role='alert']")?.textContent).toContain(
        "HTTPS, SSH, relay, or localhost",
      );
      expect(mocks.respond).not.toHaveBeenCalled();
    }

    // 3. Inverse: plain LAN primary with protected Relay / SSH active alternate -> allowed.
    mocks.connectionPhase = "connected";
    mocks.entry = {
      target: lanTarget,
      profile: makeLanProfile(),
      alternateRoutes: [
        { target: relayTarget, profile: Option.none() },
        { target: sshTarget, profile: Option.none() },
      ],
      enabled: true,
    };
    mocks.prepared = makePrepared(
      relayTarget,
      "https://relay.example.test",
      "wss://relay.example.test/ws",
    );
    const relaySentinel = "sk-sentinel-ios-relay-ok-33";
    {
      using _screen = renderScreen([makeOpenAIProvider()]);
      expect(mocks.alertPrompt).toHaveBeenCalledTimes(1);
      const [, , buttons] = mocks.alertPrompt.mock.calls[0]!;
      await act(async () => {
        buttons[1].onPress(relaySentinel);
      });
      expect(mocks.respond).toHaveBeenCalledTimes(1);
    }

    // 4. Delayed native prompt callback after failover to insecure LAN while prompt is open.
    mocks.alertPrompt.mockReset();
    mocks.respond.mockReset();
    mocks.entry = {
      target: httpsTarget,
      profile: makeHttpsProfile(),
      alternateRoutes: [{ target: lanTarget, profile: makeLanProfile() }],
      enabled: true,
    };
    mocks.prepared = makePrepared(
      httpsTarget,
      "https://office.example.test",
      "wss://office.example.test/ws",
    );
    const failoverSentinel = "sk-sentinel-ios-delayed-failover-91";
    {
      const providers = [makeOpenAIProvider()];
      using screen = renderScreen(providers);
      expect(mocks.alertPrompt).toHaveBeenCalledTimes(1);
      const [, , buttons] = mocks.alertPrompt.mock.calls[0]!;

      // Active route switches to plain LAN while native Alert.prompt stays on screen.
      mocks.prepared = makePrepared(
        lanTarget,
        "http://192.168.1.99:3773",
        "ws://192.168.1.99:3773/ws",
      );
      screen.rerender(providers);

      await act(async () => {
        buttons[1].onPress(failoverSentinel);
      });
      expect(mocks.respond).not.toHaveBeenCalled();
      expect(screen.container.querySelector("[role='alert']")?.textContent).toContain(
        "HTTPS, SSH, relay, or localhost",
      );
      expect(screen.container.textContent).not.toContain(failoverSentinel);
    }

    // 5. Delayed native prompt callback after disconnect while prompt is open.
    mocks.alertPrompt.mockReset();
    mocks.respond.mockReset();
    mocks.connectionPhase = "connected";
    mocks.prepared = makePrepared(
      httpsTarget,
      "https://office.example.test",
      "wss://office.example.test/ws",
    );
    const disconnectSentinel = "sk-sentinel-ios-delayed-disconnect-92";
    {
      const providers = [makeOpenAIProvider()];
      using screen = renderScreen(providers);
      expect(mocks.alertPrompt).toHaveBeenCalledTimes(1);
      const [, , buttons] = mocks.alertPrompt.mock.calls[0]!;

      mocks.connectionPhase = "offline";
      mocks.prepared = null;
      screen.rerender(providers);

      await act(async () => {
        buttons[1].onPress(disconnectSentinel);
      });
      expect(mocks.respond).not.toHaveBeenCalled();
      expect(screen.container.textContent).not.toContain(disconnectSentinel);
    }

    // 6. Delayed Replace-key confirm callback after failover to plain LAN -> zero start calls.
    mocks.alertAlert.mockReset();
    mocks.start.mockReset();
    mocks.connectionPhase = "connected";
    mocks.authState = makeAuthState();
    mocks.prepared = makePrepared(
      httpsTarget,
      "https://office.example.test",
      "wss://office.example.test/ws",
    );
    {
      const authed = [
        makeOpenAIProvider({
          auth: { status: "authenticated", canLogout: true },
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: {} }],
        }),
      ];
      using screen = renderScreen(authed);
      const changeButton = Array.from(screen.container.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Change API key",
      )!;
      act(() => changeButton.click());
      expect(mocks.alertAlert).toHaveBeenCalledTimes(1);
      const [, , confirmButtons] = mocks.alertAlert.mock.calls[0]!;

      mocks.prepared = makePrepared(
        lanTarget,
        "http://192.168.1.99:3773",
        "ws://192.168.1.99:3773/ws",
      );
      screen.rerender(authed);

      await act(async () => confirmButtons[1].onPress());
      expect(mocks.start).not.toHaveBeenCalled();
    }
  });

  it("tests once without refreshModels, confirms replacement, and allows removing rejected keys via canLogout", async () => {
    const authed = makeOpenAIProvider({
      auth: { status: "authenticated", canLogout: true },
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: {} }],
    });
    mocks.refresh.mockResolvedValueOnce(AsyncResult.success({ providers: [authed] }));

    using screen = renderScreen([authed]);
    const findButton = (label: string) =>
      Array.from(screen.container.querySelectorAll("button")).find(
        (btn) => btn.textContent === label,
      )!;
    await act(async () => findButton("Test connection").click());
    expect(mocks.refresh).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { instanceId: INSTANCE_ID },
    });

    act(() => findButton("Change API key").click());
    expect(mocks.alertAlert).toHaveBeenCalledTimes(1);
    const [, , confirmButtons] = mocks.alertAlert.mock.calls[0]!;
    await act(async () => confirmButtons[1].onPress());
    expect(mocks.start).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { instanceId: INSTANCE_ID },
    });

    const rejected = makeOpenAIProvider({
      status: "error",
      message: "API key rejected (401)",
      auth: { status: "unauthenticated", canLogout: true },
    });
    using rejectedScreen = renderScreen([rejected]);
    const removeBtn = Array.from(rejectedScreen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Remove key",
    )!;
    expect(removeBtn).toBeDefined();
    act(() => removeBtn.click());
    const [, , removeConfirmButtons] = mocks.alertAlert.mock.calls[1]!;
    await act(async () => removeConfirmButtons[1].onPress());
    expect(mocks.logout).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { instanceId: INSTANCE_ID },
    });
  });
});
