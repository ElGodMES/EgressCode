import { T, useGT } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import {
  AuthSettingsWriteScope,
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_USAGE_SAVER_SETTINGS,
  EXECUTION_MODES,
  USAGE_SAVER_MODES,
  isManagedSettingPath,
  type AdaptiveExecutionSettings,
  type CapabilityTogglePolicy,
  type ExecutionMode,
  type ReservationConflictMode,
  type ServerSettingsPatch,
  type UsageSaverMode,
  type UsageSaverSettings,
} from "@egresscode/contracts";
import { useEnvironmentsWithScope } from "../../state/session";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import type { ComponentProps } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { supportsSharedSettingsSync } from "@egresscode/client-runtime/state/shared-settings";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { planAutoSettleSettingsSync, type AutoSettleSettings } from "./autoSettleSettingsSync";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";

export function SettingsLabsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt("Labs")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <MachineBetaSection
          title={gt("Linked environments")}
          icon="link"
          capability="peerLinks"
          setting="linkedEnvironmentsEnabled"
          description={gt(
            "Let agents on a machine work on your other machines, and theirs on it. Turn it on for each machine. While off, nothing new starts over a link; running tasks finish.",
          )}
        />
        <MachineBetaSection
          title={gt("Fast worktree checkout")}
          icon="bolt.circle"
          capability="fastWorktreeCheckout"
          setting="fastWorktreeCheckout"
          description={gt(
            "On a Mac, clone new worktrees from a checkout cached in the EC home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
          )}
        />
      </ScrollView>
    </SettingsScreen>
  );
}

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

/**
 * Usage-limit and auto-settle rows. The Threads page owns their writes, so they share its queue
 * with the page's other project overrides, and their project override reset.
 */
