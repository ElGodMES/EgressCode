import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  ALL_BUILT_IN_AGENT_ROLES,
  AuthSettingsWriteScope,
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_AGENT_ROLES,
  DEFAULT_AGENT_TEAMS,
  EXECUTION_MODES,
  MAX_ADAPTIVE_REVIEW_ROUNDS,
  type AdaptiveExecutionSettings,
  type AgentRole,
  type AgentRoleAssignments,
  type AgentTeam,
  type CapabilityTogglePolicy,
  type EnvironmentId,
  type ExecutionMode,
  type ModelSelection,
  type ProviderInstanceId,
  type ReservationConflictMode,
  type ServerProvider,
  type UnifiedSettings,
} from "@egresscode/contracts";
import {
  isRetiredTeamRoleId,
  moveAgentTeam,
  sanitizeModelSelectionOptions,
} from "@egresscode/shared/agentTeamSend";
import { createModelSelection, pickModelSelection } from "@egresscode/shared/model";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CopyIcon,
  GripVerticalIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { scopedSettingsAreMixed, type ScopedSettingsPatch } from "./scopedSettings";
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
  readonly teams: ReadonlyArray<AgentTeam>;
  readonly mixed: boolean;
  readonly readOnly?: boolean;
  readonly modelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  readonly update: (patch: {
    readonly agentRoles?: ReadonlyArray<AgentRole>;
    readonly agentRoleAssignments?: AgentRoleAssignments;
    readonly agentTeams?: ReadonlyArray<AgentTeam>;
  }) => void;
}

function copyAssignments(assignments: AgentRoleAssignments): Record<string, ModelSelection> {
  const copy: Record<string, ModelSelection> = {};
  for (const [roleId, selection] of Object.entries(assignments)) copy[roleId] = selection;
  return copy;
}

function copyVisibleAssignments(assignments: AgentRoleAssignments): Record<string, ModelSelection> {
  const copy: Record<string, ModelSelection> = {};
  for (const [roleId, selection] of Object.entries(assignments)) {
    if (!isRetiredTeamRoleId(roleId)) copy[roleId] = selection;
  }
  return copy;
}

function prunedAssignments(
  assignments: AgentRoleAssignments,
  removedIds: ReadonlySet<string>,
): AgentRoleAssignments {
  const next: Record<string, ModelSelection> = Object.create(null);
  for (const [roleId, selection] of Object.entries(assignments)) {
    if (!removedIds.has(roleId)) next[roleId] = selection;
  }
  return next;
}

function mirrorLegacyTeamFields(
  teams: ReadonlyArray<AgentTeam>,
  roles: ReadonlyArray<AgentRole>,
): {
  readonly agentRoleAssignments: AgentRoleAssignments;
  readonly agentRoles: ReadonlyArray<AgentRole>;
} {
  const preferred = teams[0];
  const fallback = teams[1];
  return {
    agentRoleAssignments: copyAssignments(preferred?.assignments ?? {}),
    agentRoles: roles.map((role) => {
      const fallbackModelSelection = fallback?.assignments[role.id] ?? null;
      return role.fallbackModelSelection === fallbackModelSelection
        ? role
        : { ...role, fallbackModelSelection };
    }),
  };
}

function defaultAgentTeams(): AgentTeam[] {
  return DEFAULT_AGENT_TEAMS.map((team) => ({ ...team, assignments: {} }));
}

function defaultTeamRoles(): AgentRole[] {
  return DEFAULT_AGENT_ROLES.filter((role) => !isRetiredTeamRoleId(role.id));
}

