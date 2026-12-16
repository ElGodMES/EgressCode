import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId, type ProviderAuthState } from "@egresscode/contracts";
import * as TestProviderHost from "@egresscode/provider-testing/TestProviderHost";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import { makeGeminiAuth, type GeminiAuth } from "./GeminiAuth.ts";
import {
  GeminiClientError,
  GeminiTestTransport,
  type GeminiTestTransportService,
} from "./GeminiVertexClient.ts";

const makeAuthTestLayer = () =>
  Layer.mergeAll(
    TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
    NodeCrypto.layer,
  );

const awaitCredentialsPrompt = (auth: GeminiAuth, sessionId: string) =>
  Effect.gen(function* () {
    const startState = yield* auth.controller.start(sessionId, Effect.void, "gemini-api-key");
    if (startState.interaction?.type === "credentials") {
      return startState;
    }
    const next = yield* auth.controller.subscribe(sessionId).pipe(
      Stream.filter(
        (state: ProviderAuthState) =>
          state.interaction?.type === "credentials" ||
          state.phase === "failed" ||
          state.phase === "succeeded",
      ),
      Stream.runHead,
    );
    return Option.getOrThrow(next);
  });

const awaitTerminalAuthState = (
  controller: {
    readonly subscribe: (sessionId: string) => Stream.Stream<ProviderAuthState>;
  },
  sessionId: string,
) =>
  controller.subscribe(sessionId).pipe(
    Stream.filter(
      (state: ProviderAuthState) =>
        state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled",
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

describe("GeminiAuth (API key mode)", () => {
  effectIt.effect(
    "exposes credentials interaction shape, verifies before storing, preserves valid key on rejected rotation, and recovers on key error or removal",
    () =>
      Effect.gen(function* () {
        const requests: Array<{
          readonly url: string;
          readonly headers: Headers;
          readonly redirect: RequestInit["redirect"];
        }> = [];
        let adcCalls = 0;
        const validKeys = new Set(["AQ.valid-first-key-123456", "AQ.valid-second-key-789012"]);

        const transport: GeminiTestTransportService = {
          getAccessToken: () => {
            adcCalls += 1;
            throw new Error("ADC must never be called in Gemini API key mode");
          },
          fetch: async (input, init) => {
            const url = String(input);
            const headers = new Headers(init?.headers);
            requests.push({ url, headers, redirect: init?.redirect });
            const key = headers.get("x-goog-api-key") ?? "";
            if (!validKeys.has(key)) {
              return new Response(
                JSON.stringify({
                  error: {
                    message: `API_KEY_INVALID for x-goog-api-key: ${key}`,
                  },
                }),
                { status: 401 },
              );
            }
            if (
              url.includes("/models/gemini-3-flash-preview:countTokens") ||
              url.includes("/models/gemini-3.1-pro-preview:countTokens")
            ) {
              return new Response(JSON.stringify({ totalTokens: 3 }), { status: 200 });
            }
            return new Response(JSON.stringify({ error: { message: "Model not found" } }), {
              status: 404,
            });
          },
        };

        let verifiedCount = 0;
        let loggedOutCount = 0;
        let rejectedCount = 0;
        const instanceId = ProviderInstanceId.make("gemini-key-auth");

        const auth = yield* makeGeminiAuth({
          instanceId,
          enabled: true,
          onVerified: () =>
            Effect.sync(() => {
              verifiedCount += 1;
            }),
          onLoggedOut: Effect.sync(() => {
            loggedOutCount += 1;
          }),
          onCredentialRejected: () =>
            Effect.sync(() => {
              rejectedCount += 1;
            }),
        }).pipe(Effect.provideService(GeminiTestTransport, transport));

        // 1. Connect initial valid key via credentials interaction.
        const prompt1 = yield* awaitCredentialsPrompt(auth, "sess-1");
        expect(prompt1.interaction).toMatchObject({
          type: "credentials",
          fields: [{ name: "apiKey", label: "Google Cloud API key", secret: true }],
        });
        yield* auth.controller.respond!("sess-1", {
          instanceId,
          flowId: prompt1.flowId!,
          interactionId: prompt1.interaction!.id,
          response: {
            type: "credentials",
            values: { apiKey: "AQ.valid-first-key-123456" },
          },
        });
        const state1 = yield* awaitTerminalAuthState(auth.controller, "sess-1");
        expect(state1.phase).toBe("succeeded");
        expect(verifiedCount).toBe(1);
        expect(adcCalls).toBe(0);

        // Verify express endpoint, documented Express models only, header-only key, no URL key, and redirect: "error".
        expect(requests.map((req) => req.url)).toEqual([
          "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3-flash-preview:countTokens",
          "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.1-pro-preview:countTokens",
        ]);
        for (const req of requests) {
          expect(req.url).not.toContain("projects/");
          expect(req.url).not.toContain("key=");
          expect(req.headers.get("x-goog-api-key")).toBe("AQ.valid-first-key-123456");
          expect(req.headers.get("authorization")).toBeNull();
          expect(req.headers.get("x-goog-user-project")).toBeNull();
          expect(req.redirect).toBe("error");
        }

        // Immediate access and guarded execution following succeeded auth must work deterministically.
        expect(yield* auth.controller.isChangingCredentials!).toBe(false);
        const cred1 = yield* auth.requireVerifiedCredential();
        expect(cred1.apiKey).toBe("AQ.valid-first-key-123456");
        const guardedCred1 = yield* Effect.scoped(
          auth.withAccess(auth.requireVerifiedCredential()),
        );
        expect(guardedCred1.apiKey).toBe("AQ.valid-first-key-123456");
        const epoch1 = cred1.epoch;

        // 2. Active rotation still blocks access while changing; rejected rotation preserves prior valid key.
        const promptBad = yield* awaitCredentialsPrompt(auth, "sess-bad");
        expect(yield* auth.controller.isChangingCredentials!).toBe(true);
        const duringRotationExit = yield* Effect.exit(auth.requireVerifiedCredential());
        expect(Exit.isFailure(duringRotationExit)).toBe(true);
        const duringRotationAccessExit = yield* Effect.exit(
          Effect.scoped(auth.withAccess(Effect.void)),
        );
        expect(Exit.isFailure(duringRotationAccessExit)).toBe(true);
        yield* auth.controller.respond!("sess-bad", {
          instanceId,
          flowId: promptBad.flowId!,
          interactionId: promptBad.interaction!.id,
          response: {
            type: "credentials",
            values: { apiKey: "AQ.rejected-bad-key-999999" },
          },
        });
        const stateBad = yield* awaitTerminalAuthState(auth.controller, "sess-bad");
        expect(stateBad.phase).toBe("failed");
        expect(stateBad.message ?? "").not.toContain("AQ.rejected-bad-key-999999");

        const credAfterBad = yield* auth.requireVerifiedCredential({
          epoch: epoch1,
          fingerprint: cred1.fingerprint,
        });
        expect(credAfterBad.apiKey).toBe("AQ.valid-first-key-123456");
        expect(credAfterBad.epoch).toBe(epoch1);

        // 3. Valid rotation replaces stored key, bumps epoch, and rejects stale epoch/fingerprint.
        const prompt2 = yield* awaitCredentialsPrompt(auth, "sess-2");
        yield* auth.controller.respond!("sess-2", {
          instanceId,
          flowId: prompt2.flowId!,
          interactionId: prompt2.interaction!.id,
          response: {
            type: "credentials",
            values: { apiKey: "AQ.valid-second-key-789012" },
          },
        });
        const state2 = yield* awaitTerminalAuthState(auth.controller, "sess-2");
        expect(state2.phase).toBe("succeeded");

        const staleExit = yield* Effect.exit(
          auth.requireVerifiedCredential({ epoch: epoch1, fingerprint: cred1.fingerprint }),
        );
        expect(Exit.isFailure(staleExit)).toBe(true);

        const cred2 = yield* auth.requireVerifiedCredential();
        expect(cred2.apiKey).toBe("AQ.valid-second-key-789012");
        expect(cred2.epoch).toBeGreaterThan(epoch1);

        // 4. Key-error recovery: notifyCredentialRejected invalidates cache and triggers callback.
        validKeys.delete("AQ.valid-second-key-789012");
        yield* auth.notifyCredentialRejected(
          cred2.fingerprint,
          new GeminiClientError({ kind: "unauthorized", status: 401, detail: "Key revoked" }),
        );
        expect(rejectedCount).toBe(1);

        const failedVerify = yield* auth.verifyStoredCredential;
        expect(failedVerify.status).toBe("failed");
        if (failedVerify.status === "failed") {
          expect(failedVerify.hasStoredCredential).toBe(true);
          expect(failedVerify.error.kind).toBe("unauthorized");
          expect(failedVerify.error.detail).not.toContain("AQ.valid-second-key-789012");
        }

        // 5. Logout removes stored key and bumps epoch.
        yield* auth.controller.logout(Effect.void);
        expect(loggedOutCount).toBe(1);
        expect(yield* auth.hasStoredCredential).toBe(false);
        const afterLogoutVerify = yield* auth.verifyStoredCredential;
        expect(afterLogoutVerify.status).toBe("missing");
        expect(adcCalls).toBe(0);
      }).pipe(Effect.provide(makeAuthTestLayer())),
  );

  effectIt.effect("refuses redirects in API key mode without leaking the key", () =>
    Effect.gen(function* () {
      const transport: GeminiTestTransportService = {
        getAccessToken: () => {
          throw new Error("ADC must never run");
        },
        fetch: async () =>
          new Response("", {
            status: 302,
            headers: { location: "https://evil.example/steal" },
          }),
      };

      const redirectInstanceId = ProviderInstanceId.make("gemini-redirect");
      const auth = yield* makeGeminiAuth({
        instanceId: redirectInstanceId,
        enabled: true,
        onVerified: () => Effect.void,
        onLoggedOut: Effect.void,
      }).pipe(Effect.provideService(GeminiTestTransport, transport));

      const prompt = yield* awaitCredentialsPrompt(auth, "sess-redir");
      yield* auth.controller.respond!("sess-redir", {
        instanceId: redirectInstanceId,
        flowId: prompt.flowId!,
        interactionId: prompt.interaction!.id,
        response: {
          type: "credentials",
          values: { apiKey: "AQ.redirect-secret-key-55555" },
        },
      });
      const terminal = yield* awaitTerminalAuthState(auth.controller, "sess-redir");
      expect(terminal.phase).toBe("failed");
      expect(terminal.message ?? "").toContain("redirect");
      expect(terminal.message ?? "").not.toContain("AQ.redirect-secret-key-55555");
      expect(yield* auth.hasStoredCredential).toBe(false);
    }).pipe(Effect.provide(makeAuthTestLayer())),
  );
});
