import { useRef } from "react";
import { T, useGT } from "gt-react";
import {
  DEFAULT_AGENT_ROLES,
  type AgentRole,
  type AgentRoleAssignments,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@egresscode/contracts";
import { sanitizeModelSelectionOptions } from "@egresscode/shared/agentTeamSend";
import { createModelSelection, pickModelSelection } from "@egresscode/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { PlusIcon, XIcon } from "lucide-react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { useUpdateScopedSettings } from "./useScopedSettings";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ComposerEffortColumn, describeComposerEffort } from "../chat/ComposerModelEffort";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { TraitsSelectionInput } from "../chat/TraitsPicker";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

interface AgentTeamSettingsProps {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly environmentId: EnvironmentId | null;
  readonly scopeKey: string;
  readonly mixed: boolean;
  readonly modelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
}

export interface AgentTeamEditorProps {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly environmentId: EnvironmentId | null;
  readonly scopeKey: string;
  readonly roles: ReadonlyArray<AgentRole>;
  readonly assignments: AgentRoleAssignments;
  readonly mixed: boolean;
  readonly modelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  readonly update: (patch: {
    readonly agentRoles?: ReadonlyArray<AgentRole>;
    readonly agentRoleAssignments?: AgentRoleAssignments;
  }) => void;
}

/**
 * The role roster and per-role model pickers shared by the environment's agent team
 * defaults and a thread's own agent-team override.
 */
