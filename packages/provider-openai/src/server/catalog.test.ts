// @effect-diagnostics nodeBuiltinImport:off -- Loopback HTTP fixture exercises the official SDK over real sockets.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  buildOpenAIModelCatalog,
  getOpenAIModelProfile,
  isOpenAIModelShutDown,
  OPENAI_MODEL_PROFILES,
} from "./catalog.ts";
import { listOpenAIProjectModels, OpenAISdkTestTransport } from "./sdk.ts";

const DEC_15_2026_MS = Date.parse("2026-12-15T12:00:00.000Z");

describe("OpenAI documented model profiles", () => {
  it("encodes verified standard, cached, long-context and effort capabilities for all 7 models", () => {
    assert.deepEqual(OPENAI_MODEL_PROFILES.map((profile) => profile.id).toSorted(), [
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.5",
      "gpt-6-luna",
      "gpt-6.1-terra",
      "gpt-6.2-sol",
      "gpt-6.3-astra",
    ]);

    const expected = [
      {
        id: "gpt-6-luna",
        input: 0.1,
        cached: 0.01,
        output: 0.5,
        context: 1_050_000,
        maxOut: 128_000,
        hasLongSurcharge: true,
        efforts: ["none", "low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-6.1-terra",
        input: 1,
        cached: 0.05,
        output: 5,
        context: 1_050_000,
        maxOut: 128_000,
        hasLongSurcharge: true,
        efforts: ["none", "low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-6.2-sol",
        input: 2,
        cached: 0.1,
        output: 10,
        context: 1_050_000,
        maxOut: 128_000,
        hasLongSurcharge: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-6.3-astra",
        input: 8,
        cached: 0.4,
        output: 40,
        context: 1_050_000,
        maxOut: 128_000,
        hasLongSurcharge: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-5.4-mini",
        input: 0.75,
        cached: 0.075,
        output: 4.5,
        context: 400_000,
        maxOut: 128_000,
        hasLongSurcharge: false,
        efforts: ["none", "low", "medium", "high", "xhigh"],
        defaultEffort: "none",
      },
      {
        id: "gpt-5.4",
        input: 2.5,
        cached: 0.25,
        output: 15,
        context: 1_050_000,
        maxOut: 128_000,
        hasLongSurcharge: true,
        efforts: ["none", "low", "medium", "high", "xhigh"],
        defaultEffort: "none",
      },
      {
        id: "gpt-5.5",
        input: 5,
        cached: 0.5,
        output: 30,
        context: 1_050_000,
        maxOut: 128_000,
        hasLongSurcharge: true,
        efforts: ["none", "low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      },
    ] as const;

    for (const row of expected) {
      const profile = getOpenAIModelProfile(row.id);
      assert.isDefined(profile, `expected profile for ${row.id}`);
      assert.strictEqual(profile!.pricing.inputUsdPer1M, row.input);
      assert.strictEqual(profile!.pricing.cachedInputUsdPer1M, row.cached);
      assert.strictEqual(profile!.pricing.outputUsdPer1M, row.output);
      assert.strictEqual(profile!.contextWindowTokens, row.context);
      assert.strictEqual(profile!.maxOutputTokens, row.maxOut);
      assert.deepEqual(profile!.supportedReasoningEfforts, row.efforts);
      assert.strictEqual(profile!.defaultReasoningEffort, row.defaultEffort);
      assert.deepEqual(profile!.pricing.cacheWriteMultipliers, { ttl30m: 1.25, ttl12h: 2.5 });
      if (row.hasLongSurcharge) {
        assert.deepEqual(profile!.pricing.longContext, {
          inputThresholdTokens: 272_000,
          inputMultiplier: 2,
          cachedInputMultiplier: 2,
          outputMultiplier: 1.5,
        });
      } else {
        assert.isNull(profile!.pricing.longContext);
      }
    }
  });

  it("skips past-shutdown, malformed-shutdown, unpriced and aliased slugs", () => {
    assert.isFalse(isOpenAIModelShutDown(null, DEC_15_2026_MS));
    assert.isFalse(isOpenAIModelShutDown("2027-03-01", DEC_15_2026_MS));
    assert.isTrue(isOpenAIModelShutDown("2026-12-15", DEC_15_2026_MS));
    assert.isTrue(isOpenAIModelShutDown("2026-11-30", DEC_15_2026_MS));
    assert.isTrue(isOpenAIModelShutDown("not-a-date", DEC_15_2026_MS));

    const discovered = buildOpenAIModelCatalog(
      [
        { id: "gpt-6.3-astra", created: 1, ownedBy: "openai", shutdownDate: null },
        { id: "gpt-6-luna", created: 2, ownedBy: "openai", shutdownDate: "2027-06-01" },
        { id: "gpt-5.4", created: 3, ownedBy: "openai", shutdownDate: "2026-12-01" },
        { id: "gpt-5.5", created: 4, ownedBy: "openai", shutdownDate: "invalid-date" },
        { id: "gpt-5.4-mini", created: 5, ownedBy: "openai", shutdownDate: null },
        // Unpriced / non-Responses / alias slugs must never be matched.
        { id: "whisper-1", created: 6, ownedBy: "openai", shutdownDate: null },
        { id: "text-embedding-3-large", created: 7, ownedBy: "openai", shutdownDate: null },
        { id: "5.4", created: 8, ownedBy: "openai", shutdownDate: null },
        { id: "gpt-5-codex", created: 9, ownedBy: "openai", shutdownDate: null },
        { id: "gpt-6-unpriced", created: 10, ownedBy: "openai", shutdownDate: null },
      ],
      DEC_15_2026_MS,
    );

    assert.deepEqual(
      discovered.map((entry) => entry.serverModel.slug),
      ["gpt-6.3-astra", "gpt-6-luna", "gpt-5.4-mini"],
    );
    assert.isTrue(discovered[0]?.serverModel.isDefault);
    assert.isUndefined(discovered[1]?.serverModel.isDefault);
    for (const entry of discovered) {
      assert.strictEqual(entry.serverModel.isCustom, false);
      assert.strictEqual(entry.serverModel.supportsTextGeneration, false);
      const descriptor = entry.serverModel.capabilities?.optionDescriptors?.[0];
      assert.strictEqual(descriptor?.id, "reasoningEffort");
      assert.strictEqual(descriptor?.type, "select");
      if (descriptor?.type === "select") {
        assert.strictEqual(descriptor.role, "reasoning");
        assert.strictEqual(descriptor.currentValue, entry.profile.defaultReasoningEffort);
        assert.deepEqual(
          descriptor.options.filter((option) => option.isDefault).map((option) => option.id),
          [entry.profile.defaultReasoningEffort],
        );
        assert.deepEqual(
          descriptor.options.map((option) => option.id),
          [...entry.profile.supportedReasoningEfforts],
        );
      }
    }
  });

  it("sets GPT-5.4 and GPT-5.4 Mini catalog currentValue and isDefault reasoning effort to none", () => {
    const discovered = buildOpenAIModelCatalog(
      [
        { id: "gpt-5.4", created: 1, ownedBy: "openai", shutdownDate: null },
        { id: "gpt-5.4-mini", created: 2, ownedBy: "openai", shutdownDate: null },
        { id: "gpt-5.5", created: 3, ownedBy: "openai", shutdownDate: null },
      ],
      DEC_15_2026_MS,
    );
    const bySlug = new Map(discovered.map((entry) => [entry.serverModel.slug, entry]));

    for (const [slug, expectedDefault] of [
      ["gpt-5.4", "none"],
      ["gpt-5.4-mini", "none"],
      ["gpt-5.5", "medium"],
    ] as const) {
      const entry = bySlug.get(slug);
      assert.isDefined(entry, `expected discovered model ${slug}`);
      const descriptor = entry!.serverModel.capabilities?.optionDescriptors?.[0];
      assert.strictEqual(descriptor?.type, "select");
      if (descriptor?.type === "select") {
        assert.strictEqual(descriptor.currentValue, expectedDefault);
        const defaultOptions = descriptor.options.filter((option) => option.isDefault === true);
        assert.deepEqual(
          defaultOptions.map((option) => option.id),
          [expectedDefault],
        );
      }
    }
  });
});

describe("OpenAI live SDK loopback model discovery", () => {
  it.live("discovers project-scoped models over HTTP via the official OpenAI SDK", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve, reject) => {
                const srv = NodeHttp.createServer((req, res) => {
                  seenHeaders.push({ ...req.headers });
                  if (req.method === "GET" && req.url === "/v1/models") {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(
                      JSON.stringify({
                        object: "list",
                        data: [
                          {
                            id: "gpt-6.2-sol",
                            object: "model",
                            created: 1790000000,
                            owned_by: "openai",
                            shutdown_date: null,
                          },
                          {
                            id: "gpt-6.1-terra",
                            object: "model",
                            created: 1790000001,
                            owned_by: "openai",
                            shutdown_date: "2027-12-31",
                          },
                          {
                            id: "gpt-5.4",
                            object: "model",
                            created: 1780000000,
                            owned_by: "openai",
                            shutdown_date: "2026-10-01",
                          },
                          {
                            id: "gpt-image-1",
                            object: "model",
                            created: 1780000002,
                            owned_by: "openai",
                            shutdown_date: null,
                          },
                        ],
                      }),
                    );
                    return;
                  }
                  res.writeHead(404, { "content-type": "application/json" });
                  res.end(JSON.stringify({ error: { message: "not found" } }));
                });
                srv.once("error", reject);
                srv.listen(0, "127.0.0.1", () => resolve(srv));
              }),
          ),
          (srv) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  srv.close(() => resolve());
                }),
            ),
        );

        const address = server.address() as NodeNet.AddressInfo;
        const baseURL = `http://127.0.0.1:${address.port}/v1`;

        const rawModels = yield* listOpenAIProjectModels({
          apiKey: "sk-proj-loopback-test",
          target: { organizationId: "org-test123", projectId: "proj_abc456" },
        }).pipe(Effect.provideService(OpenAISdkTestTransport, { baseURL }));

        assert.strictEqual(seenHeaders.length, 1);
        assert.strictEqual(seenHeaders[0]?.["authorization"], "Bearer sk-proj-loopback-test");
        assert.strictEqual(seenHeaders[0]?.["openai-organization"], "org-test123");
        assert.strictEqual(seenHeaders[0]?.["openai-project"], "proj_abc456");

        const catalog = buildOpenAIModelCatalog(rawModels, DEC_15_2026_MS);
        assert.deepEqual(
          catalog.map((entry) => entry.serverModel.slug),
          ["gpt-6.2-sol", "gpt-6.1-terra"],
        );
        // Sol omits "none", Terra includes "none".
        const solEfforts =
          catalog[0]?.serverModel.capabilities?.optionDescriptors?.[0]?.type === "select"
            ? catalog[0].serverModel.capabilities.optionDescriptors[0].options.map((o) => o.id)
            : [];
        const terraEfforts =
          catalog[1]?.serverModel.capabilities?.optionDescriptors?.[0]?.type === "select"
            ? catalog[1].serverModel.capabilities.optionDescriptors[0].options.map((o) => o.id)
            : [];
        assert.notInclude(solEfforts, "none");
        assert.include(terraEfforts, "none");
      }),
    ),
  );
});
