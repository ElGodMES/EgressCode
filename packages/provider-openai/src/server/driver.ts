import {
  ProviderSetupError,
  TextGenerationError,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
} from "@egresscode/contracts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@egresscode/provider-core/server/driver";
import { ProviderDriverError } from "@egresscode/provider-core/server/errors";
import { withInstanceIdentity } from "@egresscode/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@egresscode/provider-core/server/maintenanceResolver";
import {
  makeManagedServerProvider,
  type ManagedProviderCheckEffect,
} from "@egresscode/provider-core/server/managedProvider";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import type { ManagedServerProvider } from "@egresscode/provider-core/server/snapshot";
import {
  buildServerProvider,
  type ServerProviderDraft,
} from "@egresscode/provider-core/server/snapshotProbe";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@egresscode/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@egresscode/provider-core/server/textGeneration";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import { OPENAI_DRIVER_KIND } from "../client.ts";
import { OpenAISettings } from "../settings.ts";
import { makeOpenAIAdapterV2, OPENAI_PROVIDER_CAPABILITIES_V2 } from "./adapter.ts";
import {
  OpenAIAccounting,
  toServerProviderUsageLimits,
  type OpenAIAccountingService,
  type OpenAISpendSnapshot,
} from "./accounting.ts";

export { OPENAI_PROVIDER_CAPABILITIES_V2 };
import { makeOpenAIAuth, type OpenAIAuth, type OpenAIVerifiedConnection } from "./auth.ts";
import type { OpenAIDiscoveredModel } from "./catalog.ts";
import {
  formatOpenAITargetLabel,
  normalizeOpenAIConnectionTarget,
  type OpenAIConnectionTarget,
  type OpenAISdkError,
} from "./sdk.ts";
import { openAIUsageReader, type OpenAIUsageReaderEnv } from "./usage.ts";

const decodeOpenAISettings = Schema.decodeSync(OpenAISettings);

const MAINTENANCE_CAPABILITIES = makeManualOnlyProviderMaintenanceCapabilities({
  provider: OPENAI_DRIVER_KIND,
  packageName: null,
});

const OPENAI_PRESENTATION = {
  displayName: "OpenAI API",
  supportsConversationRollback: true,
  showInteractionModeToggle: true,
  reportsContextWindow: true,
} as const;

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "OpenAI API does not provide automatic application text generation.",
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
})();

export interface OpenAIAdapterRuntimeContext {
  readonly instanceId: ProviderInstanceId;
  readonly config: OpenAISettings;
  readonly target: OpenAIConnectionTarget;
  readonly auth: OpenAIAuth;
  readonly accounting?: OpenAIAccountingService | undefined;
  readonly getModels: () => ReadonlyArray<ServerProviderModel>;
  readonly getDiscoveredCatalog: () => ReadonlyArray<OpenAIDiscoveredModel>;
}

/** Composable factory hook for plugging in the Responses V2 runtime adapter. */
export type OpenAIAdapterFactory<R = never> = (
  context: OpenAIAdapterRuntimeContext,
) => Effect.Effect<
  ProviderAdapter.ProviderAdapterV2["Service"],
  ProviderDriverError,
  R | Scope.Scope
>;

function classifyFailureSnapshot(
  error: OpenAISdkError,
  hasStoredCredential: boolean,
): {
  readonly status: "error";
  readonly auth: ServerProviderAuth;
  readonly message: string;
} {
  const isUnauthenticated =
    error.kind === "rejected" ||
    error.kind === "restricted" ||
    error.kind === "credit_exhausted" ||
    error.kind === "spend_limit_reached" ||
    error.kind === "invalid_target" ||
    error.kind === "invalid_api_key" ||
    error.kind === "corrupt_credentials";
  return {
    status: "error",
    auth: {
      status: isUnauthenticated ? "unauthenticated" : "unknown",
      canLogout: hasStoredCredential,
    },
    message: error.detail,
  };
}

