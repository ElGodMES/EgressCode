import type {
  ModelCapabilities,
  ProviderOptionChoice,
  ServerProviderModel,
} from "@egresscode/contracts";

import type { OpenAIDiscoveredRawModel } from "./sdk.ts";

export type OpenAIReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export interface OpenAILongContextSurcharge {
  readonly inputThresholdTokens: number;
  readonly inputMultiplier: number;
  readonly cachedInputMultiplier: number;
  readonly outputMultiplier: number;
}

export interface OpenAICacheWriteMultipliers {
  readonly ttl30m: number;
  readonly ttl12h: number;
}

export interface OpenAIModelPricing {
  /** Standard USD per 1M tokens. */
  readonly inputUsdPer1M: number;
  readonly cachedInputUsdPer1M: number;
  readonly outputUsdPer1M: number;
  readonly longContext: OpenAILongContextSurcharge | null;
  readonly cacheWriteMultipliers: OpenAICacheWriteMultipliers;
}

export interface OpenAIModelProfile {
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly supportsResponses: true;
  readonly supportsStreaming: true;
  readonly supportsFunctionCalling: true;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly supportedReasoningEfforts: ReadonlyArray<OpenAIReasoningEffort>;
  readonly defaultReasoningEffort: OpenAIReasoningEffort;
  readonly pricing: OpenAIModelPricing;
}

export interface OpenAIDiscoveredModel {
  readonly profile: OpenAIModelProfile;
  readonly created: number;
  readonly ownedBy: string;
  readonly shutdownDate: string | null;
  readonly serverModel: ServerProviderModel;
}

const STANDARD_CACHE_WRITE_MULTIPLIERS: OpenAICacheWriteMultipliers = {
  ttl30m: 1.25,
  ttl12h: 2.5,
};

const STANDARD_LONG_CONTEXT_SURCHARGE: OpenAILongContextSurcharge = {
  inputThresholdTokens: 272_000,
  inputMultiplier: 2,
  cachedInputMultiplier: 2,
  outputMultiplier: 1.5,
};

const REASONING_EFFORT_LABELS: Readonly<Record<OpenAIReasoningEffort, string>> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

/**
 * Documented Responses API model profiles with verified function calling, streaming, effort
 * support, context limits, and standard USD/1M token pricing. Only models in this table that
 * also appear in the project's live /v1/models list are exposed.
 */
export const OPENAI_MODEL_PROFILES: ReadonlyArray<OpenAIModelProfile> = [
  {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    shortName: "6.2 Sol",
    supportsResponses: true,
    supportsStreaming: true,
    supportsFunctionCalling: true,
    contextWindowTokens: 1_050_000,
    maxOutputTokens: 128_000,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "medium",
    pricing: {
      inputUsdPer1M: 2,
      cachedInputUsdPer1M: 0.1,
      outputUsdPer1M: 10,
      longContext: STANDARD_LONG_CONTEXT_SURCHARGE,
      cacheWriteMultipliers: STANDARD_CACHE_WRITE_MULTIPLIERS,
    },
  },
  {
    id: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    shortName: "6.1 Terra",
    supportsResponses: true,
    supportsStreaming: true,
    supportsFunctionCalling: true,
    contextWindowTokens: 1_050_000,
    maxOutputTokens: 128_000,
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "medium",
    pricing: {
      inputUsdPer1M: 1,
      cachedInputUsdPer1M: 0.05,
      outputUsdPer1M: 5,
      longContext: STANDARD_LONG_CONTEXT_SURCHARGE,
      cacheWriteMultipliers: STANDARD_CACHE_WRITE_MULTIPLIERS,
    },
  },
  {
    id: "gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    shortName: "6.3 Astra",
    supportsResponses: true,
    supportsStreaming: true,
    supportsFunctionCalling: true,
    contextWindowTokens: 1_050_000,
    maxOutputTokens: 128_000,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "medium",
    pricing: {
      inputUsdPer1M: 8,
      cachedInputUsdPer1M: 0.4,
      outputUsdPer1M: 40,
      longContext: STANDARD_LONG_CONTEXT_SURCHARGE,
      cacheWriteMultipliers: STANDARD_CACHE_WRITE_MULTIPLIERS,
    },
  },
  {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    shortName: "6 Luna",
    supportsResponses: true,
    supportsStreaming: true,
    supportsFunctionCalling: true,
    contextWindowTokens: 1_050_000,
    maxOutputTokens: 128_000,
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "medium",
    pricing: {
      inputUsdPer1M: 0.1,
      cachedInputUsdPer1M: 0.01,
      outputUsdPer1M: 0.5,
      longContext: STANDARD_LONG_CONTEXT_SURCHARGE,
      cacheWriteMultipliers: STANDARD_CACHE_WRITE_MULTIPLIERS,
    },
  },
  {
    id: "gpt-5.5",
    name: "GPT-5.5",
    shortName: "5.5",
    supportsResponses: true,
    supportsStreaming: true,
    supportsFunctionCalling: true,
    contextWindowTokens: 1_050_000,
    maxOutputTokens: 128_000,
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium",
    pricing: {
      inputUsdPer1M: 5,
      cachedInputUsdPer1M: 0.5,
      outputUsdPer1M: 30,
      longContext: STANDARD_LONG_CONTEXT_SURCHARGE,
      cacheWriteMultipliers: STANDARD_CACHE_WRITE_MULTIPLIERS,
    },
  },
  {
    id: "gpt-5.4",
    name: "GPT-5.4",
    shortName: "5.4",
    supportsResponses: true,
    supportsStreaming: true,
    supportsFunctionCalling: true,
    contextWindowTokens: 1_050_000,
    maxOutputTokens: 128_000,
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium",
    pricing: {
      inputUsdPer1M: 2.5,
      cachedInputUsdPer1M: 0.25,
      outputUsdPer1M: 15,
      longContext: STANDARD_LONG_CONTEXT_SURCHARGE,
      cacheWriteMultipliers: STANDARD_CACHE_WRITE_MULTIPLIERS,
    },
  },
  {
    id: "gpt-5.4-mini",
    name: "GPT-5.4 Mini",
    shortName: "5.4 Mini",
    supportsResponses: true,
    supportsStreaming: true,
    supportsFunctionCalling: true,
    contextWindowTokens: 400_000,
    maxOutputTokens: 128_000,
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium",
    pricing: {
      inputUsdPer1M: 0.75,
      cachedInputUsdPer1M: 0.075,
      outputUsdPer1M: 4.5,
      longContext: null,
      cacheWriteMultipliers: STANDARD_CACHE_WRITE_MULTIPLIERS,
    },
  },
];

