import {
  type AgentRole,
  ALL_BUILT_IN_AGENT_ROLES,
  type AgentTeamSlot,
  DEFAULT_AGENT_ROLES,
  isProviderAvailable,
  type ModelSelection,
  normalizeAgentRoles,
  type OrchestrationV2ThreadProjection,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  CommandId,
  OrchestratorMcpFailure,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskTier,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  resolveProjectProviderInstanceEnabled,
  type RunId,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings as ServerSettingsData,
  type UsageSaverSettings,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { getProviderOptionCurrentValue, withLegacyUltracodeEffort } from "@egresscode/shared/model";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import {
  effectiveAgentTeams,
  resolveAgentTeamAssignments,
  sanitizeModelSelectionOptions,
} from "@egresscode/shared/agentTeamSend";
import {
  exhaustedUsageWindow,
  isExplicitBillingProviderDriver,
} from "@egresscode/shared/usageLimits";
import * as Tool from "effect/ai/Tool";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { teamSelectionAvailable } from "../orchestration-v2/teamLeadSelection.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { usageLimitBreakerFor } from "../orchestration-v2/subagentUsageLimitFallback.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import {
  createCallerAccessHelpers,
  failure,
  resolveMaxWaitTimeoutMs,
  threadManagementFailure,
} from "./OrchestratorOperationRecovery.ts";

export interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

export type DelegationEffortHint = "low" | "medium" | "high" | "max";

export type DelegationEffortHintSource = "internal_hint" | "tier_routine" | "usage_saver" | "none";

export type DelegationEffortHintReason =
  | "applied"
  | "no_hint"
  | "pinned_team_selection"
  | "explicit_effort_supplied"
  | "selection_effort_present"
  | "unsupported_by_model"
  | "hint_value_unadvertised";

export interface DelegatedTaskInternalOptions {
  readonly effortHint?: DelegationEffortHint | undefined;
  readonly inlineMaxBytes?: number | undefined;
}

export interface DelegationEffortHintResult {
  readonly modelSelection: ModelSelection;
  readonly hint: DelegationEffortHint | undefined;
  readonly source: DelegationEffortHintSource;
  readonly applied: boolean;
  readonly reason: DelegationEffortHintReason;
  readonly optionId: string | undefined;
  readonly appliedValue: string | undefined;
}

export type RosterDriftKind =
  | "assignment_provider_changed"
  | "assignment_model_changed"
  | "provider_unavailable"
  | "model_unadvertised"
  | "target_diverges_from_roster"
  | "resume_target_diverged";

export interface DelegationRosterDriftReport {
  readonly detected: boolean;
  readonly kinds: ReadonlyArray<RosterDriftKind>;
  readonly roleId: string | undefined;
  readonly teammateId: string | undefined;
  readonly configuredProviderInstanceId: string | undefined;
  readonly liveProviderInstanceId: string | undefined;
  readonly resolvedProviderInstanceId: string;
  readonly substitutedProvider: false;
}

const DELEGATION_EFFORT_OPTION_IDS: ReadonlySet<string> = new Set([
  "reasoningEffort",
  "effort",
  "thinkingLevel",
]);

const DELEGATION_EFFORT_VALUE_FALLBACKS: Readonly<
  Record<DelegationEffortHint, ReadonlyArray<string>>
> = {
  low: ["low", "minimal", "none"],
  medium: ["medium", "standard", "balanced"],
  high: ["high"],
  max: ["max", "xhigh", "high"],
};

function findDelegationReasoningDescriptor(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
) {
  if (descriptors === undefined || descriptors.length === 0) return undefined;
  return (
    descriptors.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    ) ??
    descriptors.find(
      (descriptor) =>
        descriptor.type === "select" && DELEGATION_EFFORT_OPTION_IDS.has(descriptor.id),
    )
  );
}

function hasExplicitEffortSelection(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): boolean {
  if (options === undefined || options.length === 0) return false;
  const reasoningDescriptor = findDelegationReasoningDescriptor(descriptors);
  return options.some(
    (selection) =>
      DELEGATION_EFFORT_OPTION_IDS.has(selection.id) ||
      (reasoningDescriptor !== undefined && selection.id === reasoningDescriptor.id),
  );
}

export function deriveDelegationEffortHint(input: {
  readonly explicitEffortHint?: DelegationEffortHint | undefined;
  readonly tier?: OrchestratorMcpTaskTier | undefined;
  readonly usageSaver?: UsageSaverSettings | undefined;
}): {
  readonly hint: DelegationEffortHint | undefined;
  readonly source: DelegationEffortHintSource;
} {
  if (input.explicitEffortHint !== undefined) {
    return { hint: input.explicitEffortHint, source: "internal_hint" };
  }
  if (input.tier === "routine") {
    return { hint: "low", source: "tier_routine" };
  }
  if (
    input.usageSaver?.mode === "custom" &&
    input.usageSaver.preserveVerificationQuality === false
  ) {
    return { hint: "low", source: "usage_saver" };
  }
  return { hint: undefined, source: "none" };
}

