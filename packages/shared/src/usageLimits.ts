import {
  type EnvironmentId,
  type ModelSelection,
  type ServerSettings,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type UsageLimitsReport,
  ProviderInstanceId,
  type ProviderConsumeResetCreditInput,
  type ServerProviderSlashCommand,
  isProviderAvailable,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
  type UsageLimitSourceSnapshots,
  UsageProviderKind,
} from "@egresscode/contracts";

import * as DateTime from "effect/DateTime";

import { isLocalLoopbackHost, isWildcardHost } from "./hostClassification.ts";

const MINUTE = 60_000;

export function parseUsageLimitResetAtMs(resetAt: string | null | undefined): number | null {
  if (typeof resetAt !== "string" || resetAt === "") return null;
  const resetAtMs = Date.parse(resetAt);
  return Number.isFinite(resetAtMs) ? resetAtMs : null;
}

export function exhaustedUsageWindow(
  provider: ServerProvider | undefined,
  now: number,
  model?: string,
) {
  const windows = provider?.usageLimits?.windows ?? [];
  const exhausted = windows.filter((window) => {
    if (isAdvisoryDevinPlanWindow(provider, window.id)) return false;
    if (!((window.usedPercent ?? 0) >= 100)) return false;
    if (model !== undefined && window.modelIds && !window.modelIds.includes(model)) return false;
    if (
      model !== undefined &&
      window.providerIds &&
      !window.providerIds.includes(model.split("/")[0] ?? "")
    ) {
      return false;
    }
    const resetsAtMs = parseUsageLimitResetAtMs(window.resetsAt);
    return resetsAtMs === null || resetsAtMs > now;
  });
  if (model === undefined) return exhausted[0];
  switch (provider?.driver) {
    case "cursor": {
      const api = exhausted.find((window) => window.id === "apiPercentUsed");
      const auto = exhausted.find((window) => window.id === "autoPercentUsed");
      return /^(auto|default|grok|composer)/.test(model) ? auto && api : api;
    }
    case "antigravity": {
      const family = model.match(/^(gemini|claude|gpt)-/)?.[1];
      return exhausted.find((window) => {
        const pool = window.id.match(/^(gemini|claude|gpt|3p)-/)?.[1];
        return (
          pool === undefined ||
          family === undefined ||
          pool === family ||
          (pool === "3p" && (family === "claude" || family === "gpt"))
        );
      });
    }
    case "codex": {
      // Seat-based plans spend credits only past their plan windows, so the credit cap blocks only plans without them.
      const hasPlanWindows = windows.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return exhausted.find((window) => window.id !== "individual" || !hasPlanWindows);
    }
    case "opencode":
      return exhausted.find(
        (window) => !window.id.startsWith("go_") || model.startsWith("opencode-go/"),
      );
    default:
      return exhausted[0];
  }
}

export interface UsageLimitBreakerEntry {
  readonly instanceId: ProviderInstanceId;
  readonly scopeKey: string;
  readonly resetAt: string;
  readonly expiresAtMs: number;
}

/** Failures recorded without a model or bucket block the whole instance. */
export const USAGE_LIMIT_INSTANCE_SCOPE = "instance";
export const DEVIN_RATE_LIMIT_WINDOW_ID = "devin-rate-limit";

const DEVIN_DAILY_WINDOW_ID = "devin-daily";
const DEVIN_WEEKLY_WINDOW_ID = "devin-weekly";
const DEVIN_USAGE_WINDOW_IDS: ReadonlySet<string> = new Set([
  DEVIN_DAILY_WINDOW_ID,
  DEVIN_WEEKLY_WINDOW_ID,
  DEVIN_RATE_LIMIT_WINDOW_ID,
]);
const USAGE_PROVIDER_KINDS: ReadonlySet<string> = new Set(UsageProviderKind.literals);

function isAdvisoryDevinPlanWindow(
  provider: ServerProvider | undefined,
  windowId: string,
): boolean {
  if (
    provider?.driver !== "acpRegistry" ||
    (windowId !== DEVIN_DAILY_WINDOW_ID && windowId !== DEVIN_WEEKLY_WINDOW_ID)
  ) {
    return false;
  }
  return (
    usageLimitProviderKind(
      provider.driver,
      provider.usageLimits?.windows,
      provider.instanceId,
      provider.usageProviderKind,
    ) === "devin"
  );
}

/** Resolves the Usage provider kind while keeping actual routing drivers intact. */
export function usageLimitProviderKind(
  driver: ServerProvider["driver"] | string,
  windows?: ReadonlyArray<Pick<ServerProviderUsageWindow, "id">> | null,
  instanceId?: ProviderInstanceId | string | null,
  usageProviderKind?: UsageProviderKind | null,
): UsageProviderKind | null {
  if (driver === "claudeAgent") return "claude";
  if (driver === "acpRegistry") {
    if (usageProviderKind !== undefined && usageProviderKind !== null) {
      return usageProviderKind;
    }
    if (windows?.some((window) => DEVIN_USAGE_WINDOW_IDS.has(window.id))) {
      return "devin";
    }
    if (
      instanceId !== undefined &&
      instanceId !== null &&
      (instanceId === "acpRegistry_devin" || instanceId.startsWith("acpRegistry_devin_"))
    ) {
      return "devin";
    }
    return "acpRegistry";
  }
  return USAGE_PROVIDER_KINDS.has(driver) ? (driver as UsageProviderKind) : null;
}

export interface UsageLimitCircuitBreaker {
  recordFailure(input: {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | null | undefined;
    readonly quotaBucket?: string | null | undefined;
    readonly resetAt: string | null | undefined;
    readonly nowMs: number;
  }): boolean;
  getActiveFailure(input: {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | null | undefined;
    readonly quotaBucket?: string | null | undefined;
    readonly provider?: ServerProvider | undefined;
    readonly nowMs: number;
  }): UsageLimitBreakerEntry | undefined;
  getInstanceFailures(
    instanceId: ProviderInstanceId,
    nowMs: number,
  ): readonly UsageLimitBreakerEntry[];
  subscribe(listener: () => void): () => void;
}

function applicableProviderBucketIds(
  provider: ServerProvider | undefined,
  model: string | null | undefined,
): readonly string[] {
  if (!provider?.usageLimits?.windows.length) return [];
  return provider.usageLimits.windows
    .filter((window) => {
      if (isAdvisoryDevinPlanWindow(provider, window.id)) return false;
      if (model && window.modelIds && !window.modelIds.includes(model)) return false;
      if (model && window.providerIds && !window.providerIds.includes(model.split("/")[0] ?? "")) {
        return false;
      }
      return true;
    })
    .map((window) => window.id);
}

