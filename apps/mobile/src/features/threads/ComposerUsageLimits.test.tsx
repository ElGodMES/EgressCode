import {
  EnvironmentId,
  officialAcpRegistryIconUrlForAgentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UsageLimitSourceSnapshots,
  type UsageLimitsReport,
  UsageLimitSourceId,
} from "@egresscode/contracts";
import {
  collectProviderUsageLimits,
  DEVIN_RATE_LIMIT_WINDOW_ID,
} from "@egresscode/shared/usageLimits";
import { Atom, AtomRegistry } from "effect/reactivity";
import { RegistryContext } from "@effect/atom-react";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import mobDe from "../../i18n/translations/de.json";
import mobEn from "../../i18n/translations/en.json";
import mobEs from "../../i18n/translations/es.json";
import mobFr from "../../i18n/translations/fr.json";
import mobJa from "../../i18n/translations/ja.json";
import mobKo from "../../i18n/translations/ko.json";
import mobPtBR from "../../i18n/translations/pt-BR.json";
import mobRu from "../../i18n/translations/ru.json";
import mobSv from "../../i18n/translations/sv.json";
import mobZh from "../../i18n/translations/zh.json";

const { presentationsAtom, refreshFailuresAtom, navigateMock } = vi.hoisted(() => ({
  presentationsAtom: {} as {
    current?: ReturnType<typeof Atom.make<ReadonlyMap<EnvironmentId, unknown>>>;
  },
  refreshFailuresAtom: {} as {
    current?: ReturnType<typeof Atom.make<readonly EnvironmentId[]>>;
  },
  navigateMock: vi.fn(),
}));
presentationsAtom.current = Atom.make<ReadonlyMap<EnvironmentId, unknown>>(new Map());
refreshFailuresAtom.current = Atom.make<readonly EnvironmentId[]>([]);

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: navigateMock }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("react-native-svg", () => ({
  Defs: () => null,
  Path: () => null,
  Pattern: () => null,
  Rect: () => null,
  Svg: () => null,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: (props: { provider?: string | null; iconUrl?: string | null }) => (
    <span
      data-testid="provider-icon"
      data-provider={props.provider ?? ""}
      data-icon-url={props.iconUrl ?? ""}
    />
  ),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    get presentationsWithProvidersAtom() {
      return presentationsAtom.current!;
    },
    get presentationsAtom() {
      return presentationsAtom.current!;
    },
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { consumeResetCredit: {} },
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../usage/usageLimitsRefresh", () => ({
  environmentIdsKey: (ids: Iterable<EnvironmentId>) => [...ids].sort().join(","),
  limitsAutoRefreshSetAtom: () => Atom.make(undefined),
  limitsRefreshFailuresAtom: () => refreshFailuresAtom.current!,
  refreshEnvironmentLimits: vi.fn(async () => undefined),
}));

import { ComposerUsageLimits } from "./ComposerUsageLimits";
import { UsageLimitAccountScreen, UsageLimitsSection } from "../usage/UsageLimitsPooled";
import { useRefreshLimits } from "../usage/UsageLimitsSection";

const checkedAt = "2026-10-25T16:00:00.000Z";
const devinIconUrl = officialAcpRegistryIconUrlForAgentId("devin");
const DEVIN_DAILY_WINDOW_ID = "devin-daily";
const DEVIN_WEEKLY_WINDOW_ID = "devin-weekly";
const dailyResetsAt = "2026-10-25T20:00:00.000Z";
const weeklyResetsAt = "2026-10-28T16:00:00.000Z";
const rateLimitResetsAt = "2026-10-25T16:10:00.000Z";
const expiredResetsAt = "2026-10-25T15:50:00.000Z";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

function renderIntoDiv(element: ReactNode): {
  container: HTMLDivElement;
  rerender: (next: ReactNode) => void;
  unmount: () => void;
} {
  const container = document.createElement("div");
  const root = createRoot(container);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    act(() => {
      root.render(element);
    });
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
  return {
    container,
    rerender: (next: ReactNode) => {
      const prev = globalThis.IS_REACT_ACT_ENVIRONMENT;
      globalThis.IS_REACT_ACT_ENVIRONMENT = true;
      try {
        act(() => {
          root.render(next);
        });
      } finally {
        globalThis.IS_REACT_ACT_ENVIRONMENT = prev;
      }
    },
    unmount: () => {
      const prev = globalThis.IS_REACT_ACT_ENVIRONMENT;
      globalThis.IS_REACT_ACT_ENVIRONMENT = true;
      try {
        act(() => {
          root.unmount();
        });
      } finally {
        globalThis.IS_REACT_ACT_ENVIRONMENT = prev;
      }
    },
  };
}