export function applyDelegationEffortHint(input: {
  readonly modelSelection: ModelSelection;
  readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined;
  readonly explicitTargetOptions?: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly pinnedSelection?: boolean | undefined;
  readonly hint: DelegationEffortHint | undefined;
  readonly source: DelegationEffortHintSource;
}): DelegationEffortHintResult {
  const unchanged = (reason: DelegationEffortHintReason): DelegationEffortHintResult => ({
    modelSelection: input.modelSelection,
    hint: input.hint,
    source: input.source,
    applied: false,
    reason,
    optionId: undefined,
    appliedValue: undefined,
  });

  if (input.hint === undefined) return unchanged("no_hint");
  if (input.pinnedSelection === true) return unchanged("pinned_team_selection");
  if (
    input.explicitTargetOptions !== undefined &&
    (input.explicitTargetOptions.length === 0 ||
      hasExplicitEffortSelection(input.explicitTargetOptions, input.optionDescriptors))
  ) {
    return unchanged("explicit_effort_supplied");
  }
  if (hasExplicitEffortSelection(input.modelSelection.options, input.optionDescriptors)) {
    return unchanged("selection_effort_present");
  }

  const descriptor = findDelegationReasoningDescriptor(input.optionDescriptors);
  if (descriptor === undefined || descriptor.type !== "select") {
    return unchanged("unsupported_by_model");
  }

  const candidates = DELEGATION_EFFORT_VALUE_FALLBACKS[input.hint];
  const matchedChoice = candidates
    .map((candidate) =>
      descriptor.options.find(
        (choice) => choice.id.trim().toLowerCase() === candidate.toLowerCase(),
      ),
    )
    .find((choice) => choice !== undefined);
  if (matchedChoice === undefined) {
    return unchanged("hint_value_unadvertised");
  }

  return {
    modelSelection: {
      ...input.modelSelection,
      options: [
        ...(input.modelSelection.options ?? []),
        { id: descriptor.id, value: matchedChoice.id },
      ],
    },
    hint: input.hint,
    source: input.source,
    applied: true,
    reason: "applied",
    optionId: descriptor.id,
    appliedValue: matchedChoice.id,
  };
}

export function buildDelegationEffortHintSpanAttributes(
  result: DelegationEffortHintResult,
): Record<string, string | boolean> {
  return {
    "delegation.effort_hint.hint": result.hint ?? "none",
    "delegation.effort_hint.source": result.source,
    "delegation.effort_hint.applied": result.applied,
    "delegation.effort_hint.reason": result.reason,
    ...(result.optionId === undefined
      ? {}
      : { "delegation.effort_hint.option_id": result.optionId }),
    ...(result.appliedValue === undefined
      ? {}
      : { "delegation.effort_hint.value": result.appliedValue }),
  };
}

export function detectDelegationRosterDrift(input: {
  readonly roleId?: string | undefined;
  readonly teammateId?: string | undefined;
  readonly threadRoleSelection?: ModelSelection | undefined;
  readonly liveRoleSelection?: ModelSelection | undefined;
  readonly priorResumeSelection?: ModelSelection | undefined;
  readonly resolvedSelection: ModelSelection;
  readonly providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "enabled" | "status" | "installed" | "models">
  >;
}): DelegationRosterDriftReport {
  const kinds: Array<RosterDriftKind> = [];
  const pushKind = (kind: RosterDriftKind) => {
    if (!kinds.includes(kind)) kinds.push(kind);
  };

  if (input.threadRoleSelection !== undefined && input.liveRoleSelection !== undefined) {
    if (input.threadRoleSelection.instanceId !== input.liveRoleSelection.instanceId) {
      pushKind("assignment_provider_changed");
    } else if (input.threadRoleSelection.model !== input.liveRoleSelection.model) {
      pushKind("assignment_model_changed");
    }
  }

  const reference = input.threadRoleSelection ?? input.liveRoleSelection;
  if (reference !== undefined) {
    const provider = input.providers.find((row) => row.instanceId === reference.instanceId);
    if (
      provider === undefined ||
      !provider.enabled ||
      !provider.installed ||
      provider.status !== "ready"
    ) {
      pushKind("provider_unavailable");
    } else if (
      reference.model !== null &&
      reference.model.trim().length > 0 &&
      provider.models.length > 0 &&
      !provider.models.some((model) => model.slug === reference.model)
    ) {
      pushKind("model_unadvertised");
    }
    if (
      input.resolvedSelection.instanceId !== reference.instanceId ||
      input.resolvedSelection.model !== reference.model
    ) {
      pushKind("target_diverges_from_roster");
    }
  }

  if (
    input.priorResumeSelection !== undefined &&
    (input.resolvedSelection.instanceId !== input.priorResumeSelection.instanceId ||
      input.resolvedSelection.model !== input.priorResumeSelection.model)
  ) {
    pushKind("resume_target_diverged");
  }

  return {
    detected: kinds.length > 0,
    kinds,
    roleId: input.roleId,
    teammateId: input.teammateId,
    configuredProviderInstanceId: input.threadRoleSelection?.instanceId,
    liveProviderInstanceId: input.liveRoleSelection?.instanceId,
    resolvedProviderInstanceId: input.resolvedSelection.instanceId,
    substitutedProvider: false,
  };
}

function buildDelegationRosterDriftSpanAttributes(
  report: DelegationRosterDriftReport,
): Record<string, string | boolean> {
  return {
    "delegation.roster_drift.detected": report.detected,
    "delegation.roster_drift.kinds": report.kinds.join(","),
    "delegation.roster_drift.substituted_provider": report.substitutedProvider,
    ...(report.roleId === undefined ? {} : { "delegation.roster_drift.role": report.roleId }),
    ...(report.teammateId === undefined
      ? {}
      : { "delegation.roster_drift.teammate_id": report.teammateId }),
  };
}

export function reportDelegationRosterDrift(
  report: DelegationRosterDriftReport,
): Effect.Effect<void> {
  const annotate = Effect.annotateCurrentSpan(buildDelegationRosterDriftSpanAttributes(report));
  if (!report.detected) return annotate;
  return annotate.pipe(
    Effect.andThen(
      Effect.logWarning("orchestrator-mcp.delegate-task.roster-drift", {
        kinds: report.kinds,
        roleId: report.roleId,
        teammateId: report.teammateId,
        configuredProviderInstanceId: report.configuredProviderInstanceId,
        liveProviderInstanceId: report.liveProviderInstanceId,
        resolvedProviderInstanceId: report.resolvedProviderInstanceId,
        substitutedProvider: report.substitutedProvider,
      }),
    ),
  );
}

