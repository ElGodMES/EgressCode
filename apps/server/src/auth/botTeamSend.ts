import {
  ALL_BUILT_IN_AGENT_ROLES,
  DEFAULT_AGENT_ROLES,
  DEFAULT_AGENT_TEAMS,
  isProviderAvailable,
  normalizeAgentRoles,
  type AgentRole,
  type AgentRoleAssignments,
  type AgentTeam,
  type AgentTeamSlot,
  type BotThreadTeamInfo,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
} from "@egresscode/contracts";
import {
  buildAgentTeamLeadPrompt,
  effectiveAgentTeams,
  isAgentTeamThread,
  resolveTeamSelectionsFromRoleAssignments,
  type AgentTeamProviderSnapshot,
} from "@egresscode/shared/agentTeamSend";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { formatBotPrefixedMessageText } from "./botThreadApi.ts";

const isProviderReadyForTeam = (provider: ServerProvider | undefined): boolean =>
  provider !== undefined &&
  provider.enabled &&
  provider.installed &&
  isProviderAvailable(provider) &&
  provider.status === "ready" &&
  provider.auth.status !== "unauthenticated";

const serverProviderSnapshot = (
  provider: ServerProvider | undefined,
): AgentTeamProviderSnapshot | undefined => {
  if (provider === undefined) return undefined;
  return {
    instanceId: provider.instanceId,
    displayName: provider.displayName ?? provider.instanceId,
    enabled: provider.enabled,
    isAvailable: isProviderReadyForTeam(provider),
    status: provider.status,
  };
};

export const resolveBotTeamProviders = Effect.gen(function* () {
  const registry = Option.getOrNull(yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry));
  if (registry === null) return [] as ReadonlyArray<ServerProvider>;
  return yield* registry.getProviders.pipe(Effect.orElseSucceed(() => []));
});

export const resolveBotServerSettings = Effect.gen(function* () {
  const serverSettingsService = Option.getOrNull(
    yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
  );
  if (serverSettingsService === null) return null;
  return yield* serverSettingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
});

const hasNonEmptyAssignments = (assignments: AgentRoleAssignments | undefined): boolean =>
  assignments !== undefined && Object.values(assignments).some((value) => value !== undefined);

const assignmentsMatch = (
  left: AgentRoleAssignments | undefined,
  right: AgentRoleAssignments | undefined,
): boolean => {
  if (!left || !right) return false;
  const leftEntries = Object.entries(left).filter(([, value]) => value !== undefined);
  const rightEntries = Object.entries(right).filter(([, value]) => value !== undefined);
  if (leftEntries.length === 0 || leftEntries.length !== rightEntries.length) return false;
  return leftEntries.every(([roleId, selection]) => {
    const other = right[roleId];
    return (
      other !== undefined &&
      selection !== undefined &&
      other.instanceId === selection.instanceId &&
      other.model === selection.model
    );
  });
};

const selectDefaultAgentTeam = (
  teams: ReadonlyArray<AgentTeam>,
  globalRoleAssignments: AgentRoleAssignments | undefined,
): AgentTeam | undefined => {
  const team1 = teams.find((team) => team.id === "team1");
  if (team1 && hasNonEmptyAssignments(team1.assignments)) {
    return team1;
  }
  if (hasNonEmptyAssignments(globalRoleAssignments)) {
    const matching = teams.find((team) =>
      assignmentsMatch(team.assignments, globalRoleAssignments),
    );
    if (matching) return matching;
  }
  return teams.find((team) => hasNonEmptyAssignments(team.assignments)) ?? team1 ?? teams[0];
};

type ResolvedBotTeamRole = {
  readonly roleId: string;
  readonly roleLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly model: string;
  readonly available: boolean;
};

type ResolvedBotTeam = {
  readonly id: AgentTeamSlot;
  readonly label: string;
  readonly isDefault: boolean;
  readonly available: boolean;
  readonly orchestrator: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: string;
    readonly displayName: string;
    readonly model: string;
    readonly available: boolean;
  } | null;
  readonly orchestratorSelection: ModelSelection | undefined;
  readonly roles: ReadonlyArray<ResolvedBotTeamRole>;
};

export const toBotThreadTeamInfo = (team: ResolvedBotTeam): BotThreadTeamInfo => ({
  id: team.id,
  label: team.label,
  isDefault: team.isDefault,
  orchestrator: team.orchestrator
    ? {
        instanceId: team.orchestrator.instanceId,
        model: team.orchestrator.model,
      }
    : null,
});