function newTeamId(teams: ReadonlyArray<AgentTeam>): string {
  let id = "";
  do {
    id = `team-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  } while (teams.some((team) => team.id === id));
  return id;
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
  teams,
  mixed,
  readOnly = false,
  modelDisabledReason,
  update,
}: AgentTeamEditorProps) {
  const gt = useGT();
  const navigate = useNavigate();

  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
  const selectedTeam = teams.find((team) => team.id === selectedTeamId) ?? teams[0];
  const selectedTeamIndex = selectedTeam
    ? teams.findIndex((team) => team.id === selectedTeam.id)
    : -1;

  const visibleRoleEntries = roles
    .map((role, roleIndex) => ({ role, roleIndex }))
    .filter(({ role }) => !isRetiredTeamRoleId(role.id));

  const assignments = selectedTeam?.assignments ?? {};
  const missingAssignments = visibleRoleEntries.filter(({ role }) => !assignments[role.id]).length;
  const unavailableAssignments = Object.entries(assignments).filter(
    ([roleId, selection]) =>
      !isRetiredTeamRoleId(roleId) &&
      modelDisabledReason(selection.instanceId, selection.model) !== null,
  ).length;

  const assignmentOnlyRoles: ReadonlyArray<AgentRole> = Object.keys(selectedTeam?.assignments ?? {})
    .filter((id) => !isRetiredTeamRoleId(id) && roles.every((role) => role.id !== id))
    .map((id) => ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === id) ?? { id, label: id });

  const updateTeams = (nextTeams: ReadonlyArray<AgentTeam>, nextRoles = roles) => {
    update({
      agentTeams: nextTeams,
      ...mirrorLegacyTeamFields(nextTeams, nextRoles),
    });
  };

  const setRoles = (next: ReadonlyArray<AgentRole>) => {
    const nextIds = new Set(next.map((role) => role.id));
    const removedIds = new Set(roles.filter(({ id }) => !nextIds.has(id)).map(({ id }) => id));
    const nextTeams =
      removedIds.size === 0
        ? teams
        : teams.map((team) => ({
            ...team,
            assignments: prunedAssignments(team.assignments, removedIds),
          }));
    update({
      agentTeams: nextTeams,
      ...mirrorLegacyTeamFields(nextTeams, next),
    });
  };

  const reorderTeam = (fromIndex: number, toIndex: number) => {
    const nextTeams = moveAgentTeam(teams, fromIndex, toIndex);
    if (nextTeams !== teams) updateTeams(nextTeams);
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const handleDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    const ids = teams.map((team) => team.id);
    const from = ids.indexOf(String(event.active.id));
    const to = ids.indexOf(String(event.over.id));
    if (from !== -1 && to !== -1) reorderTeam(from, to);
  };

  const setTeamAssignment = (roleId: string, selection: ModelSelection | null) => {
    if (!selectedTeam) return;
    updateTeams(
      teams.map((team) => {
        if (team.id !== selectedTeam.id) return team;
        const assignments = copyAssignments(team.assignments);
        if (selection === null) delete assignments[roleId];
        else assignments[roleId] = selection;
        return { ...team, assignments };
      }),
    );
  };

  const setTeamLabel = (teamId: string, label: string) => {
    updateTeams(teams.map((team) => (team.id === teamId ? { ...team, label } : team)));
  };

  const addTeam = (source?: AgentTeam) => {
    const id = newTeamId(teams);
    updateTeams([
      ...teams,
      {
        id,
        label: source ? `${source.label} copy` : gt("New team"),
        assignments: source ? copyVisibleAssignments(source.assignments) : {},
      },
    ]);
    setSelectedTeamId(id);
  };

  const renderModelPicker = (role: AgentRole, selection: ModelSelection | null) => {
    const selectedEntry = entries.find((entry) => entry.instanceId === selection?.instanceId);
    const anchorEntry = selectedEntry ?? entries[0];
    if (!anchorEntry || !selectedTeam) return null;

    const teamLabel = selectedTeam.label;
    const setSelection = (next: ModelSelection) => setTeamAssignment(role.id, next);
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
        triggerAriaLabel={gt("{team} {role} model", { team: teamLabel, role: role.label })}
        {...(selection ? {} : { triggerLabel: gt("Unassigned") })}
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
              title: gt("{team} {role} model not saved", { team: teamLabel, role: role.label }),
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
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>
          {missingAssignments === 0 && unavailableAssignments === 0
            ? gt("All roles ready")
            : gt("{missing} unassigned · {unavailable} unavailable", {
                missing: missingAssignments,
                unavailable: unavailableAssignments,
              })}
        </span>
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void navigate({
              to: "/settings/providers",
              ...(environmentId === null ? {} : { search: { machine: environmentId } }),
            })
          }
        >
          <T>Open provider settings</T>
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>
          Order teams by priority. Position 1 is your preferred default team; reordering keeps
          existing threads on their assigned team.
        </T>
      </p>
      {!mixed ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              <T>Team priority</T>
            </span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={readOnly}
              onClick={() => addTeam()}
            >
              <PlusIcon className="size-3.5" />
              <T>Add team</T>
            </Button>
          </div>
          {teams.length > 0 ? (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              modifiers={[restrictToVerticalAxis, restrictToParentElement]}
              onDragEnd={handleDragEnd}
            >
              <SortableContext
                items={teams.map((team) => team.id)}
                strategy={verticalListSortingStrategy}
              >
                <ol
                  aria-label={gt("Agent teams, preferred first")}
                  className="divide-y divide-border/60 rounded-md border border-border/60"
                >
                  {teams.map((team, index) => (
                    <SortableTeamRow
                      key={team.id}
                      team={team}
                      position={index + 1}
                      count={teams.length}
                      selected={selectedTeam?.id === team.id}
                      readOnly={readOnly}
                      onSelect={() => setSelectedTeamId(team.id)}
                      onMoveUp={() => reorderTeam(index, index - 1)}
                      onMoveDown={() => reorderTeam(index, index + 1)}
                    />
                  ))}
                </ol>
              </SortableContext>
            </DndContext>
          ) : (
            <div className="rounded-md border border-border/60 px-2.5 py-2 text-sm text-muted-foreground">
              <T>No teams configured</T>
            </div>
          )}
          {selectedTeam ? (
            <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-border/60 px-2.5 py-2">
              <span className="text-xs text-muted-foreground">
                <T>Team</T>
              </span>
              <Input
                aria-label={gt("Team name")}
                size="compact"
                className="w-40"
                disabled={readOnly}
                key={`${selectedTeam.id}:${selectedTeam.label}`}
                defaultValue={selectedTeam.label}
                onBlur={(event) => {
                  const label = event.target.value.trim();
                  if (label.length > 0 && label !== selectedTeam.label) {
                    setTeamLabel(selectedTeam.id, label);
                  }
                }}
              />
              {selectedTeamIndex > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={readOnly}
                  onClick={() => reorderTeam(selectedTeamIndex, 0)}
                >
                  <T>Make preferred</T>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={readOnly}
                aria-label={gt("Duplicate {team}", { team: selectedTeam.label })}
                onClick={() => addTeam(selectedTeam)}
              >
                <CopyIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={readOnly}
                aria-label={gt("Remove {team}", { team: selectedTeam.label })}
                onClick={() => updateTeams(teams.filter((team) => team.id !== selectedTeam.id))}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {(mixed
        ? []
        : [
            ...visibleRoleEntries,
            ...assignmentOnlyRoles.map((role) => ({ role, roleIndex: null as number | null })),
          ]
      ).map(({ role, roleIndex }) => {
        const assigned = selectedTeam?.assignments[role.id] ?? null;
        return (
          <div key={role.id} className="space-y-1.5 rounded-md border border-border/60 px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="w-36 shrink-0">
                {roleIndex !== null ? (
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
                        next[roleIndex] = { ...role, label };
                        setRoles(next);
                      }
                    }}
                  />
                ) : (
                  <span className="text-sm">{role.label}</span>
                )}
              </div>
              {selectedTeam ? (
                <>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {selectedTeam.label}
                  </span>
                  {renderModelPicker(role, assigned) ?? (
                    <span className="text-sm text-muted-foreground">
                      <T>No providers available</T>
                    </span>
                  )}
                </>
              ) : (
                <span className="text-sm text-muted-foreground">
                  <T>Add a team to assign models</T>
                </span>
              )}
              <div className="ml-auto flex shrink-0 items-center gap-1">
                {assigned ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={readOnly}
                    aria-label={gt("Clear {team} {role} model", {
                      team: selectedTeam?.label ?? gt("Team"),
                      role: role.label,
                    })}
                    onClick={() => setTeamAssignment(role.id, null)}
                  >
                    <T>Clear</T>
                  </Button>
                ) : null}
                {roleIndex !== null ? (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={readOnly}
                    aria-label={gt("Remove {role}", { role: role.label })}
                    onClick={() => setRoles(roles.filter((_, idx) => idx !== roleIndex))}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            </div>
            {roleIndex !== null ? (
              <Textarea
                aria-label={gt("{role} instructions", { role: role.label })}
                disabled={readOnly}
                key={role.prompt ?? ""}
                rows={1}
                spellCheck={false}
                placeholder={gt("Instructions prepended to this role's prompt")}
                defaultValue={role.prompt ?? ""}
                onBlur={(event) => {
                  const prompt = event.target.value;
                  if (prompt !== (role.prompt ?? "").replace(/\r\n?/gu, "\n")) {
                    const next = roles.slice();
                    const { prompt: _previousPrompt, ...roleWithoutPrompt } = role;
                    next[roleIndex] = prompt.trim() ? { ...role, prompt } : roleWithoutPrompt;
                    setRoles(next);
                  }
                }}
              />
            ) : null}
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
            {DEFAULT_AGENT_ROLES.filter(
              (preset) =>
                !isRetiredTeamRoleId(preset.id) && roles.every((role) => role.id !== preset.id),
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
            {visibleRoleEntries.some(({ role }) => {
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
                      if (isRetiredTeamRoleId(role.id)) return role;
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
        </div>
      ) : null}
    </div>
  );
}

function SortableTeamRow({
  team,
  position,
  count,
  selected,
  readOnly,
  onSelect,
  onMoveUp,
  onMoveDown,
}: {
  readonly team: AgentTeam;
  readonly position: number;
  readonly count: number;
  readonly selected: boolean;
  readonly readOnly: boolean;
  readonly onSelect: () => void;
  readonly onMoveUp: () => void;
  readonly onMoveDown: () => void;
}) {
  const gt = useGT();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: team.id, disabled: readOnly || count < 2 });

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "flex items-center gap-1 px-1.5 py-1.5",
        selected && "bg-accent/50",
        isDragging && "relative z-10 rounded-md bg-background shadow-md",
      )}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        disabled={readOnly || count < 2}
        aria-label={gt("Reorder {team}, position {position}", {
          team: team.label,
          position,
        })}
        className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing disabled:cursor-default disabled:opacity-40"
      >
        <GripVerticalIcon className="size-3.5" />
      </button>
      <span className="w-4 shrink-0 text-center text-xs tabular-nums text-muted-foreground">
        {position}
      </span>
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="truncate text-sm font-medium text-foreground">{team.label}</span>
        {position === 1 ? (
          <span className="shrink-0 rounded-sm bg-success/12 px-1.5 py-0.5 text-2xs font-medium text-success-foreground">
            <T>Preferred</T>
          </span>
        ) : position === 2 ? (
          <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
            <T>Fallback</T>
          </span>
        ) : null}
      </button>
      <span className="flex shrink-0 items-center gap-0.5">
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={readOnly || position === 1}
          aria-label={gt("Move {team} up", { team: team.label })}
          onClick={onMoveUp}
        >
          <ArrowUpIcon />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={readOnly || position === count}
          aria-label={gt("Move {team} down", { team: team.label })}
          onClick={onMoveDown}
        >
          <ArrowDownIcon />
        </Button>
      </span>
    </li>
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
  const teams = settings.agentTeams;
  const defaultRoles = defaultTeamRoles();
  const visibleRoles = roles.filter((role) => !isRetiredTeamRoleId(role.id));
  const adaptive: AdaptiveExecutionSettings =
    settings.adaptiveExecution ?? DEFAULT_ADAPTIVE_EXECUTION_SETTINGS;
  const dirty =
    mixed ||
    teams.length !== DEFAULT_AGENT_TEAMS.length ||
    teams.some((team, index) => {
      const preset = DEFAULT_AGENT_TEAMS[index];
      return (
        team.id !== preset?.id ||
        team.label !== preset.label ||
        Object.keys(team.assignments).some((roleId) => !isRetiredTeamRoleId(roleId))
      );
    }) ||
    visibleRoles.length !== defaultRoles.length ||
    visibleRoles.some((role, i) => {
      const preset = defaultRoles[i];
      return (
        role.id !== preset?.id ||
        role.label !== preset.label ||
        role.prompt !== preset.prompt ||
        role.fallbackModelSelection != null
      );
    });
  const mixedAdaptive = scopeContext
    ? scopedSettingsAreMixed(scopeContext.targets, ["adaptiveExecution"])
    : mixed;
  const adaptiveDirty =
    mixedAdaptive ||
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

  const updateAdaptive = (next: NonNullable<ScopedSettingsPatch["adaptiveExecution"]>) => {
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
        settingKeys={["agentRoles", "agentRoleAssignments", "agentTeams"]}
        mixed={mixed}
        {...searchableSetting("agent-team")}
        description={gt("Named agent-team roles. Threads can override them.")}
        resetAction={
          dirty && !effectiveReadOnly ? (
            <SettingResetButton
              ariaLabel={gt("agent team")}
              onClick={() =>
                updateSettings({
                  agentRoles: defaultTeamRoles(),
                  agentRoleAssignments: {},
                  agentTeams: defaultAgentTeams(),
                })
              }
            />
          ) : null
        }
      >
        {scopeContext?.scope.kind === "project" || scopeContext?.scope.kind === "checkout" ? (
          <p className="px-1 pb-3 text-xs text-muted-foreground">
            <T>
              Team rosters are managed on the environment. Select an environment to edit its team.
            </T>
          </p>
        ) : (
          <AgentTeamEditor
            entries={entries}
            providers={providers}
            settings={settings}
            environmentId={environmentId}
            scopeKey={scopeKey}
            roles={roles}
            teams={teams}
            mixed={mixed}
            readOnly={effectiveReadOnly}
            modelDisabledReason={modelDisabledReason}
            update={updateSettings}
          />
        )}
      </SettingsRow>

      <SettingsRow
        serverScoped
        settingKeys={["adaptiveExecution"]}
        mixed={mixedAdaptive}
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
                  executionMode: DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.executionMode,
                  capabilities: DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.capabilities,
                  orchestrationPolicy: DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.orchestrationPolicy,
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
                updateAdaptive({ executionMode: value as ExecutionMode });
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
        mixed={mixedAdaptive}
        {...searchableSetting("adaptive-capability-policies")}
        description={gt(
          "Control whether scratchpad, checklist, and team routing activate automatically, stay enabled, or stay disabled.",
        )}
      >
        <div className="mt-2.5 flex max-w-2xl flex-wrap items-end gap-3 pb-3">
          {(
            [
              { key: "scratchpadPolicy", label: gt("Scratchpad") },
              { key: "checklistPolicy", label: gt("Checklist") },
              { key: "teamPolicy", label: gt("Team") },
            ] as const
          )
            .filter(({ key }) => key !== "teamPolicy" || adaptive.executionMode === "manual")
            .map(({ key, label }) => {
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
                          capabilities: { [key]: value as CapabilityTogglePolicy },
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
        mixed={mixedAdaptive}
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
                  updateAdaptive({ orchestrationPolicy: { maxParallelAgents: clamped } });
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
                  updateAdaptive({ orchestrationPolicy: { maxReviewRounds: clamped } });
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
                updateAdaptive({ orchestrationPolicy: { allowDynamicEscalation: checked } });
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
        mixed={mixedAdaptive}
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
                  orchestrationPolicy: {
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