const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent", "muse", "grok"]);
const LISTED_MODEL_LIMIT = 8;

/**
 * Lists visible models, keeping pinned models and limiting large catalogs by default.
 * Whole provider words select the provider; partial words filter models when any match.
 */
function listCapabilityModels(input: {
  readonly provider: ServerProvider;
  readonly preferences:
    | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
    | undefined;
  readonly isPinned: (model: ServerProviderModel) => boolean;
  readonly searchTerms: ReadonlyArray<string>;
}) {
  const rank = new Map(input.preferences?.modelOrder.map((slug, index) => [slug, index]));
  const visible = input.provider.models
    .filter((model) => model.isCustom || !input.preferences?.hiddenModels.includes(model.slug))
    .toSorted((a, b) => (rank.get(a.slug) ?? rank.size) - (rank.get(b.slug) ?? rank.size));
  const { instanceId, driver, displayName } = input.provider;
  const providerText = `${instanceId} ${driver} ${displayName ?? ""}`.toLowerCase();
  // Whole ids like "codex-work" and their parts both name the provider.
  const providerWords = new Set([
    ...providerText.split(/\s+/),
    ...providerText.split(/[^\p{L}\p{N}]+/u),
  ]);
  const modelText = (model: ServerProviderModel) =>
    `${model.slug} ${model.name} ${model.subProvider ?? ""}`.toLowerCase();
  // Part of a provider word ("agent" in "claudeAgent") names the provider unless a model matches it.
  const modelTerms = input.searchTerms.filter(
    (term) =>
      !providerWords.has(term) &&
      (!providerText.includes(term) || visible.some((model) => modelText(model).includes(term))),
  );
  if (modelTerms.length > 0) {
    const matches = visible.filter((model) => {
      const text = modelText(model);
      return modelTerms.every((term) => text.includes(term));
    });
    const listed = matches.slice(0, LISTED_MODEL_LIMIT);
    return { listed, omitted: matches.length - listed.length };
  }
  const current = visible.filter((model) => !model.isLegacy);
  const shown = new Set(
    FULL_CATALOG_DRIVERS.has(input.provider.driver)
      ? current
      : current.slice(0, LISTED_MODEL_LIMIT),
  );
  const listed = visible.filter((model) => input.isPinned(model) || shown.has(model));
  return { listed, omitted: visible.length - listed.length };
}

/** Names advertised slugs to retry with: same last `/` segment first, else a short list. */
function advertisedModelsHint(models: ReadonlyArray<ServerProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

function capabilityModelOption(descriptor: ProviderOptionDescriptor): OrchestratorMcpModelOption {
  const defaultValue = getProviderOptionCurrentValue(descriptor);
  const distinctLabels =
    descriptor.type === "select" &&
    (descriptor.id === SESSION_MODE_OPTION_ID || descriptor.id === LEGACY_MODE_OPTION_ID)
      ? descriptor.options.filter(
          (choice) => choice.label.trim().toLowerCase() !== choice.id.trim().toLowerCase(),
        )
      : [];
  return {
    id: descriptor.id,
    values:
      descriptor.type === "boolean" ? [false, true] : descriptor.options.map((choice) => choice.id),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
    ...(distinctLabels.length === 0
      ? {}
      : {
          valueLabels: Object.fromEntries(
            distinctLabels.map((choice) => [choice.id, choice.label]),
          ),
        }),
  };
}

export function capabilityOptionDescriptors(
  options: ReadonlyArray<OrchestratorMcpModelOption> | undefined,
): ReadonlyArray<ProviderOptionDescriptor> | undefined {
  if (options === undefined || options.length === 0) return undefined;
  return options.map(({ id, values, valueLabels }) =>
    values.length === 2 && values.includes(false) && values.includes(true)
      ? { id, label: id, type: "boolean" }
      : {
          id,
          label: id,
          type: "select",
          options: values
            .filter((value): value is string => typeof value === "string")
            .map((value) => ({
              id: value,
              label:
                valueLabels !== undefined && Object.hasOwn(valueLabels, value)
                  ? valueLabels[value]!
                  : value,
            })),
        },
  );
}

export const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || advertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);

export const isAcpDriver = (driver: ServerProvider["driver"]): boolean =>
  driver === "acp" || driver === "acpRegistry";

export const isAcpNativeDefaultSentinel = (
  provider: Pick<ServerProvider, "driver">,
  model: string,
): boolean =>
  isAcpDriver(provider.driver) &&
  (model === "default" ||
    model === "auto" ||
    (provider.driver === "acpRegistry" && model === "devin-default"));

const normalizeAcpRequestedModel = (provider: ServerProvider, model: string): string =>
  provider.driver === "acpRegistry" &&
  model === "devin-default" &&
  advertisedModel(provider, model) === undefined
    ? "default"
    : model;

const resolveAcpPresetModel = (provider: ServerProvider | undefined, model: string): string => {
  if (
    provider !== undefined &&
    isAcpDriver(provider.driver) &&
    advertisedModel(provider, model) === undefined &&
    (provider.models.length > 0 || provider.driver === "acpRegistry")
  ) {
    return model === "auto" ? "auto" : "default";
  }
  return model;
};

export function resolveConfiguredRoleModel(
  provider: ServerProvider | undefined,
  model: string,
): string {
  return provider === undefined
    ? model
    : (advertisedModel(provider, model)?.slug ?? resolveAcpPresetModel(provider, model));
}

export function resolveRequestedRoleModel(
  provider: ServerProvider | undefined,
  model: string,
): string {
  return provider === undefined
    ? model
    : (advertisedModel(provider, model)?.slug ?? normalizeAcpRequestedModel(provider, model));
}

