import { msg } from "gt-react";
import { isReasoningControl } from "@egresscode/client-runtime/model-traits";
import { getAntigravityProviderSendBlockReason } from "@egresscode/client-runtime/team-send-plan";
import { withLegacyUltracodeEffort } from "@egresscode/shared/model";
import type {
  AgentRole,
  AgentRoleAssignments,
  ModelSelection,
  ServerProvider,
} from "@egresscode/contracts";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { AppModelOption } from "../../modelSelection";
import { getTriggerDisplayModelName, getDisplayModelName } from "./providerIconUtils";
import { resolveModelPickerSelectedModel } from "./ModelPickerContent";
import {
  AGENT_TEAM_SEND_BLOCK_MESSAGES,
  agentTeamSendBlockReason,
  resolveTeamSelectionsFromRoleAssignments,
  type AgentTeamSendBlockReason,
} from "./chatViewSend";

export type SendToTeamComposerVisibility = "hidden" | "footer-and-picker" | "picker-only";

/**
 * Whether the alone-state team controls should render, and whether the footer
 * chip is included (hidden when there are no role assignments at all).
 */
export function resolveSendToTeamControlVisibility(input: {
  readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  readonly isExistingTeamThread: boolean;
  readonly pendingOrApprovalBlocksComposer: boolean;
  readonly roleAssignmentCount: number;
}): SendToTeamComposerVisibility {
  if (
    input.isExistingTeamThread ||
    input.pendingOrApprovalBlocksComposer ||
    (input.multipleModelSelections?.length ?? 0) > 1
  ) {
    return "hidden";
  }
  if (input.roleAssignmentCount === 0) {
    return "picker-only";
  }
  return "footer-and-picker";
}

export function resolveSendToTeamBlockReason(input: {
  readonly strictRoster?: boolean;
  readonly roleAssignments: AgentRoleAssignments | undefined;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
}): AgentTeamSendBlockReason | null {
  const roster = resolveTeamSelectionsFromRoleAssignments(input.roleAssignments);
  return agentTeamSendBlockReason({
    strictRoster: input.strictRoster === true,
    selections: roster,
    roleAssignments: input.roleAssignments,
    providerInstanceEntries: input.providerInstanceEntries,
  });
}

export function sendToTeamDisabledTooltip(
  reason: AgentTeamSendBlockReason | null,
  noRoles: boolean,
): string | null {
  if (noRoles) {
    return msg("Assign roles in Settings → Agent Teams");
  }
  if (reason === null) {
    return null;
  }
  return AGENT_TEAM_SEND_BLOCK_MESSAGES[reason];
}

export function formatTeamRosterTriggerLabel(displayNames: ReadonlyArray<string>): string {
  if (displayNames.length === 0) {
    return "Team";
  }
  const head = displayNames.slice(0, 2).join(", ");
  const remaining = displayNames.length - 2;
  return remaining > 0 ? `Team · ${head}, ${remaining} more` : `Team · ${head}`;
}

export function formatTeamRosterTooltip(lines: ReadonlyArray<string>): string {
  return lines.length > 0 ? `Team: ${lines.join(", ")}` : "Team";
}

export function formatSendingToTeamStatus(
  orchestratorLabel: string,
  teammateCount: number,
): string {
  return `Sending to team · ${orchestratorLabel} leads ${teammateCount} teammate${teammateCount === 1 ? "" : "s"}`;
}

export function formatSendToTeamChipTooltip(
  orchestratorLabel: string,
  teammateCount: number,
): string {
  return `Send to team · ${orchestratorLabel} leads ${teammateCount} teammate${teammateCount === 1 ? "" : "s"}`;
}

export function shouldClearSendToTeamOnMultiSelect(
  multipleModelSelections: ReadonlyArray<ModelSelection> | null,
): boolean {
  return (multipleModelSelections?.length ?? 0) > 1;
}

const TEAM_EFFORT_OPTION_IDS = [
  "reasoningEffort",
  "effort",
  "thought_level",
  "thinkingLevel",
  "thinking_level",
  "reasoning_effort",
  "reasoning",
  "thinking",
  "variant",
] as const;

const TEAM_EFFORT_OPTION_ID_SET: ReadonlySet<string> = new Set(TEAM_EFFORT_OPTION_IDS);
const TEAM_EFFORT_FALLBACK_KEY_RE =
  /^(?:effort|reasoning[-_]?effort|thinking[-_]?level|thought[-_]?level)$/i;

const COMPACT_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  med: "Medium",
  high: "High",
  xhigh: "XHigh",
  extra_high: "XHigh",
  ultracode: "XHigh",
  max: "Max",
  auto: "Auto",
  ultrathink: "Ultrathink",
};