const buildResolvedBotTeams = (input: {
  readonly settings: ServerSettingsValue | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly thread?: OrchestrationV2AppThread | undefined;
}) => {
  const globalSettings = input.settings;
  const teams = effectiveAgentTeams({
    agentTeams: input.thread?.agentTeams,
    agentRoles: input.thread?.agentRoles,
    agentRoleAssignments: input.thread?.agentRoleAssignments,
    fallbackTeams: globalSettings?.agentTeams ?? DEFAULT_AGENT_TEAMS,
    fallbackRoles: globalSettings?.agentRoles ?? DEFAULT_AGENT_ROLES,
    fallbackAssignments: globalSettings?.agentRoleAssignments ?? {},
  });
  const rolesCatalog: ReadonlyArray<AgentRole> = normalizeAgentRoles(
    input.thread?.agentRoles ?? globalSettings?.agentRoles ?? DEFAULT_AGENT_ROLES,
  );
  const defaultTeam = selectDefaultAgentTeam(teams, globalSettings?.agentRoleAssignments);
  const defaultTeamId = defaultTeam?.id ?? null;

  const resolvedTeams: ReadonlyArray<ResolvedBotTeam> = teams.map((team) => {
    const roleEntries: Array<ResolvedBotTeamRole> = [];
    for (const [roleId, selection] of Object.entries(team.assignments)) {
      if (!selection) continue;
      const provider = input.providers.find(
        (candidate) => candidate.instanceId === selection.instanceId,
      );
      const roleLabel =
        rolesCatalog.find((candidate) => candidate.id === roleId)?.label ??
        ALL_BUILT_IN_AGENT_ROLES.find((candidate) => candidate.id === roleId)?.label ??
        roleId;
      roleEntries.push({
        roleId,
        roleLabel,
        instanceId: selection.instanceId,
        driver: provider?.driver ?? selection.instanceId,
        model: selection.model,
        available: isProviderReadyForTeam(provider),
      });
    }

    const orchestratorSelection = team.assignments.orchestrator;
    const orchestratorProvider = orchestratorSelection
      ? input.providers.find(
          (candidate) => candidate.instanceId === orchestratorSelection.instanceId,
        )
      : undefined;
    const orchestratorAvailable = isProviderReadyForTeam(orchestratorProvider);
    const orchestrator = orchestratorSelection
      ? {
          instanceId: orchestratorSelection.instanceId,
          driver: orchestratorProvider?.driver ?? orchestratorSelection.instanceId,
          displayName:
            orchestratorProvider?.displayName ??
            orchestratorProvider?.instanceId ??
            orchestratorSelection.instanceId,
          model: orchestratorSelection.model,
          available: orchestratorAvailable,
        }
      : null;

    const hasAvailableTeammate = roleEntries.some(
      (role) => role.roleId !== "orchestrator" && role.available,
    );
    const available = orchestrator !== null && orchestrator.available && hasAvailableTeammate;
    return {
      id: team.id,
      label: team.label,
      isDefault: team.id === defaultTeamId,
      available,
      orchestrator,
      orchestratorSelection,
      roles: roleEntries,
    };
  });

  return {
    defaultTeamId,
    defaultTeamLabel: defaultTeam?.label ?? null,
    teams: resolvedTeams,
  };
};

export const listEffectiveBotTeams = Effect.fn("botTeamSend.listEffectiveBotTeams")(
  function* (input?: {
    readonly settings?: ServerSettingsValue | null | undefined;
    readonly providers?: ReadonlyArray<ServerProvider> | undefined;
    readonly thread?: OrchestrationV2AppThread | undefined;
  }) {
    const settings =
      input?.settings !== undefined ? input.settings : yield* resolveBotServerSettings;
    const providers = input?.providers ?? (yield* resolveBotTeamProviders);
    return buildResolvedBotTeams({
      settings,
      providers,
      thread: input?.thread,
    });
  },
);

type BotCreateTeamResolution =
  | { readonly kind: "none" }
  | { readonly kind: "not_found" }
  | { readonly kind: "unavailable"; readonly team: ResolvedBotTeam }
  | { readonly kind: "ok"; readonly team: ResolvedBotTeam };

export const resolveBotCreateTeamSelection = Effect.fn("botTeamSend.resolveBotCreateTeamSelection")(
  function* (input: {
    readonly requestedTeam?: string | undefined;
    readonly sendWithoutTeam?: boolean | undefined;
    readonly settings?: ServerSettingsValue | null;
    readonly providers?: ReadonlyArray<ServerProvider>;
  }): Effect.fn.Return<BotCreateTeamResolution> {
    if (input.sendWithoutTeam === true) {
      return { kind: "none" };
    }
    const catalog = yield* listEffectiveBotTeams({
      settings: input.settings,
      providers: input.providers,
    });

    if (input.requestedTeam !== undefined) {
      const query = input.requestedTeam.trim();
      const lower = query.toLowerCase();
      const matched =
        catalog.teams.find((team) => team.id === query) ??
        catalog.teams.find((team) => team.label === query) ??
        catalog.teams.find((team) => team.id.trim().toLowerCase() === lower) ??
        catalog.teams.find((team) => team.label.trim().toLowerCase() === lower);
      if (matched === undefined) {
        return { kind: "not_found" };
      }
      if (!matched.available) {
        return { kind: "unavailable", team: matched };
      }
      return { kind: "ok", team: matched };
    }

    const defaultTeam = catalog.teams.find((team) => team.isDefault);
    if (defaultTeam?.available) {
      return { kind: "ok", team: defaultTeam };
    }
    return { kind: "none" };
  },
);

