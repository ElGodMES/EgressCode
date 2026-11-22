import type {
  OrchestrationV2ProviderTurn,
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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";

import type { AcpRegistrySettings } from "../settings.ts";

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
const parseDevinTranscript = (source: string): readonly UsageRecord[] | null => {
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
      sessionId,
      totals,
      // Devin models are not on the LiteLLM rate table; UsagePriceOverrides covers user prices.
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: `devin:${sessionId}:${id}`,
    });
  }
  return records;
};

export interface DevinUsageReadResult {
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly error: boolean;
  readonly malformed: number;
}

interface CachedTranscript {
  readonly size: FileSystem.File.Info["size"];
  readonly mtimeMs: number;
  readonly malformed: boolean;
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
    const records = parseDevinTranscript(source);
    transcriptCache.set(filePath, {
      size: info.size,
      mtimeMs,
      malformed: records === null,
      records: records ?? [],
    });
    if (records === null) malformed += 1;
    files.push(file);
    for (const record of records ?? []) append(file.records, record);
  }
  yield* Effect.annotateCurrentSpan({
    "usage.transcript_files": names.length,
    "usage.malformed_files": malformed,
  });
  return { files, missing: !found && !error, error, malformed };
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

export type DevinUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const devinUsageReader: ProviderUsageReader<AcpRegistrySettings, DevinUsageReaderEnv> = {
  kind: "scan",
  provider: "devin",
  scan: Effect.fn("devinUsageReader.scan")(function* ({ instances, windowStartMs }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const dirs = new Set<string>();
    for (const instance of instances) {
      // Unconfigured entries stand in for the default Devin home so unconfigured
      // history stays counted; configured instances only scan when they run Devin.
      if (instance.configured && instance.config?.agentId !== "devin") continue;
      const dir = yield* resolveDevinTranscriptDir(instance.environment);
      dirs.add(yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir)));
    }
    return yield* Effect.forEach(
      dirs,
      (dir) =>
        readDevinUsage(dir, windowStartMs).pipe(
          Effect.map((result): ProviderUsageScan => ({
            dir,
            files: result.missing && !result.error ? null : result.files,
            status: result.error || result.malformed > 0 ? "partial" : "ok",
            ...(result.error || result.malformed > 0
              ? { message: "Some Devin transcripts could not be read." }
              : {}),
          })),
        ),
      { concurrency: "unbounded" },
    );
  }),
};