export function createUsageLimitCircuitBreaker(): UsageLimitCircuitBreaker {
  const entries = new Map<string, UsageLimitBreakerEntry>();
  const listeners = new Set<() => void>();
  let notifying = false;
  // Listeners may read the breaker back, so reentrant notifications would recurse.
  const notify = () => {
    if (notifying || listeners.size === 0) return;
    notifying = true;
    try {
      for (const listener of listeners) listener();
    } finally {
      notifying = false;
    }
  };
  const pruneExpired = (nowMs: number) => {
    let pruned = false;
    for (const [key, entry] of entries) {
      if (entry.expiresAtMs <= nowMs) {
        entries.delete(key);
        pruned = true;
      }
    }
    if (pruned) notify();
  };
  return {
    recordFailure(input) {
      pruneExpired(input.nowMs);
      const expiresAtMs = parseUsageLimitResetAtMs(input.resetAt);
      if (!input.resetAt || expiresAtMs === null || expiresAtMs <= input.nowMs) return false;
      const scopeKeys: string[] = [];
      if (input.model) scopeKeys.push(`model:${input.model}`);
      if (input.quotaBucket) scopeKeys.push(`bucket:${input.quotaBucket}`);
      if (scopeKeys.length === 0) scopeKeys.push(USAGE_LIMIT_INSTANCE_SCOPE);
      let recorded = false;
      for (const scopeKey of scopeKeys) {
        const key = `${input.instanceId}\0${scopeKey}`;
        const existing = entries.get(key);
        if (existing === undefined || existing.expiresAtMs < expiresAtMs) {
          entries.set(key, {
            instanceId: input.instanceId,
            scopeKey,
            resetAt: input.resetAt,
            expiresAtMs,
          });
          recorded = true;
        }
      }
      if (recorded) notify();
      return true;
    },
    getActiveFailure(input) {
      pruneExpired(input.nowMs);
      const candidateScopes: string[] = [];
      if (input.model) candidateScopes.push(`model:${input.model}`);
      if (input.quotaBucket) candidateScopes.push(`bucket:${input.quotaBucket}`);
      for (const bucketId of applicableProviderBucketIds(input.provider, input.model)) {
        candidateScopes.push(`bucket:${bucketId}`);
      }
      candidateScopes.push(USAGE_LIMIT_INSTANCE_SCOPE);
      for (const scopeKey of candidateScopes) {
        const entry = entries.get(`${input.instanceId}\0${scopeKey}`);
        if (entry !== undefined && entry.expiresAtMs > input.nowMs) return entry;
      }
      return undefined;
    },
    getInstanceFailures(instanceId, nowMs) {
      pruneExpired(nowMs);
      return [...entries.values()].filter((entry) => entry.instanceId === instanceId);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Native pay-per-use API providers (OpenAI API and Gemini API) bill per-token to a user-managed
 * account or Google Cloud project, so automatic routing must never silently switch into, out of,
 * or between their instances.
 */
export const EXPLICIT_BILLING_PROVIDER_DRIVER = "openai" as const;
export const EXPLICIT_BILLING_PROVIDER_DRIVERS = ["openai", "gemini"] as const;
const EXPLICIT_BILLING_PROVIDER_DRIVER_SET: ReadonlySet<string> = new Set(
  EXPLICIT_BILLING_PROVIDER_DRIVERS,
);

/** Placeholder instance when a billed target requires a local explicit account/model choice. */
export const EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID = ProviderInstanceId.make(
  "eccode_openai_account_required",
);

export function isExplicitBillingAccountRequiredInstanceId(
  instanceId: string | null | undefined,
): boolean {
  return instanceId === EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID;
}

export function createExplicitBillingAccountRequiredSelection(
  model?: string | null | undefined,
): ModelSelection {
  const trimmed = model?.trim();
  return {
    instanceId: EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID,
    model: trimmed && trimmed.length > 0 ? trimmed : "select-model",
  };
}

export type ProviderBillingTargetInput =
  | ProviderInstanceId
  | {
      readonly instanceId: ProviderInstanceId;
      readonly driver?: ProviderDriverKind | null | undefined;
      readonly driverKind?: ProviderDriverKind | null | undefined;
      readonly snapshot?: Pick<ServerProvider, "driver"> | null | undefined;
    }
  | {
      readonly providerInstanceId: ProviderInstanceId;
      readonly driver?: ProviderDriverKind | null | undefined;
      readonly driverKind?: ProviderDriverKind | null | undefined;
      readonly snapshot?: Pick<ServerProvider, "driver"> | null | undefined;
    };

export type ProviderBillingMetadataEntry =
  | {
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
      readonly driverKind?: ProviderDriverKind | null | undefined;
      readonly snapshot?: Pick<ServerProvider, "driver"> | null | undefined;
    }
  | {
      readonly instanceId: ProviderInstanceId;
      readonly driver?: ProviderDriverKind | null | undefined;
      readonly driverKind: ProviderDriverKind;
      readonly snapshot?: Pick<ServerProvider, "driver"> | null | undefined;
    }
  | {
      readonly providerInstanceId: ProviderInstanceId;
      readonly driver?: ProviderDriverKind | null | undefined;
      readonly driverKind: ProviderDriverKind;
      readonly snapshot?: Pick<ServerProvider, "driver"> | null | undefined;
    };

export interface ProviderBillingMetadataSources {
  readonly providers?: ReadonlyArray<ProviderBillingMetadataEntry> | undefined;
  readonly providerMap?: ReadonlyMap<ProviderInstanceId, ProviderBillingMetadataEntry> | undefined;
  readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
  readonly settings?: Pick<ServerSettings, "providerInstances"> | undefined;
}

export type ProviderBillingSourcesLookup = (
  environmentId: EnvironmentId,
) => ProviderBillingMetadataSources | null | undefined;

function billingTargetInstanceId(target: ProviderBillingTargetInput): ProviderInstanceId {
  if (typeof target === "string") return target;
  return "instanceId" in target ? target.instanceId : target.providerInstanceId;
}

function metadataEntryInstanceId(entry: ProviderBillingMetadataEntry): ProviderInstanceId {
  return "instanceId" in entry ? entry.instanceId : entry.providerInstanceId;
}

function collectDriversFromRecord(
  record: {
    readonly driver?: ProviderDriverKind | null | undefined;
    readonly driverKind?: ProviderDriverKind | null | undefined;
    readonly snapshot?: Pick<ServerProvider, "driver"> | null | undefined;
  },
  observed: ProviderDriverKind[],
): void {
  if (record.snapshot?.driver != null) observed.push(record.snapshot.driver);
  if (record.driver != null) observed.push(record.driver);
  if (record.driverKind != null) observed.push(record.driverKind);
}

export function isExplicitBillingProviderDriver(
  driver: ProviderDriverKind | string | null | undefined,
): boolean {
  return typeof driver === "string" && EXPLICIT_BILLING_PROVIDER_DRIVER_SET.has(driver);
}

const KNOWN_DEFAULT_PROVIDER_DRIVERS: ReadonlySet<string> = new Set([
  ...Object.keys(PROVIDER_DISPLAY_NAMES),
  "acp",
  "devReplay",
]);

export function isKnownBuiltInProviderDriverId(
  instanceId: string,
): instanceId is ProviderDriverKind {
  return KNOWN_DEFAULT_PROVIDER_DRIVERS.has(instanceId);
}

/**
 * Resolves the actual provider driver from runtime/remote snapshots, configured
 * `providerInstances`, inline metadata, or an unconfigured built-in driver instance ID.
 * Fails closed to `"openai"` if any conflicting metadata includes native OpenAI, and returns
 * `null` when a named instance has no metadata so automatic substitution fails closed.
 */
export function resolveProviderBillingDriver(
  target: ProviderBillingTargetInput | null | undefined,
  sources?: ProviderBillingMetadataSources,
): ProviderDriverKind | null {
  if (target == null) return null;
  const instanceId = billingTargetInstanceId(target);
  if (isExplicitBillingAccountRequiredInstanceId(instanceId)) {
    return ProviderDriverKind.make(EXPLICIT_BILLING_PROVIDER_DRIVER);
  }
  const observed: ProviderDriverKind[] = [];

  const mapped = sources?.providerMap?.get(instanceId);
  if (mapped !== undefined) {
    collectDriversFromRecord(mapped, observed);
  }
  if (sources?.providers !== undefined) {
    for (const entry of sources.providers) {
      if (metadataEntryInstanceId(entry) === instanceId) {
        collectDriversFromRecord(entry, observed);
      }
    }
  }
  const providerInstances = sources?.providerInstances;
  if (providerInstances !== undefined && Object.hasOwn(providerInstances, instanceId)) {
    const driver = providerInstances[instanceId]?.driver;
    if (driver != null) observed.push(driver);
  }
  const settingsInstances = sources?.settings?.providerInstances;
  if (
    settingsInstances !== undefined &&
    settingsInstances !== providerInstances &&
    Object.hasOwn(settingsInstances, instanceId)
  ) {
    const driver = settingsInstances[instanceId]?.driver;
    if (driver != null) observed.push(driver);
  }
  if (typeof target !== "string") {
    collectDriversFromRecord(target, observed);
  }

  if (observed.length === 0) {
    return isKnownBuiltInProviderDriverId(instanceId) ? instanceId : null;
  }
  const explicitBillingDriver = observed.find((driver) => isExplicitBillingProviderDriver(driver));
  if (explicitBillingDriver !== undefined) {
    return explicitBillingDriver;
  }
  return observed[0]!;
}

export function requiresExplicitBillingSelection(
  target: ProviderBillingTargetInput | null | undefined,
  sources?: ProviderBillingMetadataSources,
): boolean {
  return isExplicitBillingProviderDriver(resolveProviderBillingDriver(target, sources));
}

export function canAutomaticallySelectProvider(
  target: ProviderBillingTargetInput | null | undefined,
  sources?: ProviderBillingMetadataSources,
): boolean {
  const driver = resolveProviderBillingDriver(target, sources);
  return driver !== null && !isExplicitBillingProviderDriver(driver);
}

/**
 * Shared billing-target policy for automatic provider substitution across server, shared settings,
 * client-runtime, web and mobile. Disallows automatic switches into, out of, or between native
 * OpenAI instances, and fails closed when a named instance's driver cannot be verified.
 */
export function canAutomaticallySubstituteProvider(
  from: ProviderBillingTargetInput | null | undefined,
  to: ProviderBillingTargetInput | null | undefined,
  sources?: ProviderBillingMetadataSources,
): boolean {
  if (to == null) return false;
  const toDriver = resolveProviderBillingDriver(to, sources);
  if (toDriver === null || isExplicitBillingProviderDriver(toDriver)) return false;
  if (from == null) return true;
  const fromDriver = resolveProviderBillingDriver(from, sources);
  if (fromDriver === null || isExplicitBillingProviderDriver(fromDriver)) return false;
  return true;
}

function hasProviderBillingMetadataSources(
  sources: ProviderBillingMetadataSources | null | undefined,
): sources is ProviderBillingMetadataSources {
  return (
    sources != null &&
    (sources.providers !== undefined ||
      sources.providerMap !== undefined ||
      sources.providerInstances !== undefined ||
      sources.settings !== undefined)
  );
}

function resolveVerifiedEnvironmentProviderDriver(
  target: ProviderBillingTargetInput,
  sources: ProviderBillingMetadataSources | null | undefined,
): ProviderDriverKind | null {
  if (!hasProviderBillingMetadataSources(sources)) return null;
  const instanceId = billingTargetInstanceId(target);
  if (isExplicitBillingAccountRequiredInstanceId(instanceId)) {
    return ProviderDriverKind.make(EXPLICIT_BILLING_PROVIDER_DRIVER);
  }
  const observed: ProviderDriverKind[] = [];
  const mapped = sources.providerMap?.get(instanceId);
  if (mapped !== undefined) {
    collectDriversFromRecord(mapped, observed);
  }
  if (sources.providers !== undefined) {
    for (const entry of sources.providers) {
      if (metadataEntryInstanceId(entry) === instanceId) {
        collectDriversFromRecord(entry, observed);
      }
    }
  }
  const providerInstances = sources.providerInstances;
  if (providerInstances !== undefined && Object.hasOwn(providerInstances, instanceId)) {
    const driver = providerInstances[instanceId]?.driver;
    if (driver != null) observed.push(driver);
  }
  const settingsInstances = sources.settings?.providerInstances;
  if (
    settingsInstances !== undefined &&
    settingsInstances !== providerInstances &&
    Object.hasOwn(settingsInstances, instanceId)
  ) {
    const driver = settingsInstances[instanceId]?.driver;
    if (driver != null) observed.push(driver);
  }
  if (typeof target !== "string") {
    collectDriversFromRecord(target, observed);
  }
  if (observed.length === 0) {
    return isKnownBuiltInProviderDriverId(instanceId) ? instanceId : null;
  }
  const uniqueDrivers = new Set(observed);
  if (uniqueDrivers.size > 1) {
    return null;
  }
  return observed[0]!;
}

/**
 * Shared cross-environment eligibility policy for sticky selections, new-thread carry, and draft
 * retargets. Permits same-environment reuse of a real scoped selection. Cross-environment transfer
 * requires both environments to resolve the selection to the same non-billed driver; unknown
 * origin, missing configuration, conflicting drivers, and placeholders fail closed.
 */
export function canCarryProviderSelectionToEnvironment(input: {
  readonly selection: ProviderBillingTargetInput | null | undefined;
  readonly sourceEnvironmentId: EnvironmentId | null | undefined;
  readonly destinationEnvironmentId: EnvironmentId | null | undefined;
  readonly billingSourcesForEnvironment?: ProviderBillingSourcesLookup | undefined;
  readonly sourceBillingSources?: ProviderBillingMetadataSources | null | undefined;
  readonly destinationBillingSources?: ProviderBillingMetadataSources | null | undefined;
}): boolean {
  const { selection, sourceEnvironmentId, destinationEnvironmentId } = input;
  if (selection == null) return false;
  const instanceId = billingTargetInstanceId(selection);
  if (isExplicitBillingAccountRequiredInstanceId(instanceId)) return false;
  if (sourceEnvironmentId == null || destinationEnvironmentId == null) return false;
  if (sourceEnvironmentId === destinationEnvironmentId) return true;
  const sourceSources =
    input.sourceBillingSources ?? input.billingSourcesForEnvironment?.(sourceEnvironmentId);
  const destinationSources =
    input.destinationBillingSources ??
    input.billingSourcesForEnvironment?.(destinationEnvironmentId);
  const sourceDriver = resolveVerifiedEnvironmentProviderDriver(selection, sourceSources);
  const destinationDriver = resolveVerifiedEnvironmentProviderDriver(selection, destinationSources);
  if (sourceDriver === null || destinationDriver === null) return false;
  if (
    isExplicitBillingProviderDriver(sourceDriver) ||
    isExplicitBillingProviderDriver(destinationDriver)
  ) {
    return false;
  }
  return sourceDriver === destinationDriver;
}

export function resolveNewThreadModelSelection(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly explicitSelection?: ModelSelection | null;
  readonly fallbackSelection: ModelSelection | null;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
}) {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged = { selection, fallback: null };
  if (input.explicitSelection || !selection || !input.fallbackSelection) return unchanged;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  const window = exhaustedUsageWindow(provider, input.now, selection.model);
  const fallback = input.providers.find(
    (entry) => entry.instanceId === input.fallbackSelection?.instanceId,
  );
  if (
    !provider ||
    !window ||
    !fallback?.enabled ||
    !fallback.installed ||
    fallback.auth.status === "unauthenticated" ||
    !isProviderAvailable(fallback) ||
    !canAutomaticallySubstituteProvider(selection, fallback, {
      providers: input.providers,
      settings: input.settings,
    }) ||
    exhaustedUsageWindow(fallback, input.now, input.fallbackSelection.model) ||
    (input.settings &&
      !resolveProjectProviderInstanceEnabled(
        input.settings,
        input.projectId ?? null,
        fallback.instanceId,
      ))
  )
    return unchanged;
  return {
    selection: input.fallbackSelection,
    fallback: { provider, resetsAt: window.resetsAt ?? null },
  };
}

export interface UsageLimitAlternateOption {
  readonly selection: ModelSelection;
  readonly label: string;
  readonly description: string;
}

const USAGE_LIMIT_ALTERNATE_LIMIT = 6;
/** Same-account alternates keep the provider session, so they outrank other providers' defaults. */
const USAGE_LIMIT_SAME_PROVIDER_ALTERNATE_LIMIT = 3;

export function isUsageLimitAlternateEligible(
  provider: ServerProvider | undefined,
  model: string,
  nowMs: number,
  settings?: ServerSettings,
  projectId?: ProjectId | null,
): boolean {
  return (
    provider !== undefined &&
    provider.enabled &&
    provider.installed &&
    provider.status !== "disabled" &&
    isProviderAvailable(provider) &&
    provider.auth.status === "authenticated" &&
    (settings === undefined ||
      resolveProjectProviderInstanceEnabled(settings, projectId ?? null, provider.instanceId)) &&
    !provider.updateRequiredModels?.some((entry) => entry.slug === model) &&
    exhaustedUsageWindow(provider, nowMs, model) === undefined
  );
}

/**
 * Configured role and global fallbacks outrank other models on the limited instance and other
 * providers' defaults.
 */
export function usageLimitAlternateSelections(input: {
  readonly limitedSelection: ModelSelection;
  readonly roleFallbackSelection?: ModelSelection | null;
  readonly fallbackSelection: ModelSelection | null;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
}): readonly UsageLimitAlternateOption[] {
  const billingSources: ProviderBillingMetadataSources = {
    providers: input.providers,
    settings: input.settings,
  };
  const alternates: UsageLimitAlternateOption[] = [];
  const seen = new Set([`${input.limitedSelection.instanceId}\0${input.limitedSelection.model}`]);
  const offer = (
    provider: ServerProvider,
    model: ServerProvider["models"][number],
    options?: ModelSelection["options"],
  ): boolean => {
    const key = `${provider.instanceId}\0${model.slug}`;
    if (seen.has(key) || alternates.length >= USAGE_LIMIT_ALTERNATE_LIMIT) return false;
    if (!canAutomaticallySubstituteProvider(input.limitedSelection, provider, billingSources)) {
      return false;
    }
    if (
      !isUsageLimitAlternateEligible(
        provider,
        model.slug,
        input.now,
        input.settings,
        input.projectId,
      )
    ) {
      return false;
    }
    seen.add(key);
    const providerName =
      provider.displayName?.trim() || PROVIDER_DISPLAY_NAMES[provider.driver] || provider.driver;
    const modelName = model.name.trim() || model.slug;
    const sameProvider = provider.instanceId === input.limitedSelection.instanceId;
    alternates.push({
      selection: {
        instanceId: provider.instanceId,
        model: model.slug,
        ...(options === undefined ? {} : { options }),
      },
      label: sameProvider ? modelName : `${providerName} · ${modelName}`,
      description: sameProvider
        ? `Continue now on ${modelName}.`
        : `Continue now on ${providerName} with ${modelName}.`,
    });
    return true;
  };

  for (const selection of [input.roleFallbackSelection, input.fallbackSelection]) {
    if (selection == null) continue;
    const fallback = input.providers.find((entry) => entry.instanceId === selection.instanceId);
    if (fallback === undefined) continue;
    const slug = selection.model;
    const catalogModel = fallback.models.find((entry) => entry.slug === slug);
    offer(
      fallback,
      catalogModel ?? { slug, name: slug, isCustom: false, capabilities: null },
      selection.options,
    );
  }

  const limited = input.providers.find(
    (entry) => entry.instanceId === input.limitedSelection.instanceId,
  );
  if (limited !== undefined) {
    const catalog = limited.models.filter((model) => !model.isCustom);
    const ordered = [
      ...catalog.filter((model) => model.isDefault === true),
      ...catalog.filter((model) => model.isDefault !== true),
    ];
    let offered = 0;
    for (const model of ordered) {
      if (offered >= USAGE_LIMIT_SAME_PROVIDER_ALTERNATE_LIMIT) break;
      if (offer(limited, model)) offered += 1;
    }
  }

  for (const provider of input.providers) {
    if (alternates.length >= USAGE_LIMIT_ALTERNATE_LIMIT) break;
    if (provider.instanceId === input.limitedSelection.instanceId) continue;
    const model =
      provider.models.find((entry) => entry.isDefault === true && !entry.isCustom) ??
      provider.models.find((entry) => !entry.isCustom) ??
      provider.models[0];
    if (model !== undefined) offer(provider, model);
  }
  return alternates;
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
/** A ChatGPT Business admin caps plan use in other apps; only the admin can raise it. */
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
/** OpenAI's partner guidelines fix this wording; the user sends it to their admin themselves. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "I've reached the limit for using my ChatGPT plan in Egress Code. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";

export function usesChatGptSharing(provider: ServerProvider | null | undefined): boolean {
  return provider?.auth.status === "authenticated" && provider.auth.subscriptionSharing === true;
}

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: "Overall",
    description: "All usage on your plan this billing cycle.",
  },
  {
    id: "autoPercentUsed",
    label: "Cursor Models",
    description: "Grok, Composer, and Auto use this allowance.",
  },
  {
    id: "apiPercentUsed",
    label: "Other Models",
    description: "Usage allowance for third-party models such as Claude, GPT, and Gemini.",
  },
] as const;

export function cursorUsageWindowDetails(id: string, pool: LimitPool) {
  const details = CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
  return details &&
    ((pool.windows.length === 1 && id === "totalPercentUsed") || hasDuplicateCursorTotal(pool))
    ? { ...details, label: null, description: undefined }
    : details;
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

export function providersWithLimits(
  providers: readonly ServerProvider[],
): readonly ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.usageLimits !== undefined,
  );
}

export type LimitPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly target: { readonly label: string } };
    readonly serverConfig: {
      readonly providers: readonly ServerProvider[];
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    } | null;
  }
>;

export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  accountLabel = (provider: string, environment: string) => `${provider} on ${environment}`,
) {
  const links = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly message: string | undefined;
      readonly accounts: readonly string[];
    }
  >();
  for (const presentation of presentations.values()) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const external = provider.usageLimits?.externalUsage;
      if (external && provider.auth.status === "authenticated") {
        const account = accountLabel(
          provider.displayName ?? provider.instanceId,
          presentation.entry.target.label,
        );
        links.set(external.url, {
          ...external,
          message: provider.usageLimits?.unavailable?.message,
          accounts: [...new Set([...(links.get(external.url)?.accounts ?? []), account])],
        });
      }
    }
  }
  return [...links.values()];
}

function encodeIdentityComponent(value: string): string {
  return value.replaceAll("%", "%25").replaceAll(":", "%3A");
}

function encodeTupleKey(tag: string, ...parts: readonly string[]): string {
  return JSON.stringify([tag, ...parts]);
}

function accountKey(
  driver: ServerProvider["driver"],
  email: string | undefined,
  limits?: ServerProviderUsageLimits,
  instanceId?: ProviderInstanceId,
  usageProviderKind?: UsageProviderKind,
): string | null {
  const kind =
    usageLimitProviderKind(driver, limits?.windows, instanceId, usageProviderKind) ?? driver;
  const normalizedEmail = email?.trim().toLowerCase();
  if (normalizedEmail) return encodeTupleKey("acct-email", driver, kind, normalizedEmail);
  return limits?.credentialFingerprint
    ? encodeTupleKey("acct-cred", driver, kind, limits.credentialFingerprint)
    : null;
}

interface AccountReport {
  readonly driver: ServerProvider["driver"];
  readonly usageProviderKind?: UsageProviderKind | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

const nativeReport = (provider: ServerProvider): AccountReport => ({
  driver: provider.driver,
  usageProviderKind: provider.usageProviderKind,
  instanceId: provider.instanceId,
  email: provider.auth.email,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

interface DevinIdentityEntry {
  readonly email: string | undefined;
  readonly fingerprint: string | undefined;
  readonly workspaceId: string | undefined;
}

function devinIdentityEntry(report: AccountReport): DevinIdentityEntry {
  return {
    email: report.email?.trim().toLowerCase() || undefined,
    fingerprint: report.usageLimits?.credentialFingerprint || undefined,
    workspaceId: report.workspaceId || undefined,
  };
}

// Include every enabled login, even unreadable workspaces.
function accountKeyResolver(reports: Iterable<AccountReport>) {
  const workspaces = new Map<string, Set<string>>();
  const devinByEmail = new Map<string, DevinIdentityEntry[]>();
  const devinByFingerprint = new Map<string, DevinIdentityEntry[]>();
  for (const report of reports) {
    const scope =
      usageLimitProviderKind(
        report.driver,
        report.usageLimits?.windows,
        report.instanceId,
        report.usageProviderKind,
      ) ?? report.driver;
    if (scope === "devin") {
      const entry = devinIdentityEntry(report);
      if (entry.email) {
        const emailKey = encodeTupleKey(report.driver, entry.email);
        const list = devinByEmail.get(emailKey);
        if (list) list.push(entry);
        else devinByEmail.set(emailKey, [entry]);
      }
      if (entry.fingerprint) {
        const fingerprintKey = encodeTupleKey(report.driver, entry.fingerprint);
        const list = devinByFingerprint.get(fingerprintKey);
        if (list) list.push(entry);
        else devinByFingerprint.set(fingerprintKey, [entry]);
      }
      continue;
    }
    const key = accountKey(
      report.driver,
      report.email,
      report.usageLimits,
      report.instanceId,
      report.usageProviderKind,
    );
    if (key && report.workspaceId) {
      workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
    }
  }
  return (report: AccountReport): string | null => {
    const scope =
      usageLimitProviderKind(
        report.driver,
        report.usageLimits?.windows,
        report.instanceId,
        report.usageProviderKind,
      ) ?? report.driver;
    if (scope === "devin") {
      const entry = devinIdentityEntry(report);
      if (!entry.email && !entry.fingerprint) return null;
      let email = entry.email;
      let fingerprint = entry.fingerprint;
      let workspaceId = entry.workspaceId;

      if (email === undefined && fingerprint !== undefined) {
        const emails = new Set<string>();
        for (const candidate of devinByFingerprint.get(
          encodeTupleKey(report.driver, fingerprint),
        ) ?? []) {
          if (
            workspaceId !== undefined &&
            candidate.workspaceId !== undefined &&
            candidate.workspaceId !== workspaceId
          ) {
            continue;
          }
          if (candidate.email !== undefined) emails.add(candidate.email);
        }
        if (emails.size > 1) return null;
        if (emails.size === 1) email = [...emails][0];
      } else if (fingerprint === undefined && email !== undefined) {
        const fingerprints = new Set<string>();
        for (const candidate of devinByEmail.get(encodeTupleKey(report.driver, email)) ?? []) {
          if (
            workspaceId !== undefined &&
            candidate.workspaceId !== undefined &&
            candidate.workspaceId !== workspaceId
          ) {
            continue;
          }
          if (candidate.fingerprint !== undefined) fingerprints.add(candidate.fingerprint);
        }
        if (fingerprints.size > 1) return null;
        if (fingerprints.size === 1) fingerprint = [...fingerprints][0];
      }

      if (workspaceId === undefined) {
        const knownWorkspaces = new Set<string>();
        const candidates = [
          ...(email !== undefined
            ? (devinByEmail.get(encodeTupleKey(report.driver, email)) ?? [])
            : []),
          ...(fingerprint !== undefined
            ? (devinByFingerprint.get(encodeTupleKey(report.driver, fingerprint)) ?? [])
            : []),
        ];
        for (const candidate of candidates) {
          if (email !== undefined && candidate.email !== undefined && candidate.email !== email) {
            continue;
          }
          if (
            fingerprint !== undefined &&
            candidate.fingerprint !== undefined &&
            candidate.fingerprint !== fingerprint
          ) {
            continue;
          }
          if (candidate.workspaceId !== undefined) knownWorkspaces.add(candidate.workspaceId);
        }
        if (knownWorkspaces.size > 1) return null;
        if (knownWorkspaces.size === 1) workspaceId = [...knownWorkspaces][0];
      }

      return encodeTupleKey(
        "devin",
        report.driver,
        email ?? "",
        fingerprint ?? "",
        workspaceId ?? "",
      );
    }
    const key = accountKey(
      report.driver,
      report.email,
      report.usageLimits,
      report.instanceId,
      report.usageProviderKind,
    );
    if (!key) return null;
    if (report.workspaceId) return encodeTupleKey("acct-ws", key, report.workspaceId);
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? encodeTupleKey("acct-ws", key, [...known][0]!) : null;
  };
}

const hubAccountName = (account: { readonly id: string }) => account.id.replace(/\.json$/i, "");

type HubIdentity =
  | { readonly kind: "remote"; readonly endpoint: string }
  | {
      readonly kind: "local";
      readonly environmentId: EnvironmentId | undefined;
      readonly sourceId: string;
    };

const REMOTE_ENDPOINT_PARTS_RE = /^(https?:\/\/(?:\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?)(\/.*)?$/i;

// Source ids are environment-local, so only a remote endpoint names the same hub across environments.
function resolveHubIdentity(
  environmentId: EnvironmentId | undefined,
  source: UsageLimitSourceSnapshot,
): HubIdentity {
  // The server supplies canonical endpoints; native URL polyfills can misparse IPv6 hosts.
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/i)?.[1];
  const local =
    !host ||
    isLocalLoopbackHost(host) ||
    isWildcardHost(host) ||
    // Each machine resolves these to itself too; shared host classification leaves them out.
    /\.localhost\.*$|^\[::ffff:(?:127\.|7f[\da-f]{2}:)/i.test(host);
  if (endpoint && !local) return { kind: "remote", endpoint };
  return { kind: "local", environmentId, sourceId: String(source.id) };
}

function formatRemoteHubAccountPublicId(
  endpoint: string,
  account: Pick<UsageLimitSourceSnapshot["accounts"][number], "id" | "workspaceId">,
): string {
  const match = endpoint.match(REMOTE_ENDPOINT_PARTS_RE);
  const origin = match?.[1];
  const path = match?.[2] ?? "";
  const prefix =
    origin !== undefined
      ? path.length > 0
        ? `${origin}${encodeIdentityComponent(path)}`
        : origin
      : encodeIdentityComponent(endpoint);
  const accountPart = encodeIdentityComponent(account.id);
  const workspacePart = account.workspaceId
    ? `:${encodeIdentityComponent(account.workspaceId)}`
    : "";
  // Bare origins without a port/path can collide with `:port` or `:port/path` when a workspace follows.
  const disambiguatePort =
    origin !== undefined &&
    path.length === 0 &&
    !/:\d+$/.test(origin) &&
    Boolean(account.workspaceId) &&
    /^\d+(?:\/|$)/.test(accountPart);
  return `${prefix}:${disambiguatePort ? ":" : ""}${accountPart}${workspacePart}`;
}

function hubPublicPrefix(hub: Extract<HubIdentity, { readonly kind: "local" }>): string {
  return hub.environmentId !== undefined
    ? `${encodeIdentityComponent(String(hub.environmentId))}:${encodeIdentityComponent(hub.sourceId)}`
    : encodeIdentityComponent(hub.sourceId);
}

function nativePoolPublicKey(environmentId: EnvironmentId, instanceId: ProviderInstanceId): string {
  return `${encodeIdentityComponent(String(environmentId))}:${encodeIdentityComponent(String(instanceId))}`;
}

function nativeFallbackGroupKey(
  driver: ServerProvider["driver"],
  resolvedKind: UsageProviderKind | null,
  environmentId: EnvironmentId | undefined,
  instanceId: ProviderInstanceId,
): string {
  return encodeTupleKey(
    "native",
    driver,
    resolvedKind ?? driver,
    environmentId === undefined ? "" : String(environmentId),
    String(instanceId),
  );
}

function sourceFallbackGroupKey(
  driver: ServerProvider["driver"],
  resolvedKind: UsageProviderKind | null,
  environmentId: EnvironmentId | undefined,
  source: UsageLimitSourceSnapshot,
  account: Pick<UsageLimitSourceSnapshot["accounts"][number], "id" | "workspaceId">,
): string {
  const hub = resolveHubIdentity(environmentId, source);
  const kind = resolvedKind ?? driver;
  if (hub.kind === "remote") {
    return encodeTupleKey(
      "source-remote",
      driver,
      kind,
      hub.endpoint,
      account.id,
      account.workspaceId ?? "",
    );
  }
  return encodeTupleKey(
    "source-local",
    driver,
    kind,
    environmentId === undefined ? "" : String(environmentId),
    String(source.id),
    account.id,
    account.workspaceId ?? "",
  );
}

function sourceAccountPublicId(
  scopePrefix: string,
  account: Pick<UsageLimitSourceSnapshot["accounts"][number], "id" | "workspaceId">,
): string {
  const accountPart = encodeIdentityComponent(account.id);
  const workspacePart = account.workspaceId
    ? `:${encodeIdentityComponent(account.workspaceId)}`
    : "";
  return `${scopePrefix}:${accountPart}${workspacePart}`;
}

function sourceReportAccountPublicId(
  sourceId: UsageLimitSourceSnapshot["id"] | string,
  account: Pick<UsageLimitSourceSnapshot["accounts"][number], "id" | "workspaceId">,
): string {
  return sourceAccountPublicId(encodeIdentityComponent(String(sourceId)), account);
}

function sourcePoolPublicKey(
  resolvedKind: UsageProviderKind | null,
  resolvedIdentity: string | null,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceSnapshot["accounts"][number],
): string {
  // A resolved account already has an identity; its public key must stay distinct from others'.
  let base: string;
  if (resolvedIdentity !== null) {
    base = sourceAccountPublicId(
      `${encodeIdentityComponent(String(environmentId))}:${encodeIdentityComponent(String(source.id))}`,
      account,
    );
  } else {
    const hub = resolveHubIdentity(environmentId, source);
    base =
      hub.kind === "remote"
        ? formatRemoteHubAccountPublicId(hub.endpoint, account)
        : sourceAccountPublicId(hubPublicPrefix(hub), account);
  }
  return resolvedKind === "devin" ? `devin:${base}` : base;
}

export type UsageLimitReadingState = "readable" | "prunedEmpty" | "diagnostic";

function classifyUsageLimitReading(
  rawLimits: ServerProviderUsageLimits,
  prunedLimits: ServerProviderUsageLimits,
): UsageLimitReadingState {
  if (limitsNotice(prunedLimits) === null) return "readable";
  if (
    rawLimits.unavailable === undefined &&
    prunedLimits.windows.length === 0 &&
    (rawLimits.windows.length > 0 || rawLimits.resetCredits !== undefined)
  ) {
    return "prunedEmpty";
  }
  return "diagnostic";
}

function nonEmptyText(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value : undefined;
}

function nonBlankTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function redeemableHubCreditId(
  resetCredits: ServerProviderUsageLimits["resetCredits"],
): string | undefined {
  return resetCredits !== undefined && resetCredits.availableCount > 0
    ? nonEmptyText(resetCredits.nextCreditId)
    : undefined;
}

function checkedAtMillis(checkedAt: string): number {
  const ms = Date.parse(checkedAt);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

interface DevinTieBreak {
  readonly isNative: boolean;
  readonly stableParts: readonly string[];
}

function compareDevinTieBreak(left: DevinTieBreak, right: DevinTieBreak): number {
  if (left.isNative !== right.isNative) return left.isNative ? -1 : 1;
  const minLen = Math.min(left.stableParts.length, right.stableParts.length);
  for (let i = 0; i < minLen; i++) {
    if (left.stableParts[i]! < right.stableParts[i]!) return -1;
    if (left.stableParts[i]! > right.stableParts[i]!) return 1;
  }
  return left.stableParts.length - right.stableParts.length;
}

function nativeDevinTieBreak(
  instanceId: ProviderInstanceId,
  environmentId?: EnvironmentId,
): DevinTieBreak {
  return {
    isNative: true,
    stableParts:
      environmentId === undefined
        ? [String(instanceId)]
        : [String(environmentId), String(instanceId)],
  };
}

function sourceDevinTieBreak(
  source: Pick<UsageLimitSourceSnapshot, "id">,
  account: Pick<UsageLimitSourceSnapshot["accounts"][number], "id" | "workspaceId">,
  environmentId?: EnvironmentId,
): DevinTieBreak {
  const base = [String(source.id), account.id, account.workspaceId ?? ""];
  return {
    isNative: false,
    stableParts: environmentId === undefined ? base : [String(environmentId), ...base],
  };
}

interface DatedDevinCandidate<T> {
  readonly value: T;
  readonly checkedAtMs: number;
  readonly tieBreak: DevinTieBreak;
}

function pickFresherDevinCandidate<T>(
  previous: DatedDevinCandidate<T> | null,
  next: DatedDevinCandidate<T> | null,
): DatedDevinCandidate<T> | null {
  if (next === null) return previous;
  if (previous === null) return next;
  if (next.checkedAtMs !== previous.checkedAtMs) {
    return next.checkedAtMs > previous.checkedAtMs ? next : previous;
  }
  return compareDevinTieBreak(next.tieBreak, previous.tieBreak) < 0 ? next : previous;
}

function resolveEvaluationTimeMs(now: number | undefined): number {
  return now !== undefined && Number.isFinite(now)
    ? now
    : DateTime.toEpochMillis(DateTime.nowUnsafe());
}

function isOperationalFailureWindow(
  window: Pick<ServerProviderUsageWindow, "id">,
  usageProviderKind: UsageProviderKind | null,
): boolean {
  return usageProviderKind === "devin" && window.id === DEVIN_RATE_LIMIT_WINDOW_ID;
}

function isOperationalFailureActive(
  window: ServerProviderUsageWindow,
  evaluationMs: number,
): boolean {
  if (!(window.usedPercent >= 100)) return false;
  const resetsAt = resetMillis(window);
  return resetsAt === null || resetsAt > evaluationMs;
}

function sortUsageWindows(
  windows: Iterable<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  return [...windows].sort(
    (left, right) =>
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id),
  );
}

function combineActiveOperationalFailures(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  evaluationMs: number,
  usageProviderKind: UsageProviderKind | null,
): ServerProviderUsageWindow | undefined {
  const active = windows.filter(
    (window) =>
      isOperationalFailureWindow(window, usageProviderKind) &&
      isOperationalFailureActive(window, evaluationMs),
  );
  if (active.length === 0) return undefined;

  let latest = active[0]!;
  let latestResetMs = resetMillis(latest);
  let appliesToWholeInstance = false;
  const modelIds = new Set<string>();

  for (const entry of active) {
    const entryResetMs = resetMillis(entry);
    if (entryResetMs !== null && (latestResetMs === null || entryResetMs > latestResetMs)) {
      latest = entry;
      latestResetMs = entryResetMs;
    } else if (
      entryResetMs === latestResetMs &&
      (entry.label < latest.label ||
        (entry.label === latest.label && (entry.resetsAt ?? "") < (latest.resetsAt ?? "")))
    ) {
      latest = entry;
    }
    if (entry.modelIds === undefined || entry.modelIds.length === 0) {
      appliesToWholeInstance = true;
      continue;
    }
    for (const rawModelId of entry.modelIds) {
      const modelId = rawModelId.trim();
      if (modelId.length === 0) {
        appliesToWholeInstance = true;
      } else {
        modelIds.add(modelId);
      }
    }
  }

  const scopedModelIds =
    !appliesToWholeInstance && modelIds.size > 0 ? [...modelIds].sort() : undefined;

  return {
    id: DEVIN_RATE_LIMIT_WINDOW_ID,
    kind: "session",
    label: latest.label,
    usedPercent: Math.max(...active.map((entry) => entry.usedPercent)),
    ...(latest.resetsAt === undefined ? {} : { resetsAt: latest.resetsAt }),
    ...(scopedModelIds === undefined ? {} : { modelIds: scopedModelIds }),
  };
}

function pruneExpiredOperationalFailures(
  limits: ServerProviderUsageLimits,
  evaluationMs: number,
  usageProviderKind: UsageProviderKind | null,
): ServerProviderUsageLimits {
  if (!limits.windows.some((window) => isOperationalFailureWindow(window, usageProviderKind))) {
    return limits;
  }
  const planWindows = limits.windows.filter(
    (window) => !isOperationalFailureWindow(window, usageProviderKind),
  );
  const mergedFailure = combineActiveOperationalFailures(
    limits.windows,
    evaluationMs,
    usageProviderKind,
  );
  const nextWindows =
    mergedFailure === undefined ? planWindows : sortUsageWindows([...planWindows, mergedFailure]);
  if (
    nextWindows.length === limits.windows.length &&
    nextWindows.every((window, index) => window === limits.windows[index])
  ) {
    return limits;
  }
  return { ...limits, windows: nextWindows };
}

function mergeDuplicateUsageLimits(
  previous: ServerProviderUsageLimits,
  next: ServerProviderUsageLimits,
  evaluationMs: number,
  usageProviderKind: UsageProviderKind | null,
  tieBreak?: {
    readonly previous: DevinTieBreak;
    readonly next: DevinTieBreak;
  },
): {
  readonly winnerIsNext: boolean;
  readonly limits: ServerProviderUsageLimits;
} {
  const prevCheckedAt = checkedAtMillis(previous.checkedAt);
  const nextCheckedAt = checkedAtMillis(next.checkedAt);

  const prevUsable = limitsNotice(previous) === null;
  const nextUsable = limitsNotice(next) === null;
  const prevHasUsablePlan =
    prevUsable &&
    previous.windows.some((window) => !isOperationalFailureWindow(window, usageProviderKind));
  const nextHasUsablePlan =
    nextUsable &&
    next.windows.some((window) => !isOperationalFailureWindow(window, usageProviderKind));

  let winnerIsNext: boolean;
  if (nextHasUsablePlan !== prevHasUsablePlan) {
    winnerIsNext = nextHasUsablePlan;
  } else if (nextUsable !== prevUsable) {
    winnerIsNext = nextUsable;
  } else if (nextCheckedAt !== prevCheckedAt) {
    winnerIsNext = nextCheckedAt > prevCheckedAt;
  } else if (usageProviderKind === "devin" && tieBreak !== undefined) {
    winnerIsNext = compareDevinTieBreak(tieBreak.next, tieBreak.previous) < 0;
  } else {
    winnerIsNext = false;
  }
  const planWinner = winnerIsNext ? next : previous;

  const hasAnyOperationalFailure =
    previous.windows.some((window) => isOperationalFailureWindow(window, usageProviderKind)) ||
    next.windows.some((window) => isOperationalFailureWindow(window, usageProviderKind));
  if (!hasAnyOperationalFailure) {
    return { winnerIsNext, limits: planWinner };
  }

  const basePlanWindows = planWinner.windows.filter(
    (window) => !isOperationalFailureWindow(window, usageProviderKind),
  );
  const mergedFailure = combineActiveOperationalFailures(
    [...previous.windows, ...next.windows],
    evaluationMs,
    usageProviderKind,
  );
  const windows =
    mergedFailure === undefined
      ? basePlanWindows
      : sortUsageWindows([...basePlanWindows, mergedFailure]);
  if (mergedFailure !== undefined && planWinner.unavailable !== undefined) {
    const { unavailable: _dropped, ...withoutUnavailable } = planWinner;
    return { winnerIsNext, limits: { ...withoutUnavailable, windows } };
  }
  return { winnerIsNext, limits: { ...planWinner, windows } };
}

export interface LimitAccount {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly usageProviderKind?: UsageProviderKind | null;
  readonly displayName: string | null;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  readonly iconUrl: string | undefined;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly sourceLabel: string | null;
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  } | null;
  readonly limits: ServerProviderUsageLimits;
}

export interface DevinUsageLimitReadingVisibility {
  readonly state: UsageLimitReadingState;
  readonly hasReadableSibling: boolean;
  readonly suppressed: boolean;
}

export interface DevinUsageLimitReadingIdentity {
  readonly group: symbol;
  readonly publicKey: string;
}

export interface DevinUsageLimitVisibility {
  readonly nativeState: (
    environmentId: EnvironmentId,
    provider: ServerProvider,
  ) => DevinUsageLimitReadingVisibility | null;
  readonly sourceState: (
    environmentId: EnvironmentId,
    source: UsageLimitSourceSnapshot,
    account: UsageLimitSourceSnapshot["accounts"][number],
  ) => DevinUsageLimitReadingVisibility | null;
  readonly nativeIdentity: (
    environmentId: EnvironmentId,
    provider: ServerProvider,
  ) => DevinUsageLimitReadingIdentity | null;
  readonly sourceIdentity: (
    environmentId: EnvironmentId,
    source: UsageLimitSourceSnapshot,
    account: UsageLimitSourceSnapshot["accounts"][number],
  ) => DevinUsageLimitReadingIdentity | null;
}

/**
 * Classifies Devin readings across environments using the shared identity resolver so UI notice
 * collection suppresses pruned-only placeholders beside readable siblings without hiding real diagnostics.
 */
export function resolveDevinUsageLimitVisibility(
  presentations: LimitPresentations,
  now?: number,
): DevinUsageLimitVisibility {
  const evaluationMs = resolveEvaluationTimeMs(now);
  const resolveKey = accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.providers ?? [])
        .filter((provider) => provider.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );

  type Entry =
    | {
        readonly kind: "native";
        readonly environmentId: EnvironmentId;
        readonly provider: ServerProvider;
        readonly publicKey: string;
        readonly state: UsageLimitReadingState;
        readonly checkedAtMs: number;
        readonly tieBreak: DevinTieBreak;
      }
    | {
        readonly kind: "source";
        readonly environmentId: EnvironmentId;
        readonly source: UsageLimitSourceSnapshot;
        readonly account: UsageLimitSourceSnapshot["accounts"][number];
        readonly publicKey: string;
        readonly state: UsageLimitReadingState;
        readonly checkedAtMs: number;
        readonly tieBreak: DevinTieBreak;
      };

  const groups = new Map<string, Entry[]>();
  const addEntry = (groupKey: string, entry: Entry) => {
    const list = groups.get(groupKey);
    if (list) list.push(entry);
    else groups.set(groupKey, [entry]);
  };

  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits) continue;
      const resolvedKind = usageLimitProviderKind(
        provider.driver,
        provider.usageLimits.windows,
        provider.instanceId,
        provider.usageProviderKind,
      );
      if (resolvedKind !== "devin") continue;
      const prunedLimits = pruneExpiredOperationalFailures(
        provider.usageLimits,
        evaluationMs,
        resolvedKind,
      );
      const state = classifyUsageLimitReading(provider.usageLimits, prunedLimits);
      const groupKey =
        resolveKey(nativeReport(provider)) ??
        nativeFallbackGroupKey(provider.driver, resolvedKind, environmentId, provider.instanceId);
      addEntry(groupKey, {
        kind: "native",
        environmentId,
        provider,
        publicKey: nativePoolPublicKey(environmentId, provider.instanceId),
        state,
        checkedAtMs: checkedAtMillis(prunedLimits.checkedAt),
        tieBreak: nativeDevinTieBreak(provider.instanceId, environmentId),
      });
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        const resolvedKind = usageLimitProviderKind(
          account.driver,
          account.usageLimits.windows,
          undefined,
          account.usageProviderKind,
        );
        if (resolvedKind !== "devin") continue;
        const prunedLimits = pruneExpiredOperationalFailures(
          account.usageLimits,
          evaluationMs,
          resolvedKind,
        );
        const state = classifyUsageLimitReading(account.usageLimits, prunedLimits);
        const resolvedIdentity = resolveKey(account);
        const groupKey =
          resolvedIdentity ??
          sourceFallbackGroupKey(account.driver, resolvedKind, environmentId, source, account);
        addEntry(groupKey, {
          kind: "source",
          environmentId,
          source,
          account,
          publicKey: sourcePoolPublicKey(
            resolvedKind,
            resolvedIdentity,
            environmentId,
            source,
            account,
          ),
          state,
          checkedAtMs: checkedAtMillis(prunedLimits.checkedAt),
          tieBreak: sourceDevinTieBreak(source, account, environmentId),
        });
      }
    }
  }

  const nativeStates = new Map<
    EnvironmentId,
    Map<ServerProvider, DevinUsageLimitReadingVisibility>
  >();
  const sourceStates = new Map<
    EnvironmentId,
    Map<
      UsageLimitSourceSnapshot,
      Map<UsageLimitSourceSnapshot["accounts"][number], DevinUsageLimitReadingVisibility>
    >
  >();
  const nativeIdentities = new Map<
    EnvironmentId,
    Map<ServerProvider, DevinUsageLimitReadingIdentity>
  >();
  const sourceIdentities = new Map<
    EnvironmentId,
    Map<
      UsageLimitSourceSnapshot,
      Map<UsageLimitSourceSnapshot["accounts"][number], DevinUsageLimitReadingIdentity>
    >
  >();

  for (const entries of groups.values()) {
    const group = Symbol("devin-group");
    const hasReadableSibling = entries.some((entry) => entry.state === "readable");
    let fallbackWinner: Entry | null = null;
    if (!hasReadableSibling) {
      const pruned = entries.filter((entry) => entry.state === "prunedEmpty");
      const prunedNatives = pruned.filter((entry) => entry.kind === "native");
      const pool = prunedNatives.length > 0 ? prunedNatives : pruned;
      let best: DatedDevinCandidate<Entry> | null = null;
      for (const candidate of pool) {
        best = pickFresherDevinCandidate(best, {
          value: candidate,
          checkedAtMs: candidate.checkedAtMs,
          tieBreak: candidate.tieBreak,
        });
      }
      fallbackWinner = best?.value ?? null;
    }

    for (const entry of entries) {
      const visibility: DevinUsageLimitReadingVisibility = {
        state: entry.state,
        hasReadableSibling,
        suppressed:
          entry.state === "prunedEmpty" && (hasReadableSibling || entry !== fallbackWinner),
      };
      const identity: DevinUsageLimitReadingIdentity = {
        group,
        publicKey: entry.publicKey,
      };
      if (entry.kind === "native") {
        let byProvider = nativeStates.get(entry.environmentId);
        if (!byProvider) {
          byProvider = new Map();
          nativeStates.set(entry.environmentId, byProvider);
        }
        byProvider.set(entry.provider, visibility);
        let idByProvider = nativeIdentities.get(entry.environmentId);
        if (!idByProvider) {
          idByProvider = new Map();
          nativeIdentities.set(entry.environmentId, idByProvider);
        }
        idByProvider.set(entry.provider, identity);
      } else {
        let bySource = sourceStates.get(entry.environmentId);
        if (!bySource) {
          bySource = new Map();
          sourceStates.set(entry.environmentId, bySource);
        }
        let byAccount = bySource.get(entry.source);
        if (!byAccount) {
          byAccount = new Map();
          bySource.set(entry.source, byAccount);
        }
        byAccount.set(entry.account, visibility);
        let idBySource = sourceIdentities.get(entry.environmentId);
        if (!idBySource) {
          idBySource = new Map();
          sourceIdentities.set(entry.environmentId, idBySource);
        }
        let idByAccount = idBySource.get(entry.source);
        if (!idByAccount) {
          idByAccount = new Map();
          idBySource.set(entry.source, idByAccount);
        }
        idByAccount.set(entry.account, identity);
      }
    }
  }

  return {
    nativeState: (environmentId, provider) =>
      nativeStates.get(environmentId)?.get(provider) ?? null,
    sourceState: (environmentId, source, account) =>
      sourceStates.get(environmentId)?.get(source)?.get(account) ?? null,
    nativeIdentity: (environmentId, provider) =>
      nativeIdentities.get(environmentId)?.get(provider) ?? null,
    sourceIdentity: (environmentId, source, account) =>
      sourceIdentities.get(environmentId)?.get(source)?.get(account) ?? null,
  };
}

