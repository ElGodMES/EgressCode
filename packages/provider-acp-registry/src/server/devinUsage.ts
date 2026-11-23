import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnTokenUsage,
  ProviderInstanceId,
  TurnTokenUsage,
  UsageTokenTotals,
} from "@egresscode/contracts";
import {
  acpPerTurnPromptUsage,
  acpUsageFromUsageUpdate,
} from "@egresscode/provider-acp/server/adapter";
import { expandHomePath } from "@egresscode/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type ProviderUsageScan,
  type UsageRecord,
} from "@egresscode/provider-core/server/usage";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { AcpRegistrySettings } from "../settings.ts";

/** Whether an ACP Registry instance runs Devin — the registry id, or a local devin binary. */
export const isDevinAcpRegistrySettings = (settings: AcpRegistrySettings): boolean =>
  settings.source === "local"
    ? /^devin(?:-cli)?(\.exe|\.cmd)?$/i.test(settings.commandPath.split(/[\\/]/).pop() ?? "")
    : settings.agentId === "devin";

// Devin's own model ids (swe-2-*, devin-default) stay unlisted on the LiteLLM rate
// table and price at $0.00; a wrapped upstream model keeps its first-party rate name
// once Devin's effort suffix is removed.
export const devinRateModel = (model: string): string =>
  model.replace(/-(?:low|medium|high|xhigh|max)$/i, "");

/** A persisted orchestration turn from a Devin provider instance. */
export interface DevinOrchestrationTurn {
  /** The Devin session the turn belongs to (the provider thread id when no session was recorded). */
  readonly sessionId: string;
  readonly turn: OrchestrationV2ProviderTurn;
}

export interface DevinOrchestrationUsageResult {
  readonly turns: readonly DevinOrchestrationTurn[];
  /** Persisted turn payloads that could not be decoded. */
  readonly malformed: number;
}

export class DevinOrchestrationUsageReadError extends Schema.TaggedError<DevinOrchestrationUsageReadError>()(
  "DevinOrchestrationUsageReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Persisted Devin orchestration usage could not be read.";
  }
}

/**
 * Reads persisted orchestration turns for Devin provider instances so runs the
 * Devin CLI never wrote an ATIF transcript for still reach the Usage view. The
 * apps/server implementation queries the V2 projection tables.
 */
export class DevinOrchestrationUsage extends Context.Service<
  DevinOrchestrationUsage,
  {
    readonly read: (input: {
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly windowStartMs: number;
    }) => Effect.Effect<DevinOrchestrationUsageResult, DevinOrchestrationUsageReadError>;
  }
>()("@egresscode/provider-acp-registry/server/devinUsage/DevinOrchestrationUsage") {}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stepId(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  return text(value);
}

function normalizeDevinInputTotals(input: {
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
}): UsageTokenTotals {
  return {
    uncachedInputTokens: Math.max(0, input.inputTokens - input.cachedTokens),
    cachedInputTokens: input.cachedTokens,
    cacheCreationTokens: 0,
    outputTokens: input.outputTokens,
    reasoningTokens: 0,
  };
}

/** Maps Devin's ACP `usage_update._meta` (`cognition.ai/*`, input includes cache reads) onto `TurnTokenUsage`. */
export function normalizeDevinUsageUpdate(
  update: Parameters<typeof acpUsageFromUsageUpdate>[0],
  options?: {
    readonly hasSubagents?: boolean;
    readonly terminalStatus?: OrchestrationV2ProviderTurn["status"];
  },
): TurnTokenUsage {
  return acpPerTurnPromptUsage(
    acpUsageFromUsageUpdate(update),
    options?.hasSubagents ?? false,
    options?.terminalStatus ?? "completed",
  );
}

// ATIF transcripts are whole-document JSON, one file per session; steps carrying
// `metrics` are usage-bearing. Unknown fields are ignored so newer schema
// versions still parse; a document without a session or steps is malformed.
const parseDevinTranscript = (
  source: string,
): { readonly sessionId: string; readonly records: readonly UsageRecord[] } | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  const document = object(parsed);
  const sessionId = text(document.session_id);
  const steps = document.steps;
  if (!sessionId || !Array.isArray(steps)) return null;
  const agentModel = text(object(document.agent).model_name);
  const records: UsageRecord[] = [];
  for (const entry of steps) {
    const step = object(entry);
    if (step.metrics === undefined) continue;
    const metrics = object(step.metrics);
    const totals = normalizeDevinInputTotals({
      inputTokens: tokenCount(metrics.prompt_tokens),
      cachedTokens: tokenCount(metrics.cached_tokens),
      outputTokens: tokenCount(metrics.completion_tokens),
    });
    if (totalTokens(totals) === 0) continue;
    const timestampMs = parseTimestampMs(step.timestamp);
    const model = text(step.model_name) || agentModel;
    const id = stepId(step.step_id);
    if (timestampMs === null || !model || !id) continue;
    records.push({
      provider: "devin",
      timestampMs,
      model,
      rateModel: devinRateModel(model),
      sessionId,
      totals,
      // Devin models are not on the LiteLLM rate table; UsagePriceOverrides covers user prices.
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: `devin:${sessionId}:${id}`,
    });
  }
  return { sessionId, records };
};

