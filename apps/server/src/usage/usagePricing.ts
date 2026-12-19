import type {
  UsageCategoryCost,
  UsageCostSource,
  UsageModelPriceOverride,
} from "@egresscode/contracts";

import type { UsageRecord, UsageSpeed } from "@egresscode/provider-core/server/usage";

export interface TokenRates {
  readonly inputCostPerToken: number;
  readonly outputCostPerToken: number;
  readonly cacheReadCostPerToken: number;
  readonly cacheCreationCostPerToken: number;
  /** Cache writes with a 1-hour TTL; the 5-minute rate when unpublished. */
  readonly cacheCreation1hCostPerToken: number;
}

interface SpeedRates extends TokenRates {
  readonly fast: TokenRates | null;
  readonly ultrafast: TokenRates | null;
}

/** A request whose prompt exceeds `thresholdTokens` bills every token at this tier. */
interface ContextTier {
  readonly thresholdTokens: number;
  readonly rate: SpeedRates;
}

/** Omits LiteLLM's flex and batches variants, which transcripts do not record. */
export interface ModelRate extends SpeedRates {
  /** Sorted by descending threshold. */
  readonly contextTiers: readonly ContextTier[];
}

export type RateTable = ReadonlyMap<string, ModelRate>;

export function createOverrideRateTable(
  overrides: Readonly<Record<string, UsageModelPriceOverride>>,
): RateTable {
  return new Map(
    Object.entries(overrides).map(([model, prices]) => {
      const cacheCreationCostPerToken =
        (prices.cacheWriteCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000;
      return [
        model.trim(),
        {
          inputCostPerToken: prices.inputCostPerMillionTokens / 1_000_000,
          outputCostPerToken: prices.outputCostPerMillionTokens / 1_000_000,
          cacheReadCostPerToken:
            (prices.cacheReadCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
          cacheCreationCostPerToken,
          cacheCreation1hCostPerToken: cacheCreationCostPerToken,
          fast: null,
          ultrafast: null,
          contextTiers: [],
        },
      ];
    }),
  );
}

type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// Missing cache rates fall back to input pricing, and a missing 1-hour write rate to the 5-minute one.
function readTokenRates(
  entry: LiteLlmEntry,
  suffix: string,
  standard?: TokenRates,
  outputFallback?: number,
): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]) ?? outputFallback ?? null;
  if (input === null || output === null) return null;
  const cacheRate = (
    name: string,
    field: "cacheReadCostPerToken" | "cacheCreationCostPerToken" | "cacheCreation1hCostPerToken",
    fallback = input,
  ) =>
    finiteNumber(entry[`${name}${suffix}`]) ??
    (standard !== undefined && standard.inputCostPerToken > 0
      ? (standard[field] / standard.inputCostPerToken) * input
      : fallback);
  const cacheCreationCostPerToken = cacheRate(
    "cache_creation_input_token_cost",
    "cacheCreationCostPerToken",
  );
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken: cacheRate("cache_read_input_token_cost", "cacheReadCostPerToken"),
    cacheCreationCostPerToken,
    cacheCreation1hCostPerToken: cacheRate(
      "cache_creation_input_token_cost_above_1hr",
      "cacheCreation1hCostPerToken",
      cacheCreationCostPerToken,
    ),
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    inputCostPerToken: rates.inputCostPerToken * multiple,
    outputCostPerToken: rates.outputCostPerToken * multiple,
    cacheReadCostPerToken: rates.cacheReadCostPerToken * multiple,
    cacheCreationCostPerToken: rates.cacheCreationCostPerToken * multiple,
    cacheCreation1hCostPerToken: rates.cacheCreation1hCostPerToken * multiple,
  };
}

function fastMultiplier(entry: LiteLlmEntry): number | null {
  const specific = entry["provider_specific_entry"];
  if (typeof specific !== "object" || specific === null) return null;
  const fast = finiteNumber((specific as Record<string, unknown>)["fast"]);
  return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry: LiteLlmEntry, standard: TokenRates, suffix = ""): SpeedRates {
  const multiple = fastMultiplier(entry);
  return {
    ...standard,
    fast:
      multiple === null
        ? readTokenRates(entry, `${suffix}_priority`, standard)
        : scaleTokenRates(standard, multiple),
    ultrafast: readTokenRates(entry, `${suffix}_ultrafast`, standard),
  };
}