function buildVerifiedSnapshotDraft(
  checkedAt: string,
  connection: OpenAIVerifiedConnection,
): ServerProviderDraft {
  const models = connection.catalog.map((entry) => entry.serverModel);
  const targetWorkspace = connection.target.projectId ?? connection.target.organizationId;
  const auth: ServerProviderAuth = {
    status: "authenticated",
    type: "api-key",
    label: formatOpenAITargetLabel(connection.target),
    canLogout: true,
    ...(targetWorkspace ? { workspaceId: targetWorkspace } : {}),
  };

  if (models.length === 0) {
    return buildServerProvider({
      presentation: OPENAI_PRESENTATION,
      enabled: true,
      checkedAt,
      models: [],
      probe: {
        installed: true,
        version: null,
        status: "warning",
        auth,
        message:
          "Connected to OpenAI API, but this project has no supported priced Responses models available.",
      },
    });
  }

  return buildServerProvider({
    presentation: OPENAI_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    probe: {
      installed: true,
      version: null,
      status: "ready",
      auth,
    },
  });
}

function areUsageLimitsDataEquivalent(
  left: ServerProviderUsageLimits | undefined,
  right: ServerProviderUsageLimits | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  const { checkedAt: _leftCheckedAt, ...leftData } = left;
  const { checkedAt: _rightCheckedAt, ...rightData } = right;
  return Equal.equals(leftData, rightData);
}

function computeOverlaidSnapshot(input: {
  readonly base: ServerProvider;
  readonly baseBudgetSeq: number;
  readonly budget: ServerProviderUsageLimits | undefined;
  readonly budgetSeq: number;
  readonly previousPublishedLimits?: ServerProviderUsageLimits | undefined;
}): ServerProvider {
  const { base, baseBudgetSeq, budget, budgetSeq, previousPublishedLimits } = input;
  if (!base.enabled || base.auth.status !== "authenticated") {
    if (base.usageLimits === undefined) return base;
    const { usageLimits: _discard, ...withoutLimits } = base;
    return withoutLimits;
  }
  const nextLimits =
    budget !== undefined && budgetSeq > baseBudgetSeq ? budget : (base.usageLimits ?? budget);
  if (nextLimits === undefined) {
    return base;
  }
  // Keep the published usageLimits when only checkedAt changed so equivalent seeds do not duplicate.
  const stableLimits =
    previousPublishedLimits !== undefined &&
    areUsageLimitsDataEquivalent(previousPublishedLimits, nextLimits)
      ? previousPublishedLimits
      : nextLimits;
  if (Equal.equals(base.usageLimits, stableLimits)) {
    return base;
  }
  return { ...base, usageLimits: stableLimits };
}

export type OpenAIDriverEnv = ProviderHost.ProviderHost | SecureRandom.SecureRandom;
export type OpenAIUsageEnv = OpenAIUsageReaderEnv;

