import {
  EnvironmentId,
  officialAcpRegistryIconUrlForAgentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UsageLimitsReport,
} from "@egresscode/contracts";
import { DEVIN_RATE_LIMIT_WINDOW_ID } from "@egresscode/shared/usageLimits";
import { Atom, AtomRegistry } from "effect/reactivity";
import { RegistryContext } from "@effect/atom-react";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const { presentationsAtom } = vi.hoisted(() => ({
  presentationsAtom: {} as {
    current?: ReturnType<typeof Atom.make<ReadonlyMap<EnvironmentId, unknown>>>;
  },
}));
presentationsAtom.current = Atom.make<ReadonlyMap<EnvironmentId, unknown>>(new Map());

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn() }),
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
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => Date.parse(checkedAt) }));

import { ComposerUsageLimits } from "./ComposerUsageLimits";
import { UsageLimitsSection } from "../usage/UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";
const devinIconUrl = officialAcpRegistryIconUrlForAgentId("devin");

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

function renderIntoDiv(element: ReactNode): { container: HTMLDivElement; unmount: () => void } {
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

describe("mobile Devin usage limits views", () => {
  it("renders Devin label, Devin icon URL, rate-limited copy, and countdown in ComposerUsageLimits", () => {
    const report: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: "acpRegistry_devin",
          driver: ProviderDriverKind.make("acpRegistry"),
          label: "Devin [acpRegistry_devin]",
          instanceId: ProviderInstanceId.make("acpRegistry_devin"),
          displayName: "Devin",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: "2026-10-25T16:10:00.000Z",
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
      expect(container.textContent).not.toContain("ACP Registry");
      expect(container.textContent).toContain("Rate limit");
      expect(container.textContent).toContain("0% left");
      expect(container.textContent).toContain("Requests are blocked until the limit resets.");
      expect(container.textContent).toContain("resets in 10m");
      const icon = container.querySelector('[data-testid="provider-icon"]');
      expect(icon?.getAttribute("data-provider")).toBe("acpRegistry");
      expect(icon?.getAttribute("data-icon-url")).toBe(devinIconUrl);
    } finally {
      unmount();
    }
  });

  it("renders Devin heading, Devin icon URL, and active vs rate-limited copy in mobile UsageLimitsPooled", () => {
    const makeDevin = (usedPercent: number, resetsAt?: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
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
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent,
            ...(resetsAt ? { resetsAt } : {}),
          },
        ],
      },
    });
    const registry = AtomRegistry.make();
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          EnvironmentId.make("desk"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: { providers: [makeDevin(0)] },
          },
        ],
      ]),
    );
    const activeView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={[]}
          selectedEnvironmentIds={null}
        />
      </RegistryContext.Provider>,
    );
    try {
      expect(activeView.container.textContent).toContain("Devin");
      expect(activeView.container.textContent).not.toContain("ACP Registry");
      expect(activeView.container.textContent).toContain("Rate limit");
      expect(activeView.container.textContent).toContain("100% left");
      expect(activeView.container.textContent).toContain(
        "Requests are not currently rate limited.",
      );
      const icon = activeView.container.querySelector('[data-testid="provider-icon"]');
      expect(icon?.getAttribute("data-provider")).toBe("acpRegistry");
      expect(icon?.getAttribute("data-icon-url")).toBe(devinIconUrl);
    } finally {
      activeView.unmount();
    }

    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          EnvironmentId.make("desk"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: { providers: [makeDevin(100, "2026-10-25T16:10:00.000Z")] },
          },
        ],
      ]),
    );
    const limitedView = renderIntoDiv(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          now={Date.parse(checkedAt)}
          failedLabels={[]}
          selectedEnvironmentIds={null}
        />
      </RegistryContext.Provider>,
    );
    try {
      expect(limitedView.container.textContent).toContain("Devin");
      expect(limitedView.container.textContent).not.toContain("ACP Registry");
      expect(limitedView.container.textContent).toContain("0% left");
      expect(limitedView.container.textContent).toContain(
        "Requests are blocked until the limit resets.",
      );
      expect(limitedView.container.textContent).toContain("10m");
    } finally {
      limitedView.unmount();
    }
  });
});