export interface DevinUsageReadResult {
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly error: boolean;
  readonly malformed: number;
  /** Every session a successfully parsed transcript covers, including out-of-window records. */
  readonly sessionIds: ReadonlySet<string>;
}

interface CachedTranscript {
  readonly size: FileSystem.File.Info["size"];
  readonly mtimeMs: number;
  readonly malformed: boolean;
  readonly sessionId: string | null;
  readonly records: readonly UsageRecord[];
}

// Parsed transcripts by path, so unchanged files are not read again.
const transcriptCache = new Map<string, CachedTranscript>();
// Concurrent scans would each read every uncached transcript.
const scanLock = Semaphore.makeUnsafe(1);

const isNotFound = (cause: PlatformError.PlatformError) => cause.reason._tag === "NotFound";

export const readDevinUsage = Effect.fn("readDevinUsage")(function* (
  dir: string,
  windowStartMs: number,
): Effect.fn.Return<DevinUsageReadResult, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: { path: string; records: UsageRecord[] }[] = [];
  const seen = new Set<string>();
  const sessionIds = new Set<string>();
  let found = false;
  let error = false;
  let malformed = 0;
  const append = (records: UsageRecord[], record: UsageRecord) => {
    if (record.timestampMs < windowStartMs) return;
    if (record.dedupeKey !== null) {
      if (seen.has(record.dedupeKey)) return;
      seen.add(record.dedupeKey);
    }
    records.push(record);
  };

  const names = yield* fileSystem.readDirectory(dir).pipe(
    Effect.map((entries) => entries.filter((name) => name.endsWith(".json"))),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (!isNotFound(cause)) error = true;
        return Effect.succeed([] as string[]);
      },
    }),
  );

  for (const name of names.sort()) {
    const filePath = path.join(dir, name);
    const info = yield* fileSystem.stat(filePath).pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          if (!isNotFound(cause)) error = true;
          return Effect.succeed(null);
        },
      }),
    );
    if (info === null || info.type !== "File") continue;
    found = true;
    const mtimeMs = Option.getOrNull(info.mtime)?.getTime() ?? 0;
    // Steps cannot postdate the file's mtime; older files hold no in-window usage.
    if (mtimeMs > 0 && mtimeMs < windowStartMs) continue;
    const file = { path: filePath, records: [] as UsageRecord[] };
    const cached = transcriptCache.get(filePath);
    if (cached !== undefined && cached.size === info.size && cached.mtimeMs === mtimeMs) {
      if (cached.malformed) malformed += 1;
      if (cached.sessionId !== null) sessionIds.add(cached.sessionId);
      files.push(file);
      for (const record of cached.records) append(file.records, record);
      continue;
    }
    const source = yield* fileSystem.readFileString(filePath).pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          if (!isNotFound(cause)) error = true;
          return Effect.succeed(null);
        },
      }),
    );
    if (source === null) continue;
    const parsed = parseDevinTranscript(source);
    transcriptCache.set(filePath, {
      size: info.size,
      mtimeMs,
      malformed: parsed === null,
      sessionId: parsed?.sessionId ?? null,
      records: parsed?.records ?? [],
    });
    if (parsed === null) malformed += 1;
    else sessionIds.add(parsed.sessionId);
    files.push(file);
    for (const record of parsed?.records ?? []) append(file.records, record);
  }
  yield* Effect.annotateCurrentSpan({
    "usage.transcript_files": names.length,
    "usage.malformed_files": malformed,
  });
  return { files, missing: !found && !error, error, malformed, sessionIds };
}, scanLock.withPermit);

// Devin CLI writes one ATIF transcript per session under <config>/cli/transcripts;
// DEVIN_CONFIG_DIR relocates the config root.
const resolveDevinTranscriptDir = Effect.fn("resolveDevinTranscriptDir")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const configured = environment["DEVIN_CONFIG_DIR"]?.trim();
  const configDir = configured
    ? path.resolve(expandHomePath(configured, home))
    : platform === "win32"
      ? path.join(environment["APPDATA"]?.trim() || path.join(home, "AppData", "Roaming"), "devin")
      : path.join(home, ".config", "devin");
  return path.join(configDir, "cli", "transcripts");
});

// TurnTokenUsage input already includes cache reads and writes; split them back
// out so the bucket totals do not bill them twice.
const totalsFromTurnTokenUsage = (usage: TurnTokenUsage): UsageTokenTotals => ({
  uncachedInputTokens: Math.max(
    0,
    (usage.inputTokens ?? 0) - (usage.cachedInputTokens ?? 0) - (usage.cacheCreationTokens ?? 0),
  ),
  cachedInputTokens: usage.cachedInputTokens ?? 0,
  cacheCreationTokens: usage.cacheCreationTokens ?? 0,
  outputTokens: usage.outputTokens ?? 0,
  reasoningTokens: usage.reasoningTokens ?? 0,
});