export type RemoteProviderCapability = OrchestratorMcpCapabilitiesResult["providers"][number];

export function resolveRemoteConfiguredRoleModel(
  provider: RemoteProviderCapability,
  model: string,
): string {
  if (provider.models.some((candidate) => candidate.id === model)) return model;
  if (
    isAcpDriver(provider.driverKind) &&
    (provider.omittedModels ?? 0) === 0 &&
    (provider.models.length > 0 || provider.driverKind === "acpRegistry")
  ) {
    return model === "auto" ? "auto" : "default";
  }
  return model;
}

export function resolveRemoteRequestedRoleModel(
  provider: RemoteProviderCapability,
  model: string,
): string {
  if (provider.models.some((candidate) => candidate.id === model)) return model;
  return provider.driverKind === "acpRegistry" &&
    model === "devin-default" &&
    (provider.omittedModels ?? 0) === 0
    ? "default"
    : model;
}

/** A provider that lists no models accepts any slug. */
export const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (
    provider.models.length === 0 ||
    advertisedModel(provider, model) !== undefined ||
    isAcpNativeDefaultSentinel(provider, model)
  ) {
    return Effect.void;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  return Effect.fail(
    failure(
      "model_unavailable",
      updateRequired === undefined
        ? `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`
        : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
    ),
  );
};

export function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

const SESSION_MODE_OPTION_ID = "_ec/session-mode";
const LEGACY_MODE_OPTION_ID = "mode";

export function normalizeProviderOptionSelections<
  Selections extends ReadonlyArray<ProviderOptionSelection> | undefined,
>(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  selections: Selections,
): Selections | ReadonlyArray<ProviderOptionSelection> {
  const ultracodeNormalized = withLegacyUltracodeEffort(descriptors, selections);
  if (
    ultracodeNormalized === undefined ||
    ultracodeNormalized.length === 0 ||
    descriptors === undefined ||
    descriptors.length === 0
  ) {
    return ultracodeNormalized;
  }
  const hasSessionMode = descriptors.some((descriptor) => descriptor.id === SESSION_MODE_OPTION_ID);
  const hasLegacyMode = descriptors.some((descriptor) => descriptor.id === LEGACY_MODE_OPTION_ID);
  const aliasLegacyMode = hasSessionMode && !hasLegacyMode;
  const hasExplicitSessionMode =
    aliasLegacyMode &&
    ultracodeNormalized.some((selection) => selection.id === SESSION_MODE_OPTION_ID);

  let changed = false;
  const normalized: Array<ProviderOptionSelection> = [];
  for (const selection of ultracodeNormalized) {
    if (hasExplicitSessionMode && selection.id === LEGACY_MODE_OPTION_ID) {
      changed = true;
      continue;
    }
    const id =
      aliasLegacyMode && selection.id === LEGACY_MODE_OPTION_ID
        ? SESSION_MODE_OPTION_ID
        : selection.id;
    let value = selection.value;
    if (
      (id === SESSION_MODE_OPTION_ID || id === LEGACY_MODE_OPTION_ID) &&
      typeof value === "string"
    ) {
      const descriptor = descriptors.find((candidate) => candidate.id === id);
      if (
        descriptor?.type === "select" &&
        !descriptor.options.some((choice) => choice.id === value)
      ) {
        const needle = value.trim().toLowerCase();
        const matched =
          descriptor.options.find((choice) => choice.id.trim().toLowerCase() === needle) ??
          descriptor.options.find((choice) => choice.label.trim().toLowerCase() === needle);
        if (matched !== undefined) {
          value = matched.id;
        }
      }
    }
    if (id !== selection.id || value !== selection.value) {
      changed = true;
      normalized.push({ id, value });
    } else {
      normalized.push(selection);
    }
  }
  return changed ? normalized : ultracodeNormalized;
}

export function mergeOptionSelections(
  defaults: ReadonlyArray<ProviderOptionSelection> | undefined,
  overrides: ReadonlyArray<ProviderOptionSelection> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (overrides === undefined || overrides.length === 0) return overrides ?? defaults;
  const merged = new Map<string, ProviderOptionSelection>();
  for (const option of defaults ?? []) merged.set(option.id, option);
  for (const option of overrides) merged.set(option.id, option);
  return [...merged.values()];
}

/** ec_thread_launch keeps a selection as given, so it can hold options its model does not have. */
export function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined || descriptors.length === 0) {
    return options;
  }
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

/** Skip checks without descriptors; reject duplicate IDs because consumers disagree on precedence. */
export function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined || descriptors.length === 0) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

export function invalidCapabilityOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  options: ReadonlyArray<OrchestratorMcpModelOption> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (options === undefined || options.length === 0) continue;
    const option = options.find((candidate) => candidate.id === selection.id);
    if (option === undefined) {
      const known = options.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known}.`);
    } else if (!option.values.includes(selection.value)) {
      const choices = option.values.join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices || "none"}.`);
    }
  }
  return problems;
}

const serializeCapabilitiesCacheKey = (value: unknown) => JSON.stringify(value);

/** The longest prefix length in [low, high] that `fits`, or `low - 1`. */

export const RemoteTeammateCapabilities = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

