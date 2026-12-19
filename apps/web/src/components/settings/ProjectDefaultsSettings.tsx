import { useRef } from "react";
import { useGT, useMessages } from "gt-react";
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type WorktreeSubmodules,
  managedRuntimeModeDenial,
} from "@egresscode/contracts";
import { createModelSelection, pickModelSelection } from "@egresscode/shared/model";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { useNavigate } from "@tanstack/react-router";

import { useClientSettings } from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import {
  defaultModelSelectionsAreMixed,
  getCustomModelOptionsByInstance,
} from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { firstManagedDenial } from "../../state/managedPolicy";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { resolveEnvModeLabel, WORKTREE_SUBMODULES_LABELS } from "../BranchToolbar.logic";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import {
  resolveRuntimeModeOption,
  runtimeModeConfig,
  runtimeModeOptions,
} from "../chat/runtimeModeConfig";
import { PULL_REQUEST_MERGE_METHOD_LABELS } from "../pullRequest/pullRequestDetail.logic";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { AgentTeamSettings } from "./AgentTeamSettings";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import type { ProjectSettingsCategory } from "./ProjectSettingsPanel";
import { ProjectSourceControlAccount } from "./ProjectSourceControlAccount";
import { searchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingSource,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const WORKTREE_SUBMODULES_OPTIONS = ["recursive", "top-level", "none"] as const;
function isWorktreeSubmodules(value: string | null): value is WorktreeSubmodules {
  return value !== null && (WORKTREE_SUBMODULES_OPTIONS as readonly string[]).includes(value);
}

export function ProjectDefaultsSettings({
  category,
}: {
  category: ProjectSettingsCategory | "teams";
}) {
  const { scope, target, targets, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const messages = useMessages();
  const gt = useGT();
  const clientSettings = useClientSettings();
  const updateSettings = useUpdateScopedSettings();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const presentation = resolveDefaultModelSettingsPresentation({
    entries,
    providers,
    settings,
    projectId: target?.projectId ?? null,
  });
  const selection = presentation.selection;
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const activeEntry = entries.find((entry) => entry.instanceId === selection?.instanceId);
  const mixedModel = defaultModelSelectionsAreMixed(
    clientSettings,
    targets.map((candidate) => ({
      projectId: candidate.projectId,
      settings: candidate.settings,
      providers: providersByEnvironment.get(candidate.environmentId) ?? EMPTY_SERVER_PROVIDERS,
    })),
  );
  const automaticModel =
    targets.length > 0 &&
    targets.every((candidate) => candidate.settings.defaultModelSelection === null);
  const mixedFallback = useScopedSettingsMixed(["fallbackModelSelection"]);
  const fallbackSelection = settings.fallbackModelSelection ?? selection;
  const fallbackEntry = entries.find((entry) => entry.instanceId === fallbackSelection?.instanceId);
  const fallbackModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    fallbackSelection?.instanceId,
    fallbackSelection?.model,
  );
  const mixedPermissions = useScopedSettingsMixed(["defaultRuntimeMode"]);
  const PermissionIcon = runtimeModeConfig[settings.defaultRuntimeMode].icon;
  const mixedWorkspace = useScopedSettingsMixed(["defaultThreadEnvMode"]);
  const rootsMixed = useScopedSettingsMixed(["additionalWorkspaceRoots"]);
  const agentTeamMixed = useScopedSettingsMixed([
    "agentRoles",
    "agentRoleAssignments",
    "agentTeams",
  ]);
  const rootsEdited = useRef(false);
  const mixedAutoPull = useScopedSettingsMixed(["defaultAutoPull"]);
  const mixedAgentCredits = useScopedSettingsMixed(["removeAgentCreditsOnMerge"]);
  const mixedMergeMethod = useScopedSettingsMixed(["pullRequestMergeMethod"]);
  const modelSource = useScopedSettingSource(["defaultModelSelection"]);
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const scopeKey = targets.map((entry) => `${entry.environmentId}:${entry.projectId}`).join(",");
  const unavailable = connectedEnvironments.length === 0;
  const effective = target
    ? resolveProjectSettings(target.settings, null, null, null).settings
    : null;

  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);
  const effortDisabledReason = selection
    ? modelDisabledReason(selection.instanceId, selection.model)
    : null;

  const setModel = (value: ModelSelection | null) => {
    const reason = value ? modelDisabledReason(value.instanceId, value.model) : null;
    if (reason) {
      toastManager.add({ type: "error", title: "Default model not saved", description: reason });
      return;
    }
    updateSettings({ defaultModelSelection: value });
  };

  const modelRow = (
    <SettingsRow
      serverScoped
      settingKeys={["defaultModelSelection"]}
      mixed={mixedModel}
      id="default-model"
      title="Model"
      description={
        isProjectScope
          ? "Model for new threads in this project."
          : !unavailable && modelSource !== "project" && automaticModel
            ? "Default model for new threads, selected automatically. Projects can override it."
            : "Default model for new threads. Projects can override it."
      }
      status={
        mixedModel
          ? `${automaticModel ? "Automatic defaults differ." : "Defaults differ."} Select one environment or choose a shared model to edit effort.`
          : (presentation.providerNote ?? effortDisabledReason)
      }
      resetAction={
        settings.defaultModelSelection !== null ? (
          <SettingResetButton ariaLabel="default model" onClick={() => setModel(null)} />
        ) : null
      }
      control={
        selection ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={representative?.environmentId ?? null}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={modelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              {...(mixedModel
                ? { triggerLabel: automaticModel ? "Automatic (mixed)" : "Mixed" }
                : {})}
              getModelDisabledReason={modelDisabledReason}
              onOpenProviderSetup={(instanceId) => {
                if (representative)
                  void navigate({
                    to: "/settings/providers",
                    search: { environmentId: representative.environmentId, instanceId },
                  });
              }}
              onInstanceModelChange={(instanceId, model) =>
                setModel(pickModelSelection(mixedModel ? null : selection, instanceId, model))
              }
            />
            {!mixedModel && !presentation.providerNote && !effortDisabledReason && activeEntry ? (
              <TraitsPicker
                provider={activeEntry.driverKind}
                models={activeEntry.models}
                model={selection.model}
                modelOptions={selection.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  setModel(createModelSelection(selection.instanceId, selection.model, options))
                }
              />
            ) : null}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">
            {mixedModel ? "Mixed" : "No providers available"}
          </span>
        )
      }
    />
  );
  const workspaceRow = (
    <SettingsRow
      serverScoped
      settingKeys={["defaultThreadEnvMode"]}
      mixed={mixedWorkspace}
      id={searchableSetting("new-threads").id}
      title="Workspace"
      description={
        isProjectScope
          ? "Where new threads in this project start."
          : "Where new threads start. Projects and their ec.json can override it."
      }
      resetAction={
        !isProjectScope && settings.defaultThreadEnvMode !== null ? (
          <SettingResetButton
            ariaLabel="default workspace"
            onClick={() => updateSettings({ defaultThreadEnvMode: null })}
          />
        ) : null
      }
      control={
        <Select
          value={mixedWorkspace ? null : (effective?.defaultThreadEnvMode ?? null)}
          onValueChange={(value) => {
            if (value === "local" || value === "worktree")
              updateSettings({ defaultThreadEnvMode: value });
          }}
        >
          <SelectTrigger size="sm" aria-label="Default workspace">
            <SelectValue>
              {(value: string | null) =>
                value === "local" || value === "worktree"
                  ? resolveEnvModeLabel(value)
                  : unavailable
                    ? "Unavailable"
                    : "Mixed"
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="local">{resolveEnvModeLabel("local")}</SelectItem>
            <SelectItem value="worktree">{resolveEnvModeLabel("worktree")}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );

  const workspaceRootsRow = (
    <SettingsRow
      serverScoped
      settingKeys={["additionalWorkspaceRoots"]}
      mixed={rootsMixed}
      {...searchableSetting("additional-workspace-folders")}
      description={
        isProjectScope
          ? "Extra folders agents may read and write alongside this project's workspace, one absolute path per line."
          : "Extra folders agents may read and write alongside the project workspace, one absolute path per line. Projects can override them."
      }
      resetAction={
        rootsMixed || settings.additionalWorkspaceRoots.length > 0 ? (
          <SettingResetButton
            ariaLabel="additional workspace folders"
            onClick={() => updateSettings({ additionalWorkspaceRoots: [] })}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          key={`${scopeKey}:${rootsMixed}:${settings.additionalWorkspaceRoots.join("\n")}`}
          aria-label="Additional workspace folders"
          autoCapitalize="none"
          spellCheck={false}
          onChange={() => {
            rootsEdited.current = true;
          }}
          rows={3}
          placeholder={rootsMixed ? "Mixed" : "/path/to/folder"}
          defaultValue={rootsMixed ? "" : settings.additionalWorkspaceRoots.join("\n")}
          onBlur={(event) => {
            const roots = event.target.value
              .split("\n")
              .map((line) => line.trim())
              .filter((line) => line.length > 0);
            if (
              rootsEdited.current &&
              (rootsMixed || roots.join("\n") !== settings.additionalWorkspaceRoots.join("\n"))
            ) {
              updateSettings({ additionalWorkspaceRoots: roots });
            }
            rootsEdited.current = false;
          }}
        />
        <Button
          variant="outline"
          size="xs"
          className="mt-2"
          onClick={() => {
            void readLocalApi()
              ?.dialogs.pickFolder()
              .then((picked) => {
                if (!picked) return;
                updateSettings({
                  additionalWorkspaceRoots: [...settings.additionalWorkspaceRoots, picked],
                });
              });
          }}
        >
          Browse…
        </Button>
      </div>
    </SettingsRow>
  );

  const agentTeamRow =
    category === "teams" ? (
      <AgentTeamSettings
        entries={entries}
        providers={providers}
        settings={settings}
        environmentId={representative?.environmentId ?? null}
        scopeKey={scopeKey}
        mixed={agentTeamMixed}
        modelDisabledReason={modelDisabledReason}
      />
    ) : null;

  const fallbackRow = !isProjectScope ? (
    <SettingsRow
      serverScoped
      settingKeys={["fallbackModelSelection"]}
      mixed={mixedFallback}
      {...searchableSetting("fallback-model")}
      description="Used for new threads when the default model's provider is out of usage."
      resetAction={
        mixedFallback || settings.fallbackModelSelection !== null ? (
          <SettingResetButton
            ariaLabel="fallback model"
            onClick={() => updateSettings({ fallbackModelSelection: null })}
          />
        ) : null
      }
      control={
        fallbackSelection ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={representative?.environmentId ?? null}
              activeInstanceId={fallbackSelection.instanceId}
              model={fallbackSelection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={fallbackModelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              triggerAriaLabel="Fallback model"
              {...(mixedFallback
                ? { triggerLabel: "Mixed" }
                : settings.fallbackModelSelection === null
                  ? { triggerLabel: "None" }
                  : {})}
              getModelDisabledReason={modelDisabledReason}
              onInstanceModelChange={(instanceId, model) => {
                const reason = modelDisabledReason(instanceId, model);
                if (reason) {
                  toastManager.add({
                    type: "error",
                    title: "Fallback model not saved",
                    description: reason,
                  });
                  return;
                }
                updateSettings({
                  fallbackModelSelection: pickModelSelection(
                    mixedFallback ? null : settings.fallbackModelSelection,
                    instanceId,
                    model,
                  ),
                });
              }}
            />
            {settings.fallbackModelSelection !== null && fallbackEntry && !mixedFallback ? (
              <TraitsPicker
                provider={fallbackEntry.driverKind}
                models={fallbackEntry.models}
                model={fallbackSelection.model}
                modelOptions={fallbackSelection.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  updateSettings({
                    fallbackModelSelection: createModelSelection(
                      fallbackSelection.instanceId,
                      fallbackSelection.model,
                      options,
                    ),
                  })
                }
              />
            ) : null}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">No providers available</span>
        )
      }
    />
  ) : null;

  const permissionsRow = (
    <SettingsRow
      serverScoped
      settingKeys={["defaultRuntimeMode"]}
      mixed={mixedPermissions}
      {...searchableSetting(isProjectScope ? "project-default-permissions" : "default-permissions")}
      description={
        isProjectScope
          ? gt(
              "Permissions for new threads in this project. Child agents cannot exceed the parent thread’s permissions.",
            )
          : gt(
              "Default permissions for new threads. Child agents cannot exceed the parent thread’s permissions.",
            )
      }
      resetAction={
        settings.defaultRuntimeMode !== DEFAULT_SERVER_SETTINGS.defaultRuntimeMode ? (
          <SettingResetButton
            ariaLabel="default permissions"
            onClick={() =>
              updateSettings({
                defaultRuntimeMode: DEFAULT_SERVER_SETTINGS.defaultRuntimeMode,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={mixedPermissions ? null : settings.defaultRuntimeMode}
          onValueChange={(value) => {
            if (value) updateSettings({ defaultRuntimeMode: value });
          }}
        >
          <SelectTrigger size="sm" aria-label="Default permissions">
            {!mixedPermissions && (
              <PermissionIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <SelectValue>
              {mixedPermissions
                ? "Mixed"
                : resolveRuntimeModeOption(settings.defaultRuntimeMode, messages).label}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {runtimeModeOptions.map((mode) => {
              const option = resolveRuntimeModeOption(mode, messages);
              const Icon = option.icon;
              const managedReason = firstManagedDenial(
                connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy),
                (policy) => managedRuntimeModeDenial(policy, mode),
              );
              return (
                <SelectItem
                  key={mode}
                  value={mode}
                  disabled={managedReason !== undefined}
                  className="min-w-64"
                >
                  <div className="grid gap-0.5">
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                      {option.label}
                    </span>
                    <span className="text-xs leading-4 text-muted-foreground">
                      {managedReason ?? option.description}
                    </span>
                  </div>
                </SelectItem>
              );
            })}
          </SelectPopup>
        </Select>
      }
    />
  );

  return (
    <>
      <SettingsSection
        id={
          category === "teams"
            ? "team-settings"
            : category === "source-control"
              ? "source-control-defaults"
              : "project-defaults"
        }
        title={
          category === "teams"
            ? gt("Agent Teams")
            : category === "source-control"
              ? "Repositories"
              : "New threads"
        }
      >
        {category === "project" ? (
          <>
            {modelRow}
            {fallbackRow}
            {workspaceRow}
            {workspaceRootsRow}
            {permissionsRow}
          </>
        ) : category === "teams" ? (
          <>
            {agentTeamRow}
            {!isProjectScope ? permissionsRow : null}
          </>
        ) : category === "general" ? (
          <>
            {modelRow}
            {fallbackRow}
            {workspaceRow}
            {workspaceRootsRow}
          </>
        ) : (
          <>
            <SettingsRow
              serverScoped
              settingKeys={["defaultAutoPull"]}
              mixed={mixedAutoPull}
              id="automatic-pull"
              title="Automatically pull"
              description={
                isProjectScope
                  ? "Keeps this project's default branch current when the checkout has no local changes or commits."
                  : "Keeps the default branch current when the checkout has no local changes or commits. Projects can override it."
              }
              resetAction={
                settings.defaultAutoPull ? (
                  <SettingResetButton
                    ariaLabel="default automatic pull"
                    tooltip="Reset automatic pull to off"
                    onClick={() => updateSettings({ defaultAutoPull: false })}
                  />
                ) : null
              }
              control={
                <Switch
                  aria-label="Default automatic pull"
                  mixed={mixedAutoPull}
                  checked={mixedAutoPull ? false : settings.defaultAutoPull}
                  onCheckedChange={(enabled) => updateSettings({ defaultAutoPull: enabled })}
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["removeAgentCreditsOnMerge"]}
              mixed={mixedAgentCredits}
              {...searchableSetting("remove-agent-credits-on-merge")}
              description="Remove recognized agent credit lines from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits."
              resetAction={
                settings.removeAgentCreditsOnMerge ? (
                  <SettingResetButton
                    ariaLabel="agent credit removal"
                    tooltip="Keep agent credits"
                    onClick={() => updateSettings({ removeAgentCreditsOnMerge: false })}
                  />
                ) : null
              }
              control={
                <Switch
                  aria-label="Remove agent credits when merging"
                  mixed={mixedAgentCredits}
                  checked={mixedAgentCredits ? false : settings.removeAgentCreditsOnMerge}
                  onCheckedChange={(enabled) =>
                    updateSettings({ removeAgentCreditsOnMerge: enabled })
                  }
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["pullRequestMergeMethod"]}
              mixed={mixedMergeMethod}
              {...searchableSetting("pull-request-merge-method")}
              description={
                isProjectScope
                  ? "Pull requests in this project start with this method."
                  : "Pull requests start with this method. Last selected reuses whatever you chose most recently on this device."
              }
              resetAction={
                settings.pullRequestMergeMethod !== null ? (
                  <SettingResetButton
                    ariaLabel="default merge method"
                    tooltip="Reset to last selected"
                    onClick={() => updateSettings({ pullRequestMergeMethod: null })}
                  />
                ) : null
              }
              control={
                <Select
                  value={mixedMergeMethod ? null : (settings.pullRequestMergeMethod ?? "last")}
                  onValueChange={(value) => {
                    if (value === "last") updateSettings({ pullRequestMergeMethod: null });
                    else if (value === "merge" || value === "squash" || value === "rebase")
                      updateSettings({ pullRequestMergeMethod: value });
                  }}
                >
                  <SelectTrigger size="sm" aria-label="Default pull request merge method">
                    <SelectValue>
                      {(value: string | null) =>
                        value === "merge" || value === "squash" || value === "rebase"
                          ? PULL_REQUEST_MERGE_METHOD_LABELS[value]
                          : value === "last"
                            ? "Last selected"
                            : "Mixed"
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value="last">Last selected</SelectItem>
                    <SelectItem value="merge">{PULL_REQUEST_MERGE_METHOD_LABELS.merge}</SelectItem>
                    <SelectItem value="squash">
                      {PULL_REQUEST_MERGE_METHOD_LABELS.squash}
                    </SelectItem>
                    <SelectItem value="rebase">
                      {PULL_REQUEST_MERGE_METHOD_LABELS.rebase}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              }
            />
          </>
        )}
      </SettingsSection>
      {category === "source-control" && (scope.kind === "project" || scope.kind === "checkout") ? (
        <ProjectSourceControlAccount members={scope.members} />
      ) : null}
    </>
  );
}

export function WorktreeSubmodulesRow() {
  const { scope, target, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedSubmodules = useScopedSettingsMixed(["worktreeSubmodules"]);
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const unavailable = connectedEnvironments.length === 0;
  const effective = target
    ? resolveProjectSettings(target.settings, null, null, null).settings
    : null;

  return (
    <SettingsRow
      serverScoped
      settingKeys={["worktreeSubmodules"]}
      mixed={mixedSubmodules}
      {...searchableSetting("worktree-submodules")}
      description={
        isProjectScope
          ? "How new worktrees in this project populate git submodules."
          : "How new worktrees populate git submodules. Projects and their ec.json can override it."
      }
      resetAction={
        !isProjectScope && settings.worktreeSubmodules !== null ? (
          <SettingResetButton
            ariaLabel="worktree submodules"
            onClick={() => updateSettings({ worktreeSubmodules: null })}
          />
        ) : null
      }
      control={
        <Select
          value={mixedSubmodules ? null : (effective?.worktreeSubmodules ?? null)}
          onValueChange={(value) => {
            if (isWorktreeSubmodules(value)) updateSettings({ worktreeSubmodules: value });
          }}
        >
          <SelectTrigger size="sm" aria-label="Worktree submodules">
            <SelectValue>
              {(value: string | null) =>
                isWorktreeSubmodules(value)
                  ? WORKTREE_SUBMODULES_LABELS[value]
                  : unavailable
                    ? "Unavailable"
                    : "Mixed"
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {WORKTREE_SUBMODULES_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {WORKTREE_SUBMODULES_LABELS[option]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
