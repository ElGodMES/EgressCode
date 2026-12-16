import {
  GeminiSettings,
  ProviderSetupError,
  TextGenerationError,
  TrimmedNonEmptyString,
  type GeminiAuthMode,
  type ProviderAuthState,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
} from "@egresscode/contracts";
import type { ProviderAuthController } from "@egresscode/provider-core/server/auth";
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

import {
  GEMINI_MODEL_PROFILES,
  GeminiAccounting,
  toGeminiServerProviderUsageLimits,
  type GeminiModelProfile,
  type GeminiSpendSnapshot,
} from "../../usage/GeminiAccounting.ts";
import { makeGeminiAdapterV2 } from "../GeminiAdapterV2.ts";
import { makeGeminiAuth, type GeminiAuth, type GeminiVerifiedConnection } from "../GeminiAuth.ts";
import {
  countVertexTokens,
  GEMINI_DRIVER_KIND,
  GeminiClientError,
  GeminiTestTransport,
  redactGeminiSecrets,
  validateGeminiProjectId,
} from "../GeminiVertexClient.ts";

const decodeGeminiSettings = Schema.decodeSync(GeminiSettings);

const MAINTENANCE_CAPABILITIES = makeManualOnlyProviderMaintenanceCapabilities({
  provider: GEMINI_DRIVER_KIND,
  packageName: null,
});

const GEMINI_PRESENTATION = {
  displayName: "Gemini API",
  supportsConversationRollback: true,
  showInteractionModeToggle: true,
  reportsContextWindow: true,
} as const;

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Gemini API does not provide automatic application text generation.",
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

