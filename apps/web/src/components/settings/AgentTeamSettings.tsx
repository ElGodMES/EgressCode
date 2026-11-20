import { useRef } from "react";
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
  const navigate = useNavigate();
  const labelEdited = useRef(false);

  const setRoles = (next: ReadonlyArray<AgentRole>) => {
    const nextIds = new Set(next.map((role) => role.id));
    const nextAssignments: Record<string, ModelSelection> = {};
    for (const [roleId, selection] of Object.entries(assignments)) {
      if (nextIds.has(roleId)) nextAssignments[roleId] = selection;
    }
    update({ agentRoles: next, agentRoleAssignments: nextAssignments });
  };

  const setAssignment = (roleId: string, selection: ModelSelection | null) => {
    const next: Record<string, ModelSelection> = { ...assignments };
    if (selection === null) delete next[roleId];
    else next[roleId] = selection;
    update({ agentRoleAssignments: next });
  };

  const assignModel = (role: AgentRole, instanceId: ProviderInstanceId, model: string) => {
    const reason = modelDisabledReason(instanceId, model);
    if (reason) {
      toastManager.add({
        type: "error",
        title: `${role.label} model not saved`,
        description: reason,
      });
      return;
    }
    setAssignment(role.id, pickModelSelection(assignments[role.id] ?? null, instanceId, model));
  };

  return (
    <div className="mt-3 max-w-2xl space-y-3 pb-3.5" key={`${scopeKey}:${mixed}`}>
      {(mixed ? [] : roles).map((role, index) => {
        const assigned = assignments[role.id] ?? null;
        const anchorEntry = assigned
          ? entries.find((entry) => entry.instanceId === assigned.instanceId)
          : entries[0];
        const roleEntry = anchorEntry;
        const effortTraits: TraitsSelectionInput | null =
          assigned && assigned.model.length > 0 && roleEntry
            ? {
                provider: roleEntry.driverKind,
                instanceId: roleEntry.instanceId,
                models: roleEntry.models,
                model: assigned.model,
                modelOptions: assigned.options,
                onModelOptionsChange: (nextOptions) => {
                  setAssignment(
                    role.id,
                    createModelSelection(roleEntry.instanceId, assigned.model, nextOptions),
                  );
                },
              }
            : null;
        const effort = describeComposerEffort(effortTraits, settings.effortDisplay, "sm");
        return (
          <div key={role.id} className="space-y-1.5 rounded-md border border-border/60 px-3 py-2.5">
            <div className="flex items-center gap-2">
              <Input
                aria-label={`${role.label} role name`}
                className="h-7 w-36"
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
              {entries.length > 0 && anchorEntry ? (
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={assigned?.instanceId ?? anchorEntry.instanceId}
                  model={assigned?.model ?? ""}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={getCustomModelOptionsByInstance(
                    settings,
                    providers,
                    assigned?.instanceId,
                    assigned?.model,
                  )}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  triggerAriaLabel={`${role.label} model`}
                  {...(assigned ? {} : { triggerLabel: "Unassigned" })}
                  getModelDisabledReason={modelDisabledReason}
                  onOpenProviderSetup={(instanceId) => {
                    if (environmentId)
                      void navigate({
                        to: "/settings/providers",
                        search: { environmentId, instanceId },
                      });
                  }}
                  onInstanceModelChange={(instanceId, model) =>
                    assignModel(role, instanceId, model)
                  }
                  {...(effortTraits
                    ? {
                        triggerSuffix: effort.suffix,
                        triggerDetail: effort.detail,
                        effortColumn: <ComposerEffortColumn traits={effortTraits} />,
                      }
                    : {})}
                />
              ) : (
                <span className="text-sm text-muted-foreground">No providers available</span>
              )}
              <div className="ml-auto flex items-center gap-1">
                {assigned ? (
                  <Button variant="ghost" size="xs" onClick={() => setAssignment(role.id, null)}>
                    Clear
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Remove ${role.label}`}
                  onClick={() => setRoles(roles.filter((r) => r.id !== role.id))}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
            </div>
            <Textarea
              aria-label={`${role.label} instructions`}
              className="min-h-0"
              rows={1}
              spellCheck={false}
              placeholder="Instructions prepended to this role's prompt"
              defaultValue={role.prompt ?? ""}
              onBlur={(event) => {
                const prompt = event.target.value.trim();
                if (prompt !== (role.prompt ?? "")) {
                  const next = roles.slice();
                  next[index] = {
                    ...role,
                    ...(prompt.length > 0 ? { prompt } : {}),
                  };
                  setRoles(next);
                }
              }}
            />
          </div>
        );
      })}
      {mixed ? (
        <span className="text-sm text-muted-foreground">
          Agent teams differ across targets. Reset to edit a shared team.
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
                  label: "New role",
                },
              ])
            }
          >
            <PlusIcon className="size-3.5" />
            Add role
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
              Use default role prompts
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
  const updateSettings = useUpdateScopedSettings();
  const roles = settings.agentRoles;
  const assignments = settings.agentRoleAssignments;
  const dirty =
    mixed ||
    Object.keys(assignments).length > 0 ||
    roles.length !== DEFAULT_AGENT_ROLES.length ||
    roles.some((role, i) => DEFAULT_AGENT_ROLES[i]?.id !== role.id);

  return (
    <SettingsRow
      serverScoped
      settingKeys={["agentRoles", "agentRoleAssignments"]}
      mixed={mixed}
      {...searchableSetting("agent-team")}
      description="Named agent-team roles. Threads can override them."
      resetAction={
        dirty ? (
          <SettingResetButton
            label="agent team"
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
