import {
  officialAcpRegistryIconUrlForAgentId,
  ProviderDriverKind,
  resolveOfficialAcpRegistryIconUrl,
  TextGenerationError,
  type AcpRegistryOperationError,
  type AcpRegistryProbeModel,
  type CustomModelSetting,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
} from "@egresscode/contracts";
import { AcpRegistrySettings } from "../settings.ts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { createModelCapabilities } from "@egresscode/shared/model";
import type { UsageLimitBreakerEntry } from "@egresscode/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import { AcpRegistryAdapterV2Driver, type AcpRegistryAdapterV2DriverEnv } from "./adapter.ts";
import type { ProviderTextGeneration } from "@egresscode/provider-core/server/textGeneration";
import { ProviderDriverError } from "@egresscode/provider-core/server/errors";
import * as ManagedProvider from "@egresscode/provider-core/server/managedProvider";
import { mergeProviderInstanceEnvironment } from "@egresscode/provider-core/server/instanceEnvironment";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@egresscode/provider-core/server/driver";
import {
  providerModelsFromSettings,
  providerProbeEnvironment,
} from "@egresscode/provider-core/server/snapshotProbe";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@egresscode/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@egresscode/provider-core/server/snapshotSettings";
import {
  type AcpRegistryAvailableCommands,
  type AcpRegistryConfigurationProbe,
  type AcpRegistryConfigurationProbeResult,
  type AcpRegistryLiveConfiguration,
  deleteAcpRegistrySession,
  disableAcpRegistryProvider,
  listAcpRegistrySessions,
  listAcpRegistryProviders,
  logoutAcpRegistry,
  probeAcpRegistryConfiguration,
  setAcpRegistryProvider,
} from "./probe.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistryAuth from "./auth.ts";
import * as AcpRegistryAuthenticationState from "./authenticationState.ts";
import {
  devinUsageReader,
  isDevinAcpRegistrySettings,
  type DevinUsageReaderEnv,
} from "./devinUsage.ts";
import { readDevinPlanUsage, resolveDevinPlanUsageLimits } from "./devinPlanUsage.ts";
import { composeDevinUsageLimits } from "./devinUsageLimits.ts";

const DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
// Cache only successful authenticated probes so sign-in changes remain visible.
const PROBE_SUCCESS_TTL_MS = 15 * 60 * 1_000;
const PROBE_PROVISIONAL_TTL_MS = 30 * 1_000;

function acpRegistryProbeTtlMs(provider: ServerProvider): number {
  const discoveredModels = provider.models.filter((model) => !model.isCustom);
  return discoveredModels.length <= 1 ? PROBE_PROVISIONAL_TTL_MS : PROBE_SUCCESS_TTL_MS;
}

interface AcpRegistryEnrichmentCache {
  readonly generation: number;
  readonly entry: {
    readonly provider: ServerProvider;
    readonly expiresAt: number;
    readonly authGeneration?: number;
  } | null;
}

export function isAcpRegistryCacheValid(
  entry: NonNullable<AcpRegistryEnrichmentCache["entry"]>,
  inspectedVersion: string | null,
  local: boolean,
  now: number,
): boolean {
  return (
    entry.expiresAt > now &&
    ((local && inspectedVersion === null) || entry.provider.version === inspectedVersion)
  );
}

export function updateAcpRegistryEnrichmentCache(input: {
  readonly cache: AcpRegistryEnrichmentCache;
  readonly configuration: AcpRegistryLiveConfiguration;
  readonly customModels: ReadonlyArray<CustomModelSetting>;
  readonly now: number;
}): AcpRegistryEnrichmentCache {
  const { cache, configuration, customModels, now } = input;
  if (cache.entry === null) {
    // No probe has landed yet, but the live session published its
    // configuration to the snapshot. Advance the cache epoch so a probe that
    // was still in flight cannot overwrite that newer state when it lands.
    return { ...cache, generation: cache.generation + 1 };
  }
  const provider = applyAcpRegistryLiveConfiguration(
    cache.entry.provider,
    configuration,
    customModels,
  );
  if (Equal.equals(provider, cache.entry.provider)) return cache;
  return {
    ...cache,
    // The live session advanced the provider past what an in-flight probe
    // started from; bump the epoch so the probe discards its stale result
    // instead of overwriting this entry and publishing it.
    generation: cache.generation + 1,
    entry: {
      ...cache.entry,
      provider,
      expiresAt: now + acpRegistryProbeTtlMs(provider),
    },
  };
}
const EMPTY_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});

const makeUnsupportedTextGeneration = (): ProviderTextGeneration => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "ACP Registry instances do not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
};

function modelsFromDiscovery(
  discovery:
    | Pick<
        AcpRegistryLiveConfiguration,
        "models" | "currentModelId" | "configOptions" | "modelOptionIds"
      >
    | undefined,
  customModels: ReadonlyArray<CustomModelSetting>,
  previousModels: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  const discovered = discovery?.models ?? [];
  const capabilities =
    discovery === undefined || discovery.configOptions.length === 0
      ? EMPTY_CAPABILITIES
      : createModelCapabilities({ optionDescriptors: discovery.configOptions });
  // Model-specific options describe only the session's current model; other
  // models keep the shared ones plus what an earlier session reported for them.
  const modelOptionIds = new Set(discovery?.modelOptionIds ?? []);
  const shared = (discovery?.configOptions ?? []).filter(
    (descriptor) => !modelOptionIds.has(descriptor.id),
  );
  const sharedIds = new Set(shared.map((descriptor) => descriptor.id));
  const capabilitiesFor = ({ id: slug, reasoningEffort }: AcpRegistryProbeModel) => {
    if (slug === discovery?.currentModelId) return capabilities;
    // The levels a model advertises replace the ones an earlier session reported.
    const own = (
      previousModels.find((model) => model.slug === slug)?.capabilities?.optionDescriptors ?? []
    ).filter(
      (descriptor) =>
        !sharedIds.has(descriptor.id) &&
        (reasoningEffort === undefined ||
          descriptor.type !== "select" ||
          descriptor.role !== "reasoning"),
    );
    const optionDescriptors = [...shared, ...own, ...(reasoningEffort ? [reasoningEffort] : [])];
    return optionDescriptors.length === 0
      ? EMPTY_CAPABILITIES
      : createModelCapabilities({ optionDescriptors });
  };
  const builtInModels: ReadonlyArray<ServerProviderModel> =
    discovered.length === 0
      ? [
          {
            slug: "default",
            name: "Default",
            isCustom: false,
            isDefault: true,
            capabilities,
          },
        ]
      : discovered.map((model) => ({
          slug: model.id,
          name: model.name,
          isCustom: false,
          ...(model.id === discovery?.currentModelId ? { isDefault: true } : {}),
          capabilities: capabilitiesFor(model),
        }));
  return providerModelsFromSettings(builtInModels, customModels, capabilities);
}

function acpRegistrySnapshotReadiness(
  inspection:
    | AcpRegistrySupport.AcpRegistryInspection
    | { readonly status: "failed"; readonly message: string },
): Pick<ServerProvider, "installed" | "version" | "status" | "message"> {
  switch (inspection.status) {
    case "ready":
      return { installed: true, version: inspection.version, status: "ready" };
    case "unconfigured":
      return {
        installed: false,
        version: null,
        status: "warning",
        message:
          "Select an ACP Registry agent or configure a local ACP executable before starting a thread.",
      };
    case "not_found":
      return {
        installed: false,
        version: null,
        status: "error",
        message: `ACP Registry does not contain agent '${inspection.agentId}'.`,
      };
    case "unsupported":
      return {
        installed: false,
        version: inspection.version,
        status: "error",
        message: `ACP Registry agent '${inspection.agentId}' has no compatible distribution for this environment.`,
      };
    case "missing_runner":
      return {
        installed: false,
        version: inspection.version,
        status: "error",
        message:
          inspection.distribution === "local"
            ? "Local ACP executable is not available on this environment's PATH."
            : `ACP executable '${inspection.runner}' is not available on this environment's PATH.`,
      };
    case "unprepared":
      return {
        installed: false,
        version: inspection.version,
        status: "warning",
        message: `ACP Registry agent '${inspection.agentId}' has not been prepared on this environment.`,
      };
    case "failed":
      return {
        installed: false,
        version: null,
        status: "error",
        message: inspection.message,
      };
  }
}

