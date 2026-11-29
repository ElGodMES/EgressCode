import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  ALL_BUILT_IN_AGENT_ROLES,
  AuthSettingsWriteScope,
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_AGENT_ROLES,
  EXECUTION_MODES,
  MAX_ADAPTIVE_REVIEW_ROUNDS,
  SPECIALIST_AGENT_ROLES,
  type AdaptiveExecutionSettings,
  type AgentRole,
  type AgentRoleAssignments,
  type CapabilityTogglePolicy,
  type EnvironmentId,
  type ExecutionMode,
  type ModelSelection,
  type ProviderInstanceId,
  type ReservationConflictMode,
  type ServerProvider,
  type UnifiedSettings,
} from "@egresscode/contracts";
import { sanitizeModelSelectionOptions } from "@egresscode/shared/agentTeamSend";
import { createModelSelection, pickModelSelection } from "@egresscode/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { PlusIcon, XIcon } from "lucide-react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { useUpdateScopedSettings } from "./useScopedSettings";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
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

const ALLOW_SETTINGS_WRITE_ATOM = Atom.make(true);
const CAPABILITY_POLICY_OPTIONS: ReadonlyArray<CapabilityTogglePolicy> = [
  "auto",
  "enabled",
  "disabled",
];
const RESERVATION_CONFLICT_MODES: ReadonlyArray<ReservationConflictMode> = ["warn", "enforce"];
const DEFAULT_ROLE_IDS = new Set(DEFAULT_AGENT_ROLES.map((role) => role.id));
const ADDITIONAL_SPECIALIST_PRESETS = SPECIALIST_AGENT_ROLES.filter(
  (role) => !DEFAULT_ROLE_IDS.has(role.id),
);