function attachActiveOperationalFailure(
  limits: ServerProviderUsageLimits,
  mergedActiveStop: ServerProviderUsageWindow | undefined,
  usageProviderKind: UsageProviderKind | null,
): ServerProviderUsageLimits {
  const planWindows = limits.windows.filter(
    (window) => !isOperationalFailureWindow(window, usageProviderKind),
  );
  const windows =
    mergedActiveStop === undefined
      ? planWindows
      : sortUsageWindows([...planWindows, mergedActiveStop]);
  if (
    windows.length === limits.windows.length &&
    windows.every((window, index) => window === limits.windows[index])
  ) {
    return limits;
  }
  return { ...limits, windows };
}

interface DevinNativeRecord {
  readonly kind: "native";
  readonly environmentId: EnvironmentId | undefined;
  readonly environmentLabel: string | undefined;
  readonly provider: ServerProvider;
  readonly resolvedKind: UsageProviderKind | null;
  readonly rawLimits: ServerProviderUsageLimits;
  readonly prunedLimits: ServerProviderUsageLimits;
  readonly state: UsageLimitReadingState;
  readonly activeStop: ServerProviderUsageWindow | undefined;
  readonly tieBreak: DevinTieBreak;
}

interface DevinSourceRecord {
  readonly kind: "source";
  readonly environmentId: EnvironmentId | undefined;
  readonly source: UsageLimitSourceSnapshot;
  readonly sourceLabel: string;
  readonly account: UsageLimitSourceSnapshot["accounts"][number];
  readonly resolvedKind: UsageProviderKind | null;
  readonly resolvedIdentity: string | null;
  readonly rawLimits: ServerProviderUsageLimits;
  readonly prunedLimits: ServerProviderUsageLimits;
  readonly state: UsageLimitReadingState;
  readonly activeStop: ServerProviderUsageWindow | undefined;
  readonly tieBreak: DevinTieBreak;
}

