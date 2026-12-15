import {
  UsageProviderKind,
  type ProviderInstanceId,
  type ServerSettings,
  type UsageCategoryCost,
  type UsageReadError,
  type UsageSource,
  type UsageTokenTotals,
} from "@egresscode/contracts";
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

export const USAGE_PROVIDER_KINDS: ReadonlyArray<UsageProviderKind> = UsageProviderKind.literals;

const USAGE_PROVIDER_KIND_SET: ReadonlySet<string> = new Set(USAGE_PROVIDER_KINDS);

export const PROVIDER_DRIVER_TO_USAGE_PROVIDER: Readonly<Record<string, UsageProviderKind>> = {
  claude: "claude",
  claudeAgent: "claude",
  codex: "codex",
  grok: "grok",
  cursor: "cursor",
  openai: "openai",
  opencode: "opencode",
  antigravity: "antigravity",
  pi: "pi",
  muse: "muse",
  devin: "devin",
  kiro: "kiro",
  fx: "fx",
  acpRegistry: "acpRegistry",
};

export function isUsageProviderKind(value: string): value is UsageProviderKind {
  return USAGE_PROVIDER_KIND_SET.has(value);
}

export function usageProviderKindForDriver(driver: string): UsageProviderKind | undefined {
  return PROVIDER_DRIVER_TO_USAGE_PROVIDER[driver];
}

export type UsageSpeed = "standard" | "fast" | "ultrafast";

export interface UsageRecord {
  readonly provider: UsageProviderKind;
  readonly timestampMs: number;
  readonly model: string;
  readonly rateModel?: string;
  readonly sessionId: string;
  readonly totals: UsageTokenTotals;
  /** The part of `totals.cacheCreationTokens` written with a 1-hour TTL. */
  readonly cacheCreation1hTokens?: number;
  readonly reportedCostUsd: number | null;
  /** Local model-priced category estimate when a provider uses rates/TTLs outside LiteLLM (e.g. OpenAI 30m/12h cache writes). */
  readonly estimatedCategoryCostUsd?: UsageCategoryCost;
  readonly estimatedCacheSavingsUsd?: number;
  readonly speed: UsageSpeed;
  readonly unresolvedServiceTierTurnId?: string;
  readonly dedupeKey: string | null;
}

export const EMPTY_TOTALS: UsageTokenTotals = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

export function totalTokens(totals: UsageTokenTotals): number {
  // reasoningTokens is a subset of outputTokens and must not be added again.
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

export function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export type SelectedFields = { readonly [key: string]: true | SelectedFields };

export interface TranscriptUsageFormat<State> {
  readonly selectFields: SelectedFields;
  /** ASCII markers must match every relevant line, including state-only updates. */
  readonly usageMarkers: readonly [string, ...string[]];
  parseLine(line: string, state: State): readonly UsageRecord[];
  parseProjected(projected: unknown, state: State): readonly UsageRecord[];
  /** Cumulative malformed or inconsistent usage records, including skipped records. */
  readMalformedRecords?(state: State): number;
  /**
   * Present for formats whose records depend on earlier lines. The state at a
   * resume point is persisted in the scan cache through `schema`, so a grown
   * file resumes with it. Absent means every line stands alone.
   */
  readonly state?: {
    readonly initial: () => State;
    readonly schema: Schema.Codec<State, unknown>;
  };
  /** Enable cross-file deduplication when session records can appear in multiple files. */
  readonly sharedSessionsAcrossFiles?: true;
}

export interface ProviderUsageInstance<Config> {
  readonly instanceId: ProviderInstanceId;
  /** Undefined for invalid stored config; config-independent readers should still read history. */
  readonly config: Config | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly configured: boolean;
}

export interface ProviderUsageScan {
  readonly dir: string;
  readonly volumeId?: string;
  readonly hostId?: string;
  readonly status?: UsageSource["status"];
  readonly message?: string;
  readonly files:
    | readonly { readonly path: string; readonly records: readonly UsageRecord[] }[]
    | null;
  readonly refreshing?: true;
}

export interface ProviderUsageScanInput<Config> {
  readonly instances: ReadonlyArray<ProviderUsageInstance<Config>>;
  readonly settings: ServerSettings;
  readonly windowStartMs: number;
  readonly retentionCutoffMs: number;
  readonly awaitRefresh: boolean;
}

interface ProviderUsageRateModel {
  /**
   * The rate-table name for a model ID this provider records with a separate `rateModel`, so
   * usage mapped onto that ID prices like the provider's own records of it.
   */
  readonly rateModel?: (model: string) => string;
}

export type ProviderUsageReader<Config, R> =
  | (ProviderUsageRateModel & {
      readonly kind: "transcripts";
      readonly provider: UsageProviderKind;
      readonly format: TranscriptUsageFormat<unknown>;
      readonly resolveServiceTiers?: (
        records: readonly UsageRecord[],
      ) => Effect.Effect<ReadonlyMap<UsageRecord, UsageSpeed>, never, R>;
      /** A `refreshing` entry is not scanned; it reports its source as still being located. */
      readonly directories: (
        instance: ProviderUsageInstance<Config>,
        options: { readonly awaitRefresh: boolean },
      ) => Effect.Effect<
        ReadonlyArray<{
          readonly dir: string;
          readonly fileName?: string;
          readonly refreshing?: true;
        }>,
        never,
        R
      >;
    })
  | (ProviderUsageRateModel & {
      readonly kind: "scan";
      readonly provider: UsageProviderKind;
      /** Fails only when the whole usage read cannot go on; an unreadable source is a status. */
      readonly scan: (
        input: ProviderUsageScanInput<Config>,
      ) => Effect.Effect<ReadonlyArray<ProviderUsageScan>, UsageReadError, R>;
    });