const PROFILE_BY_ID: ReadonlyMap<string, OpenAIModelProfile> = new Map(
  OPENAI_MODEL_PROFILES.map((profile) => [profile.id, profile]),
);

const PROFILE_ORDER_BY_ID: ReadonlyMap<string, number> = new Map(
  OPENAI_MODEL_PROFILES.map((profile, index) => [profile.id, index]),
);

export function getOpenAIModelProfile(modelId: string): OpenAIModelProfile | undefined {
  return PROFILE_BY_ID.get(modelId);
}

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Returns true when an announced shutdown_date is at or before nowMs (UTC), or unparseable.
 * Failing closed on malformed non-empty shutdown dates avoids dispatching to retired models.
 */
export function isOpenAIModelShutDown(
  shutdownDate: string | null | undefined,
  nowMs: number,
): boolean {
  if (shutdownDate === null || shutdownDate === undefined) return false;
  const trimmed = shutdownDate.trim();
  if (trimmed.length === 0) return false;
  const parsedMs = DATE_ONLY_PATTERN.test(trimmed)
    ? Date.parse(`${trimmed}T00:00:00.000Z`)
    : Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) return true;
  return parsedMs <= nowMs;
}

export function buildOpenAIModelCapabilities(profile: OpenAIModelProfile): ModelCapabilities {
  const options: Array<ProviderOptionChoice> = profile.supportedReasoningEfforts.map((effort) => ({
    id: effort,
    label: REASONING_EFFORT_LABELS[effort],
    ...(effort === profile.defaultReasoningEffort ? { isDefault: true } : {}),
  }));
  return {
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        role: "reasoning",
        options,
        currentValue: profile.defaultReasoningEffort,
      },
    ],
  };
}

export function buildOpenAIModelCatalog(
  rawModels: ReadonlyArray<OpenAIDiscoveredRawModel>,
  nowMs: number,
): ReadonlyArray<OpenAIDiscoveredModel> {
  const matchedById = new Map<string, OpenAIDiscoveredRawModel>();
  for (const raw of rawModels) {
    const profile = PROFILE_BY_ID.get(raw.id);
    if (!profile) continue;
    if (isOpenAIModelShutDown(raw.shutdownDate, nowMs)) continue;
    if (!matchedById.has(raw.id)) {
      matchedById.set(raw.id, raw);
    }
  }

  const ordered = Array.from(matchedById.values()).toSorted(
    (left, right) =>
      (PROFILE_ORDER_BY_ID.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
      (PROFILE_ORDER_BY_ID.get(right.id) ?? Number.MAX_SAFE_INTEGER),
  );

  return ordered.map((raw, index) => {
    const profile = PROFILE_BY_ID.get(raw.id)!;
    const serverModel: ServerProviderModel = {
      slug: profile.id,
      name: profile.name,
      shortName: profile.shortName,
      isCustom: false,
      ...(index === 0 ? { isDefault: true } : {}),
      supportsTextGeneration: false,
      capabilities: buildOpenAIModelCapabilities(profile),
    };
    return {
      profile,
      created: raw.created,
      ownedBy: raw.ownedBy,
      shutdownDate: raw.shutdownDate,
      serverModel,
    };
  });
}
