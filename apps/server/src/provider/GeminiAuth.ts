// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 fingerprint binds credential verification and runtime usage without exposing secrets.
import * as NodeCrypto from "node:crypto";

import {
  ProviderSetupError,
  TrimmedNonEmptyString,
  type ProviderAuthMethod,
  type ProviderAuthResponse,
  type ProviderInstanceId,
} from "@egresscode/contracts";
import type { ProviderAuthController } from "@egresscode/provider-core/server/auth";
import * as ProviderAuthFlow from "@egresscode/provider-core/server/providerAuthFlow";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import {
  GEMINI_EXPRESS_MODEL_PROFILES,
  type GeminiModelProfile,
} from "../usage/GeminiAccounting.ts";
import {
  countVertexTokens,
  GeminiClientError,
  GeminiTestTransport,
  redactGeminiSecrets,
  validateGeminiApiKeyFormat,
} from "./GeminiVertexClient.ts";

const GEMINI_API_KEY_METHOD_ID = "gemini-api-key" as const;

const GEMINI_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: GEMINI_API_KEY_METHOD_ID,
    name: "Google Cloud API key",
    description:
      "Connect a Vertex AI express mode Google Cloud API key. Stored encrypted on the server; no Google Cloud project ID or CLI required.",
    type: "credentials",
  },
];

const StoredGeminiCredentialSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    apiKey: TrimmedNonEmptyString,
    verifiedAt: Schema.String,
    instanceId: Schema.optionalKey(TrimmedNonEmptyString),
  }),
);
type StoredGeminiCredential = typeof StoredGeminiCredentialSchema.Type;

const decodeStoredCredential = Schema.decodeUnknownEffect(StoredGeminiCredentialSchema);
const encodeStoredCredential = Schema.encodeEffect(StoredGeminiCredentialSchema);

function fingerprintApiKey(apiKey: string): string {
  return NodeCrypto.createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
}

export interface GeminiVerifiedConnection {
  readonly models: ReadonlyArray<GeminiModelProfile>;
  readonly verifiedAt: string;
  readonly fingerprint: string;
}

type GeminiStoredCredentialVerification =
  | { readonly status: "missing" }
  | { readonly status: "stale" }
  | {
      readonly status: "verified";
      readonly connection: GeminiVerifiedConnection;
      readonly epoch: number;
    }
  | {
      readonly status: "failed";
      readonly error: GeminiClientError;
      readonly hasStoredCredential: boolean;
    };

export interface GeminiAuth {
  readonly controller: ProviderAuthController;
  readonly credentialBinding: NonNullable<ProviderAuthController["credentialBinding"]>;
  readonly getCredentialEpoch: () => number;
  readonly hasStoredCredential: Effect.Effect<boolean>;
  readonly requireVerifiedCredential: (expected?: {
    readonly epoch?: number | undefined;
    readonly fingerprint?: string | undefined;
  }) => Effect.Effect<
    { readonly apiKey: string; readonly fingerprint: string; readonly epoch: number },
    GeminiClientError
  >;
  readonly verifyStoredCredential: Effect.Effect<GeminiStoredCredentialVerification>;
  readonly notifyCredentialRejected: (
    fingerprint: string,
    error: GeminiClientError,
  ) => Effect.Effect<void>;
  readonly clearVerifiedCache: Effect.Effect<void>;
  readonly withAccess: <A, E, R>(
    task: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderSetupError, R | Scope.Scope>;
}

interface GeminiAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly onVerified: (
    connection: GeminiVerifiedConnection,
    epoch?: number,
  ) => Effect.Effect<void, ProviderSetupError>;
  readonly onLoggedOut: Effect.Effect<void, ProviderSetupError>;
  readonly onInvalidated?: Effect.Effect<void>;
  readonly onCredentialRejected?: (error: GeminiClientError) => Effect.Effect<void>;
  readonly timeoutMs?: number;
}

const storedCredentialsMatch = (
  left: StoredGeminiCredential,
  right: StoredGeminiCredential,
): boolean =>
  left.apiKey === right.apiKey &&
  left.verifiedAt === right.verifiedAt &&
  left.instanceId === right.instanceId;

type StoredCredentialRead =
  | { readonly status: "missing" }
  | { readonly status: "valid"; readonly record: StoredGeminiCredential }
  | { readonly status: "corrupt" };

