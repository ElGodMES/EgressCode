import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelCapabilities,
  type ServerProvider,
  type ServerProviderModel,
} from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getProviderModelCapabilities,
  hasRuntimeModelCatalog,
  keepsUnavailableModelOptions,
  resolveSelectableProvider,
} from "./providerModels";

const PROVIDER = ProviderDriverKind.make("claudeAgent");

function capabilities(id: string): ModelCapabilities {
  return {
    optionDescriptors: [{ id, label: id, type: "boolean" }],
  };
}

function model(input: {
  slug: string;
  capabilities: ModelCapabilities;
  aliases?: ReadonlyArray<string>;
  isCustom?: boolean;
}): ServerProviderModel {
  return {
    slug: input.slug,
    name: input.slug,
    ...(input.aliases ? { aliases: [...input.aliases] } : {}),
    isCustom: input.isCustom ?? false,
    capabilities: input.capabilities,
  };
}

describe("getProviderModelCapabilities", () => {
  it("resolves model-declared aliases", () => {
    const aliasCapabilities = capabilities("aliased-option");
    const models = [
      model({
        slug: "synthetic-model",
        aliases: ["Legacy-Synthetic-Model"],
        capabilities: aliasCapabilities,
      }),
    ];

    expect(getProviderModelCapabilities(models, "legacy-synthetic-model", PROVIDER)).toEqual(
      aliasCapabilities,
    );
  });

  it("prefers an exact custom slug over a built-in model alias", () => {
    const customCapabilities = capabilities("custom-option");
    const models = [
      model({
        slug: "synthetic-model",
        aliases: ["custom-model"],
        capabilities: capabilities("built-in-option"),
      }),
      model({ slug: "custom-model", capabilities: customCapabilities, isCustom: true }),
    ];

    expect(getProviderModelCapabilities(models, " custom-model ", PROVIDER)).toEqual(
      customCapabilities,
    );
  });
});

describe("native OpenAI model catalog and provider fallback guards", () => {
  it("preserves unavailable models for native OpenAI and never switches into OpenAI on fallback", () => {
    const openAi = ProviderDriverKind.make("openai");
    const codex = ProviderDriverKind.make("codex");
    expect(hasRuntimeModelCatalog(openAi)).toBe(true);
    expect(keepsUnavailableModelOptions(openAi, "gpt-6-luna")).toBe(true);

    const openAiProvider = {
      instanceId: ProviderInstanceId.make("openai-work"),
      driver: openAi,
      enabled: true,
    } as ServerProvider;
    const disabledCodex = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: codex,
      enabled: false,
    } as ServerProvider;

    expect(
      resolveSelectableProvider([openAiProvider, disabledCodex], disabledCodex.instanceId),
    ).toBe(codex);
  });
});