export function AgentTeamEditor({
  entries,
  providers,
  settings,
  environmentId,
  scopeKey,
  roles,
  assignments,
  mixed,
  modelDisabledReason,
  update,
}: AgentTeamEditorProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const labelEdited = useRef(false);

  const setRoles = (next: ReadonlyArray<AgentRole>) => {
    const nextIds = new Set(next.map((role) => role.id));
    const nextAssignments: Record<string, ModelSelection> = {};
    for (const [roleId, selection] of Object.entries(assignments)) {
      if (nextIds.has(roleId)) nextAssignments[roleId] = selection;
    }
    update({
      agentRoles: next,
      ...(Object.keys(nextAssignments).length < Object.keys(assignments).length
        ? { agentRoleAssignments: nextAssignments }
        : {}),
    });
  };

  const setAssignment = (roleId: string, selection: ModelSelection | null) => {
    const next: Record<string, ModelSelection> = { ...assignments };
    if (selection === null) delete next[roleId];
    else next[roleId] = selection;
    update({ agentRoleAssignments: next });
  };

  const setFallback = (roleId: string, selection: ModelSelection | null) =>
    update({
      agentRoles: roles.map((role) =>
        role.id === roleId ? { ...role, fallbackModelSelection: selection } : role,
      ),
    });

  const renderModelPicker = (
    role: AgentRole,
    selection: ModelSelection | null,
    fallback: boolean,
  ) => {
    const selectedEntry = entries.find((entry) => entry.instanceId === selection?.instanceId);
    const anchorEntry = selectedEntry ?? entries[0];
    if (!anchorEntry) return null;

    const setSelection = (next: ModelSelection) =>
      fallback ? setFallback(role.id, next) : setAssignment(role.id, next);
    const effortTraits: TraitsSelectionInput | null =
      selection && selectedEntry
        ? {
            provider: selectedEntry.driverKind,
            instanceId: selection.instanceId,
            models: selectedEntry.models,
            model: selection.model,
            modelOptions: selection.options,
            onModelOptionsChange: (options) =>
              setSelection(createModelSelection(selection.instanceId, selection.model, options)),
          }
        : null;
    const effort = describeComposerEffort(effortTraits, settings.effortDisplay, "sm");
    return (
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={anchorEntry.instanceId}
        model={selection?.model ?? ""}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={getCustomModelOptionsByInstance(
          settings,
          providers,
          selection?.instanceId,
          selection?.model,
        )}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        triggerAriaLabel={
          fallback
            ? gt("{role} fallback model", { role: role.label })
            : gt("{role} model", { role: role.label })
        }
        {...(selection ? {} : { triggerLabel: fallback ? gt("None") : gt("Unassigned") })}
        getModelDisabledReason={modelDisabledReason}
        onOpenProviderSetup={(instanceId) => {
          if (environmentId)
            void navigate({
              to: "/settings/providers",
              search: { environmentId, instanceId },
            });
        }}
        onInstanceModelChange={(instanceId, model) => {
          const reason = modelDisabledReason(instanceId, model);
          if (reason) {
            toastManager.add({
              type: "error",
              title: fallback
                ? gt("{role} fallback model not saved", { role: role.label })
                : gt("{role} model not saved", { role: role.label }),
              description: reason,
            });
            return;
          }
          const target = entries
            .find((entry) => entry.instanceId === instanceId)
            ?.models.find((candidate) => candidate.slug === model);
          setSelection(
            sanitizeModelSelectionOptions(
              pickModelSelection(selection, instanceId, model),
              target && (target.capabilities?.optionDescriptors ?? []).map((option) => option.id),
            ),
          );
        }}
        {...(effortTraits
          ? {
              triggerSuffix: effort.suffix,
              triggerDetail: effort.detail,
              effortColumn: <ComposerEffortColumn traits={effortTraits} />,
            }
          : {})}
      />
    );
  };

  return (
    <div className="mt-3 max-w-2xl space-y-3 pb-3.5" key={`${scopeKey}:${mixed}`}>
      {(mixed ? [] : roles).map((role, index) => {
        const assigned = assignments[role.id] ?? null;
        const fallback = role.fallbackModelSelection ?? null;
        return (
          <div key={role.id} className="space-y-1.5 rounded-md border border-border/60 px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="w-36 shrink-0">
                <Input
                  aria-label={gt("{role} role name", { role: role.label })}
                  size="compact"
                  key={role.label}
                  defaultValue={role.label}
                  onChange={() => {
                    labelEdited.current = true;
                  }}
                  onBlur={(event) => {
                    const label = event.target.value.trim();
                    if (labelEdited.current && label.length > 0 && label !== role.label) {
                      const next = roles.slice();
                      next[index] = { ...role, label };
                      setRoles(next);
                    }
                    labelEdited.current = false;
                  }}
                />
              </div>
              {renderModelPicker(role, assigned, false) ?? (
                <span className="text-sm text-muted-foreground">
                  <T>No providers available</T>
                </span>
              )}
              {entries.length > 0 || fallback !== null ? (
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  <span className="shrink-0 pl-0.5 text-xs text-muted-foreground">
                    <T>Fallback</T>
                  </span>
                  {renderModelPicker(role, fallback, true)}
                  {fallback !== null ? (
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      aria-label={gt("Clear {role} fallback model", { role: role.label })}
                      onClick={() => setFallback(role.id, null)}
                    >
                      <XIcon />
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <div className="ml-auto flex shrink-0 items-center gap-1">
                {assigned ? (
                  <Button variant="ghost" size="xs" onClick={() => setAssignment(role.id, null)}>
                    <T>Clear</T>
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={gt("Remove {role}", { role: role.label })}
                  onClick={() => setRoles(roles.filter((r) => r.id !== role.id))}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
            </div>
            <Textarea
              aria-label={gt("{role} instructions", { role: role.label })}
              key={role.prompt ?? ""}
              rows={1}
              spellCheck={false}
              placeholder={gt("Instructions prepended to this role's prompt")}
              defaultValue={role.prompt ?? ""}
              onBlur={(event) => {
                const prompt = event.target.value.trim();
                if (prompt !== (role.prompt ?? "")) {
                  const next = roles.slice();
                  const { prompt: _previousPrompt, ...roleWithoutPrompt } = role;
                  next[index] = prompt ? { ...role, prompt } : roleWithoutPrompt;
                  setRoles(next);
                }
              }}
            />
          </div>
        );
      })}
      {mixed ? (
        <span className="text-sm text-muted-foreground">
          <T>Agent teams differ across targets. Reset to edit a shared team.</T>
        </span>
      ) : null}
      {!mixed ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              setRoles([
                ...roles,
                {
                  id: `role-${Date.now().toString(36)}`,
                  label: gt("New role"),
                },
              ])
            }
          >
            <PlusIcon className="size-3.5" />
            <T>Add role</T>
          </Button>
          {DEFAULT_AGENT_ROLES.filter((preset) => roles.every((role) => role.id !== preset.id)).map(
            (preset) => (
              <Button
                key={preset.id}
                variant="outline"
                size="xs"
                onClick={() => setRoles([...roles, { ...preset }])}
              >
                <PlusIcon className="size-3.5" />
                {preset.label}
              </Button>
            ),
          )}
          {roles.some((role) => {
            const preset = DEFAULT_AGENT_ROLES.find((candidate) => candidate.id === role.id);
            return preset !== undefined && (role.prompt ?? "") !== (preset.prompt ?? "");
          }) ? (
            <Button
              variant="outline"
              size="xs"
              onClick={() =>
                setRoles(
                  roles.map((role) => {
                    const preset = DEFAULT_AGENT_ROLES.find(
                      (candidate) => candidate.id === role.id,
                    );
                    return preset?.prompt !== undefined ? { ...role, prompt: preset.prompt } : role;
                  }),
                )
              }
            >
              <T>Use default role prompts</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The environment's agent team defaults: named roles (orchestrator, coder, designer,
 * reviewer, customs) each optionally bound to a provider/model. Bound selections are
 * labelled in the model picker, and multi-model sends title each thread "Role: <prompt>"
 * and prepend the role's instructions to its message. Threads can override them.
 */
export function AgentTeamSettings({
  entries,
  providers,
  settings,
  environmentId,
  scopeKey,
  mixed,
  modelDisabledReason,
}: AgentTeamSettingsProps) {
  const gt = useGT();
  const updateSettings = useUpdateScopedSettings();
  const roles = settings.agentRoles;
  const assignments = settings.agentRoleAssignments;
  const dirty =
    mixed ||
    Object.keys(assignments).length > 0 ||
    roles.length !== DEFAULT_AGENT_ROLES.length ||
    roles.some((role, i) => {
      const preset = DEFAULT_AGENT_ROLES[i];
      return (
        role.id !== preset?.id ||
        role.label !== preset.label ||
        role.prompt !== preset.prompt ||
        role.fallbackModelSelection != null
      );
    });

  return (
    <SettingsRow
      serverScoped
      settingKeys={["agentRoles", "agentRoleAssignments"]}
      mixed={mixed}
      {...searchableSetting("agent-team")}
      description={gt("Named agent-team roles. Threads can override them.")}
      resetAction={
        dirty ? (
          <SettingResetButton
            ariaLabel={gt("agent team")}
            onClick={() =>
              updateSettings({
                agentRoles: [...DEFAULT_AGENT_ROLES],
                agentRoleAssignments: {},
              })
            }
          />
        ) : null
      }
    >
      <AgentTeamEditor
        entries={entries}
        providers={providers}
        settings={settings}
        environmentId={environmentId}
        scopeKey={scopeKey}
        roles={roles}
        assignments={assignments}
        mixed={mixed}
        modelDisabledReason={modelDisabledReason}
        update={updateSettings}
      />
    </SettingsRow>
  );
}