export function makeOpenAIDriver<R = never, UsageR = OpenAIUsageEnv>(options?: {
  readonly makeAdapter?: OpenAIAdapterFactory<R>;
  readonly usage?: ProviderDriver<OpenAISettings, OpenAIDriverEnv | R, UsageR>["usage"];
}): ProviderDriver<OpenAISettings, OpenAIDriverEnv | R, UsageR> {
  const usage =
    options?.usage ??
    (openAIUsageReader as unknown as ProviderDriver<
      OpenAISettings,
      OpenAIDriverEnv | R,
      UsageR
    >["usage"]);
  return {
    driverKind: OPENAI_DRIVER_KIND,
    metadata: {
      displayName: "OpenAI API",
      supportsMultipleInstances: true,
    },
    configSchema: OpenAISettings,
    defaultConfig: (): OpenAISettings => decodeOpenAISettings({}),
    ...(usage ? { usage } : {}),
    create: Effect.fn("OpenAIDriver.create")(function* ({
      instanceId,
      displayName,
      accentColor,
      enabled,
      config,
    }) {
      // Deliberately ignore provider instance and process environment variables so OpenAI API
      // never inherits unmanaged OPENAI_* or Codex credentials or base URLs.
      const effectiveConfig = { ...config, enabled } satisfies OpenAISettings;
      const accounting = Option.getOrUndefined(yield* Effect.serviceOption(OpenAIAccounting));
      const readUsageLimits = accounting
        ? accounting.snapshot({ scope: "application" }).pipe(
            Effect.map(toServerProviderUsageLimits),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined;
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: OPENAI_DRIVER_KIND,
        instanceId,
      });
      const stampIdentity = withInstanceIdentity({
        instanceId,
        driverKind: OPENAI_DRIVER_KIND,
        displayName: displayName ?? "OpenAI API",
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      const stampSnapshot = (draft: ServerProviderDraft) =>
        stampIdentity({
          ...draft,
          usageProviderKind: "openai",
          supportsTextGeneration: false,
          setup: { canAuthenticate: true, canInstall: false },
        });

      const driverScope = yield* Effect.scope;
      let discoveredCatalog: ReadonlyArray<OpenAIDiscoveredModel> = [];
      let verifiedFromAuth:
        | { readonly connection: OpenAIVerifiedConnection; readonly epoch: number }
        | undefined;
      let managedSnapshot: ManagedServerProvider | undefined;
      let currentBudgetSeq = 0;
      let nextBaseCommitSeq = 0;

      const refreshSnapshot = (operation: string, failureDetail: string) =>
        managedSnapshot
          ? managedSnapshot.refresh.pipe(
              Effect.asVoid,
              Effect.mapError(
                () =>
                  new ProviderSetupError({
                    instanceId,
                    operation,
                    detail: failureDetail,
                  }),
              ),
            )
          : Effect.void;

      const auth: OpenAIAuth = yield* makeOpenAIAuth({
        instanceId,
        enabled: effectiveConfig.enabled,
        rawTarget: {
          organizationId: effectiveConfig.organizationId,
          projectId: effectiveConfig.projectId,
        },
        onVerified: Effect.fn("OpenAIDriver.onVerified")(function* (connection, epoch) {
          const verifiedEpoch = epoch ?? auth.getCredentialEpoch();
          if (auth.getCredentialEpoch() !== verifiedEpoch) {
            return;
          }
          discoveredCatalog = connection.catalog;
          verifiedFromAuth = { connection, epoch: verifiedEpoch };
          yield* refreshSnapshot("start", "OpenAI API key was saved, but status refresh failed.");
        }),
        onLoggedOut: Effect.gen(function* () {
          discoveredCatalog = [];
          verifiedFromAuth = undefined;
          yield* refreshSnapshot(
            "logout",
            "OpenAI API key was removed, but status refresh failed.",
          );
        }),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: OPENAI_DRIVER_KIND,
              instanceId,
              detail: "Could not initialize OpenAI API credentials.",
              cause,
            }),
        ),
      );

      const buildInitialSnapshot = Effect.fn("OpenAIDriver.buildInitialSnapshot")(function* (
        settings: ProviderSnapshotSettings<OpenAISettings>,
      ) {
        const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
        if (!settings.provider.enabled) {
          return stampSnapshot(
            buildServerProvider({
              presentation: OPENAI_PRESENTATION,
              enabled: false,
              checkedAt,
              models: [],
              probe: {
                installed: true,
                version: null,
                status: "warning",
                auth: { status: "unknown", canLogout: false },
                message:
                  "OpenAI API is disabled. Enable it to connect a project API key and discover models.",
              },
            }),
          );
        }

        const storedExists = yield* auth.hasStoredCredential;
        return stampSnapshot(
          buildServerProvider({
            presentation: OPENAI_PRESENTATION,
            enabled: true,
            checkedAt,
            models: [],
            probe: {
              installed: true,
              version: null,
              status: "warning",
              auth: {
                status: storedExists ? "unknown" : "unauthenticated",
                canLogout: storedExists,
              },
              message: storedExists
                ? "Checking OpenAI API connection..."
                : "Add an OpenAI project API key to connect. Direct API usage draws from API grants or purchased credits, separate from Codex.",
            },
          }),
        );
      });

      const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
      const initialSettings = yield* snapshotSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: OPENAI_DRIVER_KIND,
              instanceId,
              detail: "Failed to build OpenAI API snapshot.",
              cause,
            }),
        ),
      );
      const initialBaseSnapshot = yield* buildInitialSnapshot(initialSettings);

      const overlaidChangesPubSub = yield* Effect.acquireRelease(
        PubSub.unbounded<ServerProvider>(),
        PubSub.shutdown,
      );
      const publishSemaphore = yield* Semaphore.make(1);
      const budgetSubSemaphore = yield* Semaphore.make(1);
      let activeBudgetSubScope: Scope.Closeable | null = null;
      const overlaidStateRef = yield* Ref.make<{
        readonly base: ServerProvider;
        readonly baseCommitSeq: number;
        readonly baseBudgetSeq: number;
        readonly budget: ServerProviderUsageLimits | undefined;
        readonly budgetSeq: number;
        readonly published: ServerProvider;
        readonly lastEmitted: ServerProvider;
      }>({
        base: initialBaseSnapshot,
        baseCommitSeq: 0,
        baseBudgetSeq: 0,
        budget: undefined,
        budgetSeq: 0,
        published: initialBaseSnapshot,
        lastEmitted: initialBaseSnapshot,
      });

      const emitLatest = publishSemaphore.withPermits(1)(
        Ref.modify(overlaidStateRef, (state) => {
          if (Equal.equals(state.lastEmitted, state.published)) {
            return [null, state] as const;
          }
          return [state.published, { ...state, lastEmitted: state.published }] as const;
        }).pipe(
          Effect.flatMap((toEmit) =>
            toEmit !== null ? PubSub.publish(overlaidChangesPubSub, toEmit) : Effect.void,
          ),
        ),
      );

      const applyBudgetSnapshot = Effect.fn("OpenAIDriver.applyBudgetSnapshot")(function* (
        spendSnapshot: OpenAISpendSnapshot,
      ) {
        const nextBudget = toServerProviderUsageLimits(spendSnapshot);
        yield* Ref.update(overlaidStateRef, (state) => {
          if (!state.base.enabled || state.base.auth.status !== "authenticated") {
            return state;
          }
          const nextBudgetSeq = state.budgetSeq + 1;
          currentBudgetSeq = nextBudgetSeq;
          const nextPublished = computeOverlaidSnapshot({
            base: state.base,
            baseBudgetSeq: state.baseBudgetSeq,
            budget: nextBudget,
            budgetSeq: nextBudgetSeq,
            previousPublishedLimits: state.published.usageLimits,
          });
          return {
            ...state,
            budget: nextBudget,
            budgetSeq: nextBudgetSeq,
            published: nextPublished,
          };
        });
        yield* emitLatest;
      });

      const stopBudgetSubscription = budgetSubSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const scope = activeBudgetSubScope;
          activeBudgetSubScope = null;
          if (scope !== null) {
            yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
          }
          // Discard cached budget when unauthenticated/disabled so stale limits never reattach.
          yield* Ref.update(overlaidStateRef, (state) =>
            !state.base.enabled || state.base.auth.status !== "authenticated"
              ? { ...state, budget: undefined }
              : state,
          );
        }),
      );

      const ensureBudgetSubscription = budgetSubSemaphore.withPermits(1)(
        Effect.gen(function* () {
          if (activeBudgetSubScope !== null || !accounting?.budgetChanges) {
            return;
          }
          const latestState = yield* Ref.get(overlaidStateRef);
          if (!latestState.base.enabled || latestState.base.auth.status !== "authenticated") {
            return;
          }
          const subScope = yield* Scope.fork(driverScope);
          activeBudgetSubScope = subScope;
          yield* accounting.budgetChanges.pipe(
            Stream.runForEach(applyBudgetSnapshot),
            Effect.ignoreCause({ log: true }),
            Effect.forkIn(subScope, { startImmediately: true }),
          );
        }),
      );

      const syncBaseSnapshot = Effect.fn("OpenAIDriver.syncBaseSnapshot")(function* (input: {
        readonly base: ServerProvider;
        readonly baseCommitSeq: number;
        readonly baseBudgetSeq: number;
      }) {
        const accepted = yield* Ref.modify(overlaidStateRef, (state) => {
          if (input.baseCommitSeq < state.baseCommitSeq) {
            return [false, state] as const;
          }
          const authenticated = input.base.enabled && input.base.auth.status === "authenticated";
          const effectiveBudget = authenticated ? state.budget : undefined;
          const nextPublished = computeOverlaidSnapshot({
            base: input.base,
            baseBudgetSeq: input.baseBudgetSeq,
            budget: effectiveBudget,
            budgetSeq: state.budgetSeq,
            previousPublishedLimits: authenticated ? state.published.usageLimits : undefined,
          });
          return [
            true,
            {
              ...state,
              base: input.base,
              baseCommitSeq: input.baseCommitSeq,
              baseBudgetSeq: input.baseBudgetSeq,
              budget: effectiveBudget,
              published: nextPublished,
            },
          ] as const;
        });

        if (!accepted) {
          return;
        }

        const latestBase = (yield* Ref.get(overlaidStateRef)).base;
        if (latestBase.enabled && latestBase.auth.status === "authenticated") {
          yield* ensureBudgetSubscription;
        } else {
          yield* stopBudgetSubscription;
        }

        yield* emitLatest;
      });

      const acceptCommittedSnapshot = Effect.fn("OpenAIDriver.acceptCommittedSnapshot")(
        function* (input: {
          readonly snapshot: ServerProvider;
          readonly baseBudgetSeq: number;
          readonly catalog: ReadonlyArray<OpenAIDiscoveredModel>;
          readonly clearVerifiedFromAuth?: boolean;
        }) {
          discoveredCatalog = input.catalog;
          if (input.clearVerifiedFromAuth) {
            verifiedFromAuth = undefined;
          }
          yield* syncBaseSnapshot({
            base: input.snapshot,
            baseCommitSeq: ++nextBaseCommitSeq,
            baseBudgetSeq: input.baseBudgetSeq,
          });
        },
      );

      const checkProvider: ManagedProviderCheckEffect = Effect.gen(function* () {
        const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
        if (!effectiveConfig.enabled) {
          const nextSnapshot = stampSnapshot(
            buildServerProvider({
              presentation: OPENAI_PRESENTATION,
              enabled: false,
              checkedAt,
              models: [],
              probe: {
                installed: true,
                version: null,
                status: "warning",
                auth: { status: "unknown", canLogout: false },
                message:
                  "OpenAI API is disabled. Enable it to connect a project API key and discover models.",
              },
            }),
          );
          return {
            resolveAtCommit: () => nextSnapshot,
            onAccepted: acceptCommittedSnapshot({
              snapshot: nextSnapshot,
              baseBudgetSeq: 0,
              catalog: [],
              clearVerifiedFromAuth: true,
            }),
          };
        }

        // Reuse the fresh verification result produced by an auth flow just milliseconds ago
        // to avoid an immediate duplicate models.list round-trip.
        const freshAuthConnection = verifiedFromAuth;
        verifiedFromAuth = undefined;
        if (freshAuthConnection) {
          if (auth.getCredentialEpoch() !== freshAuthConnection.epoch) {
            return {
              resolveAtCommit: () => undefined,
            };
          }
          const budgetSeqBeforeRead = currentBudgetSeq;
          const usageLimits = yield* readUsageLimits;
          const nextSnapshot = stampSnapshot({
            ...buildVerifiedSnapshotDraft(checkedAt, freshAuthConnection.connection),
            ...(usageLimits ? { usageLimits } : {}),
          });
          return {
            resolveAtCommit: () =>
              auth.getCredentialEpoch() === freshAuthConnection.epoch ? nextSnapshot : undefined,
            onAccepted: acceptCommittedSnapshot({
              snapshot: nextSnapshot,
              baseBudgetSeq: budgetSeqBeforeRead,
              catalog: freshAuthConnection.connection.catalog,
            }),
          };
        }

        const verification = yield* auth.verifyStoredCredential;
        if (verification.status === "stale") {
          return {
            resolveAtCommit: () => undefined,
          };
        }

        if (verification.status === "missing") {
          const epochAtMissing = auth.getCredentialEpoch();
          const nextSnapshot = stampSnapshot(
            buildServerProvider({
              presentation: OPENAI_PRESENTATION,
              enabled: true,
              checkedAt,
              models: [],
              probe: {
                installed: true,
                version: null,
                status: "warning",
                auth: { status: "unauthenticated", canLogout: false },
                message:
                  "Add an OpenAI project API key to connect. Direct API usage draws from API grants or purchased credits, separate from Codex.",
              },
            }),
          );
          return {
            resolveAtCommit: () =>
              auth.getCredentialEpoch() === epochAtMissing ? nextSnapshot : undefined,
            onAccepted: acceptCommittedSnapshot({
              snapshot: nextSnapshot,
              baseBudgetSeq: 0,
              catalog: [],
            }),
          };
        }

        if (verification.status === "failed") {
          const epochAtFailure = auth.getCredentialEpoch();
          const failure = classifyFailureSnapshot(
            verification.error,
            verification.hasStoredCredential,
          );
          const nextSnapshot = stampSnapshot(
            buildServerProvider({
              presentation: OPENAI_PRESENTATION,
              enabled: true,
              checkedAt,
              models: [],
              probe: {
                installed: true,
                version: null,
                status: failure.status,
                auth: failure.auth,
                message: failure.message,
              },
            }),
          );
          return {
            resolveAtCommit: () =>
              auth.getCredentialEpoch() === epochAtFailure ? nextSnapshot : undefined,
            onAccepted: acceptCommittedSnapshot({
              snapshot: nextSnapshot,
              baseBudgetSeq: 0,
              catalog: [],
            }),
          };
        }

        const budgetSeqBeforeRead = currentBudgetSeq;
        const usageLimits = yield* readUsageLimits;
        const nextSnapshot = stampSnapshot({
          ...buildVerifiedSnapshotDraft(checkedAt, verification.connection),
          ...(usageLimits ? { usageLimits } : {}),
        });
        return {
          resolveAtCommit: () =>
            auth.getCredentialEpoch() === verification.epoch ? nextSnapshot : undefined,
          onAccepted: acceptCommittedSnapshot({
            snapshot: nextSnapshot,
            baseBudgetSeq: budgetSeqBeforeRead,
            catalog: verification.connection.catalog,
          }),
        };
      });

      const innerSnapshot: ManagedServerProvider = yield* makeManagedServerProvider<
        ProviderSnapshotSettings<OpenAISettings>
      >({
        resolveMaintenance: () => Effect.succeed(MAINTENANCE_CAPABILITIES),
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: () => Effect.succeed(initialBaseSnapshot),
        checkProvider,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: OPENAI_DRIVER_KIND,
              instanceId,
              detail: "Failed to build OpenAI API snapshot.",
              cause,
            }),
        ),
      );

      const snapshot: ManagedServerProvider = {
        resolveMaintenance: innerSnapshot.resolveMaintenance,
        getSnapshot: Ref.get(overlaidStateRef).pipe(Effect.map((state) => state.published)),
        ...(innerSnapshot.isAwaitingFirstCheck !== undefined
          ? { isAwaitingFirstCheck: innerSnapshot.isAwaitingFirstCheck }
          : {}),
        // Every accepted commit already synced inside checkProvider.onAccepted under innerSnapshot's lock.
        refresh: innerSnapshot.refresh.pipe(
          Effect.andThen(Ref.get(overlaidStateRef).pipe(Effect.map((state) => state.published))),
        ),
        ...(innerSnapshot.refreshUsage !== undefined
          ? { refreshUsage: innerSnapshot.refreshUsage }
          : {}),
        applyUsageLimits: innerSnapshot.applyUsageLimits,
        get streamChanges() {
          return Stream.fromPubSub(overlaidChangesPubSub);
        },
      };
      managedSnapshot = snapshot;

      const normalizedTarget = yield* normalizeOpenAIConnectionTarget({
        organizationId: effectiveConfig.organizationId,
        projectId: effectiveConfig.projectId,
      }).pipe(Effect.orElseSucceed((): OpenAIConnectionTarget => ({})));

      const adapterContext: OpenAIAdapterRuntimeContext = {
        instanceId,
        config: effectiveConfig,
        target: normalizedTarget,
        auth,
        ...(accounting ? { accounting } : {}),
        getModels: () => discoveredCatalog.map((entry) => entry.serverModel),
        getDiscoveredCatalog: () => discoveredCatalog,
      };
      const orchestrationAdapter = options?.makeAdapter
        ? yield* options.makeAdapter(adapterContext)
        : yield* makeOpenAIAdapterV2(adapterContext);

      return {
        instanceId,
        driverKind: OPENAI_DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled: effectiveConfig.enabled,
        auth: auth.controller,
        snapshot,
        refreshModels: () =>
          snapshot.refresh.pipe(
            Effect.asVoid,
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: OPENAI_DRIVER_KIND,
                  instanceId,
                  detail: "Failed to refresh OpenAI API models.",
                  cause,
                }),
            ),
          ),
        invalidateCaches: Effect.sync(() => {
          discoveredCatalog = [];
          verifiedFromAuth = undefined;
        }),
        orchestrationAdapter,
        textGeneration: unsupportedTextGeneration,
      } satisfies ProviderInstance;
    }),
  };
}

export const OpenAIDriver: ProviderDriver<OpenAISettings, OpenAIDriverEnv, OpenAIUsageEnv> =
  makeOpenAIDriver();
