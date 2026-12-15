import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  type ServerProvider,
} from "@egresscode/contracts";
import type { ProviderInstance } from "@egresscode/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

function makeSnapshot(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly modelSlug: string;
  readonly supportsTextGeneration?: boolean;
  readonly status?: ServerProvider["status"];
  readonly installed?: boolean;
  readonly authStatus?: ServerProvider["auth"]["status"];
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: input.installed ?? true,
    version: null,
    status: input.status ?? "ready",
    auth: { status: input.authStatus ?? "authenticated" },
    checkedAt: "2026-12-15T00:00:00.000Z",
    supportsTextGeneration: input.supportsTextGeneration ?? true,
    models: [
      {
        slug: input.modelSlug,
        name: input.modelSlug,
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

describe("TextGeneration OpenAI billing isolation", () => {
  it.effect(
    "never falls back out of an OpenAI API instance (including named instances) and never falls back into OpenAI API from another provider",
    () =>
      Effect.gen(function* () {
        const codexId = ProviderInstanceId.make("codex");
        const openAiNamedId = ProviderInstanceId.make("openai-prod");
        const calls: Array<string> = [];

        const codexSnap = makeSnapshot({
          instanceId: codexId,
          driver: ProviderDriverKind.make("codex"),
          modelSlug: "gpt-5.4",
          status: "error",
          installed: false,
          authStatus: "unauthenticated",
        });
        const openAiSnap = makeSnapshot({
          instanceId: openAiNamedId,
          driver: ProviderDriverKind.make("openai"),
          modelSlug: "gpt-6.2-sol",
          supportsTextGeneration: false,
        });

        const makeInstance = (snapshot: ServerProvider, failTextGen: boolean): ProviderInstance =>
          ({
            instanceId: snapshot.instanceId,
            driverKind: snapshot.driver,
            snapshot: { getSnapshot: Effect.succeed(snapshot) },
            textGeneration: {
              generateThreadTitle: () => {
                calls.push(snapshot.instanceId);
                return failTextGen
                  ? Effect.fail(
                      new TextGenerationError({
                        operation: "generateThreadTitle",
                        detail: `${snapshot.instanceId} text generation disabled`,
                      }),
                    )
                  : Effect.succeed({ title: `title-from-${snapshot.instanceId}` });
              },
            },
          }) as unknown as ProviderInstance;

        const codexInstance = makeInstance(codexSnap, true);
        const openAiInstance = makeInstance(openAiSnap, true);

        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          defaultModelSelection: { instanceId: openAiNamedId, model: "gpt-6.2-sol" },
          providerInstances: {
            ...DEFAULT_SERVER_SETTINGS.providerInstances,
            [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
            [openAiNamedId]: { driver: ProviderDriverKind.make("openai"), enabled: true },
          },
        };

        const layer = TextGeneration.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed([codexInstance, openAiInstance]),
                getInstance: (id) =>
                  Effect.succeed(
                    id === openAiNamedId
                      ? openAiInstance
                      : id === codexId
                        ? codexInstance
                        : undefined,
                  ),
              }),
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.undefined as never,
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed(settings),
              }),
              ProviderInstallationGate.layer,
              Layer.mock(TextGenerators.TextGenerators)({
                runner: () => Effect.undefined,
              }),
            ),
          ),
        );

        const service = yield* TextGeneration.TextGeneration.pipe(Effect.provide(layer));

        // 1) Codex failing must NOT fall back into openai-prod even though openai-prod is defaultModelSelection.
        const codexErr = yield* Effect.flip(
          service.generateThreadTitle({
            cwd: "/workspace",
            message: "test",
            modelSelection: { instanceId: codexId, model: "gpt-5.4" },
          }),
        );
        assert.strictEqual(codexErr._tag, "TextGenerationError");
        assert.deepStrictEqual(calls, [codexId]);

        // 2) Explicitly targeting openai-prod must NOT fall back out to a healthy Codex instance.
        const healthyCodexSnap = makeSnapshot({
          instanceId: codexId,
          driver: ProviderDriverKind.make("codex"),
          modelSlug: "gpt-5.4",
        });
        const healthyCodexInstance = makeInstance(healthyCodexSnap, false);
        const layer2 = TextGeneration.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed([healthyCodexInstance, openAiInstance]),
                getInstance: (id) =>
                  Effect.succeed(
                    id === openAiNamedId
                      ? openAiInstance
                      : id === codexId
                        ? healthyCodexInstance
                        : undefined,
                  ),
              }),
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.undefined as never,
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...settings,
                  defaultModelSelection: { instanceId: codexId, model: "gpt-5.4" },
                }),
              }),
              ProviderInstallationGate.layer,
              Layer.mock(TextGenerators.TextGenerators)({
                runner: () => Effect.undefined,
              }),
            ),
          ),
        );
        calls.length = 0;
        const service2 = yield* TextGeneration.TextGeneration.pipe(Effect.provide(layer2));
        const openAiErr = yield* Effect.flip(
          service2.generateThreadTitle({
            cwd: "/workspace",
            message: "test",
            modelSelection: { instanceId: openAiNamedId, model: "gpt-6.2-sol" },
          }),
        );
        assert.strictEqual(openAiErr._tag, "TextGenerationError");
        assert.deepStrictEqual(calls, [openAiNamedId]);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "never switches between named OpenAI accounts or falls back on missing OpenAI snapshot, while preserving text-generator review-guide fallback to Codex",
    () =>
      Effect.gen(function* () {
        const codexId = ProviderInstanceId.make("codex");
        const openAiA = ProviderInstanceId.make("openai-acct-a");
        const openAiB = ProviderInstanceId.make("openai-acct-b");
        const openAiMissing = ProviderInstanceId.make("openai-missing");
        const textGenId = ProviderInstanceId.make("local-textgen");
        const calls: Array<string> = [];

        const healthyCodexSnap = makeSnapshot({
          instanceId: codexId,
          driver: ProviderDriverKind.make("codex"),
          modelSlug: "gpt-5.4",
        });
        const unusableOpenAiASnap = makeSnapshot({
          instanceId: openAiA,
          driver: ProviderDriverKind.make("openai"),
          modelSlug: "gpt-6.2-sol",
          supportsTextGeneration: false,
        });
        const readyOpenAiBSnap = makeSnapshot({
          instanceId: openAiB,
          driver: ProviderDriverKind.make("openai"),
          modelSlug: "gpt-6.2-mini",
          supportsTextGeneration: true,
        });

        const makeInstance = (snapshot: ServerProvider, failTextGen: boolean): ProviderInstance =>
          ({
            instanceId: snapshot.instanceId,
            driverKind: snapshot.driver,
            snapshot: { getSnapshot: Effect.succeed(snapshot) },
            textGeneration: {
              generateThreadTitle: () => {
                calls.push(`title:${snapshot.instanceId}`);
                return failTextGen
                  ? Effect.fail(
                      new TextGenerationError({
                        operation: "generateThreadTitle",
                        detail: `${snapshot.instanceId} disabled`,
                      }),
                    )
                  : Effect.succeed({ title: `ok:${snapshot.instanceId}` });
              },
              generateReviewGuide: () => {
                calls.push(`guide:${snapshot.instanceId}`);
                return Effect.succeed({ summary: `guide:${snapshot.instanceId}` } as never);
              },
            },
          }) as unknown as ProviderInstance;

        const codexInstance = makeInstance(healthyCodexSnap, false);
        const openAiAInstance = makeInstance(unusableOpenAiASnap, true);
        const openAiBInstance = makeInstance(readyOpenAiBSnap, false);
        const byId = new Map<ProviderInstanceId, ProviderInstance>([
          [codexId, codexInstance],
          [openAiA, openAiAInstance],
          [openAiB, openAiBInstance],
        ]);

        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          defaultModelSelection: { instanceId: openAiB, model: "gpt-6.2-mini" },
          providerInstances: {
            ...DEFAULT_SERVER_SETTINGS.providerInstances,
            [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
            [openAiA]: { driver: ProviderDriverKind.make("openai"), enabled: true },
            [openAiB]: { driver: ProviderDriverKind.make("openai"), enabled: true },
            [openAiMissing]: { driver: ProviderDriverKind.make("openai"), enabled: false },
          },
        };

        const layer = Layer.effect(TextGeneration.TextGeneration, TextGeneration.make).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed([codexInstance, openAiAInstance, openAiBInstance]),
                getInstance: (id) => Effect.succeed(byId.get(id)),
              }),
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.undefined as never,
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed(settings),
              }),
              ProviderInstallationGate.layer,
              Layer.mock(TextGenerators.TextGenerators)({
                runner: (id) => Effect.succeed(id === textGenId ? ({} as never) : undefined),
              }),
            ),
          ),
        );

        const service = yield* TextGeneration.TextGeneration.pipe(Effect.provide(layer));

        // 1) Unusable openai-acct-a must NOT fall back to openai-acct-b or healthy codex.
        const errA = yield* Effect.flip(
          service.generateThreadTitle({
            cwd: "/workspace",
            message: "test",
            modelSelection: { instanceId: openAiA, model: "gpt-6.2-sol" },
          }),
        );
        assert.strictEqual(errA._tag, "TextGenerationError");
        assert.deepStrictEqual(calls, [`title:${openAiA}`]);

        // 2) Missing snapshot openai-missing must fail cleanly without calling codex or openai-acct-b.
        calls.length = 0;
        const errMissing = yield* Effect.flip(
          service.generateThreadTitle({
            cwd: "/workspace",
            message: "test",
            modelSelection: { instanceId: openAiMissing, model: "gpt-6.2-sol" },
          }),
        );
        assert.strictEqual(errMissing._tag, "TextGenerationError");
        assert.deepStrictEqual(calls, []);

        // 3) Text generator cannot run review guides -> falls back to healthy codex, never OpenAI.
        calls.length = 0;
        const guide = yield* service.generateReviewGuide({
          cwd: "/workspace",
          baseBranch: "main",
          headBranch: "feat",
          diff: "+hello",
          modelSelection: { instanceId: textGenId, model: "local-fast" },
        } as never);
        assert.deepStrictEqual(guide, { summary: `guide:${codexId}` } as never);
        assert.deepStrictEqual(calls, [`guide:${codexId}`]);

        // 4) Removed unknown custom instance fails closed without falling back to healthy codex or OpenAI.
        calls.length = 0;
        const removedCustomId = ProviderInstanceId.make("removed-custom-inst");
        const errRemovedCustom = yield* Effect.flip(
          service.generateThreadTitle({
            cwd: "/workspace",
            message: "test",
            modelSelection: { instanceId: removedCustomId, model: "custom-title-model" },
          }),
        );
        assert.strictEqual(errRemovedCustom._tag, "TextGenerationError");
        assert.deepStrictEqual(calls, []);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