function formatCompactEffortLabel(rawValue: string, descriptorChoiceLabel?: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.toLowerCase() === "default") {
    return null;
  }
  const normalizedKey = trimmed.toLowerCase().replace(/[\s-]+/g, "_");
  const mapped = COMPACT_EFFORT_LABELS[normalizedKey];
  if (mapped) {
    return mapped;
  }
  const trimmedLabel = descriptorChoiceLabel?.trim();
  if (trimmedLabel) {
    const normalizedChoice = trimmedLabel.toLowerCase().replace(/[\s-]+/g, "_");
    if (normalizedChoice === "extra_high") {
      return "XHigh";
    }
    return trimmedLabel;
  }
  return trimmed
    .split(/[\s_-]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

export function resolveTeamRosterEffortLabel(
  selection: ModelSelection,
  resolvedModel: ServerProvider["models"][number] | undefined,
): string | null {
  if (!selection.options || selection.options.length === 0) {
    return null;
  }
  const optionDescriptors = resolvedModel?.capabilities?.optionDescriptors ?? [];
  const normalizedOptions = withLegacyUltracodeEffort(optionDescriptors, selection.options) ?? [];

  for (const descriptor of optionDescriptors) {
    if (
      descriptor.type !== "select" ||
      (!isReasoningControl(descriptor) && !TEAM_EFFORT_OPTION_ID_SET.has(descriptor.id))
    ) {
      continue;
    }
    const matched = normalizedOptions.find(
      (option) => option.id === descriptor.id && typeof option.value === "string",
    );
    if (matched && typeof matched.value === "string") {
      const choiceLabel = descriptor.options.find((opt) => opt.id === matched.value)?.label;
      return formatCompactEffortLabel(matched.value, choiceLabel);
    }
  }

  for (const optionId of TEAM_EFFORT_OPTION_IDS) {
    const matched = normalizedOptions.find(
      (option) => option.id === optionId && typeof option.value === "string",
    );
    if (matched && typeof matched.value === "string" && matched.value.trim().length > 0) {
      return formatCompactEffortLabel(matched.value);
    }
  }

  for (const option of normalizedOptions) {
    if (
      TEAM_EFFORT_FALLBACK_KEY_RE.test(option.id) &&
      typeof option.value === "string" &&
      option.value.trim().length > 0
    ) {
      return formatCompactEffortLabel(option.value);
    }
  }

  return null;
}

export interface TeamRosterTooltipEntry {
  readonly roleId: string;
  readonly roleLabel: string;
  readonly isLead: boolean;
  readonly instanceId: ModelSelection["instanceId"];
  readonly model: string;
  readonly providerEntry: ProviderInstanceEntry | undefined;
  readonly shortModelLabel: string;
  readonly fullModelLabel: string;
  readonly effortLabel: string | null;
  readonly isUnavailable: boolean;
}

export function resolveTeamRosterTooltipEntries(input: {
  readonly roleAssignments: AgentRoleAssignments | undefined;
  readonly agentRoles: ReadonlyArray<AgentRole>;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<
    ModelSelection["instanceId"],
    ReadonlyArray<AppModelOption>
  >;
}): ReadonlyArray<TeamRosterTooltipEntry> {
  if (!input.roleAssignments) {
    return [];
  }

  const roleLabelsById = new Map<string, string>();
  const orderedRoleIds: string[] = [];
  const seenRoleIds = new Set<string>();
  if (input.roleAssignments.orchestrator) {
    seenRoleIds.add("orchestrator");
    orderedRoleIds.push("orchestrator");
  }
  for (const role of input.agentRoles) {
    roleLabelsById.set(role.id, role.label);
    if (!seenRoleIds.has(role.id) && input.roleAssignments[role.id]) {
      seenRoleIds.add(role.id);
      orderedRoleIds.push(role.id);
    }
  }
  for (const roleId of Object.keys(input.roleAssignments)) {
    if (!seenRoleIds.has(roleId)) {
      seenRoleIds.add(roleId);
      orderedRoleIds.push(roleId);
    }
  }

  const entries: TeamRosterTooltipEntry[] = [];
  for (const roleId of orderedRoleIds) {
    const selection = input.roleAssignments[roleId];
    if (!selection) {
      continue;
    }
    const providerEntry = input.instanceEntries.find(
      (candidate) => candidate.instanceId === selection.instanceId,
    );
    const resolvedModel = resolveModelPickerSelectedModel({
      driverKind: providerEntry?.driverKind,
      model: selection.model,
      options: input.modelOptionsByInstance.get(selection.instanceId) ?? [],
    });
    const serverModel = providerEntry?.models.find(
      (candidate) => candidate.slug === (resolvedModel?.slug ?? selection.model),
    );
    const isProviderUnavailable =
      !providerEntry ||
      !providerEntry.enabled ||
      !providerEntry.isAvailable ||
      providerEntry.status !== "ready" ||
      getAntigravityProviderSendBlockReason(providerEntry.snapshot, selection.model) !== null;
    entries.push({
      roleId,
      roleLabel: roleLabelsById.get(roleId) ?? roleId,
      isLead: roleId === "orchestrator",
      instanceId: selection.instanceId,
      model: selection.model,
      providerEntry,
      shortModelLabel: resolvedModel
        ? getTriggerDisplayModelName(resolvedModel, providerEntry?.driverKind)
        : selection.model,
      fullModelLabel: resolvedModel ? getDisplayModelName(resolvedModel) : selection.model,
      effortLabel: resolveTeamRosterEffortLabel(selection, serverModel),
      isUnavailable: isProviderUnavailable || resolvedModel?.isUnavailable === true,
    });
  }
  return entries;
}

export interface RosterDisplayEntry {
  readonly instanceId: ModelSelection["instanceId"];
  readonly model: string;
  readonly shortLabel: string;
  readonly fullLabel: string;
  readonly roleLabel: string | undefined;
}

export function resolveRosterDisplayEntries(input: {
  readonly roster: ReadonlyArray<ModelSelection>;
  readonly roleAssignments: AgentRoleAssignments | undefined;
  readonly agentRoles: ReadonlyArray<AgentRole>;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<
    ModelSelection["instanceId"],
    ReadonlyArray<AppModelOption>
  >;
}): ReadonlyArray<RosterDisplayEntry> {
  const roleIdForSelection = (selection: ModelSelection) => {
    if (!input.roleAssignments) return undefined;
    for (const [roleId, assigned] of Object.entries(input.roleAssignments)) {
      if (assigned.instanceId === selection.instanceId && assigned.model === selection.model) {
        return input.agentRoles.find((role) => role.id === roleId)?.label;
      }
    }
    return undefined;
  };
  return input.roster.map((selection) => {
    const entry = input.instanceEntries.find(
      (candidate) => candidate.instanceId === selection.instanceId,
    );
    const model = resolveModelPickerSelectedModel({
      driverKind: entry?.driverKind,
      model: selection.model,
      options: input.modelOptionsByInstance.get(selection.instanceId) ?? [],
    });
    const unavailable = model?.isUnavailable ? " (Unavailable)" : "";
    const shortLabel = model
      ? `${getTriggerDisplayModelName(model, entry?.driverKind)}${unavailable}`
      : selection.model;
    const fullLabel = model ? `${getDisplayModelName(model)}${unavailable}` : selection.model;
    const roleLabel = roleIdForSelection(selection);
    return {
      instanceId: selection.instanceId,
      model: selection.model,
      shortLabel,
      fullLabel,
      roleLabel,
    };
  });
}

/**
 * The opt-out belongs on every team send, including a thread recognized from
 * its history after the in-memory selection atom is gone.
 */
export function shouldShowSendWithoutTeam(input: {
  readonly routeKind: "draft" | "server";
  readonly multipleModelCount: number;
  readonly hasOrchestrator: boolean;
  readonly isExistingTeamThread: boolean;
}): boolean {
  return (
    (input.routeKind === "draft" && input.multipleModelCount > 1 && input.hasOrchestrator) ||
    (input.routeKind === "server" && input.isExistingTeamThread)
  );
}

/** Keep the Team trigger after the first send, and while the user has not opted out. */
export function shouldShowTeamRosterTrigger(input: {
  readonly sendToTeam: boolean;
  readonly isExistingTeamThread: boolean;
  readonly sendWithoutTeam: boolean;
  readonly rosterCount: number;
}): boolean {
  return (
    (input.sendToTeam || input.isExistingTeamThread) &&
    !input.sendWithoutTeam &&
    input.rosterCount > 0
  );
}

export function shouldClearSendToTeamOnEligibilityLoss(input: {
  readonly sendToTeam: boolean;
  readonly visibility: SendToTeamComposerVisibility;
  readonly blockReason: AgentTeamSendBlockReason | null;
  readonly noRoles: boolean;
}): boolean {
  if (!input.sendToTeam) {
    return false;
  }
  if (input.visibility === "hidden") {
    return true;
  }
  if (input.noRoles) {
    return true;
  }
  // A usage-limited lead stays on the roster. Clearing the chip is what made Team disappear.
  if (input.blockReason === null || input.blockReason === "orchestrator-unavailable") {
    return false;
  }
  return true;
}
