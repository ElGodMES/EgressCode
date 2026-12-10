import {
  DEFAULT_USAGE_SAVER_SETTINGS,
  USAGE_SAVER_MODES,
  type EnvironmentId,
  type UnifiedSettings,
  type UsageSaverCustomBudget,
  type UsageSaverMode,
} from "@egresscode/contracts";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";
import { useSearchableSetting } from "./settingsSearch";
import type { ScopedSettingsPatch } from "./scopedSettings";
import {
  SettingResetButton,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
} from "./settingsLayout";

const CLI_PROXY_NAME = "CLI Proxy";
const USAGE_SAVER_BUDGETS_ID = "usage-saver-budgets";

function parseBudgetValue(field: keyof UsageSaverCustomBudget, raw: string): number | undefined {
  if (raw.trim() === "") return undefined;
  if (field === "maxCostUsd") {
    const value = Number.parseFloat(raw);
    return Number.isFinite(value) && value >= 0 ? Math.round(value * 10_000) / 10_000 : undefined;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 1) return undefined;
  return field === "maxParallelSubagents" ? Math.min(16, value) : value;
}

export function UsageProviderSettings({
  environmentId,
  environmentLabel,
  sources,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [adding, setAdding] = useState(false);
  const entries = Object.entries(sources);

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-providers")}
        headerAction={
          !readOnly ? (
            <Button size="xs" variant="outline" onClick={() => setAdding(true)}>
              <PlusIcon className="size-3" aria-hidden />
              <T>Add hub</T>
            </Button>
          ) : null
        }
      >
        {entries.length === 0 ? (
          <SettingsRow title={gt("No hubs configured.")} />
        ) : (
          entries.map(([id, source]) => {
            const label = source.label?.trim() || source.url;
            return (
              <SettingsRow
                key={id}
                title={label}
                description={
                  <span className="break-all">
                    {source.enabled
                      ? CLI_PROXY_NAME
                      : gt("{name} · Disabled", { name: CLI_PROXY_NAME })}
                    {label !== source.url ? ` · ${source.url}` : ""}
                  </span>
                }
                control={
                  !readOnly ? (
                    <RemoveUsageProviderButton
                      label={label}
                      onConfirm={() => updateSettings({ usageLimitSources: { [id]: null } })}
                    />
                  ) : null
                }
              />
            );
          })
        )}
      </SettingsSection>

      {adding && !readOnly ? (
        <AddUsageLimitSourceDialog
          open
          onOpenChange={setAdding}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </>
  );
}

export function TeamExecutionBudgets() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const usageSaver = useScopedSettings((settings) => settings.usageSaver);
  const mixed = useScopedSettingsMixed(["usageSaver"]);
  const readOnly = !useScopedSettingsWriteAllowed();
  const updateSettings = useUpdateScopedSettings();
  const usageSaverDirty =
    mixed ||
    usageSaver.mode !== DEFAULT_USAGE_SAVER_SETTINGS.mode ||
    usageSaver.preserveVerificationQuality !==
      DEFAULT_USAGE_SAVER_SETTINGS.preserveVerificationQuality ||
    (usageSaver.customBudget !== undefined && Object.keys(usageSaver.customBudget).length > 0);

  const updateUsageSaver = (next: NonNullable<ScopedSettingsPatch["usageSaver"]>) => {
    if (readOnly) return;
    updateSettings({ usageSaver: next });
  };

  const usageSaverModeLabel = (mode: UsageSaverMode) => {
    switch (mode) {
      case "efficiency-first":
        return gt("Efficiency first");
      case "balanced":
        return gt("Balanced");
      case "quality-first":
        return gt("Quality first");
      case "maximum-verification":
        return gt("Maximum verification");
      case "custom":
        return gt("Custom budget");
    }
  };

  const usageSaverModeDescription = (mode: UsageSaverMode) => {
    switch (mode) {
      case "efficiency-first":
        return gt(
          "Prefers native single-agent execution and compacts idle threads before prompt cache expires to conserve tokens.",
        );
      case "balanced":
        return gt(
          "Scales orchestration capabilities with task complexity while keeping token overhead bounded.",
        );
      case "quality-first":
        return gt(
          "Allows broader parallelism and review rounds on complex changes for higher solution quality.",
        );
      case "maximum-verification":
        return gt(
          "Prioritizes independent verification and review rounds. Verification checks remain strictly enforced.",
        );
      case "custom":
        return gt(
          "Applies your explicit token, duration, MCP call, cost, and subagent limits below.",
        );
    }
  };

  const isMaxVerification = usageSaver.mode === "maximum-verification";
  const isCustom = usageSaver.mode === "custom";
  const customBudget = usageSaver.customBudget;

  return (
    <SettingsSection {...searchableSetting("usage-saver")}>
      <SettingsSearchTarget id={isCustom ? undefined : USAGE_SAVER_BUDGETS_ID}>
        <SettingsRow
          serverScoped
          settingKeys={["usageSaver"]}
          mixed={mixed}
          {...searchableSetting("usage-saver-mode")}
          description={usageSaverModeDescription(usageSaver.mode)}
          resetAction={
            usageSaverDirty && !readOnly ? (
              <SettingResetButton
                ariaLabel={gt("usage saver")}
                onClick={() =>
                  updateUsageSaver({ ...DEFAULT_USAGE_SAVER_SETTINGS, customBudget: null })
                }
              />
            ) : null
          }
          control={
            <Select
              value={usageSaver.mode}
              disabled={readOnly}
              onValueChange={(value) => {
                if (value === null) return;
                updateUsageSaver({ mode: value as UsageSaverMode });
              }}
            >
              <SelectTrigger
                aria-label={gt("Usage saver mode")}
                size="sm"
                className="w-full sm:w-56"
              >
                <SelectValue>{usageSaverModeLabel(usageSaver.mode)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {USAGE_SAVER_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {usageSaverModeLabel(mode)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSearchTarget>

      <SettingsRow
        serverScoped
        settingKeys={["usageSaver"]}
        title={gt("Preserve verification quality")}
        description={gt(
          "Required tests, typechecks, lint, and verification checks are never silently skipped to save tokens or cost.",
        )}
        control={
          <Switch
            aria-label={gt("Preserve verification quality")}
            size="sm"
            disabled={readOnly || isMaxVerification}
            checked={isMaxVerification ? true : usageSaver.preserveVerificationQuality}
            onCheckedChange={(checked) => {
              updateUsageSaver({ preserveVerificationQuality: checked });
            }}
          />
        }
      />

      {isCustom ? (
        <SettingsRow
          serverScoped
          settingKeys={["usageSaver"]}
          {...searchableSetting(USAGE_SAVER_BUDGETS_ID)}
          description={gt("Leave any field blank to keep that dimension unlimited.")}
        >
          <div className="mt-2.5 grid max-w-2xl grid-cols-1 gap-3 pb-3 sm:grid-cols-2">
            {(
              [
                {
                  field: "maxTotalTokens",
                  label: gt("Max total tokens"),
                  placeholder: "200000",
                  min: 1,
                  step: 1000,
                },
                {
                  field: "maxDurationMs",
                  label: gt("Max duration (ms)"),
                  placeholder: "300000",
                  min: 1,
                  step: 1000,
                },
                {
                  field: "maxMcpCalls",
                  label: gt("Max MCP calls"),
                  placeholder: "40",
                  min: 1,
                  step: 1,
                },
                {
                  field: "maxCostUsd",
                  label: gt("Max cost (USD)"),
                  placeholder: "5.00",
                  min: 0,
                  step: 0.1,
                },
                {
                  field: "maxParallelSubagents",
                  label: gt("Max parallel subagents"),
                  placeholder: "4",
                  min: 1,
                  max: 16,
                  step: 1,
                },
              ] as const
            ).map((item) => {
              const currentValue = customBudget?.[item.field];
              const displayedValue = currentValue === undefined ? "" : String(currentValue);
              const inputId = `usage-saver-budget-${item.field}`;
              return (
                <div key={item.field} className="flex flex-col gap-1 tabular-nums">
                  <label htmlFor={inputId} className="text-xs text-muted-foreground">
                    {item.label}
                  </label>
                  <Input
                    id={inputId}
                    type="number"
                    min={item.min}
                    {...("max" in item ? { max: item.max } : {})}
                    step={item.step}
                    size="compact"
                    disabled={readOnly}
                    placeholder={item.placeholder}
                    key={`${item.field}:${currentValue ?? ""}`}
                    defaultValue={displayedValue}
                    onBlur={(event) => {
                      const input = event.currentTarget;
                      if (input.validity.badInput) {
                        input.value = displayedValue;
                        return;
                      }
                      const raw = input.value.trim();
                      if (raw === displayedValue) return;
                      const value = parseBudgetValue(item.field, raw);
                      if (value === undefined && raw !== "") {
                        input.value = displayedValue;
                        return;
                      }
                      if (value === currentValue) return;
                      updateUsageSaver({ customBudget: { [item.field]: value ?? null } });
                    }}
                  />
                </div>
              );
            })}
          </div>
        </SettingsRow>
      ) : null}
    </SettingsSection>
  );
}

function RemoveUsageProviderButton({
  label,
  onConfirm,
}: {
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                The hub's management key is deleted from this server. Its accounts leave the Limits
                view; the hub itself is untouched. Add it again with the URL and key to bring them
                back.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove hub</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
