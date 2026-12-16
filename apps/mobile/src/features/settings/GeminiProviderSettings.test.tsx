import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderLocalBudgetSnapshot,
} from "@egresscode/contracts";
import { PrimaryConnectionTarget } from "@egresscode/client-runtime/connection";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { RegistryContext } from "@effect/atom-react";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-gemini");

const mocks = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  mutateProviderInstance: vi.fn(),
  refreshProviders: vi.fn(),
  startProviderAuth: vi.fn(),
  respondProviderAuth: vi.fn(),
  cancelProviderAuth: vi.fn(),
  logoutProviderAuth: vi.fn(),
  startProviderInstall: vi.fn(),
  cancelProviderInstall: vi.fn(),
  removeProviderInstallation: vi.fn(),
  canUpdateSettings: true,
  canMutateProvider: true,
  canRefreshProviders: true,
  canManageAuth: true,
  canManageInstall: true,
  authState: null as unknown,
  installState: null as unknown,
  prepared: null as unknown,
  dialogAlerts: [] as Array<{
    readonly title: string;
    readonly message: string;
    readonly buttons: ReadonlyArray<{ readonly text?: string; readonly onPress?: () => void }>;
  }>,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Linking: { openURL: vi.fn(() => Promise.resolve()) },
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
      aria-label={accessibilityLabel}
      value={value}
      disabled={editable === false}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
}));

vi.mock("../../components/ui/Dialog", () => ({
  alert: (
    title: string,
    message: string,
    buttons: ReadonlyArray<{ readonly text?: string; readonly onPress?: () => void }>,
  ) => {
    mocks.dialogAlerts.push({ title, message, buttons });
  },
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

vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    accessibilityLabel,
    disabled,
    onValueChange,
    value,
  }: {
    accessibilityLabel: string;
    disabled?: boolean;
    onValueChange: (checked: boolean) => void;
    value: boolean;
  }) => (
    <input
      type="checkbox"
      aria-label={accessibilityLabel}
      disabled={disabled}
      checked={value}
      onChange={(event) => onValueChange(event.target.checked)}
    />
  ),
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
      {label}
    </button>
  ),
}));

vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    description,
    onPress,
  }: {
    label: string;
    description?: string;
    onPress?: () => void;
  }) => (
    <button type="button" onClick={onPress}>
      <span>{label}</span>
      {description ? <span>{description}</span> : null}
    </button>
  ),
}));

vi.mock("../../state/session", () => ({
  usePreparedConnection: () => Option.fromNullishOr(mocks.prepared),
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: { readonly __query?: string } | undefined) => ({
    data: query?.__query === "install" ? mocks.installState : mocks.authState,
    error: null,
    isPending: false,
  }),
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: {
      permissionAtom: () => Atom.make(mocks.canUpdateSettings),
    },
    mutateProviderInstance: {
      permissionAtom: () => Atom.make(mocks.canMutateProvider),
    },
    refreshProviders: {
      permissionAtom: () => Atom.make(mocks.canRefreshProviders),
    },
    providerAuthState: () => ({ __query: "auth" }),
    startProviderAuth: {
      permissionAtom: () => Atom.make(mocks.canManageAuth),
    },
    respondProviderAuth: {
      permissionAtom: () => Atom.make(mocks.canManageAuth),
    },
    cancelProviderAuth: {
      permissionAtom: () => Atom.make(mocks.canManageAuth),
    },
    logoutProviderAuth: {
      permissionAtom: () => Atom.make(mocks.canManageAuth),
    },
    providerInstallState: () => ({ __query: "install" }),
    startProviderInstall: {
      permissionAtom: () => Atom.make(mocks.canManageInstall),
    },
    cancelProviderInstall: {
      permissionAtom: () => Atom.make(mocks.canManageInstall),
    },
    removeProviderInstallation: {
      permissionAtom: () => Atom.make(mocks.canManageInstall),
    },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: unknown) => {
    if (cmd === serverEnvironment.updateSettings) return mocks.updateSettings;
    if (cmd === serverEnvironment.mutateProviderInstance) return mocks.mutateProviderInstance;
    if (cmd === serverEnvironment.startProviderAuth) return mocks.startProviderAuth;
    if (cmd === serverEnvironment.respondProviderAuth) return mocks.respondProviderAuth;
    if (cmd === serverEnvironment.cancelProviderAuth) return mocks.cancelProviderAuth;
    if (cmd === serverEnvironment.logoutProviderAuth) return mocks.logoutProviderAuth;
    if (cmd === serverEnvironment.startProviderInstall) return mocks.startProviderInstall;
    if (cmd === serverEnvironment.cancelProviderInstall) return mocks.cancelProviderInstall;
    if (cmd === serverEnvironment.removeProviderInstallation) {
      return mocks.removeProviderInstallation;
    }
    return mocks.refreshProviders;
  },
}));