function toServerProviderModel(
  profile: GeminiModelProfile,
  isDefault: boolean,
): ServerProviderModel {
  return {
    slug: TrimmedNonEmptyString.make(profile.id),
    name: TrimmedNonEmptyString.make(profile.name),
    shortName: TrimmedNonEmptyString.make(profile.shortName),
    isCustom: false,
    ...(isDefault ? { isDefault: true } : {}),
    supportsTextGeneration: false,
    capabilities: { optionDescriptors: [] },
  };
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

function classifyVerificationFailure(
  error: GeminiClientError,
  authMode: GeminiAuthMode,
  hasStoredCredential = false,
): {
  readonly status: "warning" | "error";
  readonly auth: ServerProviderAuth;
  readonly message: string;
} {
  const canLogout = authMode === "api-key" && hasStoredCredential;
  if (error.kind === "missing_project_id") {
    return {
      status: "warning",
      auth: { status: "unauthenticated", canLogout: false },
      message: error.detail,
    };
  }
  const isUnauthenticated =
    error.kind === "adc_unavailable" ||
    error.kind === "unauthorized" ||
    error.kind === "forbidden" ||
    error.kind === "invalid_project_id" ||
    error.kind === "invalid_api_key" ||
    error.kind === "corrupt_credentials";
  return {
    status: "error",
    auth: {
      status: isUnauthenticated ? "unauthenticated" : "unknown",
      canLogout,
    },
    message: redactGeminiSecrets(error.detail),
  };
}

export type GeminiDriverEnv = ProviderHost.ProviderHost | SecureRandom.SecureRandom;

function makeGeminiDriver(): ProviderDriver<GeminiSettings, GeminiDriverEnv> {
  return {
    driverKind: GEMINI_DRIVER_KIND,
    metadata: {
      displayName: "Gemini API",
      supportsMultipleInstances: true,
    },
    configSchema: GeminiSettings,
    defaultConfig: (): GeminiSettings => decodeGeminiSettings({}),
    create: Effect.fn("GeminiDriver.create")(function* ({
      instanceId,
      displayName,
      accentColor,
      enabled,
      config,
    }): Effect.fn.Return<ProviderInstance, ProviderDriverError, Scope.Scope | GeminiDriverEnv> {
      const effectiveConfig = { ...config, enabled } satisfies GeminiSettings;
      const authMode = effectiveConfig.authMode;
      const isApiKeyMode = authMode === "api-key";
      const accounting = Option.getOrUndefined(yield* Effect.serviceOption(GeminiAccounting));
      const testTransport = Option.getOrUndefined(yield* Effect.serviceOption(GeminiTestTransport));
      const readUsageLimits = accounting
        ? accounting.snapshot({ scope: "application" }).pipe(
            Effect.map(toGeminiServerProviderUsageLimits),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined;

      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: GEMINI_DRIVER_KIND,
        instanceId,
      });
      const stampIdentity = withInstanceIdentity({
        instanceId,
        driverKind: GEMINI_DRIVER_KIND,
        displayName: displayName ?? "Gemini API",
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      const stampSnapshot = (draft: ServerProviderDraft) =>
        stampIdentity({
          ...draft,
          supportsTextGeneration: false,
          setup: { canAuthenticate: isApiKeyMode, canInstall: false },
        });

      const driverScope = yield* Effect.scope;
      let managedSnapshot: ManagedServerProvider | undefined;
      let verifiedFromAuth:
        | { readonly connection: GeminiVerifiedConnection; readonly epoch: number }
        | undefined;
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

      const geminiAuth: GeminiAuth = yield* makeGeminiAuth({
        instanceId,
        enabled: effectiveConfig.enabled,
        onVerified: Effect.fn("GeminiDriver.onVerified")(function* (connection, epoch) {
          const verifiedEpoch = epoch ?? geminiAuth.getCredentialEpoch();
          if (geminiAuth.getCredentialEpoch() !== verifiedEpoch) {
            return;
          }
          verifiedFromAuth = { connection, epoch: verifiedEpoch };
          yield* refreshSnapshot(
            "start",
            "Google Cloud API key was saved, but status refresh failed.",
          );
        }),
        onLoggedOut: Effect.gen(function* () {
          verifiedFromAuth = undefined;
          yield* refreshSnapshot(
            "logout",
            "Google Cloud API key was removed, but status refresh failed.",
          );
        }),
        onInvalidated: Effect.sync(() => {
          verifiedFromAuth = undefined;
        }),
        onCredentialRejected: Effect.fn("GeminiDriver.onCredentialRejected")(function* () {
          verifiedFromAuth = undefined;
          if (managedSnapshot) {
            yield* managedSnapshot.refresh.pipe(
              Effect.ignore,
              Effect.forkIn(driverScope, { startImmediately: true }),
            );
          }
        }),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: GEMINI_DRIVER_KIND,
              instanceId,
              detail: "Could not initialize Gemini API credentials.",
              cause,
            }),
        ),
      );

      const buildInitialSnapshot = Effect.fn("GeminiDriver.buildInitialSnapshot")(function* (
        settings: ProviderSnapshotSettings<GeminiSettings>,
      ) {
        const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
        if (!settings.provider.enabled) {
          return stampSnapshot(
            buildServerProvider({
              presentation: GEMINI_PRESENTATION,
              enabled: false,
              checkedAt,
              models: [],
              probe: {
                installed: true,
                version: null,
                status: "warning",
                auth: { status: "unknown", canLogout: false },
                message: isApiKeyMode
                  ? "Gemini API is disabled. Enable it and connect a Google Cloud API key to verify Vertex AI access."
                  : "Gemini API is disabled. Enable it and set a Google Cloud project ID to verify server-side ADC access.",
              },
            }),
          );
        }
        if (isApiKeyMode) {
          const storedExists = yield* geminiAuth.hasStoredCredential;
          return stampSnapshot(
            buildServerProvider({
              presentation: GEMINI_PRESENTATION,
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
                  ? "Verifying Vertex AI access with stored Google Cloud API key..."
                  : "Add a Google Cloud API key in Gemini API settings to connect without a project ID or CLI.",
              },
            }),
          );
        }
        const hasProject = settings.provider.gcpProjectId.trim().length > 0;
        return stampSnapshot(
          buildServerProvider({
            presentation: GEMINI_PRESENTATION,
            enabled: true,
            checkedAt,
            models: [],
            probe: {
              installed: true,
              version: null,
              status: "warning",
              auth: {
                status: hasProject ? "unknown" : "unauthenticated",
                canLogout: false,
              },
              message: hasProject
                ? "Verifying Vertex AI global access with Google Application Default Credentials..."
                : "Configure a Google Cloud project ID in Gemini API settings to verify Vertex AI access.",
            },
          }),
        );
      });

      const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
      const initialSettings = yield* snapshotSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: GEMINI_DRIVER_KIND,
              instanceId,
              detail: "Failed to build Gemini API snapshot.",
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

      const applyBudgetSnapshot = Effect.fn("GeminiDriver.applyBudgetSnapshot")(function* (
        spendSnapshot: GeminiSpendSnapshot,
      ) {
        const nextBudget = toGeminiServerProviderUsageLimits(spendSnapshot);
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

      const syncBaseSnapshot = Effect.fn("GeminiDriver.syncBaseSnapshot")(function* (input: {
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
        if (!accepted) return;

        const latestBase = (yield* Ref.get(overlaidStateRef)).base;
        if (latestBase.enabled && latestBase.auth.status === "authenticated") {
          yield* ensureBudgetSubscription;
        } else {
          yield* stopBudgetSubscription;
        }
        yield* emitLatest;
      });

      const withOptionalTestTransport = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        testTransport
          ? effect.pipe(Effect.provideService(GeminiTestTransport, testTransport))
          : effect;

      const buildVerifiedApiKeySnapshot = Effect.fn("GeminiDriver.buildVerifiedApiKeySnapshot")(
        function* (checkedAt: string, connection: GeminiVerifiedConnection) {
          const auth: ServerProviderAuth = {
            status: "authenticated",
            type: TrimmedNonEmptyString.make("api-key"),
            label: TrimmedNonEmptyString.make("Vertex AI (API key)"),
            canLogout: true,
          };
          const models = connection.models.map((profile, idx) =>
            toServerProviderModel(profile, idx === 0),
          );
          const budgetSeqBeforeRead = currentBudgetSeq;
          const usageLimits = yield* readUsageLimits;
          const draft = buildServerProvider({
            presentation: GEMINI_PRESENTATION,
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
          return {
            snapshot: stampSnapshot({
              ...draft,
              ...(usageLimits ? { usageLimits } : {}),
            }),
            budgetSeqBeforeRead,
          };
        },
      );

      const checkProvider: ManagedProviderCheckEffect = Effect.gen(function* () {
        const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
        if (!effectiveConfig.enabled) {
          const nextSnapshot = stampSnapshot(
            buildServerProvider({
              presentation: GEMINI_PRESENTATION,
              enabled: false,
              checkedAt,
              models: [],
              probe: {
                installed: true,
                version: null,
                status: "warning",
                auth: { status: "unknown", canLogout: false },
                message: isApiKeyMode
                  ? "Gemini API is disabled. Enable it and connect a Google Cloud API key to verify Vertex AI access."
                  : "Gemini API is disabled. Enable it and set a Google Cloud project ID to verify server-side ADC access.",
              },
            }),
          );
          return {
            resolveAtCommit: () => nextSnapshot,
            onAccepted: Effect.gen(function* () {
              verifiedFromAuth = undefined;
              yield* syncBaseSnapshot({
                base: nextSnapshot,
                baseCommitSeq: ++nextBaseCommitSeq,
                baseBudgetSeq: 0,
              });
            }),
          };
        }

        if (isApiKeyMode) {
          const freshAuthConnection = verifiedFromAuth;
          verifiedFromAuth = undefined;
          if (freshAuthConnection) {
            if (geminiAuth.getCredentialEpoch() !== freshAuthConnection.epoch) {
              return { resolveAtCommit: () => undefined };
            }
            const built = yield* buildVerifiedApiKeySnapshot(
              checkedAt,
              freshAuthConnection.connection,
            );
            return {
              resolveAtCommit: () =>
                geminiAuth.getCredentialEpoch() === freshAuthConnection.epoch
                  ? built.snapshot
                  : undefined,
              onAccepted: syncBaseSnapshot({
                base: built.snapshot,
                baseCommitSeq: ++nextBaseCommitSeq,
                baseBudgetSeq: built.budgetSeqBeforeRead,
              }),
            };
          }

          const verification = yield* geminiAuth.verifyStoredCredential;
          if (verification.status === "stale") {
            return { resolveAtCommit: () => undefined };
          }

          if (verification.status === "missing") {
            const epochAtMissing = geminiAuth.getCredentialEpoch();
            const nextSnapshot = stampSnapshot(
              buildServerProvider({
                presentation: GEMINI_PRESENTATION,
                enabled: true,
                checkedAt,
                models: [],
                probe: {
                  installed: true,
                  version: null,
                  status: "warning",
                  auth: { status: "unauthenticated", canLogout: false },
                  message:
                    "Add a Google Cloud API key in Gemini API settings to connect without a project ID or CLI.",
                },
              }),
            );
            return {
              resolveAtCommit: () =>
                geminiAuth.getCredentialEpoch() === epochAtMissing ? nextSnapshot : undefined,
              onAccepted: syncBaseSnapshot({
                base: nextSnapshot,
                baseCommitSeq: ++nextBaseCommitSeq,
                baseBudgetSeq: 0,
              }),
            };
          }

          if (verification.status === "failed") {
            const epochAtFailure = geminiAuth.getCredentialEpoch();
            const failure = classifyVerificationFailure(
              verification.error,
              "api-key",
              verification.hasStoredCredential,
            );
            const nextSnapshot = stampSnapshot(
              buildServerProvider({
                presentation: GEMINI_PRESENTATION,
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
                geminiAuth.getCredentialEpoch() === epochAtFailure ? nextSnapshot : undefined,
              onAccepted: syncBaseSnapshot({
                base: nextSnapshot,
                baseCommitSeq: ++nextBaseCommitSeq,
                baseBudgetSeq: 0,
              }),
            };
          }

          const built = yield* buildVerifiedApiKeySnapshot(checkedAt, verification.connection);
          return {
            resolveAtCommit: () =>
              geminiAuth.getCredentialEpoch() === verification.epoch ? built.snapshot : undefined,
            onAccepted: syncBaseSnapshot({
              base: built.snapshot,
              baseCommitSeq: ++nextBaseCommitSeq,
              baseBudgetSeq: built.budgetSeqBeforeRead,
            }),
          };
        }

        const projectResult = yield* validateGeminiProjectId(effectiveConfig.gcpProjectId).pipe(
          Effect.result,
        );
        if (projectResult._tag === "Failure") {
          const failure = classifyVerificationFailure(projectResult.failure, "adc");
          const nextSnapshot = stampSnapshot(
            buildServerProvider({
              presentation: GEMINI_PRESENTATION,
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
            resolveAtCommit: () => nextSnapshot,
            onAccepted: syncBaseSnapshot({
              base: nextSnapshot,
              baseCommitSeq: ++nextBaseCommitSeq,
              baseBudgetSeq: 0,
            }),
          };
        }

        const projectId = projectResult.success;
        const verifiedProfiles: Array<GeminiModelProfile> = [];
        let terminalError: GeminiClientError | undefined;
        let lastNotFoundError: GeminiClientError | undefined;

        // Verify supported catalog models via non-billable global Vertex AI countTokens.
        for (const profile of GEMINI_MODEL_PROFILES) {
          const probe = yield* withOptionalTestTransport(
            countVertexTokens({
              auth: { mode: "adc", projectId },
              modelId: profile.id,
              body: { contents: [{ role: "user", parts: [{ text: "ping" }] }] },
            }),
          ).pipe(Effect.result);

          if (probe._tag === "Success") {
            verifiedProfiles.push(profile);
            continue;
          }
          if (probe.failure.kind === "model_not_found") {
            lastNotFoundError = probe.failure;
            continue;
          }
          terminalError = probe.failure;
          break;
        }

        // All-404 probes can indicate a missing project, so never mark authenticated without a success.
        if (verifiedProfiles.length === 0) {
          const failure = terminalError
            ? classifyVerificationFailure(terminalError, "adc")
            : {
                status: "error" as const,
                auth: { status: "unknown" as const, canLogout: false },
                message: lastNotFoundError
                  ? redactGeminiSecrets(
                      `Could not verify Vertex AI access for project '${projectId}': all supported model probes returned 404 (project not found or no supported Gemini models enabled). ${lastNotFoundError.detail}`,
                    )
                  : `Could not verify Vertex AI access for project '${projectId}': no supported Gemini models could be verified.`,
              };
          const nextSnapshot = stampSnapshot(
            buildServerProvider({
              presentation: GEMINI_PRESENTATION,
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
            resolveAtCommit: () => nextSnapshot,
            onAccepted: syncBaseSnapshot({
              base: nextSnapshot,
              baseCommitSeq: ++nextBaseCommitSeq,
              baseBudgetSeq: 0,
            }),
          };
        }

        const auth: ServerProviderAuth = {
          status: "authenticated",
          type: TrimmedNonEmptyString.make("adc"),
          label: TrimmedNonEmptyString.make(`Vertex AI (${projectId})`),
          workspaceId: TrimmedNonEmptyString.make(projectId),
          canLogout: false,
        };

        const models = verifiedProfiles.map((profile, idx) =>
          toServerProviderModel(profile, idx === 0),
        );
        const budgetSeqBeforeRead = currentBudgetSeq;
        const usageLimits = yield* readUsageLimits;
        const draft = buildServerProvider({
          presentation: GEMINI_PRESENTATION,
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

        const nextSnapshot = stampSnapshot({
          ...draft,
          ...(usageLimits ? { usageLimits } : {}),
        });
        return {
          resolveAtCommit: () => nextSnapshot,
          onAccepted: syncBaseSnapshot({
            base: nextSnapshot,
            baseCommitSeq: ++nextBaseCommitSeq,
            baseBudgetSeq: budgetSeqBeforeRead,
          }),
        };
      });

      const innerSnapshot: ManagedServerProvider = yield* makeManagedServerProvider<
        ProviderSnapshotSettings<GeminiSettings>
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
              driver: GEMINI_DRIVER_KIND,
              instanceId,
              detail: "Failed to build Gemini API snapshot.",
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

      const idleAuthState = (message: string | null = null): ProviderAuthState => ({
        instanceId,
        phase: "idle",
        flowId: null,
        authorizationUrl: null,
        expiresAt: null,
        message,
      });

      const adcAuthController: ProviderAuthController = {
        // Expose binding even in ADC mode so deleting an instance cleans up any prior encrypted key.
        credentialBinding: geminiAuth.credentialBinding,
        start: Effect.fn("GeminiDriver.auth.start")(function* () {
          if (!managedSnapshot) {
            return idleAuthState();
          }
          const refreshed = yield* managedSnapshot.refresh.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId,
                  operation: "start",
                  detail: "Failed to verify Gemini API Application Default Credentials.",
                  cause,
                }),
            ),
          );
          if (refreshed.auth.status === "authenticated") {
            return {
              instanceId,
              phase: "succeeded",
              flowId: null,
              authorizationUrl: null,
              expiresAt: null,
              message: "Verified Google Application Default Credentials for Vertex AI.",
            } satisfies ProviderAuthState;
          }
          return yield* new ProviderSetupError({
            instanceId,
            operation: "start",
            detail:
              refreshed.message ??
              "Configure a Google Cloud project ID and server-side Google Application Default Credentials.",
          });
        }),
        complete: () => Effect.succeed(idleAuthState()),
        cancel: () => Effect.succeed(idleAuthState()),
        logout: () =>
          Effect.fail(
            new ProviderSetupError({
              instanceId,
              operation: "logout",
              detail:
                "Gemini API uses host Google Application Default Credentials; revoke them on the host rather than inside Egress Code.",
            }),
          ),
        subscribe: () => Stream.make(idleAuthState()),
      };

      const orchestrationAdapter = yield* makeGeminiAdapterV2({
        instanceId,
        authMode,
        gcpProjectId: effectiveConfig.gcpProjectId,
        ...(isApiKeyMode ? { auth: geminiAuth } : {}),
        ...(accounting ? { accounting } : {}),
      });

      return {
        instanceId,
        driverKind: GEMINI_DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled: effectiveConfig.enabled,
        auth: isApiKeyMode ? geminiAuth.controller : adcAuthController,
        snapshot,
        refreshModels: () =>
          snapshot.refresh.pipe(
            Effect.asVoid,
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: GEMINI_DRIVER_KIND,
                  instanceId,
                  detail: "Failed to refresh Gemini API models.",
                  cause,
                }),
            ),
          ),
        invalidateCaches: Effect.gen(function* () {
          verifiedFromAuth = undefined;
          yield* geminiAuth.clearVerifiedCache;
        }),
        orchestrationAdapter,
        textGeneration: unsupportedTextGeneration,
      };
    }),
  };
}

export const GeminiDriver = makeGeminiDriver();
