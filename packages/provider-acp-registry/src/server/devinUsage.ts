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
import {
  readDevinSessionDatabase,
  resolveDevinSessionDatabaseRecords,
  type DevinSessionDatabaseReadResult,
} from "./devinSessionDatabase.ts";

/** Whether an ACP Registry instance runs Devin — the registry id, or a local devin binary. */
export const isDevinAcpRegistrySettings = (settings: AcpRegistrySettings): boolean =>
  settings.source === "local"
    ? /^devin(?:-cli)?(\.exe|\.cmd)?$/i.test(settings.commandPath.split(/[\\/]/).pop() ?? "")
    : settings.agentId === "devin";

// Devin's own model ids (swe-2-*, devin-default) stay unlisted on the LiteLLM rate
// table and remain unpriced unless overridden; wrapped upstream models keep their
// rate name once Devin's effort suffix and hyphenated GPT minor version are normalized.
export const devinRateModel = (model: string): string =>
  model
    .trim()
    .replace(/(?:-(?:none|minimal|low|medium|high|xhigh)|(?<!(?:^|-)codex)-max)$/i, "")
    .replace(/^(gpt-\d+)-(\d)(?=$|-)/i, "$1.$2");

const GENERIC_DEVIN_MODELS = new Set(["devin", "devin-default", "default", "auto", "adaptive"]);

function nonEmptyModel(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || null;
}

function concreteModel(value: string | null | undefined): string | null {
  const trimmed = nonEmptyModel(value);
  if (trimmed === null || GENERIC_DEVIN_MODELS.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

/** A persisted orchestration turn from a Devin provider instance. */
export interface DevinOrchestrationTurn {
  /** The Devin session the turn belongs to (the provider thread id when no session was recorded). */
  readonly sessionId: string;
  readonly turn: OrchestrationV2ProviderTurn;
  /** Concrete requested model used only after reported and ledger models fail. */
  readonly requestedModel?: string;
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
      readonly excludedInstanceIds?: ReadonlyArray<ProviderInstanceId>;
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

// ATIF and ACP turn usage treat input as inclusive of cache reads/writes and
// output as inclusive of reasoning; clamp subsets so buckets never inflate totals.
function normalizeInclusiveDevinTotals(input: {
  readonly inputTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
}): UsageTokenTotals {
  const totalInput = tokenCount(input.inputTokens);
  const cachedInputTokens = Math.min(tokenCount(input.cachedInputTokens), totalInput);
  const cacheCreationTokens = Math.min(
    tokenCount(input.cacheCreationTokens),
    totalInput - cachedInputTokens,
  );
  const outputTokens = tokenCount(input.outputTokens);
  const reasoningTokens = Math.min(tokenCount(input.reasoningTokens), outputTokens);
  return {
    uncachedInputTokens: totalInput - cachedInputTokens - cacheCreationTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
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
  const sessionId = text(document.session_id).trim();
  const steps = document.steps;
  if (!sessionId || !Array.isArray(steps)) return null;
  const agentModel = text(object(document.agent).model_name).trim();
  const records: UsageRecord[] = [];
  for (const entry of steps) {
    const step = object(entry);
    if (step.metrics === undefined) continue;
    const metrics = object(step.metrics);
    const totals = normalizeInclusiveDevinTotals({
      inputTokens: tokenCount(metrics.prompt_tokens),
      cachedInputTokens: tokenCount(metrics.cached_tokens),
      cacheCreationTokens: tokenCount(metrics.cache_creation_tokens),
      outputTokens: tokenCount(metrics.completion_tokens),
      reasoningTokens: tokenCount(metrics.reasoning_tokens),
    });
    if (totalTokens(totals) === 0) continue;
    const timestampMs = parseTimestampMs(step.timestamp);
    const model = text(step.model_name).trim() || agentModel;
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
  /** Every session with at least one usable positive-token transcript record, including out-of-window records. */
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
    const stale = mtimeMs > 0 && mtimeMs < windowStartMs;
    const cacheKey = path.resolve(filePath);
    let entry = transcriptCache.get(cacheKey);
    if (entry === undefined || entry.size !== info.size || entry.mtimeMs !== mtimeMs) {
      const source = yield* fileSystem.readFileString(filePath).pipe(
        Effect.catchTags({
          PlatformError: (cause) => {
            if (!isNotFound(cause) && !stale) error = true;
            return Effect.succeed(null);
          },
        }),
      );
      if (source === null) continue;
      const parsed = parseDevinTranscript(source);
      entry = {
        size: info.size,
        mtimeMs,
        malformed: parsed === null,
        sessionId: parsed !== null && parsed.records.length > 0 ? parsed.sessionId : null,
        records: parsed?.records ?? [],
      };
      transcriptCache.set(cacheKey, entry);
    }
    // Ownership is computed before window filtering from usable positive-token records only.
    if (entry.sessionId !== null) sessionIds.add(entry.sessionId);
    // Steps cannot postdate the file's mtime; older files hold no in-window usage.
    if (stale) continue;
    if (entry.malformed) malformed += 1;
    const file = { path: filePath, records: [] as UsageRecord[] };
    files.push(file);
    for (const record of entry.records) append(file.records, record);
  }
  yield* Effect.annotateCurrentSpan({
    "usage.transcript_files": names.length,
    "usage.malformed_files": malformed,
  });
  return { files, missing: !found && !error, error, malformed, sessionIds };
}, scanLock.withPermit);

const canonicalizeDir = Effect.fn("canonicalizeDir")(function* (dir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(dir);
  return yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
});

const resolveDevinCliDir = Effect.fn("resolveDevinCliDir")(function* (configDir: string) {
  const path = yield* Path.Path;
  const canonicalConfig = yield* canonicalizeDir(configDir);
  return yield* canonicalizeDir(path.join(canonicalConfig, "cli"));
});

function envValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = environment[name];
  if (direct !== undefined) return direct.trim() || undefined;
  if (platform !== "win32") return undefined;
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === target && value !== undefined) {
      return value.trim() || undefined;
    }
  }
  return undefined;
}