const CONTEXT_TIER_INPUT_KEY =
  /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/;

// Fields a tier omits fall back to base rates, so a priority-only tier still prices standard requests at base.
function readContextTiers(entry: LiteLlmEntry, base: TokenRates): ContextTier[] {
  const thresholds = new Set<string>();
  for (const key of Object.keys(entry)) {
    const match = CONTEXT_TIER_INPUT_KEY.exec(key);
    if (match !== null) thresholds.add(match[1]!);
  }
  return [...thresholds]
    .map((threshold) => {
      const suffix = `_above_${threshold}k_tokens`;
      const standard = readTokenRates(entry, suffix, base, base.outputCostPerToken) ?? base;
      return {
        thresholdTokens: Number(threshold) * 1_000,
        rate: readSpeedRates(entry, standard, suffix),
      };
    })
    .toSorted((a, b) => b.thresholdTokens - a.thresholdTokens);
}

// LiteLLM prefixes for the model makers' own APIs; their price beats a cloud's or reseller's for a bare name.
const FIRST_PARTY_PROVIDERS = new Set([
  "anthropic",
  "deepseek",
  "gemini",
  "meta",
  "mistral",
  "openai",
  "xai",
]);

// Tracks bare keys synthesized by parseRateTable and which single-segment first-party prefixes produced them.
const synthesizedBareSources = new WeakMap<RateTable, ReadonlyMap<string, ReadonlySet<string>>>();

/** Drops models missing input or output rates to avoid understating cost. */
export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const standard = readTokenRates(entry, "");
    if (standard === null) continue;

    const key = normalizeRateKey(name);
    if (key.length === 0) continue;
    table.set(key, {
      ...readSpeedRates(entry, standard),
      contextTiers: readContextTiers(entry, standard),
    });
  }

  const aliasCandidates = new Map<
    string,
    { rate: ModelRate | null; firstParty: boolean; firstPartyProviders: Set<string> }
  >();
  for (const [key, rate] of table) {
    const slash = key.indexOf("/");
    const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    const prefix = slash === -1 ? null : key.slice(0, slash);
    const firstPartyProvider =
      prefix !== null && !key.slice(slash + 1).includes("/") && FIRST_PARTY_PROVIDERS.has(prefix)
        ? prefix
        : null;
    const firstParty = firstPartyProvider !== null;
    const held = aliasCandidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, {
        rate,
        firstParty,
        firstPartyProviders:
          firstPartyProvider === null ? new Set() : new Set([firstPartyProvider]),
      });
    } else if (held.rate !== null && firstParty === held.firstParty) {
      const merged = mergeAliasRate(held.rate, rate);
      if (merged !== null && firstPartyProvider !== null) {
        held.firstPartyProviders.add(firstPartyProvider);
      }
      aliasCandidates.set(alias, {
        rate: merged,
        firstParty,
        firstPartyProviders: held.firstPartyProviders,
      });
    }
  }
  const synthesizedAliases = new Map<string, ReadonlySet<string>>();
  for (const [alias, { rate, firstPartyProviders }] of aliasCandidates) {
    if (rate !== null) {
      table.set(alias, rate);
      synthesizedAliases.set(alias, firstPartyProviders);
    }
  }
  if (synthesizedAliases.size > 0) {
    synthesizedBareSources.set(table, synthesizedAliases);
  }

  return table;
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.inputCostPerToken === b.inputCostPerToken &&
    a.outputCostPerToken === b.outputCostPerToken &&
    a.cacheReadCostPerToken === b.cacheReadCostPerToken &&
    a.cacheCreationCostPerToken === b.cacheCreationCostPerToken &&
    a.cacheCreation1hCostPerToken === b.cacheCreation1hCostPerToken
  );
}

// Resellers often omit speed and context tiers, so a missing tier fills from the other entry instead of conflicting.
function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
  const fast = a.fast ?? b.fast;
  const ultrafast = a.ultrafast ?? b.ultrafast;
  if (
    !sameTokenRates(a, b) ||
    !sameTokenRates(fast, b.fast ?? fast) ||
    !sameTokenRates(ultrafast, b.ultrafast ?? ultrafast)
  ) {
    return null;
  }
  return { ...a, fast, ultrafast };
}