const totalsFromProviderTurnTokenUsage = (
  usage: OrchestrationV2ProviderTurnTokenUsage,
): UsageTokenTotals => ({
  uncachedInputTokens: Math.max(0, (usage.inputTokens ?? 0) - (usage.cachedInputTokens ?? 0)),
  cachedInputTokens: usage.cachedInputTokens ?? 0,
  cacheCreationTokens: 0,
  outputTokens: usage.outputTokens ?? 0,
  reasoningTokens: usage.reasoningOutputTokens ?? 0,
});

/**
 * Maps a persisted orchestration turn onto a Devin usage record, or null when the
 * turn reports no billable model usage. ATIF transcripts own the sessions they
 * cover; callers filter those out before mapping.
 */
export const devinOrchestrationUsageRecord = (
  sessionId: string,
  turn: OrchestrationV2ProviderTurn,
): UsageRecord | null => {
  const usage = turn.turnTokenUsage;
  if (usage?.localCommand === true) return null;
  const totals =
    usage !== undefined && usage.usageStatus !== "unavailable"
      ? totalsFromTurnTokenUsage(usage)
      : turn.tokenUsage !== undefined
        ? totalsFromProviderTurnTokenUsage(turn.tokenUsage)
        : null;
  if (totals === null || totalTokens(totals) === 0) return null;
  const timestamp = turn.completedAt ?? turn.startedAt;
  if (timestamp === null) return null;
  const model = turn.model ?? usage?.models?.[0] ?? "devin";
  return {
    provider: "devin",
    timestampMs: DateTime.toEpochMillis(timestamp),
    model,
    rateModel: devinRateModel(model),
    sessionId,
    totals,
    reportedCostUsd: usage?.cost?.currency === "USD" ? usage.cost.amount : null,
    speed: "standard",
    dedupeKey: `devin:orchestration:${turn.id}`,
  };
};

export type DevinUsageReaderEnv = FileSystem.FileSystem | Path.Path | DevinOrchestrationUsage;

export const devinUsageReader: ProviderUsageReader<AcpRegistrySettings, DevinUsageReaderEnv> = {
  kind: "scan",
  provider: "devin",
  rateModel: devinRateModel,
  scan: Effect.fn("devinUsageReader.scan")(function* ({ instances, windowStartMs }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const orchestration = yield* DevinOrchestrationUsage;
    const dirs = new Set<string>();
    const instanceIds = new Set<ProviderInstanceId>();
    for (const instance of instances) {
      if (instance.configured) {
        // Configured instances only scan when they run Devin; unconfigured entries
        // stand in for the default Devin home so unconfigured history stays counted.
        if (instance.config === undefined || !isDevinAcpRegistrySettings(instance.config)) continue;
        instanceIds.add(instance.instanceId);
      }
      const dir = yield* resolveDevinTranscriptDir(instance.environment);
      dirs.add(yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir)));
    }
    const reads = yield* Effect.forEach(
      dirs,
      (dir) => readDevinUsage(dir, windowStartMs).pipe(Effect.map((result) => ({ dir, result }))),
      { concurrency: "unbounded" },
    );
    const scans = reads.map(({ dir, result }): ProviderUsageScan => ({
      dir,
      files: result.missing && !result.error ? null : result.files,
      status: result.error || result.malformed > 0 ? "partial" : "ok",
      ...(result.error || result.malformed > 0
        ? { message: "Some Devin transcripts could not be read." }
        : {}),
    }));
    // Egress-spawned Devin runs may never write an ATIF transcript; their settled
    // turns persist usage in the orchestration projections. Sessions a transcript
    // already covers are owned by it and skipped here so nothing double-counts.
    const coveredSessions = new Set(reads.flatMap(({ result }) => [...result.sessionIds]));
    const orchestrationScan = yield* orchestration
      .read({ instanceIds: [...instanceIds], windowStartMs })
      .pipe(
        Effect.map((result): ProviderUsageScan | null => {
          const records: UsageRecord[] = [];
          for (const { sessionId, turn } of result.turns) {
            if (coveredSessions.has(sessionId)) continue;
            const record = devinOrchestrationUsageRecord(sessionId, turn);
            if (record !== null) records.push(record);
          }
          if (records.length === 0 && result.malformed === 0) return null;
          return {
            dir: "orchestration:devin",
            volumeId: "orchestration:devin",
            files: records.length === 0 ? [] : [{ path: "orchestration:devin", records }],
            ...(result.malformed > 0
              ? {
                  status: "partial" as const,
                  message: "Some Devin orchestration turns could not be read.",
                }
              : {}),
          };
        }),
        Effect.orElseSucceed((): ProviderUsageScan => ({
          dir: "orchestration:devin",
          volumeId: "orchestration:devin",
          files: [],
          status: "partial",
          message: "Persisted Devin orchestration usage could not be read.",
        })),
      );
    if (orchestrationScan !== null) scans.push(orchestrationScan);
    return scans;
  }),
};
