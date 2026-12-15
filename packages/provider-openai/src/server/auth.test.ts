import {
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type ProviderAuthState,
} from "@egresscode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderCredentialError } from "@egresscode/provider-core/server/errors";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import * as TestProviderHost from "@egresscode/provider-testing/TestProviderHost";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeOpenAIDriver, OpenAIDriver, type OpenAIAdapterRuntimeContext } from "./driver.ts";
import { createOpenAIClient, OPENAI_API_BASE_URL, OpenAISdkTestTransport } from "./sdk.ts";

interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly organization: string | null;
  readonly project: string | null;
  readonly injectedHeader: string | null;
}

type MockRoute = (req: CapturedRequest) => {
  readonly status: number;
  readonly body: unknown;
};

function makeFetchTransport(handler: MockRoute) {
  const requests: Array<CapturedRequest> = [];
  const customFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const captured: CapturedRequest = {
      url,
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      authorization: headers.get("authorization"),
      organization: headers.get("openai-organization"),
      project: headers.get("openai-project"),
      injectedHeader: headers.get("x-ambient-injected"),
    };
    requests.push(captured);
    const response = handler(captured);
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    requests,
    transport: { fetch: customFetch },
  };
}

function modelListPayload(ids: ReadonlyArray<string>) {
  return {
    object: "list",
    data: ids.map((id) => ({
      id,
      object: "model",
      created: 1790000000,
      owned_by: "openai",
      shutdown_date: null,
    })),
  };
}

function makeTestLayer() {
  return TestProviderHost.layer().pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const waitForPhase = Effect.fn("OpenAIAuth.test.waitForPhase")(function* (
  stream: Stream.Stream<ProviderAuthState>,
  predicate: (state: ProviderAuthState) => boolean,
) {
  const matched = yield* stream.pipe(Stream.filter(predicate), Stream.take(1), Stream.runHead);
  return Option.getOrThrow(matched);
});

const AMBIENT_OPENAI_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  "OPENAI_CUSTOM_HEADERS",
  "OPENAI_LOG",
  "CODEX_API_KEY",
] as const;

