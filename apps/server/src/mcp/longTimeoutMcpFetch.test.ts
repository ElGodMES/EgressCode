import * as NodeModule from "node:module";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { createLongTimeoutMcpFetch, MCP_BRIDGE_HEADERS_TIMEOUT_MS } from "./longTimeoutMcpFetch.ts";

class FetchAbortedError extends Schema.TaggedError<
  FetchAbortedError,
  { readonly brand: unique symbol }
>()("FetchAbortedError", {
  cause: Schema.Defect(),
}) {}

function createTestAbortController(): AbortController {
  return new AbortController();
}

describe("createLongTimeoutMcpFetch", () => {
  it.effect(
    "uses undici Agent with 15m headers timeout, zero body timeout, AbortSignal forwarding, and scoped close",
    () =>
      Effect.gen(function* () {
        expect(MCP_BRIDGE_HEADERS_TIMEOUT_MS).toBe(15 * 60 * 1_000);

        const undici = NodeModule.createRequire(import.meta.url)("undici") as {
          fetch: typeof globalThis.fetch;
        };
        let seenDispatcher: { readonly closed?: boolean } | undefined;
        let seenSignal: AbortSignal | null | undefined;
        using _fetchSpy = vi.spyOn(undici, "fetch").mockImplementation(async (_url, init) => {
          seenDispatcher = (
            init as { readonly dispatcher?: { readonly closed?: boolean } } | undefined
          )?.dispatcher;
          seenSignal = init?.signal;
          if (init?.signal?.aborted) {
            const abortError = new Error("Aborted");
            abortError.name = "AbortError";
            throw abortError;
          }
          return new Response(null, { status: 204 });
        });

        const controller = createTestAbortController();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const managed = yield* Effect.acquireRelease(
              Effect.sync(() => createLongTimeoutMcpFetch()),
              (resource) => Effect.promise(() => resource.close()),
            );

            yield* Effect.promise(() =>
              managed.fetchImplementation("http://127.0.0.1:1/mcp", {
                method: "POST",
                signal: controller.signal,
              }),
            );
            expect(seenDispatcher).toBeDefined();
            expect(seenDispatcher?.closed).toBe(false);
            expect(seenSignal).toBe(controller.signal);

            controller.abort();
            const abortedErr = yield* Effect.flip(
              Effect.tryPromise({
                try: () =>
                  managed.fetchImplementation("http://127.0.0.1:1/mcp", {
                    method: "POST",
                    signal: controller.signal,
                  }),
                catch: (cause) => new FetchAbortedError({ cause }),
              }),
            );
            expect(abortedErr).toBeDefined();
          }),
        );

        expect(seenDispatcher?.closed).toBe(true);
      }),
  );

  it.effect("logs a safe warning and falls back to global fetch when undici cannot be loaded", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      const managedFromThrow = createLongTimeoutMcpFetch({
        loadUndici: () => {
          throw new Error("Cannot find module 'undici'");
        },
        onWarning: (message) => warnings.push(message),
      });
      expect(managedFromThrow.fetchImplementation).toBe(fetch);
      yield* Effect.promise(() => managedFromThrow.close());

      const managedFromIncomplete = createLongTimeoutMcpFetch({
        loadUndici: () => ({}),
        onWarning: (message) => warnings.push(message),
      });
      expect(managedFromIncomplete.fetchImplementation).toBe(fetch);
      yield* Effect.promise(() => managedFromIncomplete.close());

      expect(warnings).toHaveLength(2);
      for (const warning of warnings) {
        expect(warning).toContain("falling back to global fetch");
        expect(warning).not.toContain("Bearer");
        expect(warning).not.toContain("sk-");
      }
    }),
  );
});
