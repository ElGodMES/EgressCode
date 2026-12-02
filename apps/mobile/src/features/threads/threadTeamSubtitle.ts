import { resolveModelShortName } from "@egresscode/client-runtime/provider-clients";
import type {
  AgentRole,
  AgentRoleAssignments,
  ServerConfig as EcServerConfig,
} from "@egresscode/contracts";

export function formatMobileTeamChoiceSubtitle(input: {
  readonly roleAssignments: AgentRoleAssignments | undefined;
  readonly agentRoles: ReadonlyArray<AgentRole>;
  readonly providers: EcServerConfig["providers"] | undefined;
  readonly formatRoleCount: (count: number) => string;
}): string | undefined {
  if (!input.roleAssignments) {
    return undefined;
  }

  const orderedRoleIds: string[] = [];
  const seenRoleIds = new Set<string>();
  if (input.roleAssignments.orchestrator) {
    seenRoleIds.add("orchestrator");
    orderedRoleIds.push("orchestrator");
  }
  for (const role of input.agentRoles) {
    if (!seenRoleIds.has(role.id) && input.roleAssignments[role.id]) {
      seenRoleIds.add(role.id);
      orderedRoleIds.push(role.id);
    }
  }
  for (const roleId of Object.keys(input.roleAssignments)) {
    if (!seenRoleIds.has(roleId) && input.roleAssignments[roleId]) {
      seenRoleIds.add(roleId);
      orderedRoleIds.push(roleId);
    }
  }

  if (orderedRoleIds.length === 0) {
    return undefined;
  }

  const shortLabels: string[] = [];
  for (const roleId of orderedRoleIds) {
    const selection = input.roleAssignments[roleId];
    if (!selection) {
      continue;
    }
    const provider = input.providers?.find(
      (candidate) => candidate.instanceId === selection.instanceId,
    );
    const model = provider?.models.find((candidate) => candidate.slug === selection.model);
    const shortLabel = model
      ? (resolveModelShortName(model, provider?.driver) ?? model.name ?? selection.model)
      : selection.model;
    shortLabels.push(shortLabel);
  }

  const leadShort = shortLabels[0];
  if (!leadShort) {
    return undefined;
  }

  const otherShortLabels: string[] = [];
  const seenOtherLabels = new Set<string>([leadShort]);
  for (const label of shortLabels.slice(1)) {
    if (!seenOtherLabels.has(label)) {
      seenOtherLabels.add(label);
      otherShortLabels.push(label);
    }
  }

  const rolesLabel = input.formatRoleCount(orderedRoleIds.length);
  if (otherShortLabels.length === 0) {
    return `${leadShort} \u00b7 ${rolesLabel}`;
  }

  const visibleOthers = otherShortLabels.slice(0, 2);
  const overflow = otherShortLabels.length - visibleOthers.length;
  const othersText =
    overflow > 0 ? `${visibleOthers.join(", ")}, +${overflow}` : visibleOthers.join(", ");
  return `${leadShort} \u00b7 ${othersText} (${rolesLabel})`;
}