function mergeContextTiers(
  a: readonly ContextTier[],
  b: readonly ContextTier[],
): readonly ContextTier[] | null {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  if (a.length !== b.length) return null;
  const merged: ContextTier[] = [];
  for (const [index, tier] of a.entries()) {
    const other = b[index]!;
    const rate = mergeSpeedRates(tier.rate, other.rate);
    if (tier.thresholdTokens !== other.thresholdTokens || rate === null) return null;
    merged.push({ thresholdTokens: tier.thresholdTokens, rate });
  }
  return merged;
}

function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
  const speeds = mergeSpeedRates(a, b);
  const contextTiers = mergeContextTiers(a.contextTiers, b.contextTiers);
  return speeds === null || contextTiers === null ? null : { ...speeds, contextTiers };
}

function promptTokens(record: PricedRecord): number {
  // A turn can span many requests. Only a single prompt can trigger a long-context tier.
  if (record.aggregate) return 0;
  const { totals } = record;
  return totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
}

// A tier without the requested speed keeps the base tier's rate for that speed.
function ratesAt(rate: ModelRate, speed: UsageSpeed, record: PricedRecord): TokenRates {
  const prompt = promptTokens(record);
  const tier = rate.contextTiers.find((tier) => prompt > tier.thresholdTokens)?.rate;
  if (speed === "standard") return tier ?? rate;
  return tier?.[speed] ?? rate[speed] ?? tier ?? rate;
}

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

// Only Bedrock's base ID gives a bare alias; its regional (us., eu.) and GovCloud IDs carry markups.
function bedrockBaseModelName(key: string): string {
  return key.startsWith("anthropic.") ? key.slice("anthropic.".length) : key;
}

// Price Claude's bracketed context variants at the base tier, the only name the rate table knows.
function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
}

// Synthetic messages are unbilled; bare family names are generation-ambiguous and remain unpriced.
const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

export const RATE_RESOLUTION_CACHE_LIMIT = 2_048;
const MAX_RATE_DIAGNOSTIC_SAMPLES = 32;
const MAX_DIAGNOSTIC_MODEL_LENGTH = 120;
const MAX_CACHED_MODEL_KEY_LENGTH = 256;
const DIAGNOSTIC_SECRET_PATTERN =
  /(?:bearer\s+\S+|(?:api[_-]?key|token|secret)\s*[:=]\s*\S+|\bsk-[a-z0-9_-]{16,})/gi;

export type RateResolutionMatch =
  | "exact"
  | "prefixAlias"
  | "firstPartyBare"
  | "bedrockBase"
  | "firstPartyPrefix"
  | "unpriceable"
  | "unmatched";

export interface RateResolution {
  readonly rate: ModelRate | null;
  readonly match: RateResolutionMatch;
  readonly matchedKey: string | null;
  readonly aliasedPrefix: string | null;
}

export interface RateResolutionFallbackDiagnostic {
  readonly model: string;
  readonly match: Exclude<RateResolutionMatch, "exact" | "unpriceable" | "unmatched">;
  readonly matchedKey: string;
  readonly aliasedPrefix: string | null;
}

export interface RateResolutionDiagnostics {
  readonly cacheSize: number;
  readonly maxCacheSize: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly cacheEvictions: number;
  readonly countsByMatch: Readonly<Record<RateResolutionMatch, number>>;
  readonly recentFallbacks: readonly RateResolutionFallbackDiagnostic[];
  readonly recentUnmatched: readonly string[];
}

interface RateResolutionCache {
  readonly entries: Map<string, RateResolution>;
  cacheHits: number;
  cacheMisses: number;
  cacheEvictions: number;
  readonly countsByMatch: Record<RateResolutionMatch, number>;
  readonly recentFallbacks: Map<string, RateResolutionFallbackDiagnostic>;
  readonly recentUnmatched: Map<string, string>;
}

function emptyMatchCounts(): Record<RateResolutionMatch, number> {
  return {
    exact: 0,
    prefixAlias: 0,
    firstPartyBare: 0,
    bedrockBase: 0,
    firstPartyPrefix: 0,
    unpriceable: 0,
    unmatched: 0,
  };
}

function stripControlChars(raw: string): string {
  let result = "";
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    result += code <= 0x1f || code === 0x7f ? " " : raw[index]!;
  }
  return result;
}

