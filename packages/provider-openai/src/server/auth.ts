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

import { buildOpenAIModelCatalog, type OpenAIDiscoveredModel } from "./catalog.ts";
import {
  listOpenAIProjectModels,
  normalizeOpenAIConnectionTarget,
  openAIConnectionTargetsEqual,
  OpenAISdkError,
  OpenAISdkTestTransport,
  validateOpenAIApiKeyFormat,
  type OpenAIConnectionTarget,
} from "./sdk.ts";

const OPENAI_API_KEY_METHOD_ID = "openai-api-key" as const;

const OPENAI_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: OPENAI_API_KEY_METHOD_ID,
    name: "OpenAI API key",
    description:
      "Connect a project API key from platform.openai.com. Direct API usage draws from API grants or purchased credits, separate from Codex.",
    type: "credentials",
  },
];

const StoredOpenAICredentialSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    apiKey: TrimmedNonEmptyString,
    verifiedAt: Schema.String,
    verifiedOrganizationId: Schema.optionalKey(TrimmedNonEmptyString),
    verifiedProjectId: Schema.optionalKey(TrimmedNonEmptyString),
  }),
);
export type StoredOpenAICredential = typeof StoredOpenAICredentialSchema.Type;

const decodeStoredCredential = Schema.decodeUnknownEffect(StoredOpenAICredentialSchema);
const encodeStoredCredential = Schema.encodeEffect(StoredOpenAICredentialSchema);

export interface OpenAIVerifiedConnection {
  readonly target: OpenAIConnectionTarget;
  readonly catalog: ReadonlyArray<OpenAIDiscoveredModel>;
  readonly verifiedAt: string;
}

export type OpenAIStoredCredentialVerification =
  | { readonly status: "missing" }
  | { readonly status: "stale" }
  | {
      readonly status: "verified";
      readonly connection: OpenAIVerifiedConnection;
      readonly epoch: number;
    }
  | {
      readonly status: "failed";
      readonly error: OpenAISdkError;
      readonly hasStoredCredential: boolean;
    };

export interface OpenAIAuth {
  readonly controller: ProviderAuthController;
  readonly credentialBinding: NonNullable<ProviderAuthController["credentialBinding"]>;
  readonly getCredentialEpoch: () => number;
  readonly hasStoredCredential: Effect.Effect<boolean>;
  readonly readStoredCredential: Effect.Effect<
    StoredOpenAICredential | undefined,
    ProviderSetupError
  >;
  readonly requireVerifiedCredential: Effect.Effect<
    { readonly apiKey: string; readonly target: OpenAIConnectionTarget },
    ProviderSetupError
  >;
  readonly verifyStoredCredential: Effect.Effect<OpenAIStoredCredentialVerification>;
  readonly withAccess: <A, E, R>(
    task: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderSetupError, R | Scope.Scope>;
}

export interface OpenAIAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly rawTarget: {
    readonly organizationId?: string | undefined;
    readonly projectId?: string | undefined;
  };
  readonly onVerified: (
    connection: OpenAIVerifiedConnection,
    epoch?: number,
  ) => Effect.Effect<void, ProviderSetupError>;
  readonly onLoggedOut: Effect.Effect<void, ProviderSetupError>;
  readonly timeoutMs?: number;
}

const storedCredentialTarget = (stored: StoredOpenAICredential): OpenAIConnectionTarget => ({
  ...(stored.verifiedOrganizationId ? { organizationId: stored.verifiedOrganizationId } : {}),
  ...(stored.verifiedProjectId ? { projectId: stored.verifiedProjectId } : {}),
});

const storedCredentialsMatch = (
  left: StoredOpenAICredential,
  right: StoredOpenAICredential,
): boolean =>
  left.apiKey === right.apiKey &&
  left.verifiedAt === right.verifiedAt &&
  openAIConnectionTargetsEqual(storedCredentialTarget(left), storedCredentialTarget(right));

