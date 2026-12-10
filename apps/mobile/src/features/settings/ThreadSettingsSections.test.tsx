import { DEFAULT_SERVER_SETTINGS, ProjectId, ServerSettingsPatch } from "@egresscode/contracts";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { applyServerSettingsPatch } from "@egresscode/shared/serverSettings";
import * as Schema from "effect/Schema";
import { createContext, useContext, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { AdaptiveExecutionSettingsSection } from "./ThreadSettingsSections";

const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const NativeActions = createContext<Map<string, () => void> | null>(null);

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => {
    const actions = useContext(NativeActions);
    if (accessibilityLabel !== undefined && !disabled) actions?.set(accessibilityLabel, onPress);
    return null;
  },
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    onValueChange,
  }: {
    label: string;
    onValueChange: (value: boolean) => void;
  }) => {
    useContext(NativeActions)?.set(label, () => onValueChange(false));
    return null;
  },
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: () => null }));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: () => null }));
vi.mock("../../state/session", () => ({ useEnvironmentsWithScope: vi.fn() }));
vi.mock("../../state/environments", () => ({ useEnvironments: vi.fn() }));
vi.mock("../../state/preferences", () => ({}));
vi.mock("../../state/server", () => ({}));
vi.mock("../../state/use-atom-command", () => ({}));
vi.mock("./settings-environment-filter", () => ({}));
vi.mock("react-native-safe-area-context", () => ({}));

function setup() {
  const actions = new Map<string, () => void>();
  const onWrite =
    vi.fn<(patch: Pick<ServerSettingsPatch, "adaptiveExecution" | "usageSaver">) => void>();
  const usageSaver = {
    mode: "custom" as const,
    preserveVerificationQuality: true,
    customBudget: { maxTotalTokens: 9000, maxCostUsd: 5 },
  };

  renderToStaticMarkup(
    <NativeActions.Provider value={actions}>
      <AdaptiveExecutionSettingsSection
        adaptiveExecution={DEFAULT_SERVER_SETTINGS.adaptiveExecution}
        usageSaver={usageSaver}
        disabled={false}
        onWrite={onWrite}
      />
    </NativeActions.Provider>,
  );
  return {
    press(label: string) {
      const action = actions.get(label);
      expect(action).toBeDefined();
      action!();
      expect(onWrite).toHaveBeenCalledTimes(1);
      return onWrite.mock.calls[0]![0];
    },
    usageSaver,
  };
}

it("explicitly clears the project's 9,000-token cap when No limit is selected on iPhone", () => {
  const screen = setup();
  const projectId = ProjectId.make("phone-budget");
  const before = {
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsOverrides: { [projectId]: { usageSaver: screen.usageSaver } },
  };
  const input = screen.press("Max total tokens: No limit");
  const patch = decodePatch(
    JSON.parse(
      JSON.stringify({
        projectSettingsOverrides: { [projectId]: input },
      }),
    ),
  );
  const saved = applyServerSettingsPatch(before, patch);

  expect(
    resolveProjectSettings(saved, projectId).settings.usageSaver.customBudget?.maxTotalTokens,
  ).toBeUndefined();
  expect(input.usageSaver?.customBudget).toStrictEqual({ maxTotalTokens: null });
  expect(resolveProjectSettings(saved, projectId).settings.usageSaver.customBudget).toStrictEqual({
    maxCostUsd: 5,
  });
});

it("preserves different machine policies when clearing the token limit on iPhone", () => {
  const screen = setup();
  const otherUsageSaver = {
    mode: "maximum-verification" as const,
    preserveVerificationQuality: false,
    customBudget: { maxTotalTokens: 18000, maxCostUsd: 7 },
  };
  const input = screen.press("Max total tokens: No limit");

  for (const usageSaver of [screen.usageSaver, otherUsageSaver]) {
    const saved = applyServerSettingsPatch(
      { ...DEFAULT_SERVER_SETTINGS, usageSaver },
      decodePatch(input),
    );
    expect(saved.usageSaver).toStrictEqual({
      mode: usageSaver.mode,
      preserveVerificationQuality: usageSaver.preserveVerificationQuality,
      customBudget: { maxCostUsd: usageSaver.customBudget.maxCostUsd },
    });
  }
  expect(input).toStrictEqual({ usageSaver: { customBudget: { maxTotalTokens: null } } });
});

it("does not copy the reference machine's caps when toggling verification on iPhone", () => {
  const screen = setup();
  const input = screen.press("Preserve verification quality");
  expect(input).toStrictEqual({
    usageSaver: { preserveVerificationQuality: false },
  });
  const otherBudget = { maxTotalTokens: 18000, maxCostUsd: 7 };
  const saved = applyServerSettingsPatch(
    {
      ...DEFAULT_SERVER_SETTINGS,
      usageSaver: { ...screen.usageSaver, customBudget: otherBudget },
    },
    input,
  );
  expect(saved.usageSaver.customBudget).toStrictEqual(otherBudget);
});