function applyAmbientOpenAIEnv(
  overrides: Record<string, string>,
): Record<string, string | undefined> {
  const previous: Record<string, string | undefined> = {};
  for (const key of AMBIENT_OPENAI_ENV_KEYS) {
    previous[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }
  return previous;
}

function restoreAmbientOpenAIEnv(previous: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

const instanceId = ProviderInstanceId.make("openai");
const workInstanceId = ProviderInstanceId.make("openai_work");

describe("OpenAI provider auth, isolation, rotation and snapshot states", () => {
  it.effect("stays disabled by default without network calls and refuses auth until opted in", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { requests, transport } = makeFetchTransport(() => ({
          status: 200,
          body: modelListPayload(["gpt-6.2-sol"]),
        }));

        const defaults = OpenAIDriver.defaultConfig();
        assert.strictEqual(defaults.enabled, false);
        assert.strictEqual(defaults.organizationId, "");
        assert.strictEqual(defaults.projectId, "");

        const instance = yield* OpenAIDriver.create({
          instanceId,
          displayName: undefined,
          environment: [
            { name: "OPENAI_API_KEY", value: "sk-env-must-not-be-used", sensitive: true },
          ],
          enabled: false,
          config: defaults,
        }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

        const refreshed = yield* instance.snapshot.refresh;
        assert.strictEqual(refreshed.enabled, false);
        assert.strictEqual(refreshed.status, "disabled");
        assert.strictEqual(refreshed.supportsTextGeneration, false);
        assert.deepEqual(refreshed.models, []);
        assert.strictEqual(refreshed.setup?.canAuthenticate, true);
        assert.strictEqual(requests.length, 0);

        const failedStateFiber = yield* waitForPhase(
          instance.auth!.subscribe("owner-1"),
          (state) => state.phase === "failed",
        ).pipe(Effect.forkChild);
        yield* instance.auth!.start("owner-1");
        const failed = yield* Fiber.join(failedStateFiber);
        assert.include(failed.message ?? "", "Enable this OpenAI API instance");
        assert.strictEqual(requests.length, 0);
      }),
    ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "isolates from unmanaged OPENAI_* and Codex process env and enforces the official endpoint",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              applyAmbientOpenAIEnv({
                OPENAI_API_KEY: "sk-ambient-env-leak",
                OPENAI_BASE_URL: "https://attacker.invalid/v1",
                OPENAI_ORG_ID: "org-ambient-leak",
                OPENAI_PROJECT_ID: "proj_ambient_leak",
                OPENAI_CUSTOM_HEADERS: "X-Ambient-Injected: bad-header",
                OPENAI_LOG: "debug",
                CODEX_API_KEY: "sk-codex-leak",
              }),
            ),
            (previousEnv) => Effect.sync(() => restoreAmbientOpenAIEnv(previousEnv)),
          );

          // Production client (without test transport) must always target official api.openai.com.
          const prodClient = yield* createOpenAIClient({
            apiKey: "sk-explicit-only",
            target: {},
          });
          assert.strictEqual(prodClient.baseURL, OPENAI_API_BASE_URL);
          assert.strictEqual(prodClient.organization, null);
          assert.strictEqual(prodClient.project, null);
          assert.strictEqual(prodClient.maxRetries, 0);
          assert.strictEqual(prodClient.logLevel, "off");

          // Non-loopback test transport baseURL must fail closed.
          const badBase = yield* createOpenAIClient({
            apiKey: "sk-explicit-only",
            target: {},
          }).pipe(
            Effect.provideService(OpenAISdkTestTransport, {
              baseURL: "https://evil.example.com/v1",
            }),
            Effect.flip,
          );
          assert.strictEqual(badBase.kind, "invalid_target");

          const { requests, transport } = makeFetchTransport(() => ({
            status: 200,
            body: modelListPayload(["gpt-6-luna"]),
          }));

          const instance = yield* OpenAIDriver.create({
            instanceId,
            displayName: undefined,
            environment: [
              { name: "OPENAI_API_KEY", value: "sk-instance-env-leak", sensitive: true },
              { name: "OPENAI_ORG_ID", value: "org-instance-env-leak", sensitive: false },
            ],
            enabled: true,
            config: { enabled: true, organizationId: "", projectId: "" },
          }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

          // Missing stored credential: must NOT inherit env key and must make zero requests.
          const missingSnapshot = yield* instance.snapshot.refresh;
          assert.strictEqual(missingSnapshot.status, "warning");
          assert.strictEqual(missingSnapshot.auth.status, "unauthenticated");
          assert.strictEqual(missingSnapshot.auth.canLogout, false);
          assert.deepEqual(missingSnapshot.models, []);
          assert.strictEqual(requests.length, 0);

          // Enrolling explicit key must hit official https://api.openai.com/v1 without ambient org/project/headers.
          const waitingFiber = yield* waitForPhase(
            instance.auth!.subscribe("owner-1"),
            (state) => state.phase === "waiting" && state.interaction?.type === "credentials",
          ).pipe(Effect.forkChild);
          const succeededFiber = yield* waitForPhase(
            instance.auth!.subscribe("owner-1"),
            (state) => state.phase === "succeeded",
          ).pipe(Effect.forkChild);

          yield* instance.auth!.start("owner-1");
          const waiting = yield* Fiber.join(waitingFiber);
          assert.strictEqual(waiting.interaction?.type, "credentials");

          yield* instance.auth!.respond!("owner-1", {
            instanceId,
            flowId: waiting.flowId!,
            interactionId: waiting.interaction!.id,
            response: {
              type: "credentials",
              values: { apiKey: "sk-stored-secret-123" },
            },
          });
          yield* Fiber.join(succeededFiber);

          assert.strictEqual(requests.length, 1);
          assert.strictEqual(requests[0]?.url, `${OPENAI_API_BASE_URL}/models`);
          assert.strictEqual(requests[0]?.authorization, "Bearer sk-stored-secret-123");
          assert.isNull(requests[0]?.organization);
          assert.isNull(requests[0]?.project);
          assert.isNull(requests[0]?.injectedHeader);

          const readySnapshot = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(readySnapshot.status, "ready");
          assert.strictEqual(readySnapshot.auth.status, "authenticated");
          assert.notInclude(JSON.stringify(readySnapshot), "sk-stored-secret-123");
          assert.notInclude(JSON.stringify(readySnapshot), "sk-ambient-env-leak");
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "verifies candidate key before replacing prior key, stops active sessions on rotation/logout, and isolates instances",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let acceptedKeys = new Set(["sk-good-key-1"]);
          const { requests, transport } = makeFetchTransport((req) => {
            const token = req.authorization?.replace(/^Bearer\s+/, "") ?? "";
            if (!acceptedKeys.has(token)) {
              return {
                status: 401,
                body: {
                  error: {
                    message: `Incorrect API key provided: ${token} (raw secret echo)`,
                    type: "invalid_request_error",
                    code: "invalid_api_key",
                  },
                },
              };
            }
            if (token === "sk-good-key-2") {
              return { status: 200, body: modelListPayload(["gpt-6.3-astra"]) };
            }
            return { status: 200, body: modelListPayload(["gpt-6.1-terra", "gpt-5.4-mini"]) };
          });

          const host = yield* ProviderHost.ProviderHost;
          const instance = yield* OpenAIDriver.create({
            instanceId,
            displayName: undefined,
            environment: [],
            enabled: true,
            config: { enabled: true, organizationId: "org-main", projectId: "proj_main" },
          }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

          const otherInstance = yield* OpenAIDriver.create({
            instanceId: workInstanceId,
            displayName: "OpenAI Work",
            environment: [],
            enabled: true,
            config: { enabled: true, organizationId: "org-work", projectId: "proj_work" },
          }).pipe(Effect.provideService(OpenAISdkTestTransport, transport));

          assert.notStrictEqual(
            instance.auth!.credentialBinding?.key,
            otherInstance.auth!.credentialBinding?.key,
          );

          const enroll = (
            targetInstance: typeof instance,
            targetId: ProviderInstanceId,
            apiKey: string,
            expectedOutcome: "succeeded" | "failed",
          ) =>
            Effect.gen(function* () {
              const waitingFiber = yield* waitForPhase(
                targetInstance.auth!.subscribe("owner-1"),
                (state) => state.phase === "waiting" && state.interaction?.type === "credentials",
              ).pipe(Effect.forkChild);
              const doneFiber = yield* waitForPhase(
                targetInstance.auth!.subscribe("owner-1"),
                (state) => state.phase === expectedOutcome,
              ).pipe(Effect.forkChild);
              yield* targetInstance.auth!.start("owner-1");
              const waiting = yield* Fiber.join(waitingFiber);
              yield* targetInstance.auth!.respond!("owner-1", {
                instanceId: targetId,
                flowId: waiting.flowId!,
                interactionId: waiting.interaction!.id,
                response: { type: "credentials", values: { apiKey } },
              });
              return yield* Fiber.join(doneFiber);
            });

          // 1. Initial enrollment with sk-good-key-1 succeeds.
          yield* enroll(instance, instanceId, "sk-good-key-1", "succeeded");
          const initialSnapshot = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(initialSnapshot.status, "ready");
          assert.deepEqual(
            initialSnapshot.models.map((model) => model.slug),
            ["gpt-6.1-terra", "gpt-5.4-mini"],
          );
          // Peer instance remains unauthenticated.
          const otherSnapshot = yield* otherInstance.snapshot.refresh;
          assert.strictEqual(otherSnapshot.auth.status, "unauthenticated");

          // 2. Active session held under withAccess must be stopped when rotation starts.
          const sessionEntered = yield* Deferred.make<void>();
          const sessionClosed = yield* Deferred.make<void>();
          const sessionFiber = yield* Effect.scoped(
            instance.auth!.withAccess!(
              Effect.gen(function* () {
                const scope = yield* Scope.Scope;
                yield* Scope.addFinalizer(
                  scope,
                  Deferred.succeed(sessionClosed, undefined).pipe(Effect.asVoid),
                );
                yield* Deferred.succeed(sessionEntered, undefined);
                return yield* Effect.never;
              }),
            ),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(sessionEntered);

          // 3. Rotation with rejected candidate fails safely and preserves sk-good-key-1.
          const failedRotation = yield* enroll(
            instance,
            instanceId,
            "sk-bad-candidate-999",
            "failed",
          );
          yield* Deferred.await(sessionClosed);
          assert.isTrue(Exit.isFailure(yield* Fiber.await(sessionFiber)));
          assert.notInclude(failedRotation.message ?? "", "sk-bad-candidate-999");
          assert.notInclude(failedRotation.message ?? "", "raw secret echo");

          const storedAfterFailed = yield* (yield* host.credentials("openai", instanceId)).get;
          assert.isTrue(Option.isSome(storedAfterFailed));
          assert.include(
            new TextDecoder().decode(Option.getOrThrow(storedAfterFailed)),
            "sk-good-key-1",
          );

          // 4. Rotation with valid candidate atomically replaces sk-good-key-1 with sk-good-key-2.
          acceptedKeys = new Set(["sk-good-key-2"]);
          yield* enroll(instance, instanceId, "sk-good-key-2", "succeeded");
          const rotatedSnapshot = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(rotatedSnapshot.status, "ready");
          assert.deepEqual(
            rotatedSnapshot.models.map((model) => model.slug),
            ["gpt-6.3-astra"],
          );

          // 5. Logout stops active sessions, deletes stored credential, and clears models.
          const logoutSessionEntered = yield* Deferred.make<void>();
          const logoutSessionClosed = yield* Deferred.make<void>();
          const logoutSessionFiber = yield* Effect.scoped(
            instance.auth!.withAccess!(
              Effect.gen(function* () {
                const scope = yield* Scope.Scope;
                yield* Scope.addFinalizer(
                  scope,
                  Deferred.succeed(logoutSessionClosed, undefined).pipe(Effect.asVoid),
                );
                yield* Deferred.succeed(logoutSessionEntered, undefined);
                return yield* Effect.never;
              }),
            ),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(logoutSessionEntered);

          let externalStopCount = 0;
          yield* instance.auth!.logout(
            Effect.sync(() => {
              externalStopCount += 1;
            }),
          );
          yield* Deferred.await(logoutSessionClosed);
          assert.isTrue(Exit.isFailure(yield* Fiber.await(logoutSessionFiber)));
          assert.strictEqual(externalStopCount, 1);

          const storedAfterLogout = yield* (yield* host.credentials("openai", instanceId)).get;
          assert.isTrue(Option.isNone(storedAfterLogout));

          const loggedOutSnapshot = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(loggedOutSnapshot.auth.status, "unauthenticated");
          assert.strictEqual(loggedOutSnapshot.auth.canLogout, false);
          assert.deepEqual(loggedOutSnapshot.models, []);
          assert.isAtLeast(requests.length, 3);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect.each([
    {
      name: "rejected 401",
      status: 401,
      body: { error: { code: "invalid_api_key", message: "raw-secret-401" } },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "rejected",
      expectedFragment: "rejected",
    },
    {
      name: "restricted 403",
      status: 403,
      body: { error: { code: "permission_denied", message: "raw-secret-403" } },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "restricted",
      expectedFragment: "denied access",
    },
    {
      name: "credit exhausted 429",
      status: 429,
      body: { error: { code: "credit_balance_exhausted", message: "raw-secret-429" } },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "credit_exhausted",
      expectedFragment: "credit balance",
    },
    {
      name: "insufficient quota type 429",
      status: 429,
      body: { error: { type: "insufficient_quota", code: null, message: "raw-secret-quota" } },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "credit_exhausted",
      expectedFragment: "credit balance",
    },
    {
      name: "organization spend limit exceeded ahead of insufficient_quota",
      status: 429,
      body: {
        error: {
          type: "insufficient_quota",
          code: "organization_spend_limit_exceeded",
          message: "raw-secret-org-spend",
        },
      },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "spend_limit_reached",
      expectedFragment: "spend limit",
    },
    {
      name: "project spend limit exceeded ahead of insufficient_quota",
      status: 429,
      body: {
        error: {
          type: "insufficient_quota",
          code: "project_spend_limit_exceeded",
          message: "raw-secret-proj-spend",
        },
      },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "spend_limit_reached",
      expectedFragment: "spend limit",
    },
    {
      name: "api key spend limit exceeded ahead of insufficient_quota",
      status: 429,
      body: {
        error: {
          type: "insufficient_quota",
          code: "api_key_spend_limit_exceeded",
          message: "raw-secret-key-spend",
        },
      },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "spend_limit_reached",
      expectedFragment: "spend limit",
    },
    {
      name: "organization usage limit exceeded ahead of insufficient_quota",
      status: 429,
      body: {
        error: {
          type: "insufficient_quota",
          code: "organization_usage_limit_exceeded",
          message: "raw-secret-org-usage",
        },
      },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "spend_limit_reached",
      expectedFragment: "spend limit",
    },
    {
      name: "billing hard limit reached 429",
      status: 429,
      body: { error: { code: "billing_hard_limit_reached", message: "raw-secret-hard-limit" } },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "spend_limit_reached",
      expectedFragment: "spend limit",
    },
    {
      name: "billing not active 429",
      status: 429,
      body: { error: { code: "billing_not_active", message: "raw-secret-inactive" } },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "spend_limit_reached",
      expectedFragment: "spend limit",
    },
    {
      name: "billing hard limit reached 400",
      status: 400,
      body: { error: { code: "billing_hard_limit_reached", message: "raw-secret-400-limit" } },
      expectedStatus: "error",
      expectedAuth: "unauthenticated",
      expectedKind: "spend_limit_reached",
      expectedFragment: "spend limit",
    },
    {
      name: "transient rate limited 429",
      status: 429,
      body: { error: { code: "rate_limit_exceeded", message: "raw-secret-rate-limit" } },
      expectedStatus: "error",
      expectedAuth: "unknown",
      expectedKind: "rate_limited",
      expectedFragment: "rate-limited",
    },
    {
      name: "authenticated with no priced Responses models",
      status: 200,
      body: modelListPayload(["whisper-1", "text-embedding-3-small"]),
      expectedStatus: "warning",
      expectedAuth: "authenticated",
      expectedKind: null,
      expectedFragment: "no supported priced Responses models",
    },
  ] as const)(
    "reports safe snapshot state for $name without leaking raw upstream errors",
    ({ status, body, expectedStatus, expectedAuth, expectedKind, expectedFragment }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* ProviderHost.ProviderHost;
          const store = yield* host.credentials("openai", instanceId);
          yield* store.set(
            new TextEncoder().encode(
              JSON.stringify({
                version: 1,
                apiKey: "sk-prestored-check",
                verifiedAt: "2026-12-15T00:00:00.000Z",
              }),
            ),
          );

          let capturedContext: OpenAIAdapterRuntimeContext | undefined;
          const customDriver = makeOpenAIDriver({
            makeAdapter: (context) =>
              Effect.sync(() => {
                capturedContext = context;
                return {
                  instanceId: context.instanceId,
                  driver: OpenAIDriver.driverKind,
                  getCapabilities: () => Effect.die("unused"),
                  planSelectionTransition: () => Effect.die("unused"),
                  openSession: () => Effect.die("unused"),
                };
              }),
          });

          const { transport } = makeFetchTransport(() => ({ status, body }));
          const instance = yield* customDriver
            .create({
              instanceId,
              displayName: undefined,
              environment: [],
              enabled: true,
              config: { enabled: true, organizationId: "", projectId: "" },
            })
            .pipe(Effect.provideService(OpenAISdkTestTransport, transport));

          const snapshot = yield* instance.snapshot.refresh;
          assert.strictEqual(snapshot.status, expectedStatus);
          assert.strictEqual(snapshot.auth.status, expectedAuth);
          assert.deepEqual(snapshot.models, []);
          assert.include((snapshot.message ?? "").toLowerCase(), expectedFragment.toLowerCase());
          assert.notInclude(snapshot.message ?? "", "raw-secret-");
          assert.notInclude(JSON.stringify(snapshot), "sk-prestored-check");
          if (expectedKind !== null) {
            const direct = yield* capturedContext!.auth.verifyStoredCredential;
            assert.strictEqual(direct.status, "failed");
            if (direct.status === "failed") {
              assert.strictEqual(direct.error.kind, expectedKind);
            }
          }
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("re-verifies stored key when organization or project target changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const store = yield* host.credentials("openai", instanceId);
        yield* store.set(
          new TextEncoder().encode(
            JSON.stringify({
              version: 1,
              apiKey: "sk-target-key",
              verifiedAt: "2026-12-15T00:00:00.000Z",
              verifiedOrganizationId: "org-old",
              verifiedProjectId: "proj_old",
            }),
          ),
        );

        let capturedContext: OpenAIAdapterRuntimeContext | undefined;
        const customDriver = makeOpenAIDriver({
          makeAdapter: (context) =>
            Effect.sync(() => {
              capturedContext = context;
              return {
                instanceId: context.instanceId,
                driver: OpenAIDriver.driverKind,
                getCapabilities: () => Effect.die("unused"),
                planSelectionTransition: () => Effect.die("unused"),
                openSession: () => Effect.die("unused"),
              };
            }),
        });

        const { requests, transport } = makeFetchTransport((req) => {
          if (req.organization === "org-new" && req.project === "proj_new") {
            return { status: 200, body: modelListPayload(["gpt-6.2-sol"]) };
          }
          return { status: 403, body: { error: { message: "wrong target" } } };
        });

        const instance = yield* customDriver
          .create({
            instanceId,
            displayName: undefined,
            environment: [],
            enabled: true,
            config: { enabled: true, organizationId: "org-new", projectId: "proj_new" },
          })
          .pipe(Effect.provideService(OpenAISdkTestTransport, transport));

        assert.isDefined(capturedContext);
        // Before re-verification, requireVerifiedCredential fails closed on target mismatch.
        const beforeRefreshError = yield* Effect.flip(
          capturedContext!.auth.requireVerifiedCredential,
        );
        assert.include(beforeRefreshError.detail, "target changed");

        // Refreshing verifies against org-new / proj_new and updates stored target metadata.
        const snapshot = yield* instance.snapshot.refresh;
        assert.strictEqual(snapshot.status, "ready");
        assert.deepEqual(
          snapshot.models.map((model) => model.slug),
          ["gpt-6.2-sol"],
        );
        assert.strictEqual(requests[0]?.organization, "org-new");
        assert.strictEqual(requests[0]?.project, "proj_new");

        const verified = yield* capturedContext!.auth.requireVerifiedCredential;
        assert.strictEqual(verified.apiKey, "sk-target-key");
        assert.deepEqual(verified.target, { organizationId: "org-new", projectId: "proj_new" });
      }),
    ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("fails closed on missing accounting service and disabled text generation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const instance = yield* OpenAIDriver.create({
          instanceId,
          displayName: undefined,
          environment: [],
          enabled: true,
          config: { enabled: true, organizationId: "", projectId: "" },
        });

        const textGenError = yield* Effect.flip(
          instance.textGeneration.generateThreadTitle({
            cwd: "/workspace",
            message: "hello",
            modelSelection: { instanceId, model: "gpt-6-luna" },
          }),
        );
        assert.strictEqual(textGenError._tag, "TextGenerationError");

        const openSessionError = yield* Effect.flip(
          instance.orchestrationAdapter.openSession({
            threadId: ThreadId.make("thread-1"),
            providerSessionId: ProviderSessionId.make("session-1"),
            modelSelection: { instanceId, model: "gpt-6-luna" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          }),
        );
        assert.strictEqual(openSessionError._tag, "ProviderAdapterOpenSessionError");
        assert.include(String(openSessionError.cause), "accounting");
      }),
    ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "prevents stale target refresh from resurrecting a key or publishing stale models after logout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseHost = yield* ProviderHost.ProviderHost;
          const baseStore = yield* baseHost.credentials("openai", instanceId);
          yield* baseStore.set(
            new TextEncoder().encode(
              JSON.stringify({
                version: 1,
                apiKey: "sk-old-logout-race",
                verifiedAt: "2026-12-15T00:00:00.000Z",
                verifiedOrganizationId: "org-old",
                verifiedProjectId: "proj_old",
              }),
            ),
          );

          const fetchEntered = Promise.withResolvers<void>();
          const releaseFetch = Promise.withResolvers<void>();
          const removedCredential = yield* Deferred.make<void>();
          let setsAfterRemove = 0;
          let wasRemoved = false;

          const wrappedHost: ProviderHost.ProviderHost["Service"] = {
            ...baseHost,
            credentials: (namespace, bindingId) =>
              baseHost.credentials(namespace, bindingId).pipe(
                Effect.map((store) => ({
                  ...store,
                  set: (bytes) =>
                    Effect.gen(function* () {
                      if (wasRemoved) setsAfterRemove += 1;
                      return yield* store.set(bytes);
                    }),
                  remove: store.remove.pipe(
                    Effect.tap(() =>
                      Effect.gen(function* () {
                        wasRemoved = true;
                        yield* Deferred.succeed(removedCredential, undefined);
                      }),
                    ),
                  ),
                })),
              ),
          };

          const customFetch: typeof globalThis.fetch = async () => {
            fetchEntered.resolve();
            await releaseFetch.promise;
            return new Response(JSON.stringify(modelListPayload(["gpt-6.1-terra"])), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          };

          let capturedContext: OpenAIAdapterRuntimeContext | undefined;
          const customDriver = makeOpenAIDriver({
            makeAdapter: (context) =>
              Effect.sync(() => {
                capturedContext = context;
                return {
                  instanceId: context.instanceId,
                  driver: OpenAIDriver.driverKind,
                  getCapabilities: () => Effect.die("unused"),
                  planSelectionTransition: () => Effect.die("unused"),
                  openSession: () => Effect.die("unused"),
                };
              }),
          });

          const instance = yield* customDriver
            .create({
              instanceId,
              displayName: undefined,
              environment: [],
              enabled: true,
              config: { enabled: true, organizationId: "org-new", projectId: "proj_new" },
            })
            .pipe(
              Effect.provideService(ProviderHost.ProviderHost, wrappedHost),
              Effect.provideService(OpenAISdkTestTransport, { fetch: customFetch }),
            );

          const publishedModels: Array<ReadonlyArray<string>> = [];
          yield* instance.snapshot.streamChanges.pipe(
            Stream.runForEach((snapshot) =>
              Effect.sync(() => {
                publishedModels.push(snapshot.models.map((model) => model.slug));
              }),
            ),
            Effect.forkChild,
          );

          const refreshFiber = yield* Effect.forkChild(instance.snapshot.refresh);
          yield* Effect.promise(() => fetchEntered.promise);

          const logoutFiber = yield* Effect.forkChild(instance.auth!.logout(Effect.void));
          yield* Deferred.await(removedCredential);

          yield* Effect.sync(() => {
            releaseFetch.resolve();
          });
          yield* Fiber.join(refreshFiber);
          yield* Fiber.join(logoutFiber);

          assert.strictEqual(setsAfterRemove, 0);
          assert.isTrue(Option.isNone(yield* baseStore.get));
          const finalSnapshot = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(finalSnapshot.auth.status, "unauthenticated");
          assert.strictEqual(finalSnapshot.auth.canLogout, false);
          assert.deepEqual(finalSnapshot.models, []);
          assert.deepEqual(capturedContext!.getDiscoveredCatalog(), []);
          assert.isFalse(publishedModels.some((slugs) => slugs.includes("gpt-6.1-terra")));
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("prevents stale target refresh from overwriting a replacement key or catalog", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseHost = yield* ProviderHost.ProviderHost;
        const baseStore = yield* baseHost.credentials("openai", instanceId);
        yield* baseStore.set(
          new TextEncoder().encode(
            JSON.stringify({
              version: 1,
              apiKey: "sk-old-replace-race",
              verifiedAt: "2026-12-15T00:00:00.000Z",
              verifiedOrganizationId: "org-old",
              verifiedProjectId: "proj_old",
            }),
          ),
        );

        const oldFetchEntered = Promise.withResolvers<void>();
        const releaseOldFetch = Promise.withResolvers<void>();
        const newKeyPersisted = yield* Deferred.make<void>();
        const persistedPayloads: Array<string> = [];

        const wrappedHost: ProviderHost.ProviderHost["Service"] = {
          ...baseHost,
          credentials: (namespace, bindingId) =>
            baseHost.credentials(namespace, bindingId).pipe(
              Effect.map((store) => ({
                ...store,
                set: (bytes) =>
                  Effect.gen(function* () {
                    const decoded = new TextDecoder().decode(bytes);
                    persistedPayloads.push(decoded);
                    yield* store.set(bytes);
                    if (decoded.includes("sk-new-replace-race")) {
                      yield* Deferred.succeed(newKeyPersisted, undefined);
                    }
                  }),
              })),
            ),
        };

        const customFetch: typeof globalThis.fetch = async (input, init) => {
          const headers = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : undefined),
          );
          const authHeader = headers.get("authorization") ?? "";
          if (authHeader.includes("sk-old-replace-race")) {
            oldFetchEntered.resolve();
            await releaseOldFetch.promise;
            return new Response(JSON.stringify(modelListPayload(["gpt-6.1-terra"])), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify(modelListPayload(["gpt-6.3-astra"])), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        };

        let capturedContext: OpenAIAdapterRuntimeContext | undefined;
        const customDriver = makeOpenAIDriver({
          makeAdapter: (context) =>
            Effect.sync(() => {
              capturedContext = context;
              return {
                instanceId: context.instanceId,
                driver: OpenAIDriver.driverKind,
                getCapabilities: () => Effect.die("unused"),
                planSelectionTransition: () => Effect.die("unused"),
                openSession: () => Effect.die("unused"),
              };
            }),
        });

        const instance = yield* customDriver
          .create({
            instanceId,
            displayName: undefined,
            environment: [],
            enabled: true,
            config: { enabled: true, organizationId: "org-new", projectId: "proj_new" },
          })
          .pipe(
            Effect.provideService(ProviderHost.ProviderHost, wrappedHost),
            Effect.provideService(OpenAISdkTestTransport, { fetch: customFetch }),
          );

        const publishedModels: Array<ReadonlyArray<string>> = [];
        yield* instance.snapshot.streamChanges.pipe(
          Stream.runForEach((snapshot) =>
            Effect.sync(() => {
              publishedModels.push(snapshot.models.map((model) => model.slug));
            }),
          ),
          Effect.forkChild,
        );

        const refreshFiber = yield* Effect.forkChild(instance.snapshot.refresh);
        yield* Effect.promise(() => oldFetchEntered.promise);

        const waitingFiber = yield* waitForPhase(
          instance.auth!.subscribe("owner-1"),
          (state) => state.phase === "waiting" && state.interaction?.type === "credentials",
        ).pipe(Effect.forkChild);
        const succeededFiber = yield* waitForPhase(
          instance.auth!.subscribe("owner-1"),
          (state) => state.phase === "succeeded",
        ).pipe(Effect.forkChild);

        yield* instance.auth!.start("owner-1");
        const waiting = yield* Fiber.join(waitingFiber);
        yield* instance.auth!.respond!("owner-1", {
          instanceId,
          flowId: waiting.flowId!,
          interactionId: waiting.interaction!.id,
          response: {
            type: "credentials",
            values: { apiKey: "sk-new-replace-race" },
          },
        });
        yield* Deferred.await(newKeyPersisted);

        yield* Effect.sync(() => {
          releaseOldFetch.resolve();
        });
        yield* Fiber.join(refreshFiber);
        yield* Fiber.join(succeededFiber);

        assert.strictEqual(persistedPayloads.length, 1);
        assert.include(persistedPayloads[0]!, "sk-new-replace-race");

        const storedBytes = Option.getOrThrow(yield* baseStore.get);
        assert.include(new TextDecoder().decode(storedBytes), "sk-new-replace-race");

        const finalSnapshot = yield* instance.snapshot.getSnapshot;
        assert.strictEqual(finalSnapshot.status, "ready");
        assert.deepEqual(
          finalSnapshot.models.map((model) => model.slug),
          ["gpt-6.3-astra"],
        );
        assert.deepEqual(
          capturedContext!.getDiscoveredCatalog().map((entry) => entry.profile.id),
          ["gpt-6.3-astra"],
        );
        assert.isFalse(publishedModels.some((slugs) => slugs.includes("gpt-6.1-terra")));
      }),
    ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "fails closed when persisting a re-verified target fails instead of marking verified",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseHost = yield* ProviderHost.ProviderHost;
          const baseStore = yield* baseHost.credentials("openai", instanceId);
          yield* baseStore.set(
            new TextEncoder().encode(
              JSON.stringify({
                version: 1,
                apiKey: "sk-write-fail-key",
                verifiedAt: "2026-12-15T00:00:00.000Z",
                verifiedOrganizationId: "org-old",
                verifiedProjectId: "proj_old",
              }),
            ),
          );

          const wrappedHost: ProviderHost.ProviderHost["Service"] = {
            ...baseHost,
            credentials: (namespace, bindingId) =>
              baseHost.credentials(namespace, bindingId).pipe(
                Effect.map((store) => ({
                  ...store,
                  set: () =>
                    Effect.fail(
                      new ProviderCredentialError({
                        operation: "set",
                        cause: new Error("simulated keychain write failure"),
                      }),
                    ),
                })),
              ),
          };

          const { transport } = makeFetchTransport(() => ({
            status: 200,
            body: modelListPayload(["gpt-6.2-sol"]),
          }));

          let capturedContext: OpenAIAdapterRuntimeContext | undefined;
          const customDriver = makeOpenAIDriver({
            makeAdapter: (context) =>
              Effect.sync(() => {
                capturedContext = context;
                return {
                  instanceId: context.instanceId,
                  driver: OpenAIDriver.driverKind,
                  getCapabilities: () => Effect.die("unused"),
                  planSelectionTransition: () => Effect.die("unused"),
                  openSession: () => Effect.die("unused"),
                };
              }),
          });

          const instance = yield* customDriver
            .create({
              instanceId,
              displayName: undefined,
              environment: [],
              enabled: true,
              config: { enabled: true, organizationId: "org-new", projectId: "proj_new" },
            })
            .pipe(
              Effect.provideService(ProviderHost.ProviderHost, wrappedHost),
              Effect.provideService(OpenAISdkTestTransport, transport),
            );

          const snapshot = yield* instance.snapshot.refresh;
          assert.strictEqual(snapshot.status, "error");
          assert.strictEqual(snapshot.auth.status, "unknown");
          assert.strictEqual(snapshot.auth.canLogout, true);
          assert.deepEqual(snapshot.models, []);
          assert.include(snapshot.message ?? "", "could not save the updated credential state");
          assert.notInclude(JSON.stringify(snapshot), "sk-write-fail-key");
          assert.deepEqual(capturedContext!.getDiscoveredCatalog(), []);

          const directVerification = yield* capturedContext!.auth.verifyStoredCredential;
          assert.strictEqual(directVerification.status, "failed");
          if (directVerification.status === "failed") {
            assert.strictEqual(directVerification.error.kind, "storage_error");
          }

          const requireError = yield* Effect.flip(capturedContext!.auth.requireVerifiedCredential);
          assert.include(requireError.detail, "target changed");
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect.each([
    { name: "invalid JSON", payload: "{not-valid-json" },
    {
      name: "unsupported schema version",
      payload: JSON.stringify({ version: 99, apiKey: "sk-x" }),
    },
  ] as const)(
    "fails closed on corrupt stored credentials ($name) while allowing logout to clear them",
    ({ payload }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* ProviderHost.ProviderHost;
          const store = yield* host.credentials("openai", instanceId);
          yield* store.set(new TextEncoder().encode(payload));

          const { requests, transport } = makeFetchTransport(() => ({
            status: 200,
            body: modelListPayload(["gpt-6.2-sol"]),
          }));

          let capturedContext: OpenAIAdapterRuntimeContext | undefined;
          const customDriver = makeOpenAIDriver({
            makeAdapter: (context) =>
              Effect.sync(() => {
                capturedContext = context;
                return {
                  instanceId: context.instanceId,
                  driver: OpenAIDriver.driverKind,
                  getCapabilities: () => Effect.die("unused"),
                  planSelectionTransition: () => Effect.die("unused"),
                  openSession: () => Effect.die("unused"),
                };
              }),
          });

          const instance = yield* customDriver
            .create({
              instanceId,
              displayName: undefined,
              environment: [],
              enabled: true,
              config: { enabled: true, organizationId: "", projectId: "" },
            })
            .pipe(Effect.provideService(OpenAISdkTestTransport, transport));

          const initialSnapshot = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(initialSnapshot.auth.canLogout, true);

          const refreshed = yield* instance.snapshot.refresh;
          assert.strictEqual(refreshed.status, "error");
          assert.strictEqual(refreshed.auth.status, "unauthenticated");
          assert.strictEqual(refreshed.auth.canLogout, true);
          assert.deepEqual(refreshed.models, []);
          assert.include(refreshed.message ?? "", "unreadable");
          assert.strictEqual(requests.length, 0);

          const readError = yield* Effect.flip(capturedContext!.auth.readStoredCredential);
          assert.include(readError.detail, "unreadable");

          const requireError = yield* Effect.flip(capturedContext!.auth.requireVerifiedCredential);
          assert.include(requireError.detail, "unreadable");

          yield* instance.auth!.logout(Effect.void);
          assert.isTrue(Option.isNone(yield* store.get));

          const afterLogout = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(afterLogout.status, "warning");
          assert.strictEqual(afterLogout.auth.status, "unauthenticated");
          assert.strictEqual(afterLogout.auth.canLogout, false);
          assert.strictEqual(requests.length, 0);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("blocks credential reads and verification when the instance is disabled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseHost = yield* ProviderHost.ProviderHost;
        const baseStore = yield* baseHost.credentials("openai", instanceId);
        yield* baseStore.set(
          new TextEncoder().encode(
            JSON.stringify({
              version: 1,
              apiKey: "sk-disabled-must-not-be-read",
              verifiedAt: "2026-12-15T00:00:00.000Z",
            }),
          ),
        );

        let credentialGets = 0;
        const wrappedHost: ProviderHost.ProviderHost["Service"] = {
          ...baseHost,
          credentials: (namespace, bindingId) =>
            baseHost.credentials(namespace, bindingId).pipe(
              Effect.map((store) => ({
                ...store,
                get: Effect.gen(function* () {
                  credentialGets += 1;
                  return yield* store.get;
                }),
              })),
            ),
        };

        const { requests, transport } = makeFetchTransport(() => ({
          status: 200,
          body: modelListPayload(["gpt-6.2-sol"]),
        }));

        let capturedContext: OpenAIAdapterRuntimeContext | undefined;
        const customDriver = makeOpenAIDriver({
          makeAdapter: (context) =>
            Effect.sync(() => {
              capturedContext = context;
              return {
                instanceId: context.instanceId,
                driver: OpenAIDriver.driverKind,
                getCapabilities: () => Effect.die("unused"),
                planSelectionTransition: () => Effect.die("unused"),
                openSession: () => Effect.die("unused"),
              };
            }),
        });

        const instance = yield* customDriver
          .create({
            instanceId,
            displayName: undefined,
            environment: [],
            enabled: false,
            config: { enabled: false, organizationId: "", projectId: "" },
          })
          .pipe(
            Effect.provideService(ProviderHost.ProviderHost, wrappedHost),
            Effect.provideService(OpenAISdkTestTransport, transport),
          );

        const refreshed = yield* instance.snapshot.refresh;
        assert.strictEqual(refreshed.status, "disabled");
        assert.strictEqual(refreshed.enabled, false);
        assert.deepEqual(refreshed.models, []);
        assert.strictEqual(credentialGets, 0);
        assert.strictEqual(requests.length, 0);

        const hasStored = yield* capturedContext!.auth.hasStoredCredential;
        assert.strictEqual(hasStored, false);

        const readError = yield* Effect.flip(capturedContext!.auth.readStoredCredential);
        assert.include(readError.detail, "Enable this OpenAI API instance");

        const requireError = yield* Effect.flip(capturedContext!.auth.requireVerifiedCredential);
        assert.include(requireError.detail, "Enable this OpenAI API instance");

        const verifyResult = yield* capturedContext!.auth.verifyStoredCredential;
        assert.strictEqual(verifyResult.status, "failed");
        if (verifyResult.status === "failed") {
          assert.strictEqual(verifyResult.error.kind, "restricted");
          assert.strictEqual(verifyResult.hasStoredCredential, false);
        }

        assert.strictEqual(credentialGets, 0);
        assert.strictEqual(requests.length, 0);

        // Revoking a previously stored key while disabled still succeeds without reading it.
        yield* instance.auth!.logout(Effect.void);
        assert.strictEqual(credentialGets, 0);
        assert.isTrue(Option.isNone(yield* baseStore.get));
      }),
    ).pipe(Effect.provide(makeTestLayer())),
  );
});