interface AgentTeamSettingsProps {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly environmentId: EnvironmentId | null;
  readonly scopeKey: string;
  readonly mixed: boolean;
  readonly readOnly?: boolean;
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
  readonly readOnly?: boolean;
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
  readOnly = false,
  modelDisabledReason,
  update,
}: AgentTeamEditorProps) {
  const gt = useGT();
  const navigate = useNavigate();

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
        disabled={readOnly}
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
            ? gt("Team 2 {role} model", { role: role.label })
            : gt("Team 1 {role} model", { role: role.label })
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
                ? gt("Team 2 {role} model not saved", { role: role.label })
                : gt("Team 1 {role} model not saved", { role: role.label }),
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
      <p className="text-xs text-muted-foreground">
        <T>Configure each role for Team 1 and Team 2. Select a team when sending a message.</T>
      </p>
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
                  disabled={readOnly}
                  key={role.label}
                  defaultValue={role.label}
                  onBlur={(event) => {
                    const label = event.target.value.trim();
                    if (label.length > 0 && label !== role.label) {
                      const next = roles.slice();
                      next[index] = { ...role, label };
                      setRoles(next);
                    }
                  }}
                />
              </div>
              <span className="shrink-0 text-xs text-muted-foreground">
                <T>Team 1</T>
              </span>
              {renderModelPicker(role, assigned, false) ?? (
                <span className="text-sm text-muted-foreground">
                  <T>No providers available</T>
                </span>
              )}
              {entries.length > 0 || fallback !== null ? (
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  <span className="shrink-0 pl-0.5 text-xs text-muted-foreground">
                    <T>Team 2</T>
                  </span>
                  {renderModelPicker(role, fallback, true)}
                  {fallback !== null ? (
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      disabled={readOnly}
                      aria-label={gt("Clear Team 2 {role} model", { role: role.label })}
                      onClick={() => setFallback(role.id, null)}
                    >
                      <XIcon />
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <div className="ml-auto flex shrink-0 items-center gap-1">
                {assigned ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={readOnly}
                    aria-label={gt("Clear Team 1 {role} model", { role: role.label })}
                    onClick={() => setAssignment(role.id, null)}
                  >
                    <T>Clear</T>
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="icon-xs"
                  disabled={readOnly}
                  aria-label={gt("Remove {role}", { role: role.label })}
                  onClick={() => setRoles(roles.filter((r) => r.id !== role.id))}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
            </div>
            <Textarea
              aria-label={gt("{role} instructions", { role: role.label })}
              disabled={readOnly}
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
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="xs"
              disabled={readOnly}
              onClick={() =>
                setRoles([
                  ...roles,
                  {
                    id: `role-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                    label: gt("New role"),
                  },
                ])
              }
            >
              <PlusIcon className="size-3.5" />
              <T>Add role</T>
            </Button>
            {DEFAULT_AGENT_ROLES.filter((preset) =>
              roles.every((role) => role.id !== preset.id),
            ).map((preset) => (
              <Button
                key={preset.id}
                variant="outline"
                size="xs"
                disabled={readOnly}
                onClick={() => setRoles([...roles, { ...preset }])}
              >
                <PlusIcon className="size-3.5" />
                {preset.label}
              </Button>
            ))}
            {roles.some((role) => {
              const preset = ALL_BUILT_IN_AGENT_ROLES.find((candidate) => candidate.id === role.id);
              return preset !== undefined && (role.prompt ?? "") !== (preset.prompt ?? "");
            }) ? (
              <Button
                variant="outline"
                size="xs"
                disabled={readOnly}
                onClick={() =>
                  setRoles(
                    roles.map((role) => {
                      const preset = ALL_BUILT_IN_AGENT_ROLES.find(
                        (candidate) => candidate.id === role.id,
                      );
                      return preset?.prompt !== undefined
                        ? { ...role, prompt: preset.prompt }
                        : role;
                    }),
                  )
                }
              >
                <T>Use default role prompts</T>
              </Button>
            ) : null}
          </div>
          {ADDITIONAL_SPECIALIST_PRESETS.some((preset) =>
            roles.every((role) => role.id !== preset.id),
          ) ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground">
                <T>Specialist presets:</T>
              </span>
              {ADDITIONAL_SPECIALIST_PRESETS.filter((preset) =>
                roles.every((role) => role.id !== preset.id),
              ).map((preset) => (
                <Button
                  key={preset.id}
                  variant="outline"
                  size="xs"
                  disabled={readOnly}
                  onClick={() => setRoles([...roles, { ...preset }])}
                >
                  <PlusIcon className="size-3.5" />
                  {preset.label}
                </Button>
              ))}
            </div>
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
  readOnly = false,
  modelDisabledReason,
}: AgentTeamSettingsProps) {
  const gt = useGT();
  const updateSettings = useUpdateScopedSettings();
  const scopeContext = useOptionalSettingsScope();
  const canUpdateCommand = useAtomValue(
    environmentId !== null
      ? serverEnvironment.updateSettings.permissionAtom(environmentId)
      : ALLOW_SETTINGS_WRITE_ATOM,
  );
  const hasEnvironmentWriteScope = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const writableScopeIds = useEnvironmentsWithScope(
    scopeContext?.connectedEnvironments ?? [],
    AuthSettingsWriteScope,
  );
  const scopeLacksWritePermission =
    scopeContext !== null &&
    scopeContext.connectedEnvironments.length > 0 &&
    !scopeContext.connectedEnvironments.every((target) =>
      writableScopeIds.has(target.environmentId),
    );
  const effectiveReadOnly =
    readOnly ||
    scopeLacksWritePermission ||
    (environmentId !== null && (!canUpdateCommand || !hasEnvironmentWriteScope));

  const roles = settings.agentRoles;
  const assignments = settings.agentRoleAssignments;
  const adaptive: AdaptiveExecutionSettings =
    settings.adaptiveExecution ?? DEFAULT_ADAPTIVE_EXECUTION_SETTINGS;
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
  const adaptiveDirty =
    mixed ||
    adaptive.executionMode !== DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.executionMode ||
    adaptive.capabilities.scratchpadPolicy !==
      DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.capabilities.scratchpadPolicy ||
    adaptive.capabilities.checklistPolicy !==
      DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.capabilities.checklistPolicy ||
    adaptive.capabilities.teamPolicy !==
      DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.capabilities.teamPolicy ||
    adaptive.orchestrationPolicy.maxParallelAgents !==
      DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.orchestrationPolicy.maxParallelAgents ||
    adaptive.orchestrationPolicy.maxReviewRounds !==
      DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.orchestrationPolicy.maxReviewRounds ||
    adaptive.orchestrationPolicy.allowDynamicEscalation !==
      DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.orchestrationPolicy.allowDynamicEscalation ||
    adaptive.orchestrationPolicy.escalationRiskThreshold !==
      DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.orchestrationPolicy.escalationRiskThreshold ||
    adaptive.orchestrationPolicy.reservationConflictMode !==
      DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.orchestrationPolicy.reservationConflictMode;

  const updateAdaptive = (next: AdaptiveExecutionSettings) => {
    if (effectiveReadOnly) return;
    updateSettings({ adaptiveExecution: next });
  };

  const executionModeLabel = (mode: ExecutionMode) => {
    switch (mode) {
      case "auto":
        return gt("Auto (Adaptive)");
      case "native":
        return gt("Mode A · Native single-agent");
      case "augmented":
        return gt("Mode B · Augmented single-agent");
      case "team":
        return gt("Mode C · Orchestrator team");
      case "hybrid":
        return gt("Mode D · Hybrid escalation");
      case "manual":
        return gt("Manual capability controls");
    }
  };

  const capabilityPolicyLabel = (policy: CapabilityTogglePolicy) => {
    switch (policy) {
      case "auto":
        return gt("Auto");
      case "enabled":
        return gt("Enabled");
      case "disabled":
        return gt("Disabled");
    }
  };

  const reservationModeLabel = (mode: ReservationConflictMode) =>
    mode === "enforce" ? gt("Enforce") : gt("Warn");

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["agentRoles", "agentRoleAssignments"]}
        mixed={mixed}
        {...searchableSetting("agent-team")}
        description={gt("Named agent-team roles. Threads can override them.")}
        resetAction={
          dirty && !effectiveReadOnly ? (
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
          readOnly={effectiveReadOnly}
          modelDisabledReason={modelDisabledReason}
          update={updateSettings}
        />
      </SettingsRow>

      <SettingsRow
        serverScoped
        settingKeys={["adaptiveExecution"]}
        mixed={mixed}
        {...searchableSetting("adaptive-execution-mode")}
        description={gt(
          "Choose how turns pick between native single-agent (Mode A), augmented (Mode B), team orchestration (Mode C), or dynamic escalation (Mode D).",
        )}
        resetAction={
          adaptiveDirty && !effectiveReadOnly ? (
            <SettingResetButton
              ariaLabel={gt("execution strategy")}
              onClick={() =>
                updateAdaptive({
                  ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
                  usageSaver: adaptive.usageSaver,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={adaptive.executionMode}
            disabled={effectiveReadOnly}
            onValueChange={(value) => {
              if (value !== null) {
                updateAdaptive({ ...adaptive, executionMode: value as ExecutionMode });
              }
            }}
          >
            <SelectTrigger aria-label={gt("Execution mode")} size="sm" className="w-full sm:w-56">
              <SelectValue>{executionModeLabel(adaptive.executionMode)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {EXECUTION_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {executionModeLabel(mode)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["adaptiveExecution"]}
        mixed={mixed}
        {...searchableSetting("adaptive-capability-policies")}
        description={gt(
          "Control whether scratchpad and checklist activate automatically, stay enabled, or stay disabled.",
        )}
      >
        <div className="mt-2.5 flex max-w-2xl flex-wrap items-end gap-3 pb-3">
          {(
            [
              { key: "scratchpadPolicy", label: gt("Scratchpad") },
              { key: "checklistPolicy", label: gt("Checklist") },
            ] as const
          ).map(({ key, label }) => {
            const policy = adaptive.capabilities[key];
            return (
              <div key={key} className="flex min-w-36 flex-col gap-1">
                <span className="text-xs text-muted-foreground">{label}</span>
                <Select
                  value={policy}
                  disabled={effectiveReadOnly}
                  onValueChange={(value) => {
                    if (value !== null) {
                      updateAdaptive({
                        ...adaptive,
                        capabilities: {
                          ...adaptive.capabilities,
                          [key]: value as CapabilityTogglePolicy,
                        },
                      });
                    }
                  }}
                >
                  <SelectTrigger aria-label={label} size="sm" className="w-full">
                    <SelectValue>{capabilityPolicyLabel(policy)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {CAPABILITY_POLICY_OPTIONS.map((option) => (
                      <SelectItem key={option} value={option}>
                        {capabilityPolicyLabel(option)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            );
          })}
        </div>
      </SettingsRow>

      <SettingsRow
        serverScoped
        settingKeys={["adaptiveExecution"]}
        mixed={mixed}
        {...searchableSetting("adaptive-orchestration-policy")}
        description={gt(
          "Bounds for parallel subagents, review rounds, and in-flight dynamic escalation.",
        )}
      >
        <div className="mt-2.5 flex max-w-2xl flex-wrap items-end gap-4 pb-3">
          <div className="flex w-36 flex-col gap-1 tabular-nums">
            <label
              htmlFor={`${scopeKey}-max-parallel-agents`}
              className="text-xs text-muted-foreground"
            >
              <T>Max parallel agents</T>
            </label>
            <Input
              id={`${scopeKey}-max-parallel-agents`}
              type="number"
              min={1}
              max={16}
              step={1}
              size="compact"
              disabled={effectiveReadOnly}
              key={`parallel:${adaptive.orchestrationPolicy.maxParallelAgents}`}
              defaultValue={String(adaptive.orchestrationPolicy.maxParallelAgents)}
              onBlur={(event) => {
                const parsed = Number.parseInt(event.target.value, 10);
                if (!Number.isFinite(parsed)) return;
                const clamped = Math.max(1, Math.min(16, parsed));
                if (clamped !== adaptive.orchestrationPolicy.maxParallelAgents) {
                  updateAdaptive({
                    ...adaptive,
                    orchestrationPolicy: {
                      ...adaptive.orchestrationPolicy,
                      maxParallelAgents: clamped,
                    },
                  });
                }
              }}
            />
          </div>
          <div className="flex w-36 flex-col gap-1 tabular-nums">
            <label
              htmlFor={`${scopeKey}-max-review-rounds`}
              className="text-xs text-muted-foreground"
            >
              <T>Max review rounds</T>
            </label>
            <Input
              id={`${scopeKey}-max-review-rounds`}
              type="number"
              min={0}
              max={MAX_ADAPTIVE_REVIEW_ROUNDS}
              step={1}
              size="compact"
              disabled={effectiveReadOnly}
              key={`review:${adaptive.orchestrationPolicy.maxReviewRounds}`}
              defaultValue={String(adaptive.orchestrationPolicy.maxReviewRounds)}
              onBlur={(event) => {
                const parsed = Number.parseInt(event.target.value, 10);
                if (!Number.isFinite(parsed)) return;
                const clamped = Math.max(0, Math.min(MAX_ADAPTIVE_REVIEW_ROUNDS, parsed));
                event.target.value = String(clamped);
                if (clamped !== adaptive.orchestrationPolicy.maxReviewRounds) {
                  updateAdaptive({
                    ...adaptive,
                    orchestrationPolicy: {
                      ...adaptive.orchestrationPolicy,
                      maxReviewRounds: clamped,
                    },
                  });
                }
              }}
            />
          </div>
          <div className="flex min-w-0 items-center gap-2 pb-1">
            <Switch
              aria-label={gt("Allow dynamic escalation")}
              size="sm"
              disabled={effectiveReadOnly}
              checked={adaptive.orchestrationPolicy.allowDynamicEscalation}
              onCheckedChange={(checked) => {
                updateAdaptive({
                  ...adaptive,
                  orchestrationPolicy: {
                    ...adaptive.orchestrationPolicy,
                    allowDynamicEscalation: checked,
                  },
                });
              }}
            />
            <span className="text-xs text-foreground">
              <T>Allow dynamic escalation (Mode D)</T>
            </span>
          </div>
        </div>
      </SettingsRow>

      <SettingsRow
        serverScoped
        settingKeys={["adaptiveExecution"]}
        mixed={mixed}
        {...searchableSetting("reservation-conflict-mode")}
        description={gt(
          "Warn when parallel agents reserve overlapping files, or enforce exclusive write leases.",
        )}
        control={
          <Select
            value={adaptive.orchestrationPolicy.reservationConflictMode}
            disabled={effectiveReadOnly}
            onValueChange={(value) => {
              if (value !== null) {
                updateAdaptive({
                  ...adaptive,
                  orchestrationPolicy: {
                    ...adaptive.orchestrationPolicy,
                    reservationConflictMode: value as ReservationConflictMode,
                  },
                });
              }
            }}
          >
            <SelectTrigger
              aria-label={gt("Reservation conflict mode")}
              size="sm"
              className="w-full sm:w-44"
            >
              <SelectValue>
                {reservationModeLabel(adaptive.orchestrationPolicy.reservationConflictMode)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {RESERVATION_CONFLICT_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {reservationModeLabel(mode)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </>
  );
}