export function AutoSettleSettingsRows(props: {
  readonly write: (patch: ServerSettingsPatch) => void;
  readonly pending: boolean;
}) {
  const gt = useGT();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;

  const projectMembers = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const displayTargets = resolveMobileSettingsTargets(
    selectedTargets.filter(supportsSharedSettingsSync),
    projectMembers,
  );
  // The page saves to all its targets, so any read-only one blocks the save.
  const canWriteSettings =
    displayTargets.length > 0 &&
    resolveMobileSettingsTargets(selectedTargets, projectMembers).every((target) =>
      writableEnvironments.has(target.environment.environmentId),
    );
  const reference = displayTargets[0] ?? null;
  const referenceSettings = reference?.settings ?? null;

  if (reference === null || referenceSettings === null) {
    return null;
  }

  const writeToAll = (
    patch: Partial<AutoSettleSettings> & {
      autoResumeLimitedThreads?: boolean;
      snoozeLimitedThreads?: boolean;
    },
  ) => props.write(patch);

  const { patch: autoSettlePatch, mismatches } = planAutoSettleSettingsSync(
    {
      environmentId: reference.environment.environmentId,
      projectId: reference.projectId,
      settings: referenceSettings,
    },
    displayTargets.map((target) => ({
      environmentId: target.environment.environmentId,
      projectId: target.projectId,
      label: target.environment.label,
      settings: target.settings,
    })),
  );

  const disabled = !canWriteSettings || props.pending;
  const disabledFor = (...keys: string[]) =>
    disabled || managedSettingReason(displayTargets, keys) !== undefined;
  const afterDays = referenceSettings.sidebarAutoSettleAfterDays;
  const adaptiveExecution =
    referenceSettings.adaptiveExecution ?? DEFAULT_ADAPTIVE_EXECUTION_SETTINGS;
  const usageSaver = referenceSettings.usageSaver ?? DEFAULT_USAGE_SAVER_SETTINGS;
  const adaptiveFooter = managedSettingReason(displayTargets, ["adaptiveExecution"]);
  const usageSaverFooter = managedSettingReason(displayTargets, ["usageSaver"]);

  return (
    <View className="gap-6">
      <AdaptiveExecutionSettingsSection
        adaptiveExecution={adaptiveExecution}
        usageSaver={usageSaver}
        adaptiveFooter={adaptiveFooter}
        usageSaverFooter={usageSaverFooter}
        disabled={disabled}
        adaptiveDisabled={disabledFor("adaptiveExecution")}
        usageSaverDisabled={disabledFor("usageSaver")}
        onWrite={(patch) => props.write(patch)}
      />
      {!projectSelected ? (
        <SettingsSection title={gt("Usage limits")}>
          <SettingsSwitchRow
            icon="clock"
            label={gt("Resume after usage limits")}
            subtitle={gt(
              "Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.",
            )}
            value={uniformMobileSetting(displayTargets, "autoResumeLimitedThreads")}
            disabled={disabledFor("autoResumeLimitedThreads")}
            onValueChange={(value) => writeToAll({ autoResumeLimitedThreads: value })}
          />
          <SettingsSwitchRow
            icon="clock"
            label={gt("Snooze until limits reset")}
            subtitle={gt(
              "Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.",
            )}
            value={uniformMobileSetting(displayTargets, "snoozeLimitedThreads")}
            disabled={disabledFor("snoozeLimitedThreads")}
            onValueChange={(value) => writeToAll({ snoozeLimitedThreads: value })}
          />
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt("Auto-settle")}>
        <SettingsSwitchRow
          icon="arrow.triangle.branch"
          label={gt("Auto-settle merged threads")}
          value={referenceSettings.sidebarAutoSettleOnMerge}
          disabled={disabledFor("sidebarAutoSettleOnMerge")}
          onValueChange={(value) => writeToAll({ sidebarAutoSettleOnMerge: value })}
        />
        <SettingsSwitchRow
          icon="clock"
          label={gt("Auto-settle inactive threads")}
          value={afterDays !== null}
          disabled={disabledFor("sidebarAutoSettleAfterDays")}
          onValueChange={(value) =>
            writeToAll({ sidebarAutoSettleAfterDays: value ? AUTO_SETTLE_DEFAULT_DAYS : null })
          }
        />
        {afterDays !== null ? (
          <View className="flex-row items-center gap-4 px-4 py-4 android:min-h-14 android:py-3">
            <View className="w-[22px] android:w-6" />
            <Text className="flex-1 text-foreground text-lg android:text-base">
              <T>Inactive days</T>
            </Text>
            <AutoSettleDaysField
              value={afterDays}
              disabled={disabledFor("sidebarAutoSettleAfterDays")}
              onValueChange={(value) => writeToAll({ sidebarAutoSettleAfterDays: value })}
            />
          </View>
        ) : null}
      </SettingsSection>
      {!props.pending && mismatches.length > 0 ? (
        <SettingsSection title={gt("Across environments")}>
          <View className="gap-3 p-4">
            <Text className="text-base text-foreground">
              <T>Auto-settle defaults differ</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              {mismatches.map((mismatch) => mismatch.label).join(", ")}
            </Text>
            <Button
              label={gt("Apply auto-settle defaults")}
              tone="secondary"
              disabled={disabledFor("sidebarAutoSettleOnMerge", "sidebarAutoSettleAfterDays")}
              onPress={() => writeToAll(autoSettlePatch)}
            />
          </View>
        </SettingsSection>
      ) : null}
    </View>
  );
}

const CAPABILITY_POLICY_VALUES: readonly CapabilityTogglePolicy[] = [
  "auto",
  "enabled",
  "disabled",
];

const CUSTOM_TOKEN_BUDGET_PRESETS: readonly (number | undefined)[] = [
  undefined,
  50_000,
  100_000,
  250_000,
  500_000,
];

export interface AdaptiveExecutionSettingsSectionProps {
  readonly adaptiveExecution: AdaptiveExecutionSettings;
  readonly usageSaver: UsageSaverSettings;
  readonly adaptiveFooter?: string | undefined;
  readonly usageSaverFooter?: string | undefined;
  readonly disabled: boolean;
  readonly adaptiveDisabled?: boolean | undefined;
  readonly usageSaverDisabled?: boolean | undefined;
  readonly onWrite: (patch: Pick<ServerSettingsPatch, "adaptiveExecution" | "usageSaver">) => void;
}

export function AdaptiveExecutionSettingsSection(props: AdaptiveExecutionSettingsSectionProps) {
  const gt = useGT();
  const adaptiveDisabled = props.disabled || props.adaptiveDisabled === true;
  const usageSaverDisabled = props.disabled || props.usageSaverDisabled === true;
  const { adaptiveExecution, usageSaver } = props;

  const updateAdaptive = (next: AdaptiveExecutionSettings) =>
    props.onWrite({ adaptiveExecution: next });

  const executionModeCopy = (mode: ExecutionMode): { label: string; description: string } => {
    switch (mode) {
      case "auto":
        return {
          label: gt("Automatic", { $context: "execution strategy mode" }),
          description: gt("Select single agent, augmented, team, or hybrid per turn."),
        };
      case "native":
        return {
          label: gt("Single agent", { $context: "execution strategy mode" }),
          description: gt("Direct provider execution without extra orchestration."),
        };
      case "augmented":
        return {
          label: gt("Augmented agent", { $context: "execution strategy mode" }),
          description: gt("Single agent with selective scratchpad and checklist tools."),
        };
      case "team":
        return {
          label: gt("Orchestrator team", { $context: "execution strategy mode" }),
          description: gt("Multi-agent delegation with shared state and review."),
        };
      case "hybrid":
        return {
          label: gt("Hybrid adaptive", { $context: "execution strategy mode" }),
          description: gt("Start lean and escalate to a team when scope or risk grows."),
        };
      case "manual":
        return {
          label: gt("Manual policy", { $context: "execution strategy mode" }),
          description: gt("Follow the explicit capability policies configured below."),
        };
    }
  };

  const capabilityPolicyLabel = (policy: CapabilityTogglePolicy): string => {
    switch (policy) {
      case "auto":
        return gt("Auto");
      case "enabled":
        return gt("On");
      case "disabled":
        return gt("Off");
    }
  };

  const capabilityRows: readonly {
    readonly key: keyof AdaptiveExecutionSettings["capabilities"];
    readonly label: string;
    readonly description: string;
  }[] = [
    {
      key: "scratchpadPolicy",
      label: gt("Scratchpad"),
      description: gt("Shared findings, decisions, and handoff notes."),
    },
    {
      key: "checklistPolicy",
      label: gt("Checklist"),
      description: gt("Structured subtask DAG with verification tracking."),
    },
    {
      key: "teamPolicy",
      label: gt("Agent team"),
      description: gt("Orchestrator delegation to specialist subagents."),
    },
  ];

  const reservationChoices: readonly {
    readonly mode: ReservationConflictMode;
    readonly label: string;
    readonly description: string;
  }[] = [
    {
      mode: "warn",
      label: gt("Advisory (Warn)"),
      description: gt("Warn on overlapping file reservations without blocking writes."),
    },
    {
      mode: "enforce",
      label: gt("Enforce (Block)"),
      description: gt("Block overlapping writes to files reserved by another thread."),
    },
  ];

  return (
    <View className="gap-6">
      <SettingsSection title={gt("Execution mode")} footer={props.adaptiveFooter}>
        {EXECUTION_MODES.map((mode, index) => {
          const copy = executionModeCopy(mode);
          return (
            <ListChoiceRow
              key={mode}
              label={copy.label}
              description={copy.description}
              selected={adaptiveExecution.executionMode === mode}
              separated={index > 0}
              disabled={adaptiveDisabled}
              onPress={() => updateAdaptive({ ...adaptiveExecution, executionMode: mode })}
            />
          );
        })}
      </SettingsSection>

      <SettingsSection title={gt("Capability policies")} footer={props.adaptiveFooter}>
        {capabilityRows.map((row, index) => {
          const selectedPolicy = adaptiveExecution.capabilities[row.key];
          return (
            <View
              key={row.key}
              className={
                index === 0
                  ? "min-w-0 gap-2.5 px-4 py-3"
                  : "min-w-0 gap-2.5 border-t border-border-subtle px-4 py-3"
              }
            >
              <View className="min-w-0 gap-0.5">
                <Text className="text-base font-ec-medium text-foreground">{row.label}</Text>
                <Text className="text-xs leading-normal text-foreground-muted">
                  {row.description}
                </Text>
              </View>
              <View className="min-w-0 flex-row flex-wrap items-center gap-1.5">
                {CAPABILITY_POLICY_VALUES.map((policy) => {
                  const selected = selectedPolicy === policy;
                  return (
                    <Pressable
                      key={`${row.key}:${policy}`}
                      accessibilityRole="radio"
                      accessibilityLabel={gt("{capability}: {policy}", {
                        capability: row.label,
                        policy: capabilityPolicyLabel(policy),
                      })}
                      accessibilityState={{ checked: selected, disabled: adaptiveDisabled }}
                      disabled={adaptiveDisabled}
                      onPress={() =>
                        updateAdaptive({
                          ...adaptiveExecution,
                          capabilities: {
                            ...adaptiveExecution.capabilities,
                            [row.key]: policy,
                          },
                        })
                      }
                      className={
                        selected
                          ? "min-h-[36px] items-center justify-center rounded-full border border-primary bg-primary px-3 py-1.5"
                          : "min-h-[36px] items-center justify-center rounded-full border border-border bg-subtle px-3 py-1.5"
                      }
                    >
                      <Text
                        className={
                          selected
                            ? "text-xs font-ec-bold text-primary-foreground"
                            : "text-xs font-ec-medium text-foreground-secondary"
                        }
                      >
                        {capabilityPolicyLabel(policy)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          );
        })}
      </SettingsSection>

      <SettingsSection title={gt("Reservation conflict mode")} footer={props.adaptiveFooter}>
        {reservationChoices.map((choice, index) => (
          <ListChoiceRow
            key={choice.mode}
            label={choice.label}
            description={choice.description}
            selected={adaptiveExecution.orchestrationPolicy.reservationConflictMode === choice.mode}
            separated={index > 0}
            disabled={adaptiveDisabled}
            onPress={() =>
              updateAdaptive({
                ...adaptiveExecution,
                orchestrationPolicy: {
                  ...adaptiveExecution.orchestrationPolicy,
                  reservationConflictMode: choice.mode,
                },
              })
            }
          />
        ))}
        <SettingsSwitchRow
          icon="bolt.circle"
          label={gt("Dynamic escalation")}
          subtitle={gt("Allow hybrid runs to escalate or de-escalate mid-turn.")}
          value={adaptiveExecution.orchestrationPolicy.allowDynamicEscalation}
          disabled={adaptiveDisabled}
          onValueChange={(value) =>
            updateAdaptive({
              ...adaptiveExecution,
              orchestrationPolicy: {
                ...adaptiveExecution.orchestrationPolicy,
                allowDynamicEscalation: value,
              },
            })
          }
        />
      </SettingsSection>

      <UsageSaverSettingsSection
        usageSaver={usageSaver}
        defaultParallelAgents={adaptiveExecution.orchestrationPolicy.maxParallelAgents}
        footer={props.usageSaverFooter}
        disabled={usageSaverDisabled}
        onChange={(next) => props.onWrite({ usageSaver: next })}
      />
    </View>
  );
}

function UsageSaverSettingsSection(props: {
  readonly usageSaver: UsageSaverSettings;
  readonly defaultParallelAgents: number;
  readonly footer?: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (next: UsageSaverSettings) => void;
}) {
  const gt = useGT();
  const { usageSaver, defaultParallelAgents, footer, disabled, onChange } = props;

  const usageSaverCopy = (mode: UsageSaverMode): { label: string; description: string } => {
    switch (mode) {
      case "efficiency-first":
        return {
          label: gt("Efficiency first", { $context: "usage saver preference" }),
          description: gt("Minimize overhead, favor native mode, and compact earlier."),
        };
      case "balanced":
        return {
          label: gt("Balanced", { $context: "usage saver preference" }),
          description: gt("Default balance of speed, token cost, and verification."),
        };
      case "quality-first":
        return {
          label: gt("Quality first", { $context: "usage saver preference" }),
          description: gt("Deeper verification and structured planning on complex work."),
        };
      case "maximum-verification":
        return {
          label: gt("Maximum verification", { $context: "usage saver preference" }),
          description: gt("Require independent verification and extra review rounds."),
        };
      case "custom":
        return {
          label: gt("Custom budget", { $context: "usage saver preference" }),
          description: gt("Apply explicit token and parallel subagent limits."),
        };
    }
  };

  const customParallelSubagents =
    usageSaver.customBudget?.maxParallelSubagents ?? defaultParallelAgents;
  const customMaxTotalTokens = usageSaver.customBudget?.maxTotalTokens;

  return (
    <SettingsSection title={gt("Usage saver")} footer={footer}>
      {USAGE_SAVER_MODES.map((mode, index) => {
        const copy = usageSaverCopy(mode);
        return (
          <ListChoiceRow
            key={mode}
            label={copy.label}
            description={copy.description}
            selected={usageSaver.mode === mode}
            separated={index > 0}
            disabled={disabled}
            onPress={() => onChange({ ...usageSaver, mode })}
          />
        );
      })}
      <SettingsSwitchRow
        icon="checkmark.circle"
        label={gt("Preserve verification quality")}
        subtitle={gt(
          "Never skip required tests, typechecks, or review gates when reducing usage.",
        )}
        value={usageSaver.preserveVerificationQuality}
        disabled={disabled}
        onValueChange={(value) => onChange({ ...usageSaver, preserveVerificationQuality: value })}
      />
      {usageSaver.mode === "custom" ? (
        <View className="min-w-0 gap-3 border-t border-border-subtle px-4 py-3">
          <View className="min-w-0 flex-row flex-wrap items-center justify-between gap-2">
            <View className="min-w-0 flex-1">
              <Text className="text-sm font-ec-medium text-foreground">
                <T>Max parallel subagents</T>
              </Text>
              <Text className="text-2xs text-foreground-muted">
                <T>Range: 1 to 16 concurrent subagents.</T>
              </Text>
            </View>
            <View className="flex-row items-center gap-2">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Decrease max parallel subagents")}
                disabled={disabled || customParallelSubagents <= 1}
                onPress={() =>
                  onChange({
                    ...usageSaver,
                    customBudget: {
                      ...usageSaver.customBudget,
                      maxParallelSubagents: Math.max(1, customParallelSubagents - 1),
                    },
                  })
                }
                className="min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-border bg-subtle"
              >
                <Text className="text-base font-ec-bold text-foreground">-</Text>
              </Pressable>
              <Text className="min-w-[28px] text-center text-sm font-ec-bold tabular-nums text-foreground">
                {String(customParallelSubagents)}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Increase max parallel subagents")}
                disabled={disabled || customParallelSubagents >= 16}
                onPress={() =>
                  onChange({
                    ...usageSaver,
                    customBudget: {
                      ...usageSaver.customBudget,
                      maxParallelSubagents: Math.min(16, customParallelSubagents + 1),
                    },
                  })
                }
                className="min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-border bg-subtle"
              >
                <Text className="text-base font-ec-bold text-foreground">+</Text>
              </Pressable>
            </View>
          </View>

          <View className="min-w-0 gap-1.5">
            <Text className="text-sm font-ec-medium text-foreground">
              <T>Max total tokens</T>
            </Text>
            <View className="min-w-0 flex-row flex-wrap items-center gap-1.5">
              {CUSTOM_TOKEN_BUDGET_PRESETS.map((preset) => {
                const selected = customMaxTotalTokens === preset;
                const label =
                  preset === undefined
                    ? gt("No limit")
                    : gt("{count}k", { count: String(Math.round(preset / 1_000)) });
                return (
                  <Pressable
                    key={preset === undefined ? "unlimited" : String(preset)}
                    accessibilityRole="radio"
                    accessibilityLabel={gt("Max total tokens: {label}", { label })}
                    accessibilityState={{ checked: selected, disabled }}
                    disabled={disabled}
                    onPress={() => {
                      const nextBudget = { ...usageSaver.customBudget };
                      if (preset === undefined) {
                        delete nextBudget.maxTotalTokens;
                      } else {
                        nextBudget.maxTotalTokens = preset;
                      }
                      onChange({
                        ...usageSaver,
                        customBudget: nextBudget,
                      });
                    }}
                    className={
                      selected
                        ? "min-h-[36px] items-center justify-center rounded-full border border-primary bg-primary px-3 py-1.5"
                        : "min-h-[36px] items-center justify-center rounded-full border border-border bg-subtle px-3 py-1.5"
                    }
                  >
                    <Text
                      className={
                        selected
                          ? "text-xs font-ec-bold tabular-nums text-primary-foreground"
                          : "text-xs font-ec-medium tabular-nums text-foreground-secondary"
                      }
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>
      ) : null}
    </SettingsSection>
  );
}

export function WorkingSectionSettings() {
  const gt = useGT();
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const workingShelfEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.workingShelfEnabled !== false;

  return (
    <View className="gap-3">
      <SettingsSection title={gt("Sidebar")}>
        <SettingsSwitchRow
          icon="bolt.circle"
          label={gt("Working section")}
          value={workingShelfEnabled}
          onValueChange={(value) => savePreferences({ workingShelfEnabled: value })}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Fold working and monitoring threads into a Working section. They return to the top of the
          list when they need you. While this is on, active threads are ordered by time and cannot
          be moved.
        </T>
      </Text>
    </View>
  );
}

export function NewThreadSettingsSection() {
  const gt = useGT();
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const useLastProject =
    AsyncResult.isSuccess(preferences) && preferences.value.useLastProjectForNewThreads !== false;

  return (
    <SettingsSection title={gt("New threads")}>
      <SettingsSwitchRow
        icon="square.and.pencil"
        label={gt("Use last project")}
        subtitle={gt("Start new threads in the last project you used on this device.")}
        value={useLastProject}
        onValueChange={(value) => savePreferences({ useLastProjectForNewThreads: value })}
      />
    </SettingsSection>
  );
}

type MachineBetaSetting = "linkedEnvironmentsEnabled" | "fastWorktreeCheckout";

/** One switch per connected machine that offers the beta, since each machine's own setting decides. */
function MachineBetaSection({
  title,
  icon,
  capability,
  setting,
  description,
}: {
  readonly title: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly capability: "peerLinks" | "fastWorktreeCheckout";
  readonly setting: MachineBetaSetting;
  readonly description: string;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities[capability] === true,
  );
  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `${setting} beta update`,
    reportFailure: true,
  });
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt("Beta: {feature}", { feature: title })}>
        {supported.map((environment) => {
          const policy = environment.serverConfig?.managedPolicy;
          const managed = isManagedSettingPath(policy, setting);
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon={icon}
              label={environment.label}
              {...(managed
                ? {
                    subtitle: gt("Managed by {organization}.", {
                      organization: policy?.organization,
                    }),
                  }
                : {})}
              value={environment.serverConfig?.settings[setting] === true}
              disabled={managed || !writable.has(environment.environmentId)}
              onValueChange={(value) =>
                void updateSettings({
                  environmentId: environment.environmentId,
                  input: {
                    patch:
                      setting === "linkedEnvironmentsEnabled"
                        ? { linkedEnvironmentsEnabled: value }
                        : { fastWorktreeCheckout: value },
                  },
                })
              }
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">{description}</Text>
    </View>
  );
}