interface SnapshotIdentity {
  readonly instanceId: ProviderInstance["instanceId"];
  readonly displayName: string | undefined;
  readonly accentColor: string | undefined;
  readonly continuationKey: string;
}

function baseSnapshot(
  input: SnapshotIdentity & {
    readonly settings: AcpRegistrySettings;
    readonly checkedAt: string;
    readonly installed: boolean;
    readonly version: string | null;
    readonly status: ServerProvider["status"];
    readonly auth: ServerProvider["auth"];
    readonly documentationUrl?: string;
    readonly message?: string;
    readonly probe?: AcpRegistryConfigurationProbeResult;
    readonly probeError?: AcpRegistryOperationError;
  },
): ServerProvider {
  const iconUrl =
    input.settings.source === "local"
      ? null
      : (resolveOfficialAcpRegistryIconUrl(input.probe?.probe.icon) ??
        officialAcpRegistryIconUrlForAgentId(input.settings.agentId));
  return {
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    usageProviderKind: isDevinAcpRegistrySettings(input.settings) ? "devin" : "acpRegistry",
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    continuation: { groupKey: input.continuationKey },
    supportsTextGeneration: false,
    enabled: input.settings.enabled,
    installed: input.installed,
    version: input.version,
    status: input.settings.enabled ? input.status : "disabled",
    auth: { ...input.auth, canLogout: input.auth.canLogout ?? false },
    checkedAt: input.checkedAt,
    setup: {
      canInstall: false,
      ...(input.documentationUrl ? { documentationUrl: input.documentationUrl } : {}),
      canAuthenticate:
        input.installed &&
        (input.probe
          ? input.probe.probe.authMethods.length > 0
          : input.settings.source === "local"
            ? (input.probeError?.authMethods?.length ?? 0) > 0
            : input.settings.agentId.length > 0),
    },
    ...(input.message ? { message: input.message } : {}),
    models: modelsFromDiscovery(input.probe?.probe, input.settings.customModels),
    ...(input.probe === undefined
      ? {}
      : {
          nativeSessions: {
            canList: input.probe.probe.sessionManagement.canList,
            canLoad: input.probe.probe.sessionManagement.canLoad,
            canResume: input.probe.probe.sessionManagement.canResume,
            canDelete: input.probe.probe.sessionManagement.canDelete,
          },
          configurableProviders: input.probe.probe.sessionManagement.canConfigureProviders,
        }),
    slashCommands: input.probe?.slashCommands ?? [],
    skills: input.probe?.skills ?? [],
  };
}

export function applyAcpRegistryAvailableCommands(
  provider: ServerProvider,
  commands: Option.Option<AcpRegistryAvailableCommands>,
): ServerProvider {
  return Option.match(commands, {
    onNone: () => provider,
    onSome: ({ slashCommands, skills }) => ({ ...provider, slashCommands, skills }),
  });
}

function isDevinUsageEligible(provider: ServerProvider): boolean {
  return provider.enabled && provider.installed && provider.auth.status !== "unauthenticated";
}

export function applyAcpRegistryLiveConfiguration(
  provider: ServerProvider,
  configuration: AcpRegistryLiveConfiguration,
  customModels: ReadonlyArray<CustomModelSetting>,
  previousModels: ReadonlyArray<ServerProviderModel> = provider.models,
): ServerProvider {
  const preserveDevinStatus =
    provider.usageProviderKind === "devin" && !isDevinUsageEligible(provider);
  const { message: _staleProbeMessage, ...snapshotWithoutMessage } = provider;
  const snapshot = preserveDevinStatus ? provider : snapshotWithoutMessage;
  // session/load may omit models (Kimi returns `{}`); keep the probed list
  // and apply any live option descriptors to it.
  const probedModels = provider.models.filter((model) => !model.isCustom);
  // A cold-start session can report one placeholder model before its catalog
  // settles, while the probe may already have observed the full catalog. A
  // single model enumerated by an explicit select is not that fallback but
  // the agent's deliberate statement, so it wins over the probe catalog.
  const liveCatalogIsProvisional =
    configuration.models.length === 1 &&
    !configuration.modelsFromModelSelect &&
    probedModels.length > 1;
  const useLiveCatalog =
    configuration.models.length > 1 ||
    (configuration.models.length === 1 && !liveCatalogIsProvisional);
  const selectedProbedModelId =
    configuration.currentModelId !== null &&
    probedModels.some((model) => model.slug === configuration.currentModelId)
      ? configuration.currentModelId
      : (probedModels.find((model) => model.isDefault)?.slug ?? null);
  const discovery = useLiveCatalog
    ? configuration
    : {
        ...configuration,
        models: probedModels.map((model) => ({
          id: model.slug,
          name: model.name,
          description: null,
        })),
        currentModelId: selectedProbedModelId,
      };
  return {
    ...snapshot,
    status: preserveDevinStatus ? provider.status : provider.enabled ? "ready" : provider.status,
    models:
      !useLiveCatalog && configuration.configOptions.length === 0
        ? withAcpRegistryDefaultModel(provider.models, selectedProbedModelId)
        : modelsFromDiscovery(
            discovery,
            customModels,
            previousModels.filter((model) => !model.isCustom),
          ),
  };
}

function withAcpRegistryDefaultModel(
  models: ReadonlyArray<ServerProviderModel>,
  currentModelId: string | null,
): ReadonlyArray<ServerProviderModel> {
  if (currentModelId === null) return models;
  let changed = false;
  const next = models.map((model) => {
    if (model.isCustom) return model;
    const isDefault = model.slug === currentModelId;
    if ((model.isDefault ?? false) === isDefault) return model;
    changed = true;
    const { isDefault: _previous, ...rest } = model;
    return isDefault ? { ...rest, isDefault: true } : rest;
  });
  return changed ? next : models;
}

function applyAcpRegistryUrlAuthAction(
  provider: ServerProvider,
  action: Option.Option<NonNullable<ServerProvider["auth"]["action"]>>,
): ServerProvider {
  const { action: _previousAction, ...auth } = provider.auth;
  return {
    ...provider,
    auth: Option.match(action, {
      onNone: () => auth,
      onSome: (nextAction) => ({ ...auth, action: nextAction }),
    }),
  };
}

const buildInitialAcpRegistrySnapshot = Effect.fn("AcpRegistryDriver.buildInitialSnapshot")(
  function* (input: SnapshotIdentity & { readonly settings: AcpRegistrySettings }) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return baseSnapshot({
      ...input,
      checkedAt,
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: input.settings.enabled
        ? "Checking ACP Registry agent readiness..."
        : "ACP Registry is disabled in Egress Code settings.",
    });
  },
);

export function buildCheckedAcpRegistrySnapshot(
  input: SnapshotIdentity & {
    readonly settings: AcpRegistrySettings;
    readonly checkedAt: string;
    readonly inspection:
      | AcpRegistrySupport.AcpRegistryInspection
      | { readonly status: "failed"; readonly message: string };
    readonly probe?: AcpRegistryConfigurationProbeResult;
    readonly probeError?: AcpRegistryOperationError;
  },
): ServerProvider {
  const readiness = acpRegistrySnapshotReadiness(input.inspection);
  const probeFailed = input.probeError !== undefined;
  const advertisedAuthMethod =
    input.probeError?.reason === "authentication_failed"
      ? (input.probeError.authMethods?.find(
          (method) => method.id === input.settings.authMethodId,
        ) ?? input.probeError.authMethods?.[0])
      : undefined;
  const authenticationMessage = advertisedAuthMethod
    ? advertisedAuthMethod.type === "terminal" && advertisedAuthMethod.command
      ? `Sign in in provider settings using "${advertisedAuthMethod.name}". The login terminal runs on this environment.`
      : advertisedAuthMethod.type === "env_var" &&
          (advertisedAuthMethod.envVarNames?.length ?? 0) > 0
        ? `Set ${advertisedAuthMethod.envVarNames!.join(", ")} under this instance's environment variables in provider settings. Egress Code will detect it on the next provider refresh.`
        : `Sign in in provider settings using "${advertisedAuthMethod.name}".`
    : undefined;
  return baseSnapshot({
    ...input,
    ...(input.inspection.status === "ready" && input.inspection.documentationUrl
      ? { documentationUrl: input.inspection.documentationUrl }
      : {}),
    installed: readiness.installed,
    version:
      input.settings.source === "local"
        ? (input.probe?.probe.agentVersion ?? readiness.version)
        : readiness.version,
    // Failed discovery is a warning: an installed agent may still run real turns.
    status: probeFailed ? "warning" : readiness.status,
    auth: input.probe
      ? {
          // Discovery sessions and an empty auth-method list do not prove sign-in.
          status: "unknown",
          canLogout: input.probe.probe.sessionManagement.canLogout,
        }
      : input.probeError?.reason === "authentication_failed"
        ? {
            status: "unauthenticated",
            ...(advertisedAuthMethod
              ? { type: advertisedAuthMethod.type, label: advertisedAuthMethod.name }
              : {}),
            ...(input.probeError.authAction === undefined
              ? {}
              : { action: input.probeError.authAction }),
          }
        : { status: "unknown" },
    ...(input.probeError
      ? { message: authenticationMessage ?? input.probeError.message }
      : readiness.message
        ? { message: readiness.message }
        : {}),
  });
}