interface DevinGroupBucket {
  readonly readableNatives: DevinNativeRecord[];
  readonly prunedEmptyNatives: DevinNativeRecord[];
  readonly diagnosticNatives: DevinNativeRecord[];
  readonly readableSources: DevinSourceRecord[];
  readonly prunedEmptySources: DevinSourceRecord[];
  readonly diagnosticSources: DevinSourceRecord[];
}

function createDevinGroupBucket(): DevinGroupBucket {
  return {
    readableNatives: [],
    prunedEmptyNatives: [],
    diagnosticNatives: [],
    readableSources: [],
    prunedEmptySources: [],
    diagnosticSources: [],
  };
}

function addDevinNativeRecord(group: DevinGroupBucket, record: DevinNativeRecord): void {
  if (record.state === "readable") group.readableNatives.push(record);
  else if (record.state === "prunedEmpty") group.prunedEmptyNatives.push(record);
  else group.diagnosticNatives.push(record);
}

function addDevinSourceRecord(group: DevinGroupBucket, record: DevinSourceRecord): void {
  if (record.state === "readable") group.readableSources.push(record);
  else if (record.state === "prunedEmpty") group.prunedEmptySources.push(record);
  else group.diagnosticSources.push(record);
}

function collectGroupActiveStop(
  group: DevinGroupBucket,
  evaluationMs: number,
): ServerProviderUsageWindow | undefined {
  const activeStops: ServerProviderUsageWindow[] = [];
  for (const record of [
    ...group.readableNatives,
    ...group.readableSources,
    ...group.diagnosticNatives,
    ...group.diagnosticSources,
  ]) {
    if (record.activeStop !== undefined) {
      activeStops.push(record.activeStop);
    }
  }
  return combineActiveOperationalFailures(activeStops, evaluationMs, "devin");
}

type DevinRedeemTarget =
  | { readonly kind: "native"; readonly record: DevinNativeRecord }
  | {
      readonly kind: "hub";
      readonly record: DevinSourceRecord;
      readonly creditId: string;
    };