export function ownRoleAssignment(
  assignments: ServerSettingsData["agentRoleAssignments"] | undefined,
  id: string,
) {
  return assignments !== undefined && Object.hasOwn(assignments, id) ? assignments[id] : undefined;
}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const hostEnvironment = yield* HostProcess.Environment;
  const maxWaitTimeoutMs = resolveMaxWaitTimeoutMs(hostEnvironment);
  const { requireProject, loadThreadRecords, loadCaller } = createCallerAccessHelpers({
    threadManagement,
    projects,
  });
  const usageLimitBreaker = usageLimitBreakerFor(providerRegistry);
  const recentRunSelections = new Map<RunId, ModelSelection>();
  const recordRunSelection = (runId: RunId, selection: ModelSelection) => {
    recentRunSelections.set(runId, selection);
    if (recentRunSelections.size > 512) {
      const oldest = recentRunSelections.keys().next().value;
      if (oldest !== undefined) recentRunSelections.delete(oldest);
    }
  };
  const getRecentRunSelection = (runId: RunId) => recentRunSelections.get(runId);

  const projectDefaultModelSelection = Effect.fn(
    "OrchestratorMcpService.projectDefaultModelSelection",
  )(function* (project: Effect.Success<ReturnType<typeof requireProject>>) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const selection = resolveProjectSettings(settings, project.id, project).settings
      .defaultModelSelection;
    if (selection === null)
      return yield* failure(
        "invalid_request",
        `Project ${project.id} has no default model, so this caller cannot pick one for it.`,
      );
    return selection;
  });
  const loadProviders = providerRegistry.getProviders;

  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

  const activeTeamSlot = Effect.fn("OrchestratorMcpService.activeTeamSlot")(function* (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
  ) {
    if (!scope.thread || !parent || parent.thread.id !== scope.thread.threadId) return;
    const run = ThreadManagementService.latestActiveRun(parent);
    if (
      !run?.rootNodeId ||
      !run.userMessageId ||
      run.providerInstanceId !== scope.thread.providerInstanceId
    )
      return;
    const { messages } = yield* loadThreadRecords(scope.thread.threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    // Imported runs can reference an opening message that was never persisted.
    if (messages.length === 0) return;
    const opening = messages.find(
      (message) =>
        message.threadId === parent.thread.id &&
        message.id === run.userMessageId &&
        message.runId === run.id &&
        message.role === "user",
    );
    if (!opening)
      return yield* failure(
        "orchestration_error",
        "Unable to verify the active run's opening message.",
      );
    return opening.acceptedTeamSteer ? opening.acceptedTeamSteer.slot : opening.teamSlot;
  });

  const selectedRoster = Effect.fn("OrchestratorMcpService.selectedRoster")(function* (
    thread: OrchestrationV2ThreadProjection["thread"],
    slot: AgentTeamSlot,
    settings: ServerSettingsData,
    providers: ReadonlyArray<ServerProvider>,
    adapters: ReadonlyArray<ProviderInstanceId>,
  ) {
    const project = Option.getOrUndefined(
      yield* projects
        .getById(thread.projectId)
        .pipe(
          Effect.mapError(() =>
            failure("orchestration_error", "Unable to read team project settings."),
          ),
        ),
    );
    const effective = resolveProjectSettings(settings, thread.projectId, project).settings;
    const configuredRoles = normalizeAgentRoles(thread.agentRoles ?? effective.agentRoles);
    const assignments = resolveAgentTeamAssignments(
      slot,
      configuredRoles,
      thread.agentRoleAssignments ?? effective.agentRoleAssignments,
      effectiveAgentTeams({
        agentTeams: thread.agentTeams,
        agentRoles: thread.agentRoles,
        agentRoleAssignments: thread.agentRoleAssignments,
        fallbackTeams: effective.agentTeams,
        fallbackRoles: effective.agentRoles,
        fallbackAssignments: effective.agentRoleAssignments,
      }),
    );
    const roles = [
      ...configuredRoles,
      ...Object.keys(assignments)
        .filter((id) => !configuredRoles.some((role) => role.id === id))
        .map((id) => ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === id) ?? { id, label: id }),
    ] satisfies ReadonlyArray<AgentRole>;
    const catalog = {
      providers,
      adapters,
      managedPolicy: serverSettings.managedPolicy,
      settings,
      projectId: thread.projectId,
      cwd: thread.worktreePath ?? project?.workspaceRoot,
    };
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const available = (selection: ModelSelection) => {
      const provider = providers.find((row) => row.instanceId === selection.instanceId);
      return (
        teamSelectionAvailable(selection, catalog) &&
        exhaustedUsageWindow(provider, nowMs, selection.model) === undefined &&
        usageLimitBreaker.getActiveFailure({ ...selection, provider, nowMs }) === undefined
      );
    };
    return { roles, assignments, available };
  });

  /** Background agents miss foreground-only health probes; re-probe once before refusing. */
  const assertTargetEnabledForProject = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
    commandId: CommandId,
    target: ResolvedTarget,
  ) =>
    threadManagement
      .assertProviderInstanceEnabled({
        projectId: parent.thread.projectId,
        commandId,
        instanceId: target.modelSelection.instanceId,
      })
      .pipe(Effect.mapError(threadManagementFailure));

  const resolveTargetRechecking = (input: Parameters<typeof resolveTarget>[0]) => {
    const instanceId =
      input.target?.providerInstanceId ??
      (input.target?.driverKind === undefined
        ? (input.priorSelection?.instanceId ?? input.parent.thread.modelSelection.instanceId)
        : undefined);
    const resolved = resolveTarget(input);
    if (instanceId === undefined) return resolved;
    return resolved.pipe(
      Effect.catchIf(
        (error) => error.code === "provider_unavailable" || error.code === "model_unavailable",
        () =>
          providerRegistry
            .refreshInstance(instanceId)
            .pipe(Effect.flatMap((providers) => resolveTarget({ ...input, providers }))),
      ),
    );
  };

  const resolveTarget = Effect.fn("OrchestratorMcpService.resolveTarget")(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly defaultRoleSelection?: ModelSelection | undefined;
    readonly priorSelection?: ModelSelection | undefined;
    /** Receipt replays bypass current settings because they start no work. Dispatch must reuse the checked command ID. */
    readonly skipProjectEnablementFilter?: boolean;
  }): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
    const requestedInstanceId = input.target?.providerInstanceId;
    const requestedDriver = input.target?.driverKind;
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    let instanceId = requestedInstanceId;

    if (instanceId === undefined && requestedDriver !== undefined) {
      if (isExplicitBillingProviderDriver(requestedDriver)) {
        return yield* failure(
          "invalid_request",
          "Explicitly pass target.providerInstanceId for driver openai; driver-only selection cannot choose a billed OpenAI account.",
        );
      }
      const candidates = input.providers.filter(
        (provider) =>
          provider.driver === requestedDriver &&
          orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      if (candidates.length === 0) {
        return yield* failure(
          "provider_unavailable",
          `No V2 provider adapter is registered for driver ${requestedDriver}.`,
        );
      }
      const healthyCandidates = candidates.filter(
        (candidate) => providerConstraints(candidate, true).length === 0,
      );
      const inheritedCandidate = healthyCandidates.find(
        (candidate) => candidate.instanceId === input.parent.thread.modelSelection.instanceId,
      );
      const orderedCandidates = [
        ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
        ...healthyCandidates.filter((candidate) => candidate !== inheritedCandidate),
      ];
      for (const candidate of orderedCandidates) {
        const enabledForProject =
          input.skipProjectEnablementFilter === true ||
          (yield* threadManagement.isProviderInstanceEnabledForProject({
            projectId: input.parent.thread.projectId,
            instanceId: candidate.instanceId,
          }));
        if (enabledForProject) {
          instanceId = candidate.instanceId;
          break;
        }
      }
      if (instanceId === undefined) {
        return yield* failure(
          "provider_unavailable",
          healthyCandidates.length === 0
            ? `No available V2 provider instance for driver ${requestedDriver}.`
            : `No instance of driver ${requestedDriver} is enabled for this project.`,
        );
      }
    }
    instanceId ??=
      input.priorSelection?.instanceId ?? input.parent.thread.modelSelection.instanceId;

    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Provider instance ${instanceId} is not registered.`,
      );
    }
    if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
      return yield* failure(
        "invalid_request",
        `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
      );
    }
    const constraints = providerConstraints(
      provider,
      orchestrationCapableInstanceIds.has(provider.instanceId),
    );
    if (constraints.length > 0) {
      return yield* failure(
        "provider_unavailable",
        `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
      );
    }

    const inheritedSelection = input.parent.thread.modelSelection;
    const matchingPriorSelection =
      input.priorSelection !== undefined && input.priorSelection.instanceId === instanceId
        ? input.priorSelection
        : undefined;
    const requestedModel = input.target?.model;
    const antigravityTarget =
      requestedModel === undefined ? undefined : antigravitySuffixedModel(provider, requestedModel);
    const rawModel =
      antigravityTarget?.model ??
      requestedModel ??
      matchingPriorSelection?.model ??
      (instanceId === inheritedSelection.instanceId
        ? inheritedSelection.model
        : isExplicitBillingProviderDriver(provider.driver)
          ? undefined
          : provider.models[0]?.slug);
    if (rawModel === undefined) {
      return yield* failure(
        isExplicitBillingProviderDriver(provider.driver) ? "target_required" : "model_unavailable",
        isExplicitBillingProviderDriver(provider.driver)
          ? `Pass target.model explicitly when targeting OpenAI provider ${instanceId}.`
          : `Provider ${instanceId} has no model available for inheritance.`,
      );
    }
    if (requestedModel !== undefined) yield* requireAdvertisedModel(provider, rawModel);
    const model =
      requestedModel !== undefined ? normalizeAcpRequestedModel(provider, rawModel) : rawModel;
    const advertised = advertisedModel(provider, model);
    const rawDescriptors = advertised?.capabilities?.optionDescriptors;
    const descriptors =
      rawDescriptors === undefined || rawDescriptors.length === 0 ? undefined : rawDescriptors;
    const normalizedDefaultRoleOptions =
      input.defaultRoleSelection?.options === undefined ||
      input.defaultRoleSelection.options.length === 0
        ? undefined
        : sanitizeModelSelectionOptions(
            {
              ...input.defaultRoleSelection,
              options: normalizeProviderOptionSelections(
                descriptors,
                input.defaultRoleSelection.options,
              ),
            },
            descriptors?.map((descriptor) => descriptor.id),
          ).options;
    const normalizedPriorTaskOptions =
      matchingPriorSelection?.options === undefined || matchingPriorSelection.options.length === 0
        ? undefined
        : sanitizeModelSelectionOptions(
            {
              ...matchingPriorSelection,
              options: normalizeProviderOptionSelections(
                descriptors,
                matchingPriorSelection.options,
              ),
            },
            descriptors?.map((descriptor) => descriptor.id),
          ).options;
    const normalizedExplicitOptions = normalizeProviderOptionSelections(
      descriptors,
      input.target?.options,
    );
    if (normalizedExplicitOptions !== undefined) {
      const invalidExplicit = invalidOptionSelections(normalizedExplicitOptions, descriptors);
      if (invalidExplicit.length > 0) {
        return yield* failure(
          "invalid_request",
          `Model ${model} on provider ${instanceId} rejected options: ${invalidExplicit.join(" ")}`,
        );
      }
    }
    let requestedOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
    if (normalizedExplicitOptions !== undefined && normalizedExplicitOptions.length === 0) {
      requestedOptions = [];
    } else if (
      normalizedDefaultRoleOptions !== undefined ||
      normalizedPriorTaskOptions !== undefined ||
      normalizedExplicitOptions !== undefined ||
      antigravityTarget !== undefined
    ) {
      const merged = new Map<string, ProviderOptionSelection>();
      for (const selection of normalizedDefaultRoleOptions ?? []) {
        merged.set(selection.id, selection);
      }
      for (const selection of normalizedPriorTaskOptions ?? []) {
        merged.set(selection.id, selection);
      }
      if (antigravityTarget !== undefined) {
        merged.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
      }
      for (const selection of normalizedExplicitOptions ?? []) {
        merged.set(selection.id, selection);
      }
      requestedOptions = [...merged.values()];
    }
    if (requestedOptions !== undefined) {
      const invalid = invalidOptionSelections(requestedOptions, descriptors);
      if (invalid.length > 0) {
        return yield* failure(
          "invalid_request",
          `Model ${model} on provider ${instanceId} rejected options: ${invalid.join(" ")}`,
        );
      }
    }

    const inheritsOptions =
      !(
        matchingPriorSelection?.options !== undefined && matchingPriorSelection.options.length === 0
      ) &&
      instanceId === inheritedSelection.instanceId &&
      (advertised?.slug ?? model) ===
        (advertisedModel(provider, inheritedSelection.model)?.slug ?? inheritedSelection.model);
    let options = inheritsOptions
      ? knownOptions(
          normalizeProviderOptionSelections(descriptors, inheritedSelection.options),
          descriptors,
        )
      : undefined;
    if (requestedOptions !== undefined) {
      const selections = new Map(
        (requestedOptions.length === 0 ? [] : (options ?? [])).map((selection) => [
          selection.id,
          selection,
        ]),
      );
      for (const selection of requestedOptions) {
        selections.set(selection.id, selection);
      }
      options = [...selections.values()];
    }
    return {
      modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
      supportedRuntimeModes: provider.supportedRuntimeModes,
    };
  });

  const capabilitiesSnapshotCache = new Map<
    ProjectId | null,
    {
      readonly key: string;
      readonly providers: OrchestratorMcpCapabilitiesResult["providers"];
    }
  >();

  const capabilities = Effect.fn("OrchestratorMcpService.capabilities")(function* (
    scope: McpInvocationScope,
    input: OrchestratorMcpCapabilitiesInput = {},
  ) {
    const { parent, limits } = yield* loadCaller(scope, ["runs"]);
    const slot = yield* activeTeamSlot(scope, parent);
    const providers = yield* loadProviders;
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const inherited = parent?.thread.modelSelection;
    const searchTerms = input.search?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const projectOverrides =
      parent === undefined
        ? undefined
        : settings.projectSettingsOverrides?.[parent.thread.projectId];
    const resolvedProjectCapabilitiesSettings = resolveProjectSettings(
      settings,
      parent?.thread.projectId ?? null,
    ).settings;
    const roleAssignments =
      parent?.thread.agentRoleAssignments ??
      resolvedProjectCapabilitiesSettings.agentRoleAssignments;
    const routineSelections = normalizeAgentRoles(
      parent?.thread.agentRoles ??
        resolvedProjectCapabilitiesSettings.agentRoles ??
        DEFAULT_AGENT_ROLES,
    ).flatMap((role) => (role.routineModelSelection ? [role.routineModelSelection] : []));
    const roster =
      slot != null && parent
        ? yield* selectedRoster(parent.thread, slot, settings, providers, [
            ...orchestrationCapableInstanceIds,
          ])
        : undefined;
    const teamSelections =
      slot === null
        ? []
        : roster
          ? roster.roles.flatMap((role) => {
              if (role.id === "orchestrator") return [];
              const assigned = ownRoleAssignment(roster.assignments, role.id);
              return assigned && roster.available(assigned) ? [assigned] : [];
            })
          : roleAssignments?.orchestrator !== undefined && Object.keys(roleAssignments).length > 1
            ? [...Object.values(roleAssignments), ...routineSelections]
            : undefined;
    const isTeamMode =
      slot !== undefined || (teamSelections !== undefined && searchTerms.length === 0);
    const cacheKey = serializeCapabilitiesCacheKey({
      projectId: parent?.thread.projectId ?? null,
      inheritedInstanceId: inherited?.instanceId ?? null,
      inheritedModel: inherited?.model ?? null,
      searchTerms,
      isTeamMode,
      slot,
      teamSelections: teamSelections ?? null,
      capableIds: [...orchestrationCapableInstanceIds].toSorted(),
      favorites: settings.favorites ?? [],
      preferences: settings.providerModelPreferences ?? {},
      projectProviderInstances: projectOverrides?.providerInstances ?? null,
      globalProviderInstances: settings.providerInstances ?? null,
      providers: providers.map((p) => ({
        id: p.instanceId,
        driver: p.driver,
        displayName: p.displayName ?? null,
        enabled: p.enabled,
        status: p.status,
        installed: p.installed,
        available: isProviderAvailable(p),
        unavailableReason: p.unavailableReason ?? null,
        modes: p.supportedRuntimeModes ?? [],
        models: p.models.map((m) => ({
          slug: m.slug,
          name: m.name,
          isCustom: m.isCustom,
          isLegacy: m.isLegacy ?? false,
          options: m.capabilities?.optionDescriptors ?? [],
        })),
      })),
    });
    const cacheProjectKey = parent?.thread.projectId ?? null;
    let snapshot = capabilitiesSnapshotCache.get(cacheProjectKey);
    if (snapshot?.key !== cacheKey) {
      const teamModelsByInstance = new Map<string, Set<string>>();
      if (isTeamMode && teamSelections !== undefined) {
        for (const selection of teamSelections) {
          if (!selection) continue;
          let set = teamModelsByInstance.get(selection.instanceId);
          if (!set) {
            set = new Set();
            teamModelsByInstance.set(selection.instanceId, set);
          }
          if (selection.model) set.add(selection.model);
        }
        if (slot === undefined && roleAssignments?.inspector === undefined) {
          const flashPatterns = [
            /gemini.*flash/i,
            /gpt-6-luna|codex-spark|mini|flash/i,
            /haiku/i,
            /^composer-2$/i,
          ];
          let addedFlash = false;
          for (const pattern of flashPatterns) {
            if (addedFlash) break;
            for (const provider of providers) {
              if (!provider.enabled || !isProviderAvailable(provider)) continue;
              const matched = provider.models.find((m) => pattern.test(m.slug));
              if (matched) {
                let set = teamModelsByInstance.get(provider.instanceId);
                if (!set) {
                  set = new Set();
                  teamModelsByInstance.set(provider.instanceId, set);
                }
                set.add(matched.slug);
                addedFlash = true;
                break;
              }
            }
          }
        }
      }
      const computedProviders = providers.flatMap((provider) => {
        // Snapshots list instances any project enables; delegate_task checks the caller's project.
        const enabledForCaller =
          parent === undefined ||
          resolveProjectProviderInstanceEnabled(
            settings,
            parent.thread.projectId,
            provider.instanceId,
          );
        if (isTeamMode) {
          const assignedModels = teamModelsByInstance.get(provider.instanceId);
          // A pre-resolved roster lists only teammates that can actually be
          // delegated to: providers disabled globally or for this project are out.
          if (
            !assignedModels ||
            assignedModels.size === 0 ||
            !provider.enabled ||
            !enabledForCaller
          )
            return [];
          const constraints = providerConstraints(
            enabledForCaller ? provider : { ...provider, enabled: false },
            orchestrationCapableInstanceIds.has(provider.instanceId),
          );
          const resolvedIds = [
            ...new Set(
              [...assignedModels].map(
                (modelSlug) => advertisedModel(provider, modelSlug)?.slug ?? modelSlug,
              ),
            ),
          ];
          const models = resolvedIds.filter((id) => {
            const text = [
              id,
              advertisedModel(provider, id)?.name,
              provider.instanceId,
              provider.driver,
              provider.displayName,
            ]
              .join(" ")
              .toLowerCase();
            return searchTerms.every((term) => text.includes(term));
          });
          if (models.length === 0) return [];
          return [
            {
              providerInstanceId: provider.instanceId,
              driverKind: provider.driver,
              displayName: provider.displayName ?? null,
              models: models.map((id) => ({ id })),
              canRunChildTask: constraints.length === 0,
              canRunCrossProviderChildTask: constraints.length === 0,
              constraints: [...constraints],
            },
          ];
        }
        const constraints = providerConstraints(
          enabledForCaller ? provider : { ...provider, enabled: false },
          orchestrationCapableInstanceIds.has(provider.instanceId),
        );
        const { listed, omitted } = listCapabilityModels({
          provider,
          preferences: settings.providerModelPreferences?.[provider.instanceId],
          searchTerms,
          isPinned: (model) =>
            model.isCustom ||
            (inherited?.instanceId === provider.instanceId && inherited.model === model.slug) ||
            (settings.favorites ?? []).some(
              (favorite) =>
                favorite.provider === provider.instanceId && favorite.model === model.slug,
            ),
        });
        return [
          {
            providerInstanceId: provider.instanceId,
            driverKind: provider.driver,
            displayName: provider.displayName ?? null,
            models: listed.map((model) => {
              const options = model.capabilities?.optionDescriptors ?? [];
              return {
                id: model.slug,
                ...(model.name.toLowerCase() === model.slug.toLowerCase()
                  ? {}
                  : { label: model.name }),
                ...(options.length === 0 ? {} : { options: options.map(capabilityModelOption) }),
              };
            }),
            ...(omitted === 0 ? {} : { omittedModels: omitted }),
            ...(provider.supportedRuntimeModes === undefined ||
            provider.supportedRuntimeModes.length === 0
              ? {}
              : { runtimeModes: [...provider.supportedRuntimeModes] }),
            canRunChildTask: constraints.length === 0,
            canRunCrossProviderChildTask: constraints.length === 0,
            constraints: [...constraints],
          },
        ];
      });
      snapshot = {
        key: cacheKey,
        providers: computedProviders,
      };
      capabilitiesSnapshotCache.set(cacheProjectKey, snapshot);
    }
    return {
      parentThreadId: parent?.thread.id ?? null,
      inheritedProviderInstanceId: inherited?.instanceId ?? null,
      inheritedModel: inherited?.model ?? null,
      inheritedOptions:
        knownOptions(
          inherited?.options,
          providers
            .find((provider) => provider.instanceId === inherited?.instanceId)
            ?.models.find((model) => model.slug === inherited?.model)?.capabilities
            ?.optionDescriptors,
        ) ?? [],
      runtimeMode: limits.runtimeMode,
      interactionMode: limits.interactionMode,
      providers: snapshot.providers,
      features: {
        appOwnedSubagents: true,
        asyncPolling: true,
        cancellation: true,
        batchThreadCreation: true,
        threadManagement: true,
        incrementalThreadRead: true,
        scheduledTasks: true,
        maxBatchThreads: 20,
      },
    };
  });

  return {
    maxWaitTimeoutMs,
    usageLimitBreaker,
    recordRunSelection,
    getRecentRunSelection,
    projectDefaultModelSelection,
    loadProviders,
    loadOrchestrationCapableInstanceIds,
    activeTeamSlot,
    selectedRoster,
    assertTargetEnabledForProject,
    resolveTargetRechecking,
    resolveTarget,
    capabilities,
  };
});

export type OrchestratorRoutingServiceShape = Effect.Success<typeof make>;

export class OrchestratorRoutingService extends Context.Service<
  OrchestratorRoutingService,
  OrchestratorRoutingServiceShape
>()("ec/mcp/OrchestratorRoutingService") {}

export const layer: Layer.Layer<
  OrchestratorRoutingService,
  never,
  | ThreadManagementService.ThreadManagementService
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProjectService.ProjectService
  | ServerSettings.ServerSettingsService
> = Layer.effect(OrchestratorRoutingService, make);