export const makeGeminiAuth = Effect.fn("GeminiAuth.make")(function* (
  options: GeminiAuthOptions,
): Effect.fn.Return<
  GeminiAuth,
  ProviderSetupError,
  ProviderHost.ProviderHost | SecureRandom.SecureRandom | Scope.Scope
> {
  const host = yield* ProviderHost.ProviderHost;
  const testTransport = Option.getOrUndefined(yield* Effect.serviceOption(GeminiTestTransport));
  const credentials = yield* host.credentials("gemini", options.instanceId);
  const credentialMutationLock = yield* Semaphore.make(1);
  let credentialEpoch = 0;
  let verifiedRecord:
    | {
        readonly fingerprint: string;
        readonly epoch: number;
        readonly models: ReadonlyArray<GeminiModelProfile>;
      }
    | undefined;

  const setupError = (operation: string, detail: string): ProviderSetupError =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
    });

  const withOptionalTestTransport = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    testTransport ? effect.pipe(Effect.provideService(GeminiTestTransport, testTransport)) : effect;

  const decodeStoredCredentialBytes = (bytes: Uint8Array): Effect.Effect<StoredCredentialRead> =>
    Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => "corrupt" as const,
    }).pipe(
      Effect.flatMap((text) => decodeStoredCredential(text)),
      Effect.flatMap((record) =>
        Effect.gen(function* () {
          if (record.instanceId !== undefined && record.instanceId !== options.instanceId) {
            return { status: "corrupt" } satisfies StoredCredentialRead;
          }
          const formatCheck = yield* validateGeminiApiKeyFormat(record.apiKey).pipe(Effect.result);
          if (formatCheck._tag === "Failure") {
            return { status: "corrupt" } satisfies StoredCredentialRead;
          }
          return { status: "valid", record } satisfies StoredCredentialRead;
        }),
      ),
      Effect.orElseSucceed((): StoredCredentialRead => ({ status: "corrupt" })),
    );

  const readStoredCredentialRaw: Effect.Effect<StoredCredentialRead, ProviderSetupError> =
    credentials.get.pipe(
      Effect.mapError(() =>
        setupError("credentials", "Could not read stored Gemini API credentials."),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed<StoredCredentialRead>({ status: "missing" }),
          onSome: decodeStoredCredentialBytes,
        }),
      ),
    );

  const hasRawStoredCredential: Effect.Effect<boolean> = credentials.get.pipe(
    Effect.map(Option.isSome),
    // The user must still be able to remove a record when its OS encryption key is unavailable.
    Effect.orElseSucceed(() => true),
  );

  const hasStoredCredential: Effect.Effect<boolean> = options.enabled
    ? hasRawStoredCredential
    : Effect.succeed(false);

  const persistVerifiedCredential = Effect.fn("GeminiAuth.persistVerifiedCredential")(function* (
    apiKey: string,
    verifiedAt: string,
  ) {
    const encoded = yield* encodeStoredCredential({
      version: 1,
      apiKey,
      verifiedAt,
      instanceId: options.instanceId,
    }).pipe(
      Effect.mapError(() =>
        setupError("credentials", "Could not encode Gemini API credentials for storage."),
      ),
    );
    yield* credentials
      .set(new TextEncoder().encode(encoded))
      .pipe(
        Effect.mapError(() => setupError("credentials", "Could not store Gemini API credentials.")),
      );
  });

  const verifyCandidate = Effect.fn("GeminiAuth.verifyCandidate")(function* (
    apiKey: string,
  ): Effect.fn.Return<GeminiVerifiedConnection, GeminiClientError> {
    const validKey = yield* validateGeminiApiKeyFormat(apiKey);
    const verifiedProfiles: Array<GeminiModelProfile> = [];
    let terminalError: GeminiClientError | undefined;
    let lastNotFoundError: GeminiClientError | undefined;

    for (const profile of GEMINI_EXPRESS_MODEL_PROFILES) {
      const probe = yield* withOptionalTestTransport(
        countVertexTokens({
          auth: { mode: "api-key", apiKey: validKey },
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

    if (verifiedProfiles.length === 0) {
      if (terminalError) {
        return yield* new GeminiClientError({
          kind: terminalError.kind,
          ...(terminalError.status !== undefined ? { status: terminalError.status } : {}),
          detail: redactGeminiSecrets(terminalError.detail, [validKey]),
        });
      }
      return yield* new GeminiClientError({
        kind: "model_not_found",
        detail: lastNotFoundError
          ? redactGeminiSecrets(
              `Could not verify Vertex AI API key access: all supported model probes returned 404. ${lastNotFoundError.detail}`,
              [validKey],
            )
          : "Could not verify Vertex AI API key access: no supported Gemini models could be verified.",
      });
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const verifiedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    return {
      models: verifiedProfiles,
      verifiedAt,
      fingerprint: fingerprintApiKey(validKey),
    } satisfies GeminiVerifiedConnection;
  });

  const flowController = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: credentials.binding,
    methods: Effect.succeed(GEMINI_AUTH_METHODS),
    defaultMethodId: GEMINI_API_KEY_METHOD_ID,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    authenticate: Effect.fn("GeminiAuth.authenticate")(function* (_methodId, context) {
      if (!options.enabled) {
        return yield* setupError(
          "start",
          "Enable this Gemini API instance before connecting an API key.",
        );
      }

      const submittedKey = yield* Deferred.make<string>();

      yield* context.setInteraction(
        {
          type: "credentials",
          id: `gemini-api-key-${context.flowId}`,
          fields: [
            {
              name: "apiKey",
              label: "Google Cloud API key",
              secret: true,
            },
          ],
        },
        Effect.fn("GeminiAuth.respond")(function* (response: ProviderAuthResponse) {
          if (response.type !== "credentials") {
            return yield* setupError("respond", "Expected API key credentials.");
          }
          const validatedKey = yield* validateGeminiApiKeyFormat(response.values.apiKey ?? "").pipe(
            Effect.mapError((error) => setupError("respond", error.detail)),
          );
          yield* Deferred.succeed(submittedKey, validatedKey);
        }),
      );

      const candidateKey = yield* Deferred.await(submittedKey);
      yield* context.verifying;

      // Verify candidate key before replacing any previously stored valid credential.
      const verified = yield* verifyCandidate(candidateKey).pipe(
        Effect.mapError((error) =>
          setupError("start", redactGeminiSecrets(error.detail, [candidateKey])),
        ),
      );

      const verifiedEpoch = yield* credentialMutationLock.withPermit(
        Effect.gen(function* () {
          yield* persistVerifiedCredential(candidateKey, verified.verifiedAt);
          credentialEpoch += 1;
          verifiedRecord = {
            fingerprint: verified.fingerprint,
            epoch: credentialEpoch,
            models: verified.models,
          };
          return credentialEpoch;
        }),
      );
      yield* options.onVerified(verified, verifiedEpoch);
    }),
    logout: Effect.gen(function* () {
      yield* credentialMutationLock.withPermit(
        Effect.gen(function* () {
          yield* credentials.remove.pipe(
            Effect.mapError(() =>
              setupError("logout", "Could not remove stored Gemini API credentials."),
            ),
          );
          verifiedRecord = undefined;
          credentialEpoch += 1;
        }),
      );
      yield* options.onLoggedOut;
      return "Removed the stored Google Cloud API key.";
    }),
  });

  // Synchronize with ProviderAuthFlow's lock so immediate callers after terminal
  // subscribe states observe the settled idle state rather than the stopping window.
  const checkChangingCredentials: Effect.Effect<boolean> = flowController.withAccess
    ? Effect.scoped(flowController.withAccess(Effect.succeed(false))).pipe(
        Effect.catchTags({ ProviderSetupError: () => Effect.succeed(true) }),
      )
    : (flowController.isChangingCredentials ?? Effect.succeed(false));

  const controller: ProviderAuthController = {
    ...flowController,
    isChangingCredentials: checkChangingCredentials,
    invalidate: Effect.gen(function* () {
      yield* credentialMutationLock.withPermit(
        Effect.sync(() => {
          verifiedRecord = undefined;
          credentialEpoch += 1;
        }),
      );
      if (flowController.invalidate) {
        yield* flowController.invalidate;
      }
      if (options.onInvalidated) {
        yield* options.onInvalidated;
      }
    }),
  };

  const withAccess: GeminiAuth["withAccess"] = (task) =>
    controller.withAccess ? controller.withAccess(task) : task;

  const verifyStoredCredential: Effect.Effect<GeminiStoredCredentialVerification> = Effect.gen(
    function* () {
      if (!options.enabled) {
        return {
          status: "failed",
          error: new GeminiClientError({
            kind: "unauthorized",
            detail: "Enable this Gemini API instance before verifying credentials.",
          }),
          hasStoredCredential: false,
        } satisfies GeminiStoredCredentialVerification;
      }

      const initial = yield* credentialMutationLock.withPermit(
        Effect.gen(function* () {
          const startEpoch = credentialEpoch;
          const readResult = yield* readStoredCredentialRaw.pipe(Effect.result);
          if (readResult._tag === "Failure") {
            const storedExists = yield* hasRawStoredCredential;
            return {
              kind: "done" as const,
              result: {
                status: "failed",
                error: new GeminiClientError({
                  kind: "storage_error",
                  detail:
                    "Could not read stored Gemini API credentials. Remove the stored key and connect again.",
                }),
                hasStoredCredential: storedExists,
              } satisfies GeminiStoredCredentialVerification,
            };
          }
          if (readResult.success.status === "missing") {
            verifiedRecord = undefined;
            return {
              kind: "done" as const,
              result: { status: "missing" } satisfies GeminiStoredCredentialVerification,
            };
          }
          if (readResult.success.status === "corrupt") {
            verifiedRecord = undefined;
            return {
              kind: "done" as const,
              result: {
                status: "failed",
                error: new GeminiClientError({
                  kind: "corrupt_credentials",
                  detail:
                    "Stored Gemini API credentials are unreadable. Remove the stored key and connect again.",
                }),
                hasStoredCredential: true,
              } satisfies GeminiStoredCredentialVerification,
            };
          }
          const changing = controller.isChangingCredentials
            ? yield* controller.isChangingCredentials
            : false;
          if (changing) {
            return {
              kind: "done" as const,
              result: { status: "stale" } satisfies GeminiStoredCredentialVerification,
            };
          }
          return {
            kind: "verify" as const,
            startEpoch,
            stored: readResult.success.record,
          };
        }),
      );

      if (initial.kind === "done") {
        return initial.result;
      }

      const verification = yield* verifyCandidate(initial.stored.apiKey).pipe(Effect.result);

      return yield* credentialMutationLock.withPermit(
        Effect.gen(function* () {
          const changing = controller.isChangingCredentials
            ? yield* controller.isChangingCredentials
            : false;
          if (credentialEpoch !== initial.startEpoch || changing) {
            return { status: "stale" } satisfies GeminiStoredCredentialVerification;
          }

          const latestRead = yield* readStoredCredentialRaw.pipe(Effect.result);
          if (latestRead._tag === "Failure") {
            const storedExists = yield* hasRawStoredCredential;
            return {
              status: "failed",
              error: new GeminiClientError({
                kind: "storage_error",
                detail:
                  "Could not read stored Gemini API credentials. Remove the stored key and connect again.",
              }),
              hasStoredCredential: storedExists,
            } satisfies GeminiStoredCredentialVerification;
          }
          if (
            latestRead.success.status !== "valid" ||
            !storedCredentialsMatch(latestRead.success.record, initial.stored)
          ) {
            return { status: "stale" } satisfies GeminiStoredCredentialVerification;
          }

          const fingerprint = fingerprintApiKey(initial.stored.apiKey);
          if (verification._tag === "Failure") {
            if (verifiedRecord?.fingerprint === fingerprint) {
              verifiedRecord = undefined;
            }
            return {
              status: "failed",
              error: verification.failure,
              hasStoredCredential: true,
            } satisfies GeminiStoredCredentialVerification;
          }

          verifiedRecord = {
            fingerprint: verification.success.fingerprint,
            epoch: credentialEpoch,
            models: verification.success.models,
          };
          return {
            status: "verified",
            connection: verification.success,
            epoch: credentialEpoch,
          } satisfies GeminiStoredCredentialVerification;
        }),
      );
    },
  );

  const requireVerifiedCredential: GeminiAuth["requireVerifiedCredential"] = Effect.fn(
    "GeminiAuth.requireVerifiedCredential",
  )(function* (expected) {
    if (!options.enabled) {
      return yield* new GeminiClientError({
        kind: "unauthorized",
        detail: "Enable this Gemini API instance before running requests.",
      });
    }
    if (controller.isChangingCredentials && (yield* controller.isChangingCredentials)) {
      return yield* new GeminiClientError({
        kind: "unauthorized",
        detail: "Gemini API credentials are changing. Try again after sign-in finishes.",
      });
    }
    if (expected?.epoch !== undefined && credentialEpoch !== expected.epoch) {
      return yield* new GeminiClientError({
        kind: "unauthorized",
        detail:
          "Gemini API credentials changed since this session started. Start a new session or re-verify credentials.",
      });
    }

    const readUnderLock = yield* credentialMutationLock.withPermit(
      Effect.gen(function* () {
        if (expected?.epoch !== undefined && credentialEpoch !== expected.epoch) {
          return { kind: "stale_epoch" as const };
        }
        const raw = yield* readStoredCredentialRaw.pipe(Effect.result);
        if (raw._tag === "Failure") {
          return { kind: "storage_error" as const };
        }
        if (raw.success.status === "missing") {
          verifiedRecord = undefined;
          return { kind: "missing" as const };
        }
        if (raw.success.status === "corrupt") {
          verifiedRecord = undefined;
          return { kind: "corrupt" as const };
        }
        const fingerprint = fingerprintApiKey(raw.success.record.apiKey);
        if (expected?.fingerprint !== undefined && fingerprint !== expected.fingerprint) {
          return { kind: "stale_fingerprint" as const };
        }
        const alreadyVerified =
          verifiedRecord !== undefined &&
          verifiedRecord.fingerprint === fingerprint &&
          verifiedRecord.epoch === credentialEpoch;
        return {
          kind: "present" as const,
          apiKey: raw.success.record.apiKey,
          fingerprint,
          epoch: credentialEpoch,
          alreadyVerified,
        };
      }),
    );

    if (readUnderLock.kind === "stale_epoch") {
      return yield* new GeminiClientError({
        kind: "unauthorized",
        detail:
          "Gemini API credentials changed since this session started. Start a new session or re-verify credentials.",
      });
    }
    if (readUnderLock.kind === "stale_fingerprint") {
      return yield* new GeminiClientError({
        kind: "unauthorized",
        detail: "Stored Gemini API key changed during execution. Refusing to continue.",
      });
    }
    if (readUnderLock.kind === "storage_error") {
      return yield* new GeminiClientError({
        kind: "storage_error",
        detail:
          "Could not read stored Gemini API credentials. Remove the stored key and connect again.",
      });
    }
    if (readUnderLock.kind === "missing") {
      return yield* new GeminiClientError({
        kind: "unauthorized",
        detail: "Connect a Google Cloud API key in Gemini API settings before running requests.",
      });
    }
    if (readUnderLock.kind === "corrupt") {
      return yield* new GeminiClientError({
        kind: "corrupt_credentials",
        detail:
          "Stored Gemini API credentials are unreadable. Remove the stored key and connect again.",
      });
    }

    if (readUnderLock.alreadyVerified) {
      return {
        apiKey: readUnderLock.apiKey,
        fingerprint: readUnderLock.fingerprint,
        epoch: readUnderLock.epoch,
      };
    }

    // Bind unverified or out-of-band stored keys to live non-billable verification before use.
    const verified = yield* verifyStoredCredential;
    if (verified.status === "missing") {
      return yield* new GeminiClientError({
        kind: "unauthorized",
        detail: "Connect a Google Cloud API key in Gemini API settings before running requests.",
      });
    }
    if (verified.status === "stale") {
      return yield* new GeminiClientError({
        kind: "unauthorized",
        detail: "Gemini API credentials changed during verification. Try again.",
      });
    }
    if (verified.status === "failed") {
      return yield* verified.error;
    }

    if (
      (expected?.epoch !== undefined && verified.epoch !== expected.epoch) ||
      (expected?.fingerprint !== undefined &&
        verified.connection.fingerprint !== expected.fingerprint) ||
      verified.connection.fingerprint !== readUnderLock.fingerprint
    ) {
      return yield* new GeminiClientError({
        kind: "unauthorized",
        detail: "Stored Gemini API key changed during verification. Refusing to continue.",
      });
    }

    return {
      apiKey: readUnderLock.apiKey,
      fingerprint: verified.connection.fingerprint,
      epoch: verified.epoch,
    };
  });

  const notifyCredentialRejected: GeminiAuth["notifyCredentialRejected"] = Effect.fn(
    "GeminiAuth.notifyCredentialRejected",
  )(function* (fingerprint, error) {
    const invalidated = yield* credentialMutationLock.withPermit(
      Effect.sync(() => {
        if (verifiedRecord?.fingerprint === fingerprint) {
          verifiedRecord = undefined;
          return true;
        }
        return false;
      }),
    );
    if (invalidated && options.onCredentialRejected) {
      yield* options.onCredentialRejected(error);
    }
  });

  const clearVerifiedCache: Effect.Effect<void> = credentialMutationLock.withPermit(
    Effect.sync(() => {
      verifiedRecord = undefined;
    }),
  );

  return {
    controller,
    credentialBinding: credentials.binding,
    getCredentialEpoch: () => credentialEpoch,
    hasStoredCredential,
    requireVerifiedCredential,
    verifyStoredCredential,
    notifyCredentialRejected,
    clearVerifiedCache,
    withAccess,
  };
});