export const checkAcpRegistryProviderStatus = Effect.fn("AcpRegistryDriver.checkProviderStatus")(
  function* <Requirements>(
    input: SnapshotIdentity & {
      readonly settings: AcpRegistrySettings;
      readonly cwd: string;
      readonly environment: NodeJS.ProcessEnv;
    },
    probeConfiguration: AcpRegistryConfigurationProbe<Requirements>,
  ): Effect.fn.Return<ServerProvider, never, AcpRegistrySupport.AcpRegistryCatalog | Requirements> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (!input.settings.enabled) {
      return yield* buildInitialAcpRegistrySnapshot(input);
    }
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const inspected = yield* Effect.result(catalog.inspect(input.settings, input.environment));
    if (Result.isFailure(inspected)) {
      return buildCheckedAcpRegistrySnapshot({
        ...input,
        checkedAt,
        inspection: {
          status: "failed",
          message: `Could not inspect ACP Registry agent: ${inspected.failure.message}`,
        },
      });
    }
    if (inspected.success.status !== "ready") {
      return buildCheckedAcpRegistrySnapshot({
        ...input,
        checkedAt,
        inspection: inspected.success,
      });
    }
    const probed = yield* Effect.result(
      probeConfiguration({
        instanceId: input.instanceId,
        settings: input.settings,
        cwd: input.cwd,
        environment: providerProbeEnvironment(input.environment),
      }),
    );
    return Result.isFailure(probed)
      ? buildCheckedAcpRegistrySnapshot({
          ...input,
          checkedAt,
          inspection: inspected.success,
          probeError: probed.failure,
        })
      : buildCheckedAcpRegistrySnapshot({
          ...input,
          checkedAt,
          inspection: inspected.success,
          probe: probed.success,
        });
  },
);

export const checkAcpRegistryProviderReadiness = Effect.fn(
  "AcpRegistryDriver.checkProviderReadiness",
)(function* (
  input: SnapshotIdentity & {
    readonly settings: AcpRegistrySettings;
    readonly environment: NodeJS.ProcessEnv;
  },
): Effect.fn.Return<ServerProvider, never, AcpRegistrySupport.AcpRegistryCatalog> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!input.settings.enabled) {
    return yield* buildInitialAcpRegistrySnapshot(input);
  }
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const inspected = yield* Effect.result(catalog.inspect(input.settings, input.environment));
  const snapshot = buildCheckedAcpRegistrySnapshot({
    ...input,
    checkedAt,
    inspection: Result.isFailure(inspected)
      ? {
          status: "failed",
          message: `Could not inspect ACP Registry agent: ${inspected.failure.message}`,
        }
      : inspected.success,
  });
  return inspected._tag === "Success" && inspected.success.status === "ready"
    ? {
        ...snapshot,
        message: "Checking ACP authentication, models, and commands in the background...",
      }
    : snapshot;
});

interface PendingStatusClearPublication {
  readonly statusClearId: symbol;
  readonly done: Deferred.Deferred<void>;
}

interface DevinPlanUsageState {
  readonly authGeneration: number;
  readonly planGeneration: number;
  readonly statusClearId: symbol;
  readonly pendingStatusClear: PendingStatusClearPublication | null;
  readonly suppressQuotaProbeCount: number;
  readonly plan: ServerProviderUsageLimits | undefined;
  readonly planAuthRejected: boolean;
  readonly authTransitionSignal: Deferred.Deferred<void>;
}

interface DevinAcceptedPlanReading {
  readonly plan: ServerProviderUsageLimits;
  readonly credentialFingerprint: string;
  readonly authGeneration: number;
  readonly statusClearId: symbol;
}

interface DevinRefreshOutcomeState {
  superseded: boolean;
  acceptedReading?: DevinAcceptedPlanReading | undefined;
}

interface DevinPreparedCheck {
  readonly authGeneration: number;
  readonly statusClearId: symbol;
  readonly suppressed: boolean;
  readonly supersededAtPrepare: boolean;
}

interface DevinCheckOwnership {
  readonly authGeneration: number;
  readonly planGeneration: number;
  readonly statusClearId: symbol;
  readonly suppressed: boolean;
  readonly authTransitionSignal: Deferred.Deferred<void>;
}

interface DevinPublishState {
  readonly publishEpoch: number;
  readonly failureWatchEpoch: number;
}

const MAX_DEVIN_SNAPSHOT_READ_ATTEMPTS = 8;

const DevinRefreshOutcome = Context.Reference<DevinRefreshOutcomeState | undefined>(
  "@egresscode/provider-acp-registry/DevinRefreshOutcome",
  { defaultValue: () => undefined },
);

export type AcpRegistryDriverEnv =
  | AcpRegistryAdapterV2DriverEnv
  | Digest.Digest
  | HttpClient.HttpClient
  | ProviderHost.ProviderHost;