interface DevinConsolidatedSelection {
  readonly winningNative: DevinNativeRecord | null;
  readonly nativeFallback: DevinNativeRecord | null;
  readonly winningSource: DevinSourceRecord | null;
  readonly driver: ServerProvider["driver"];
  readonly resolvedKind: UsageProviderKind | null;
  readonly displayName: string | undefined;
  readonly accentColor: string | undefined;
  readonly iconUrl: string | undefined;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly hasHubEmail: boolean;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly redeemTarget: DevinRedeemTarget | null;
  readonly limits: ServerProviderUsageLimits;
}

function consolidateDevinSelection(
  routingNatives: readonly DevinNativeRecord[],
  routingSources: readonly DevinSourceRecord[],
  metaNatives: readonly DevinNativeRecord[],
  metaSources: readonly DevinSourceRecord[],
  mergedActiveStop: ServerProviderUsageWindow | undefined,
  evaluationMs: number,
  activeStopOnlyDiagnostic: boolean,
): DevinConsolidatedSelection {
  let winningNative: DevinNativeRecord | null = null;
  let winningSource: DevinSourceRecord | null = null;
  let combinedLimits: ServerProviderUsageLimits;

  if (activeStopOnlyDiagnostic) {
    if (routingNatives.length > 0) {
      let best: DatedDevinCandidate<DevinNativeRecord> | null = null;
      for (const record of routingNatives) {
        best = pickFresherDevinCandidate(best, {
          value: record,
          checkedAtMs: checkedAtMillis(record.rawLimits.checkedAt),
          tieBreak: record.tieBreak,
        });
      }
      winningNative = best!.value;
      const { unavailable: _dropped, ...withoutUnavailable } = winningNative.rawLimits;
      combinedLimits = {
        ...withoutUnavailable,
        windows: mergedActiveStop ? [mergedActiveStop] : [],
      };
    } else {
      let best: DatedDevinCandidate<DevinSourceRecord> | null = null;
      for (const record of routingSources) {
        best = pickFresherDevinCandidate(best, {
          value: record,
          checkedAtMs: checkedAtMillis(record.rawLimits.checkedAt),
          tieBreak: record.tieBreak,
        });
      }
      winningSource = best!.value;
      const { unavailable: _dropped, ...withoutUnavailable } = winningSource.rawLimits;
      combinedLimits = {
        ...withoutUnavailable,
        windows: mergedActiveStop ? [mergedActiveStop] : [],
      };
    }
  } else if (routingNatives.length > 0) {
    winningNative = routingNatives[0]!;
    combinedLimits = winningNative.prunedLimits;
    let combinedTieBreak = winningNative.tieBreak;
    for (const record of routingNatives.slice(1)) {
      const merged = mergeDuplicateUsageLimits(
        combinedLimits,
        record.prunedLimits,
        evaluationMs,
        record.resolvedKind ?? winningNative.resolvedKind,
        { previous: combinedTieBreak, next: record.tieBreak },
      );
      if (merged.winnerIsNext) {
        winningNative = record;
        combinedTieBreak = record.tieBreak;
      }
      combinedLimits = merged.limits;
    }
    for (const record of routingSources) {
      const merged = mergeDuplicateUsageLimits(
        combinedLimits,
        record.prunedLimits,
        evaluationMs,
        record.resolvedKind ?? winningNative.resolvedKind,
        { previous: combinedTieBreak, next: record.tieBreak },
      );
      if (merged.winnerIsNext) {
        combinedTieBreak = record.tieBreak;
      }
      combinedLimits = merged.limits;
    }
    if (mergedActiveStop !== undefined) {
      combinedLimits = attachActiveOperationalFailure(combinedLimits, mergedActiveStop, "devin");
    }
  } else {
    winningSource = routingSources[0]!;
    combinedLimits = winningSource.prunedLimits;
    let combinedTieBreak = winningSource.tieBreak;
    for (const record of routingSources.slice(1)) {
      const merged = mergeDuplicateUsageLimits(
        combinedLimits,
        record.prunedLimits,
        evaluationMs,
        record.resolvedKind ?? winningSource.resolvedKind,
        { previous: combinedTieBreak, next: record.tieBreak },
      );
      if (merged.winnerIsNext) {
        winningSource = record;
        combinedTieBreak = record.tieBreak;
      }
      combinedLimits = merged.limits;
    }
    if (mergedActiveStop !== undefined) {
      combinedLimits = attachActiveOperationalFailure(combinedLimits, mergedActiveStop, "devin");
    }
  }

  let planCandidate: DatedDevinCandidate<string> | null = null;
  let emailCandidate: DatedDevinCandidate<string> | null = null;
  let creditBalanceCandidate: DatedDevinCandidate<
    NonNullable<ServerProviderUsageLimits["resetCredits"]>
  > | null = null;
  let latestHubCreditCandidate: DatedDevinCandidate<DevinSourceRecord> | null = null;
  let nativeCreditCandidate: DatedDevinCandidate<DevinNativeRecord> | null = null;
  let nativeFallbackCandidate: DatedDevinCandidate<DevinNativeRecord> | null = null;
  let aliasDisplayNameCandidate: DatedDevinCandidate<string> | null = null;
  let aliasAccentCandidate: DatedDevinCandidate<string> | null = null;
  let aliasIconCandidate: DatedDevinCandidate<string> | null = null;

  for (const record of metaNatives) {
    const checkedAtMs = checkedAtMillis(record.rawLimits.checkedAt);
    if (record.rawLimits.unavailable === undefined) {
      nativeFallbackCandidate = pickFresherDevinCandidate(nativeFallbackCandidate, {
        value: record,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
    }
    const plan = nonEmptyText(record.provider.auth.label);
    if (plan !== undefined) {
      planCandidate = pickFresherDevinCandidate(planCandidate, {
        value: plan,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
    }
    const email = nonEmptyText(record.provider.auth.email);
    if (email !== undefined) {
      emailCandidate = pickFresherDevinCandidate(emailCandidate, {
        value: email,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
    }
    const displayName = nonBlankTrimmed(record.provider.displayName);
    if (displayName !== undefined) {
      aliasDisplayNameCandidate = pickFresherDevinCandidate(aliasDisplayNameCandidate, {
        value: displayName,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
    }
    const accentColor = nonEmptyText(record.provider.accentColor);
    if (accentColor !== undefined) {
      aliasAccentCandidate = pickFresherDevinCandidate(aliasAccentCandidate, {
        value: accentColor,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
    }
    const iconUrl = nonEmptyText(record.provider.iconUrl);
    if (iconUrl !== undefined) {
      aliasIconCandidate = pickFresherDevinCandidate(aliasIconCandidate, {
        value: iconUrl,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
    }
    if (record.rawLimits.unavailable === undefined && record.prunedLimits.resetCredits) {
      creditBalanceCandidate = pickFresherDevinCandidate(creditBalanceCandidate, {
        value: record.prunedLimits.resetCredits,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
      nativeCreditCandidate = pickFresherDevinCandidate(nativeCreditCandidate, {
        value: record,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
    }
  }

  let hasHubEmail = false;
  for (const record of metaSources) {
    const checkedAtMs = checkedAtMillis(record.rawLimits.checkedAt);
    const plan = nonEmptyText(record.account.plan);
    if (plan !== undefined) {
      planCandidate = pickFresherDevinCandidate(planCandidate, {
        value: plan,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
    }
    const email = nonEmptyText(record.account.email);
    if (email !== undefined) {
      hasHubEmail = true;
      emailCandidate = pickFresherDevinCandidate(emailCandidate, {
        value: email,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
    }
    if (record.rawLimits.unavailable === undefined && record.prunedLimits.resetCredits) {
      creditBalanceCandidate = pickFresherDevinCandidate(creditBalanceCandidate, {
        value: record.prunedLimits.resetCredits,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
      latestHubCreditCandidate = pickFresherDevinCandidate(latestHubCreditCandidate, {
        value: record,
        checkedAtMs,
        tieBreak: record.tieBreak,
      });
    }
  }

  const nativeFallback = winningNative ?? nativeFallbackCandidate?.value ?? null;
  const eligibleNativeRedeem =
    (winningNative !== null && winningNative.rawLimits.unavailable === undefined
      ? winningNative
      : null) ??
    nativeFallbackCandidate?.value ??
    null;
  const shownCredits = creditBalanceCandidate?.value;
  const latestHubRecord = latestHubCreditCandidate?.value ?? null;
  const latestHubCreditId =
    shownCredits && shownCredits.availableCount > 0 && latestHubRecord
      ? redeemableHubCreditId(latestHubRecord.prunedLimits.resetCredits)
      : undefined;

  let redeemTarget: DevinRedeemTarget | null = null;
  if (latestHubCreditId !== undefined && latestHubRecord !== null) {
    redeemTarget = { kind: "hub", record: latestHubRecord, creditId: latestHubCreditId };
  } else if (nativeCreditCandidate !== null) {
    redeemTarget = { kind: "native", record: nativeCreditCandidate.value };
  } else if (eligibleNativeRedeem !== null) {
    redeemTarget = { kind: "native", record: eligibleNativeRedeem };
  }

  const limits = (() => {
    if (shownCredits) {
      return { ...combinedLimits, resetCredits: shownCredits };
    }
    if (combinedLimits.resetCredits === undefined) {
      return combinedLimits;
    }
    const { resetCredits: _dropped, ...withoutCredits } = combinedLimits;
    return withoutCredits;
  })();

  const envMap = new Map<EnvironmentId, string>();
  if (nativeFallback !== null) {
    for (const record of routingNatives) {
      if (record.environmentId !== undefined && !envMap.has(record.environmentId)) {
        envMap.set(record.environmentId, record.environmentLabel ?? "");
      }
    }
    for (const record of metaNatives) {
      if (
        record.rawLimits.unavailable === undefined &&
        record.environmentId !== undefined &&
        !envMap.has(record.environmentId)
      ) {
        envMap.set(record.environmentId, record.environmentLabel ?? "");
      }
    }
  }
  const environments = [...envMap.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([environmentId, label]) => ({ environmentId, label }));

  const resolvedKind =
    winningNative?.resolvedKind ??
    winningSource?.resolvedKind ??
    routingNatives.find((entry) => entry.resolvedKind !== null)?.resolvedKind ??
    routingSources.find((entry) => entry.resolvedKind !== null)?.resolvedKind ??
    null;

  return {
    winningNative,
    nativeFallback,
    winningSource,
    driver: nativeFallback ? nativeFallback.provider.driver : winningSource!.account.driver,
    resolvedKind,
    displayName:
      nativeFallback !== null
        ? (nonBlankTrimmed(nativeFallback.provider.displayName) ?? aliasDisplayNameCandidate?.value)
        : undefined,
    accentColor:
      nativeFallback !== null
        ? (nonEmptyText(nativeFallback.provider.accentColor) ?? aliasAccentCandidate?.value)
        : undefined,
    iconUrl:
      nativeFallback !== null
        ? (nonEmptyText(nativeFallback.provider.iconUrl) ?? aliasIconCandidate?.value)
        : undefined,
    email: emailCandidate?.value,
    plan: planCandidate?.value,
    hasHubEmail,
    environments,
    redeemTarget,
    limits,
  };
}

function selectDevinPoolAccount(
  group: DevinGroupBucket,
  evaluationMs: number,
): LimitAccount | null {
  const mergedActiveStop = collectGroupActiveStop(group, evaluationMs);
  const hasReadable = group.readableNatives.length > 0 || group.readableSources.length > 0;
  let selection: DevinConsolidatedSelection | null = null;
  if (hasReadable) {
    selection = consolidateDevinSelection(
      group.readableNatives,
      group.readableSources,
      [...group.readableNatives, ...group.prunedEmptyNatives],
      [...group.readableSources, ...group.prunedEmptySources],
      mergedActiveStop,
      evaluationMs,
      false,
    );
  } else if (mergedActiveStop !== undefined) {
    const activeDiagNatives = group.diagnosticNatives.filter((r) => r.activeStop !== undefined);
    const activeDiagSources = group.diagnosticSources.filter((r) => r.activeStop !== undefined);
    if (activeDiagNatives.length > 0 || activeDiagSources.length > 0) {
      selection = consolidateDevinSelection(
        activeDiagNatives,
        activeDiagSources,
        [...group.prunedEmptyNatives, ...activeDiagNatives],
        [...group.prunedEmptySources, ...activeDiagSources],
        mergedActiveStop,
        evaluationMs,
        true,
      );
    }
  }
  if (selection === null) return null;

  const { winningNative, nativeFallback, winningSource, driver } = selection;
  const poolNative = winningNative ?? nativeFallback;
  const key =
    poolNative !== null
      ? nativePoolPublicKey(poolNative.environmentId!, poolNative.provider.instanceId)
      : sourcePoolPublicKey(
          selection.resolvedKind,
          winningSource!.resolvedIdentity,
          winningSource!.environmentId!,
          winningSource!.source,
          winningSource!.account,
        );
  const rawDisplayName =
    poolNative !== null
      ? (selection.displayName ?? null)
      : selection.email !== undefined
        ? null
        : hubAccountName(winningSource!.account);
  const displayName =
    selection.hasHubEmail &&
    rawDisplayName?.toLowerCase() === PROVIDER_DISPLAY_NAMES[driver]?.toLowerCase()
      ? null
      : rawDisplayName;

  const redeem =
    selection.redeemTarget === null
      ? null
      : selection.redeemTarget.kind === "hub"
        ? {
            environmentId: selection.redeemTarget.record.environmentId!,
            input: {
              sourceId: selection.redeemTarget.record.source.id,
              accountId: selection.redeemTarget.record.account.id,
              creditId: selection.redeemTarget.creditId,
            },
          }
        : {
            environmentId: selection.redeemTarget.record.environmentId!,
            input: { instanceId: selection.redeemTarget.record.provider.instanceId },
          };

  return {
    key,
    driver,
    usageProviderKind: selection.resolvedKind,
    displayName,
    email: selection.email,
    plan: selection.plan,
    accentColor: selection.accentColor,
    iconUrl: selection.iconUrl,
    environments: selection.environments,
    sourceLabel: poolNative !== null ? null : winningSource!.sourceLabel,
    redeem,
    limits: selection.limits,
  };
}

function formatDevinReportSelection(
  selection: DevinConsolidatedSelection,
): UsageLimitsReport["accounts"][number] {
  const { winningNative, winningSource } = selection;
  if (winningNative !== null) {
    const provider = winningNative.provider;
    const resetCreditInput: ProviderConsumeResetCreditInput =
      selection.redeemTarget?.kind === "hub"
        ? {
            sourceId: selection.redeemTarget.record.source.id,
            accountId: selection.redeemTarget.record.account.id,
            creditId: selection.redeemTarget.creditId,
          }
        : {
            instanceId:
              selection.redeemTarget?.kind === "native"
                ? selection.redeemTarget.record.provider.instanceId
                : provider.instanceId,
          };
    return {
      id: provider.instanceId,
      driver: provider.driver,
      ...(selection.resolvedKind ? { usageProviderKind: selection.resolvedKind } : {}),
      label: `${selection.displayName ?? String(provider.driver)} [${provider.instanceId}]`,
      ...(selection.plan !== undefined ? { plan: selection.plan } : {}),
      instanceId: provider.instanceId,
      resetCreditInput,
      ...(selection.displayName !== undefined ? { displayName: selection.displayName } : {}),
      ...(selection.accentColor !== undefined ? { accentColor: selection.accentColor } : {}),
      ...(selection.email !== undefined ? { email: selection.email } : {}),
      limits: selection.limits,
    };
  }

  const source = winningSource!.source;
  const account = winningSource!.account;
  const resetCreditInput: ProviderConsumeResetCreditInput | undefined =
    selection.redeemTarget?.kind === "hub"
      ? {
          sourceId: selection.redeemTarget.record.source.id,
          accountId: selection.redeemTarget.record.account.id,
          creditId: selection.redeemTarget.creditId,
        }
      : selection.redeemTarget?.kind === "native"
        ? { instanceId: selection.redeemTarget.record.provider.instanceId }
        : undefined;
  return {
    id: sourceReportAccountPublicId(source.id, account),
    driver: account.driver,
    ...(selection.resolvedKind ? { usageProviderKind: selection.resolvedKind } : {}),
    label: `${source.label} · ${hubAccountName(account)}`,
    sourceLabel: "CLI Proxy",
    ...(resetCreditInput !== undefined ? { resetCreditInput } : {}),
    ...(selection.displayName !== undefined ? { displayName: selection.displayName } : {}),
    ...(selection.accentColor !== undefined ? { accentColor: selection.accentColor } : {}),
    ...(selection.plan !== undefined ? { plan: selection.plan } : {}),
    ...(selection.email !== undefined ? { email: selection.email } : {}),
    limits: selection.limits,
  };
}

export function collectLimitAccounts(
  presentations: LimitPresentations,
  now?: number,
): readonly LimitAccount[] {
  interface NonDevinCreditCandidate {
    readonly resetCredits: NonNullable<ServerProviderUsageLimits["resetCredits"]>;
    readonly redeem: LimitAccount["redeem"];
  }
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, DatedDevinCandidate<NonDevinCreditCandidate>>();
  const nativeCreditSources = new Map<string, DatedDevinCandidate<NonDevinCreditCandidate>>();
  const hubCreditSources = new Map<string, DatedDevinCandidate<NonDevinCreditCandidate>>();
  const nativeReadableRedeemFallbacks = new Map<
    string,
    DatedDevinCandidate<LimitAccount["redeem"]>
  >();
  const planSources = new Map<string, LimitAccount>();
  const devinGroups = new Map<string, DevinGroupBucket>();
  const slotOrder: Array<
    | { readonly kind: "nonDevin"; readonly key: string }
    | { readonly kind: "devin"; readonly key: string }
  > = [];
  const seenNonDevinSlots = new Set<string>();
  const seenDevinSlots = new Set<string>();
  const evaluationMs = resolveEvaluationTimeMs(now);

  const getDevinGroup = (groupKey: string): DevinGroupBucket => {
    let group = devinGroups.get(groupKey);
    if (!group) {
      group = createDevinGroupBucket();
      devinGroups.set(groupKey, group);
    }
    return group;
  };
  const registerDevinSlot = (groupKey: string) => {
    if (!seenDevinSlots.has(groupKey)) {
      seenDevinSlots.add(groupKey);
      slotOrder.push({ kind: "devin", key: groupKey });
    }
  };
  const recordNonDevinCreditEvidence = (
    mergeKey: string,
    limits: ServerProviderUsageLimits,
    tieBreak: DevinTieBreak,
    redeem: LimitAccount["redeem"],
  ) => {
    if (limits.unavailable !== undefined || limits.resetCredits === undefined) return;
    const candidate: DatedDevinCandidate<NonDevinCreditCandidate> = {
      value: { resetCredits: limits.resetCredits, redeem },
      checkedAtMs: checkedAtMillis(limits.checkedAt),
      tieBreak,
    };
    creditSources.set(
      mergeKey,
      pickFresherDevinCandidate(creditSources.get(mergeKey) ?? null, candidate)!,
    );
    const sideMap = tieBreak.isNative ? nativeCreditSources : hubCreditSources;
    sideMap.set(mergeKey, pickFresherDevinCandidate(sideMap.get(mergeKey) ?? null, candidate)!);
  };

  const mergeNonDevin = (key: string, next: LimitAccount) => {
    const previous = accounts.get(key);
    const mergedKind = next.usageProviderKind ?? previous?.usageProviderKind ?? null;
    const nextCheckedAtMs = checkedAtMillis(next.limits.checkedAt);

    const nextPlan = nonEmptyText(next.plan);
    if (nextPlan !== undefined) {
      const previousPlan = planSources.get(key);
      if (!previousPlan || nextCheckedAtMs > checkedAtMillis(previousPlan.limits.checkedAt)) {
        planSources.set(key, next);
      }
    }

    if (!previous) {
      if (!seenNonDevinSlots.has(key)) {
        seenNonDevinSlots.add(key);
        slotOrder.push({ kind: "nonDevin", key });
      }
      accounts.set(key, {
        ...next,
        limits: pruneExpiredOperationalFailures(
          next.limits,
          evaluationMs,
          next.usageProviderKind ?? null,
        ),
      });
      return;
    }

    const mergedLimits = mergeDuplicateUsageLimits(
      previous.limits,
      next.limits,
      evaluationMs,
      mergedKind,
    );
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = mergedLimits.winnerIsNext ? next : previous;
    // A hub e-mail names the account better than the driver's default instance name.
    const hubEmail = [previous, next].some(
      (account) => account.environments.length === 0 && nonEmptyText(account.email) !== undefined,
    );
    const displayName = previous.displayName ?? next.displayName;
    accounts.set(key, {
      ...previous,
      usageProviderKind:
        winner.usageProviderKind ?? previous.usageProviderKind ?? next.usageProviderKind ?? null,
      displayName:
        hubEmail &&
        displayName?.toLowerCase() === PROVIDER_DISPLAY_NAMES[previous.driver]?.toLowerCase()
          ? null
          : displayName,
      email: previous.email ?? next.email,
      plan: planSources.get(key)?.plan ?? previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      iconUrl: previous.iconUrl ?? next.iconUrl,
      environments,
      sourceLabel: environments.length > 0 ? null : (previous.sourceLabel ?? next.sourceLabel),
      redeem: previous.redeem,
      limits: mergedLimits.limits,
    });
  };

  const resolveKey = accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.providers ?? [])
        .filter((provider) => provider.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );

  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits) continue;
      const resolvedKind = usageLimitProviderKind(
        provider.driver,
        provider.usageLimits.windows,
        provider.instanceId,
        provider.usageProviderKind,
      );
      const prunedLimits = pruneExpiredOperationalFailures(
        provider.usageLimits,
        evaluationMs,
        resolvedKind,
      );
      if (resolvedKind === "devin") {
        const state = classifyUsageLimitReading(provider.usageLimits, prunedLimits);
        const activeStop = combineActiveOperationalFailures(
          provider.usageLimits.windows,
          evaluationMs,
          resolvedKind,
        );
        const groupKey =
          resolveKey(nativeReport(provider)) ??
          nativeFallbackGroupKey(provider.driver, resolvedKind, environmentId, provider.instanceId);
        addDevinNativeRecord(getDevinGroup(groupKey), {
          kind: "native",
          environmentId,
          environmentLabel: label,
          provider,
          resolvedKind,
          rawLimits: provider.usageLimits,
          prunedLimits,
          state,
          activeStop,
          tieBreak: nativeDevinTieBreak(provider.instanceId, environmentId),
        });
        if (state === "readable" || activeStop !== undefined) {
          registerDevinSlot(groupKey);
        }
        continue;
      }
      const mergeKey =
        resolveKey(nativeReport(provider)) ??
        nativeFallbackGroupKey(provider.driver, resolvedKind, environmentId, provider.instanceId);
      const nativeRedeem = { environmentId, input: { instanceId: provider.instanceId } };
      recordNonDevinCreditEvidence(
        mergeKey,
        prunedLimits,
        nativeDevinTieBreak(provider.instanceId, environmentId),
        nativeRedeem,
      );
      if (limitsNotice(prunedLimits) !== null) continue;
      nativeReadableRedeemFallbacks.set(
        mergeKey,
        pickFresherDevinCandidate(nativeReadableRedeemFallbacks.get(mergeKey) ?? null, {
          value: nativeRedeem,
          checkedAtMs: checkedAtMillis(prunedLimits.checkedAt),
          tieBreak: nativeDevinTieBreak(provider.instanceId, environmentId),
        })!,
      );
      mergeNonDevin(mergeKey, {
        key: nativePoolPublicKey(environmentId, provider.instanceId),
        driver: provider.driver,
        usageProviderKind: resolvedKind,
        displayName: provider.displayName?.trim() || null,
        email: provider.auth.email,
        plan: provider.auth.label,
        accentColor: provider.accentColor,
        iconUrl: provider.iconUrl,
        environments: [{ environmentId, label }],
        sourceLabel: null,
        redeem: nativeRedeem,
        limits: prunedLimits,
      });
    }
  }

  const labelEnvironment = presentations.size > 1;
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${presentation.entry.target.label} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        const resolvedKind = usageLimitProviderKind(
          account.driver,
          account.usageLimits.windows,
          undefined,
          account.usageProviderKind,
        );
        const prunedLimits = pruneExpiredOperationalFailures(
          account.usageLimits,
          evaluationMs,
          resolvedKind,
        );
        const resolved = resolveKey(account);
        if (resolvedKind === "devin") {
          const state = classifyUsageLimitReading(account.usageLimits, prunedLimits);
          const activeStop = combineActiveOperationalFailures(
            account.usageLimits.windows,
            evaluationMs,
            resolvedKind,
          );
          const groupKey =
            resolved ??
            sourceFallbackGroupKey(account.driver, resolvedKind, environmentId, source, account);
          addDevinSourceRecord(getDevinGroup(groupKey), {
            kind: "source",
            environmentId,
            source,
            sourceLabel,
            account,
            resolvedKind,
            resolvedIdentity: resolved,
            rawLimits: account.usageLimits,
            prunedLimits,
            state,
            activeStop,
            tieBreak: sourceDevinTieBreak(source, account, environmentId),
          });
          if (state === "readable" || activeStop !== undefined) {
            registerDevinSlot(groupKey);
          }
          continue;
        }
        const mergeKey =
          resolved ??
          sourceFallbackGroupKey(account.driver, resolvedKind, environmentId, source, account);
        const hubCreditId = redeemableHubCreditId(prunedLimits.resetCredits);
        const hubRedeem =
          hubCreditId !== undefined
            ? {
                environmentId,
                input: {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: hubCreditId,
                },
              }
            : null;
        recordNonDevinCreditEvidence(
          mergeKey,
          prunedLimits,
          sourceDevinTieBreak(source, account, environmentId),
          hubRedeem,
        );
        if (limitsNotice(prunedLimits) !== null) continue;
        const key = sourcePoolPublicKey(resolvedKind, resolved, environmentId, source, account);
        mergeNonDevin(mergeKey, {
          key,
          driver: account.driver,
          usageProviderKind: resolvedKind,
          displayName: account.email ? null : hubAccountName(account),
          email: account.email,
          plan: account.plan,
          accentColor: undefined,
          iconUrl: undefined,
          environments: [],
          sourceLabel,
          redeem: hubRedeem,
          limits: prunedLimits,
        });
      }
    }
  }

  const result: LimitAccount[] = [];
  for (const slot of slotOrder) {
    if (slot.kind === "nonDevin") {
      const account = accounts.get(slot.key);
      if (!account) continue;
      const shownCredits = creditSources.get(slot.key)?.value.resetCredits;
      const latestHub = hubCreditSources.get(slot.key)?.value;
      const latestHubRedeem =
        shownCredits &&
        shownCredits.availableCount > 0 &&
        latestHub &&
        redeemableHubCreditId(latestHub.resetCredits) !== undefined
          ? latestHub.redeem
          : null;
      const nativeFallbackRedeem =
        nativeCreditSources.get(slot.key)?.value.redeem ??
        nativeReadableRedeemFallbacks.get(slot.key)?.value ??
        null;
      const nextLimits = (() => {
        if (shownCredits !== undefined) {
          return { ...account.limits, resetCredits: shownCredits };
        }
        if (account.limits.resetCredits === undefined) {
          return account.limits;
        }
        const { resetCredits: _dropped, ...withoutCredits } = account.limits;
        return withoutCredits;
      })();
      result.push({
        ...account,
        redeem: latestHubRedeem ?? nativeFallbackRedeem,
        limits: nextLimits,
      });
    } else {
      const group = devinGroups.get(slot.key);
      const account = group ? selectDevinPoolAccount(group, evaluationMs) : null;
      if (account) result.push(account);
    }
  }
  const rawKeyCounts = new Map<string, number>();
  for (const account of result) {
    rawKeyCounts.set(account.key, (rawKeyCounts.get(account.key) ?? 0) + 1);
  }
  const isQualifiableSourceCollision = (account: LimitAccount): boolean =>
    account.environments.length === 0 && (rawKeyCounts.get(account.key) ?? 0) > 1;
  if (!result.some(isQualifiableSourceCollision)) {
    return result;
  }
  const reservedKeys = new Set<string>();
  for (const account of result) {
    if (!isQualifiableSourceCollision(account)) {
      reservedKeys.add(account.key);
    }
  }
  return result.map((account) => {
    if (!isQualifiableSourceCollision(account)) {
      return account;
    }
    const kind = account.usageProviderKind ?? account.driver;
    let candidate = encodeTupleKey("public-source", account.driver, kind, account.key);
    if (reservedKeys.has(candidate)) {
      let attempt = 2;
      while (
        reservedKeys.has(
          (candidate = encodeTupleKey(
            "public-source",
            account.driver,
            kind,
            account.key,
            String(attempt),
          )),
        )
      ) {
        attempt += 1;
      }
    }
    reservedKeys.add(candidate);
    return { ...account, key: candidate };
  });
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
  readonly refillPercent: number;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly columns: ReadonlyArray<
    LimitPoolMember | { readonly account: LimitAccount; readonly window: null }
  >;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly pace: LimitPace | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    readonly restoresPercent: number;
  }>;
}

export interface LimitPool {
  readonly driver: ServerProvider["driver"];
  readonly usageProviderKind: UsageProviderKind | null;
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
}

function hasDuplicateCursorTotal(pool: LimitPool): boolean {
  if (pool.windows.length !== 2) return false;
  const total = pool.windows.find((window) => window.id === "totalPercentUsed");
  const auto = pool.windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.members.length === auto.members.length &&
    total.members.every(({ account, window }) =>
      account.limits.windows.some(
        (candidate) =>
          candidate.id === auto.id &&
          candidate.kind === auto.kind &&
          candidate.usedPercent === window.usedPercent &&
          candidate.resetsAt === window.resetsAt,
      ),
    )
  );
}

export function displayLimitWindows(pool: LimitPool) {
  if (pool.driver === "antigravity") {
    return [...pool.windows].sort(
      (left, right) =>
        Number(!left.id.startsWith("gemini-")) - Number(!right.id.startsWith("gemini-")) ||
        left.id
          .replace(/-(5h|weekly|quota)$/, "")
          .localeCompare(right.id.replace(/-(5h|weekly|quota)$/, "")) ||
        WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind],
    );
  }
  if (pool.driver !== "cursor") return pool.windows;
  const hasAuto = pool.windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = pool.windows.some((window) => window.id === "apiPercentUsed");
  const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotal(pool);
  return pool.windows
    .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function activeAccountWindows(
  account: LimitAccount,
  now: number,
  usageProviderKind: UsageProviderKind | null,
): ReadonlyArray<ServerProviderUsageWindow> {
  return account.limits.windows.filter(
    (window) =>
      !isOperationalFailureWindow(window, usageProviderKind) ||
      isOperationalFailureActive(window, now),
  );
}

export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitPool[] {
  const byPool = new Map<
    string,
    {
      readonly driver: ServerProvider["driver"];
      readonly usageProviderKind: UsageProviderKind | null;
      readonly members: LimitAccount[];
    }
  >();
  for (const account of accounts) {
    const resolvedKind = usageLimitProviderKind(
      account.driver,
      account.limits.windows,
      undefined,
      account.usageProviderKind,
    );
    const group = encodeTupleKey("pool", account.driver, resolvedKind ?? account.driver);
    const entry = byPool.get(group);
    if (entry) entry.members.push(account);
    else
      byPool.set(group, {
        driver: account.driver,
        usageProviderKind: resolvedKind,
        members: [account],
      });
  }
  return [...byPool.values()].map(({ driver, usageProviderKind, members }) => {
    const orderWindow = members
      .flatMap((account) => activeAccountWindows(account, now, usageProviderKind))
      .sort((left, right) => WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind])[0];
    const orderReset = (account: LimitAccount) => {
      const window = activeAccountWindows(account, now, usageProviderKind).find(
        (window) => orderWindow && poolKey(driver, window) === poolKey(driver, orderWindow),
      );
      return (
        (window ? resetMillis(poolMember(account, window, now).window) : null) ??
        Number.POSITIVE_INFINITY
      );
    };
    const sorted = [...members].sort(
      (left, right) =>
        orderReset(left) - orderReset(right) ||
        accountSortName(left).localeCompare(accountSortName(right)) ||
        left.key.localeCompare(right.key),
    );
    return {
      driver,
      usageProviderKind,
      accounts: sorted,
      windows: poolWindows(sorted, now, usageProviderKind),
    };
  });
}

function accountSortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};
// Claude's published plan multipliers describe the session allowance only.
const CLAUDE_SESSION_CAPACITY: Record<string, number> = { Pro: 1, Max: 5, Ultra: 20 };

function planCapacity(account: LimitAccount, kind: ServerProviderUsageWindow["kind"]) {
  if (!account.plan) return undefined;
  if (account.driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[account.plan];
  }
  if (account.driver === "claudeAgent" && kind === "session") {
    return CLAUDE_SESSION_CAPACITY[account.plan];
  }
  return undefined;
}

// Codex ids name slots, so pool by kind; other drivers' ids identify distinct allowances.
function poolKey(driver: ServerProvider["driver"], window: ServerProviderUsageWindow): string {
  return driver === "codex" ? window.kind : `${window.kind}:${window.id}`;
}

function poolMember(account: LimitAccount, reported: ServerProviderUsageWindow, now: number) {
  const spentWeekly =
    reported.kind === "session"
      ? account.limits.windows.find(
          (window) =>
            window.usedPercent >= 100 &&
            (account.driver === "claudeAgent"
              ? window.id === "seven_day"
              : account.driver === "codex" && window.kind === "weekly"),
        )
      : undefined;
  if (!spentWeekly) return { account, window: reported, refillPercent: reported.usedPercent };

  const weeklyReset = resetMillis(spentWeekly);
  const sessionReset = resetMillis(reported);
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  let resetsAt: string | undefined;
  let refillPercent = 0;
  // A stale or missing clock cannot tell us when blocked quota becomes usable.
  if (
    weeklyReset !== null &&
    sessionReset !== null &&
    weeklyReset > cutoff &&
    sessionReset > cutoff
  ) {
    if (sessionReset <= weeklyReset) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100;
    } else if (reported.usedPercent >= 100) {
      resetsAt = reported.resetsAt;
      refillPercent = 100;
    } else {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100 - Math.max(0, Math.min(100, reported.usedPercent));
    }
  }
  return {
    account,
    // Suppression is not session spending, so it has no session pace clock.
    window: { ...reported, usedPercent: 100, resetsAt, windowDurationMins: undefined },
    refillPercent,
  };
}

function poolWindows(
  accounts: readonly LimitAccount[],
  now: number,
  usageProviderKind: UsageProviderKind | null,
): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const reported of activeAccountWindows(account, now, usageProviderKind)) {
      const member = poolMember(account, reported, now);
      const { window } = member;
      const pooled = poolKey(account.driver, window);
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push(member);
      else byKey.set(key, [member]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    const id = members[0]!.account.driver === "codex" ? key : first.id;
    // One unknown plan makes the pool incomparable by plan, so every member then counts once.
    const capacities = members.map((m) => planCapacity(m.account, first.kind));
    const weights = capacities.every((capacity) => capacity !== undefined)
      ? capacities
      : members.map(() => 1);
    const weightOf = new Map(members.map((m, index) => [m, weights[index]!]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    const usedPercent =
      members.reduce((sum, m) => sum + m.window.usedPercent * weightOf.get(m)!, 0) / totalWeight;
    // Judge pace only for windows with reset clocks; others add spend without elapsed time.
    const timed = members.flatMap((m) => {
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: m.window.usedPercent, elapsed: share, weight: weightOf.get(m)! }];
    });
    const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
    const timedUsed = timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight;
    const meanElapsed =
      timed.length > 0
        ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight
        : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(
                  (member.refillPercent * weightOf.get(member)!) / totalWeight,
                ),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    return {
      id,
      kind: first.kind,
      label: first.label,
      members,
      columns: accounts.map(
        (account) => memberByAccount.get(account.key) ?? { account, window: null },
      ),
      usedPercent: Math.round(usedPercent),
      remainingPercent: Math.round(100 - usedPercent),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      resets,
    };
  });
  return pools.sort((left, right) => WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind]);
}

function limitsNotice(limits: ServerProviderUsageLimits): string | null {
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? "This account has no subscription limits.";
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? "Could not read limits.";
  }
  return limits.windows.length === 0 ? "No limits reported." : null;
}

export function remainingPercent(window: ServerProviderUsageWindow): number {
  return Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
}

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

// Bars show quota remaining, so even pace tracks time remaining.
export function paceRemainingPercent(
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export type LimitPace = "ahead" | "on" | "under";

export function paceOf(window: ServerProviderUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** One redeemable reset as clients offer it; `input` already names the chosen credit. */
export interface ResetCreditChoice {
  readonly key: string;
  readonly summary: string;
  readonly actionLabel: string;
  readonly confirmDescription: string;
  readonly availableCount: number;
  readonly input: ProviderConsumeResetCreditInput;
}

export type ResetCountdown =
  | { readonly kind: "now" }
  | { readonly kind: "momentarily" }
  | { readonly kind: "in"; readonly ms: number };

export function resetCountdown(
  window: ServerProviderUsageWindow,
  now: number,
): ResetCountdown | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return { kind: "now" };
  if (resetsAt - now < MINUTE) return { kind: "momentarily" };
  return { kind: "in", ms: resetsAt - now };
}

export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerProviderSlashCommand;

export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

function usageLimitCoverageKey(
  driver: ServerProvider["driver"],
  windows?: ReadonlyArray<Pick<ServerProviderUsageWindow, "id">> | null,
  instanceId?: ProviderInstanceId | null,
  usageProviderKind?: UsageProviderKind | null,
): string {
  const kind = usageLimitProviderKind(driver, windows, instanceId, usageProviderKind);
  return `${driver}:${kind ?? driver}`;
}

function usageLimitSourceCoverage(sources: UsageLimitSourceSnapshots): {
  readonly keys: ReadonlySet<string>;
  readonly unreadable: boolean;
} {
  const keys = new Set<string>();
  let unreadable = false;
  for (const source of sources) {
    if (source.error !== undefined && source.accounts.length === 0) {
      unreadable = true;
    }
    for (const account of source.accounts) {
      keys.add(
        usageLimitCoverageKey(
          account.driver,
          account.usageLimits.windows,
          undefined,
          account.usageProviderKind,
        ),
      );
    }
  }
  return { keys, unreadable };
}

function usageLimitCommandCoverage(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): {
  readonly keys: ReadonlySet<string>;
  readonly unreadable: boolean;
} {
  const sourceCoverage = usageLimitSourceCoverage(sources);
  const keys = new Set(sourceCoverage.keys);
  for (const provider of providersWithLimits(providers)) {
    keys.add(
      usageLimitCoverageKey(
        provider.driver,
        provider.usageLimits?.windows,
        provider.instanceId,
        provider.usageProviderKind,
      ),
    );
  }
  return { keys, unreadable: sourceCoverage.unreadable };
}

export function hasProviderUsageLimits(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected) return false;
  const coverage = usageLimitCommandCoverage(providers, sources);
  return (
    coverage.unreadable ||
    coverage.keys.has(
      usageLimitCoverageKey(
        selected.driver,
        selected.usageLimits?.windows,
        selected.instanceId,
        selected.usageProviderKind,
      ),
    )
  );
}

export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const before = usageLimitSourceCoverage(previous);
  const after = usageLimitSourceCoverage(next);
  return (
    before.unreadable === after.unreadable &&
    before.keys.size === after.keys.size &&
    [...before.keys].every((key) => after.keys.has(key))
  );
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): ServerProvider[] {
  const coverage = usageLimitCommandCoverage(providers, sources);
  return providers.map((provider) => {
    const key = usageLimitCoverageKey(
      provider.driver,
      provider.usageLimits?.windows,
      provider.instanceId,
      provider.usageProviderKind,
    );
    if (!coverage.unreadable && !coverage.keys.has(key)) return provider;
    const commands = (items: readonly ServerProviderSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...provider,
      slashCommands: commands(provider.slashCommands),
      ...(provider.workspaceSnapshots
        ? {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

function diagnosticDevinReportLimits(
  prunedLimits: ServerProviderUsageLimits,
  activeStop: ServerProviderUsageWindow | undefined,
): ServerProviderUsageLimits {
  const nextWindows = activeStop ? [activeStop] : [];
  if (
    prunedLimits.resetCredits === undefined &&
    nextWindows.length === prunedLimits.windows.length &&
    nextWindows.every((window, index) => window === prunedLimits.windows[index])
  ) {
    return prunedLimits;
  }
  const { resetCredits: _dropped, ...withoutCredits } = prunedLimits;
  return { ...withoutCredits, windows: nextWindows };
}

function formatDevinNativeDiagnosticRow(
  record: DevinNativeRecord,
  limits: ServerProviderUsageLimits = record.prunedLimits,
): UsageLimitsReport["accounts"][number] {
  const { provider, resolvedKind } = record;
  const plan = nonEmptyText(provider.auth.label);
  const email = nonEmptyText(provider.auth.email);
  const displayName = nonBlankTrimmed(provider.displayName);
  const accentColor = nonEmptyText(provider.accentColor);
  return {
    id: provider.instanceId,
    driver: provider.driver,
    ...(resolvedKind ? { usageProviderKind: resolvedKind } : {}),
    label: `${displayName ?? String(provider.driver)} [${provider.instanceId}]`,
    ...(plan !== undefined ? { plan } : {}),
    instanceId: provider.instanceId,
    resetCreditInput: { instanceId: provider.instanceId },
    ...(displayName !== undefined ? { displayName } : {}),
    ...(accentColor !== undefined ? { accentColor } : {}),
    ...(email !== undefined ? { email } : {}),
    limits,
  };
}

function formatSourceReportRow(
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceSnapshot["accounts"][number],
  resolvedKind: UsageProviderKind | null,
  limits: ServerProviderUsageLimits,
  redeemOverride?: ProviderConsumeResetCreditInput | null,
): UsageLimitsReport["accounts"][number] {
  const plan = nonEmptyText(account.plan);
  const email = nonEmptyText(account.email);
  const hubCreditId =
    redeemOverride === undefined && limits.unavailable === undefined
      ? redeemableHubCreditId(limits.resetCredits)
      : undefined;
  const resetCreditInput: ProviderConsumeResetCreditInput | undefined =
    redeemOverride !== undefined
      ? (redeemOverride ?? undefined)
      : hubCreditId !== undefined
        ? {
            sourceId: source.id,
            accountId: account.id,
            creditId: hubCreditId,
          }
        : undefined;
  return {
    id: sourceReportAccountPublicId(source.id, account),
    driver: account.driver,
    ...(resolvedKind ? { usageProviderKind: resolvedKind } : {}),
    label: `${source.label} · ${hubAccountName(account)}`,
    sourceLabel: "CLI Proxy",
    ...(resetCreditInput !== undefined ? { resetCreditInput } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(email !== undefined ? { email } : {}),
    limits,
  };
}

function collectDevinProviderUsageLimits(
  selectedKey: string,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  evaluationMs: number,
  now: number,
): UsageLimitsReport | null {
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...sources.flatMap((source) => source.accounts),
  ]);

  const groups = new Map<string, DevinGroupBucket>();
  const getGroup = (groupKey: string): DevinGroupBucket => {
    let group = groups.get(groupKey);
    if (!group) {
      group = createDevinGroupBucket();
      groups.set(groupKey, group);
    }
    return group;
  };

  for (const provider of providersWithLimits(providers)) {
    if (
      !provider.usageLimits ||
      usageLimitCoverageKey(
        provider.driver,
        provider.usageLimits.windows,
        provider.instanceId,
        provider.usageProviderKind,
      ) !== selectedKey
    ) {
      continue;
    }
    const resolvedKind = usageLimitProviderKind(
      provider.driver,
      provider.usageLimits.windows,
      provider.instanceId,
      provider.usageProviderKind,
    );
    const prunedLimits = pruneExpiredOperationalFailures(
      provider.usageLimits,
      evaluationMs,
      resolvedKind,
    );
    const state = classifyUsageLimitReading(provider.usageLimits, prunedLimits);
    const activeStop = combineActiveOperationalFailures(
      provider.usageLimits.windows,
      evaluationMs,
      resolvedKind,
    );
    const groupKey =
      resolveKey(nativeReport(provider)) ??
      nativeFallbackGroupKey(provider.driver, resolvedKind, undefined, provider.instanceId);
    addDevinNativeRecord(getGroup(groupKey), {
      kind: "native",
      environmentId: undefined,
      environmentLabel: undefined,
      provider,
      resolvedKind,
      rawLimits: provider.usageLimits,
      prunedLimits,
      state,
      activeStop,
      tieBreak: nativeDevinTieBreak(provider.instanceId),
    });
  }

  const notices: string[] = [];
  for (const source of sources) {
    const matching = source.accounts.filter(
      (account) =>
        usageLimitCoverageKey(
          account.driver,
          account.usageLimits.windows,
          undefined,
          account.usageProviderKind,
        ) === selectedKey,
    );
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
    for (const account of matching) {
      const resolvedKind = usageLimitProviderKind(
        account.driver,
        account.usageLimits.windows,
        undefined,
        account.usageProviderKind,
      );
      const prunedLimits = pruneExpiredOperationalFailures(
        account.usageLimits,
        evaluationMs,
        resolvedKind,
      );
      const state = classifyUsageLimitReading(account.usageLimits, prunedLimits);
      const activeStop = combineActiveOperationalFailures(
        account.usageLimits.windows,
        evaluationMs,
        resolvedKind,
      );
      const resolved = resolveKey(account);
      const groupKey =
        resolved ??
        sourceFallbackGroupKey(account.driver, resolvedKind, undefined, source, account);
      addDevinSourceRecord(getGroup(groupKey), {
        kind: "source",
        environmentId: undefined,
        source,
        sourceLabel: source.label,
        account,
        resolvedKind,
        resolvedIdentity: resolved,
        rawLimits: account.usageLimits,
        prunedLimits,
        state,
        activeStop,
        tieBreak: sourceDevinTieBreak(source, account),
      });
    }
  }

  const nativeRows: Array<UsageLimitsReport["accounts"][number]> = [];
  const diagnosticNativeRows: Array<UsageLimitsReport["accounts"][number]> = [];
  const sourceRows: Array<UsageLimitsReport["accounts"][number]> = [];
  const diagnosticSourceRows: Array<UsageLimitsReport["accounts"][number]> = [];

  for (const group of groups.values()) {
    const hasReadable = group.readableNatives.length > 0 || group.readableSources.length > 0;
    const mergedActiveStop = collectGroupActiveStop(group, evaluationMs);
    let diagnosticStopOwner: DevinNativeRecord | DevinSourceRecord | null = null;
    if (hasReadable) {
      const selection = consolidateDevinSelection(
        group.readableNatives,
        group.readableSources,
        [...group.readableNatives, ...group.prunedEmptyNatives],
        [...group.readableSources, ...group.prunedEmptySources],
        mergedActiveStop,
        evaluationMs,
        false,
      );
      const row = formatDevinReportSelection(selection);
      if (selection.winningNative !== null) nativeRows.push(row);
      else sourceRows.push(row);
    } else {
      if (group.prunedEmptyNatives.length > 0 || group.prunedEmptySources.length > 0) {
        const selection = consolidateDevinSelection(
          group.prunedEmptyNatives,
          group.prunedEmptySources,
          group.prunedEmptyNatives,
          group.prunedEmptySources,
          undefined,
          evaluationMs,
          false,
        );
        const row = formatDevinReportSelection(selection);
        if (selection.winningNative !== null) nativeRows.push(row);
        else sourceRows.push(row);
      }
      if (mergedActiveStop !== undefined) {
        let bestOwner: DatedDevinCandidate<DevinNativeRecord | DevinSourceRecord> | null = null;
        for (const diag of [...group.diagnosticNatives, ...group.diagnosticSources]) {
          if (diag.activeStop === undefined) continue;
          bestOwner = pickFresherDevinCandidate(bestOwner, {
            value: diag,
            checkedAtMs: checkedAtMillis(diag.rawLimits.checkedAt),
            tieBreak: diag.tieBreak,
          });
        }
        diagnosticStopOwner = bestOwner?.value ?? null;
      }
    }
    for (const diag of group.diagnosticNatives) {
      const diagLimits = diagnosticDevinReportLimits(
        diag.prunedLimits,
        diag === diagnosticStopOwner ? mergedActiveStop : undefined,
      );
      diagnosticNativeRows.push(formatDevinNativeDiagnosticRow(diag, diagLimits));
    }
    for (const diag of group.diagnosticSources) {
      const diagLimits = diagnosticDevinReportLimits(
        diag.prunedLimits,
        diag === diagnosticStopOwner ? mergedActiveStop : undefined,
      );
      diagnosticSourceRows.push(
        formatSourceReportRow(diag.source, diag.account, diag.resolvedKind, diagLimits),
      );
    }
  }

  const accounts = [...nativeRows, ...diagnosticNativeRows, ...sourceRows, ...diagnosticSourceRows];
  if (accounts.length === 0 && notices.length === 0) return null;
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}

export function nextProviderUsageLimitsDeadlineMs(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): number | null {
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected || !hasProviderUsageLimits(instanceId, providers, sources)) return null;
  const selectedKind = usageLimitProviderKind(
    selected.driver,
    selected.usageLimits?.windows,
    selected.instanceId,
    selected.usageProviderKind,
  );
  if (selectedKind !== "devin") return null;
  const selectedKey = usageLimitCoverageKey(
    selected.driver,
    selected.usageLimits?.windows,
    selected.instanceId,
    selected.usageProviderKind,
  );
  const evaluationMs = resolveEvaluationTimeMs(now);
  let earliest: number | null = null;
  const considerWindows = (windows: ReadonlyArray<ServerProviderUsageWindow>) => {
    for (const window of windows) {
      if (!isOperationalFailureWindow(window, "devin") || !(window.usedPercent >= 100)) continue;
      const resetsAtMs = resetMillis(window);
      if (resetsAtMs === null || resetsAtMs <= evaluationMs) continue;
      if (earliest === null || resetsAtMs < earliest) earliest = resetsAtMs;
    }
  };
  for (const provider of providersWithLimits(providers)) {
    if (
      !provider.usageLimits ||
      usageLimitCoverageKey(
        provider.driver,
        provider.usageLimits.windows,
        provider.instanceId,
        provider.usageProviderKind,
      ) !== selectedKey
    ) {
      continue;
    }
    considerWindows(provider.usageLimits.windows);
  }
  for (const source of sources) {
    for (const account of source.accounts) {
      if (
        usageLimitCoverageKey(
          account.driver,
          account.usageLimits.windows,
          undefined,
          account.usageProviderKind,
        ) !== selectedKey
      ) {
        continue;
      }
      considerWindows(account.usageLimits.windows);
    }
  }
  return earliest;
}

export function collectProviderUsageLimits(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  evaluationMs: number = now,
): UsageLimitsReport | null {
  const resolvedEvaluationMs = resolveEvaluationTimeMs(evaluationMs);
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected || !hasProviderUsageLimits(instanceId, providers, sources)) return null;
  const selectedKind = usageLimitProviderKind(
    selected.driver,
    selected.usageLimits?.windows,
    selected.instanceId,
    selected.usageProviderKind,
  );
  const selectedKey = usageLimitCoverageKey(
    selected.driver,
    selected.usageLimits?.windows,
    selected.instanceId,
    selected.usageProviderKind,
  );
  if (selectedKind === "devin") {
    return collectDevinProviderUsageLimits(
      selectedKey,
      providers,
      sources,
      resolvedEvaluationMs,
      now,
    );
  }
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  type NativeSnapshot = {
    provider: ServerProvider;
    limits: ServerProviderUsageLimits;
    resolvedKind: UsageProviderKind | null;
  };
  type SourceRecord = {
    readonly source: UsageLimitSourceSnapshot;
    readonly account: UsageLimitSourceSnapshot["accounts"][number];
    readonly resolvedKind: UsageProviderKind | null;
    readonly limits: ServerProviderUsageLimits;
    readonly creditKey: string;
  };
  type ReportCreditEvidence = {
    latestExplicit: DatedDevinCandidate<
      NonNullable<ServerProviderUsageLimits["resetCredits"]>
    > | null;
    latestHub: DatedDevinCandidate<SourceRecord> | null;
    latestNative: DatedDevinCandidate<NativeSnapshot> | null;
    latestReadableNative: DatedDevinCandidate<NativeSnapshot> | null;
  };
  const creditEvidenceByKey = new Map<string, ReportCreditEvidence>();
  const getCreditEvidence = (creditKey: string): ReportCreditEvidence => {
    let entry = creditEvidenceByKey.get(creditKey);
    if (!entry) {
      entry = {
        latestExplicit: null,
        latestHub: null,
        latestNative: null,
        latestReadableNative: null,
      };
      creditEvidenceByKey.set(creditKey, entry);
    }
    return entry;
  };
  const recordNativeCreditEvidence = (creditKey: string, snapshot: NativeSnapshot) => {
    const checkedAtMs = checkedAtMillis(snapshot.limits.checkedAt);
    const tieBreak = nativeDevinTieBreak(snapshot.provider.instanceId);
    if (limitsNotice(snapshot.limits) === null) {
      const evidence = getCreditEvidence(creditKey);
      evidence.latestReadableNative = pickFresherDevinCandidate(evidence.latestReadableNative, {
        value: snapshot,
        checkedAtMs,
        tieBreak,
      });
    }
    if (snapshot.limits.unavailable !== undefined || snapshot.limits.resetCredits === undefined) {
      return;
    }
    const evidence = getCreditEvidence(creditKey);
    evidence.latestExplicit = pickFresherDevinCandidate(evidence.latestExplicit, {
      value: snapshot.limits.resetCredits,
      checkedAtMs,
      tieBreak,
    });
    evidence.latestNative = pickFresherDevinCandidate(evidence.latestNative, {
      value: snapshot,
      checkedAtMs,
      tieBreak,
    });
  };
  const recordHubCreditEvidence = (creditKey: string, record: SourceRecord) => {
    if (record.limits.unavailable !== undefined || record.limits.resetCredits === undefined) {
      return;
    }
    const evidence = getCreditEvidence(creditKey);
    const checkedAtMs = checkedAtMillis(record.limits.checkedAt);
    const tieBreak = sourceDevinTieBreak(record.source, record.account);
    evidence.latestExplicit = pickFresherDevinCandidate(evidence.latestExplicit, {
      value: record.limits.resetCredits,
      checkedAtMs,
      tieBreak,
    });
    evidence.latestHub = pickFresherDevinCandidate(evidence.latestHub, {
      value: record,
      checkedAtMs,
      tieBreak,
    });
  };

  const nativeByAccount = new Map<string, { usage: NativeSnapshot; creditKey: string }>();
  for (const provider of providersWithLimits(providers)) {
    if (
      !provider.usageLimits ||
      usageLimitCoverageKey(
        provider.driver,
        provider.usageLimits.windows,
        provider.instanceId,
        provider.usageProviderKind,
      ) !== selectedKey
    ) {
      continue;
    }
    const resolvedKind = usageLimitProviderKind(
      provider.driver,
      provider.usageLimits.windows,
      provider.instanceId,
      provider.usageProviderKind,
    );
    const snapshot: NativeSnapshot = {
      provider,
      resolvedKind,
      limits: pruneExpiredOperationalFailures(
        provider.usageLimits,
        resolvedEvaluationMs,
        resolvedKind,
      ),
    };
    const key =
      resolveKey(nativeReport(provider)) ??
      nativeFallbackGroupKey(provider.driver, resolvedKind, undefined, provider.instanceId);
    recordNativeCreditEvidence(key, snapshot);
    const previous = nativeByAccount.get(key);
    if (!previous) {
      nativeByAccount.set(key, { usage: snapshot, creditKey: key });
      continue;
    }
    const merged = mergeDuplicateUsageLimits(
      previous.usage.limits,
      snapshot.limits,
      resolvedEvaluationMs,
      resolvedKind,
    );
    const winningProvider = merged.winnerIsNext ? snapshot.provider : previous.usage.provider;
    const winningKind = merged.winnerIsNext
      ? (snapshot.resolvedKind ?? previous.usage.resolvedKind)
      : (previous.usage.resolvedKind ?? snapshot.resolvedKind);
    nativeByAccount.set(key, {
      usage: { provider: winningProvider, resolvedKind: winningKind, limits: merged.limits },
      creditKey: key,
    });
  }
  const nativeAccountKeys = new Set(
    [...nativeByAccount.values()].flatMap(({ usage: { provider, limits } }) => {
      const key = resolveKey(nativeReport(provider));
      return key && limitsNotice(limits) === null ? [key] : [];
    }),
  );
  const standaloneSources: SourceRecord[] = [];
  const notices: string[] = [];

  for (const source of sources) {
    const matching = source.accounts.filter(
      (account) =>
        usageLimitCoverageKey(
          account.driver,
          account.usageLimits.windows,
          undefined,
          account.usageProviderKind,
        ) === selectedKey,
    );
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
    for (const account of matching) {
      const resolvedKind = usageLimitProviderKind(
        account.driver,
        account.usageLimits.windows,
        undefined,
        account.usageProviderKind,
      );
      const prunedLimits = pruneExpiredOperationalFailures(
        account.usageLimits,
        resolvedEvaluationMs,
        resolvedKind,
      );
      const key = resolveKey(account);
      const creditKey =
        key ?? sourceFallbackGroupKey(account.driver, resolvedKind, undefined, source, account);
      const record: SourceRecord = {
        source,
        account,
        resolvedKind,
        limits: prunedLimits,
        creditKey,
      };
      recordHubCreditEvidence(creditKey, record);
      if (key && nativeAccountKeys.has(key)) {
        continue;
      }
      standaloneSources.push(record);
    }
  }

  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  for (const {
    usage: { provider, limits, resolvedKind },
    creditKey,
  } of nativeByAccount.values()) {
    const key = resolveKey(nativeReport(provider));
    const evidence = creditEvidenceByKey.get(creditKey);
    const nativeCredits = evidence?.latestNative?.value ?? null;
    const readableNativeFallback = evidence?.latestReadableNative?.value ?? null;
    const canReconcileCredits =
      key !== null &&
      ((limits.unavailable === undefined && nativeAccountKeys.has(key)) || nativeCredits !== null);
    const shownCredits = canReconcileCredits
      ? evidence?.latestExplicit?.value
      : nativeCredits?.limits.resetCredits;
    const latestHub = canReconcileCredits ? (evidence?.latestHub?.value ?? null) : null;
    const hubCreditId =
      shownCredits && shownCredits.availableCount > 0 && latestHub
        ? redeemableHubCreditId(latestHub.limits.resetCredits)
        : undefined;
    let nextLimits = limits;
    if (shownCredits !== undefined) {
      nextLimits = { ...limits, resetCredits: shownCredits };
    } else if (limits.unavailable !== undefined && limits.resetCredits !== undefined) {
      const { resetCredits: _dropped, ...withoutResetCredits } = limits;
      nextLimits = withoutResetCredits;
    }
    accounts.push({
      id: provider.instanceId,
      driver: provider.driver,
      ...(resolvedKind ? { usageProviderKind: resolvedKind } : {}),
      label: `${provider.displayName?.trim() || String(provider.driver)} [${provider.instanceId}]`,
      ...(provider.auth.label ? { plan: provider.auth.label } : {}),
      instanceId: provider.instanceId,
      resetCreditInput:
        hubCreditId !== undefined && latestHub
          ? {
              sourceId: latestHub.source.id,
              accountId: latestHub.account.id,
              creditId: hubCreditId,
            }
          : {
              instanceId:
                nativeCredits?.provider.instanceId ??
                readableNativeFallback?.provider.instanceId ??
                provider.instanceId,
            },
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(provider.auth.email ? { email: provider.auth.email } : {}),
      limits: nextLimits,
    });
  }
  for (const record of standaloneSources) {
    const shouldReconcileCredits =
      record.limits.unavailable === undefined &&
      (limitsNotice(record.limits) === null || record.limits.resetCredits !== undefined);
    if (!shouldReconcileCredits) {
      let diagnosticLimits = record.limits;
      if (record.limits.unavailable !== undefined && record.limits.resetCredits !== undefined) {
        const { resetCredits: _dropped, ...withoutResetCredits } = record.limits;
        diagnosticLimits = withoutResetCredits;
      }
      accounts.push(
        formatSourceReportRow(
          record.source,
          record.account,
          record.resolvedKind,
          diagnosticLimits,
          null,
        ),
      );
      continue;
    }
    const evidence = creditEvidenceByKey.get(record.creditKey);
    const shownCredits = evidence?.latestExplicit?.value;
    const latestHub = evidence?.latestHub?.value ?? null;
    const latestNative = evidence?.latestNative?.value ?? null;
    const hubCreditId =
      shownCredits && shownCredits.availableCount > 0 && latestHub
        ? redeemableHubCreditId(latestHub.limits.resetCredits)
        : undefined;
    const redeemOverride: ProviderConsumeResetCreditInput | null =
      hubCreditId !== undefined && latestHub
        ? {
            sourceId: latestHub.source.id,
            accountId: latestHub.account.id,
            creditId: hubCreditId,
          }
        : latestNative !== null
          ? { instanceId: latestNative.provider.instanceId }
          : null;
    const rowLimits =
      shownCredits !== undefined ? { ...record.limits, resetCredits: shownCredits } : record.limits;
    accounts.push(
      formatSourceReportRow(
        record.source,
        record.account,
        record.resolvedKind,
        rowLimits,
        redeemOverride,
      ),
    );
  }
  if (accounts.length === 0 && notices.length === 0) return null;
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}

export { formatDuration, limitsNotice } from "./usageLimitsCopy.ts";