function runAct(fn: () => void) {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    act(fn);
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

describe("mobile Devin usage limits views", () => {
  it("renders real daily and weekly plan limits, distinct resets, expires cached stops without changing report createdAt, and separates scoped operational status in ComposerUsageLimits", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const report: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: "acpRegistry_local_devin",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin Local [acpRegistry_local_devin]",
          instanceId: ProviderInstanceId.make("acpRegistry_local_devin"),
          displayName: "Devin Local",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 20,
                resetsAt: dailyResetsAt,
                windowDurationMins: 24 * 60,
              },
              {
                id: DEVIN_WEEKLY_WINDOW_ID,
                kind: "weekly",
                label: "Weekly",
                usedPercent: 60,
                resetsAt: weeklyResetsAt,
                windowDurationMins: 7 * 24 * 60,
              },
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: rateLimitResetsAt,
                modelIds: ["swe-2"],
              },
            ],
          },
        },
      ],
      notices: [],
    };
    const { container, unmount } = renderIntoDiv(
      <ComposerUsageLimits
        report={report}
        environmentId={EnvironmentId.make("desk")}
        maxHeight={300}
        onClose={() => {}}
      />,
    );
    try {
      expect(container.textContent).toContain("Devin");
      expect(container.textContent).toContain("Devin Local");
      expect(container.textContent).not.toContain("ACP Registry");
      expect(container.textContent).toContain("Daily");
      expect(container.textContent).toContain("80% left");
      expect(container.textContent).toContain("resets in 4h 0m");
      expect(container.textContent).toContain("Weekly");
      expect(container.textContent).toContain("40% left");
      expect(container.textContent).toContain("resets in 3d 0h");
      expect(container.textContent).toContain("Rate limit");
      expect(container.textContent).toContain(
        "Requests for swe-2 are blocked until the limit resets.",
      );
      expect(container.textContent).toContain("resets in 10m");
      expect(container.textContent).not.toMatch(/\b0% left/);
      expect(container.textContent).not.toContain("Use reset");
      const icon = container.querySelector('[data-testid="provider-icon"]');
      expect(icon?.getAttribute("data-provider")).toBe("acpRegistry");
      expect(icon?.getAttribute("data-icon-url")).toBe(devinIconUrl);

      // Cached report stop expires at deadline without modifying report.createdAt.
      runAct(() => {
        vi.advanceTimersByTime(10 * 60_000);
      });
      expect(container.textContent).not.toContain(
        "Requests for swe-2 are blocked until the limit resets.",
      );
      expect(container.textContent).toContain("80% left");
      expect(container.textContent).toContain("40% left");
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("preserves genuine 0% remaining, weekly-only readings, missing-reset stops, unavailable quota, probe errors, and ignores expired or future legacy zero stops in ComposerUsageLimits", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const zeroAndUnavailableReport: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: "devin_zero",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin [acpRegistry_devin]",
          instanceId: ProviderInstanceId.make("acpRegistry_devin"),
          displayName: "Devin",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_WEEKLY_WINDOW_ID,
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: weeklyResetsAt,
              },
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: expiredResetsAt,
              },
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 0,
                resetsAt: rateLimitResetsAt,
              },
            ],
          },
        },
        {
          id: "devin_no_plan",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin Team [acpRegistry_team]",
          instanceId: ProviderInstanceId.make("acpRegistry_team"),
          displayName: "Devin Team",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
              },
            ],
          },
        },
        {
          id: "devin_probe_err",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin Broken [acpRegistry_broken]",
          instanceId: ProviderInstanceId.make("acpRegistry_broken"),
          displayName: "Devin Broken",
          limits: {
            checkedAt,
            windows: [],
            unavailable: { reason: "probeFailed", message: "Could not read Devin plan usage." },
          },
        },
      ],
      notices: [],
    };
    const { container, unmount } = renderIntoDiv(
      <ComposerUsageLimits
        report={zeroAndUnavailableReport}
        environmentId={EnvironmentId.make("desk")}
        maxHeight={300}
        onClose={() => {}}
      />,
    );
    try {
      expect(container.textContent).not.toContain("ACP Registry");
      expect(container.textContent).toContain("Weekly");
      expect(container.textContent).toContain("0% left");
      expect(container.textContent).toContain("resets in 3d 0h");
      expect(container.textContent).toContain("Plan quota unavailable.");
      expect(container.textContent).toContain("Requests are blocked until the limit resets.");
      expect(container.textContent).toContain("Could not read Devin plan usage.");
      expect(container.textContent).not.toContain("resets now");
      expect(container.textContent).not.toContain("Requests are not currently rate limited.");

      // Missing-deadline stop stays blocked even after time advances.
      runAct(() => {
        vi.advanceTimersByTime(15 * 60_000);
      });
      expect(container.textContent).toContain("Requests are blocked until the limit resets.");
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("renders plan-only Devin pools, mixed blocked-only per-account notices, deduplicated operational stops, and redacted linked notices in mobile UsageLimitsPooled", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const makeDevin = (
      instanceId: string,
      displayName: string,
      email: string | undefined,
      windows: NonNullable<ServerProvider["usageLimits"]>["windows"],
      unavailable?: NonNullable<ServerProvider["usageLimits"]>["unavailable"],
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: email ? { status: "authenticated", email } : { status: "unknown" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows,
        ...(unavailable ? { unavailable } : {}),
      },
    });
    const registry = AtomRegistry.make();
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "CLI Proxy",
        checkedAt,
        accounts: [
          {
            id: "devin-user@example.com.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            email: "devin-user@example.com",
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: { reason: "unsupported" },
            },
          },
          {
            id: "private-only@example.com.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_RATE_LIMIT_WINDOW_ID,
                  kind: "session",
                  label: "Rate limit",
                  usedPercent: 0,
                  resetsAt: rateLimitResetsAt,
                },
              ],
            },
          },
          {
            id: "stop-only@example.com.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_RATE_LIMIT_WINDOW_ID,
                  kind: "session",
                  label: "Rate limit",
                  usedPercent: 100,
                  resetsAt: rateLimitResetsAt,
                },
              ],
            },
          },
        ],
      },
    ];
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          EnvironmentId.make("desk"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [
                makeDevin("acpRegistry_devin", "Devin", "dev@example.com", [
                  {
                    id: DEVIN_DAILY_WINDOW_ID,
                    kind: "session",
                    label: "Daily",
                    usedPercent: 20,
                    resetsAt: dailyResetsAt,
                  },
                  {
                    id: DEVIN_WEEKLY_WINDOW_ID,
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 60,
                    resetsAt: weeklyResetsAt,
                  },
                  {
                    id: DEVIN_RATE_LIMIT_WINDOW_ID,
                    kind: "session",
                    label: "Rate limit",
                    usedPercent: 100,
                    resetsAt: rateLimitResetsAt,
                    modelIds: ["swe-2"],
                  },
                ]),
                makeDevin("acpRegistry_blocked", "Devin Blocked", "blocked@example.com", [
                  {
                    id: DEVIN_RATE_LIMIT_WINDOW_ID,
                    kind: "session",
                    label: "Rate limit",
                    usedPercent: 100,
                    resetsAt: rateLimitResetsAt,
                  },
                ]),
              ],
              usageLimitSources: sources,
            },
          },
        ],
        [
          EnvironmentId.make("laptop"),
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: {
              providers: [
                makeDevin("acpRegistry_devin_dup", "Devin", "dev@example.com", [
                  {
                    id: DEVIN_DAILY_WINDOW_ID,
                    kind: "session",
                    label: "Daily",
                    usedPercent: 20,
                    resetsAt: dailyResetsAt,
                  },
                  {
                    id: DEVIN_RATE_LIMIT_WINDOW_ID,
                    kind: "session",
                    label: "Rate limit",
                    usedPercent: 100,
                    resetsAt: rateLimitResetsAt,
                    modelIds: ["swe-2"],
                  },
                ]),
              ],
            },
          },
        ],
      ]),
    );
    const view = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={[]}
          selectedEnvironmentIds={null}
        />
      </RegistryContext.Provider>,
    );
    try {
      expect(view.container.textContent).toContain("Devin");
      expect(view.container.textContent).not.toContain("ACP Registry");
      expect(view.container.textContent).toContain("Daily");
      expect(view.container.textContent).toContain("80% left");
      expect(view.container.textContent).toContain("4h 0m");
      expect(view.container.textContent).toContain("Weekly");
      expect(view.container.textContent).toContain("40% left");
      expect(view.container.textContent).toContain("3d 0h");
      expect(
        view.container.textContent?.match(
          /Requests for swe-2 are blocked until the limit resets\./g,
        ),
      ).toHaveLength(1);
      expect(view.container.textContent).toContain("resets in 10m");
      // Mixed pool attaches Plan quota unavailable to each blocked-only account plus both disambiguated linked alerts.
      expect(view.container.textContent).toContain("Devin Blocked · Plan quota unavailable.");
      expect(view.container.textContent).toContain("SE · Plan quota unavailable.");
      expect(view.container.textContent).toContain(
        "Desk · CLI Proxy · Devin (1): Plan quota unavailable.",
      );
      expect(view.container.textContent).toContain(
        "Desk · CLI Proxy · Devin (2): Plan quota unavailable.",
      );
      expect(view.container.textContent).not.toContain("devin-user@example.com");
      expect(view.container.textContent).not.toContain("private-only@example.com");
      expect(view.container.textContent).not.toContain("stop-only@example.com");
      expect(view.container.textContent).not.toMatch(/\b0% left/);
      const icon = view.container.querySelector('[data-testid="provider-icon"]');
      expect(icon?.getAttribute("data-provider")).toBe("acpRegistry");
      expect(icon?.getAttribute("data-icon-url")).toBe(devinIconUrl);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("navigates from rendered Devin Pressable into UsageLimitAccountScreen with generic ACP first, preserves selected-environment isolation, and expires cached stops", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    navigateMock.mockReset();
    const deskId = EnvironmentId.make("desk");
    const laptopId = EnvironmentId.make("laptop");
    const genericAcp: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_custom"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      displayName: "Custom ACP",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", email: "shared@example.com" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "acp-session",
            kind: "session",
            label: "Session",
            usedPercent: 30,
            resetsAt: dailyResetsAt,
          },
        ],
      },
    };
    const devin: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_local_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin Local",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", email: "shared@example.com" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: DEVIN_DAILY_WINDOW_ID,
            kind: "session",
            label: "Daily",
            usedPercent: 20,
            resetsAt: dailyResetsAt,
          },
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: rateLimitResetsAt,
            modelIds: ["swe-2"],
          },
        ],
      },
    };
    const laptopDevin: ServerProvider = {
      ...devin,
      instanceId: ProviderInstanceId.make("acpRegistry_laptop_devin"),
      displayName: "Devin Laptop",
    };
    const registry = AtomRegistry.make();
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          deskId,
          {
            entry: { target: { label: "Desk" } },
            serverConfig: { providers: [genericAcp, devin] },
          },
        ],
        [
          laptopId,
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: { providers: [laptopDevin] },
          },
        ],
      ]),
    );
    const listView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={[]}
          selectedEnvironmentIds={new Set([deskId])}
        />
      </RegistryContext.Provider>,
    );
    let capturedParams: unknown;
    try {
      const devinButton = Array.from(listView.container.querySelectorAll("button")).find((button) =>
        /Devin Local.*80% left/i.test(button.getAttribute("aria-label") ?? ""),
      );
      expect(devinButton).toBeDefined();
      runAct(() => {
        devinButton!.click();
      });
      expect(navigateMock).toHaveBeenCalledTimes(1);
      expect(navigateMock).toHaveBeenCalledWith(
        "SettingsUsageAccount",
        expect.objectContaining({
          windowId: DEVIN_DAILY_WINDOW_ID,
          environmentIds: [deskId],
          now: Date.parse(checkedAt),
        }),
      );
      capturedParams = navigateMock.mock.calls[0]?.[1];
    } finally {
      listView.unmount();
    }

    const detailsView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitAccountScreen route={{ params: capturedParams } as never} />
      </RegistryContext.Provider>,
    );
    try {
      expect(detailsView.container.textContent).not.toContain("no longer reporting limits");
      expect(detailsView.container.textContent).toContain("Devin Local");
      expect(detailsView.container.textContent).toContain("Desk");
      expect(detailsView.container.textContent).not.toContain("Laptop");
      expect(detailsView.container.textContent).toContain("Daily");
      expect(detailsView.container.textContent).toContain("80% left");
      expect(detailsView.container.textContent).toContain("Rate limit");
      expect(detailsView.container.textContent).toContain(
        "Requests for swe-2 are blocked until the limit resets.",
      );
      const icon = detailsView.container.querySelector('[data-testid="provider-icon"]');
      expect(icon?.getAttribute("data-icon-url")).toBe(devinIconUrl);

      // Open account details expire the cached stop while route.params.now stays stable.
      runAct(() => {
        vi.advanceTimersByTime(10 * 60_000);
      });
      expect(detailsView.container.textContent).not.toContain(
        "Requests for swe-2 are blocked until the limit resets.",
      );
      expect(detailsView.container.textContent).toContain("80% left");
    } finally {
      detailsView.unmount();
      vi.useRealTimers();
    }
  });

  it("redacts email/opaque Devin labels, disambiguates linked/workspace and identical-initial notices, and suppresses stale duplicate placeholders while keeping genuine errors", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const makeDevin = (
      instanceId: string,
      displayName: string,
      email: string | undefined,
      windows: NonNullable<ServerProvider["usageLimits"]>["windows"],
      unavailable?: NonNullable<ServerProvider["usageLimits"]>["unavailable"],
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: email ? { status: "authenticated", email } : { status: "unknown" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows,
        ...(unavailable ? { unavailable } : {}),
      },
    });
    const registry = AtomRegistry.make();
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "proxy@example.com",
        checkedAt,
        accounts: [
          {
            id: "acct-secret-42.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 30,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
          {
            id: "same-linked.json",
            workspaceId: "ws-alpha",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: { reason: "unsupported" },
            },
          },
          {
            id: "same-linked.json",
            workspaceId: "ws-beta",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: { reason: "probeFailed", message: "Beta probe failed." },
            },
          },
          {
            id: "stale-sibling.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            email: "live@example.com",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_RATE_LIMIT_WINDOW_ID,
                  kind: "session",
                  label: "Rate limit",
                  usedPercent: 100,
                  resetsAt: expiredResetsAt,
                },
              ],
            },
          },
        ],
      },
    ];
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "owner@example.com" } },
            serverConfig: {
              providers: [
                makeDevin("acpRegistry_live", "Devin Live", "live@example.com", [
                  {
                    id: DEVIN_DAILY_WINDOW_ID,
                    kind: "session",
                    label: "Daily",
                    usedPercent: 20,
                    resetsAt: dailyResetsAt,
                  },
                ]),
                makeDevin("acpRegistry_alias_1", "alice@acme.com", undefined, [], {
                  reason: "unsupported",
                }),
                makeDevin("acpRegistry_alias_2", "alex@alpha.com", undefined, [], {
                  reason: "unsupported",
                }),
              ],
              usageLimitSources: sources,
            },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: {
              providers: [
                makeDevin("acpRegistry_email_single", "private@example.com", undefined, [], {
                  reason: "probeFailed",
                  message: "Could not reach Devin.",
                }),
              ],
            },
          },
        ],
      ]),
    );

    navigateMock.mockReset();
    const listView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={[]}
          selectedEnvironmentIds={null}
        />
      </RegistryContext.Provider>,
    );
    let opaqueParams: unknown;
    try {
      const text = listView.container.textContent ?? "";
      expect(text).not.toContain("acct-secret-42");
      expect(text).not.toContain("owner@example.com");
      expect(text).not.toContain("proxy@example.com");
      expect(text).not.toContain("alice@acme.com");
      expect(text).not.toContain("alex@alpha.com");
      expect(text).not.toContain("private@example.com");
      expect(text).not.toContain("live@example.com");
      expect(text).toContain("OE · AA (1): Plan quota unavailable.");
      expect(text).toContain("OE · AA (2): Plan quota unavailable.");
      expect(text).toContain("Laptop · PE: Could not reach Devin.");
      expect(text).toContain("OE · PE · Devin (1): Plan quota unavailable.");
      expect(text).toContain("OE · PE · Devin (2): Beta probe failed.");
      // Stale sibling beside live@example.com produces no third linked Plan quota unavailable warning.
      expect(text).not.toContain("OE · PE · Devin (3)");

      const opaqueButton = Array.from(listView.container.querySelectorAll("button")).find(
        (button) => /Devin.*70% left/i.test(button.getAttribute("aria-label") ?? ""),
      );
      expect(opaqueButton).toBeDefined();
      expect(opaqueButton?.getAttribute("aria-label")).not.toContain("acct-secret-42");
      runAct(() => {
        opaqueButton!.click();
      });
      opaqueParams = navigateMock.mock.calls[0]?.[1];
    } finally {
      listView.unmount();
    }

    const detailsView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitAccountScreen route={{ params: opaqueParams } as never} />
      </RegistryContext.Provider>,
    );
    try {
      const text = detailsView.container.textContent ?? "";
      expect(text).toContain("Devin");
      expect(text).toContain("70% left");
      expect(text).toContain("OE · PE");
      expect(text).not.toContain("acct-secret-42");
      expect(text).not.toContain("owner@example.com");
      expect(text).not.toContain("proxy@example.com");
    } finally {
      detailsView.unmount();
    }

    // ComposerUsageLimits omits opaque linked stems & unnamed managed instanceId while preserving email redaction toggle.
    const composerReport: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: "hub:acct-secret-42.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · acct-secret-42",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 25,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
        {
          id: "acpRegistry_opaque_99",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin [acpRegistry_opaque_99]",
          instanceId: ProviderInstanceId.make("acpRegistry_opaque_99"),
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_WEEKLY_WINDOW_ID,
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: weeklyResetsAt,
              },
            ],
          },
        },
        {
          id: "acpRegistry_email_alias",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "private@example.com [acpRegistry_email_alias]",
          instanceId: ProviderInstanceId.make("acpRegistry_email_alias"),
          displayName: "private@example.com",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 50,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
      ],
      notices: [],
    };
    const composerView = renderIntoDiv(
      <ComposerUsageLimits
        report={composerReport}
        environmentId={EnvironmentId.make("desk")}
        maxHeight={300}
        onClose={() => {}}
      />,
    );
    try {
      const text = composerView.container.textContent ?? "";
      expect(text).toContain("CLI Proxy");
      expect(text).not.toContain("acct-secret-42");
      expect(text).not.toContain("acpRegistry_opaque_99");
      expect(text).not.toContain("private@example.com");
      expect(text).toContain("••••••@••••••");
      expect(text).toContain("0% left");
    } finally {
      composerView.unmount();
      vi.useRealTimers();
    }
  });

  it("suppresses invalid and 30-second expired Devin plan resets across snapshot refreshes without minute ticks in composer, pooled, and open account details", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const soonResetsAt = new Date(Date.parse(checkedAt) + 30_000).toISOString();
    const deskId = EnvironmentId.make("desk");

    const buildReport = (): UsageLimitsReport => ({
      createdAt: checkedAt,
      accounts: [
        {
          id: "acpRegistry_devin",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin [acpRegistry_devin]",
          instanceId: ProviderInstanceId.make("acpRegistry_devin"),
          displayName: "Devin",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 100,
                resetsAt: soonResetsAt,
                windowDurationMins: 24 * 60,
              },
              {
                id: DEVIN_WEEKLY_WINDOW_ID,
                kind: "weekly",
                label: "Weekly",
                usedPercent: 40,
                resetsAt: weeklyResetsAt,
                windowDurationMins: 7 * 24 * 60,
              },
            ],
          },
        },
      ],
      notices: [],
    });

    const container = document.createElement("div");
    const root = createRoot(container);
    const renderComposer = (report: UsageLimitsReport) =>
      runAct(() => {
        root.render(
          <ComposerUsageLimits
            report={report}
            environmentId={deskId}
            maxHeight={300}
            onClose={() => {}}
          />,
        );
      });

    try {
      renderComposer(buildReport());
      expect(container.textContent).toContain("0% left");
      expect(container.textContent).toContain("Resets momentarily");
      expect(container.textContent).toContain("resets in 3d 0h");

      // Snapshot refresh with newly allocated windows at +15s (before 30s deadline).
      runAct(() => {
        vi.advanceTimersByTime(15_000);
      });
      renderComposer(buildReport());
      expect(container.textContent).toContain("Resets momentarily");

      // Cross 30s deadline without a minute tick: suppresses reset/pace while preserving 0% and weekly reset.
      runAct(() => {
        vi.advanceTimersByTime(15_000);
      });
      expect(container.textContent).toContain("0% left");
      expect(container.textContent).not.toContain("Resets momentarily");
      expect(container.textContent).not.toContain("resets now");
      expect(container.textContent).toContain("resets in 2d 23h");

      // Post-expiry snapshot refresh with newly allocated stale windows stays suppressed.
      runAct(() => {
        vi.advanceTimersByTime(5_000);
      });
      renderComposer(buildReport());
      expect(container.textContent).toContain("0% left");
      expect(container.textContent).not.toContain("Resets momentarily");
      expect(container.textContent).not.toContain("resets now");
    } finally {
      runAct(() => {
        root.unmount();
      });
    }

    // Pooled list + open UsageLimitAccountScreen across 30s expiry & newly allocated snapshots.
    vi.setSystemTime(Date.parse(checkedAt));
    navigateMock.mockReset();
    const registry = AtomRegistry.make();
    const buildPresentations = () =>
      new Map([
        [
          deskId,
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [
                {
                  instanceId: ProviderInstanceId.make("acpRegistry_soon"),
                  driver: ProviderDriverKind.make("acpRegistry"),
                  usageProviderKind: "devin",
                  displayName: "Devin Soon",
                  enabled: true,
                  installed: true,
                  version: "1.0.0",
                  status: "ready",
                  auth: { status: "authenticated", email: "soon@example.com" },
                  checkedAt,
                  models: [],
                  slashCommands: [],
                  skills: [],
                  usageLimits: {
                    checkedAt,
                    windows: [
                      {
                        id: DEVIN_DAILY_WINDOW_ID,
                        kind: "session",
                        label: "Daily",
                        usedPercent: 20,
                        resetsAt: soonResetsAt,
                        windowDurationMins: 24 * 60,
                      },
                      {
                        id: DEVIN_WEEKLY_WINDOW_ID,
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 60,
                        resetsAt: "invalid-timestamp",
                        windowDurationMins: 7 * 24 * 60,
                      },
                    ],
                  },
                } satisfies ServerProvider,
                {
                  instanceId: ProviderInstanceId.make("acpRegistry_later"),
                  driver: ProviderDriverKind.make("acpRegistry"),
                  usageProviderKind: "devin",
                  displayName: "Devin Later",
                  enabled: true,
                  installed: true,
                  version: "1.0.0",
                  status: "ready",
                  auth: { status: "authenticated", email: "later@example.com" },
                  checkedAt,
                  models: [],
                  slashCommands: [],
                  skills: [],
                  usageLimits: {
                    checkedAt,
                    windows: [
                      {
                        id: DEVIN_DAILY_WINDOW_ID,
                        kind: "session",
                        label: "Daily",
                        usedPercent: 40,
                        resetsAt: dailyResetsAt,
                        windowDurationMins: 24 * 60,
                      },
                    ],
                  },
                } satisfies ServerProvider,
              ],
            },
          },
        ],
      ]);
    registry.set(presentationsAtom.current!, buildPresentations());

    const listView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={[]}
          selectedEnvironmentIds={new Set([deskId])}
        />
      </RegistryContext.Provider>,
    );
    let capturedParams: unknown;
    try {
      expect(listView.container.textContent).toContain("40% left");
      expect(listView.container.textContent).toContain("Resets momentarily");
      const soonBtn = Array.from(listView.container.querySelectorAll("button")).find((button) =>
        /Devin Soon.*80% left/i.test(button.getAttribute("aria-label") ?? ""),
      );
      expect(soonBtn).toBeDefined();
      runAct(() => {
        soonBtn!.click();
      });
      capturedParams = navigateMock.mock.calls[0]?.[1];

      // Refresh at +15s, expire at +30s: next refill shifts to Devin Later (+20% in 4h 0m) and "resets now" never appears.
      runAct(() => {
        vi.advanceTimersByTime(15_000);
        registry.set(presentationsAtom.current!, buildPresentations());
      });
      expect(listView.container.textContent).toContain("Resets momentarily");
      runAct(() => {
        vi.advanceTimersByTime(15_000);
      });
      expect(listView.container.textContent).not.toContain("Resets momentarily");
      expect(listView.container.textContent).not.toContain("resets now");
      expect(listView.container.textContent).toContain("↻ +20% in 3h 59m");
      runAct(() => {
        vi.advanceTimersByTime(5_000);
        registry.set(presentationsAtom.current!, buildPresentations());
      });
      expect(listView.container.textContent).not.toContain("resets now");
    } finally {
      listView.unmount();
    }

    // Open UsageLimitAccountScreen before the 30s deadline, refresh, cross expiry, and refresh again.
    vi.setSystemTime(Date.parse(checkedAt));
    registry.set(presentationsAtom.current!, buildPresentations());
    const detailsView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitAccountScreen route={{ params: capturedParams } as never} />
      </RegistryContext.Provider>,
    );
    try {
      expect(detailsView.container.textContent).toContain("80% left");
      expect(detailsView.container.textContent).toContain("Resets ");
      expect(detailsView.container.textContent).toContain("Even pace:");
      expect(detailsView.container.textContent).toContain("Restores ");

      runAct(() => {
        vi.advanceTimersByTime(15_000);
        registry.set(presentationsAtom.current!, buildPresentations());
      });
      expect(detailsView.container.textContent).toContain("Resets ");

      runAct(() => {
        vi.advanceTimersByTime(15_000);
      });
      expect(detailsView.container.textContent).toContain("80% left");
      expect(detailsView.container.textContent).not.toContain("Resets ");
      expect(detailsView.container.textContent).not.toContain("Even pace:");
      expect(detailsView.container.textContent).not.toContain("Restores ");

      runAct(() => {
        vi.advanceTimersByTime(5_000);
        registry.set(presentationsAtom.current!, buildPresentations());
      });
      expect(detailsView.container.textContent).not.toContain("Resets ");
      expect(detailsView.container.textContent).not.toContain("Even pace:");
      expect(detailsView.container.textContent).not.toContain("Restores ");
    } finally {
      detailsView.unmount();
      vi.useRealTimers();
    }
  });

  it("sanitizes failed/empty sources, mobile refresh failure/recovery labels, zero-account composer notices, and escaped percent/colon linked IDs", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const ownerEnvId = EnvironmentId.make("env-owner");
    const deskEnvId = EnvironmentId.make("env-desk");
    const registry = AtomRegistry.make();
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          ownerEnvId,
          {
            entry: { target: { label: "owner@example.com" } },
            connection: { phase: "connected" },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("src-a"),
                  kind: "cliproxy",
                  label: "proxy-a@example.com",
                  checkedAt,
                  error: "Upstream 502",
                  accounts: [],
                },
                {
                  id: UsageLimitSourceId.make("src-b"),
                  kind: "cliproxy",
                  label: "proxy-b@example.com",
                  checkedAt,
                  error: "Upstream 502",
                  accounts: [],
                },
              ],
            },
          },
        ],
        [
          deskEnvId,
          {
            entry: { target: { label: "Desk" } },
            connection: { phase: "connected" },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("src-empty"),
                  kind: "cliproxy",
                  label: "proxy-empty@example.com",
                  checkedAt,
                  accounts: [],
                },
              ],
            },
          },
        ],
      ]),
    );
    registry.set(refreshFailuresAtom.current!, [ownerEnvId]);

    function Harness() {
      const { failedLabels } = useRefreshLimits(null, false);
      return (
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={failedLabels}
          selectedEnvironmentIds={null}
        />
      );
    }

    const view = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <Harness />
      </RegistryContext.Provider>,
    );
    try {
      const failedText = view.container.textContent ?? "";
      expect(failedText).not.toContain("owner@example.com");
      expect(failedText).not.toContain("proxy-a@example.com");
      expect(failedText).not.toContain("proxy-b@example.com");
      expect(failedText).not.toContain("proxy-empty@example.com");
      expect(failedText).toContain("OE · PE (1): Upstream 502");
      expect(failedText).toContain("OE · PE (2): Upstream 502");
      expect(failedText).toContain("Desk · PE: No accounts reported.");
      expect(failedText).toContain("OE could not refresh limits.");

      // Recovery clears the refresh warning without exposing raw email addresses.
      runAct(() => {
        registry.set(refreshFailuresAtom.current!, []);
      });
      const recoveredText = view.container.textContent ?? "";
      expect(recoveredText).not.toContain("could not refresh limits.");
      expect(recoveredText).not.toContain("owner@example.com");
    } finally {
      view.unmount();
    }

    // Zero-account composer report masks duplicate sanitized email notices while preserving count.
    const zeroView = renderIntoDiv(
      <ComposerUsageLimits
        report={{
          createdAt: checkedAt,
          accounts: [],
          notices: [
            "proxy-a@example.com: Timed out",
            "proxy-b@example.com: Timed out",
            "CLI Proxy: Rate limited",
          ],
        }}
        environmentId={deskEnvId}
        maxHeight={300}
        onClose={() => {}}
      />,
    );
    try {
      const zeroText = zeroView.container.textContent ?? "";
      expect(zeroText).not.toContain("proxy-a@example.com");
      expect(zeroText).not.toContain("proxy-b@example.com");
      expect(zeroText).toContain("CLI Proxy: Rate limited");
      expect(zeroText.match(/PE: Timed out/g)?.length).toBe(2);
    } finally {
      zeroView.unmount();
    }

    // Escaped % and : linked IDs from collectProviderUsageLimits stay hidden while keeping source context and email redaction.
    const devinProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "unknown" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: DEVIN_DAILY_WINDOW_ID,
            kind: "session",
            label: "Daily",
            usedPercent: 10,
            resetsAt: dailyResetsAt,
          },
        ],
      },
    };
    const escapedSources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "CLI Proxy",
        checkedAt,
        accounts: [
          {
            id: "opaque:id.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 20,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
          {
            id: "opaque%id",
            workspaceId: "ws:1%2",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 30,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
          {
            id: "opaque%3Aid",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 40,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
          {
            id: "opaque:alpha%part",
            workspaceId: "ws%3Ateam",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 50,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
          {
            id: "private@example.com",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            email: "private@example.com",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 60,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
        ],
      },
    ];
    const collected = collectProviderUsageLimits(
      devinProvider.instanceId,
      [devinProvider],
      escapedSources,
      Date.parse(checkedAt),
    );
    expect(collected).not.toBeNull();
    const reportWithLegacy: UsageLimitsReport = {
      ...collected!,
      accounts: [
        ...collected!.accounts,
        {
          id: "hub:opaque:legacy.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · opaque:legacy",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 70,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
        {
          id: "hub:opaque%3Aliteral",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · opaque%3Aliteral",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 80,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
      ],
    };
    const beforeIds = reportWithLegacy.accounts.map((account) => account.id);
    const assertEscapedHeadings = (container: Element) => {
      const escapedText = container.textContent ?? "";
      expect(escapedText).toContain("CLI Proxy");
      expect(escapedText).not.toContain("opaque:id");
      expect(escapedText).not.toContain("opaque%id");
      expect(escapedText).not.toContain("opaque%3Aid");
      expect(escapedText).not.toContain("opaque:alpha%part");
      expect(escapedText).not.toContain("opaque:legacy");
      expect(escapedText).not.toContain("opaque%3Aliteral");
      expect(escapedText).not.toContain("private@example.com");
      expect(escapedText).toContain("••••••@••••••");
      expect(escapedText).not.toContain("(7)");
      const scrollContainer = container.firstElementChild?.firstElementChild;
      const rows = Array.from(scrollContainer?.children ?? []).map(
        (child) => child.textContent ?? "",
      );
      const expectedPairs: ReadonlyArray<readonly [string, string]> = [
        ["(1)", "60% left"],
        ["(2)", "70% left"],
        ["(3)", "50% left"],
        ["(4)", "80% left"],
        ["(5)", "20% left"],
        ["(6)", "30% left"],
      ];
      for (const [suffix, pct] of expectedPairs) {
        const matched = rows.find((row) => row.includes("CLI Proxy") && row.includes(suffix));
        expect(matched, `expected row for ${suffix}`).toBeDefined();
        expect(matched).toContain(pct);
      }
    };
    const escapedView = renderIntoDiv(
      <ComposerUsageLimits
        report={reportWithLegacy}
        environmentId={deskEnvId}
        maxHeight={300}
        onClose={() => {}}
      />,
    );
    try {
      assertEscapedHeadings(escapedView.container);
      expect(reportWithLegacy.accounts.map((account) => account.id)).toEqual(beforeIds);
    } finally {
      escapedView.unmount();
    }
    const reversedEscapedView = renderIntoDiv(
      <ComposerUsageLimits
        report={{ ...reportWithLegacy, accounts: [...reportWithLegacy.accounts].reverse() }}
        environmentId={deskEnvId}
        maxHeight={300}
        onClose={() => {}}
      />,
    );
    try {
      assertEscapedHeadings(reversedEscapedView.container);
    } finally {
      reversedEscapedView.unmount();
      vi.useRealTimers();
    }
  });

  it("sanitizes generic ACP, empty-source, and consolidated diagnostics using original sources and disambiguates duplicate masked headings stably", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const deskEnvId = EnvironmentId.make("desk");
    const dailyResetsAt = "2026-10-26T00:00:00.000Z";
    const weeklyResetsAt = "2026-11-01T00:00:00.000Z";
    const stopResetsAt = "2026-10-25T16:45:00.000Z";
    const DEVIN_DAILY_WINDOW_ID = "devin-daily";
    const DEVIN_WEEKLY_WINDOW_ID = "devin-weekly";

    try {
      // 1) Mixed-source generic ACP: Devin row is filtered out, yet original environment sources mask its filename in both account & source diagnostics without touching another environment's filename.
      const genericProvider: ServerProvider = {
        instanceId: ProviderInstanceId.make("acpRegistry_generic"),
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "acpRegistry",
        displayName: "Generic ACP",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt,
          windows: [],
          unavailable: {
            reason: "probeFailed",
            message:
              "Generic 503 reading private · opaque:id.json and private · opaque%3Aid.json alongside env-b-secret.json.",
          },
        },
      };
      const mixedSources: UsageLimitSourceSnapshots = [
        {
          id: UsageLimitSourceId.make("mixed-hub"),
          kind: "cliproxy",
          label: "CLI Proxy",
          checkedAt,
          error: "Upstream error reading private · opaque:id.json while probing env-b-secret.json.",
          accounts: [
            {
              id: "private · opaque:id.json",
              driver: ProviderDriverKind.make("acpRegistry"),
              usageProviderKind: "devin",
              usageLimits: {
                checkedAt,
                windows: [
                  {
                    id: DEVIN_DAILY_WINDOW_ID,
                    kind: "session",
                    label: "Daily",
                    usedPercent: 40,
                    resetsAt: dailyResetsAt,
                  },
                ],
              },
            },
            {
              id: "generic-acp.json",
              driver: ProviderDriverKind.make("acpRegistry"),
              usageLimits: {
                checkedAt,
                windows: [
                  {
                    id: "acp-session",
                    kind: "session",
                    label: "Session",
                    usedPercent: 25,
                    resetsAt: dailyResetsAt,
                  },
                ],
              },
            },
          ],
        },
      ];
      const genericReport = collectProviderUsageLimits(
        genericProvider.instanceId,
        [genericProvider],
        mixedSources,
        Date.parse(checkedAt),
      );
      expect(genericReport).not.toBeNull();
      const genericView = renderIntoDiv(
        <ComposerUsageLimits
          report={genericReport!}
          sources={mixedSources}
          environmentId={deskEnvId}
          maxHeight={300}
          onClose={() => {}}
        />,
      );
      try {
        const text = genericView.container.textContent ?? "";
        expect(text).toContain("75% left");
        expect(text).toContain("Generic 503 reading");
        expect(text).toContain("Upstream error reading");
        expect(text).toContain("env-b-secret.json");
        expect(text).not.toContain("private · opaque:id.json");
        expect(text).not.toContain("private · opaque:id");
        expect(text).not.toContain("private · opaque%3Aid.json");
      } finally {
        genericView.unmount();
      }

      // 2) Empty source with no reported rows masks hidden Devin filename in retained error.
      const emptyProvider: ServerProvider = {
        ...genericProvider,
        instanceId: ProviderInstanceId.make("acpRegistry_empty_generic"),
        usageLimits: undefined,
      };
      const emptySources: UsageLimitSourceSnapshots = [
        {
          id: UsageLimitSourceId.make("empty-hub"),
          kind: "cliproxy",
          label: "CLI Proxy",
          checkedAt,
          error: "Empty source failed reading private · opaque:id.json.",
          accounts: [],
        },
        {
          id: UsageLimitSourceId.make("sibling-devin-hub"),
          kind: "cliproxy",
          label: "Devin Hub",
          checkedAt,
          accounts: [
            {
              id: "private · opaque:id.json",
              driver: ProviderDriverKind.make("acpRegistry"),
              usageProviderKind: "devin",
              usageLimits: {
                checkedAt,
                windows: [
                  {
                    id: DEVIN_DAILY_WINDOW_ID,
                    kind: "session",
                    label: "Daily",
                    usedPercent: 40,
                    resetsAt: dailyResetsAt,
                  },
                ],
              },
            },
          ],
        },
      ];
      const emptyReport = collectProviderUsageLimits(
        emptyProvider.instanceId,
        [emptyProvider],
        emptySources,
        Date.parse(checkedAt),
      );
      expect(emptyReport?.accounts).toHaveLength(0);
      const emptyView = renderIntoDiv(
        <ComposerUsageLimits
          report={emptyReport!}
          sources={emptySources}
          environmentId={deskEnvId}
          maxHeight={300}
          onClose={() => {}}
        />,
      );
      try {
        const text = emptyView.container.textContent ?? "";
        expect(text).toContain("Empty source failed reading");
        expect(text).not.toContain("private · opaque:id.json");
        expect(text).not.toContain("private · opaque:id");
      } finally {
        emptyView.unmount();
      }

      // 3) Consolidated Devin account keeps managed ID and hub credit target while masking linked filename in retained source warning.
      const olderCheckedAt = "2026-10-25T15:50:00.000Z";
      const nativeDevin: ServerProvider = {
        instanceId: ProviderInstanceId.make("acpRegistry_devin"),
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        displayName: "Devin",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated", email: "shared@example.com" },
        checkedAt: olderCheckedAt,
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: olderCheckedAt,
          credentialFingerprint: "fp-shared",
          windows: [
            {
              id: DEVIN_DAILY_WINDOW_ID,
              kind: "session",
              label: "Daily",
              usedPercent: 85,
              resetsAt: dailyResetsAt,
            },
            {
              id: DEVIN_WEEKLY_WINDOW_ID,
              kind: "weekly",
              label: "Weekly",
              usedPercent: 81,
              resetsAt: weeklyResetsAt,
            },
          ],
          resetCredits: { availableCount: 3, nextCreditId: "native-credit" },
        },
      };
      const consolidatedSources: UsageLimitSourceSnapshots = [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy",
          label: "Accounts",
          checkedAt,
          error: "Partial sync warning reading linked-secret:42.json.",
          accounts: [
            {
              id: "linked-secret:42.json",
              driver: ProviderDriverKind.make("acpRegistry"),
              usageProviderKind: "devin",
              usageLimits: {
                checkedAt,
                credentialFingerprint: "fp-shared",
                windows: [
                  {
                    id: DEVIN_DAILY_WINDOW_ID,
                    kind: "session",
                    label: "Daily",
                    usedPercent: 56,
                    resetsAt: dailyResetsAt,
                  },
                  {
                    id: DEVIN_WEEKLY_WINDOW_ID,
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 50,
                    resetsAt: weeklyResetsAt,
                  },
                  {
                    id: DEVIN_RATE_LIMIT_WINDOW_ID,
                    kind: "session",
                    label: "Rate limited",
                    usedPercent: 100,
                    resetsAt: stopResetsAt,
                    modelIds: ["swe-2"],
                  },
                ],
                resetCredits: { availableCount: 2, nextCreditId: "hub-credit" },
              },
            },
          ],
        },
      ];
      const consolidatedReport = collectProviderUsageLimits(
        nativeDevin.instanceId,
        [nativeDevin],
        consolidatedSources,
        Date.parse(checkedAt),
      );
      expect(consolidatedReport?.accounts).toHaveLength(1);
      expect(consolidatedReport?.accounts[0]?.id).toBe("acpRegistry_devin");
      expect(consolidatedReport?.accounts[0]?.resetCreditInput).toEqual({
        sourceId: UsageLimitSourceId.make("hub"),
        accountId: "linked-secret:42.json",
        creditId: "hub-credit",
      });
      const consolidatedView = renderIntoDiv(
        <ComposerUsageLimits
          report={consolidatedReport!}
          sources={consolidatedSources}
          environmentId={deskEnvId}
          maxHeight={300}
          onClose={() => {}}
        />,
      );
      try {
        const text = consolidatedView.container.textContent ?? "";
        expect(text).toContain("44% left");
        expect(text).toContain("50% left");
        expect(text).toContain("swe-2");
        expect(text).toContain("Partial sync warning reading");
        expect(text).not.toContain("linked-secret:42.json");
        expect(text).not.toContain("linked-secret:42");
      } finally {
        consolidatedView.unmount();
      }

      // 4) Reserved literal alias, colliding masked aliases, suffix-before-plan order, and independently concealed emails stay distinct across reversal.
      const headingAccounts: UsageLimitsReport["accounts"] = [
        {
          id: "acpRegistry_reserved",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy (1)",
          instanceId: ProviderInstanceId.make("acpRegistry_reserved"),
          displayName: "CLI Proxy (1)",
          plan: "Team",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 15,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
        {
          id: "devin:hub:alpha.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · alpha.json",
          plan: "Pro",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 30,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
        {
          id: "devin:hub:beta.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · beta.json",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 60,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
        {
          id: "devin:hub:alice@example.com",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · alice@example.com",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 20,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
        {
          id: "devin:hub:bob@example.com",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · bob@example.com",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 50,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
      ];
      const assertDistinctHeadings = (container: Element) => {
        const scrollContainer = container.firstElementChild?.firstElementChild;
        const rows = Array.from(scrollContainer?.children ?? []).map(
          (child) => child.textContent ?? "",
        );
        expect(rows.find((row) => row.includes("· CLI Proxy (1)· Team"))).toContain("85% left");
        expect(rows.find((row) => row.includes("· CLI Proxy(2)· Pro"))).toContain("70% left");
        expect(rows.find((row) => row.includes("· CLI Proxy(3)"))).toContain("40% left");
        const aliceRow = rows.find((row) => row.includes("••••••@••••••(1)"));
        const bobRow = rows.find((row) => row.includes("••••••@••••••(2)"));
        expect(aliceRow).toContain("80% left");
        expect(bobRow).toContain("50% left");
        expect(container.textContent ?? "").not.toContain("alice@example.com");
        expect(container.textContent ?? "").not.toContain("bob@example.com");
      };

      const forwardView = renderIntoDiv(
        <ComposerUsageLimits
          report={{ createdAt: checkedAt, accounts: headingAccounts, notices: [] }}
          environmentId={deskEnvId}
          maxHeight={300}
          onClose={() => {}}
        />,
      );
      try {
        assertDistinctHeadings(forwardView.container);
        const revealButtons = Array.from(
          forwardView.container.querySelectorAll('button[aria-label="Reveal account label"]'),
        );
        expect(revealButtons).toHaveLength(2);
        runAct(() => {
          (revealButtons[0] as HTMLButtonElement).click();
        });
        const revealedText = forwardView.container.textContent ?? "";
        expect(revealedText).toContain("alice@example.com");
        expect(revealedText).not.toContain("bob@example.com");
        expect(revealedText).toContain("(1)");
        expect(revealedText).toContain("(2)");
      } finally {
        forwardView.unmount();
      }

      const reversedView = renderIntoDiv(
        <ComposerUsageLimits
          report={{
            createdAt: checkedAt,
            accounts: [...headingAccounts].reverse(),
            notices: [],
          }}
          environmentId={deskEnvId}
          maxHeight={300}
          onClose={() => {}}
        />,
      );
      try {
        assertDistinctHeadings(reversedView.container);
      } finally {
        reversedView.unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("disambiguates colliding AA and anonymous Devin statuses, meters, legends, and detail screens stably across reversal and reset reorder", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const deskId = EnvironmentId.make("desk");
    const earlierReset = "2026-10-25T17:00:00.000Z";
    const laterReset = "2026-10-25T22:00:00.000Z";

    const buildPresentations = (swapped: boolean) => {
      const makeDevin = (
        instanceId: string,
        displayName: string,
        email: string | undefined,
        windows: NonNullable<ServerProvider["usageLimits"]>["windows"],
      ): ServerProvider => ({
        instanceId: ProviderInstanceId.make(instanceId),
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        displayName,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: email ? { status: "authenticated", email } : { status: "unknown" },
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: { checkedAt, windows },
      });
      const alice = makeDevin("acpRegistry_a_alice", "alice@acme.com", "alice@acme.com", [
        {
          id: DEVIN_DAILY_WINDOW_ID,
          kind: "session",
          label: "Daily",
          usedPercent: 20,
          resetsAt: swapped ? laterReset : earlierReset,
        },
        {
          id: DEVIN_WEEKLY_WINDOW_ID,
          kind: "weekly",
          label: "Weekly",
          usedPercent: 40,
          resetsAt: weeklyResetsAt,
        },
        {
          id: DEVIN_RATE_LIMIT_WINDOW_ID,
          kind: "session",
          label: "Rate limit",
          usedPercent: 100,
          resetsAt: rateLimitResetsAt,
          modelIds: ["swe-1"],
        },
      ]);
      const alex = makeDevin("acpRegistry_b_alex", "alex@alpha.com", "alex@alpha.com", [
        {
          id: DEVIN_DAILY_WINDOW_ID,
          kind: "session",
          label: "Daily",
          usedPercent: 60,
          resetsAt: swapped ? earlierReset : laterReset,
        },
        {
          id: DEVIN_RATE_LIMIT_WINDOW_ID,
          kind: "session",
          label: "Rate limit",
          usedPercent: 100,
          resetsAt: rateLimitResetsAt,
          modelIds: ["swe-2"],
        },
      ]);
      const linkedAccounts = [
        {
          id: "anon-a.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session" as const,
                label: "Daily",
                usedPercent: 30,
                resetsAt: swapped ? laterReset : earlierReset,
              },
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session" as const,
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: rateLimitResetsAt,
                modelIds: ["swe-3"],
              },
            ],
          },
        },
        {
          id: "anon-b.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session" as const,
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: rateLimitResetsAt,
                modelIds: ["swe-4"],
              },
            ],
          },
        },
      ];
      return new Map([
        [
          deskId,
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: swapped ? [alex, alice] : [alice, alex],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub"),
                  kind: "cliproxy",
                  label: "CLI Proxy",
                  checkedAt,
                  accounts: swapped ? [...linkedAccounts].reverse() : linkedAccounts,
                },
              ],
            },
          },
        ],
      ]);
    };

    const registry = AtomRegistry.make();
    const checkOrder = (swapped: boolean) => {
      navigateMock.mockReset();
      registry.set(presentationsAtom.current!, buildPresentations(swapped));
      const listView = renderIntoDiv(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection
            now={Date.parse(checkedAt)}
            failedLabels={[]}
            selectedEnvironmentIds={new Set([deskId])}
          />
        </RegistryContext.Provider>,
      );
      let aa1Params: unknown;
      let anon1Params: unknown;
      try {
        const text = listView.container.textContent ?? "";
        expect(text).not.toContain("alice@acme.com");
        expect(text).not.toContain("alex@alpha.com");
        expect(text).not.toContain("anon-a");
        expect(text).not.toContain("anon-b");
        expect(text).toContain("AA (1) · Rate limit");
        expect(text).toContain("AA (2) · Rate limit");
        expect(text).toContain("Devin (1) · Rate limit");
        expect(text).toContain("Devin (2) · Rate limit");

        const buttons = Array.from(listView.container.querySelectorAll("button"));
        const aa1Btn = buttons.find((b) =>
          /^Segment \d+, AA \(1\), 80% left/.test(b.getAttribute("aria-label") ?? ""),
        );
        const aa2Btn = buttons.find((b) =>
          /^Segment \d+, AA \(2\), 40% left/.test(b.getAttribute("aria-label") ?? ""),
        );
        const anon1Btn = buttons.find((b) =>
          /^Segment \d+, Devin \(1\), 70% left/.test(b.getAttribute("aria-label") ?? ""),
        );
        expect(aa1Btn).toBeDefined();
        expect(aa2Btn).toBeDefined();
        expect(anon1Btn).toBeDefined();

        runAct(() => {
          aa1Btn!.click();
          anon1Btn!.click();
        });
        aa1Params = navigateMock.mock.calls[0]?.[1];
        anon1Params = navigateMock.mock.calls[1]?.[1];
      } finally {
        listView.unmount();
      }

      const aa1Details = renderIntoDiv(
        <RegistryContext.Provider value={registry}>
          <UsageLimitAccountScreen route={{ params: aa1Params } as never} />
        </RegistryContext.Provider>,
      );
      try {
        const detailsText = aa1Details.container.textContent ?? "";
        expect(detailsText).toContain("AA (1)");
        expect(detailsText).toContain("••••••@••••••");
        expect(detailsText).not.toContain("alice@acme.com");
      } finally {
        aa1Details.unmount();
      }

      const anon1Details = renderIntoDiv(
        <RegistryContext.Provider value={registry}>
          <UsageLimitAccountScreen route={{ params: anon1Params } as never} />
        </RegistryContext.Provider>,
      );
      try {
        const detailsText = anon1Details.container.textContent ?? "";
        expect(detailsText).toContain("Devin (1)");
        expect(detailsText).not.toContain("anon-a");
      } finally {
        anon1Details.unmount();
      }
    };

    try {
      checkOrder(false);
      checkOrder(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles mixed raw stop deadlines, missing deadlines, and premerged multi-model stops on mobile without misleading countdowns", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const deskId = EnvironmentId.make("desk");
    const shortReset = new Date(Date.parse(checkedAt) + 10_000).toISOString();
    const longReset = new Date(Date.parse(checkedAt) + 300_000).toISOString();

    const report: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: "acpRegistry_mixed",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin Mixed",
          instanceId: ProviderInstanceId.make("acpRegistry_mixed"),
          displayName: "Devin Mixed",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 100,
                resetsAt: dailyResetsAt,
              },
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: shortReset,
                modelIds: ["swe-1"],
              },
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: longReset,
                modelIds: ["swe-2"],
              },
            ],
          },
        },
        {
          id: "acpRegistry_premerged",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin Premerged",
          instanceId: ProviderInstanceId.make("acpRegistry_premerged"),
          displayName: "Devin Premerged",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 100,
                resetsAt: dailyResetsAt,
              },
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: longReset,
                modelIds: ["swe-x", "swe-y"],
              },
            ],
          },
        },
        {
          id: "acpRegistry_missing",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin Missing",
          instanceId: ProviderInstanceId.make("acpRegistry_missing"),
          displayName: "Devin Missing",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: shortReset,
                modelIds: ["swe-a"],
              },
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                modelIds: ["swe-b"],
              },
            ],
          },
        },
      ],
      notices: [],
    };

    const view = renderIntoDiv(
      <ComposerUsageLimits
        report={report}
        environmentId={deskId}
        maxHeight={400}
        onClose={() => {}}
      />,
    );
    try {
      const initial = view.container.textContent ?? "";
      expect(initial).toContain("0% left");
      expect(initial).toContain("swe-1");
      expect(initial).toContain("Resets momentarily");
      expect(initial).toContain("swe-2");
      expect(initial).toContain("resets in 5m");
      expect(initial).toContain("swe-x, swe-y");
      // Premerged account suppresses misleading shared countdown (only swe-2 has "resets in 5m").
      expect(initial.match(/resets in 5m/g)?.length).toBe(1);

      runAct(() => {
        vi.advanceTimersByTime(10_000);
      });
      const afterShort = view.container.textContent ?? "";
      expect(afterShort).not.toContain("swe-1");
      expect(afterShort).toContain("swe-2");
      expect(afterShort).toContain("resets in 4m");
      expect(afterShort).not.toContain("swe-a");
      expect(afterShort).toContain("swe-b");

      runAct(() => {
        vi.advanceTimersByTime(290_000);
      });
      const afterLong = view.container.textContent ?? "";
      expect(afterLong).not.toContain("swe-2");
      expect(afterLong).not.toContain("swe-x, swe-y");
      expect(afterLong).toContain("swe-b");
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("verifies mobile non-English catalogs localize duration units, countdowns, and source/probe fallbacks", () => {
    const catalogs: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["de", mobDe],
      ["es", mobEs],
      ["fr", mobFr],
      ["ja", mobJa],
      ["ko", mobKo],
      ["pt-BR", mobPtBR],
      ["ru", mobRu],
      ["zh", mobZh],
    ];
    for (const [locale, catalog] of catalogs) {
      if (locale !== "de") {
        expect(catalog["522713f306fbe418"], `${locale} in {duration}`).not.toBe("in {duration}");
      }
      if (locale !== "pt-BR") {
        expect(catalog["1b503134018285f4"], `${locale} {days}d {hours}h`).not.toBe(
          "{days}d {hours}h",
        );
      }
      expect(catalog["a856dc3afb8272cb"], `${locale} {hours}h {minutes}m`).not.toBe(
        "{hours}h {minutes}m",
      );
      expect(catalog["7ac52df3f6b0a072"], `${locale} {minutes}m`).not.toBe("{minutes}m");
      expect(catalog["e27d2cb964df5dd5"], `${locale} empty source`).not.toBe(
        "{source}: No accounts reported.",
      );
      expect(catalog["42a2622893a6bced"], `${locale} probe failed`).not.toBe(
        "Could not read limits.",
      );
      expect(catalog["9e8db85a88bbfa4a"], `${locale} Signed in`).not.toBe("Signed in");
    }
  });

  it("sanitizes email-bearing Devin account diagnostics across mobile composer, pooled inline status, and notices", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const envEmailId = EnvironmentId.make("env-email");
    const envOtherId = EnvironmentId.make("env-other");
    const probeProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_probe_email"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin Probe",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "unknown" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: DEVIN_DAILY_WINDOW_ID,
            kind: "session",
            label: "Daily",
            usedPercent: 25,
            resetsAt: dailyResetsAt,
          },
        ],
        unavailable: {
          reason: "probeFailed",
          message: "503 while reading private@example.com.",
        },
      },
    };
    const windowlessProvider: ServerProvider = {
      ...probeProvider,
      instanceId: ProviderInstanceId.make("acpRegistry_windowless_email"),
      displayName: "Devin Empty",
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "unsupported",
          message: "Sign in again for ops@corp.test.",
        },
      },
    };

    const registry = AtomRegistry.make();
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          envEmailId,
          {
            entry: { target: { label: "host@internal.test" } },
            connection: { phase: "connected" },
            serverConfig: {
              providers: [probeProvider, windowlessProvider],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("src-fail"),
                  kind: "cliproxy" as const,
                  label: "failed@source.test",
                  checkedAt,
                  error: "503 while reading private@example.com.",
                  accounts: [],
                },
                {
                  id: UsageLimitSourceId.make("src-empty"),
                  kind: "cliproxy" as const,
                  label: "empty@source.test",
                  checkedAt,
                  accounts: [],
                },
                {
                  id: UsageLimitSourceId.make("src-west-hub-err"),
                  kind: "cliproxy" as const,
                  label: "West Hub Err",
                  checkedAt,
                  error: "503 while reading private · opaque:id.json. Retry later.",
                  accounts: [
                    {
                      id: "private · opaque:id.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: { checkedAt, windows: [] },
                    },
                  ],
                },
                {
                  id: UsageLimitSourceId.make("src-west-hub"),
                  kind: "cliproxy" as const,
                  label: "West Hub",
                  checkedAt,
                  accounts: [
                    {
                      id: "private · opaque:id.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: {
                        checkedAt,
                        windows: [
                          {
                            id: DEVIN_DAILY_WINDOW_ID,
                            kind: "session" as const,
                            label: "Daily",
                            usedPercent: 40,
                            resetsAt: dailyResetsAt,
                          },
                        ],
                        unavailable: {
                          reason: "probeFailed" as const,
                          message: "503 while reading private · opaque:id.json. Retry later.",
                        },
                      },
                    },
                    {
                      id: "private · opaque%3Aid.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: {
                        checkedAt,
                        windows: [],
                        unavailable: {
                          reason: "unsupported" as const,
                          message:
                            "503 while reading private · opaque%3Aid and private · opaque:id. Retry later.",
                        },
                      },
                    },
                    {
                      id: "a.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: {
                        checkedAt,
                        windows: [],
                        unavailable: {
                          reason: "probeFailed" as const,
                          message: "503 while reading a.json and /tmp/a. Retry a moment later.",
                        },
                      },
                    },
                    {
                      id: "private · team@acme.com.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: {
                        checkedAt,
                        windows: [],
                        unavailable: {
                          reason: "probeFailed" as const,
                          message:
                            "503 while reading private · team@acme.com.json for ops@corp.test.",
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
        [
          envOtherId,
          {
            entry: { target: { label: "Desk" } },
            connection: { phase: "connected" },
            serverConfig: { providers: [] },
          },
        ],
      ]),
    );

    const composerReport: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: probeProvider.instanceId,
          driver: probeProvider.driver,
          usageProviderKind: "devin",
          label: "Devin Probe",
          instanceId: probeProvider.instanceId,
          displayName: "Devin Probe",
          limits: probeProvider.usageLimits!,
        },
        {
          id: windowlessProvider.instanceId,
          driver: windowlessProvider.driver,
          usageProviderKind: "devin",
          label: "Devin Empty",
          instanceId: windowlessProvider.instanceId,
          displayName: "Devin Empty",
          limits: windowlessProvider.usageLimits!,
        },
        {
          id: "src-west-hub:private · opaque%3Aid.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "West Hub · private · opaque:id",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 40,
                resetsAt: dailyResetsAt,
              },
            ],
            unavailable: {
              reason: "probeFailed",
              message: "503 while reading private · opaque:id.json. Retry later.",
            },
          },
        },
        {
          id: "src-west-hub:a.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "West Hub · a",
          limits: {
            checkedAt,
            windows: [],
            unavailable: {
              reason: "unsupported",
              message: "503 while reading a.json and 'a'. Retry a moment later.",
            },
          },
        },
      ],
      notices: ["West Hub: 503 while reading private · opaque:id. Retry later."],
    };

    const composerView = renderIntoDiv(
      <ComposerUsageLimits
        report={composerReport}
        environmentId={envEmailId}
        maxHeight={400}
        onClose={() => {}}
      />,
    );
    const poolView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          selectedEnvironmentIds={null}
          failedLabels={[]}
          now={Date.parse(checkedAt)}
        />
      </RegistryContext.Provider>,
    );
    try {
      const composerText = composerView.container.textContent ?? "";
      expect(composerText).toContain("503 while reading PE.");
      expect(composerText).toContain("Sign in again for OC.");
      expect(composerText).toContain("Retry a moment later.");
      expect(composerText).toContain("Retry later.");
      expect(composerText).not.toContain("private@example.com");
      expect(composerText).not.toContain("ops@corp.test");
      expect(composerText).not.toContain("private · opaque:id");
      expect(composerText).not.toContain("a.json");
      expect(composerText).not.toContain("'a'");

      const poolText = poolView.container.textContent ?? "";
      expect(poolText).toContain("503 while reading PE.");
      expect(poolText).toContain("Sign in again for OC.");
      expect(poolText).toContain("Retry a moment later.");
      expect(poolText).toContain("Retry later.");
      expect(poolText).not.toContain("private@example.com");
      expect(poolText).not.toContain("ops@corp.test");
      expect(poolText).not.toContain("host@internal.test");
      expect(poolText).not.toContain("failed@source.test");
      expect(poolText).not.toContain("empty@source.test");
      expect(poolText).not.toContain("private · opaque:id");
      expect(poolText).not.toContain("private · opaque%3Aid");
      expect(poolText).not.toContain("opaque:id.json");
      expect(poolText).not.toContain("a.json");
      expect(poolText).not.toContain("/tmp/a");
      expect(poolText).not.toContain("private · team@acme.com");
    } finally {
      composerView.unmount();
      poolView.unmount();
      vi.useRealTimers();
    }
  });

  it("strips composite middle-dot linked filenames on mobile while preserving Office · West context, CLI Proxy · Work, email toggles, and stored IDs", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const deskId = EnvironmentId.make("desk");
    const devinProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_dot_parent"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "unknown" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: DEVIN_DAILY_WINDOW_ID,
            kind: "session",
            label: "Daily",
            usedPercent: 10,
            resetsAt: dailyResetsAt,
          },
        ],
      },
    };
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "Office · West",
        checkedAt,
        accounts: [
          {
            id: "private · opaque:id.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 20,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
          {
            id: "private · opaque%3Aid.json",
            workspaceId: "ws:team",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 30,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
        ],
      },
    ];
    const collected = collectProviderUsageLimits(
      devinProvider.instanceId,
      [devinProvider],
      sources,
      Date.parse(checkedAt),
    );
    expect(collected).not.toBeNull();
    const report: UsageLimitsReport = {
      ...collected!,
      accounts: [
        ...collected!.accounts,
        {
          id: "devin:hub:private · opaque%3Aid.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · private · opaque:id",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 40,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
        {
          id: "hub:devin-work.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · Work",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 50,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
        {
          id: "hub:private · secret%3Amail.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Office · team@acme.com · private · secret:mail",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session",
                label: "Daily",
                usedPercent: 60,
                resetsAt: dailyResetsAt,
              },
            ],
          },
        },
      ],
    };
    const beforeSnapshot = report.accounts.map((account) => ({
      id: account.id,
      resetCreditInput: account.resetCreditInput,
    }));

    const view = renderIntoDiv(
      <ComposerUsageLimits
        report={report}
        environmentId={deskId}
        maxHeight={400}
        onClose={() => {}}
      />,
    );
    try {
      const text = view.container.textContent ?? "";
      expect(text).toContain("Office");
      expect(text).toContain("West");
      expect(text).toContain("CLI Proxy");
      expect(text).toContain("Work");
      expect(text).not.toContain("private");
      expect(text).not.toContain("opaque:id");
      expect(text).not.toContain("opaque%3Aid");
      expect(text).not.toContain("secret:mail");
      expect(text).not.toContain("team@acme.com");
      const revealBtn = Array.from(view.container.querySelectorAll("button")).find(
        (button) => button.getAttribute("aria-label") === "Reveal account label",
      );
      expect(revealBtn).toBeDefined();
      expect(
        report.accounts.map((account) => ({
          id: account.id,
          resetCreditInput: account.resetCreditInput,
        })),
      ).toEqual(beforeSnapshot);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("reserves existing numbered aliases across mobile pool labels, account details navigation, and duplicate warning subjects", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const deskId = EnvironmentId.make("desk");
    const earlierReset = "2026-10-25T17:00:00.000Z";
    const laterReset = "2026-10-25T22:00:00.000Z";

    const runCheck = (swapped: boolean) => {
      navigateMock.mockReset();
      const makeManaged = (
        instanceId: string,
        displayName: string,
        usedPercent: number,
        resetsAt: string,
      ): ServerProvider => ({
        instanceId: ProviderInstanceId.make(instanceId),
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        displayName,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "unknown" },
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: DEVIN_DAILY_WINDOW_ID,
              kind: "session",
              label: "Daily",
              usedPercent,
              resetsAt,
            },
          ],
        },
      });
      const makeFailed = (instanceId: string, displayName: string): ServerProvider => ({
        ...makeManaged(instanceId, displayName, 0, earlierReset),
        usageLimits: {
          checkedAt,
          windows: [],
          unavailable: { reason: "probeFailed", message: "503" },
        },
      });
      const devinOne = makeManaged(
        "acpRegistry_named_one",
        "Devin (1)",
        15,
        swapped ? laterReset : earlierReset,
      );
      const workA = makeFailed("acpRegistry_work_a", "Work");
      const workB = makeFailed("acpRegistry_work_b", "Work");
      const workOne = makeFailed("acpRegistry_work_one", "Work (1)");
      const providers = swapped
        ? [workOne, workB, workA, devinOne]
        : [devinOne, workA, workB, workOne];
      const linkedAccounts = [
        {
          id: "anon-a.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session" as const,
                label: "Daily",
                usedPercent: 55,
                resetsAt: swapped ? earlierReset : laterReset,
              },
            ],
          },
        },
        {
          id: "anon-b.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_DAILY_WINDOW_ID,
                kind: "session" as const,
                label: "Daily",
                usedPercent: 65,
                resetsAt: swapped ? laterReset : earlierReset,
              },
            ],
          },
        },
      ];
      const emptySources = [
        {
          id: UsageLimitSourceId.make("src-a"),
          kind: "cliproxy" as const,
          label: "Branch",
          checkedAt,
          accounts: [],
        },
        {
          id: UsageLimitSourceId.make("src-b"),
          kind: "cliproxy" as const,
          label: "Branch",
          checkedAt,
          accounts: [],
        },
        {
          id: UsageLimitSourceId.make("src-one"),
          kind: "cliproxy" as const,
          label: "Branch (1)",
          checkedAt,
          accounts: [],
        },
      ];

      const registry = AtomRegistry.make();
      registry.set(
        presentationsAtom.current!,
        new Map([
          [
            deskId,
            {
              entry: { target: { label: "Desk" } },
              connection: { phase: "connected" },
              serverConfig: {
                providers,
                usageLimitSources: [
                  ...(swapped ? [...emptySources].reverse() : emptySources),
                  {
                    id: UsageLimitSourceId.make("hub-anon"),
                    kind: "cliproxy" as const,
                    label: "CLI Proxy",
                    checkedAt,
                    accounts: swapped ? [...linkedAccounts].reverse() : linkedAccounts,
                  },
                ],
              },
            },
          ],
        ]),
      );

      let anon2Params: unknown;
      const listView = renderIntoDiv(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection
            selectedEnvironmentIds={null}
            failedLabels={[]}
            now={Date.parse(checkedAt)}
          />
        </RegistryContext.Provider>,
      );
      try {
        const buttons = Array.from(listView.container.querySelectorAll("button"));
        const d1 = buttons.find((b) =>
          /^Segment \d+, Devin \(1\), 85% left/.test(b.getAttribute("aria-label") ?? ""),
        );
        const d2 = buttons.find((b) =>
          /^Segment \d+, Devin \(2\), 45% left/.test(b.getAttribute("aria-label") ?? ""),
        );
        const d3 = buttons.find((b) =>
          /^Segment \d+, Devin \(3\), 35% left/.test(b.getAttribute("aria-label") ?? ""),
        );
        expect(d1).toBeDefined();
        expect(d2).toBeDefined();
        expect(d3).toBeDefined();

        const text = listView.container.textContent ?? "";
        expect(text).toContain("Work (1): 503");
        expect(text).toContain("Work (2): 503");
        expect(text).toContain("Work (3): 503");
        expect(text.match(/Work \(1\): 503/g)?.length).toBe(1);
        expect(text).toContain("Branch (1): No accounts reported.");
        expect(text).toContain("Branch (2): No accounts reported.");
        expect(text).toContain("Branch (3): No accounts reported.");
        expect(text.match(/Branch \(1\): No accounts reported\./g)?.length).toBe(1);

        runAct(() => {
          d2!.click();
        });
        anon2Params = navigateMock.mock.calls[0]?.[1];
      } finally {
        listView.unmount();
      }

      const detailsView = renderIntoDiv(
        <RegistryContext.Provider value={registry}>
          <UsageLimitAccountScreen route={{ params: anon2Params } as never} />
        </RegistryContext.Provider>,
      );
      try {
        expect(detailsView.container.textContent ?? "").toContain("Devin (2)");
      } finally {
        detailsView.unmount();
      }
    };

    try {
      runCheck(false);
      runCheck(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unifies mobile Devin identities across healthy, stop-only, and failed accounts and distinguishes tied Daily/Weekly navigation without resetsAt", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const deskId = EnvironmentId.make("desk");
    const in10m = new Date(Date.parse(checkedAt) + 10 * 60_000).toISOString();

    const makeHealthy = (
      instanceId: string,
      displayName: string,
      usedPercent: number,
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "unknown" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          { id: DEVIN_DAILY_WINDOW_ID, kind: "session", label: "Daily", usedPercent },
          { id: DEVIN_WEEKLY_WINDOW_ID, kind: "weekly", label: "Weekly", usedPercent },
        ],
      },
    });
    const makeFailed = (
      instanceId: string,
      displayName: string,
      withStop = false,
    ): ServerProvider => ({
      ...makeHealthy(instanceId, displayName, 0),
      usageLimits: {
        checkedAt,
        windows: withStop
          ? [
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: in10m,
                modelIds: ["swe-mob-stop"],
              },
            ]
          : [],
        unavailable: { reason: "probeFailed", message: "503" },
      },
    });

    try {
      // 1) Healthy Work (1) + two failing Work -> Work (1) meter + Work (2)/Work (3) warnings, tied 50% Daily/Weekly navigate distinctly.
      for (const swapped of [false, true]) {
        navigateMock.mockReset();
        const workOne = makeHealthy("acpRegistry_work_one", "Work (1)", 50);
        const workA = makeFailed("acpRegistry_work_a", "Work");
        const workB = makeFailed("acpRegistry_work_b", "Work");
        const registry = AtomRegistry.make();
        registry.set(
          presentationsAtom.current!,
          new Map([
            [
              deskId,
              {
                entry: { target: { label: "Desk" } },
                connection: { phase: "connected" },
                serverConfig: {
                  providers: swapped ? [workB, workA, workOne] : [workOne, workA, workB],
                },
              },
            ],
          ]),
        );
        const view = renderIntoDiv(
          <RegistryContext.Provider value={registry}>
            <UsageLimitsSection
              selectedEnvironmentIds={null}
              failedLabels={[]}
              now={Date.parse(checkedAt)}
            />
          </RegistryContext.Provider>,
        );
        let dailyParams: unknown;
        let weeklyParams: unknown;
        try {
          const text = view.container.textContent ?? "";
          expect(text).toContain("Work (2): 503");
          expect(text).toContain("Work (3): 503");
          expect(text).not.toContain("Work (1): 503");

          const buttons = Array.from(view.container.querySelectorAll("button"));
          const dailyBtns = buttons.filter(
            (b) => b.getAttribute("aria-label") === "Segment 1, Work (1), 50% left, Daily",
          );
          const weeklyBtns = buttons.filter(
            (b) => b.getAttribute("aria-label") === "Segment 1, Work (1), 50% left, Weekly",
          );
          expect(dailyBtns.length).toBeGreaterThanOrEqual(2);
          expect(weeklyBtns.length).toBeGreaterThanOrEqual(2);
          runAct(() => {
            dailyBtns[0]!.click();
            weeklyBtns[0]!.click();
          });
          dailyParams = navigateMock.mock.calls[0]?.[1];
          weeklyParams = navigateMock.mock.calls[1]?.[1];
          expect(dailyParams).toMatchObject({
            windowId: DEVIN_DAILY_WINDOW_ID,
            windowKind: "session",
          });
          expect(weeklyParams).toMatchObject({
            windowId: DEVIN_WEEKLY_WINDOW_ID,
            windowKind: "weekly",
          });
        } finally {
          view.unmount();
        }
        const detailsView = renderIntoDiv(
          <RegistryContext.Provider value={registry}>
            <UsageLimitAccountScreen route={{ params: dailyParams } as never} />
          </RegistryContext.Provider>,
        );
        try {
          expect(detailsView.container.textContent ?? "").toContain("Work (1)");
        } finally {
          detailsView.unmount();
        }
      }

      // 2) Reverse roles (failed Work (1) + two healthy Work) and four-Work (two healthy + stop-only failed + pure failed).
      const registry = AtomRegistry.make();
      registry.set(
        presentationsAtom.current!,
        new Map([
          [
            deskId,
            {
              entry: { target: { label: "Desk" } },
              connection: { phase: "connected" },
              serverConfig: {
                providers: [
                  makeFailed("acpRegistry_work_one", "Work (1)"),
                  makeHealthy("acpRegistry_work_a", "Work", 20),
                  makeHealthy("acpRegistry_work_b", "Work", 40),
                ],
              },
            },
          ],
        ]),
      );
      const revView = renderIntoDiv(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection
            selectedEnvironmentIds={null}
            failedLabels={[]}
            now={Date.parse(checkedAt)}
          />
        </RegistryContext.Provider>,
      );
      try {
        const buttons = Array.from(revView.container.querySelectorAll("button"));
        expect(
          buttons.some((b) =>
            /^Segment \d+, Work \(2\), 80% left, Daily$/.test(b.getAttribute("aria-label") ?? ""),
          ),
        ).toBe(true);
        expect(
          buttons.some((b) =>
            /^Segment \d+, Work \(3\), 60% left, Daily$/.test(b.getAttribute("aria-label") ?? ""),
          ),
        ).toBe(true);
        const text = revView.container.textContent ?? "";
        expect(text).toContain("Work (1): 503");
        expect(text).not.toContain("Work (2): 503");
        expect(text).not.toContain("Work (3): 503");
      } finally {
        revView.unmount();
      }

      registry.set(
        presentationsAtom.current!,
        new Map([
          [
            deskId,
            {
              entry: { target: { label: "Desk" } },
              connection: { phase: "connected" },
              serverConfig: {
                providers: [
                  makeHealthy("acpRegistry_work_1", "Work", 15),
                  makeHealthy("acpRegistry_work_2", "Work", 35),
                  makeFailed("acpRegistry_work_3", "Work", true),
                  makeFailed("acpRegistry_work_4", "Work", false),
                ],
              },
            },
          ],
        ]),
      );
      const fourView = renderIntoDiv(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection
            selectedEnvironmentIds={null}
            failedLabels={[]}
            now={Date.parse(checkedAt)}
          />
        </RegistryContext.Provider>,
      );
      try {
        const text = fourView.container.textContent ?? "";
        expect(text).toContain("Work (3): 503");
        expect(text).toContain("Work (4): 503");
        expect(text).not.toContain("Work (1): 503");
        expect(text).not.toContain("Work (2): 503");
        expect(text).not.toContain("Work (5)");
        expect(text).toContain("swe-mob-stop");
      } finally {
        fourView.unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("advances mobile Devin countdowns from 10m to 2m after eight minutes via useRefreshLimits().now and resets email reveal state across account and email switches", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const deskId = EnvironmentId.make("desk");
    const in10m = new Date(Date.parse(checkedAt) + 10 * 60_000).toISOString();

    const makeRegistryData = (betaEmail: string) =>
      new Map([
        [
          deskId,
          {
            entry: { target: { label: "Desk" } },
            connection: { phase: "connected" },
            serverConfig: {
              providers: [
                {
                  instanceId: ProviderInstanceId.make("acpRegistry_mob_a"),
                  driver: ProviderDriverKind.make("acpRegistry"),
                  usageProviderKind: "devin" as const,
                  displayName: "Devin Alpha",
                  enabled: true,
                  installed: true,
                  version: "1.0.0",
                  status: "ready" as const,
                  auth: { status: "authenticated" as const, email: "alpha@example.com" },
                  checkedAt,
                  models: [],
                  slashCommands: [],
                  skills: [],
                  usageLimits: {
                    checkedAt,
                    windows: [
                      {
                        id: DEVIN_DAILY_WINDOW_ID,
                        kind: "session" as const,
                        label: "Daily",
                        usedPercent: 20,
                        resetsAt: in10m,
                      },
                      {
                        id: DEVIN_RATE_LIMIT_WINDOW_ID,
                        kind: "session" as const,
                        label: "Rate limit",
                        usedPercent: 100,
                        resetsAt: in10m,
                        modelIds: ["swe-mob"],
                      },
                    ],
                  },
                },
                {
                  instanceId: ProviderInstanceId.make("acpRegistry_mob_b"),
                  driver: ProviderDriverKind.make("acpRegistry"),
                  usageProviderKind: "devin" as const,
                  displayName: "Devin Beta",
                  enabled: true,
                  installed: true,
                  version: "1.0.0",
                  status: "ready" as const,
                  auth: { status: "authenticated" as const, email: betaEmail },
                  checkedAt,
                  models: [],
                  slashCommands: [],
                  skills: [],
                  usageLimits: {
                    checkedAt,
                    windows: [
                      {
                        id: DEVIN_DAILY_WINDOW_ID,
                        kind: "session" as const,
                        label: "Daily",
                        usedPercent: 50,
                        resetsAt: in10m,
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      ]);

    const registry = AtomRegistry.make();
    registry.set(presentationsAtom.current!, makeRegistryData("beta@example.com"));
    navigateMock.mockReset();

    function LiveMobileLimits() {
      const { now, failedLabels } = useRefreshLimits(null, false);
      return (
        <UsageLimitsSection selectedEnvironmentIds={null} failedLabels={failedLabels} now={now} />
      );
    }

    let alphaParams: unknown;
    let betaParams: unknown;
    const listView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <LiveMobileLimits />
      </RegistryContext.Provider>,
    );
    try {
      expect(listView.container.textContent ?? "").toContain("resets in 10m");
      const buttons = Array.from(listView.container.querySelectorAll("button"));
      const alphaBtn = buttons.find((b) =>
        /^Segment \d+, Devin Alpha, 80% left/.test(b.getAttribute("aria-label") ?? ""),
      );
      const betaBtn = buttons.find((b) =>
        /^Segment \d+, Devin Beta, 50% left/.test(b.getAttribute("aria-label") ?? ""),
      );
      expect(alphaBtn).toBeDefined();
      expect(betaBtn).toBeDefined();
      runAct(() => {
        alphaBtn!.click();
        betaBtn!.click();
      });
      alphaParams = navigateMock.mock.calls[0]?.[1];
      betaParams = navigateMock.mock.calls[1]?.[1];

      // Advance 8 minutes without refreshing snapshots; list countdown moves from 10m to 2m.
      runAct(() => {
        vi.advanceTimersByTime(8 * 60_000);
      });
      expect(listView.container.textContent ?? "").toContain("resets in 2m");
      expect(listView.container.textContent ?? "").not.toContain("resets in 10m");
    } finally {
      listView.unmount();
    }

    // Account screen preserves reveal across minute ticks and restores masking on account or email switch.
    const detailsView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitAccountScreen route={{ params: alphaParams } as never} />
      </RegistryContext.Provider>,
    );
    try {
      expect(detailsView.container.textContent ?? "").toContain("resets in 2m");
      expect(detailsView.container.textContent ?? "").toContain("••••••@••••••");
      expect(detailsView.container.textContent ?? "").not.toContain("alpha@example.com");

      const revealAlpha = Array.from(detailsView.container.querySelectorAll("button")).find(
        (button) => button.getAttribute("aria-label") === "Reveal account email",
      );
      expect(revealAlpha).toBeDefined();
      runAct(() => {
        revealAlpha!.click();
      });
      expect(detailsView.container.textContent ?? "").toContain("alpha@example.com");

      // Ordinary minute tick preserves revealed state on the same account.
      runAct(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(detailsView.container.textContent ?? "").toContain("alpha@example.com");
      expect(detailsView.container.textContent ?? "").toContain("resets in 1m");

      // Switch mounted screen to Account B; email must revert to masked.
      detailsView.rerender(
        <RegistryContext.Provider value={registry}>
          <UsageLimitAccountScreen route={{ params: betaParams } as never} />
        </RegistryContext.Provider>,
      );
      expect(detailsView.container.textContent ?? "").toContain("••••••@••••••");
      expect(detailsView.container.textContent ?? "").not.toContain("beta@example.com");

      // Reveal Account B, then replace Account B's email in place while mounted.
      const revealBeta = Array.from(detailsView.container.querySelectorAll("button")).find(
        (button) => button.getAttribute("aria-label") === "Reveal account email",
      );
      expect(revealBeta).toBeDefined();
      runAct(() => {
        revealBeta!.click();
      });
      expect(detailsView.container.textContent ?? "").toContain("beta@example.com");

      runAct(() => {
        registry.set(presentationsAtom.current!, makeRegistryData("beta-updated@example.com"));
      });
      expect(detailsView.container.textContent ?? "").toContain("••••••@••••••");
      expect(detailsView.container.textContent ?? "").not.toContain("beta-updated@example.com");
    } finally {
      detailsView.unmount();
      vi.useRealTimers();
    }
  });

  it("validates nonempty catalog entries and matching placeholder multisets across all 9 non-English mobile locales including Swedish", () => {
    const extractPlaceholders = (template: string) =>
      [...template.matchAll(/\{[a-zA-Z0-9_]+\}/g)].map((match) => match[0]).sort();
    const extractIcuPluralBranches = (template: string) => {
      const pluralStart = template.match(/\{([a-zA-Z0-9_]+),\s*plural,/);
      if (!pluralStart || pluralStart.index === undefined) return null;
      const startIndex = pluralStart.index;
      let blockDepth = 1;
      let blockEnd = startIndex + 1;
      while (blockEnd < template.length && blockDepth > 0) {
        if (template[blockEnd] === "{") blockDepth += 1;
        else if (template[blockEnd] === "}") blockDepth -= 1;
        blockEnd += 1;
      }
      const outerVars = extractPlaceholders(
        `${template.slice(0, startIndex)} ${template.slice(blockEnd)}`,
      );
      const branches: string[][] = [];
      let index = startIndex + pluralStart[0].length;
      const innerEnd = blockEnd - 1;
      while (index < innerEnd) {
        const nextBrace = template.indexOf("{", index);
        if (nextBrace < 0 || nextBrace >= innerEnd) break;
        let depth = 1;
        let cursor = nextBrace + 1;
        while (cursor < innerEnd && depth > 0) {
          if (template[cursor] === "{") depth += 1;
          else if (template[cursor] === "}") depth -= 1;
          cursor += 1;
        }
        branches.push(extractPlaceholders(template.slice(nextBrace + 1, cursor - 1)));
        index = cursor;
      }
      return { selector: pluralStart[1]!, outerVars, branches };
    };
    const extractRichTextVarNodes = (value: unknown): string[] => {
      if (!Array.isArray(value)) return [];
      const vars: string[] = [];
      const visit = (node: unknown) => {
        if (Array.isArray(node)) {
          for (const child of node) visit(child);
        } else if (node && typeof node === "object") {
          const rec = node as Record<string, unknown>;
          if (typeof rec.k === "string")
            vars.push(`${String(rec.i ?? "")}:${rec.k}:${String(rec.v ?? "")}`);
          if ("c" in rec) visit(rec.c);
        }
      };
      visit(value);
      return vars.sort();
    };

    const enCatalog = mobEn as Record<string, unknown>;
    const requiredKeys = [
      "522713f306fbe418",
      "1b503134018285f4",
      "a856dc3afb8272cb",
      "7ac52df3f6b0a072",
      "e27d2cb964df5dd5",
      "42a2622893a6bced",
      "9e8db85a88bbfa4a",
      "a3d040c4ef4fc6e9",
      "b16fdf56b16d99c9",
      "90f977e97ae8b6c6",
      "de07a4bd224fe977",
      "a73f6b5bfb4be420",
      "7c73aa1d718b4e93",
      "81e0d465eba22a6b",
      "5a1f6ddf63563c1a",
      "95e2083420602cd1",
      "80813412d30e05f2",
      "339a8b9c91c17917",
      "b00abca6f215c94c",
      "b58a90dc5356f80a",
      "e407cc274c656f2a",
      "391f43ef06ab0614",
      "c47ebef856c52c5f",
      "1d8c701d90e48e07",
      "949db5acc5a82add",
      "96f9e0677375a802",
      "811008ce95331531",
      "bfb2d0ef476d295b",
      "27cd137302298f71",
      "288ade531cfcf90c",
      "f78edbddd70ee41d",
    ] as const;
    const requiredRichTextKeys = [
      "412e3b93454812aa",
      "23d0be01844d163c",
      "a6ae2f414eb6349a",
      "82d204e1a9e7da17",
    ] as const;

    const allowedIdentical = new Set([
      "de:522713f306fbe418",
      "pt-BR:1b503134018285f4",
      "de:391f43ef06ab0614",
      "es:391f43ef06ab0614",
      "fr:391f43ef06ab0614",
      "ja:391f43ef06ab0614",
      "ko:391f43ef06ab0614",
      "pt-BR:391f43ef06ab0614",
      "ru:391f43ef06ab0614",
      "sv:391f43ef06ab0614",
      "zh:391f43ef06ab0614",
    ]);

    const allNineCatalogs: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["de", mobDe],
      ["es", mobEs],
      ["fr", mobFr],
      ["ja", mobJa],
      ["ko", mobKo],
      ["pt-BR", mobPtBR],
      ["ru", mobRu],
      ["sv", mobSv],
      ["zh", mobZh],
    ];

    for (const key of requiredKeys) {
      const english = enCatalog[key];
      expect(typeof english, `en ${key} missing`).toBe("string");
      expect((english as string).trim().length, `en ${key} empty`).toBeGreaterThan(0);
      const enPlural = extractIcuPluralBranches(english as string);
      const expectedVars = extractPlaceholders(english as string);
      for (const [locale, catalog] of allNineCatalogs) {
        const localized = catalog[key];
        expect(typeof localized, `${locale} ${key} missing`).toBe("string");
        expect((localized as string).trim().length, `${locale} ${key} empty`).toBeGreaterThan(0);
        if (enPlural) {
          const locPlural = extractIcuPluralBranches(localized as string);
          expect(locPlural?.selector, `${locale} ${key} plural selector`).toBe(enPlural.selector);
          expect(locPlural?.outerVars, `${locale} ${key} outer placeholders`).toEqual(
            enPlural.outerVars,
          );
          expect(
            locPlural?.branches.length ?? 0,
            `${locale} ${key} plural branches`,
          ).toBeGreaterThan(0);
          const expectedBranchVars = enPlural.branches[0]!;
          for (const branchVars of locPlural!.branches) {
            expect(branchVars, `${locale} ${key} plural branch vars`).toEqual(expectedBranchVars);
          }
        } else {
          expect(extractPlaceholders(localized as string), `${locale} ${key} placeholders`).toEqual(
            expectedVars,
          );
        }
        if (!allowedIdentical.has(`${locale}:${key}`)) {
          expect(localized, `${locale} ${key} untranslated`).not.toBe(english);
        }
      }
    }

    for (const key of requiredRichTextKeys) {
      const english = enCatalog[key];
      expect(Array.isArray(english), `en rich-text ${key} missing`).toBe(true);
      const expectedNodes = extractRichTextVarNodes(english);
      expect(expectedNodes.length, `en rich-text ${key} vars`).toBeGreaterThan(0);
      for (const [locale, catalog] of allNineCatalogs) {
        const localized = catalog[key];
        expect(Array.isArray(localized), `${locale} rich-text ${key} missing`).toBe(true);
        expect(extractRichTextVarNodes(localized), `${locale} rich-text ${key} vars`).toEqual(
          expectedNodes,
        );
        expect(JSON.stringify(localized), `${locale} rich-text ${key} untranslated`).not.toBe(
          JSON.stringify(english),
        );
      }
    }
  });

  it("masks cross-source linked filenames and parenthesized short stems while preserving ordinary prose on mobile", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const registry = AtomRegistry.make();
    const makeDaily = (usedPercent: number) => ({
      id: DEVIN_DAILY_WINDOW_ID,
      kind: "session" as const,
      label: "Daily",
      usedPercent,
      resetsAt: dailyResetsAt,
    });
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          EnvironmentId.make("desk-cross"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub-one"),
                  kind: "cliproxy" as const,
                  label: "Hub One",
                  checkedAt,
                  accounts: [
                    {
                      id: "private · opaque:id.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: { checkedAt, windows: [makeDaily(20)] },
                    },
                    {
                      id: "alice.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: { checkedAt, windows: [makeDaily(25)] },
                    },
                    {
                      id: "a.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: { checkedAt, windows: [makeDaily(30)] },
                    },
                    {
                      id: "rate.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: { checkedAt, windows: [makeDaily(35)] },
                    },
                    {
                      id: "account.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: { checkedAt, windows: [makeDaily(40)] },
                    },
                    {
                      id: "limits.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: { checkedAt, windows: [makeDaily(45)] },
                    },
                    {
                      id: "server.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: { checkedAt, windows: [makeDaily(50)] },
                    },
                    {
                      id: "network.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: { checkedAt, windows: [makeDaily(55)] },
                    },
                  ],
                },
                {
                  id: UsageLimitSourceId.make("hub-two"),
                  kind: "cliproxy" as const,
                  label: "Hub Two",
                  checkedAt,
                  accounts: [
                    {
                      id: "second-failed.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: {
                        checkedAt,
                        windows: [],
                        unavailable: {
                          reason: "probeFailed" as const,
                          message:
                            "503 while reading private · opaque:id.json, private · opaque%3Aid.json, and reading alice (permission denied). Check the account rate. Cannot read limits for this account. Retry a moment later while reading a response on server network for rate.json.",
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]),
    );

    const view = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={[]}
          selectedEnvironmentIds={null}
        />
      </RegistryContext.Provider>,
    );
    try {
      const text = view.container.textContent ?? "";
      expect(text).toContain("Hub Two · Devin:");
      expect(text).not.toContain("private · opaque:id");
      expect(text).not.toContain("private · opaque%3Aid");
      expect(text).not.toContain("reading alice");
      expect(text).toContain("reading •••••• (permission denied).");
      expect(text).toContain("Check the account rate.");
      expect(text).toContain("Cannot read limits for this account.");
      expect(text).toContain("Retry a moment later");
      expect(text).toContain("reading a response");
      expect(text).toContain("server network");
      expect(text).not.toContain("rate.json");
      expect(text).toContain("for ••••••.");
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("allocates unique final qualified aliases for anonymous linked failures with an active stop and healthy siblings on mobile", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const in10m = new Date(Date.parse(checkedAt) + 10 * 60_000).toISOString();
    const registry = AtomRegistry.make();

    const buildStopCollision = (swapped: boolean) => {
      const pureFailed = {
        id: "anon-a.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [],
          unavailable: { reason: "probeFailed" as const, message: "503" },
        },
      };
      const stopFailed = {
        id: "anon-b.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: DEVIN_RATE_LIMIT_WINDOW_ID,
              kind: "session" as const,
              label: "Rate limit",
              usedPercent: 100,
              resetsAt: in10m,
              modelIds: ["swe-stop"],
            },
          ],
          unavailable: { reason: "probeFailed" as const, message: "503" },
        },
      };
      return new Map([
        [
          EnvironmentId.make("desk-hub"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub"),
                  kind: "cliproxy" as const,
                  label: "CLI Proxy",
                  checkedAt,
                  accounts: swapped ? [stopFailed, pureFailed] : [pureFailed, stopFailed],
                },
              ],
            },
          },
        ],
      ]);
    };

    registry.set(presentationsAtom.current!, buildStopCollision(false));
    const view = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={[]}
          selectedEnvironmentIds={null}
        />
      </RegistryContext.Provider>,
    );
    try {
      const assertStopCollision = () => {
        const text = view.container.textContent ?? "";
        expect(text).toContain("CLI Proxy · Devin (1): 503");
        expect(text).toContain("CLI Proxy · Devin (2): 503");
        expect(text).not.toContain("CLI Proxy · Devin: 503");
        const statusSpan = Array.from(view.container.querySelectorAll("span")).find((span) => {
          const content = span.textContent ?? "";
          return (
            content.includes("Devin (2)") &&
            content.includes("swe-stop") &&
            !content.includes("CLI Proxy · Devin (2): 503")
          );
        });
        expect(statusSpan).toBeDefined();
        expect(text.match(/CLI Proxy · Devin \(1\): 503/g)?.length).toBe(1);
        expect(text.match(/CLI Proxy · Devin \(2\): 503/g)?.length).toBe(1);
      };
      assertStopCollision();

      runAct(() => {
        registry.set(presentationsAtom.current!, buildStopCollision(true));
      });
      assertStopCollision();

      runAct(() => {
        vi.advanceTimersByTime(10 * 60_000);
      });
      const afterExpiry = view.container.textContent ?? "";
      expect(afterExpiry).not.toContain("swe-stop");
      expect(afterExpiry).toContain("CLI Proxy · Devin (1): 503");
      expect(afterExpiry).toContain("CLI Proxy · Devin (2): 503");
      expect(afterExpiry).not.toContain("CLI Proxy · Devin: 503");
    } finally {
      view.unmount();
    }

    const buildHealthyAndFailed = (swapped: boolean) => {
      const failed = {
        id: "anon-a.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [],
          unavailable: { reason: "probeFailed" as const, message: "503" },
        },
      };
      const healthy = {
        id: "anon-b.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: DEVIN_DAILY_WINDOW_ID,
              kind: "session" as const,
              label: "Daily",
              usedPercent: 40,
              resetsAt: dailyResetsAt,
            },
          ],
        },
      };
      return new Map([
        [
          EnvironmentId.make("desk-hub"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub"),
                  kind: "cliproxy" as const,
                  label: "CLI Proxy",
                  checkedAt,
                  accounts: swapped ? [healthy, failed] : [failed, healthy],
                },
              ],
            },
          },
        ],
      ]);
    };

    navigateMock.mockReset();
    registry.set(presentationsAtom.current!, buildHealthyAndFailed(false));
    const cleanView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={[]}
          selectedEnvironmentIds={null}
        />
      </RegistryContext.Provider>,
    );
    let cleanParams: unknown;
    try {
      expect(cleanView.container.textContent ?? "").toContain("CLI Proxy · Devin: 503");
      const btn = Array.from(cleanView.container.querySelectorAll("button")).find((button) =>
        /Devin, 60% left/i.test(button.getAttribute("aria-label") ?? ""),
      );
      expect(btn).toBeDefined();
      runAct(() => {
        btn!.click();
      });
      cleanParams = navigateMock.mock.calls[0]?.[1];
    } finally {
      cleanView.unmount();
    }
    const cleanDetails = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitAccountScreen route={{ params: cleanParams } as never} />
      </RegistryContext.Provider>,
    );
    try {
      const text = cleanDetails.container.textContent ?? "";
      expect(text).toContain("Devin");
      expect(text).toContain("60% left");
      expect(text).toContain("CLI Proxy");
    } finally {
      cleanDetails.unmount();
    }

    const in20m = new Date(Date.parse(checkedAt) + 20 * 60_000).toISOString();
    const buildCombinedThree = (swapped: boolean) => {
      const pureFailed = {
        id: "anon-a.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [],
          unavailable: { reason: "probeFailed" as const, message: "503" },
        },
      };
      const stopFailed = {
        id: "anon-b.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: DEVIN_RATE_LIMIT_WINDOW_ID,
              kind: "session" as const,
              label: "Rate limit",
              usedPercent: 100,
              resetsAt: in20m,
              modelIds: ["swe-stop"],
            },
          ],
          unavailable: { reason: "probeFailed" as const, message: "503" },
        },
      };
      const readableSibling = {
        id: "anon-c.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: DEVIN_DAILY_WINDOW_ID,
              kind: "session" as const,
              label: "Daily",
              usedPercent: 40,
              resetsAt: dailyResetsAt,
            },
          ],
        },
      };
      return new Map([
        [
          EnvironmentId.make("desk-hub"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub"),
                  kind: "cliproxy" as const,
                  label: "CLI Proxy",
                  checkedAt,
                  accounts: swapped
                    ? [readableSibling, stopFailed, pureFailed]
                    : [pureFailed, stopFailed, readableSibling],
                },
              ],
            },
          },
        ],
      ]);
    };

    navigateMock.mockReset();
    registry.set(presentationsAtom.current!, buildCombinedThree(true));
    const combinedView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt) + 10 * 60_000}
          failedLabels={[]}
          selectedEnvironmentIds={null}
        />
      </RegistryContext.Provider>,
    );
    let siblingParams: unknown;
    try {
      const text = combinedView.container.textContent ?? "";
      expect(text).toContain("CLI Proxy · Devin (1): 503");
      expect(text).toContain("CLI Proxy · Devin (2): 503");
      expect(text).not.toContain("CLI Proxy · Devin: 503");
      const combinedStatusSpan = Array.from(combinedView.container.querySelectorAll("span")).find(
        (span) => {
          const content = span.textContent ?? "";
          return (
            content.includes("Devin (2)") &&
            content.includes("swe-stop") &&
            !content.includes("CLI Proxy · Devin (2): 503")
          );
        },
      );
      expect(combinedStatusSpan).toBeDefined();
      const btn = Array.from(combinedView.container.querySelectorAll("button")).find((button) =>
        /Devin \(3\), 60% left/i.test(button.getAttribute("aria-label") ?? ""),
      );
      expect(btn).toBeDefined();
      runAct(() => {
        btn!.click();
      });
      siblingParams = navigateMock.mock.calls[0]?.[1];
    } finally {
      combinedView.unmount();
    }
    const siblingDetails = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitAccountScreen route={{ params: siblingParams } as never} />
      </RegistryContext.Provider>,
    );
    try {
      const text = siblingDetails.container.textContent ?? "";
      expect(text).toContain("Devin (3)");
      expect(text).toContain("60% left");
      expect(text).toContain("CLI Proxy");
    } finally {
      siblingDetails.unmount();
      vi.useRealTimers();
    }
  });

  it("masks canonical devin-source workspace headings, report-only diagnostics, and pooled generic probe failures on mobile", () => {
    vi.useFakeTimers({ now: Date.parse(checkedAt) });
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const devinProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_devin_src"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "unknown" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: DEVIN_DAILY_WINDOW_ID,
            kind: "session",
            label: "Daily",
            usedPercent: 15,
            resetsAt: dailyResetsAt,
          },
        ],
      },
    };
    const devinSource: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("devin"),
        kind: "cliproxy",
        label: "Office · West",
        checkedAt,
        accounts: [
          {
            id: "private-secret.json",
            workspaceId: "ws-1",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 20,
                  resetsAt: dailyResetsAt,
                },
              ],
              resetCredits: { availableCount: 1, nextCreditId: "cred-ws-1" },
            },
          },
          {
            id: "private · opaque:id.json",
            workspaceId: "ws-2",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 30,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
          {
            id: "private · opaque%3Aid.json",
            workspaceId: "ws-3",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 40,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
          {
            id: "private.mid.dot.json",
            workspaceId: "ws-4",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 50,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
          {
            id: "plain-no-ws.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 60,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
          {
            id: "alice@example.com",
            workspaceId: "ws-5",
            email: "alice@example.com",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: DEVIN_DAILY_WINDOW_ID,
                  kind: "session",
                  label: "Daily",
                  usedPercent: 70,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
        ],
      },
    ];

    const collected = collectProviderUsageLimits(
      devinProvider.instanceId,
      [devinProvider],
      devinSource,
      Date.parse(checkedAt),
    );
    expect(collected).not.toBeNull();
    const multiReport: UsageLimitsReport = {
      ...collected!,
      accounts: [
        ...collected!.accounts,
        {
          id: "devin:legacy-hub:legacy-secret.json:ws-old",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · legacy-secret",
          limits: {
            checkedAt,
            windows: [],
            unavailable: {
              reason: "probeFailed",
              message: "502 reading legacy-secret.json for ws-old.",
            },
          },
        },
        {
          id: "devin:unmatched-secret.json:ws-unmatched",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Office · West · Team Lead",
          limits: {
            checkedAt,
            windows: [],
            unavailable: {
              reason: "probeFailed",
              message: "504 reading unmatched-secret.json in ws-unmatched.",
            },
          },
        },
      ],
    };
    const snapshotBefore = multiReport.accounts.map((account) => ({
      id: account.id,
      resetCreditInput: account.resetCreditInput,
    }));

    const composerView = renderIntoDiv(
      <ComposerUsageLimits
        report={multiReport}
        environmentId={envA}
        maxHeight={320}
        onClose={() => {}}
      />,
    );
    try {
      const text = composerView.container.textContent ?? "";
      expect(text).toContain("Devin· Office· West(1)");
      expect(text).toContain("Devin· Office· West(2)");
      expect(text).toContain("Devin· Office· West· Team Lead");
      expect(text).toContain("Devin· CLI Proxy");
      expect(text).toContain("in ws-unmatched.");
      expect(text).toContain("for ws-old.");
      expect(text).not.toContain("private-secret");
      expect(text).not.toContain("private · opaque:id");
      expect(text).not.toContain("private · opaque%3Aid");
      expect(text).not.toContain("private.mid.dot");
      expect(text).not.toContain("plain-no-ws");
      expect(text).not.toContain("legacy-secret");
      expect(text).not.toContain("unmatched-secret");
      expect(text).not.toContain("alice@example.com");
      const revealBtn = Array.from(composerView.container.querySelectorAll("button")).find(
        (button) => button.getAttribute("aria-label") === "Reveal account label",
      );
      expect(revealBtn).toBeDefined();
      expect(
        multiReport.accounts.map((account) => ({
          id: account.id,
          resetCreditInput: account.resetCreditInput,
        })),
      ).toEqual(snapshotBefore);
    } finally {
      composerView.unmount();
    }

    const genericFailA: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_gen_a"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      displayName: "Generic ACP",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message:
            "Generic 503 reading private · opaque:id.json and private · opaque%3Aid.json near env-b-secret.json.",
        },
      },
    };
    const genericFailB: ServerProvider = {
      ...genericFailA,
      instanceId: ProviderInstanceId.make("acpRegistry_gen_b"),
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message:
            "Generic 503 reading private-secret.json and private.mid.dot.json near env-b-secret.json.",
        },
      },
    };
    const unsupportedGeneric: ServerProvider = {
      ...genericFailA,
      instanceId: ProviderInstanceId.make("acpRegistry_gen_unsupported"),
      displayName: "Unsupported ACP",
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: { reason: "unsupported", message: "Unsupported reading private-secret.json." },
      },
    };
    const healthyGeneric: ServerProvider = {
      ...genericFailA,
      instanceId: ProviderInstanceId.make("acpRegistry_gen_healthy"),
      displayName: "Healthy ACP",
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "acp-session",
            kind: "session",
            label: "Session",
            usedPercent: 30,
            resetsAt: dailyResetsAt,
          },
        ],
      },
    };
    const registry = AtomRegistry.make();
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          envA,
          {
            entry: { target: { label: "Env A" } },
            serverConfig: {
              providers: [genericFailA, genericFailB, unsupportedGeneric, healthyGeneric],
              usageLimitSources: [
                {
                  ...devinSource[0]!,
                  accounts: [
                    ...devinSource[0]!.accounts,
                    {
                      id: "linked-generic.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "acpRegistry",
                      usageLimits: {
                        checkedAt,
                        windows: [],
                        unavailable: {
                          reason: "probeFailed",
                          message: "Linked generic error should stay suppressed.",
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
        [
          envB,
          {
            entry: { target: { label: "Env B" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub-b"),
                  kind: "cliproxy",
                  label: "Hub B",
                  checkedAt,
                  accounts: [
                    {
                      id: "env-b-secret.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin",
                      usageLimits: {
                        checkedAt,
                        windows: [
                          {
                            id: DEVIN_DAILY_WINDOW_ID,
                            kind: "session",
                            label: "Daily",
                            usedPercent: 10,
                            resetsAt: dailyResetsAt,
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]),
    );
    const poolView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={[]}
          selectedEnvironmentIds={new Set([envA])}
        />
      </RegistryContext.Provider>,
    );
    try {
      const poolText = poolView.container.textContent ?? "";
      expect(
        poolText.match(/Generic ACP: Generic 503 reading .*? near env-b-secret\.json\./g),
      ).toHaveLength(2);
      expect(poolText).toContain("70% left");
      expect(poolText).not.toContain("private · opaque:id");
      expect(poolText).not.toContain("private · opaque%3Aid");
      expect(poolText).not.toContain("private-secret");
      expect(poolText).not.toContain("private.mid.dot");
      expect(poolText).not.toContain("Unsupported ACP");
      expect(poolText).not.toContain("Linked generic error should stay suppressed.");
    } finally {
      poolView.unmount();
      vi.useRealTimers();
    }
  });
});