const latestThreadTeamSlot = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage> | undefined,
): AgentTeamSlot | null => {
  if (!messages) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const slot = messages[index]?.teamSlot;
    if (slot != null) {
      return slot;
    }
  }
  return null;
};

export const resolveBotThreadTeamInfo = Effect.fn("botTeamSend.resolveBotThreadTeamInfo")(
  function* (input: {
    readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
    readonly thread?: OrchestrationV2AppThread | undefined;
    readonly settings?: ServerSettingsValue | null;
    readonly providers?: ReadonlyArray<ServerProvider>;
  }): Effect.fn.Return<BotThreadTeamInfo | null> {
    const slot = latestThreadTeamSlot(input.messages);
    if (slot === null) {
      return null;
    }
    const catalog = yield* listEffectiveBotTeams({
      settings: input.settings,
      providers: input.providers,
      thread: input.thread,
    });
    const matched = catalog.teams.find((team) => team.id === slot);
    if (matched) {
      return toBotThreadTeamInfo(matched);
    }
    return {
      id: slot,
      label: slot,
      isDefault: false,
      orchestrator: null,
    };
  },
);

export const resolveBotTeamDispatchPlan = Effect.fn("botTeamSend.resolveBotTeamDispatchPlan")(
  function* (input: {
    readonly sendWithoutTeam?: boolean | undefined;
    readonly botName: string;
    readonly callerText: string;
    readonly isNewThread: boolean;
    readonly threadMessages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
    readonly thread?: OrchestrationV2AppThread | undefined;
  }) {
    const labeledText = formatBotPrefixedMessageText(input.botName, input.callerText);
    if (input.sendWithoutTeam === true) {
      return { dispatchText: labeledText };
    }

    const globalSettings = yield* resolveBotServerSettings;
    if (globalSettings === null) {
      return { dispatchText: labeledText };
    }

    const slot = !input.isNewThread ? latestThreadTeamSlot(input.threadMessages) : null;
    const teams = effectiveAgentTeams({
      agentTeams: input.thread?.agentTeams,
      agentRoles: input.thread?.agentRoles,
      agentRoleAssignments: input.thread?.agentRoleAssignments,
      fallbackTeams: globalSettings.agentTeams,
      fallbackRoles: globalSettings.agentRoles,
      fallbackAssignments: globalSettings.agentRoleAssignments,
    });
    const slotTeam = slot !== null ? teams.find((team) => team.id === slot) : undefined;
    const roleAssignments =
      slotTeam?.assignments ??
      input.thread?.agentRoleAssignments ??
      globalSettings.agentRoleAssignments;
    const selections = resolveTeamSelectionsFromRoleAssignments(roleAssignments);
    if (!roleAssignments?.orchestrator) {
      return { dispatchText: labeledText };
    }

    const providers = yield* resolveBotTeamProviders;
    const hasAvailableTeammate = Object.entries(roleAssignments).some(
      ([roleId, selection]) =>
        roleId !== "orchestrator" &&
        selection !== undefined &&
        isProviderReadyForTeam(
          providers.find((provider) => provider.instanceId === selection.instanceId),
        ),
    );
    if (!hasAvailableTeammate) {
      return { dispatchText: labeledText };
    }
    const providerFor = (instanceId: ModelSelection["instanceId"]) =>
      serverProviderSnapshot(providers.find((provider) => provider.instanceId === instanceId));

    const isFollowUp =
      !input.isNewThread && (slot !== null || isAgentTeamThread(input.threadMessages));
    const lead = buildAgentTeamLeadPrompt({
      selections,
      roleAssignments,
      roles: input.thread?.agentRoles ?? globalSettings.agentRoles,
      isFollowUp,
      providerFor,
    });
    if (lead === null) {
      return { dispatchText: labeledText };
    }

    if (slot !== null) {
      return {
        dispatchText: labeledText,
        teamSlot: slot,
        orchestratorModel: lead.orchestratorSelection,
      };
    }

    return {
      dispatchText: `${lead.leadPrompt}\n\n${labeledText}`,
      orchestratorModel: lead.orchestratorSelection,
    };
  },
);