type StoredCredentialRead =
  | { readonly status: "missing" }
  | { readonly status: "valid"; readonly record: StoredOpenAICredential }
  | { readonly status: "corrupt" };

export const makeOpenAIAuth = Effect.fn("OpenAIAuth.make")(function* (
  options: OpenAIAuthOptions,
): Effect.fn.Return<
  OpenAIAuth,
  ProviderSetupError,
  ProviderHost.ProviderHost | SecureRandom.SecureRandom | Scope.Scope
> {
  const host = yield* ProviderHost.ProviderHost;
  const transport = yield* OpenAISdkTestTransport;
  const credentials = yield* host.credentials("openai", options.instanceId);
  const credentialMutationLock = yield* Semaphore.make(1);
  let credentialEpoch = 0;

  const setupError = (operation: string, detail: string): ProviderSetupError =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
    });

  const decodeStoredCredentialBytes = (bytes: Uint8Array): Effect.Effect<StoredCredentialRead> =>
    Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => "corrupt" as const,
    }).pipe(
      Effect.flatMap((text) => decodeStoredCredential(text)),
      Effect.map((record): StoredCredentialRead => ({ status: "valid", record })),
      Effect.orElseSucceed((): StoredCredentialRead => ({ status: "corrupt" })),
    );

  const readStoredCredentialRaw: Effect.Effect<StoredCredentialRead, ProviderSetupError> =
    credentials.get.pipe(
      Effect.mapError(() =>
        setupError("credentials", "Could not read stored OpenAI API credentials."),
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
    // The user must still be able to remove a record when its OS key is unavailable.
    Effect.orElseSucceed(() => true),
  );

  const hasStoredCredential: Effect.Effect<boolean> = options.enabled
    ? hasRawStoredCredential
    : Effect.succeed(false);

  const readStoredCredential: Effect.Effect<
    StoredOpenAICredential | undefined,
    ProviderSetupError
  > = Effect.gen(function* () {
    if (!options.enabled) {
      return yield* setupError(
        "credentials",
        "Enable this OpenAI API instance before accessing stored credentials.",
      );
    }
    const stored = yield* readStoredCredentialRaw;
    if (stored.status === "missing") return undefined;
    if (stored.status === "corrupt") {
      return yield* setupError(
        "credentials",
        "Stored OpenAI API credentials are unreadable. Remove the stored key and connect again.",
      );
    }
    return stored.record;
  });

  const persistVerifiedCredential = Effect.fn("OpenAIAuth.persistVerifiedCredential")(function* (
    apiKey: string,
    target: OpenAIConnectionTarget,
    verifiedAt: string,
  ) {
    const encoded = yield* encodeStoredCredential({
      version: 1,
      apiKey,
      verifiedAt,
      ...(target.organizationId ? { verifiedOrganizationId: target.organizationId } : {}),
      ...(target.projectId ? { verifiedProjectId: target.projectId } : {}),
    }).pipe(
      Effect.mapError(() =>
        setupError("credentials", "Could not encode OpenAI API credentials for storage."),
      ),
    );
    yield* credentials
      .set(new TextEncoder().encode(encoded))
      .pipe(
        Effect.mapError(() => setupError("credentials", "Could not store OpenAI API credentials.")),
      );
  });

  const verifyCandidate = Effect.fn("OpenAIAuth.verifyCandidate")(function* (
    apiKey: string,
    target: OpenAIConnectionTarget,
  ) {
    const rawModels = yield* listOpenAIProjectModels({ apiKey, target }).pipe(
      Effect.provideService(OpenAISdkTestTransport, transport),
    );
    const nowMs = yield* Clock.currentTimeMillis;
    const verifiedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const catalog = buildOpenAIModelCatalog(rawModels, nowMs);
    return { target, catalog, verifiedAt } satisfies OpenAIVerifiedConnection;
  });

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: credentials.binding,
    methods: Effect.succeed(OPENAI_AUTH_METHODS),
    defaultMethodId: OPENAI_API_KEY_METHOD_ID,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    authenticate: Effect.fn("OpenAIAuth.authenticate")(function* (_methodId, context) {
      if (!options.enabled) {
        return yield* setupError(
          "start",
          "Enable this OpenAI API instance before connecting an API key.",
        );
      }

      const target = yield* normalizeOpenAIConnectionTarget(options.rawTarget).pipe(
        Effect.mapError((error) => setupError("start", error.detail)),
      );

      const submittedKey = yield* Deferred.make<string>();

      yield* context.setInteraction(
        {
          type: "credentials",
          id: `openai-api-key-${context.flowId}`,
          fields: [
            {
              name: "apiKey",
              label: "OpenAI API key",
              secret: true,
            },
          ],
        },
        Effect.fn("OpenAIAuth.respond")(function* (response: ProviderAuthResponse) {
          if (response.type !== "credentials") {
            return yield* setupError("respond", "Expected API key credentials.");
          }
          const validatedKey = yield* validateOpenAIApiKeyFormat(response.values.apiKey ?? "").pipe(
            Effect.mapError((error) => setupError("respond", error.detail)),
          );
          yield* Deferred.succeed(submittedKey, validatedKey);
        }),
      );

      const candidateKey = yield* Deferred.await(submittedKey);
      yield* context.verifying;

      // Verify candidate key against the explicit org/project before replacing any prior stored key.
      const verified = yield* verifyCandidate(candidateKey, target).pipe(
        Effect.mapError((error) => setupError("start", error.detail)),
      );

      const verifiedEpoch = yield* credentialMutationLock.withPermit(
        Effect.gen(function* () {
          yield* persistVerifiedCredential(candidateKey, verified.target, verified.verifiedAt);
          credentialEpoch += 1;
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
              setupError("logout", "Could not remove stored OpenAI API credentials."),
            ),
          );
          credentialEpoch += 1;
        }),
      );
      yield* options.onLoggedOut;
      return "Removed the stored OpenAI API key.";
    }),
  });

  const withAccess: OpenAIAuth["withAccess"] = (task) =>
    controller.withAccess ? controller.withAccess(task) : task;

  const verifyStoredCredential: Effect.Effect<OpenAIStoredCredentialVerification> = Effect.gen(
    function* () {
      if (!options.enabled) {
        return {
          status: "failed",
          error: new OpenAISdkError({
            kind: "restricted",
            detail: "Enable this OpenAI API instance before verifying credentials.",
          }),
          hasStoredCredential: false,
        } satisfies OpenAIStoredCredentialVerification;
      }

      const targetResult = yield* normalizeOpenAIConnectionTarget(options.rawTarget).pipe(
        Effect.result,
      );
      if (targetResult._tag === "Failure") {
        const storedExists = yield* hasRawStoredCredential;
        return {
          status: "failed",
          error: targetResult.failure,
          hasStoredCredential: storedExists,
        } satisfies OpenAIStoredCredentialVerification;
      }
      const target = targetResult.success;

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
                error: new OpenAISdkError({
                  kind: "storage_error",
                  detail: "Could not read stored OpenAI API credentials.",
                }),
                hasStoredCredential: storedExists,
              } satisfies OpenAIStoredCredentialVerification,
            };
          }
          if (readResult.success.status === "missing") {
            return {
              kind: "done" as const,
              result: { status: "missing" } satisfies OpenAIStoredCredentialVerification,
            };
          }
          if (readResult.success.status === "corrupt") {
            return {
              kind: "done" as const,
              result: {
                status: "failed",
                error: new OpenAISdkError({
                  kind: "corrupt_credentials",
                  detail:
                    "Stored OpenAI API credentials are unreadable. Remove the stored key and connect again.",
                }),
                hasStoredCredential: true,
              } satisfies OpenAIStoredCredentialVerification,
            };
          }
          const changing = controller.isChangingCredentials
            ? yield* controller.isChangingCredentials
            : false;
          if (changing) {
            return {
              kind: "done" as const,
              result: { status: "stale" } satisfies OpenAIStoredCredentialVerification,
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

      const verification = yield* verifyCandidate(initial.stored.apiKey, target).pipe(
        Effect.result,
      );

      return yield* credentialMutationLock.withPermit(
        Effect.gen(function* () {
          const changing = controller.isChangingCredentials
            ? yield* controller.isChangingCredentials
            : false;
          if (credentialEpoch !== initial.startEpoch || changing) {
            return { status: "stale" } satisfies OpenAIStoredCredentialVerification;
          }

          const latestRead = yield* readStoredCredentialRaw.pipe(Effect.result);
          if (latestRead._tag === "Failure") {
            const storedExists = yield* hasRawStoredCredential;
            return {
              status: "failed",
              error: new OpenAISdkError({
                kind: "storage_error",
                detail: "Could not read stored OpenAI API credentials.",
              }),
              hasStoredCredential: storedExists,
            } satisfies OpenAIStoredCredentialVerification;
          }
          if (
            latestRead.success.status !== "valid" ||
            !storedCredentialsMatch(latestRead.success.record, initial.stored)
          ) {
            return { status: "stale" } satisfies OpenAIStoredCredentialVerification;
          }

          if (verification._tag === "Failure") {
            return {
              status: "failed",
              error: verification.failure,
              hasStoredCredential: true,
            } satisfies OpenAIStoredCredentialVerification;
          }

          const verified = verification.success;
          if (
            !openAIConnectionTargetsEqual(storedCredentialTarget(initial.stored), verified.target)
          ) {
            const persisted = yield* persistVerifiedCredential(
              initial.stored.apiKey,
              verified.target,
              verified.verifiedAt,
            ).pipe(Effect.result);
            if (persisted._tag === "Failure") {
              return {
                status: "failed",
                error: new OpenAISdkError({
                  kind: "storage_error",
                  detail:
                    "Verified the OpenAI API key for the updated organization or project, but could not save the updated credential state.",
                }),
                hasStoredCredential: true,
              } satisfies OpenAIStoredCredentialVerification;
            }
            credentialEpoch += 1;
            return {
              status: "verified",
              connection: verified,
              epoch: credentialEpoch,
            } satisfies OpenAIStoredCredentialVerification;
          }

          return {
            status: "verified",
            connection: verified,
            epoch: credentialEpoch,
          } satisfies OpenAIStoredCredentialVerification;
        }),
      );
    },
  );

  const requireVerifiedCredential: OpenAIAuth["requireVerifiedCredential"] = Effect.gen(
    function* () {
      if (!options.enabled) {
        return yield* setupError(
          "credentials",
          "Enable this OpenAI API instance before running requests.",
        );
      }
      if (controller.isChangingCredentials && (yield* controller.isChangingCredentials)) {
        return yield* setupError(
          "credentials",
          "OpenAI API credentials are changing. Try again after sign-in finishes.",
        );
      }
      const target = yield* normalizeOpenAIConnectionTarget(options.rawTarget).pipe(
        Effect.mapError((error) => setupError("credentials", error.detail)),
      );
      const stored = yield* readStoredCredential;
      if (!stored) {
        return yield* setupError(
          "credentials",
          "Connect an OpenAI API key in settings before running requests.",
        );
      }
      if (!openAIConnectionTargetsEqual(storedCredentialTarget(stored), target)) {
        return yield* setupError(
          "credentials",
          "OpenAI organization or project target changed. Re-verify the stored API key before running requests.",
        );
      }
      return { apiKey: stored.apiKey, target };
    },
  );

  return {
    controller,
    credentialBinding: credentials.binding,
    getCredentialEpoch: () => credentialEpoch,
    hasStoredCredential,
    readStoredCredential,
    requireVerifiedCredential,
    verifyStoredCredential,
    withAccess,
  };
});
