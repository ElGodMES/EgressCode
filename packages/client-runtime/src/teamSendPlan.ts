import {
  ALL_BUILT_IN_AGENT_ROLES,
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
  DEFAULT_AGENT_ROLES,
  DEFAULT_CAPABILITY_ACTIVATION_POLICY,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_USAGE_SAVER_SETTINGS,
  SPECIALIST_AGENT_ROLE_IDS,
  SPECIALIST_AGENT_ROLES,
  normalizeAgentRoles,
  type AdaptiveCapability,
  type AdaptiveExecutionSettings,
  type AdaptiveOrchestrationPolicy,
  type AgentRole,
  type AgentRoleAssignments,
  type AgentTeam,
  type AgentTeamSlot,
  type CapabilityActivationPolicy,
  type ExecutionMode,
  type IdleCompactionMode,
  type ModelCapabilities,
  type ModelSelection,
  type OrchestrationV2IdleCompaction,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ReservationConflictMode,
  type ResolvedExecutionMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderState,
  type ServerSettings,
  type SpecialistAgentRoleId,
  type TaskComplexityTier,
  type TaskRiskLevel,
  type TaskSignalProfile,
  type UsageSaverCustomBudget,
  type UsageSaverMode,
  type UsageSaverSettings,
} from "@egresscode/contracts";
import {
  resolveAgentTeamAssignments,
  formatAgentTeamLeadPrompt,
  isAgentTeamThread,
  resolveTeamSelectionsFromRoleAssignments,
  sanitizeModelSelectionOptions,
} from "@egresscode/shared/agentTeamSend";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  createModelSelection,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  normalizeModelSlug,
  resolveSelectableModel,
  withImplicitFastModeDefault,
} from "@egresscode/shared/model";
import {
  canAutomaticallySelectProvider,
  canAutomaticallySubstituteProvider,
  requiresExplicitBillingSelection,
  resolveProviderBillingDriver,
  type ProviderBillingMetadataSources,
} from "@egresscode/shared/usageLimits";

import { resolveEffectiveNextTurnModelSelection } from "./handoff.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";

export {
  ALL_BUILT_IN_AGENT_ROLES,
  SPECIALIST_AGENT_ROLES,
  isAgentTeamThread,
  resolveTeamSelectionsFromRoleAssignments,
};

/**
 * Structural provider-instance shape accepted by shared team send-plan helpers.
 * Matches Web's `ProviderInstanceEntry` directly and can be constructed from any
 * `ServerProvider` via `toTeamSendProviderEntry`.
 */
export interface TeamSendProviderEntry {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly isAvailable: boolean;
  readonly status: ServerProviderState;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly snapshot?:
    | Pick<ServerProvider, "driver" | "installed" | "auth" | "models" | "status">
    | null
    | undefined;
}

/** Adapts a `ServerProvider` snapshot (such as on Mobile) into a `TeamSendProviderEntry`. */
export function toTeamSendProviderEntry(
  provider: Pick<
    ServerProvider,
    | "instanceId"
    | "driver"
    | "displayName"
    | "enabled"
    | "availability"
    | "status"
    | "models"
    | "installed"
    | "auth"
  >,
): TeamSendProviderEntry {
  return {
    instanceId: provider.instanceId,
    driverKind: provider.driver,
    displayName: resolveProviderInstanceDisplayName(provider),
    enabled: provider.enabled,
    isAvailable: provider.availability !== "unavailable",
    status: provider.status,
    models: provider.models,
    snapshot: provider,
  };
}

export interface AgentTeamSendPlan {
  /** Hydrated selection the orchestrator's normal send dispatches with. */
  readonly selection: ModelSelection;
  /** Orchestrator brief + delegation instructions + teammate roster. */
  readonly leadPrompt: string;
  /** Prompt-injected effort for the resolved lead model, when applicable. */
  readonly promptEffort?: string | null;
}

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const RUNTIME_MODEL_CATALOG_DRIVERS: ReadonlySet<string> = new Set([
  "opencode",
  "antigravity",
  "cursor",
  "pi",
  "acpRegistry",
]);

function isRuntimeModelDefaultAlias(
  provider: ProviderDriverKind,
  model: string | null | undefined,
): boolean {
  return (
    (provider === "antigravity" || provider === "acpRegistry") &&
    model === DEFAULT_MODEL_BY_PROVIDER[provider]
  );
}

function keepsUnavailableModelOptions(
  provider: ProviderDriverKind,
  model: string | null | undefined,
): boolean {
  return (
    provider !== "antigravity" &&
    !isRuntimeModelDefaultAlias(provider, model) &&
    RUNTIME_MODEL_CATALOG_DRIVERS.has(provider)
  );
}

function withoutPlanAgentOption(caps: ModelCapabilities): ModelCapabilities {
  return {
    ...caps,
    optionDescriptors: (caps.optionDescriptors ?? []).flatMap((descriptor) => {
      if (descriptor.type !== "select" || descriptor.id !== "agent") {
        return [descriptor];
      }
      const options = descriptor.options.filter((option) => option.id !== "plan");
      if (options.length === 0) {
        return [];
      }
      const currentValue =
        descriptor.currentValue && options.some((option) => option.id === descriptor.currentValue)
          ? descriptor.currentValue
          : (options.find((option) => option.isDefault)?.id ?? options[0]?.id);
      return [{ ...descriptor, options, ...(currentValue ? { currentValue } : {}) }];
    }),
  };
}