export const AcpRegistryDriver: ProviderDriver<
  AcpRegistrySettings,
  AcpRegistryDriverEnv,
  DevinUsageReaderEnv
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "ACP Registry",
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: AcpRegistrySettings,
  defaultConfig: () => decodeSettings({}),
  usage: devinUsageReader,
  create: Effect.fn("AcpRegistryDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const runtimeCoordinator = yield* Effect.serviceOption(
      AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
    );
    if (Option.isSome(runtimeCoordinator)) {
      yield* runtimeCoordinator.value.clearAvailableCommands(instanceId);
      yield* runtimeCoordinator.value.clearLiveConfiguration(instanceId);
      yield* Effect.addFinalizer(() =>
        runtimeCoordinator.value
          .clearAvailableCommands(instanceId)
          .pipe(Effect.andThen(runtimeCoordinator.value.clearLiveConfiguration(instanceId))),
      );
    }
    const random = yield* SecureRandom.SecureRandom;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const httpClient = yield* HttpClient.HttpClient;
    const digest = yield* Digest.Digest;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hostPlatform = yield* HostProcess.Platform;
    const hostHomeDirectory = yield* HostProcess.HomeDirectory;
    const hostEnvironment = yield* HostProcess.Environment;
    const host = yield* ProviderHost.ProviderHost;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const identity = {
      instanceId,
      displayName,
      accentColor,
      continuationKey: continuationIdentity.continuationKey,
    };
    const effectiveConfig = { ...config, enabled } satisfies AcpRegistrySettings;
    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      environment,
      hostEnvironment,
    );
    const orchestrationAdapter = yield* AcpRegistryAdapterV2Driver.create({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build ACP Registry orchestration adapter.",
            cause,
          }),
      ),
    );
    const readinessInput = {
      ...identity,
      settings: effectiveConfig,
      environment: processEnvironment,
    };
    const confirmedAuthentication =
      yield* AcpRegistryAuthenticationState.makeAcpRegistryAuthenticationState({
        cacheDir: host.paths.providerStatusCacheDir,
        instanceId,
        settings: effectiveConfig,
        environment,
        processEnvironment,
      });
    // Refreshes rebuild the snapshot from the probe, so per-model options
    // learned from earlier sessions are kept here.
    const learnedModels = yield* Ref.make<ReadonlyArray<ServerProviderModel>>([]);
    const applyLiveConfiguration = (
      provider: ServerProvider,
      configuration: AcpRegistryLiveConfiguration,
    ) =>
      Ref.modify(learnedModels, (learned) => {
        const next = applyAcpRegistryLiveConfiguration(
          provider,
          configuration,
          effectiveConfig.customModels,
          learned.length > 0 ? learned : provider.models,
        );
        return [next, next.models === provider.models ? learned : next.models];
      });
    const clearLearnedModels = Ref.set(learnedModels, []);
    const isDevin = isDevinAcpRegistrySettings(effectiveConfig);
    const authUpdateSemaphore = yield* Semaphore.make(1);
    const devinPlanState = yield* Ref.make<DevinPlanUsageState>({
      authGeneration: 0,
      planGeneration: 0,
      statusClearId: Symbol(),
      pendingStatusClear: null,
      suppressQuotaProbeCount: 0,
      plan: undefined,
      planAuthRejected: false,
      authTransitionSignal: yield* Deferred.make<void>(),
    });
    let notifyCurrentDevinSnapshot: Effect.Effect<void> = Effect.void;
    const bumpAuthGeneration = Ref.update(devinPlanState, (current) => ({
      ...current,
      authGeneration: current.authGeneration + 1,
      planGeneration: current.planGeneration + 1,
      statusClearId: Symbol(),
    }));
    const withDevinAuthTransition = <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        Deferred.make<void>().pipe(
          Effect.flatMap((nextSignal) =>
            Ref.modify(devinPlanState, (current) => [
              {
                previousSignal: current.authTransitionSignal,
                previousPending: current.pendingStatusClear,
              },
              {
                ...current,
                authGeneration: current.authGeneration + 1,
                planGeneration: current.planGeneration + 1,
                statusClearId: Symbol(),
                pendingStatusClear: null,
                suppressQuotaProbeCount: current.suppressQuotaProbeCount + 1,
                plan: undefined,
                planAuthRejected: false,
                authTransitionSignal: nextSignal,
              },
            ]),
          ),
          Effect.tap(({ previousSignal, previousPending }) =>
            Deferred.succeed(previousSignal, undefined).pipe(
              Effect.andThen(
                previousPending ? Deferred.succeed(previousPending.done, undefined) : Effect.void,
              ),
            ),
          ),
          Effect.asVoid,
        ),
        () => effect,
        () =>
          Ref.update(devinPlanState, (current) => ({
            ...current,
            suppressQuotaProbeCount: Math.max(0, current.suppressQuotaProbeCount - 1),
          })),
      );
    const withAuthTransition = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      isDevin ? withDevinAuthTransition(effect) : bumpAuthGeneration.pipe(Effect.andThen(effect));
    const withLogoutAttempt = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      isDevin ? withDevinAuthTransition(effect) : effect;
    const isPreparedDevinCheckCurrent = (
      current: DevinPlanUsageState,
      prepared: DevinPreparedCheck,
    ): boolean =>
      !prepared.supersededAtPrepare &&
      current.authGeneration === prepared.authGeneration &&
      current.statusClearId === prepared.statusClearId &&
      (prepared.suppressed ||
        (current.suppressQuotaProbeCount === 0 && current.pendingStatusClear === null));
    const isDevinCheckCurrent = (
      current: DevinPlanUsageState,
      ownership: DevinCheckOwnership,
    ): boolean =>
      current.authGeneration === ownership.authGeneration &&
      current.planGeneration === ownership.planGeneration &&
      current.statusClearId === ownership.statusClearId &&
      (ownership.suppressed ||
        (current.suppressQuotaProbeCount === 0 && current.pendingStatusClear === null));
    const awaitPendingStatusClear: Effect.Effect<void> = Ref.get(devinPlanState).pipe(
      Effect.flatMap((current) =>
        current.pendingStatusClear === null
          ? Effect.void
          : Deferred.await(current.pendingStatusClear.done).pipe(
              Effect.andThen(awaitPendingStatusClear),
            ),
      ),
    );
    const runUntilSuperseded = <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      signal: Deferred.Deferred<void>,
    ): Effect.Effect<Option.Option<A>, E, R> =>
      Effect.raceFirst(
        effect.pipe(Effect.asSome),
        Deferred.await(signal).pipe(Effect.as(Option.none<A>())),
      );
    const supersededCommit: ManagedProvider.ManagedProviderCheckResult = {
      resolveAtCommit: () => undefined,
    };
    const stripUsageLimits = (provider: ServerProvider): ServerProvider => {
      if (provider.usageLimits === undefined) return provider;
      const { usageLimits: _dropped, ...withoutLimits } = provider;
      return withoutLimits;
    };
    const composeDevinSnapshot = (
      provider: ServerProvider,
      plan: ServerProviderUsageLimits | undefined,
      planAuthRejected: boolean,
      confirmed: boolean,
      failures: ReadonlyArray<UsageLimitBreakerEntry>,
      nowMs: number,
    ): ServerProvider => {
      if (!isDevin || !isDevinUsageEligible(provider)) {
        return stripUsageLimits(provider);
      }
      const projectedProvider =
        (planAuthRejected || !confirmed) && provider.auth.status === "authenticated"
          ? { ...provider, auth: { ...provider.auth, status: "unknown" as const } }
          : provider;
      const usageLimits = composeDevinUsageLimits({
        plan,
        failures,
        checkedAt: projectedProvider.checkedAt,
        nowMs,
      });
      return usageLimits === undefined
        ? stripUsageLimits(projectedProvider)
        : { ...projectedProvider, usageLimits };
    };
    const syncDevinPlanUsage = Effect.fn("AcpRegistryDriver.syncDevinPlanUsage")(function* (
      provider: ServerProvider,
      ownership: DevinCheckOwnership,
      onRejectionCommitted?: (owner: DevinCheckOwnership) => void,
    ): Effect.fn.Return<
      | { readonly superseded: true }
      | {
          readonly superseded: false;
          readonly ownership: DevinCheckOwnership;
          readonly provider: ServerProvider;
          readonly onAcceptAction: "none" | "clearPlan" | "rotateStatusClear";
          readonly acceptedPlan?: {
            readonly plan: ServerProviderUsageLimits;
            readonly credentialFingerprint: string;
          };
        }
    > {
      const beforeLookup = yield* Ref.get(devinPlanState);
      if (!isDevinCheckCurrent(beforeLookup, ownership)) {
        return { superseded: true as const };
      }
      if (ownership.suppressed) {
        return { superseded: false as const, ownership, provider, onAcceptAction: "none" as const };
      }
      if (!isDevinUsageEligible(provider)) {
        return {
          superseded: false as const,
          ownership,
          provider,
          onAcceptAction: "clearPlan" as const,
        };
      }
      const guardedHttpClient = httpClient.pipe(
        HttpClient.mapRequestEffect((request) =>
          Ref.get(devinPlanState).pipe(
            Effect.flatMap((current) =>
              isDevinCheckCurrent(current, ownership)
                ? Effect.succeed(request)
                : Effect.fail(
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.TransportError({
                        request,
                        description: "Devin plan usage check superseded before HTTP dispatch",
                      }),
                    }),
                  ),
            ),
          ),
        ),
      );
      const usageResult = yield* runUntilSuperseded(
        readDevinPlanUsage({
          environment: processEnvironment,
          clientVersion: provider.version ?? undefined,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, guardedHttpClient),
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.Platform, hostPlatform),
          Effect.provideService(HostProcess.HomeDirectory, hostHomeDirectory),
        ),
        ownership.authTransitionSignal,
      );
      if (Option.isNone(usageResult)) {
        return { superseded: true as const };
      }
      const result = usageResult.value;
      const beforePermit = yield* Ref.get(devinPlanState);
      if (!isDevinCheckCurrent(beforePermit, ownership)) {
        return { superseded: true as const };
      }
      const applyResolvedPlan = (current: DevinPlanUsageState) => {
        if (!isDevinCheckCurrent(current, ownership)) {
          return [null, current] as const;
        }
        const resolved = resolveDevinPlanUsageLimits({
          previous: current.plan,
          result,
        });
        const nextPlanAuthRejected = result.status === "unauthorized";
        const planChanged =
          resolved.authChanged ||
          resolved.usageLimits !== current.plan ||
          nextPlanAuthRejected !== current.planAuthRejected;
        const nextAuthGeneration = resolved.authChanged
          ? current.authGeneration + 1
          : current.authGeneration;
        const nextPlanGeneration = planChanged
          ? current.planGeneration + 1
          : current.planGeneration;
        const nextStatusClearId = resolved.authChanged ? Symbol() : current.statusClearId;
        return [
          {
            ...ownership,
            authGeneration: nextAuthGeneration,
            planGeneration: nextPlanGeneration,
            statusClearId: nextStatusClearId,
          },
          {
            ...current,
            authGeneration: nextAuthGeneration,
            planGeneration: nextPlanGeneration,
            statusClearId: nextStatusClearId,
            plan: resolved.usageLimits,
            planAuthRejected: nextPlanAuthRejected,
          },
        ] as const;
      };
      if (result.status === "unauthorized") {
        const accepted = yield* authUpdateSemaphore.withPermit(
          Effect.gen(function* () {
            const updated = yield* Ref.modify(devinPlanState, applyResolvedPlan);
            if (updated !== null) {
              onRejectionCommitted?.(updated);
              yield* confirmedAuthentication.set(false);
            }
            return updated;
          }),
        );
        if (accepted === null) {
          return { superseded: true as const };
        }
        const afterPersist = yield* Ref.get(devinPlanState);
        if (!isDevinCheckCurrent(afterPersist, accepted)) {
          return { superseded: true as const };
        }
        return {
          superseded: false as const,
          ownership: accepted,
          provider:
            provider.auth.status === "authenticated"
              ? { ...provider, auth: { ...provider.auth, status: "unknown" as const } }
              : provider,
          onAcceptAction: "rotateStatusClear" as const,
        };
      }
      const accepted = yield* Ref.modify(devinPlanState, applyResolvedPlan);
      if (accepted === null) {
        return { superseded: true as const };
      }
      return {
        superseded: false as const,
        ownership: accepted,
        provider,
        onAcceptAction: "none" as const,
        ...(result.status === "ok"
          ? {
              acceptedPlan: {
                plan: result.usageLimits,
                credentialFingerprint: result.credentialFingerprint,
              },
            }
          : {}),
      };
    });
    const withLiveRuntimeState = Effect.fn("AcpRegistryDriver.withLiveRuntimeState")(function* (
      input: ServerProvider,
    ) {
      const provider =
        input.enabled &&
        input.installed &&
        input.auth.status === "unknown" &&
        (yield* confirmedAuthentication.get)
          ? { ...input, auth: { ...input.auth, status: "authenticated" as const } }
          : input;
      return yield* Option.isNone(runtimeCoordinator)
        ? Effect.succeed(provider)
        : Effect.all({
            commands: runtimeCoordinator.value.getAvailableCommands(instanceId),
            configuration: runtimeCoordinator.value.getLiveConfiguration(instanceId),
            authAction: runtimeCoordinator.value.getUrlAuthAction(instanceId),
          }).pipe(
            Effect.flatMap(({ commands, configuration, authAction }) => {
              const withCommands = applyAcpRegistryAvailableCommands(provider, commands);
              return Option.match(configuration, {
                onNone: () => Effect.succeed(withCommands),
                onSome: (liveConfiguration) =>
                  applyLiveConfiguration(withCommands, liveConfiguration),
              }).pipe(
                Effect.map((withConfiguration) =>
                  applyAcpRegistryUrlAuthAction(withConfiguration, authAction),
                ),
              );
            }),
          );
    });
    // A local executable's version comes only from probing it, so readiness checks reuse the last report.
    const reportedLocalVersion = yield* Ref.make<string | null>(null);
    const checkBaseProvider = checkAcpRegistryProviderReadiness(readinessInput).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.flatMap((provider) =>
        Ref.get(reportedLocalVersion).pipe(
          Effect.map((version) =>
            provider.installed && provider.version === null && version !== null
              ? { ...provider, version }
              : provider,
          ),
        ),
      ),
    );
    const prepareDevinCheck: Effect.Effect<DevinPreparedCheck> = Ref.get(devinPlanState).pipe(
      Effect.map((startState) => {
        const suppressed = startState.suppressQuotaProbeCount > 0;
        return {
          authGeneration: startState.authGeneration,
          statusClearId: startState.statusClearId,
          suppressed,
          supersededAtPrepare: !suppressed && startState.pendingStatusClear !== null,
        };
      }),
    );
    const checkDevinProvider = Effect.fn("AcpRegistryDriver.checkDevinProvider")(function* (
      prepared: DevinPreparedCheck,
    ): Effect.fn.Return<ManagedProvider.ManagedProviderCheckResult> {
      const outcome = yield* DevinRefreshOutcome;
      let unacceptedRejection: DevinCheckOwnership | null = null;
      const releaseUnacceptedRejection = Effect.suspend(() => {
        const owner = unacceptedRejection;
        if (owner === null) return Effect.void;
        unacceptedRejection = null;
        return Ref.modify(devinPlanState, (current) =>
          isDevinCheckCurrent(current, owner)
            ? [true, { ...current, statusClearId: Symbol() }]
            : [false, current],
        ).pipe(Effect.flatMap((rotated) => (rotated ? notifyCurrentDevinSnapshot : Effect.void)));
      });
      return yield* Effect.gen(function* () {
        const markSuperseded = () => {
          if (outcome) outcome.superseded = true;
          return supersededCommit;
        };
        const startState = yield* Ref.get(devinPlanState);
        if (!isPreparedDevinCheckCurrent(startState, prepared)) {
          return markSuperseded();
        }
        let ownership: DevinCheckOwnership = {
          authGeneration: startState.authGeneration,
          planGeneration: startState.planGeneration,
          statusClearId: startState.statusClearId,
          suppressed: prepared.suppressed,
          authTransitionSignal: startState.authTransitionSignal,
        };
        const readinessResult = yield* runUntilSuperseded(
          checkBaseProvider,
          ownership.authTransitionSignal,
        );
        if (Option.isNone(readinessResult)) {
          return markSuperseded();
        }
        const afterReadiness = yield* Ref.get(devinPlanState);
        if (!isDevinCheckCurrent(afterReadiness, ownership)) {
          return markSuperseded();
        }
        const synced = yield* syncDevinPlanUsage(readinessResult.value, ownership, (owner) => {
          unacceptedRejection = owner;
        });
        if (synced.superseded) {
          return markSuperseded();
        }
        ownership = synced.ownership;
        const withLive = yield* withLiveRuntimeState(synced.provider);
        const afterLiveState = yield* Ref.get(devinPlanState);
        if (!isDevinCheckCurrent(afterLiveState, ownership)) {
          return markSuperseded();
        }
        const committedOwnership = ownership;
        const acceptedPlan = synced.acceptedPlan;
        const hasOnAccepted =
          synced.onAcceptAction !== "none" || (outcome !== undefined && acceptedPlan !== undefined);
        return {
          resolveAtCommit: () => {
            if (isDevinCheckCurrent(Ref.getUnsafe(devinPlanState), committedOwnership)) {
              return withLive;
            }
            if (outcome) outcome.superseded = true;
            return undefined;
          },
          ...(hasOnAccepted
            ? {
                onAccepted: Ref.modify(devinPlanState, (current) => {
                  if (!isDevinCheckCurrent(current, committedOwnership)) {
                    return [false, current] as const;
                  }
                  if (synced.onAcceptAction === "none") {
                    return [true, current] as const;
                  }
                  return [
                    true,
                    {
                      ...current,
                      ...(synced.onAcceptAction === "clearPlan"
                        ? {
                            planGeneration: current.planGeneration + 1,
                            plan: undefined,
                            planAuthRejected: false,
                          }
                        : {}),
                      statusClearId: Symbol(),
                    },
                  ] as const;
                }).pipe(
                  Effect.tap((accepted) =>
                    Effect.sync(() => {
                      if (!accepted) return;
                      unacceptedRejection = null;
                      if (outcome !== undefined && acceptedPlan !== undefined) {
                        outcome.acceptedReading = {
                          plan: acceptedPlan.plan,
                          credentialFingerprint: acceptedPlan.credentialFingerprint,
                          authGeneration: committedOwnership.authGeneration,
                          statusClearId: committedOwnership.statusClearId,
                        };
                      }
                    }),
                  ),
                  Effect.asVoid,
                ),
              }
            : {}),
        };
      }).pipe(
        Effect.onExit((exit) => (Exit.isFailure(exit) ? releaseUnacceptedRejection : Effect.void)),
      );
    });
    const checkProvider: ManagedProvider.ManagedProviderCheck = isDevin
      ? {
          prepare: prepareDevinCheck.pipe(Effect.map((prepared) => checkDevinProvider(prepared))),
        }
      : checkBaseProvider.pipe(Effect.flatMap(withLiveRuntimeState));
    const enrichProvider = checkAcpRegistryProviderStatus(
      {
        ...readinessInput,
        cwd: host.paths.cwd,
      },
      probeAcpRegistryConfiguration,
    ).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(SecureRandom.SecureRandom, random),
    );
    const enrichmentCache = yield* Ref.make<AcpRegistryEnrichmentCache>({
      generation: 0,
      entry: null,
    });
    const liveSnapshotSemaphore = yield* Semaphore.make(1);
    const invalidateEnrichmentCache = Ref.update(enrichmentCache, (current) => ({
      generation: current.generation + 1,
      entry: null,
    }));
    const enrichProviderCached = Effect.fn("AcpRegistryDriver.enrichProviderCached")(function* (
      baseSnapshot: ServerProvider,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const startAuthGeneration = (yield* Ref.get(devinPlanState)).authGeneration;
      const cacheState = yield* Ref.get(enrichmentCache);
      const cached = cacheState.entry;
      if (
        cached !== null &&
        (cached.authGeneration === undefined || cached.authGeneration === startAuthGeneration) &&
        isAcpRegistryCacheValid(
          cached,
          baseSnapshot.version,
          effectiveConfig.source === "local",
          now,
        )
      ) {
        return {
          provider: { ...cached.provider, checkedAt: baseSnapshot.checkedAt },
          generation: cacheState.generation,
          authGeneration: startAuthGeneration,
        };
      }
      const enriched = yield* enrichProvider;
      if (enriched.status === "ready") {
        const completedAt = yield* Clock.currentTimeMillis;
        const currentAuthGeneration = (yield* Ref.get(devinPlanState)).authGeneration;
        const currentCacheGeneration = (yield* Ref.get(enrichmentCache)).generation;
        if (
          currentAuthGeneration === startAuthGeneration &&
          currentCacheGeneration === cacheState.generation
        ) {
          if (effectiveConfig.source === "local") {
            yield* Ref.set(reportedLocalVersion, enriched.version);
          }
          yield* Ref.update(enrichmentCache, (current) =>
            current.generation === cacheState.generation
              ? {
                  ...current,
                  entry: {
                    provider: enriched,
                    expiresAt: completedAt + acpRegistryProbeTtlMs(enriched),
                    authGeneration: startAuthGeneration,
                  },
                }
              : current,
          );
        }
      }
      return {
        provider: enriched,
        generation: cacheState.generation,
        authGeneration: startAuthGeneration,
      };
    });
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* ManagedProvider.makeManagedServerProvider<
      ProviderSnapshotSettings<AcpRegistrySettings>
    >({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      // Inspection may fetch the registry when its disk cache is missing; creation must not wait on that.
      initialSnapshot: () => buildInitialAcpRegistrySnapshot(readinessInput),
      checkProvider,
      enrichSnapshot: Effect.fn("enrichSnapshot")(function ({
        snapshot,
        getSnapshot,
        publishSnapshot,
      }) {
        if (!snapshot.installed) return Effect.void;
        const publishEnrichment = (
          Option.isSome(runtimeCoordinator)
            ? runtimeCoordinator.value.runBackgroundProbe(
                effectiveConfig.source === "local"
                  ? `local:${instanceId}`
                  : effectiveConfig.agentId,
                enrichProviderCached(snapshot),
              )
            : enrichProviderCached(snapshot).pipe(Effect.asSome)
        ).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: ({ provider, generation, authGeneration }) =>
                liveSnapshotSemaphore.withPermit(
                  Effect.gen(function* () {
                    const isCurrentGeneration = (expectedAuthGeneration: number) =>
                      Effect.all({
                        cache: Ref.get(enrichmentCache),
                        auth: Ref.get(devinPlanState),
                      }).pipe(
                        Effect.map(
                          ({ cache, auth }) =>
                            cache.generation === generation &&
                            auth.authGeneration === expectedAuthGeneration,
                        ),
                      );
                    if (!(yield* isCurrentGeneration(authGeneration))) {
                      return;
                    }
                    const makePendingStatusClear = () => {
                      const pendingClearId = Symbol();
                      return Deferred.make<void>().pipe(
                        Effect.map((pendingDone) => ({
                          pendingClearId,
                          pendingDone,
                          release: Ref.modify(devinPlanState, (current) =>
                            current.pendingStatusClear?.statusClearId === pendingClearId
                              ? [
                                  true,
                                  {
                                    ...current,
                                    statusClearId: Symbol(),
                                    pendingStatusClear: null,
                                  },
                                ]
                              : [false, current],
                          ).pipe(
                            Effect.andThen(Deferred.succeed(pendingDone, undefined)),
                            Effect.asVoid,
                          ),
                        })),
                      );
                    };
                    if (provider.auth.status === "unauthenticated") {
                      const pending = isDevin ? yield* makePendingStatusClear() : null;
                      yield* Effect.gen(function* () {
                        const claimedAuthGeneration = yield* authUpdateSemaphore.withPermit(
                          Effect.gen(function* () {
                            const currentCache = yield* Ref.get(enrichmentCache);
                            if (currentCache.generation !== generation) {
                              return null;
                            }
                            const nextSignal = isDevin ? yield* Deferred.make<void>() : null;
                            const claimed = yield* Ref.modify(devinPlanState, (current) => {
                              if (current.authGeneration !== authGeneration) {
                                return [null, current] as const;
                              }
                              const nextGeneration = current.authGeneration + 1;
                              return [
                                {
                                  nextGeneration,
                                  previousSignal: current.authTransitionSignal,
                                  previousPending: current.pendingStatusClear,
                                },
                                {
                                  ...current,
                                  authGeneration: nextGeneration,
                                  planGeneration: current.planGeneration + 1,
                                  ...(pending !== null
                                    ? {
                                        statusClearId: pending.pendingClearId,
                                        pendingStatusClear: {
                                          statusClearId: pending.pendingClearId,
                                          done: pending.pendingDone,
                                        },
                                        plan: undefined,
                                        planAuthRejected: false,
                                        authTransitionSignal: nextSignal!,
                                      }
                                    : {}),
                                },
                              ] as const;
                            });
                            if (claimed === null) {
                              return null;
                            }
                            if (pending !== null) {
                              yield* Deferred.succeed(claimed.previousSignal, undefined);
                              if (claimed.previousPending !== null) {
                                yield* Deferred.succeed(claimed.previousPending.done, undefined);
                              }
                            }
                            yield* confirmedAuthentication.set(false);
                            return claimed.nextGeneration;
                          }),
                        );
                        if (claimedAuthGeneration === null) {
                          return;
                        }
                        // Persistence yielded; discard publication if auth or cache advanced meanwhile.
                        if (!(yield* isCurrentGeneration(claimedAuthGeneration))) {
                          return;
                        }
                        const enriched = yield* withLiveRuntimeState(provider);
                        if (!(yield* isCurrentGeneration(claimedAuthGeneration))) {
                          return;
                        }
                        yield* publishSnapshot(enriched);
                      }).pipe(Effect.ensuring(pending ? pending.release : Effect.void));
                      return;
                    }
                    const enriched = yield* withLiveRuntimeState(provider);
                    if (!(yield* isCurrentGeneration(authGeneration))) {
                      return;
                    }
                    if (isDevin && !isDevinUsageEligible(enriched)) {
                      const pending = yield* makePendingStatusClear();
                      yield* Effect.gen(function* () {
                        const nextSignal = yield* Deferred.make<void>();
                        const claimed = yield* Ref.modify(devinPlanState, (current) => {
                          if (current.authGeneration !== authGeneration) {
                            return [null, current] as const;
                          }
                          return [
                            {
                              previousSignal: current.authTransitionSignal,
                              previousPending: current.pendingStatusClear,
                            },
                            {
                              ...current,
                              planGeneration: current.planGeneration + 1,
                              statusClearId: pending.pendingClearId,
                              pendingStatusClear: {
                                statusClearId: pending.pendingClearId,
                                done: pending.pendingDone,
                              },
                              plan: undefined,
                              planAuthRejected: false,
                              authTransitionSignal: nextSignal,
                            },
                          ] as const;
                        });
                        if (claimed === null) {
                          return;
                        }
                        yield* Deferred.succeed(claimed.previousSignal, undefined);
                        if (claimed.previousPending !== null) {
                          yield* Deferred.succeed(claimed.previousPending.done, undefined);
                        }
                        yield* publishSnapshot(enriched);
                      }).pipe(Effect.ensuring(pending.release));
                      return;
                    }
                    yield* publishSnapshot(enriched);
                  }),
                ),
            }),
          ),
        );
        if (Option.isNone(runtimeCoordinator)) return publishEnrichment;

        const publishLiveCommands = runtimeCoordinator.value.watchAvailableCommands(
          instanceId,
          ({ slashCommands, skills }) =>
            liveSnapshotSemaphore.withPermit(
              getSnapshot.pipe(
                Effect.flatMap((current) =>
                  publishSnapshot({
                    ...current,
                    slashCommands,
                    skills,
                  }),
                ),
              ),
            ),
        );
        const publishLiveConfiguration = runtimeCoordinator.value.watchLiveConfiguration(
          instanceId,
          (configuration) =>
            liveSnapshotSemaphore.withPermit(
              getSnapshot.pipe(
                Effect.flatMap((current) => applyLiveConfiguration(current, configuration)),
                Effect.tap(() =>
                  Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) =>
                      Ref.update(enrichmentCache, (cache) =>
                        updateAcpRegistryEnrichmentCache({
                          cache,
                          configuration,
                          customModels: effectiveConfig.customModels,
                          now,
                        }),
                      ),
                    ),
                  ),
                ),
                Effect.flatMap(publishSnapshot),
              ),
            ),
        );
        const publishUrlAuthAction = runtimeCoordinator.value.watchUrlAuthAction(
          instanceId,
          (action) =>
            liveSnapshotSemaphore.withPermit(
              getSnapshot.pipe(
                Effect.flatMap((current) =>
                  publishSnapshot(
                    applyAcpRegistryUrlAuthAction(current, Option.fromNullishOr(action)),
                  ),
                ),
              ),
            ),
        );
        return Effect.all(
          [publishEnrichment, publishLiveCommands, publishLiveConfiguration, publishUrlAuthAction],
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build the ACP Registry provider snapshot.",
            cause,
          }),
      ),
    );
    const devinChangesPubSub = isDevin
      ? yield* Effect.acquireRelease(PubSub.unbounded<ServerProvider>(), PubSub.shutdown)
      : null;
    const devinPublishSemaphore = yield* Semaphore.make(1);
    const devinPublishState = yield* Ref.make<DevinPublishState>({
      publishEpoch: 0,
      failureWatchEpoch: 0,
    });
    const lookupDevinUsageLimitFailures = Effect.fn(
      "AcpRegistryDriver.lookupDevinUsageLimitFailures",
    )(function* (provider: ServerProvider) {
      if (!isDevinUsageEligible(provider) || Option.isNone(runtimeCoordinator)) {
        return [] as ReadonlyArray<UsageLimitBreakerEntry>;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* runtimeCoordinator.value.getUsageLimitFailures(instanceId, nowMs);
    });
    // Failure-store lookups run outside devinPublishSemaphore so clears commit immediately;
    // final commits revalidate plan, auth generation, managed snapshot, and publish epoch.
    const publishDevinSnapshot = Effect.fn("AcpRegistryDriver.publishDevinSnapshot")(function* (
      provider: ServerProvider,
    ) {
      if (devinChangesPubSub === null) return;
      if ((yield* snapshot.getSnapshot) !== provider) return;
      const startState = yield* Ref.get(devinPlanState);
      const startPublishEpoch = (yield* Ref.get(devinPublishState)).publishEpoch;
      const failures = yield* lookupDevinUsageLimitFailures(provider);
      yield* devinPublishSemaphore.withPermit(
        Effect.gen(function* () {
          const currentState = yield* Ref.get(devinPlanState);
          const currentManaged = yield* snapshot.getSnapshot;
          const currentPublishEpoch = (yield* Ref.get(devinPublishState)).publishEpoch;
          if (
            currentState.authGeneration !== startState.authGeneration ||
            currentState.planGeneration !== startState.planGeneration ||
            currentManaged !== provider ||
            currentPublishEpoch !== startPublishEpoch
          ) {
            return;
          }
          const isConfirmed = yield* confirmedAuthentication.get;
          const nowMs = yield* Clock.currentTimeMillis;
          const composed = composeDevinSnapshot(
            currentManaged,
            currentState.plan,
            currentState.planAuthRejected,
            isConfirmed,
            failures,
            nowMs,
          );
          yield* Ref.update(devinPublishState, (current) => ({
            ...current,
            publishEpoch: current.publishEpoch + 1,
          }));
          yield* PubSub.publish(devinChangesPubSub, composed);
        }),
      );
    });
    const publishDevinFailureUpdate = Effect.fn("AcpRegistryDriver.publishDevinFailureUpdate")(
      function* (failures: ReadonlyArray<UsageLimitBreakerEntry>) {
        if (devinChangesPubSub === null) return;
        yield* devinPublishSemaphore.withPermit(
          Effect.gen(function* () {
            const currentManaged = yield* snapshot.getSnapshot;
            if (!isDevinUsageEligible(currentManaged)) return;
            const currentState = yield* Ref.get(devinPlanState);
            const isConfirmed = yield* confirmedAuthentication.get;
            const nowMs = yield* Clock.currentTimeMillis;
            const composed = composeDevinSnapshot(
              currentManaged,
              currentState.plan,
              currentState.planAuthRejected,
              isConfirmed,
              failures,
              nowMs,
            );
            yield* Ref.update(devinPublishState, (current) => ({
              publishEpoch: current.publishEpoch + 1,
              failureWatchEpoch: current.failureWatchEpoch + 1,
            }));
            yield* PubSub.publish(devinChangesPubSub, composed);
          }),
        );
      },
    );
    const readCurrentDevinSnapshot = Effect.fn("AcpRegistryDriver.readCurrentDevinSnapshot")(
      function* (preferredReading?: DevinAcceptedPlanReading): Effect.fn.Return<ServerProvider> {
        for (let attempt = 0; attempt < MAX_DEVIN_SNAPSHOT_READ_ATTEMPTS; attempt += 1) {
          const startManaged = yield* snapshot.getSnapshot;
          const startState = yield* Ref.get(devinPlanState);
          const startFailureWatchEpoch = (yield* Ref.get(devinPublishState)).failureWatchEpoch;
          const failures = yield* lookupDevinUsageLimitFailures(startManaged);
          const resolved = yield* devinPublishSemaphore.withPermit(
            Effect.gen(function* () {
              const currentManaged = yield* snapshot.getSnapshot;
              const currentState = yield* Ref.get(devinPlanState);
              const currentFailureWatchEpoch = (yield* Ref.get(devinPublishState))
                .failureWatchEpoch;
              const isFresh =
                currentManaged === startManaged &&
                currentState.authGeneration === startState.authGeneration &&
                currentState.planGeneration === startState.planGeneration &&
                currentFailureWatchEpoch === startFailureWatchEpoch;
              if (!isFresh && attempt + 1 < MAX_DEVIN_SNAPSHOT_READ_ATTEMPTS) {
                return null;
              }
              const isConfirmed = yield* confirmedAuthentication.get;
              const nowMs = yield* Clock.currentTimeMillis;
              const canUsePreferredReading =
                preferredReading !== undefined &&
                isDevinUsageEligible(currentManaged) &&
                !currentState.planAuthRejected &&
                currentState.authGeneration === preferredReading.authGeneration &&
                currentState.statusClearId === preferredReading.statusClearId &&
                currentState.pendingStatusClear === null &&
                currentState.suppressQuotaProbeCount === 0 &&
                currentState.plan?.credentialFingerprint === preferredReading.credentialFingerprint;
              return composeDevinSnapshot(
                currentManaged,
                canUsePreferredReading ? preferredReading.plan : currentState.plan,
                canUsePreferredReading ? false : currentState.planAuthRejected,
                isConfirmed,
                isFresh && isDevinUsageEligible(currentManaged) ? failures : [],
                nowMs,
              );
            }),
          );
          if (resolved !== null) {
            return resolved;
          }
        }
        return stripUsageLimits(yield* snapshot.getSnapshot);
      },
    );
    const publishCurrentDevinSnapshot =
      devinChangesPubSub === null
        ? Effect.void
        : snapshot.getSnapshot.pipe(
            Effect.flatMap((current) => publishDevinSnapshot(current)),
            Effect.ignoreCause({ log: true }),
          );
    notifyCurrentDevinSnapshot = publishCurrentDevinSnapshot;
    if (devinChangesPubSub !== null) {
      yield* Stream.runForEach(snapshot.streamChanges, (next) => publishDevinSnapshot(next)).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped({ startImmediately: true }),
      );
      if (Option.isSome(runtimeCoordinator)) {
        yield* runtimeCoordinator.value
          .watchUsageLimits(instanceId, publishDevinFailureUpdate)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);
      }
    }

    const provideAcpManagementServices = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        | AcpRegistrySupport.AcpRegistryCatalog
        | ChildProcessSpawner.ChildProcessSpawner
        | SecureRandom.SecureRandom
      >,
    ): Effect.Effect<A, E> => {
      const provided = effect.pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
      return Option.isSome(runtimeCoordinator)
        ? provided.pipe(
            Effect.provideService(
              AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
              runtimeCoordinator.value,
            ),
          )
        : provided;
    };

    const clearLiveState = (
      Option.isSome(runtimeCoordinator)
        ? runtimeCoordinator.value
            .clearLiveConfiguration(instanceId)
            .pipe(Effect.andThen(runtimeCoordinator.value.clearAvailableCommands(instanceId)))
        : Effect.void
    ).pipe(Effect.andThen(clearLearnedModels));
    const controller = yield* AcpRegistryAuth.makeAcpRegistryAuth({
      instanceId,
      settings: effectiveConfig,
      cwd: host.paths.cwd,
      environment: processEnvironment,
      onChanged: (authenticated) =>
        authenticated
          ? withAuthTransition(
              authUpdateSemaphore
                .withPermit(
                  confirmedAuthentication.set(true).pipe(Effect.andThen(bumpAuthGeneration)),
                )
                .pipe(Effect.andThen(liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache))),
            ).pipe(Effect.andThen(snapshot.refresh), Effect.asVoid)
          : withAuthTransition(
              authUpdateSemaphore
                .withPermit(confirmedAuthentication.set(false))
                .pipe(
                  Effect.andThen(clearLiveState),
                  Effect.andThen(liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache)),
                  Effect.andThen(snapshot.refresh),
                  Effect.asVoid,
                ),
            ),
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(SecureRandom.SecureRandom, random),
    );
    const auth = {
      ...controller,
      logout: ((stopSessions) =>
        withLogoutAttempt(
          controller.logout(stopSessions).pipe(Effect.ensuring(publishCurrentDevinSnapshot)),
        )) satisfies typeof controller.logout,
      invalidate: withAuthTransition(
        (controller.invalidate ?? Effect.void).pipe(
          Effect.andThen(authUpdateSemaphore.withPermit(confirmedAuthentication.set(false))),
          Effect.andThen(clearLiveState),
          Effect.andThen(liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache)),
          Effect.andThen(snapshot.refresh),
          Effect.asVoid,
          Effect.ensuring(publishCurrentDevinSnapshot),
        ),
      ),
    };
    const exposedSnapshot =
      devinChangesPubSub === null
        ? {
            ...snapshot,
            refresh: snapshot.refresh.pipe(
              Effect.tap(() => controller.refreshMethods ?? Effect.void),
            ),
          }
        : {
            ...snapshot,
            getSnapshot: readCurrentDevinSnapshot(),
            refresh: Effect.gen(function* () {
              const outcome: DevinRefreshOutcomeState = { superseded: false };
              yield* snapshot.refresh.pipe(Effect.provideService(DevinRefreshOutcome, outcome));
              if (outcome.superseded) {
                yield* awaitPendingStatusClear;
              } else {
                yield* controller.refreshMethods ?? Effect.void;
              }
              return yield* readCurrentDevinSnapshot(outcome.acceptedReading);
            }),
            refreshUsage: Effect.void,
            get streamChanges() {
              return Stream.fromPubSub(devinChangesPubSub);
            },
          };

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      auth,
      snapshot: exposedSnapshot,
      invalidateCaches: (Option.isSome(runtimeCoordinator)
        ? runtimeCoordinator.value.clearLiveConfiguration(instanceId)
        : Effect.void
      ).pipe(
        Effect.andThen(clearLearnedModels),
        Effect.andThen(liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache)),
      ),
      orchestrationAdapter,
      textGeneration: makeUnsupportedTextGeneration(),
      acpSessionManagement: {
        listSessions: ({ cwd, cursor }) =>
          provideAcpManagementServices(
            listAcpRegistrySessions({
              instanceId,
              settings: effectiveConfig,
              cwd,
              environment: processEnvironment,
              ...(cursor === undefined ? {} : { cursor }),
            }),
          ),
        deleteSession: ({ cwd, sessionId }) =>
          provideAcpManagementServices(
            deleteAcpRegistrySession({
              instanceId,
              settings: effectiveConfig,
              cwd,
              environment: processEnvironment,
              sessionId,
            }),
          ),
        listProviders: (cwd) =>
          provideAcpManagementServices(
            listAcpRegistryProviders({
              instanceId,
              settings: effectiveConfig,
              cwd,
              environment: processEnvironment,
            }),
          ),
        setProvider: ({ cwd, providerId, apiType, baseUrl, headers }) =>
          provideAcpManagementServices(
            setAcpRegistryProvider({
              instanceId,
              settings: effectiveConfig,
              cwd,
              environment: processEnvironment,
              providerId,
              apiType,
              baseUrl,
              ...(headers === undefined ? {} : { headers }),
            }),
          ).pipe(Effect.tap(() => liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache))),
        disableProvider: ({ cwd, providerId }) =>
          provideAcpManagementServices(
            disableAcpRegistryProvider({
              instanceId,
              settings: effectiveConfig,
              cwd,
              environment: processEnvironment,
              providerId,
            }),
          ).pipe(Effect.tap(() => liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache))),
        logout: (cwd) => {
          const logout = withLogoutAttempt(
            logoutAcpRegistry({
              instanceId,
              settings: effectiveConfig,
              cwd,
              environment: processEnvironment,
            }).pipe(
              Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(SecureRandom.SecureRandom, random),
              Effect.tap(() =>
                authUpdateSemaphore.withPermit(
                  bumpAuthGeneration.pipe(Effect.andThen(confirmedAuthentication.set(false))),
                ),
              ),
              Effect.tap(() =>
                liveSnapshotSemaphore.withPermit(
                  invalidateEnrichmentCache.pipe(
                    Effect.andThen(
                      Option.isSome(runtimeCoordinator)
                        ? Effect.all(
                            [
                              runtimeCoordinator.value.clearAvailableCommands(instanceId),
                              runtimeCoordinator.value.clearLiveConfiguration(instanceId),
                            ],
                            { concurrency: "unbounded", discard: true },
                          )
                        : Effect.void,
                    ),
                  ),
                ),
              ),
              Effect.tap(() => (isDevin ? snapshot.refresh.pipe(Effect.asVoid) : Effect.void)),
              Effect.ensuring(publishCurrentDevinSnapshot),
            ),
          );
          return Option.isSome(runtimeCoordinator)
            ? logout.pipe(
                Effect.provideService(
                  AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
                  runtimeCoordinator.value,
                ),
              )
            : logout;
        },
      },
    } satisfies ProviderInstance;
  }),
};