import { serverEnvironment } from "../../state/server";
import { AddGeminiAccount, GeminiAccount, GeminiProviderSettings } from "./GeminiProviderSettings";
import type { SettingsTarget } from "./settings-environment-filter";

function makeBudget(
  overrides: Partial<ServerProviderLocalBudgetSnapshot> = {},
): ServerProviderLocalBudgetSnapshot {
  return {
    scope: "application",
    periodStartAt: "2026-12-01T00:00:00.000Z",
    periodEndAt: "2027-01-01T00:00:00.000Z",
    anchorDay: 1,
    monthlySpendLimitMicroUsd: 0,
    settledSpendMicroUsd: 0,
    activeReservedMicroUsd: 0,
    unresolvedHoldMicroUsd: 0,
    totalCommittedMicroUsd: 0,
    remainingMicroUsd: 0,
    activeConcurrentRequests: 0,
    maxConcurrentRequests: 1,
    maxOutputTokens: 4_096,
    unresolvedRequestCount: 0,
    blockedByZeroCap: true,
    isLocalEstimateOnly: true,
    ...overrides,
  };
}

function makeTarget(
  settingsOverrides: Partial<SettingsTarget["serverConfig"]["settings"]> = {},
): SettingsTarget {
  return {
    environmentId: ENV_ID,
    label: "Mac Studio",
    displayUrl: "http://127.0.0.1:3773",
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId: ENV_ID,
        label: "Mac Studio",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: {
      managedPolicy: undefined,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        openaiApiBudget: {
          ...DEFAULT_SERVER_SETTINGS.openaiApiBudget,
          monthlySpendLimitMicroUsd: 99_000_000,
        },
        geminiApiBudget: {
          ...DEFAULT_SERVER_SETTINGS.geminiApiBudget,
          monthlySpendLimitMicroUsd: 15_000_000,
          billingPeriodAnchorDay: 5,
          maxConcurrentRequests: 2,
          maxOutputTokens: 4_096,
        },
        providerInstances: {
          [ProviderInstanceId.make("gemini")]: {
            driver: ProviderDriverKind.make("gemini"),
            enabled: true,
            displayName: "Gemini API",
            config: { enabled: true, gcpProjectId: "my-gcp-project" },
          },
        },
        ...settingsOverrides,
      },
    } as unknown as SettingsTarget["serverConfig"],
  };
}

function makeGeminiProvider(
  budget: ServerProviderLocalBudgetSnapshot,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("gemini"),
    driver: ProviderDriverKind.make("gemini"),
    displayName: "Gemini API",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "adc",
      label: "Vertex AI (my-gcp-project)",
      workspaceId: "my-gcp-project",
      canLogout: false,
    },
    checkedAt: "2026-12-15T12:00:00.000Z",
    models: [
      {
        slug: "gemini-3.1-flash-lite",
        name: "Gemini 3.1 Flash-Lite",
        isCustom: false,
        capabilities: null,
      },
      { slug: "gemini-3.5-flash", name: "Gemini 3.5 Flash", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
    setup: { canAuthenticate: false, canInstall: false },
    usageLimits: { checkedAt: "2026-12-15T12:00:00.000Z", windows: [], localBudget: budget },
    ...overrides,
  };
}

function makeOpenAIProvider(budget: ServerProviderLocalBudgetSnapshot): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("openai"),
    driver: ProviderDriverKind.make("openai"),
    displayName: "OpenAI API",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", canLogout: true },
    checkedAt: "2026-12-15T13:00:00.000Z",
    models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: "2026-12-15T13:00:00.000Z", windows: [], localBudget: budget },
  };
}