function resolveLeadDispatchState(input: {
  readonly provider: ProviderDriverKind;
  readonly model: string;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): {
  readonly promptEffort: string | null;
  readonly modelOptionsForDispatch: ReadonlyArray<ProviderOptionSelection> | undefined;
} {
  const { provider, model, models, modelOptions } = input;
  if (keepsUnavailableModelOptions(provider, model)) {
    const normalizedModel = normalizeModelSlug(model, provider);
    const modelIsInCatalog = models.some((candidate) => candidate.slug === normalizedModel);
    if (!modelIsInCatalog) {
      const preservedOptions = modelOptions?.filter(
        (option) => option.id !== "agent" || option.value !== "plan",
      );
      return {
        promptEffort: null,
        modelOptionsForDispatch:
          preservedOptions && preservedOptions.length > 0 ? preservedOptions : undefined,
      };
    }
  }
  const slug = resolveSelectableModel(provider, model, models);
  const selectedModel = models.find((candidate) => candidate.slug === slug);
  const caps = withoutPlanAgentOption(selectedModel?.capabilities ?? EMPTY_CAPABILITIES);
  const isDynamicAcpProvider = provider === "acp" || provider === "acpRegistry";
  if (isDynamicAcpProvider && (caps.optionDescriptors?.length ?? 0) === 0) {
    const preservedOptions = modelOptions?.filter(
      (option) => option.id !== "agent" || option.value !== "plan",
    );
    return {
      promptEffort: null,
      modelOptionsForDispatch:
        preservedOptions && preservedOptions.length > 0 ? preservedOptions : undefined,
    };
  }
  const selections = withImplicitFastModeDefault(caps, modelOptions);
  const descriptors = getProviderOptionDescriptors({ caps, selections });
  const primarySelectDescriptor = descriptors.find(
    (descriptor): descriptor is Extract<(typeof descriptors)[number], { type: "select" }> =>
      descriptor.type === "select",
  );
  const primaryValue = getProviderOptionCurrentValue(primarySelectDescriptor ?? null);
  return {
    promptEffort: typeof primaryValue === "string" ? primaryValue : null,
    modelOptionsForDispatch: buildExplicitProviderOptionSelectionsFromDescriptors(
      descriptors,
      selections,
    ),
  };
}

/**
 * Pure Antigravity send-readiness check shared across Web and Mobile.
 * Returns a human-readable block reason or `null` when ready to send.
 */
export function getAntigravityProviderSendBlockReason(
  provider:
    | Pick<ServerProvider, "driver" | "installed" | "auth" | "models" | "status">
    | null
    | undefined,
  model: string,
): string | null {
  if (provider?.driver !== "antigravity") return null;
  if (!provider.installed) {
    return "Install Antigravity in provider settings before sending.";
  }
  if (provider.auth.status === "unauthenticated") {
    return "Sign in to Antigravity in provider settings before sending.";
  }
  const slug = model.trim();
  if (slug.length === 0) return "Choose an Antigravity model before sending.";
  if (provider.auth.status === "unknown") return null;
  if (provider.models.length === 0) {
    return "Refresh Antigravity models in provider settings before sending.";
  }
  if (
    provider.status === "ready" &&
    slug !== ANTIGRAVITY_DEFAULT_MODEL &&
    !provider.models.some((entry) => entry.slug === slug || entry.aliases?.includes(slug))
  ) {
    return "That Antigravity model is no longer available. Choose another model.";
  }
  return null;
}

const FLASH_INSPECTOR_CANDIDATES: ReadonlyArray<{
  readonly slugPattern: RegExp;
  readonly lowEffortOption?: { readonly id: string; readonly value: string };
}> = [
  { slugPattern: /gemini.*flash/i, lowEffortOption: { id: "thinking_level", value: "low" } },
  {
    slugPattern: /gpt-6-luna|codex-spark|mini|flash/i,
    lowEffortOption: { id: "reasoningEffort", value: "low" },
  },
  { slugPattern: /haiku/i, lowEffortOption: { id: "effort", value: "low" } },
  { slugPattern: /^composer-2$/i, lowEffortOption: { id: "reasoning_effort", value: "low" } },
];

export function resolveDefaultInspectorSelection(
  providerInstanceEntries: ReadonlyArray<TeamSendProviderEntry>,
  providerInstances?: ServerSettings["providerInstances"],
): ModelSelection | null {
  const billingSources: ProviderBillingMetadataSources = {
    providers: providerInstanceEntries,
    providerInstances,
  };
  const readyEntries = providerInstanceEntries.filter(
    (entry) =>
      entry.enabled &&
      entry.isAvailable &&
      entry.status === "ready" &&
      canAutomaticallySelectProvider(entry, billingSources),
  );
  for (const candidate of FLASH_INSPECTOR_CANDIDATES) {
    for (const entry of readyEntries) {
      const matched = entry.models.find((model) => candidate.slugPattern.test(model.slug));
      if (matched) {
        return createModelSelection(
          entry.instanceId,
          matched.slug,
          candidate.lowEffortOption ? [candidate.lowEffortOption] : undefined,
        );
      }
    }
  }
  return null;
}

export interface TeamSendOverride {
  readonly teamSlot?: AgentTeamSlot | null;
  readonly sendToTeam: boolean;
  readonly sendWithoutTeam: boolean;
}

export const DEFAULT_TEAM_SEND_OVERRIDE: TeamSendOverride = {
  sendToTeam: false,
  sendWithoutTeam: false,
};

export function lastStartedTeamSlot(
  projection:
    | {
        readonly runs: ReadonlyArray<{
          readonly userMessageId: string;
          readonly startedAt: unknown;
          readonly status: string;
        }>;
        readonly messages: ReadonlyArray<{
          readonly id: string;
          readonly teamSlot?: AgentTeamSlot | null | undefined;
          readonly acceptedTeamSteer?: { readonly slot: AgentTeamSlot | null } | undefined;
        }>;
      }
    | null
    | undefined,
): AgentTeamSlot | null | undefined {
  const run = projection?.runs.findLast(
    (run) => run.startedAt !== null && run.status !== "rolled_back" && run.status !== "queued",
  );
  if (!run) return undefined;
  const opening = projection?.messages.find((message) => message.id === run.userMessageId);
  return opening?.acceptedTeamSteer ? opening.acceptedTeamSteer.slot : opening?.teamSlot;
}

export function readTeamSendOverride(
  overridesByRouteKey: Readonly<Record<string, TeamSendOverride>> | undefined,
  routeKey: string,
  previousSlot?: AgentTeamSlot | null,
): TeamSendOverride {
  return (
    overridesByRouteKey?.[routeKey] ??
    (previousSlot === undefined
      ? DEFAULT_TEAM_SEND_OVERRIDE
      : {
          teamSlot: previousSlot,
          sendToTeam: previousSlot !== null,
          sendWithoutTeam: previousSlot === null,
        })
  );
}

export function applyTeamSendOverridePatch(
  overridesByRouteKey: Readonly<Record<string, TeamSendOverride>>,
  routeKey: string,
  patch: Partial<TeamSendOverride>,
): Readonly<Record<string, TeamSendOverride>> {
  const previous = readTeamSendOverride(overridesByRouteKey, routeKey);
  const slot = patch.teamSlot === undefined ? previous.teamSlot : patch.teamSlot;
  const next: TeamSendOverride = {
    ...(slot === undefined ? {} : { teamSlot: slot }),
    sendToTeam: patch.sendToTeam ?? previous.sendToTeam,
    sendWithoutTeam: patch.sendWithoutTeam ?? previous.sendWithoutTeam,
  };
  if (
    next.teamSlot === previous.teamSlot &&
    next.sendToTeam === previous.sendToTeam &&
    next.sendWithoutTeam === previous.sendWithoutTeam
  ) {
    return overridesByRouteKey;
  }
  if (next.teamSlot === undefined && !next.sendToTeam && !next.sendWithoutTeam) {
    if (!(routeKey in overridesByRouteKey)) {
      return overridesByRouteKey;
    }
    const { [routeKey]: _removed, ...rest } = overridesByRouteKey;
    return rest;
  }
  return {
    ...overridesByRouteKey,
    [routeKey]: next,
  };
}

function providerCanLead(provider: TeamSendProviderEntry | undefined, model: string): boolean {
  return (
    !!provider?.enabled &&
    provider.isAvailable &&
    provider.status === "ready" &&
    getAntigravityProviderSendBlockReason(provider.snapshot, model) === null
  );
}

/**
 * Resolves the available role catalog, normalizing custom role definitions and
 * merging built-in specialist roles when requested or assigned.
 */
export function resolveAvailableAgentRoles(
  configuredRoles?:
    | ReadonlyArray<{ readonly id: string; readonly label: string; readonly prompt?: string }>
    | undefined,
  options?: {
    readonly includeSpecialists?: boolean | undefined;
    readonly assignedRoleIds?: Iterable<string> | undefined;
  },
): ReadonlyArray<AgentRole> {
  const includeSpecialists = options?.includeSpecialists ?? true;
  const assignedIds = options?.assignedRoleIds ? new Set(options.assignedRoleIds) : null;
  if (!configuredRoles && assignedIds === null && includeSpecialists) {
    return ALL_BUILT_IN_AGENT_ROLES;
  }
  const normalized = configuredRoles ? normalizeAgentRoles(configuredRoles) : DEFAULT_AGENT_ROLES;
  if (!includeSpecialists) return normalized;
  const seen = new Set(normalized.map((role) => role.id));
  const catalog = assignedIds === null ? SPECIALIST_AGENT_ROLES : ALL_BUILT_IN_AGENT_ROLES;
  const extraRoles = catalog.filter(
    ({ id }) => !seen.has(id) && (assignedIds === null || assignedIds.has(id)),
  );
  return extraRoles.length > 0 ? [...normalized, ...extraRoles] : normalized;
}

export function resolveRouteTeamPendingHandoffSelection(input: {
  readonly previousSlot?: AgentTeamSlot | null | undefined;
  readonly roles?: readonly AgentRole[];
  readonly overridesByRouteKey: Readonly<Record<string, TeamSendOverride>> | undefined;
  readonly routeKey: string;
  readonly selectedModelSelection: ModelSelection | null | undefined;
  readonly isExistingTeam: boolean;
  readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null | undefined;
  readonly roleAssignments: AgentRoleAssignments | undefined;
  readonly agentTeams?: ReadonlyArray<AgentTeam> | undefined;
  readonly providerInstanceEntries: ReadonlyArray<TeamSendProviderEntry>;
  readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
}): ModelSelection | null {
  const override = readTeamSendOverride(
    input.overridesByRouteKey,
    input.routeKey,
    input.previousSlot,
  );
  const assignments =
    override.teamSlot == null
      ? input.roleAssignments
      : resolveAgentTeamAssignments(
          override.teamSlot,
          input.roles ?? [],
          input.roleAssignments,
          input.agentTeams,
        );
  const selections = resolveTeamSelectionsFromRoleAssignments(assignments);
  const canOptInTeamSend =
    override.teamSlot != null
      ? agentTeamSendBlockReason({
          strictRoster: true,
          selections,
          roleAssignments: assignments,
          providerInstanceEntries: input.providerInstanceEntries,
        }) === null
      : (override.sendToTeam && selections.length >= 2) ||
        ((input.multipleModelSelections?.length ?? 0) >= 2 &&
          assignments?.orchestrator !== undefined);
  const orchestratorSelection = assignments?.orchestrator;
  const orchestratorProviderEntry = orchestratorSelection
    ? input.providerInstanceEntries.find(
        (entry) => entry.instanceId === orchestratorSelection.instanceId,
      )
    : undefined;
  const billingSources: ProviderBillingMetadataSources = {
    providers: input.providerInstanceEntries,
    providerInstances: input.providerInstances,
  };
  const orchestratorAvailable =
    orchestratorSelection !== undefined &&
    providerCanLead(orchestratorProviderEntry, orchestratorSelection.model);
  const keepUnavailableOrchestrator =
    !orchestratorAvailable &&
    orchestratorSelection !== undefined &&
    (requiresExplicitBillingSelection(orchestratorSelection, billingSources) ||
      (input.selectedModelSelection != null &&
        !canAutomaticallySubstituteProvider(
          orchestratorSelection,
          input.selectedModelSelection,
          billingSources,
        )));
  return resolveEffectiveNextTurnModelSelection({
    selectedModelSelection: input.selectedModelSelection,
    isExistingTeam: input.isExistingTeam,
    sendToTeam: canOptInTeamSend,
    sendWithoutTeam: override.sendWithoutTeam,
    roleAssignments: assignments,
    orchestratorAvailable: orchestratorAvailable || keepUnavailableOrchestrator,
  });
}

export function buildAgentTeamSendPlan(input: {
  readonly selections: ReadonlyArray<ModelSelection>;
  readonly providerInstanceEntries: ReadonlyArray<TeamSendProviderEntry>;
  readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
  readonly messageText: string;
  readonly roleAssignments?: ReadonlyMap<string, ModelSelection> | undefined;
  readonly roles?:
    | ReadonlyArray<{ readonly id: string; readonly label: string; readonly prompt?: string }>
    | undefined;
  readonly strictRoster?: boolean;
  readonly isFollowUp?: boolean;
  /** The model in the composer, used when the assigned lead is unavailable. */
  readonly composerSelection?: ModelSelection | null | undefined;
  readonly includeSpecialistRoles?: boolean | undefined;
}): AgentTeamSendPlan | null {
  const orchestratorAssignment = input.roleAssignments?.get("orchestrator");
  if (!orchestratorAssignment) return null;
  const normalizedRoles = resolveAvailableAgentRoles(input.roles, {
    includeSpecialists: input.includeSpecialistRoles ?? true,
    assignedRoleIds: input.roleAssignments?.keys(),
  });
  const providerFor = (instanceId: ModelSelection["instanceId"]) =>
    input.providerInstanceEntries.find((entry) => entry.instanceId === instanceId);
  const sanitizeSelection = (selection: ModelSelection) => {
    const provider = providerFor(selection.instanceId);
    const model = provider?.models.find((candidate) => candidate.slug === selection.model);
    const optionDescriptors = model?.capabilities?.optionDescriptors;
    const isDynamicAcpProvider =
      provider?.driverKind === "acp" || provider?.driverKind === "acpRegistry";
    const supportedOptionIds =
      optionDescriptors === undefined || (isDynamicAcpProvider && optionDescriptors.length === 0)
        ? undefined
        : optionDescriptors.map((option) => option.id);
    return sanitizeModelSelectionOptions(selection, supportedOptionIds);
  };
  const billingSources: ProviderBillingMetadataSources = {
    providers: input.providerInstanceEntries,
    providerInstances: input.providerInstances,
  };
  const effectiveRoleAssignments = new Map(input.roleAssignments);
  if (
    !input.strictRoster &&
    !effectiveRoleAssignments.has("inspector") &&
    normalizedRoles.some((role) => role.id === "inspector")
  ) {
    const defaultInspector = resolveDefaultInspectorSelection(
      input.providerInstanceEntries,
      input.providerInstances,
    );
    if (defaultInspector) effectiveRoleAssignments.set("inspector", defaultInspector);
  }
  const assignedLead = sanitizeSelection(orchestratorAssignment);
  const picked = input.composerSelection ?? null;
  const leadBase = providerCanLead(providerFor(assignedLead.instanceId), assignedLead.model)
    ? assignedLead
    : picked !== null &&
        canAutomaticallySubstituteProvider(assignedLead, picked, billingSources) &&
        providerCanLead(providerFor(picked.instanceId), picked.model)
      ? sanitizeSelection(picked)
      : null;
  if (leadBase === null) return null;
  const leadProvider = providerFor(leadBase.instanceId);
  if (!leadProvider) return null;
  const leadProviderState = resolveLeadDispatchState({
    provider: leadProvider.driverKind,
    model: leadBase.model,
    models: leadProvider.models,
    modelOptions: leadBase.options,
  });
  const leadPrompt = formatAgentTeamLeadPrompt({
    selections: input.selections,
    roles: normalizedRoles,
    roleAssignments: effectiveRoleAssignments,
    leadSelection: leadBase,
    providerFor,
    sanitizeSelection,
    isFollowUp: input.isFollowUp ?? false,
  });
  return {
    selection: createModelSelection(
      leadBase.instanceId,
      leadBase.model,
      leadProviderState.modelOptionsForDispatch,
    ),
    leadPrompt,
    ...(leadProviderState.promptEffort ? { promptEffort: leadProviderState.promptEffort } : {}),
  };
}

export type AgentTeamSendBlockReason =
  | "no-orchestrator"
  | "too-few-models"
  | "teammates-unavailable"
  | "orchestrator-unavailable";

export const AGENT_TEAM_SEND_BLOCK_MESSAGES: Record<AgentTeamSendBlockReason, string> = {
  "no-orchestrator": "Assign an Orchestrator role to send to the team.",
  "teammates-unavailable": "No teammates available.",
  "too-few-models": "A team needs at least 2 models.",
  "orchestrator-unavailable": "Orchestrator model unavailable.",
};

/**
 * Why a team send cannot start, mirroring the checks `buildAgentTeamSendPlan`
 * makes before it returns null. Null when nothing blocks it.
 */
export function agentTeamSendBlockReason(input: {
  readonly strictRoster?: boolean;
  readonly selections: ReadonlyArray<ModelSelection>;
  readonly roleAssignments: AgentRoleAssignments | undefined;
  readonly providerInstanceEntries: ReadonlyArray<TeamSendProviderEntry>;
}): AgentTeamSendBlockReason | null {
  const orchestratorAssignment = input.roleAssignments?.orchestrator;
  if (!orchestratorAssignment) return "no-orchestrator";
  if (!input.strictRoster && input.selections.length < 2) return "too-few-models";
  const leadBase =
    input.selections.find(
      (selection) =>
        selection.instanceId === orchestratorAssignment.instanceId &&
        selection.model === orchestratorAssignment.model,
    ) ?? orchestratorAssignment;
  const leadProvider = input.providerInstanceEntries.find(
    (entry) => entry.instanceId === leadBase.instanceId,
  );
  if (
    !leadProvider?.enabled ||
    !leadProvider.isAvailable ||
    leadProvider.status !== "ready" ||
    getAntigravityProviderSendBlockReason(leadProvider.snapshot, leadBase.model)
  ) {
    return "orchestrator-unavailable";
  }
  if (
    input.strictRoster &&
    !Object.entries(input.roleAssignments ?? {}).some(
      ([role, selection]) =>
        role !== "orchestrator" &&
        providerCanLead(
          input.providerInstanceEntries.find((entry) => entry.instanceId === selection.instanceId),
          selection.model,
        ),
    )
  )
    return "teammates-unavailable";
  return null;
}

export type AgentTeamSendResolution =
  | {
      readonly kind: "team";
      readonly plan: AgentTeamSendPlan;
      readonly selections: ReadonlyArray<ModelSelection>;
    }
  | { readonly kind: "blocked"; readonly reason: AgentTeamSendBlockReason }
  | { readonly kind: "none" };

/** Resolves agent-team send from `sendToTeam` / role roster; blocks when the plan cannot be built. */
export function resolveAgentTeamSend(
  input: (
    | {
        readonly sendToTeam: boolean;
        readonly sendWithoutTeam: boolean;
        readonly overridesByRouteKey?: never;
        readonly routeKey?: never;
      }
    | {
        readonly overridesByRouteKey: Readonly<Record<string, TeamSendOverride>> | undefined;
        readonly routeKey: string;
        readonly sendToTeam?: never;
        readonly sendWithoutTeam?: never;
      }
  ) & {
    readonly isExistingTeam: boolean;
    readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
    readonly roleAssignments: AgentRoleAssignments | undefined;
    readonly roles?:
      | ReadonlyArray<{ readonly id: string; readonly label: string; readonly prompt?: string }>
      | undefined;
    readonly providerInstanceEntries: ReadonlyArray<TeamSendProviderEntry>;
    readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
    readonly messageText: string;
    readonly composerSelection?: ModelSelection | null | undefined;
  },
): AgentTeamSendResolution {
  const billingSources: ProviderBillingMetadataSources = {
    providers: input.providerInstanceEntries,
    providerInstances: input.providerInstances,
  };
  const routeOverride =
    input.routeKey !== undefined
      ? readTeamSendOverride(input.overridesByRouteKey, input.routeKey)
      : undefined;
  const sendToTeam = routeOverride ? routeOverride.sendToTeam : (input.sendToTeam ?? false);
  const sendWithoutTeam = routeOverride
    ? routeOverride.sendWithoutTeam
    : (input.sendWithoutTeam ?? false);
  const optedIn = sendToTeam && !input.isExistingTeam;
  const teamSelections =
    optedIn || input.isExistingTeam
      ? resolveTeamSelectionsFromRoleAssignments(input.roleAssignments)
      : input.multipleModelSelections;
  const plan =
    sendWithoutTeam ||
    teamSelections === null ||
    (!input.isExistingTeam && teamSelections.length < 2)
      ? null
      : buildAgentTeamSendPlan({
          selections: teamSelections,
          providerInstanceEntries: input.providerInstanceEntries,
          providerInstances: input.providerInstances,
          messageText: input.messageText,
          roleAssignments:
            input.roleAssignments && Object.keys(input.roleAssignments).length > 0
              ? new Map(Object.entries(input.roleAssignments))
              : undefined,
          roles: input.roles,
          isFollowUp: input.isExistingTeam,
          composerSelection: input.composerSelection,
        });
  if (plan !== null && teamSelections !== null) {
    return { kind: "team", plan, selections: teamSelections };
  }
  const leadSubstitutionBlocked = isTeamLeadSubstitutionBlocked({
    orchestrator: input.roleAssignments?.orchestrator,
    composerSelection: input.composerSelection,
    billingSources,
  });
  if (optedIn && !sendWithoutTeam) {
    const reason =
      agentTeamSendBlockReason({
        selections: teamSelections ?? [],
        roleAssignments: input.roleAssignments,
        providerInstanceEntries: input.providerInstanceEntries,
      }) ?? "orchestrator-unavailable";
    // A usage-limited or offline non-OpenAI lead must not swallow the click; OpenAI billing targets block explicitly.
    if (reason === "orchestrator-unavailable" && !leadSubstitutionBlocked) {
      return { kind: "none" };
    }
    return { kind: "blocked", reason };
  }
  if (input.isExistingTeam && !sendWithoutTeam && leadSubstitutionBlocked) {
    return { kind: "blocked", reason: "orchestrator-unavailable" };
  }
  return { kind: "none" };
}

function isTeamLeadSubstitutionBlocked(input: {
  readonly orchestrator: ModelSelection | undefined;
  readonly composerSelection?: ModelSelection | null | undefined;
  readonly billingSources: ProviderBillingMetadataSources;
}): boolean {
  const { orchestrator, composerSelection, billingSources } = input;
  if (orchestrator === undefined) return false;
  return (
    requiresExplicitBillingSelection(orchestrator, billingSources) ||
    resolveProviderBillingDriver(orchestrator, billingSources) === null ||
    (composerSelection != null &&
      !canAutomaticallySubstituteProvider(orchestrator, composerSelection, billingSources))
  );
}

export type ExecutionModeCode = "Mode A" | "Mode B" | "Mode C" | "Mode D";

export interface ResolvedExecutionModeMeta {
  readonly mode: ResolvedExecutionMode;
  readonly code: ExecutionModeCode;
  readonly label: string;
  readonly shortLabel: string;
  readonly summary: string;
}

export const RESOLVED_EXECUTION_MODE_META: Readonly<
  Record<ResolvedExecutionMode, ResolvedExecutionModeMeta>
> = {
  native: {
    mode: "native",
    code: "Mode A",
    label: "Single agent",
    shortLabel: "Mode A (Single agent)",
    summary: "Direct single-agent execution without extra coordination overhead.",
  },
  augmented: {
    mode: "augmented",
    code: "Mode B",
    label: "Augmented agent",
    shortLabel: "Mode B (Augmented agent)",
    summary: "Single agent augmented with shared scratchpad and checklist tracking.",
  },
  team: {
    mode: "team",
    code: "Mode C",
    label: "Orchestrator team",
    shortLabel: "Mode C (Orchestrator team)",
    summary: "Orchestrator coordinating specialist teammates with file reservations and review.",
  },
  hybrid: {
    mode: "hybrid",
    code: "Mode D",
    label: "Hybrid adaptive",
    shortLabel: "Mode D (Hybrid adaptive)",
    summary: "Starts lean and dynamically escalates or de-escalates capabilities mid-run.",
  },
};

export const EXECUTION_MODE_LABELS: Readonly<Record<ExecutionMode, string>> = {
  auto: "Automatic",
  native: "Single agent",
  augmented: "Augmented agent",
  team: "Orchestrator team",
  hybrid: "Hybrid adaptive",
  manual: "Manual agents",
};

export const USAGE_SAVER_MODE_LABELS: Readonly<Record<UsageSaverMode, string>> = {
  "efficiency-first": "Efficiency first",
  balanced: "Balanced",
  "quality-first": "Quality first",
  "maximum-verification": "Maximum verification",
  custom: "Custom budget",
};

export interface AdaptiveExecutionSettingsPatch {
  readonly executionMode?: ExecutionMode | undefined;
  readonly capabilities?: Partial<CapabilityActivationPolicy> | undefined;
  readonly orchestrationPolicy?: Partial<AdaptiveOrchestrationPolicy> | undefined;
  readonly usageSaver?: Partial<UsageSaverSettings> | undefined;
}

/** Merges base adaptive execution settings with an optional project or per-route override. */
export function resolveEffectiveAdaptiveExecutionSettings(
  base?: AdaptiveExecutionSettingsPatch | null | undefined,
  override?: AdaptiveExecutionSettingsPatch | null | undefined,
): AdaptiveExecutionSettings {
  const customBudget: UsageSaverCustomBudget | undefined =
    base?.usageSaver?.customBudget !== undefined || override?.usageSaver?.customBudget !== undefined
      ? {
          ...base?.usageSaver?.customBudget,
          ...override?.usageSaver?.customBudget,
        }
      : undefined;
  return {
    executionMode:
      override?.executionMode ??
      base?.executionMode ??
      DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.executionMode,
    capabilities: {
      scratchpadPolicy:
        override?.capabilities?.scratchpadPolicy ??
        base?.capabilities?.scratchpadPolicy ??
        DEFAULT_CAPABILITY_ACTIVATION_POLICY.scratchpadPolicy,
      checklistPolicy:
        override?.capabilities?.checklistPolicy ??
        base?.capabilities?.checklistPolicy ??
        DEFAULT_CAPABILITY_ACTIVATION_POLICY.checklistPolicy,
      teamPolicy:
        override?.capabilities?.teamPolicy ??
        base?.capabilities?.teamPolicy ??
        DEFAULT_CAPABILITY_ACTIVATION_POLICY.teamPolicy,
    },
    orchestrationPolicy: {
      maxParallelAgents:
        override?.orchestrationPolicy?.maxParallelAgents ??
        base?.orchestrationPolicy?.maxParallelAgents ??
        DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY.maxParallelAgents,
      maxReviewRounds:
        override?.orchestrationPolicy?.maxReviewRounds ??
        base?.orchestrationPolicy?.maxReviewRounds ??
        DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY.maxReviewRounds,
      escalationRiskThreshold:
        override?.orchestrationPolicy?.escalationRiskThreshold ??
        base?.orchestrationPolicy?.escalationRiskThreshold ??
        DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY.escalationRiskThreshold,
      allowDynamicEscalation:
        override?.orchestrationPolicy?.allowDynamicEscalation ??
        base?.orchestrationPolicy?.allowDynamicEscalation ??
        DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY.allowDynamicEscalation,
      reservationConflictMode:
        override?.orchestrationPolicy?.reservationConflictMode ??
        base?.orchestrationPolicy?.reservationConflictMode ??
        DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY.reservationConflictMode,
    },
    usageSaver: {
      mode:
        override?.usageSaver?.mode ?? base?.usageSaver?.mode ?? DEFAULT_USAGE_SAVER_SETTINGS.mode,
      preserveVerificationQuality:
        override?.usageSaver?.preserveVerificationQuality ??
        base?.usageSaver?.preserveVerificationQuality ??
        DEFAULT_USAGE_SAVER_SETTINGS.preserveVerificationQuality,
      ...(customBudget !== undefined ? { customBudget } : {}),
    },
  };
}

export interface UsageSaverExecutionProfile {
  readonly mode: UsageSaverMode;
  readonly label: string;
  readonly idleCompactionMode: IdleCompactionMode;
  readonly maxParallelAgents: number;
  readonly maxReviewRounds: number;
  readonly escalationRiskThreshold: number;
  readonly preferNativeMode: boolean;
  readonly requireIndependentVerification: boolean;
  readonly preserveVerificationQuality: boolean;
  readonly customBudget: UsageSaverCustomBudget | null;
}

function clampParallelAgents(value: number): number {
  return Math.max(1, Math.min(16, Math.round(value)));
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Resolves the effective client-side execution budget and idle compaction policy
 * from a `UsageSaverSettings` configuration and base orchestration policy.
 */
export function resolveUsageSaverExecutionProfile(
  usageSaver?: UsageSaverSettings | null | undefined,
  baseOrchestrationPolicy?: AdaptiveOrchestrationPolicy | null | undefined,
): UsageSaverExecutionProfile {
  const effectiveUsageSaver = usageSaver ?? DEFAULT_USAGE_SAVER_SETTINGS;
  const policy = baseOrchestrationPolicy ?? DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY;
  const mode = effectiveUsageSaver.mode;
  const preserveVerificationQuality = effectiveUsageSaver.preserveVerificationQuality;

  switch (mode) {
    case "efficiency-first":
      return {
        mode,
        label: USAGE_SAVER_MODE_LABELS[mode],
        idleCompactionMode: "beforeCacheExpires",
        maxParallelAgents: clampParallelAgents(Math.min(policy.maxParallelAgents, 2)),
        maxReviewRounds: preserveVerificationQuality
          ? Math.max(1, Math.min(policy.maxReviewRounds, 1))
          : Math.min(policy.maxReviewRounds, 1),
        escalationRiskThreshold: clampUnit(Math.max(policy.escalationRiskThreshold, 0.85)),
        preferNativeMode: true,
        requireIndependentVerification: false,
        preserveVerificationQuality,
        customBudget: null,
      };
    case "balanced":
      return {
        mode,
        label: USAGE_SAVER_MODE_LABELS[mode],
        idleCompactionMode: "onReturn",
        maxParallelAgents: clampParallelAgents(policy.maxParallelAgents),
        maxReviewRounds: policy.maxReviewRounds,
        escalationRiskThreshold: clampUnit(policy.escalationRiskThreshold),
        preferNativeMode: false,
        requireIndependentVerification: false,
        preserveVerificationQuality,
        customBudget: null,
      };
    case "quality-first":
      return {
        mode,
        label: USAGE_SAVER_MODE_LABELS[mode],
        idleCompactionMode: "onReturn",
        maxParallelAgents: clampParallelAgents(Math.max(policy.maxParallelAgents, 4)),
        maxReviewRounds: Math.max(policy.maxReviewRounds, 2),
        escalationRiskThreshold: clampUnit(Math.min(policy.escalationRiskThreshold, 0.55)),
        preferNativeMode: false,
        requireIndependentVerification: true,
        preserveVerificationQuality,
        customBudget: null,
      };
    case "maximum-verification":
      return {
        mode,
        label: USAGE_SAVER_MODE_LABELS[mode],
        idleCompactionMode: "onReturn",
        maxParallelAgents: clampParallelAgents(Math.max(policy.maxParallelAgents, 6)),
        maxReviewRounds: Math.max(policy.maxReviewRounds, 3),
        escalationRiskThreshold: clampUnit(Math.min(policy.escalationRiskThreshold, 0.4)),
        preferNativeMode: false,
        requireIndependentVerification: true,
        preserveVerificationQuality: true,
        customBudget: null,
      };
    case "custom": {
      const budget = effectiveUsageSaver.customBudget ?? null;
      const tightBudget =
        (budget?.maxTotalTokens !== undefined && budget.maxTotalTokens <= 100_000) ||
        (budget?.maxCostUsd !== undefined && budget.maxCostUsd <= 1);
      return {
        mode,
        label: USAGE_SAVER_MODE_LABELS[mode],
        idleCompactionMode: tightBudget ? "beforeCacheExpires" : "onReturn",
        maxParallelAgents: clampParallelAgents(
          budget?.maxParallelSubagents ?? policy.maxParallelAgents,
        ),
        maxReviewRounds: preserveVerificationQuality
          ? Math.max(1, policy.maxReviewRounds)
          : policy.maxReviewRounds,
        escalationRiskThreshold: clampUnit(
          tightBudget
            ? Math.max(policy.escalationRiskThreshold, 0.8)
            : policy.escalationRiskThreshold,
        ),
        preferNativeMode: tightBudget,
        requireIndependentVerification: false,
        preserveVerificationQuality,
        customBudget: budget,
      };
    }
  }
}

/**
 * Maps Usage Saver and an explicit configured `IdleCompactionMode` to the effective
 * idle compaction policy. Explicit `"off"` is always respected unless overridden;
 * `"efficiency-first"` upgrades `"onReturn"` to `"beforeCacheExpires"`.
 */
export function resolveAdaptiveIdleCompactionMode(input: {
  readonly usageSaver?: UsageSaverSettings | null | undefined;
  readonly configuredIdleCompaction?: IdleCompactionMode | undefined;
}): IdleCompactionMode {
  const profile = resolveUsageSaverExecutionProfile(input.usageSaver);
  if (input.configuredIdleCompaction === "off") {
    return "off";
  }
  if (input.configuredIdleCompaction === "beforeCacheExpires") {
    return "beforeCacheExpires";
  }
  return profile.idleCompactionMode;
}

/** Converts an `IdleCompactionMode` into the turn-command wire value (`undefined` when `"off"`). */
export function resolveAdaptiveTurnIdleCompaction(
  mode: IdleCompactionMode,
): OrchestrationV2IdleCompaction | undefined {
  return mode === "off" ? undefined : mode;
}

const SECURITY_SIGNAL_REGEX =
  /\b(auth|oauth|token|secret|security|xss|csrf|sql injection|permission|sandbox|encrypt|credential)\b/iu;
const CROSS_SURFACE_SIGNAL_REGEX =
  /\b(web and mobile|desktop and mobile|cross-surface|all surfaces|contracts.*server.*web|web.*mobile)\b/iu;
const PARALLEL_WORKSTREAM_REGEX =
  /\b(parallel|workstream|wave|multi-file|refactor across|migrate all|end-to-end)\b/iu;
const TESTING_SIGNAL_REGEX =
  /\b(test|vitest|regression|coverage|e2e|unit test|integration test)\b/iu;
const PERF_SIGNAL_REGEX = /\b(performance|latency|memory leak|profil|benchmark|optimi[sz]e)\b/iu;
const DEBUG_SIGNAL_REGEX = /\b(debug|crash|race condition|deadlock|flaky|bug|stack trace)\b/iu;

/**
 * Estimates lightweight client-side task signals from prompt text and thread context
 * when server-computed signals are not yet present.
 */
export function estimateClientTaskSignals(input: {
  readonly messageText: string;
  readonly workspaceRootCount?: number | undefined;
  readonly hasExistingScratchpadState?: boolean | undefined;
  readonly hasExistingChecklistState?: boolean | undefined;
  readonly overrides?: Partial<TaskSignalProfile> | undefined;
}): TaskSignalProfile {
  const trimmed = input.messageText.trim();
  const promptCharCount = trimmed.length;
  const lineCount = trimmed.length === 0 ? 0 : trimmed.split(/\r?\n/u).length;
  const bulletCount = (trimmed.match(/^\s*(?:[-*]|\d+\.)\s+/gmu) ?? []).length;
  const fileMentionCount = (
    trimmed.match(/\b[\w./-]+\.(?:ts|tsx|js|jsx|json|md|rs|py|go)\b/gu) ?? []
  ).length;
  const workspaceRootCount = Math.max(1, input.workspaceRootCount ?? 1);
  const hasSecuritySensitiveScope =
    input.overrides?.hasSecuritySensitiveScope ?? SECURITY_SIGNAL_REGEX.test(trimmed);
  const requiresCrossSurfaceParity =
    input.overrides?.requiresCrossSurfaceParity ??
    (CROSS_SURFACE_SIGNAL_REGEX.test(trimmed) || workspaceRootCount > 1);
  const hasParallelCue = PARALLEL_WORKSTREAM_REGEX.test(trimmed);

  const estimatedFileCount =
    input.overrides?.estimatedFileCount ?? Math.max(fileMentionCount, bulletCount >= 3 ? 4 : 1);
  const estimatedStepCount =
    input.overrides?.estimatedStepCount ?? Math.max(1, bulletCount || (lineCount >= 6 ? 3 : 1));
  const parallelizableWorkstreams =
    input.overrides?.parallelizableWorkstreams ??
    (hasParallelCue || requiresCrossSurfaceParity || bulletCount >= 4 ? 2 : 1);

  const rawComplexity =
    (promptCharCount > 800 ? 0.35 : promptCharCount > 250 ? 0.2 : 0.08) +
    (estimatedStepCount >= 4 ? 0.25 : estimatedStepCount >= 2 ? 0.12 : 0) +
    (estimatedFileCount >= 4 ? 0.2 : estimatedFileCount >= 2 ? 0.1 : 0) +
    (parallelizableWorkstreams >= 2 ? 0.2 : 0) +
    (requiresCrossSurfaceParity ? 0.15 : 0);
  const complexityScore = clampUnit(input.overrides?.complexityScore ?? rawComplexity);

  const rawRisk =
    (hasSecuritySensitiveScope ? 0.55 : 0.1) +
    (requiresCrossSurfaceParity ? 0.2 : 0) +
    (estimatedFileCount >= 5 ? 0.15 : 0);
  const riskScore = clampUnit(input.overrides?.riskScore ?? rawRisk);

  const rawUncertainty =
    (trimmed.includes("?") && promptCharCount > 120 ? 0.35 : 0.15) +
    (DEBUG_SIGNAL_REGEX.test(trimmed) ? 0.3 : 0) +
    (workspaceRootCount > 1 ? 0.2 : 0);
  const uncertaintyScore = clampUnit(input.overrides?.uncertaintyScore ?? rawUncertainty);

  const requiresIndependentVerification =
    input.overrides?.requiresIndependentVerification ??
    (hasSecuritySensitiveScope || requiresCrossSurfaceParity || riskScore >= 0.6);

  const detectedDomains = new Set<string>(input.overrides?.detectedDomains ?? []);
  if (hasSecuritySensitiveScope) detectedDomains.add("security");
  if (TESTING_SIGNAL_REGEX.test(trimmed)) detectedDomains.add("testing");
  if (PERF_SIGNAL_REGEX.test(trimmed)) detectedDomains.add("performance");
  if (DEBUG_SIGNAL_REGEX.test(trimmed)) detectedDomains.add("debugging");
  if (requiresCrossSurfaceParity) detectedDomains.add("integration");

  const complexityTier: TaskComplexityTier =
    input.overrides?.complexityTier ??
    (parallelizableWorkstreams >= 2 && complexityScore >= 0.65
      ? "multi_workstream"
      : complexityScore >= 0.65
        ? "complex"
        : complexityScore >= 0.35
          ? "moderate"
          : complexityScore >= 0.15
            ? "simple"
            : "trivial");

  const riskLevel: TaskRiskLevel =
    input.overrides?.riskLevel ??
    (riskScore >= 0.85
      ? "critical"
      : riskScore >= 0.6
        ? "high"
        : riskScore >= 0.3
          ? "medium"
          : "low");

  return {
    complexityScore,
    riskScore,
    uncertaintyScore,
    estimatedFileCount,
    estimatedStepCount,
    workspaceRootCount,
    parallelizableWorkstreams,
    requiresCrossSurfaceParity,
    requiresIndependentVerification,
    hasSecuritySensitiveScope,
    hasExistingScratchpadState:
      input.overrides?.hasExistingScratchpadState ?? input.hasExistingScratchpadState ?? false,
    hasExistingChecklistState:
      input.overrides?.hasExistingChecklistState ?? input.hasExistingChecklistState ?? false,
    promptCharCount,
    ...(detectedDomains.size > 0 ? { detectedDomains: [...detectedDomains] } : {}),
    complexityTier,
    riskLevel,
  };
}

const SPECIALIST_ROLE_ID_SET = new Set<string>(SPECIALIST_AGENT_ROLE_IDS);

function deriveRecommendedSpecialistRoles(
  signals: TaskSignalProfile,
  resolvedMode: ResolvedExecutionMode,
  roleAssignments: AgentRoleAssignments | undefined,
  requireIndependentVerification: boolean,
): ReadonlyArray<SpecialistAgentRoleId> {
  if (resolvedMode === "native") return [];
  const roles = new Set<SpecialistAgentRoleId>();
  if (roleAssignments) {
    for (const roleId of Object.keys(roleAssignments)) {
      if (SPECIALIST_ROLE_ID_SET.has(roleId)) {
        roles.add(roleId as SpecialistAgentRoleId);
      }
    }
  }
  const domains = new Set(signals.detectedDomains ?? []);
  if (signals.hasSecuritySensitiveScope || domains.has("security")) {
    roles.add("security-reviewer");
  }
  if (domains.has("debugging")) {
    roles.add("debugger");
  }
  if (domains.has("performance")) {
    roles.add("performance-specialist");
  }
  if (domains.has("testing") || requireIndependentVerification) {
    roles.add("test-engineer");
  }
  if (signals.requiresCrossSurfaceParity || signals.workspaceRootCount > 1) {
    roles.add("integration-specialist");
  }
  if (
    (resolvedMode === "team" || resolvedMode === "hybrid") &&
    (signals.requiresIndependentVerification || requireIndependentVerification)
  ) {
    roles.add("reviewer");
  }
  if (resolvedMode === "team" && signals.complexityScore >= 0.7) {
    roles.add("architect");
  }
  return [...roles];
}

export interface AdaptiveSendPlanInput {
  readonly teamSlot?: AgentTeamSlot | null | undefined;
  readonly isTeammateAvailable?: (selection: ModelSelection) => boolean;
  readonly adaptiveSettings?: AdaptiveExecutionSettingsPatch | null | undefined;
  readonly routeOverride?: AdaptiveExecutionSettingsPatch | null | undefined;
  readonly configuredIdleCompaction?: IdleCompactionMode | undefined;
  readonly messageText: string;
  readonly isExistingTeam: boolean;
  readonly hasExistingScratchpadState?: boolean | undefined;
  readonly hasExistingChecklistState?: boolean | undefined;
  readonly workspaceRootCount?: number | undefined;
  readonly sendToTeam?: boolean | undefined;
  readonly sendWithoutTeam?: boolean | undefined;
  readonly multipleModelSelections?: ReadonlyArray<ModelSelection> | null | undefined;
  readonly roleAssignments?: AgentRoleAssignments | undefined;
  readonly agentTeams?: ReadonlyArray<AgentTeam> | undefined;
  readonly roles?: ReadonlyArray<AgentRole> | undefined;
  readonly providerInstanceEntries: ReadonlyArray<TeamSendProviderEntry>;
  readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
  readonly composerSelection?: ModelSelection | null | undefined;
  readonly signals?: Partial<TaskSignalProfile> | undefined;
}

export interface AdaptiveSendPlanPreview {
  readonly requestedMode: ExecutionMode;
  readonly resolvedMode: ResolvedExecutionMode;
  readonly modeCode: ExecutionModeCode;
  readonly modeLabel: string;
  readonly rationaleSummary: string;
  readonly reasonCodes: ReadonlyArray<string>;
  readonly activatedCapabilities: ReadonlyArray<AdaptiveCapability>;
  readonly recommendedRoles: ReadonlyArray<SpecialistAgentRoleId>;
  readonly maxParallelAgents: number;
  readonly maxReviewRounds: number;
  readonly reservationConflictMode: ReservationConflictMode;
  readonly usageSaverProfile: UsageSaverExecutionProfile;
  readonly idleCompactionMode: IdleCompactionMode;
  readonly turnIdleCompaction: OrchestrationV2IdleCompaction | undefined;
  readonly teamPlan: AgentTeamSendPlan | null;
  readonly teamBlockReason: AgentTeamSendBlockReason | null;
  readonly teamSelections: ReadonlyArray<ModelSelection>;
  readonly signals: TaskSignalProfile;
  readonly isDefaultRestingState: boolean;
}

/**
 * Client-side adaptive execution preview and send-plan resolver shared by Web and Mobile.
 * Resolves Mode A (`native`), Mode B (`augmented`), Mode C (`team`), or Mode D (`hybrid`),
 * computes activated capabilities and Usage Saver / idle compaction mapping, and builds
 * the underlying `AgentTeamSendPlan` whenever team orchestration is active.
 */
export function resolveAdaptiveExecutionSendPlan(
  input: AdaptiveSendPlanInput,
): AdaptiveSendPlanPreview {
  const effectiveSettings = resolveEffectiveAdaptiveExecutionSettings(
    input.adaptiveSettings,
    input.routeOverride,
  );
  const { capabilities, orchestrationPolicy, usageSaver } = effectiveSettings;
  const usageSaverProfile = resolveUsageSaverExecutionProfile(usageSaver, orchestrationPolicy);
  const idleCompactionMode = resolveAdaptiveIdleCompactionMode({
    usageSaver,
    configuredIdleCompaction: input.configuredIdleCompaction,
  });
  const turnIdleCompaction = resolveAdaptiveTurnIdleCompaction(idleCompactionMode);
  const signals = estimateClientTaskSignals({
    messageText: input.messageText,
    workspaceRootCount: input.workspaceRootCount,
    hasExistingScratchpadState: input.hasExistingScratchpadState,
    hasExistingChecklistState: input.hasExistingChecklistState,
    overrides: input.signals,
  });

  const selectedAssignments =
    input.teamSlot == null
      ? input.roleAssignments
      : resolveAgentTeamAssignments(
          input.teamSlot,
          input.roles ?? [],
          input.roleAssignments,
          input.agentTeams,
        );
  const { isTeammateAvailable } = input;
  const roleAssignments =
    input.teamSlot != null && isTeammateAvailable
      ? Object.fromEntries(
          Object.entries(selectedAssignments ?? {}).filter(
            ([role, selection]) => role === "orchestrator" || isTeammateAvailable(selection),
          ),
        )
      : selectedAssignments;
  const roleSelections = resolveTeamSelectionsFromRoleAssignments(roleAssignments);
  const candidateTeamSelections =
    input.teamSlot != null || roleSelections.length > 0
      ? roleSelections
      : (input.multipleModelSelections ?? []);
  const billingSources: ProviderBillingMetadataSources = {
    providers: input.providerInstanceEntries,
    providerInstances: input.providerInstances,
  };
  const teamBlockReason = agentTeamSendBlockReason({
    selections: candidateTeamSelections,
    strictRoster: input.teamSlot != null,
    roleAssignments: roleAssignments,
    providerInstanceEntries: input.providerInstanceEntries,
  });
  const teamReady = teamBlockReason === null;
  const autoTeamBillingSafe = candidateTeamSelections.every((selection) =>
    input.composerSelection != null
      ? selection.instanceId === input.composerSelection.instanceId ||
        canAutomaticallySubstituteProvider(input.composerSelection, selection, billingSources)
      : canAutomaticallySelectProvider(selection, billingSources),
  );

  const isExplicitSolo = input.teamSlot === null || input.sendWithoutTeam === true;
  const requestedMode: ExecutionMode = isExplicitSolo
    ? effectiveSettings.executionMode === "native"
      ? "native"
      : effectiveSettings.executionMode === "team" || effectiveSettings.executionMode === "hybrid"
        ? "auto"
        : effectiveSettings.executionMode
    : input.teamSlot != null || (input.sendToTeam && !input.isExistingTeam)
      ? "team"
      : effectiveSettings.executionMode;

  const scratchpadEnabled = capabilities.scratchpadPolicy === "enabled";
  const checklistEnabled = capabilities.checklistPolicy === "enabled";
  const scratchpadDisabled = capabilities.scratchpadPolicy === "disabled";
  const checklistDisabled = capabilities.checklistPolicy === "disabled";
  const teamDisabled =
    isExplicitSolo || (input.teamSlot === undefined && capabilities.teamPolicy === "disabled");
  const teamForced = !isExplicitSolo && capabilities.teamPolicy === "enabled";

  const reasonCodes: string[] = [];
  let resolvedMode: ResolvedExecutionMode;

  const fallbackFromTeam = (): ResolvedExecutionMode =>
    scratchpadDisabled && checklistDisabled ? "native" : "augmented";

  if (requestedMode === "native") {
    resolvedMode = "native";
    reasonCodes.push(input.sendWithoutTeam ? "user_bypassed_team" : "explicit_mode_native");
  } else if (requestedMode === "augmented") {
    resolvedMode = "augmented";
    reasonCodes.push("explicit_mode_augmented");
  } else if (requestedMode === "team") {
    if (teamDisabled) {
      resolvedMode = fallbackFromTeam();
      reasonCodes.push("team_capability_disabled");
    } else {
      resolvedMode = "team";
      reasonCodes.push(input.sendToTeam ? "user_opted_in_team" : "explicit_mode_team");
    }
  } else if (requestedMode === "hybrid") {
    if (teamDisabled) {
      resolvedMode = fallbackFromTeam();
      reasonCodes.push("team_capability_disabled");
    } else {
      resolvedMode = "hybrid";
      reasonCodes.push("explicit_mode_hybrid");
    }
  } else if (requestedMode === "manual") {
    if (!teamDisabled && (teamForced || input.sendToTeam || input.isExistingTeam)) {
      resolvedMode = "team";
      reasonCodes.push("manual_team_enabled");
    } else if (scratchpadEnabled || checklistEnabled) {
      resolvedMode = "augmented";
      reasonCodes.push("manual_capabilities_enabled");
    } else {
      resolvedMode = "native";
      reasonCodes.push("manual_native_default");
    }
  } else {
    // requestedMode === "auto"
    if (input.isExistingTeam && !input.sendWithoutTeam && !teamDisabled) {
      resolvedMode = "team";
      reasonCodes.push("existing_team_thread");
    } else if (teamForced && !teamDisabled) {
      resolvedMode = teamReady ? "team" : fallbackFromTeam();
      reasonCodes.push(teamReady ? "team_policy_enabled" : "team_unavailable_downgraded");
    } else {
      const threshold = usageSaverProfile.escalationRiskThreshold;
      const warrantsTeam =
        !teamDisabled &&
        (signals.parallelizableWorkstreams >= 2 ||
          signals.complexityScore >= threshold ||
          signals.riskScore >= threshold ||
          (usageSaver.mode === "maximum-verification" && signals.complexityScore >= 0.45));
      const warrantsHybrid =
        !teamDisabled &&
        orchestrationPolicy.allowDynamicEscalation &&
        (signals.uncertaintyScore >= 0.55 ||
          (signals.complexityScore >= Math.max(0.45, threshold - 0.15) &&
            !usageSaverProfile.preferNativeMode));
      const warrantsAugmented =
        scratchpadEnabled ||
        checklistEnabled ||
        signals.hasExistingScratchpadState ||
        signals.hasExistingChecklistState ||
        (!usageSaverProfile.preferNativeMode &&
          (signals.complexityScore >= 0.3 ||
            signals.estimatedStepCount >= 3 ||
            signals.estimatedFileCount >= 3 ||
            signals.requiresIndependentVerification ||
            usageSaverProfile.requireIndependentVerification));

      if (warrantsTeam) {
        if (teamReady && autoTeamBillingSafe) {
          resolvedMode =
            orchestrationPolicy.allowDynamicEscalation &&
            signals.uncertaintyScore >= 0.5 &&
            signals.parallelizableWorkstreams < 2
              ? "hybrid"
              : "team";
          reasonCodes.push(
            resolvedMode === "hybrid"
              ? "auto_hybrid_escalation_eligible"
              : "auto_team_complexity_threshold",
          );
        } else {
          resolvedMode = fallbackFromTeam();
          reasonCodes.push("team_unavailable_downgraded");
        }
      } else if (warrantsHybrid) {
        if (teamReady && autoTeamBillingSafe) {
          resolvedMode = "hybrid";
          reasonCodes.push("auto_hybrid_dynamic_escalation");
        } else {
          resolvedMode = fallbackFromTeam();
          reasonCodes.push("team_unavailable_downgraded");
        }
      } else if (warrantsAugmented) {
        resolvedMode =
          scratchpadDisabled && checklistDisabled && !signals.requiresIndependentVerification
            ? "native"
            : "augmented";
        reasonCodes.push(
          resolvedMode === "augmented"
            ? "auto_augmented_structured_task"
            : "augmentation_capabilities_disabled",
        );
      } else {
        resolvedMode = "native";
        reasonCodes.push(
          usageSaverProfile.preferNativeMode
            ? "auto_native_efficiency_first"
            : "auto_native_low_complexity",
        );
      }
    }
  }

  const activatedCapabilities: AdaptiveCapability[] = [];
  const pureNative = requestedMode === "native";
  const manualMode = requestedMode === "manual";
  const enableScratchpad =
    !pureNative &&
    (manualMode
      ? scratchpadEnabled
      : scratchpadEnabled || (!scratchpadDisabled && resolvedMode !== "native"));
  const enableChecklist =
    !pureNative &&
    (manualMode
      ? checklistEnabled
      : checklistEnabled || (!checklistDisabled && resolvedMode !== "native"));
  const enableTeam = !teamDisabled && (resolvedMode === "team" || resolvedMode === "hybrid");

  if (enableScratchpad) activatedCapabilities.push("scratchpad");
  if (enableChecklist) activatedCapabilities.push("checklist");
  if (enableTeam) {
    activatedCapabilities.push("team");
    activatedCapabilities.push("reservations");
  }
  if (
    !pureNative &&
    (manualMode
      ? enableTeam && usageSaverProfile.maxReviewRounds > 0
      : (enableTeam && usageSaverProfile.maxReviewRounds > 0) ||
        usageSaverProfile.requireIndependentVerification ||
        (resolvedMode === "augmented" && signals.requiresIndependentVerification))
  ) {
    activatedCapabilities.push("review");
  }
  if (idleCompactionMode !== "off") {
    activatedCapabilities.push("compaction");
  }

  const teamPlan =
    enableTeam && candidateTeamSelections.length > 0 && (input.teamSlot == null || teamReady)
      ? buildAgentTeamSendPlan({
          selections: candidateTeamSelections,
          providerInstanceEntries: input.providerInstanceEntries,
          providerInstances: input.providerInstances,
          messageText: input.messageText,
          roleAssignments:
            roleAssignments && Object.keys(roleAssignments).length > 0
              ? new Map(Object.entries(roleAssignments))
              : undefined,
          roles: input.roles,
          isFollowUp: input.isExistingTeam,
          strictRoster: input.teamSlot != null,
          composerSelection: input.teamSlot != null ? null : input.composerSelection,
        })
      : null;

  const meta = RESOLVED_EXECUTION_MODE_META[resolvedMode];
  const recommendedRoles = isExplicitSolo
    ? []
    : deriveRecommendedSpecialistRoles(
        signals,
        resolvedMode,
        roleAssignments,
        usageSaverProfile.requireIndependentVerification,
      );

  const rationaleSummary = buildRationaleSummary({
    requestedMode,
    resolvedMode,
    usageSaverProfile,
    reasonCodes,
    teamBlockReason,
  });

  const isDefaultRestingState =
    input.teamSlot === undefined &&
    effectiveSettings.executionMode === "auto" &&
    usageSaver.mode === "balanced" &&
    capabilities.scratchpadPolicy === "auto" &&
    capabilities.checklistPolicy === "auto" &&
    capabilities.teamPolicy === "auto" &&
    !input.sendToTeam &&
    !input.sendWithoutTeam;

  return {
    requestedMode,
    resolvedMode,
    modeCode: meta.code,
    modeLabel: meta.label,
    rationaleSummary,
    reasonCodes,
    activatedCapabilities,
    recommendedRoles,
    maxParallelAgents: isExplicitSolo ? 1 : usageSaverProfile.maxParallelAgents,
    maxReviewRounds: usageSaverProfile.maxReviewRounds,
    reservationConflictMode: orchestrationPolicy.reservationConflictMode,
    usageSaverProfile,
    idleCompactionMode,
    turnIdleCompaction,
    teamPlan,
    teamBlockReason: enableTeam ? teamBlockReason : null,
    teamSelections: candidateTeamSelections,
    signals,
    isDefaultRestingState,
  };
}

/** Resolves the actual send, including older clients' multi-model and existing-team intent. */
export function resolveComposerTeamSendPlan(input: AdaptiveSendPlanInput): AdaptiveSendPlanPreview {
  const preview = resolveAdaptiveExecutionSendPlan(input);
  if (input.teamSlot !== undefined) return preview;
  const settings = resolveEffectiveAdaptiveExecutionSettings(
    input.adaptiveSettings,
    input.routeOverride,
  );
  const disabled =
    settings.capabilities.teamPolicy === "disabled" ||
    preview.requestedMode === "native" ||
    preview.requestedMode === "augmented" ||
    (preview.requestedMode === "manual" && settings.capabilities.teamPolicy !== "enabled");
  if (disabled) return { ...preview, teamPlan: null, teamBlockReason: null };
  const legacy = resolveAgentTeamSend({
    ...input,
    sendToTeam: Boolean(
      input.sendToTeam || (preview.requestedMode === "team" && !input.sendWithoutTeam),
    ),
    sendWithoutTeam: input.sendWithoutTeam ?? false,
    roleAssignments: input.roleAssignments,
    multipleModelSelections: input.multipleModelSelections ?? null,
  });
  const leadBillingBlocked =
    legacy.kind === "none" &&
    (preview.resolvedMode === "team" || preview.resolvedMode === "hybrid") &&
    preview.teamPlan === null &&
    preview.teamBlockReason === "orchestrator-unavailable" &&
    !input.sendWithoutTeam &&
    isTeamLeadSubstitutionBlocked({
      orchestrator: input.roleAssignments?.orchestrator,
      composerSelection: input.composerSelection,
      billingSources: {
        providers: input.providerInstanceEntries,
        providerInstances: input.providerInstances,
      },
    });
  return {
    ...preview,
    teamPlan: legacy.kind === "team" ? legacy.plan : preview.teamPlan,
    teamBlockReason:
      legacy.kind === "blocked"
        ? legacy.reason
        : leadBillingBlocked
          ? "orchestrator-unavailable"
          : null,
  };
}

function buildRationaleSummary(input: {
  readonly requestedMode: ExecutionMode;
  readonly resolvedMode: ResolvedExecutionMode;
  readonly usageSaverProfile: UsageSaverExecutionProfile;
  readonly reasonCodes: ReadonlyArray<string>;
  readonly teamBlockReason: AgentTeamSendBlockReason | null;
}): string {
  const meta = RESOLVED_EXECUTION_MODE_META[input.resolvedMode];
  if (input.reasonCodes.includes("team_unavailable_downgraded")) {
    const blockDetail =
      input.teamBlockReason !== null
        ? AGENT_TEAM_SEND_BLOCK_MESSAGES[input.teamBlockReason]
        : "Team roster is not ready.";
    return `${meta.shortLabel} selected because team orchestration is unavailable. ${blockDetail}`;
  }
  if (input.reasonCodes.includes("team_capability_disabled")) {
    return `${meta.shortLabel} selected because team orchestration is disabled by policy.`;
  }
  if (input.requestedMode !== "auto") {
    return `${meta.shortLabel} active under ${EXECUTION_MODE_LABELS[input.requestedMode]} mode (${input.usageSaverProfile.label}).`;
  }
  return `${meta.shortLabel} selected automatically (${input.usageSaverProfile.label}).`;
}