function expandLeadingTilde(value: string, home: string, path: Path.Path): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(home, value.slice(2));
  }
  return value;
}

// Devin CLI stores cli/sessions.db beside cli/transcripts under each canonical config root:
// explicit DEVIN_CONFIG_DIR is isolated; Windows uses APPDATA/devin (or effective home);
// POSIX checks XDG_DATA_HOME (or ~/.local/share/devin) alongside the legacy ~/.config/devin root.
const resolveDevinRootGroup = Effect.fn("resolveDevinRootGroup")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const hostHome = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const home =
    platform === "win32"
      ? envValue(environment, "USERPROFILE", platform) ||
        envValue(environment, "HOME", platform) ||
        hostHome
      : envValue(environment, "HOME", platform) ||
        envValue(environment, "USERPROFILE", platform) ||
        hostHome;
  const configured = envValue(environment, "DEVIN_CONFIG_DIR", platform);
  if (configured) {
    const cliDir = yield* resolveDevinCliDir(expandLeadingTilde(configured, home, path));
    return { explicit: true, cliDirs: [cliDir] as readonly string[] };
  }
  if (platform === "win32") {
    const appData = envValue(environment, "APPDATA", platform);
    const dataHome = appData
      ? expandLeadingTilde(appData, home, path)
      : path.join(home, "AppData", "Roaming");
    const cliDir = yield* resolveDevinCliDir(path.join(dataHome, "devin"));
    return { explicit: false, cliDirs: [cliDir] as readonly string[] };
  }
  const rawDataHome = envValue(environment, "XDG_DATA_HOME", platform);
  const expandedDataHome = rawDataHome ? expandLeadingTilde(rawDataHome, home, path) : undefined;
  const xdgDataRoot = path.join(
    expandedDataHome && path.isAbsolute(expandedDataHome)
      ? expandedDataHome
      : path.join(home, ".local", "share"),
    "devin",
  );
  const legacyConfigRoot = path.join(home, ".config", "devin");
  const xdgCliDir = yield* resolveDevinCliDir(xdgDataRoot);
  const legacyCliDir = yield* resolveDevinCliDir(legacyConfigRoot);
  return {
    explicit: false,
    cliDirs:
      xdgCliDir === legacyCliDir
        ? ([xdgCliDir] as readonly string[])
        : ([xdgCliDir, legacyCliDir] as readonly string[]),
  };
});

// TurnTokenUsage input already includes cache reads and writes; split them back
// out so the bucket totals do not bill them twice.
const totalsFromTurnTokenUsage = (usage: TurnTokenUsage): UsageTokenTotals =>
  normalizeInclusiveDevinTotals({
    inputTokens: usage.inputTokens ?? 0,
    cachedInputTokens: usage.cachedInputTokens ?? 0,
    cacheCreationTokens: usage.cacheCreationTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    reasoningTokens: usage.reasoningTokens ?? 0,
  });

const totalsFromProviderTurnTokenUsage = (
  usage: OrchestrationV2ProviderTurnTokenUsage,
): UsageTokenTotals =>
  normalizeInclusiveDevinTotals({
    inputTokens: usage.inputTokens ?? 0,
    cachedInputTokens: usage.cachedInputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    reasoningTokens: usage.reasoningOutputTokens ?? 0,
  });

