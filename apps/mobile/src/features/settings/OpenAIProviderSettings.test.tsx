// oxlint-disable-next-line eccode/no-dom-test-environment -- apps/mobile/vite.config.ts reactTests is outside assigned scope
// @vitest-environment jsdom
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
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { RegistryContext } from "@effect/atom-react";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-budget");

const mocks = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  canUpdateSettings: true,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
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
    onValueChange,
    value,
  }: {
    accessibilityLabel: string;
    onValueChange: (checked: boolean) => void;
    value: boolean;
  }) => (
    <input
      type="checkbox"
      aria-label={accessibilityLabel}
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

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: {
      permissionAtom: () => Atom.make(mocks.canUpdateSettings),
    },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.updateSettings,
}));

import { OpenAIProviderSettings } from "./OpenAIProviderSettings";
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
    maxConcurrentRequests: 2,
    maxOutputTokens: 4_096,
    unresolvedRequestCount: 0,
    blockedByZeroCap: true,
    isLocalEstimateOnly: true,
    ...overrides,
  };
}

function makeTarget(): SettingsTarget {
  return {
    environmentId: ENV_ID,
    label: "Mac Studio",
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
      managedPolicy: null,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        openaiApiBudget: {
          monthlySpendLimitMicroUsd: 0,
          billingPeriodAnchorDay: 1,
          maxConcurrentRequests: 2,
          maxOutputTokens: 4_096,
        },
      },
    },
  } as unknown as SettingsTarget;
}

function makeProvider(id: string, budget: ServerProviderLocalBudgetSnapshot): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("openai"),
    displayName: id,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", canLogout: true },
    checkedAt: "2026-12-15T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: "2026-12-15T12:00:00.000Z", windows: [], localBudget: budget },
  };
}

beforeEach(() => {
  mocks.updateSettings.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.canUpdateSettings = true;
});

describe("mobile OpenAIProviderSettings", () => {
  it("renders one shared environment budget across two OpenAI accounts and saves budget updates", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const registry = AtomRegistry.make();
    const budget = makeBudget({
      monthlySpendLimitMicroUsd: 10_000_000,
      settledSpendMicroUsd: 11_000_000,
      activeReservedMicroUsd: 500_000,
      unresolvedHoldMicroUsd: 250_000,
      totalCommittedMicroUsd: 11_750_000,
      remainingMicroUsd: 0,
      blockedByZeroCap: false,
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <OpenAIProviderSettings
            environment={makeTarget()}
            providers={[makeProvider("openai_a", budget), makeProvider("openai_b", budget)]}
          />
        </RegistryContext.Provider>,
      );
    });

    expect(container.querySelectorAll("[data-testid='openai-local-budget']")).toHaveLength(1);
    expect(container.textContent).toContain("Over cap by $1.75");
    expect(container.textContent).toContain("$11.00");
    expect(container.textContent).toContain("UTC");

    const saveBtn = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Save OpenAI API budget']",
    )!;
    await act(async () => saveBtn.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          openaiApiBudget: {
            monthlySpendLimitMicroUsd: 0,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 2,
            maxOutputTokens: 4_096,
          },
        },
      },
    });

    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  });
});