function sanitizeDiagnosticModel(raw: string): string {
  const cleaned = stripControlChars(raw)
    .replace(DIAGNOSTIC_SECRET_PATTERN, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= MAX_DIAGNOSTIC_MODEL_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_DIAGNOSTIC_MODEL_LENGTH - 3)}...`;
}

function recordBoundedMap<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  if (map.has(key)) return;
  if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

// Immutable tables permit bounded caching of resolved rate lookups and clean diagnostics.
const resolvedRates = new WeakMap<RateTable, RateResolutionCache>();

function getOrCreateResolutionCache(table: RateTable): RateResolutionCache {
  let cache = resolvedRates.get(table);
  if (cache === undefined) {
    cache = {
      entries: new Map(),
      cacheHits: 0,
      cacheMisses: 0,
      cacheEvictions: 0,
      countsByMatch: emptyMatchCounts(),
      recentFallbacks: new Map(),
      recentUnmatched: new Map(),
    };
    resolvedRates.set(table, cache);
  }
  return cache;
}

export function lookupRateResolution(table: RateTable, model: string): RateResolution {
  const cache = getOrCreateResolutionCache(table);
  const cacheKey = normalizeRateKey(model);
  if (cacheKey.length <= MAX_CACHED_MODEL_KEY_LENGTH) {
    const cached = cache.entries.get(cacheKey);
    if (cached !== undefined) {
      cache.cacheHits += 1;
      return cached;
    }
  }
  cache.cacheMisses += 1;
  const resolution = resolveRate(table, model);
  cache.countsByMatch[resolution.match] += 1;
  if (resolution.match === "unmatched") {
    const sanitized = sanitizeDiagnosticModel(model);
    if (sanitized.length > 0) {
      recordBoundedMap(cache.recentUnmatched, sanitized, sanitized, MAX_RATE_DIAGNOSTIC_SAMPLES);
    }
  } else if (
    resolution.match !== "exact" &&
    resolution.match !== "unpriceable" &&
    resolution.matchedKey !== null
  ) {
    const sanitized = sanitizeDiagnosticModel(model);
    const sanitizedMatchedKey = sanitizeDiagnosticModel(resolution.matchedKey);
    recordBoundedMap(
      cache.recentFallbacks,
      `${sanitized}\u0000${resolution.match}\u0000${sanitizedMatchedKey}`,
      {
        model: sanitized,
        match: resolution.match,
        matchedKey: sanitizedMatchedKey,
        aliasedPrefix: resolution.aliasedPrefix,
      },
      MAX_RATE_DIAGNOSTIC_SAMPLES,
    );
  }
  if (cacheKey.length <= MAX_CACHED_MODEL_KEY_LENGTH) {
    if (cache.entries.size >= RATE_RESOLUTION_CACHE_LIMIT) {
      const oldest = cache.entries.keys().next().value;
      if (oldest !== undefined) {
        cache.entries.delete(oldest);
        cache.cacheEvictions += 1;
      }
    }
    cache.entries.set(cacheKey, resolution);
  }
  return resolution;
}

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  return lookupRateResolution(table, model).rate;
}

export function getRateResolutionDiagnostics(table: RateTable): RateResolutionDiagnostics {
  const cache = resolvedRates.get(table);
  if (cache === undefined) {
    return {
      cacheSize: 0,
      maxCacheSize: RATE_RESOLUTION_CACHE_LIMIT,
      cacheHits: 0,
      cacheMisses: 0,
      cacheEvictions: 0,
      countsByMatch: emptyMatchCounts(),
      recentFallbacks: [],
      recentUnmatched: [],
    };
  }
  return {
    cacheSize: cache.entries.size,
    maxCacheSize: RATE_RESOLUTION_CACHE_LIMIT,
    cacheHits: cache.cacheHits,
    cacheMisses: cache.cacheMisses,
    cacheEvictions: cache.cacheEvictions,
    countsByMatch: { ...cache.countsByMatch },
    recentFallbacks: [...cache.recentFallbacks.values()].map((entry) => ({ ...entry })),
    recentUnmatched: [...cache.recentUnmatched.values()],
  };
}

// Conservative 1-to-1 spellings for canonical LiteLLM provider prefixes; never alias arbitrary resellers.
const PROVIDER_PREFIX_ALIASES = new Map<string, string>([
  ["amazon-bedrock", "bedrock"],
  ["aws-bedrock", "bedrock"],
  ["azure-ai", "azure_ai"],
  ["azure-openai", "azure"],
  ["fireworks-ai", "fireworks_ai"],
  ["google", "gemini"],
  ["google-gemini", "gemini"],
  ["google-vertex", "vertex_ai"],
  ["opencode-go", "opencode_go"],
  ["together-ai", "together_ai"],
  ["togetherai", "together_ai"],
  ["vertex", "vertex_ai"],
  ["vertex-ai", "vertex_ai"],
  ["x-ai", "xai"],
]);

function firstPartyProviderForModel(bareName: string): string | null {
  if (bareName.startsWith("claude-")) return "anthropic";
  if (
    bareName.startsWith("gpt-") ||
    bareName.startsWith("chatgpt-") ||
    /^o[134](?:-|$)/.test(bareName)
  ) {
    return "openai";
  }
  if (bareName.startsWith("gemini-")) return "gemini";
  if (bareName.startsWith("grok-")) return "xai";
  if (bareName.startsWith("deepseek-")) return "deepseek";
  if (
    bareName.startsWith("mistral-") ||
    bareName.startsWith("codestral-") ||
    bareName.startsWith("ministral-") ||
    bareName.startsWith("pixtral-")
  ) {
    return "mistral";
  }
  if (bareName.startsWith("llama-")) return "meta";
  return null;
}

function isPriceableModel(model: string): boolean {
  const bareName = bareModelName(stripVariantSuffix(normalizeRateKey(model)));
  return bareName.length > 0 && !UNPRICEABLE_MODELS.has(bareName);
}

function bareFallbackRateWithKey(
  table: RateTable,
  bareName: string,
  allowedFirstParty: string | null,
): { readonly rate: ModelRate; readonly matchedKey: string } | null {
  const rate = table.get(bareName);
  if (rate !== undefined) {
    const synthesizedFrom = synthesizedBareSources.get(table)?.get(bareName);
    if (
      synthesizedFrom === undefined ||
      (allowedFirstParty !== null && synthesizedFrom.has(allowedFirstParty))
    ) {
      return { rate, matchedKey: bareName };
    }
    return null;
  }
  if (allowedFirstParty !== null) {
    const prefixedKey = `${allowedFirstParty}/${bareName}`;
    const prefixed = table.get(prefixedKey);
    if (prefixed !== undefined) return { rate: prefixed, matchedKey: prefixedKey };
  }
  return null;
}

function bareFallbackRate(
  table: RateTable,
  bareName: string,
  allowedFirstParty: string | null,
): ModelRate | null {
  return bareFallbackRateWithKey(table, bareName, allowedFirstParty)?.rate ?? null;
}

function resolveRate(table: RateTable, model: string): RateResolution {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const bareName = bareModelName(key);
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) {
    return { rate: null, match: "unpriceable", matchedKey: null, aliasedPrefix: null };
  }
  const exact = table.get(key);
  if (exact !== undefined) {
    return { rate: exact, match: "exact", matchedKey: key, aliasedPrefix: null };
  }

  const slash = key.indexOf("/");
  if (slash !== -1) {
    const prefix = key.slice(0, slash);
    const rest = key.slice(slash + 1);
    const aliasedPrefix = PROVIDER_PREFIX_ALIASES.get(prefix) ?? null;
    if (aliasedPrefix !== null) {
      const aliasedKey = `${aliasedPrefix}/${rest}`;
      const aliased = table.get(aliasedKey);
      if (aliased !== undefined) {
        return { rate: aliased, match: "prefixAlias", matchedKey: aliasedKey, aliasedPrefix };
      }
    }
    // Only strip a single-segment first-party prefix when it owns the model family
    // and the bare entry is explicit or synthesized from that same first party.
    if (!rest.includes("/")) {
      const canonicalPrefix = aliasedPrefix ?? prefix;
      if (
        FIRST_PARTY_PROVIDERS.has(canonicalPrefix) &&
        firstPartyProviderForModel(bareName) === canonicalPrefix
      ) {
        const bare = bareFallbackRateWithKey(table, bareName, canonicalPrefix);
        if (bare !== null) {
          return {
            rate: bare.rate,
            match: "firstPartyBare",
            matchedKey: bare.matchedKey,
            aliasedPrefix,
          };
        }
      }
    }
    return { rate: null, match: "unmatched", matchedKey: null, aliasedPrefix };
  }

  const bedrockBase = bedrockBaseModelName(key);
  if (bedrockBase !== key) {
    const resolved = bareFallbackRateWithKey(
      table,
      bedrockBase,
      firstPartyProviderForModel(bedrockBase),
    );
    return resolved !== null
      ? {
          rate: resolved.rate,
          match: "bedrockBase",
          matchedKey: resolved.matchedKey,
          aliasedPrefix: null,
        }
      : { rate: null, match: "unmatched", matchedKey: null, aliasedPrefix: null };
  }
  const maker = firstPartyProviderForModel(key);
  if (maker !== null) {
    const makerKey = `${maker}/${key}`;
    const makerRate = table.get(makerKey);
    if (makerRate !== undefined) {
      return {
        rate: makerRate,
        match: "firstPartyPrefix",
        matchedKey: makerKey,
        aliasedPrefix: null,
      };
    }
  }
  return { rate: null, match: "unmatched", matchedKey: null, aliasedPrefix: null };
}

export type PricedRecord = Pick<
  UsageRecord,
  | "model"
  | "rateModel"
  | "totals"
  | "cacheCreation1hTokens"
  | "speed"
  | "reportedCostUsd"
  | "estimatedCategoryCostUsd"
  | "estimatedCacheSavingsUsd"
> & { readonly aggregate?: boolean };

function qualifiedRatePrefix(model: string): string | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const slash = key.indexOf("/");
  if (slash === -1) return key.startsWith("anthropic.") ? "anthropic." : null;
  const prefix = key.slice(0, slash);
  const rest = key.slice(slash + 1);
  if (rest.includes("/")) return prefix;
  return PROVIDER_PREFIX_ALIASES.get(prefix) ?? prefix;
}

function lookupRateWithQualifiedPeer(
  table: RateTable,
  candidate: string,
  peerPrefix: string | null,
): ModelRate | null {
  if (peerPrefix === null) return lookupRate(table, candidate);
  const candidateKey = stripVariantSuffix(normalizeRateKey(candidate));
  if (candidateKey.includes("/") || candidateKey.startsWith("anthropic.")) {
    return lookupRate(table, candidate);
  }
  if (candidateKey.length === 0 || UNPRICEABLE_MODELS.has(candidateKey)) return null;
  const maker = firstPartyProviderForModel(candidateKey);
  if (maker !== null && FIRST_PARTY_PROVIDERS.has(peerPrefix) && maker !== peerPrefix) return null;
  return bareFallbackRate(table, candidateKey, maker);
}

export function resolveUsageRate(
  table: RateTable,
  record: Pick<PricedRecord, "model" | "rateModel">,
): ModelRate | null {
  if (record.rateModel === undefined) return lookupRate(table, record.model);
  const rate = lookupRateWithQualifiedPeer(
    table,
    record.rateModel,
    qualifiedRatePrefix(record.model),
  );
  if (rate !== null) return rate;
  return lookupRateWithQualifiedPeer(table, record.model, qualifiedRatePrefix(record.rateModel));
}

/** True when pricing finds no rate even though at least one candidate model is priceable. */
export function isUnlistedUsageRecord(
  table: RateTable,
  record: Pick<PricedRecord, "model" | "rateModel">,
): boolean {
  const priceable =
    (record.rateModel !== undefined && isPriceableModel(record.rateModel)) ||
    isPriceableModel(record.model);
  return priceable && resolveUsageRate(table, record) === null;
}

export type UsageCategoryCostSource = "rateWeighted" | "tokenWeighted" | "unavailable";

export interface PricedUsage {
  readonly costUsd: number;
  readonly costSource: UsageCostSource;
  readonly categoryCostUsd: UsageCategoryCost | null;
  readonly categoryCostSource: UsageCategoryCostSource;
  readonly speedPremiumUsd: number;
  readonly cacheSavingsUsd: number;
}

function unsplitUsage(
  costUsd: number,
  costSource: UsageCostSource,
  cacheSavingsUsd = 0,
): PricedUsage {
  return {
    costUsd,
    costSource,
    categoryCostUsd: null,
    categoryCostSource: "unavailable",
    speedPremiumUsd: 0,
    cacheSavingsUsd,
  };
}

function costByCategory(record: PricedRecord, rates: TokenRates): UsageCategoryCost {
  const { totals } = record;
  const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, totals.cacheCreationTokens);
  return {
    input: totals.uncachedInputTokens * rates.inputCostPerToken,
    cacheRead: totals.cachedInputTokens * rates.cacheReadCostPerToken,
    cacheWrite:
      (totals.cacheCreationTokens - oneHour) * rates.cacheCreationCostPerToken +
      oneHour * rates.cacheCreation1hCostPerToken,
    output: totals.outputTokens * rates.outputCostPerToken,
  };
}

function sumCategories(cost: UsageCategoryCost): number {
  return cost.input + cost.cacheRead + cost.cacheWrite + cost.output;
}

function tokenWeightedCategoryCost(
  totals: PricedRecord["totals"],
  costUsd: number,
): UsageCategoryCost | null {
  const billableTokens =
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens;
  if (billableTokens <= 0) return null;
  return {
    input: (costUsd * totals.uncachedInputTokens) / billableTokens,
    cacheRead: (costUsd * totals.cachedInputTokens) / billableTokens,
    cacheWrite: (costUsd * totals.cacheCreationTokens) / billableTokens,
    output: (costUsd * totals.outputTokens) / billableTokens,
  };
}

/** Reasoning tokens are already included in outputTokens; do not charge twice. */
export function priceUsage(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): PricedUsage {
  const { model, totals, reportedCostUsd } = record;
  const override = overrides?.get(model.trim());
  const reported =
    override === undefined && reportedCostUsd !== null && Number.isFinite(reportedCostUsd)
      ? reportedCostUsd
      : null;
  if (
    override === undefined &&
    reported === null &&
    record.estimatedCategoryCostUsd !== undefined
  ) {
    const category = record.estimatedCategoryCostUsd;
    const costUsd = sumCategories(category);
    if (Number.isFinite(costUsd)) {
      return {
        costUsd,
        costSource: "modelPriced",
        categoryCostUsd: category,
        categoryCostSource: "rateWeighted",
        speedPremiumUsd: 0,
        cacheSavingsUsd:
          record.estimatedCacheSavingsUsd !== undefined &&
          Number.isFinite(record.estimatedCacheSavingsUsd)
            ? record.estimatedCacheSavingsUsd
            : 0,
      };
    }
  }
  const rate = override ?? resolveUsageRate(table, record);
  if (rate === null) {
    if (reported === null) return unsplitUsage(0, "unpriced");
    const categoryCostUsd = tokenWeightedCategoryCost(totals, reported);
    return {
      costUsd: reported,
      costSource: "providerReported",
      categoryCostUsd,
      categoryCostSource: categoryCostUsd === null ? "unavailable" : "tokenWeighted",
      speedPremiumUsd: 0,
      cacheSavingsUsd: 0,
    };
  }

  const rates = ratesAt(rate, record.speed, record);
  const cacheSavingsUsd =
    totals.cachedInputTokens * (rates.inputCostPerToken - rates.cacheReadCostPerToken);
  const listCost = costByCategory(record, rates);
  const listCostUsd = sumCategories(listCost);
  if (reported !== null && listCostUsd <= 0) {
    const categoryCostUsd = tokenWeightedCategoryCost(totals, reported);
    return {
      costUsd: reported,
      costSource: "providerReported",
      categoryCostUsd,
      categoryCostSource: categoryCostUsd === null ? "unavailable" : "tokenWeighted",
      speedPremiumUsd: 0,
      cacheSavingsUsd,
    };
  }
  const premiumUsd =
    record.speed === "standard"
      ? 0
      : listCostUsd - sumCategories(costByCategory(record, ratesAt(rate, "standard", record)));
  const scale = reported === null ? 1 : reported / listCostUsd;
  return {
    costUsd: reported ?? listCostUsd,
    costSource: reported === null ? "modelPriced" : "providerReported",
    categoryCostUsd: {
      input: listCost.input * scale,
      cacheRead: listCost.cacheRead * scale,
      cacheWrite: listCost.cacheWrite * scale,
      output: listCost.output * scale,
    },
    categoryCostSource: "rateWeighted",
    speedPremiumUsd: premiumUsd * scale,
    cacheSavingsUsd,
  };
}