describe("mobile GeminiProviderSettings", () => {
  beforeEach(() => {
    mocks.canUpdateSettings = true;
    mocks.canMutateProvider = true;
    mocks.canRefreshProviders = true;
    mocks.canManageAuth = true;
    mocks.canManageInstall = true;
    mocks.authState = null;
    mocks.installState = null;
    mocks.prepared = null;
    mocks.dialogAlerts = [];
    mocks.updateSettings.mockReset();
    mocks.updateSettings.mockResolvedValue({ _tag: "Success", value: undefined });
    mocks.mutateProviderInstance.mockReset();
    mocks.mutateProviderInstance.mockResolvedValue({ _tag: "Success", value: undefined });
    mocks.refreshProviders.mockReset();
    mocks.refreshProviders.mockResolvedValue({
      _tag: "Success",
      value: { providers: [makeGeminiProvider(makeBudget())] },
    });
    mocks.startProviderAuth.mockReset();
    mocks.startProviderAuth.mockResolvedValue({ _tag: "Success", value: undefined });
    mocks.respondProviderAuth.mockReset();
    mocks.respondProviderAuth.mockResolvedValue({ _tag: "Success", value: undefined });
    mocks.cancelProviderAuth.mockReset();
    mocks.cancelProviderAuth.mockResolvedValue({ _tag: "Success", value: undefined });
    mocks.logoutProviderAuth.mockReset();
    mocks.logoutProviderAuth.mockResolvedValue({ _tag: "Success", value: undefined });
    mocks.startProviderInstall.mockReset();
    mocks.startProviderInstall.mockResolvedValue({ _tag: "Success", value: undefined });
    mocks.cancelProviderInstall.mockReset();
    mocks.cancelProviderInstall.mockResolvedValue({ _tag: "Success", value: undefined });
    mocks.removeProviderInstallation.mockReset();
    mocks.removeProviderInstallation.mockResolvedValue({ _tag: "Success", value: undefined });
  });

  it("renders independent Gemini budget ignoring OpenAI and saves only geminiApiBudget", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const registry = AtomRegistry.make();
    const geminiBudget = makeBudget({
      monthlySpendLimitMicroUsd: 15_000_000,
      settledSpendMicroUsd: 2_500_000,
      activeReservedMicroUsd: 500_000,
      unresolvedHoldMicroUsd: 250_000,
      totalCommittedMicroUsd: 3_250_000,
      remainingMicroUsd: 11_750_000,
      unresolvedRequestCount: 1,
      blockedByZeroCap: false,
    });
    const openAiBudget = makeBudget({
      monthlySpendLimitMicroUsd: 99_000_000,
      settledSpendMicroUsd: 50_000_000,
      remainingMicroUsd: 49_000_000,
      blockedByZeroCap: false,
    });

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <GeminiProviderSettings
            environment={makeTarget()}
            providers={[makeOpenAIProvider(openAiBudget), makeGeminiProvider(geminiBudget)]}
          />
        </RegistryContext.Provider>,
      );
    });

    expect(container.textContent).toContain("Gemini API local budget (Mac Studio)");
    expect(container.textContent).toContain("$11.75");
    expect(container.textContent).toContain("$0.25 (1)");
    expect(container.textContent).not.toContain("$49.00");

    const saveButton = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Save Gemini API budget']",
    )!;
    await act(async () => {
      saveButton.click();
    });

    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 15_000_000,
            billingPeriodAnchorDay: 5,
            maxConcurrentRequests: 2,
            maxOutputTokens: 4_096,
          },
        },
      },
    });
    const savedPatch = mocks.updateSettings.mock.calls[0]?.[0]?.input?.patch as Record<
      string,
      unknown
    >;
    expect(Object.keys(savedPatch)).toEqual(["geminiApiBudget"]);

    await act(async () => {
      root.unmount();
    });
  });

  it("disables Gemini budget controls when settings permission is absent", async () => {
    mocks.canUpdateSettings = false;
    const container = document.createElement("div");
    const root = createRoot(container);
    const registry = AtomRegistry.make();

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <GeminiProviderSettings
            environment={makeTarget()}
            providers={[makeGeminiProvider(makeBudget())]}
          />
        </RegistryContext.Provider>,
      );
    });

    expect(container.textContent).toContain("$0 cap blocks Gemini API generation until increased.");
    const saveButton = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Save Gemini API budget']",
    )!;
    expect(saveButton.disabled).toBe(true);
    await act(async () => {
      saveButton.click();
    });
    expect(mocks.updateSettings).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });

  it("adds a disabled Gemini API account by default and supports test access and remove", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const registry = AtomRegistry.make();
    const target = makeTarget({ providerInstances: {} });

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <AddGeminiAccount environment={target} />
        </RegistryContext.Provider>,
      );
    });

    await act(async () => {
      container.querySelector("button")!.click();
    });
    const addSubmit = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Add Gemini API account']",
    )!;
    await act(async () => {
      addSubmit.click();
    });

    expect(mocks.mutateProviderInstance).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "create",
          instanceId: ProviderInstanceId.make("gemini"),
          instance: {
            driver: ProviderDriverKind.make("gemini"),
            enabled: true,
            displayName: "Gemini API",
            config: { enabled: true, authMode: "api-key" },
          },
        },
      },
    });

    const provider = makeGeminiProvider(makeBudget());
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <GeminiAccount environment={makeTarget()} provider={provider} divider={false} />
        </RegistryContext.Provider>,
      );
    });

    expect(container.textContent).toContain("gemini-3.1-flash-lite, gemini-3.5-flash");
    const testButton = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Test access for Gemini API']",
    )!;
    await act(async () => {
      testButton.click();
    });
    expect(mocks.refreshProviders).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { instanceId: ProviderInstanceId.make("gemini") },
    });

    const removeButton = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Remove Gemini API']",
    )!;
    await act(async () => {
      removeButton.click();
    });
    expect(mocks.dialogAlerts).toHaveLength(1);
    const confirmRemove = mocks.dialogAlerts[0]?.buttons.find((button) => button.text === "Remove");
    await act(async () => {
      confirmRemove?.onPress?.();
    });
    expect(mocks.mutateProviderInstance).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "remove",
          instanceId: ProviderInstanceId.make("gemini"),
        },
      },
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("disables the outer toggle while editing and does not re-enable after concurrent disable", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const registry = AtomRegistry.make();
    const geminiId = ProviderInstanceId.make("gemini");
    const enabledTarget = makeTarget({
      providerInstances: {
        [geminiId]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          displayName: "Gemini Work",
          config: { enabled: true, gcpProjectId: "my-gcp-project" },
        },
      },
    });
    const enabledProvider = makeGeminiProvider(makeBudget(), {
      displayName: "Gemini Work",
      enabled: true,
    });

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <GeminiAccount environment={enabledTarget} provider={enabledProvider} divider={false} />
        </RegistryContext.Provider>,
      );
    });

    const editButton = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Edit Gemini Work']",
    )!;
    await act(async () => {
      editButton.click();
    });

    const outerToggle = container.querySelector<HTMLInputElement>(
      "input[aria-label='Enable Gemini Work']",
    )!;
    expect(outerToggle.disabled).toBe(true);

    const disabledTarget = makeTarget({
      providerInstances: {
        [geminiId]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: false,
          displayName: "Gemini Work",
          config: { enabled: false, gcpProjectId: "my-gcp-project" },
        },
      },
    });
    const disabledProvider = makeGeminiProvider(makeBudget(), {
      displayName: "Gemini Work",
      enabled: false,
    });

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <GeminiAccount environment={disabledTarget} provider={disabledProvider} divider={false} />
        </RegistryContext.Provider>,
      );
    });

    const projectInput = container.querySelector<HTMLInputElement>(
      "input[aria-label='Google Cloud project ID']",
    )!;
    const setNativeValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    await act(async () => {
      setNativeValue.call(projectInput, "updated-gcp-project");
      projectInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const saveButton = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Save Gemini API account']",
    )!;
    await act(async () => {
      saveButton.click();
    });

    expect(mocks.mutateProviderInstance).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: geminiId,
          instance: {
            driver: ProviderDriverKind.make("gemini"),
            enabled: false,
            displayName: "Gemini Work",
            config: { enabled: false, authMode: "adc", gcpProjectId: "updated-gcp-project" },
          },
        },
      },
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("rejects editing a matching instance now owned by OpenAI without writing", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const registry = AtomRegistry.make();
    const geminiId = ProviderInstanceId.make("gemini");
    const openAiOwnedTarget = makeTarget({
      providerInstances: {
        [geminiId]: {
          driver: ProviderDriverKind.make("openai"),
          enabled: true,
          displayName: "OpenAI API",
          config: { enabled: true, organizationId: "org-999" },
        },
      },
    });
    const provider = makeGeminiProvider(makeBudget(), {
      instanceId: geminiId,
      displayName: "Gemini Work",
      enabled: true,
    });

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <GeminiAccount environment={openAiOwnedTarget} provider={provider} divider={false} />
        </RegistryContext.Provider>,
      );
    });

    const outerToggle = container.querySelector<HTMLInputElement>(
      "input[aria-label='Enable Gemini Work']",
    )!;
    await act(async () => {
      outerToggle.click();
    });
    expect(mocks.mutateProviderInstance).not.toHaveBeenCalled();
    expect(container.querySelector("[role='alert']")?.textContent).toBeTruthy();

    const editButton = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Edit Gemini Work']",
    )!;
    await act(async () => {
      editButton.click();
    });

    const saveButton = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Save Gemini API account']",
    )!;
    await act(async () => {
      saveButton.click();
    });

    expect(mocks.mutateProviderInstance).not.toHaveBeenCalled();
    expect(container.querySelector("[role='alert']")?.textContent).toBeTruthy();

    await act(async () => {
      root.unmount();
    });
  });

  it("clears verification feedback on project/instance/environment/enabled changes and ignores obsolete pending refreshes", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const registry = AtomRegistry.make();
    const geminiId = ProviderInstanceId.make("gemini");
    const geminiId2 = ProviderInstanceId.make("gemini_backup");
    const envId2 = EnvironmentId.make("env-mobile-gemini-2");
    const targetA = makeTarget();
    const providerA = makeGeminiProvider(makeBudget(), { displayName: "Gemini Work" });
    mocks.refreshProviders.mockResolvedValue({
      _tag: "Success",
      value: { providers: [providerA] },
    });

    const renderAccount = async (target: SettingsTarget, provider: ServerProvider) => {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <GeminiAccount environment={target} provider={provider} divider={false} />
          </RegistryContext.Provider>,
        );
      });
    };

    const verifiedFeedbackCount = () =>
      Array.from(container.querySelectorAll("span")).filter((node) =>
        node.textContent?.includes("Verified on "),
      ).length;

    await renderAccount(targetA, providerA);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='Test access for Gemini Work']")!
        .click();
    });
    expect(verifiedFeedbackCount()).toBe(2);

    const targetOtherProject = makeTarget({
      providerInstances: {
        [geminiId]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          displayName: "Gemini Work",
          config: { enabled: true, gcpProjectId: "other-gcp-project" },
        },
      },
    });
    const providerOtherProject = makeGeminiProvider(makeBudget(), {
      displayName: "Gemini Work",
      auth: { ...providerA.auth, workspaceId: "other-gcp-project" },
    });
    await renderAccount(targetOtherProject, providerOtherProject);
    expect(verifiedFeedbackCount()).toBe(1);

    mocks.refreshProviders.mockResolvedValue({
      _tag: "Success",
      value: { providers: [providerOtherProject] },
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='Test access for Gemini Work']")!
        .click();
    });
    expect(verifiedFeedbackCount()).toBe(2);

    await renderAccount(
      targetOtherProject,
      makeGeminiProvider(makeBudget(), {
        displayName: "Gemini Work",
        enabled: false,
        auth: { ...providerA.auth, workspaceId: "other-gcp-project" },
      }),
    );
    expect(verifiedFeedbackCount()).toBe(0);

    await renderAccount(targetOtherProject, providerOtherProject);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='Test access for Gemini Work']")!
        .click();
    });
    expect(verifiedFeedbackCount()).toBe(2);

    const targetInstance2 = makeTarget({
      providerInstances: {
        [geminiId2]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          displayName: "Gemini Work",
          config: { enabled: true, gcpProjectId: "other-gcp-project" },
        },
      },
    });
    const providerInstance2 = makeGeminiProvider(makeBudget(), {
      instanceId: geminiId2,
      displayName: "Gemini Work",
      auth: { ...providerA.auth, workspaceId: "other-gcp-project" },
    });
    await renderAccount(targetInstance2, providerInstance2);
    expect(verifiedFeedbackCount()).toBe(1);

    mocks.refreshProviders.mockResolvedValue({
      _tag: "Success",
      value: { providers: [providerInstance2] },
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='Test access for Gemini Work']")!
        .click();
    });
    expect(verifiedFeedbackCount()).toBe(2);

    const targetEnv2: SettingsTarget = {
      ...targetInstance2,
      environmentId: envId2,
      label: "Linux Server",
    };
    await renderAccount(targetEnv2, providerInstance2);
    expect(verifiedFeedbackCount()).toBe(1);

    let resolvePendingRefresh!: (value: {
      readonly _tag: "Success";
      readonly value: { readonly providers: ReadonlyArray<ServerProvider> };
    }) => void;
    mocks.refreshProviders.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePendingRefresh = resolve;
        }),
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='Test access for Gemini Work']")!
        .click();
    });
    await renderAccount(
      targetEnv2,
      makeGeminiProvider(makeBudget(), {
        instanceId: geminiId2,
        displayName: "Gemini Work",
        enabled: false,
        auth: { ...providerA.auth, workspaceId: "other-gcp-project" },
      }),
    );

    await act(async () => {
      resolvePendingRefresh({
        _tag: "Success",
        value: { providers: [providerInstance2] },
      });
      await Promise.resolve();
    });
    expect(verifiedFeedbackCount()).toBe(0);

    await act(async () => {
      root.unmount();
    });
  });

  it("suppresses stale verified status and models across separate settings/provider updates, pending edits, and stale refreshes", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const registry = AtomRegistry.make();
    const geminiId = ProviderInstanceId.make("gemini");
    const projectA = "my-gcp-project";
    const projectB = "other-gcp-project";

    const makeTargetFor = (
      instance: SettingsTarget["serverConfig"]["settings"]["providerInstances"][ProviderInstanceId],
    ) =>
      makeTarget({
        providerInstances: {
          [geminiId]: instance,
        },
      });

    const targetA = makeTargetFor({
      driver: ProviderDriverKind.make("gemini"),
      enabled: true,
      displayName: "Gemini Work",
      config: { enabled: true, gcpProjectId: projectA },
    });
    const targetB = makeTargetFor({
      driver: ProviderDriverKind.make("gemini"),
      enabled: true,
      displayName: "Gemini Work",
      config: { enabled: true, gcpProjectId: projectB },
    });
    const providerA = makeGeminiProvider(makeBudget(), {
      displayName: "Gemini Work",
      auth: {
        status: "authenticated",
        type: "adc",
        label: `Vertex AI (${projectA})`,
        workspaceId: projectA,
        canLogout: false,
      },
      models: [
        {
          slug: "gemini-3.1-flash-lite",
          name: "Gemini 3.1 Flash-Lite",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const providerB = makeGeminiProvider(makeBudget(), {
      displayName: "Gemini Work",
      auth: {
        status: "authenticated",
        type: "adc",
        label: `Vertex AI (${projectB})`,
        workspaceId: projectB,
        canLogout: false,
      },
      models: [
        {
          slug: "gemini-3.5-pro",
          name: "Gemini 3.5 Pro",
          isCustom: false,
          capabilities: null,
        },
      ],
    });

    const renderAccount = async (target: SettingsTarget, provider: ServerProvider) => {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <GeminiAccount environment={target} provider={provider} divider={false} />
          </RegistryContext.Provider>,
        );
      });
    };

    await renderAccount(targetA, providerA);
    expect(container.textContent).toContain(
      `Verified on Mac Studio for project ${projectA} (1 model).`,
    );
    expect(container.textContent).toContain("gemini-3.1-flash-lite");

    // Direction 1: settings B arrives while provider snapshot is still stale A.
    await renderAccount(targetB, providerA);
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(container.textContent).toContain(`Project: ${projectB} · Global Vertex AI`);
    expect(container.textContent).toContain("Verifying global Vertex AI access");

    // Stale refresh returning provider A must not publish verified feedback for B.
    mocks.refreshProviders.mockResolvedValue({
      _tag: "Success",
      value: { providers: [providerA] },
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='Test access for Gemini Work']")!
        .click();
    });
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.querySelector("[role='alert']")?.textContent).toBeTruthy();

    // Fresh provider B arrives separately -> verified for B with B's models only, stale alert cleared.
    await renderAccount(targetB, providerB);
    expect(container.textContent).toContain(
      `Verified on Mac Studio for project ${projectB} (1 model).`,
    );
    expect(container.textContent).toContain("gemini-3.5-pro");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(container.querySelector("[role='alert']")).toBeNull();

    // Verify Test access publishes status for B, then Direction 2 (provider A arriving before settings A) clears it.
    mocks.refreshProviders.mockResolvedValue({
      _tag: "Success",
      value: { providers: [providerB] },
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='Test access for Gemini Work']")!
        .click();
    });
    expect(
      Array.from(container.querySelectorAll("span")).filter((node) =>
        node.textContent?.includes("Verified on "),
      ),
    ).toHaveLength(2);

    // Direction 2: provider A arrives BEFORE settings switch back to A.
    await renderAccount(targetB, providerA);
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");

    // Settings A arrives separately -> matches provider A.
    await renderAccount(targetA, providerA);
    expect(container.textContent).toContain(
      `Verified on Mac Studio for project ${projectA} (1 model).`,
    );
    expect(container.textContent).toContain("gemini-3.1-flash-lite");

    // Pending edit in form (clearing project before saving) suppresses stale verified state/models.
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button[aria-label='Edit Gemini Work']")!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button[aria-label='Clear project']")!.click();
    });
    expect(container.textContent).toContain("Set a Google Cloud project ID");
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button[aria-label='Cancel']")!.click();
    });
    expect(container.textContent).toContain(
      `Verified on Mac Studio for project ${projectA} (1 model).`,
    );

    // Cleared config in settings while provider A is still stale authenticated -> missing_project, no models.
    await renderAccount(
      makeTargetFor({
        driver: ProviderDriverKind.make("gemini"),
        enabled: true,
        displayName: "Gemini Work",
        config: { enabled: true },
      }),
      providerA,
    );
    expect(container.textContent).toContain("Set a Google Cloud project ID");
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(container.textContent).not.toContain(`Project: ${projectA}`);

    // Disabled config in settings while provider A is still stale enabled -> disabled, no models.
    await renderAccount(
      makeTargetFor({
        driver: ProviderDriverKind.make("gemini"),
        enabled: false,
        displayName: "Gemini Work",
        config: { enabled: false, gcpProjectId: projectA },
      }),
      providerA,
    );
    expect(container.textContent).toContain("Disabled.");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(
      container.querySelector<HTMLButtonElement>(
        "button[aria-label='Test access for Gemini Work']",
      )!.disabled,
    ).toBe(true);

    // Non-Gemini driver owning instance in settings -> error, no verified models or project.
    await renderAccount(
      makeTargetFor({
        driver: ProviderDriverKind.make("openai"),
        enabled: true,
        displayName: "OpenAI API",
        config: { enabled: true, organizationId: "org-123" },
      }),
      providerA,
    );
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(container.textContent).not.toContain(`Project: ${projectA}`);

    await act(async () => {
      root.unmount();
    });
  });

  it("never lets an unsaved draft A establish verification or retain stale feedback when persisted instance changes to B, clears, disables, or is removed", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const registry = AtomRegistry.make();
    const geminiId = ProviderInstanceId.make("gemini");
    const projectA = "my-gcp-project";
    const projectB = "other-gcp-project";

    const setNativeValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    const makeTargetFor = (
      providerInstances: SettingsTarget["serverConfig"]["settings"]["providerInstances"],
    ) => makeTarget({ providerInstances });

    const targetA = makeTargetFor({
      [geminiId]: {
        driver: ProviderDriverKind.make("gemini"),
        enabled: true,
        displayName: "Gemini Work",
        config: { enabled: true, gcpProjectId: projectA },
      },
    });
    const targetB = makeTargetFor({
      [geminiId]: {
        driver: ProviderDriverKind.make("gemini"),
        enabled: true,
        displayName: "Gemini Work",
        config: { enabled: true, gcpProjectId: projectB },
      },
    });
    const targetCleared = makeTargetFor({
      [geminiId]: {
        driver: ProviderDriverKind.make("gemini"),
        enabled: true,
        displayName: "Gemini Work",
        config: { enabled: true },
      },
    });
    const targetDisabled = makeTargetFor({
      [geminiId]: {
        driver: ProviderDriverKind.make("gemini"),
        enabled: false,
        displayName: "Gemini Work",
        config: { enabled: false, gcpProjectId: projectA },
      },
    });
    const targetRemoved = makeTargetFor({});

    const providerA = makeGeminiProvider(makeBudget(), {
      displayName: "Gemini Work",
      auth: {
        status: "authenticated",
        type: "adc",
        label: `Vertex AI (${projectA})`,
        workspaceId: projectA,
        canLogout: false,
      },
      models: [
        {
          slug: "gemini-3.1-flash-lite",
          name: "Gemini 3.1 Flash-Lite",
          isCustom: false,
          capabilities: null,
        },
      ],
    });

    const renderAccount = async (target: SettingsTarget, provider: ServerProvider) => {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <GeminiAccount environment={target} provider={provider} divider={false} />
          </RegistryContext.Provider>,
        );
      });
    };

    const verifiedCount = () =>
      Array.from(container.querySelectorAll("span")).filter((node) =>
        node.textContent?.includes("Verified on Mac Studio"),
      ).length;

    // 1. Start verified on A, publish Test access feedback, and also start an in-flight refresh.
    mocks.refreshProviders.mockResolvedValueOnce({
      _tag: "Success",
      value: { providers: [providerA] },
    });
    await renderAccount(targetA, providerA);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='Test access for Gemini Work']")!
        .click();
    });
    expect(verifiedCount()).toBe(2);

    let resolveInFlightRefresh!: (value: {
      readonly _tag: "Success";
      readonly value: { readonly providers: ReadonlyArray<ServerProvider> };
    }) => void;
    mocks.refreshProviders.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlightRefresh = resolve;
        }),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='Test access for Gemini Work']")!
        .click();
    });

    // Open edit form and produce an unsaved draft matching A (project A, enabled true).
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button[aria-label='Edit Gemini Work']")!.click();
    });
    const projectInput = container.querySelector<HTMLInputElement>(
      "input[aria-label='Google Cloud project ID']",
    )!;
    const enableSwitch = container.querySelector<HTMLInputElement>(
      "input[aria-label='Enable Gemini API']",
    )!;
    await act(async () => {
      setNativeValue.call(projectInput, "temp-project-id");
      projectInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");

    // Draft matching current persisted A preserves valid verified state.
    await act(async () => {
      setNativeValue.call(projectInput, projectA);
      projectInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      enableSwitch.click();
    });
    expect(container.textContent).toContain("Disabled.");
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    await act(async () => {
      enableSwitch.click();
    });
    expect(container.textContent).toContain(
      `Verified on Mac Studio for project ${projectA} (1 model).`,
    );
    expect(container.textContent).toContain("gemini-3.1-flash-lite");

    // 2. Persisted changes to B while unsaved draft is A and provider is stale A -> no verification or A models.
    await renderAccount(targetB, providerA);
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(container.textContent).toContain(`Project: ${projectB} · Global Vertex AI`);
    expect(container.textContent).toContain("Verifying global Vertex AI access");

    // Settling the earlier in-flight refresh for A must not resurrect stale feedback.
    await act(async () => {
      resolveInFlightRefresh({ _tag: "Success", value: { providers: [providerA] } });
      await Promise.resolve();
    });
    expect(verifiedCount()).toBe(0);

    // 3. Persisted clears project while unsaved draft is A and provider is stale A -> missing_project, no A models.
    await renderAccount(targetCleared, providerA);
    expect(container.textContent).toContain("Set a Google Cloud project ID");
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(container.textContent).not.toContain(`Project: ${projectA}`);

    // 4. Persisted disables while unsaved draft is A (enabled true) and provider is stale A -> disabled, no A models.
    await renderAccount(targetDisabled, providerA);
    expect(container.textContent).toContain("Disabled.");
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");

    // 5. Persisted removes instance while unsaved draft is A (enabled true) and provider is stale A -> disabled, no A models.
    await renderAccount(targetRemoved, providerA);
    expect(container.textContent).toContain("Disabled.");
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(container.textContent).not.toContain(`Project: ${projectA}`);

    // 6. Returning to persisted A restores current status only, not stale Test access feedback.
    await renderAccount(targetA, providerA);
    expect(verifiedCount()).toBe(1);
    expect(container.textContent).toContain("gemini-3.1-flash-lite");

    // 7. Starting from persisted B + stale provider A, typing unsaved draft A must not verify A.
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button[aria-label='Cancel']")!.click();
    });
    await renderAccount(targetB, providerA);
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button[aria-label='Edit Gemini Work']")!.click();
    });
    const projectInputB = container.querySelector<HTMLInputElement>(
      "input[aria-label='Google Cloud project ID']",
    )!;
    await act(async () => {
      setNativeValue.call(projectInputB, projectA);
      projectInputB.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).not.toContain("Verified on Mac Studio");
    expect(container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(container.textContent).toContain(`Project: ${projectB} · Global Vertex AI`);

    await act(async () => {
      root.unmount();
    });
  });
});