function reportedUsdCost(usage: TurnTokenUsage | undefined): number | null {
  if (usage === undefined || usage.usageStatus === "unavailable") return null;
  const cost = usage.cost;
  if (cost === undefined || cost.currency.trim().toUpperCase() !== "USD") return null;
  return typeof cost.amount === "number" && Number.isFinite(cost.amount) && cost.amount >= 0
    ? cost.amount
    : null;
}

/**
 * Maps a persisted orchestration turn onto a Devin usage record, or null when the
 * turn reports no billable model usage. Native sessions.db and usable ATIF
 * transcripts own the sessions they cover; callers filter those out before mapping.
 */
export const devinOrchestrationUsageRecord = (
  sessionId: string,
  turn: OrchestrationV2ProviderTurn,
  requestedModel?: string,
): UsageRecord | null => {
  const usage = turn.turnTokenUsage;
  if (usage?.localCommand === true) return null;
  const useTurnTokenUsage = usage !== undefined && usage.usageStatus !== "unavailable";
  const totals = useTurnTokenUsage
    ? totalsFromTurnTokenUsage(usage)
    : turn.tokenUsage !== undefined
      ? totalsFromProviderTurnTokenUsage(turn.tokenUsage)
      : null;
  if (totals === null || totalTokens(totals) === 0) return null;
  const timestamp = turn.completedAt ?? turn.startedAt;
  if (timestamp === null) return null;
  const reportedModel = nonEmptyModel(turn.model);
  const ledgerModel = usage?.models?.map(nonEmptyModel).find((value) => value !== null) ?? null;
  const concreteLedgerModel =
    usage?.models?.map(concreteModel).find((value) => value !== null) ?? null;
  const model =
    concreteModel(turn.model) ??
    concreteLedgerModel ??
    concreteModel(requestedModel) ??
    reportedModel ??
    ledgerModel ??
    "devin";
  return {
    provider: "devin",
    timestampMs: DateTime.toEpochMillis(timestamp),
    model,
    rateModel: devinRateModel(model),
    sessionId,
    totals,
    reportedCostUsd: reportedUsdCost(usage),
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
    const path = yield* Path.Path;
    const orchestration = yield* DevinOrchestrationUsage;
    const rootGroups: Array<{ readonly explicit: boolean; readonly cliDirs: readonly string[] }> =
      [];
    const uniqueCliDirSet = new Set<string>();
    const instanceIds = new Set<ProviderInstanceId>();
    const excludedInstanceIds = new Set<ProviderInstanceId>();
    for (const instance of instances) {
      if (instance.configured) {
        // Configured instances only scan when they run Devin; unconfigured entries
        // stand in for the default Devin home so unconfigured history stays counted.
        if (instance.config === undefined) continue;
        if (!isDevinAcpRegistrySettings(instance.config)) {
          excludedInstanceIds.add(instance.instanceId);
          continue;
        }
        instanceIds.add(instance.instanceId);
      }
      const group = yield* resolveDevinRootGroup(instance.environment);
      rootGroups.push(group);
      for (const cliDir of group.cliDirs) uniqueCliDirSet.add(cliDir);
    }
    const uniqueCliDirs = [...uniqueCliDirSet];

    // 1. Load native sessions.db coverage across all roots first so native requests win regardless of root order.
    // Single-root scans filter inside readDevinSessionDatabase; multi-root scans pick the earliest
    // canonical occurrence across databases before window filtering so copied rows are not billed later.
    const dbWindowStartMs = uniqueCliDirs.length <= 1 ? windowStartMs : undefined;
    const dbReads = yield* Effect.forEach(
      uniqueCliDirs,
      (cliDir) =>
        readDevinSessionDatabase(path.join(cliDir, "sessions.db"), dbWindowStartMs).pipe(
          Effect.map((result) => ({ cliDir, result })),
        ),
      { concurrency: "unbounded" },
    );
    const nativeSessionIds = new Set<string>();
    const seenDbPaths = new Set<string>();
    const readableDbs: Array<{
      readonly cliDir: string;
      readonly result: DevinSessionDatabaseReadResult;
    }> = [];
    const dbByCliDir = new Map<
      string,
      {
        readonly result: DevinSessionDatabaseReadResult;
        readonly file: { readonly path: string; readonly records: readonly UsageRecord[] } | null;
      }
    >();
    for (const { cliDir, result } of dbReads) {
      for (const sessionId of result.sessionIds) nativeSessionIds.add(sessionId);
      if (!result.missing && !result.error && !seenDbPaths.has(result.path)) {
        seenDbPaths.add(result.path);
        readableDbs.push({ cliDir, result });
      } else {
        dbByCliDir.set(cliDir, { result, file: null });
      }
    }

    const nativeOwnersByDb =
      readableDbs.length > 1
        ? resolveDevinSessionDatabaseRecords(readableDbs.map(({ result }) => result.summary))
        : null;
    for (const { cliDir, result } of readableDbs) {
      const sourceRecords =
        nativeOwnersByDb === null ? result.records : (nativeOwnersByDb.get(result.path) ?? []);
      const records: UsageRecord[] = [];
      for (const record of sourceRecords) {
        if (record.timestampMs < windowStartMs) continue;
        records.push({ ...record, rateModel: devinRateModel(record.model) });
      }
      dbByCliDir.set(cliDir, { result, file: { path: result.path, records } });
    }

    // 2. Load usable ATIF transcripts second, excluding any session owned by native sessions.db.
    const atifReads = yield* Effect.forEach(
      uniqueCliDirs,
      (cliDir) =>
        readDevinUsage(path.join(cliDir, "transcripts"), windowStartMs).pipe(
          Effect.map((result) => ({ cliDir, result })),
        ),
      { concurrency: "unbounded" },
    );
    const atifSessionIds = new Set<string>();
    const seenAtifKeys = new Set<string>();
    const atifByCliDir = new Map<
      string,
      {
        readonly result: DevinUsageReadResult;
        readonly files: readonly {
          readonly path: string;
          readonly records: readonly UsageRecord[];
        }[];
      }
    >();
    for (const { cliDir, result } of atifReads) {
      for (const sessionId of result.sessionIds) {
        if (!nativeSessionIds.has(sessionId)) atifSessionIds.add(sessionId);
      }
      const files = result.files.map((file) => {
        const records: UsageRecord[] = [];
        for (const record of file.records) {
          if (nativeSessionIds.has(record.sessionId)) continue;
          if (record.dedupeKey !== null) {
            if (seenAtifKeys.has(record.dedupeKey)) continue;
            seenAtifKeys.add(record.dedupeKey);
          }
          records.push(record);
        }
        return { path: file.path, records };
      });
      atifByCliDir.set(cliDir, { result, files });
    }

    const isRootMissing = (cliDir: string): boolean => {
      const db = dbByCliDir.get(cliDir)!.result;
      const atif = atifByCliDir.get(cliDir)!.result;
      return db.missing && !db.error && atif.missing && !atif.error;
    };
    const emitCliDirs = new Set<string>();
    for (const cliDir of uniqueCliDirs) {
      if (!isRootMissing(cliDir)) emitCliDirs.add(cliDir);
    }
    for (const group of rootGroups) {
      if (group.explicit) {
        for (const cliDir of group.cliDirs) emitCliDirs.add(cliDir);
      } else if (group.cliDirs.every(isRootMissing)) {
        const primary = group.cliDirs[0];
        if (primary !== undefined) emitCliDirs.add(primary);
      }
    }

    const scans: ProviderUsageScan[] = [];
    for (const cliDir of uniqueCliDirs) {
      if (!emitCliDirs.has(cliDir)) continue;
      const db = dbByCliDir.get(cliDir)!;
      const atif = atifByCliDir.get(cliDir)!;
      const bothMissing = isRootMissing(cliDir);
      const dbError = db.result.error;
      const atifError = atif.result.error || atif.result.malformed > 0;
      const message =
        dbError && atifError
          ? "Some Devin history could not be read."
          : dbError
            ? "Some Devin session database history could not be read."
            : atifError
              ? "Some Devin transcripts could not be read."
              : undefined;
      scans.push({
        dir: cliDir,
        files: bothMissing ? null : [...(db.file === null ? [] : [db.file]), ...atif.files],
        status: dbError || atifError ? "partial" : "ok",
        ...(message === undefined ? {} : { message }),
      });
    }

    // 3. Fall back to persisted EC turns last for sessions neither native DB nor usable ATIF covers.
    const coveredSessions = new Set<string>([...nativeSessionIds, ...atifSessionIds]);
    const orchestrationScan = yield* orchestration
      .read({
        instanceIds: [...instanceIds],
        excludedInstanceIds: [...excludedInstanceIds],
        windowStartMs,
      })
      .pipe(
        Effect.map((result): ProviderUsageScan | null => {
          const records: UsageRecord[] = [];
          const seenKeys = new Set<string>();
          for (const { sessionId, turn, requestedModel } of result.turns) {
            if (coveredSessions.has(sessionId)) continue;
            const record = devinOrchestrationUsageRecord(sessionId, turn, requestedModel);
            if (record === null || record.timestampMs < windowStartMs) continue;
            if (record.dedupeKey !== null) {
              if (seenKeys.has(record.dedupeKey)) continue;
              seenKeys.add(record.dedupeKey);
            }
            records.push(record);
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
