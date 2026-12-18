import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnJson,
  ProviderInstanceId,
} from "@egresscode/contracts";
import { totalTokens, type ProviderUsageInstance } from "@egresscode/provider-core/server/usage";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AcpRegistrySettings } from "../settings.ts";
import {
  DevinOrchestrationUsage,
  DevinOrchestrationUsageReadError,
  devinOrchestrationUsageRecord,
  devinRateModel,
  devinUsageReader,
  isDevinAcpRegistrySettings,
  normalizeDevinUsageUpdate,
  readDevinUsage,
} from "./devinUsage.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const devinScan = devinUsageReader.kind === "scan" ? devinUsageReader.scan : null;
if (devinScan === null) throw new Error("devinUsageReader must be a scan reader");

// Minimal synthetic ATIF-v1.7 transcript matching the real document shape.
const fixtureTranscript = {
  schema_version: "ATIF-v1.7",
  session_id: "session-fixture",
  agent: {
    name: "devin",
    version: "0.0.0",
    model_name: "SWE-2 High",
    tool_definitions: [],
  },
  steps: [
    {
      step_id: 1,
      timestamp: "2026-10-24T01:48:50.000+00:00",
      source: "user",
      message: "hi",
    },
    {
      step_id: 2,
      timestamp: "2026-10-24T01:48:59.811988500+00:00",
      source: "agent",
      model_name: "swe-2-high",
      metrics: { prompt_tokens: 17063, completion_tokens: 160, cached_tokens: 10048 },
    },
    {
      step_id: 3,
      timestamp: "2026-10-24T01:49:10.000+00:00",
      source: "agent",
      metrics: { prompt_tokens: 18000, completion_tokens: 200, cached_tokens: 10048 },
    },
    {
      step_id: 4,
      timestamp: "2026-10-24T01:49:20.000+00:00",
      source: "agent",
      metrics: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 },
    },
  ],
  final_metrics: {
    total_prompt_tokens: 35063,
    total_completion_tokens: 360,
    total_cached_tokens: 20096,
    total_steps: 4,
  },
};

const makeInstance = (
  agentId: string | null,
  environment: NodeJS.ProcessEnv,
  configured: boolean,
): ProviderUsageInstance<AcpRegistrySettings> => ({
  instanceId: ProviderInstanceId.make(`acpRegistry_${agentId ?? "default"}`),
  config: agentId === null ? undefined : decodeSettings({ agentId }),
  environment,
  configured,
});

const scanWith = (
  instances: ReadonlyArray<ProviderUsageInstance<AcpRegistrySettings>>,
  windowStartMs = 0,
) =>
  devinScan({
    instances,
    settings: DEFAULT_SERVER_SETTINGS,
    windowStartMs,
    retentionCutoffMs: 0,
    awaitRefresh: false,
  });

const writeTranscriptsDir = Effect.fn(function* (configDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const transcripts = path.join(configDir, "cli", "transcripts");
  yield* fileSystem.makeDirectory(transcripts, { recursive: true });
  return transcripts;
});

const createDirectoryLink = (targetDir: string, linkPath: string) =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "win32") {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.symlink(targetDir, linkPath);
      return;
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make("cmd.exe", ["/d", "/c", "mklink", "/J", linkPath, targetDir], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    );
    expect(exitCode).toBe(ChildProcessSpawner.ExitCode(0));
  });

interface NativeDbRowFixture {
  readonly sessionId: string;
  readonly requestId?: string | null;
  readonly messageId?: string;
  readonly createdAt: string;
  readonly omitMetadataCreatedAt?: boolean;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly outputTokens?: number;
}

const writeSessionDb = Effect.fn(function* (
  configDir: string,
  rows: ReadonlyArray<NativeDbRowFixture>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cliDir = path.join(configDir, "cli");
  yield* fileSystem.makeDirectory(cliDir, { recursive: true });
  const dbPath = path.join(cliDir, "sessions.db");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const db = yield* Layer.build(NodeSqliteClient.layer({ filename: dbPath })).pipe(
        Effect.map(Context.get(SqlClient.SqlClient)),
      );
      yield* db.unsafe("PRAGMA journal_mode = WAL");
      yield* db.unsafe(
        "CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, node_id TEXT, created_at REAL, chat_message TEXT)",
      );
      yield* Effect.forEach(
        rows,
        (row, index) =>
          db.unsafe(
            "INSERT INTO message_nodes (row_id, session_id, node_id, created_at, chat_message) VALUES (?, ?, ?, ?, ?)",
            [
              index + 1,
              row.sessionId,
              `node-${index + 1}`,
              Math.floor(Date.parse(row.createdAt) / 1000),
              JSON.stringify({
                role: "assistant",
                message_id: row.messageId ?? `msg-${index + 1}`,
                metadata: {
                  request_id: row.requestId,
                  ...(row.omitMetadataCreatedAt === true ? {} : { created_at: row.createdAt }),
                  generation_model: row.model ?? "gpt-6-2-astra-medium",
                  metrics: {
                    input_tokens: row.inputTokens ?? 0,
                    cache_read_tokens: row.cacheReadTokens ?? 0,
                    cache_creation_tokens: row.cacheCreationTokens ?? 0,
                    output_tokens: row.outputTokens ?? 0,
                  },
                },
              }),
            ],
          ),
        { discard: true },
      );
    }),
  );
  return dbPath;
});

const makeTranscript = (
  sessionId: string,
  steps: ReadonlyArray<{
    readonly stepId: number;
    readonly timestamp: string;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly cachedTokens?: number;
    readonly model?: string;
  }>,
) => ({
  schema_version: "ATIF-v1.7",
  session_id: sessionId,
  agent: { name: "devin", version: "0.0.0", model_name: "swe-2-high", tool_definitions: [] },
  steps: steps.map((step) => ({
    step_id: step.stepId,
    timestamp: step.timestamp,
    source: "agent",
    ...(step.model === undefined ? {} : { model_name: step.model }),
    metrics: {
      prompt_tokens: step.promptTokens,
      completion_tokens: step.completionTokens,
      cached_tokens: step.cachedTokens ?? 0,
    },
  })),
});

const scanTotalTokens = (
  scans: ReadonlyArray<{
    readonly files:
      | readonly {
          readonly records: readonly { readonly totals: Parameters<typeof totalTokens>[0] }[];
        }[]
      | null;
  }>,
) =>
  scans
    .flatMap((scan) => scan.files ?? [])
    .flatMap((file) => file.records)
    .reduce((sum, record) => sum + totalTokens(record.totals), 0);

const layerDevinOrchestration = (read?: DevinOrchestrationUsage["Service"]["read"]) =>
  Layer.succeed(DevinOrchestrationUsage, {
    read: read ?? (() => Effect.succeed({ turns: [], malformed: 0 })),
  });

const provideTest = (read?: DevinOrchestrationUsage["Service"]["read"]) =>
  Effect.provide(Layer.mergeAll(NodeServices.layer, layerDevinOrchestration(read)));

const decodeTurn = Schema.decodeSync(Schema.fromJsonString(OrchestrationV2ProviderTurnJson));
const makeTurn = (overrides: Record<string, unknown> = {}): OrchestrationV2ProviderTurn =>
  decodeTurn(
    JSON.stringify({
      id: "turn:1",
      providerThreadId: "provider-thread:1",
      nodeId: "node:1",
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed",
      startedAt: "2026-10-24T01:48:50.000Z",
      completedAt: "2026-10-24T01:49:10.000Z",
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 120,
        outputTokens: 30,
      },
      ...overrides,
    }),
  );

describe("readDevinUsage", () => {
  it.effect("maps ATIF step metrics to usage records", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
      yield* fileSystem.writeFileString(
        path.join(dir, "session-fixture.json"),
        JSON.stringify(fixtureTranscript, null, 2),
      );
      const result = yield* readDevinUsage(dir, 0);
      expect(result.error).toBe(false);
      expect(result.malformed).toBe(0);
      expect(result.files).toHaveLength(1);
      const records = result.files[0]!.records;
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({
        provider: "devin",
        timestampMs: Date.parse("2026-10-24T01:48:59.811988500+00:00"),
        model: "swe-2-high",
        sessionId: "session-fixture",
        totals: {
          uncachedInputTokens: 17063 - 10048,
          cachedInputTokens: 10048,
          cacheCreationTokens: 0,
          outputTokens: 160,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: "devin:session-fixture:2",
      });
      // A step without model_name falls back to the agent's model.
      expect(records[1]).toMatchObject({
        model: "SWE-2 High",
        dedupeKey: "devin:session-fixture:3",
        totals: {
          uncachedInputTokens: 18000 - 10048,
          cachedInputTokens: 10048,
          cacheCreationTokens: 0,
          outputTokens: 200,
          reasoningTokens: 0,
        },
      });
    }).pipe(provideTest()),
  );

  it.effect("clamps cached subsets and reasoning inside inclusive ATIF totals", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
      yield* fileSystem.writeFileString(
        path.join(dir, "clamped.json"),
        JSON.stringify({
          schema_version: "ATIF-v1.7",
          session_id: "session-clamped",
          agent: { name: "devin", model_name: "SWE-2 High" },
          steps: [
            {
              step_id: 1,
              timestamp: "2026-10-24T01:48:59.000+00:00",
              metrics: {
                prompt_tokens: 100,
                completion_tokens: 10,
                cached_tokens: 150,
                cache_creation_tokens: 40,
                reasoning_tokens: 25,
              },
            },
          ],
        }),
      );
      const result = yield* readDevinUsage(dir, 0);
      expect(result.files[0]!.records[0]!.totals).toEqual({
        uncachedInputTokens: 0,
        cachedInputTokens: 100,
        cacheCreationTokens: 0,
        outputTokens: 10,
        reasoningTokens: 10,
      });
      expect(totalTokens(result.files[0]!.records[0]!.totals)).toBe(110);
    }).pipe(provideTest()),
  );

  it.effect("drops out-of-window records and skips files older than the window", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
      const filePath = path.join(dir, "session-fixture.json");
      yield* fileSystem.writeFileString(filePath, JSON.stringify(fixtureTranscript));
      const step3Ms = Date.parse("2026-10-24T01:49:10.000+00:00");
      const windowed = yield* readDevinUsage(dir, step3Ms);
      expect(windowed.files[0]!.records.map((record) => record.dedupeKey)).toEqual([
        "devin:session-fixture:3",
      ]);
      yield* fileSystem.utimes(filePath, 0, 1000);
      const stale = yield* readDevinUsage(dir, Date.parse("2026-10-24T00:00:00.000+00:00"));
      expect(stale.missing).toBe(false);
      expect(stale.files).toHaveLength(0);
    }).pipe(provideTest()),
  );

  it.effect("reuses parsed transcripts until size or mtime changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
      const filePath = path.join(dir, "session-fixture.json");
      yield* fileSystem.writeFileString(filePath, JSON.stringify(fixtureTranscript));
      const reads: string[] = [];
      const counting = {
        ...fileSystem,
        readFileString: (
          file: string,
          options?: Parameters<typeof fileSystem.readFileString>[1],
        ) => {
          reads.push(file);
          return fileSystem.readFileString(file, options);
        },
      };
      const read = () =>
        readDevinUsage(dir, 0).pipe(Effect.provideService(FileSystem.FileSystem, counting));
      expect((yield* read()).files[0]!.records).toHaveLength(2);
      expect((yield* read()).files[0]!.records).toHaveLength(2);
      expect(reads).toHaveLength(1);
      // A changed mtime reparses even when the size is unchanged.
      const future = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 60;
      yield* fileSystem.utimes(filePath, future, future);
      expect((yield* read()).files[0]!.records).toHaveLength(2);
      expect(reads).toHaveLength(2);
      // A grown transcript reparses and emits its new steps.
      const grown = {
        ...fixtureTranscript,
        steps: [
          ...fixtureTranscript.steps,
          {
            step_id: 5,
            timestamp: "2026-10-24T01:49:30.000+00:00",
            metrics: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 0 },
          },
        ],
      };
      yield* fileSystem.writeFileString(filePath, JSON.stringify(grown));
      expect((yield* read()).files[0]!.records).toHaveLength(3);
      expect(reads).toHaveLength(3);
    }).pipe(provideTest()),
  );
});

describe("devinUsageReader.scan", () => {
  it.effect("skips malformed transcripts and reports the source partial", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "devin-usage-test-",
      });
      const transcripts = yield* writeTranscriptsDir(configDir);
      yield* fileSystem.writeFileString(
        path.join(transcripts, "good.json"),
        JSON.stringify(fixtureTranscript),
      );
      yield* fileSystem.writeFileString(path.join(transcripts, "broken.json"), "{ not json");
      yield* fileSystem.writeFileString(
        path.join(transcripts, "not-a-transcript.json"),
        JSON.stringify({ hello: "world" }),
      );
      const scans = yield* scanWith([makeInstance("devin", { DEVIN_CONFIG_DIR: configDir }, true)]);
      expect(scans).toHaveLength(1);
      const scan = scans[0]!;
      expect(scan.status).toBe("partial");
      expect(scan.message).toBe("Some Devin transcripts could not be read.");
      const good = scan.files?.filter((file) => file.path === path.join(transcripts, "good.json"));
      expect(good?.[0]?.records).toHaveLength(2);
    }).pipe(provideTest()),
  );

  it.effect("scans devin instances plus the unconfigured default, skipping other agents", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
      const devinDir = yield* writeTranscriptsDir(path.join(root, "devin-config"));
      const kimiDir = yield* writeTranscriptsDir(path.join(root, "kimi-config"));
      yield* fileSystem.writeFileString(
        path.join(devinDir, "good.json"),
        JSON.stringify(fixtureTranscript),
      );
      yield* fileSystem.writeFileString(
        path.join(kimiDir, "kimi.json"),
        JSON.stringify({
          ...fixtureTranscript,
          session_id: "session-kimi",
        }),
      );
      const scans = yield* scanWith([
        makeInstance("kimi", { DEVIN_CONFIG_DIR: path.join(root, "kimi-config") }, true),
        makeInstance("devin", { DEVIN_CONFIG_DIR: path.join(root, "devin-config") }, true),
        // The synthetic default instance resolves a transcript dir even with no
        // Devin instance configured; here it points at a dir that does not exist.
        makeInstance(null, { DEVIN_CONFIG_DIR: path.join(root, "absent-config") }, false),
      ]);
      expect(scans).toHaveLength(2);
      const devin = scans.find((scan) => scan.files !== null && scan.files.length > 0)!;
      expect(devin.status).toBe("ok");
      expect(devin.dir).toContain("devin-config");
      expect(devin.files?.flatMap((file) => file.records).map((r) => r.dedupeKey)).toEqual([
        "devin:session-fixture:2",
        "devin:session-fixture:3",
      ]);
      const missing = scans.find((scan) => scan.files === null)!;
      expect(missing.dir).not.toContain("devin-config");
      expect(scans.some((scan) => scan.dir.startsWith(kimiDir))).toBe(false);
    }).pipe(provideTest()),
  );

  it.effect("ignores configured non-devin instances entirely", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
      const kimiDir = yield* writeTranscriptsDir(path.join(root, "kimi-config"));
      yield* fileSystem.writeFileString(
        path.join(kimiDir, "kimi.json"),
        JSON.stringify(fixtureTranscript),
      );
      const scans = yield* scanWith([
        makeInstance("kimi", { DEVIN_CONFIG_DIR: path.join(root, "kimi-config") }, true),
      ]);
      expect(scans).toEqual([]);
    }).pipe(provideTest()),
  );

  it.effect.runIf(hostPlatform === "win32")(
    "resolves the default transcripts dir from APPDATA",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const appData = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "devin-usage-test-",
        });
        const transcripts = yield* writeTranscriptsDir(path.join(appData, "devin"));
        yield* fileSystem.writeFileString(
          path.join(transcripts, "good.json"),
          JSON.stringify(fixtureTranscript),
        );
        const scans = yield* scanWith([makeInstance(null, { APPDATA: appData }, false)]);
        expect(scans).toHaveLength(1);
        expect(scans[0]!.status).toBe("ok");
        expect(scans[0]!.files?.flatMap((file) => file.records)).toHaveLength(2);
      }).pipe(provideTest()),
  );

  it.effect.runIf(hostPlatform !== "win32")(
    "resolves the default transcripts dir under ~/.config/devin",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
        const transcripts = yield* writeTranscriptsDir(path.join(home, ".config", "devin"));
        yield* fileSystem.writeFileString(
          path.join(transcripts, "good.json"),
          JSON.stringify(fixtureTranscript),
        );
        const scans = yield* scanWith([makeInstance(null, {}, false)]).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        expect(scans).toHaveLength(1);
        expect(scans[0]!.status).toBe("ok");
        expect(scans[0]!.files?.flatMap((file) => file.records)).toHaveLength(2);
      }).pipe(provideTest()),
  );
});

describe("normalizeDevinUsageUpdate", () => {
  it("maps cognition.ai/* _meta counters where inputTokens already includes cached reads", () => {
    expect(
      normalizeDevinUsageUpdate({
        used: 17223,
        _meta: {
          "cognition.ai/inputTokens": 17063,
          "cognition.ai/outputTokens": 160,
          "cognition.ai/cachedReadTokens": 10048,
        },
      }),
    ).toEqual({
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 17063,
      outputTokens: 160,
      cachedInputTokens: 10048,
    });
  });

  it("clamps cached reads to inputTokens, marks interrupted turns partial, and skips empty _meta", () => {
    expect(
      normalizeDevinUsageUpdate(
        {
          used: 110,
          _meta: {
            "cognition.ai/inputTokens": 100,
            "cognition.ai/outputTokens": 10,
            "cognition.ai/cachedReadTokens": 150,
          },
        },
        { hasSubagents: true, terminalStatus: "interrupted" },
      ),
    ).toEqual({
      usageScope: "main_agent",
      usageStatus: "partial",
      hasSubagents: true,
      inputTokens: 100,
      outputTokens: 10,
      cachedInputTokens: 100,
    });

    expect(normalizeDevinUsageUpdate({ used: 2500 })).toEqual({
      usageScope: "main_agent",
      usageStatus: "unavailable",
      hasSubagents: false,
    });

    expect(
      normalizeDevinUsageUpdate({
        used: 0,
        _meta: {
          "cognition.ai/inputTokens": 0,
          "cognition.ai/outputTokens": 0,
          "cognition.ai/cachedReadTokens": 0,
        },
      }),
    ).toEqual({
      usageScope: "main_agent",
      usageStatus: "unavailable",
      hasSubagents: false,
    });
  });
});

describe("isDevinAcpRegistrySettings", () => {
  it("matches the devin registry id and local devin binaries", () => {
    expect(isDevinAcpRegistrySettings(decodeSettings({ agentId: "devin" }))).toBe(true);
    expect(isDevinAcpRegistrySettings(decodeSettings({ agentId: "kimi" }))).toBe(false);
    expect(
      isDevinAcpRegistrySettings(
        decodeSettings({ source: "local", commandPath: "C:\\tools\\devin.exe" }),
      ),
    ).toBe(true);
    expect(
      isDevinAcpRegistrySettings(
        decodeSettings({ source: "local", commandPath: "/usr/local/bin/devin-cli.cmd" }),
      ),
    ).toBe(true);
    expect(
      isDevinAcpRegistrySettings(
        decodeSettings({ source: "local", commandPath: "/usr/local/bin/devinit" }),
      ),
    ).toBe(false);
  });
});

describe("devinRateModel", () => {
  it("strips Devin's effort suffix, normalizes hyphenated GPT versions, and keeps SWE Ultrafast and codex-max distinct", () => {
    expect(devinRateModel("claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
    expect(devinRateModel("claude-opus-4-6-high")).toBe("claude-opus-4-6");
    expect(devinRateModel("gemini-4-neon-high")).toBe("gemini-4-neon");
    expect(devinRateModel("gemini-3.1-pro-preview-medium")).toBe("gemini-3.1-pro-preview");
    expect(devinRateModel("gpt-6-2-astra-medium")).toBe("gpt-6.2-astra");
    expect(devinRateModel("gpt-5-4-xhigh")).toBe("gpt-5.4");
    expect(devinRateModel("gpt-5-1-codex-max")).toBe("gpt-5.1-codex-max");
    expect(devinRateModel("gpt-5-1-codex-max-high")).toBe("gpt-5.1-codex-max");
    expect(devinRateModel("gpt-4-0613")).toBe("gpt-4-0613");
    expect(devinRateModel("swe-2-max")).toBe("swe-2");
    expect(devinRateModel("swe-2-ultrafast")).toBe("swe-2-ultrafast");
    expect(devinRateModel("swe-2-ultrafast-high")).toBe("swe-2-ultrafast");
    expect(devinRateModel("devin-default")).toBe("devin-default");
  });
});

describe("devinOrchestrationUsageRecord", () => {
  it("maps settled turnTokenUsage onto a Devin usage record", () => {
    expect(
      devinOrchestrationUsageRecord(
        "session-egress",
        makeTurn({
          model: "swe-2-high",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 17063,
            outputTokens: 160,
            cachedInputTokens: 10048,
            models: ["swe-2-high"],
            cost: { amount: 1.25, currency: "USD" },
          },
        }),
      ),
    ).toMatchObject({
      provider: "devin",
      timestampMs: Date.parse("2026-10-24T01:49:10.000Z"),
      model: "swe-2-high",
      rateModel: "swe-2",
      sessionId: "session-egress",
      totals: {
        uncachedInputTokens: 17063 - 10048,
        cachedInputTokens: 10048,
        cacheCreationTokens: 0,
        outputTokens: 160,
        reasoningTokens: 0,
      },
      reportedCostUsd: 1.25,
      speed: "standard",
      dedupeKey: "devin:orchestration:turn:1",
    });
  });

  it("falls back to tokenUsage when billing usage is unavailable and skips non-usage turns", () => {
    expect(
      devinOrchestrationUsageRecord(
        "session-egress",
        makeTurn({
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: false,
          },
          tokenUsage: {
            usedTokens: 550,
            inputTokens: 500,
            outputTokens: 50,
            cachedInputTokens: 200,
            updatedAt: "2026-10-24T01:49:10.000Z",
          },
        }),
      ),
    ).toMatchObject({
      totals: {
        uncachedInputTokens: 300,
        cachedInputTokens: 200,
        cacheCreationTokens: 0,
        outputTokens: 50,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
    });
    expect(
      devinOrchestrationUsageRecord(
        "session-egress",
        makeTurn({ turnTokenUsage: undefined, tokenUsage: undefined }),
      ),
    ).toBe(null);
    expect(
      devinOrchestrationUsageRecord(
        "session-egress",
        makeTurn({
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 50,
            outputTokens: 10,
            localCommand: true,
          },
        }),
      ),
    ).toBe(null);
  });

  it("uses concrete requestedModel only after reported and ledger models fail, skips generic defaults, clamps subsets, and rejects non-USD or invalid costs", () => {
    expect(
      devinOrchestrationUsageRecord(
        "session-egress",
        makeTurn({
          model: "swe-2-ultrafast",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 3000,
            outputTokens: 410,
            cachedInputTokens: 3050,
            cacheCreationTokens: 80,
            reasoningTokens: 500,
            models: ["claude-opus-4-6-high"],
            cost: { amount: 0, currency: "ACU" },
          },
        }),
        "gpt-6-2-astra-medium",
      ),
    ).toMatchObject({
      model: "swe-2-ultrafast",
      rateModel: "swe-2-ultrafast",
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: 0,
        cachedInputTokens: 3000,
        cacheCreationTokens: 0,
        outputTokens: 410,
        reasoningTokens: 410,
      },
    });

    expect(
      devinOrchestrationUsageRecord(
        "session-egress",
        makeTurn({
          model: "swe-2-high",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 200,
            outputTokens: 40,
            cost: { amount: 0, currency: "USD" },
          },
        }),
      ),
    ).toMatchObject({
      model: "swe-2-high",
      rateModel: "swe-2",
      reportedCostUsd: 0,
    });

    expect(
      devinOrchestrationUsageRecord(
        "session-egress",
        makeTurn({
          model: "swe-2-high",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 200,
            outputTokens: 40,
          },
        }),
      ),
    ).toMatchObject({
      model: "swe-2-high",
      rateModel: "swe-2",
      reportedCostUsd: null,
    });

    expect(
      devinOrchestrationUsageRecord(
        "session-egress",
        makeTurn({
          model: undefined,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 200,
            outputTokens: 40,
            models: ["claude-opus-4-6-high"],
            cost: { amount: -1, currency: "USD" },
          },
        }),
        "gpt-6-2-astra-medium",
      ),
    ).toMatchObject({
      model: "claude-opus-4-6-high",
      rateModel: "claude-opus-4-6",
      reportedCostUsd: null,
    });

    expect(
      devinOrchestrationUsageRecord(
        "session-egress",
        makeTurn({
          model: undefined,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: false,
            cost: { amount: 5, currency: "USD" },
          },
          tokenUsage: {
            usedTokens: 500,
            inputTokens: 100,
            outputTokens: 20,
            cachedInputTokens: 150,
            reasoningOutputTokens: 40,
            updatedAt: "2026-10-24T01:49:10.000Z",
          },
        }),
        "gpt-6-2-astra-medium",
      ),
    ).toMatchObject({
      model: "gpt-6-2-astra-medium",
      rateModel: "gpt-6.2-astra",
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: 0,
        cachedInputTokens: 100,
        cacheCreationTokens: 0,
        outputTokens: 20,
        reasoningTokens: 20,
      },
    });

    for (const generic of ["devin-default", "default", "auto", "adaptive", "devin", "  "]) {
      expect(
        devinOrchestrationUsageRecord("session-egress", makeTurn({ model: undefined }), generic),
      ).toMatchObject({
        model: "devin",
        rateModel: "devin",
        reportedCostUsd: null,
      });
    }
  });
});

describe("devinUsageReader.scan orchestration fallback", () => {
  it.effect("counts persisted turns for sessions no ATIF transcript covers", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "devin-usage-test-",
      });
      const transcripts = yield* writeTranscriptsDir(configDir);
      yield* fileSystem.writeFileString(
        path.join(transcripts, "good.json"),
        JSON.stringify(fixtureTranscript),
      );
      const scans = yield* scanWith([makeInstance("devin", { DEVIN_CONFIG_DIR: configDir }, true)]);
      const orchestration = scans.find((scan) => scan.dir === "orchestration:devin")!;
      // The ATIF transcript owns session-fixture; only the uncovered sessions emit records.
      expect(orchestration.files?.flatMap((file) => file.records)).toEqual([
        expect.objectContaining({
          sessionId: "session-egress",
          dedupeKey: "devin:orchestration:turn:2",
        }),
        expect.objectContaining({
          sessionId: "session-egress-2",
          dedupeKey: "devin:orchestration:turn:3",
        }),
      ]);
    }).pipe(
      provideTest(() =>
        Effect.succeed({
          malformed: 0,
          turns: [
            { sessionId: "session-fixture", turn: makeTurn({ id: "turn:1" }) },
            { sessionId: "session-egress", turn: makeTurn({ id: "turn:2" }) },
            { sessionId: "session-egress-2", turn: makeTurn({ id: "turn:3" }) },
          ],
        }),
      ),
    ),
  );

  it.effect(
    "passes configured Devin instance ids and non-Devin exclusions to the orchestration read",
    () =>
      Effect.gen(function* () {
        let capturedIds: readonly string[] = [];
        let capturedExcluded: readonly string[] | undefined;
        const scans = yield* scanWith([
          makeInstance("devin", { DEVIN_CONFIG_DIR: "/missing" }, true),
          {
            instanceId: ProviderInstanceId.make("acpRegistry_devin_2"),
            config: decodeSettings({ agentId: "kimi" }),
            environment: { DEVIN_CONFIG_DIR: "/missing-kimi" },
            configured: true,
          },
          {
            instanceId: ProviderInstanceId.make("acpRegistry_devin_local_k"),
            config: decodeSettings({ source: "local", commandPath: "/usr/bin/kimi" }),
            environment: { DEVIN_CONFIG_DIR: "/missing-local-kimi" },
            configured: true,
          },
          {
            instanceId: ProviderInstanceId.make("acpRegistry_devin_unknown"),
            config: undefined,
            environment: { DEVIN_CONFIG_DIR: "/missing-unknown" },
            configured: true,
          },
          {
            instanceId: ProviderInstanceId.make("acpRegistry_local_devin"),
            config: decodeSettings({ source: "local", commandPath: "/usr/local/bin/devin-cli" }),
            environment: { DEVIN_CONFIG_DIR: "/missing-local-devin" },
            configured: true,
          },
        ]).pipe(
          provideTest(({ instanceIds, excludedInstanceIds }) => {
            capturedIds = instanceIds;
            capturedExcluded = excludedInstanceIds;
            return Effect.succeed({ turns: [], malformed: 0 });
          }),
        );
        expect(capturedIds).toEqual(["acpRegistry_devin", "acpRegistry_local_devin"]);
        expect(capturedExcluded).toEqual(["acpRegistry_devin_2", "acpRegistry_devin_local_k"]);
        expect(scans.some((scan) => scan.dir === "orchestration:devin")).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports the source partial when persisted usage cannot be read", () =>
    Effect.gen(function* () {
      const scans = yield* scanWith([
        makeInstance("devin", { DEVIN_CONFIG_DIR: "/missing" }, true),
      ]);
      const orchestration = scans.find((scan) => scan.dir === "orchestration:devin")!;
      expect(orchestration.status).toBe("partial");
      expect(orchestration.message).toBe("Persisted Devin orchestration usage could not be read.");
    }).pipe(
      provideTest(() => Effect.fail(new DevinOrchestrationUsageReadError({ cause: "boom" }))),
    ),
  );

  it.effect(
    "reads DB-only roots with disjoint totals, exact model ids, and normalized rateModel",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-db-only-" });
        const dbPath = yield* writeSessionDb(configDir, [
          {
            sessionId: "sess-db-1",
            requestId: "req-1",
            createdAt: "2026-12-10T12:00:00.000Z",
            model: "gpt-6-2-astra-medium",
            inputTokens: 100,
            cacheReadTokens: 250,
            cacheCreationTokens: 30,
            outputTokens: 40,
          },
          {
            sessionId: "sess-db-1",
            requestId: "req-2",
            createdAt: "2026-12-10T12:05:00.000Z",
            model: "swe-2-ultrafast",
            inputTokens: 50,
            outputTokens: 25,
          },
        ]);
        const scans = yield* scanWith([
          makeInstance("devin", { DEVIN_CONFIG_DIR: configDir }, true),
        ]);
        expect(scans).toHaveLength(1);
        const scan = scans[0]!;
        expect(scan.status).toBe("ok");
        expect(scan.volumeId).toBeUndefined();
        expect(scan.files).toHaveLength(1);
        expect(scan.files![0]!.path).toBe(
          yield* fileSystem.realPath(dbPath).pipe(Effect.orElseSucceed(() => dbPath)),
        );
        expect(scan.files![0]!.records).toEqual([
          expect.objectContaining({
            model: "gpt-6-2-astra-medium",
            rateModel: "gpt-6.2-astra",
            reportedCostUsd: null,
            totals: {
              uncachedInputTokens: 100,
              cachedInputTokens: 250,
              cacheCreationTokens: 30,
              outputTokens: 40,
              reasoningTokens: 0,
            },
          }),
          expect.objectContaining({
            model: "swe-2-ultrafast",
            rateModel: "swe-2-ultrafast",
            reportedCostUsd: null,
            totals: {
              uncachedInputTokens: 50,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 25,
              reasoningTokens: 0,
            },
          }),
        ]);
      }).pipe(provideTest()),
  );

  it.effect(
    "merges DB, ATIF, and EC turns across roots, directory aliases, and narrower/wider windows without double-counting",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-cross-root-" });
        const dirA = path.join(root, "instance-a");
        const dirB = path.join(root, "instance-b");
        const transcriptsA = yield* writeTranscriptsDir(dirA);
        const dec6 = "2026-12-06T12:00:00.000Z";
        const dec7Ms = Date.parse("2026-12-07T00:00:00.000Z");
        const dec10 = "2026-12-10T12:00:00.000Z";

        for (const sessionId of ["sess-original", "sess-copied", "sess-unrelated"]) {
          yield* fileSystem.writeFileString(
            path.join(transcriptsA, `${sessionId}.json`),
            JSON.stringify(
              makeTranscript(sessionId, [
                { stepId: 1, timestamp: dec10, promptTokens: 400, completionTokens: 50 },
              ]),
            ),
          );
        }

        yield* writeSessionDb(dirB, [
          {
            sessionId: "sess-original",
            requestId: "req-shared",
            createdAt: dec6,
            model: "gpt-6-2-astra-medium",
            inputTokens: 80,
            outputTokens: 20,
          },
          {
            sessionId: "sess-copied",
            requestId: "req-shared",
            createdAt: dec10,
            model: "gpt-6-2-astra-medium",
            inputTokens: 80,
            outputTokens: 20,
          },
        ]);

        const dirBAlias = path.join(root, "instance-b-alias");
        yield* createDirectoryLink(dirB, dirBAlias);

        const instances = [
          makeInstance("devin", { DEVIN_CONFIG_DIR: dirA }, true),
          makeInstance("devin", { DEVIN_CONFIG_DIR: dirB }, true),
          makeInstance("devin", { DEVIN_CONFIG_DIR: dirBAlias }, true),
        ];

        const full1 = yield* scanWith(instances, 0);
        const narrow = yield* scanWith(instances, dec7Ms);
        const full2 = yield* scanWith(instances, 0);

        // Two canonical disk roots (A and B; dirBAlias resolves to B via realPath) plus orchestration:devin.
        expect(full1).toHaveLength(3);
        expect(scanTotalTokens(full1)).toBe(1650);
        expect(scanTotalTokens(narrow)).toBe(1550);
        expect(scanTotalTokens(full2)).toBe(1650);

        const ecRecord = full1
          .find((scan) => scan.dir === "orchestration:devin")
          ?.files?.flatMap((file) => file.records)[0];
        expect(ecRecord).toMatchObject({
          sessionId: "sess-ec-only",
          model: "gpt-6-2-astra-medium",
          rateModel: "gpt-6.2-astra",
        });
      }).pipe(
        provideTest(({ windowStartMs }) =>
          Effect.succeed({
            malformed: 0,
            turns: ["sess-original", "sess-copied", "sess-unrelated", "sess-ec-only"]
              .map((sessionId, index) => ({
                sessionId,
                requestedModel: "gpt-6-2-astra-medium",
                turn: makeTurn({
                  id: `turn:${index + 1}`,
                  model: undefined,
                  startedAt: "2026-12-10T11:59:00.000Z",
                  completedAt: "2026-12-10T12:00:00.000Z",
                  turnTokenUsage: {
                    usageScope: "main_agent",
                    usageStatus: "complete",
                    hasSubagents: false,
                    inputTokens: 1000,
                    outputTokens: 100,
                  },
                }),
              }))
              .filter(({ turn }) => {
                const ts = turn.completedAt ?? turn.startedAt;
                return ts !== null && DateTime.toEpochMillis(ts) >= windowStartMs;
              }),
          }),
        ),
      ),
  );

  it.effect(
    "picks the earliest canonical native request across databases before window filtering regardless of root order",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-multi-db-" });
        const dirOrig = path.join(root, "db-orig");
        const dirCopy = path.join(root, "db-copy");
        const dec6 = "2026-12-06T12:00:00.000Z";
        const dec8Ms = Date.parse("2026-12-08T00:00:00.000Z");
        const dec10 = "2026-12-10T12:00:00.000Z";

        yield* writeSessionDb(dirOrig, [
          {
            sessionId: "sess-orig",
            requestId: "shared",
            messageId: "shared-message",
            createdAt: dec6,
            omitMetadataCreatedAt: true,
            inputTokens: 80,
            outputTokens: 20,
          },
          {
            sessionId: "sess-orig",
            requestId: "tied",
            createdAt: dec10,
            inputTokens: 20,
            outputTokens: 5,
          },
        ]);
        yield* writeSessionDb(dirCopy, [
          {
            sessionId: "sess-copy",
            requestId: "shared",
            messageId: "shared-message",
            createdAt: dec10,
            omitMetadataCreatedAt: true,
            inputTokens: 80,
            outputTokens: 20,
          },
          {
            sessionId: "sess-copy",
            requestId: "tied",
            createdAt: dec10,
            inputTokens: 20,
            outputTokens: 5,
          },
          {
            sessionId: "sess-copy",
            requestId: "copy-only",
            createdAt: dec10,
            inputTokens: 30,
            outputTokens: 10,
          },
        ]);

        const origFirst = [
          makeInstance("devin", { DEVIN_CONFIG_DIR: dirOrig }, true),
          makeInstance("devin", { DEVIN_CONFIG_DIR: dirCopy }, true),
        ];
        const copyFirst = [origFirst[1]!, origFirst[0]!];
        const summarize = (scans: Effect.Success<ReturnType<typeof scanWith>>) =>
          scans
            .flatMap((scan) => scan.files?.flatMap((file) => file.records) ?? [])
            .map((record) => ({
              dedupeKey: record.dedupeKey,
              sessionId: record.sessionId,
              timestampMs: record.timestampMs,
              tokens: totalTokens(record.totals),
            }))
            .toSorted((left, right) => (left.dedupeKey ?? "").localeCompare(right.dedupeKey ?? ""));

        const fullForward = yield* scanWith(origFirst, 0);
        const narrowForward = yield* scanWith(origFirst, dec8Ms);
        const fullReverse = yield* scanWith(copyFirst, 0);
        const narrowReverse = yield* scanWith(copyFirst, dec8Ms);

        const expectedFull = [
          {
            dedupeKey: "devin:request:copy-only",
            sessionId: "sess-copy",
            timestampMs: Date.parse(dec10),
            tokens: 40,
          },
          {
            dedupeKey: "devin:request:shared",
            sessionId: "sess-orig",
            timestampMs: Date.parse(dec6),
            tokens: 100,
          },
          {
            dedupeKey: "devin:request:tied",
            sessionId: "sess-copy",
            timestampMs: Date.parse(dec10),
            tokens: 25,
          },
        ];
        const expectedNarrow = expectedFull.filter((row) => row.timestampMs >= dec8Ms);

        expect(summarize(fullForward)).toEqual(expectedFull);
        expect(summarize(fullReverse)).toEqual(expectedFull);
        expect(summarize(narrowForward)).toEqual(expectedNarrow);
        expect(summarize(narrowReverse)).toEqual(expectedNarrow);
      }).pipe(
        provideTest(() =>
          Effect.succeed({
            malformed: 0,
            turns: ["sess-orig", "sess-copy"].map((sessionId, index) => ({
              sessionId,
              turn: makeTurn({
                id: `turn-multi-db:${index + 1}`,
                startedAt: "2026-12-10T11:59:00.000Z",
                completedAt: "2026-12-10T12:00:00.000Z",
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "complete",
                  hasSubagents: false,
                  inputTokens: 1000,
                  outputTokens: 100,
                },
              }),
            })),
          }),
        ),
      ),
  );

  it.effect(
    "does not suppress EC turns with empty, zero, or invalid ATIF on cold or warm scans and switches once ATIF becomes usable",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "devin-empty-atif-",
        });
        const transcripts = yield* writeTranscriptsDir(configDir);
        const emptyPath = path.join(transcripts, "sess-empty.json");
        yield* fileSystem.writeFileString(
          emptyPath,
          JSON.stringify(makeTranscript("sess-empty", [])),
        );
        yield* fileSystem.writeFileString(
          path.join(transcripts, "sess-zero.json"),
          JSON.stringify(
            makeTranscript("sess-zero", [
              {
                stepId: 1,
                timestamp: "2026-12-10T12:00:00.000Z",
                promptTokens: 0,
                completionTokens: 0,
              },
            ]),
          ),
        );
        yield* fileSystem.writeFileString(path.join(transcripts, "sess-invalid.json"), "{broken");
        // Pre-window ATIF with older mtime still owns its session on cold and warm narrow scans.
        const preWindowPath = path.join(transcripts, "sess-prewindow.json");
        yield* fileSystem.writeFileString(
          preWindowPath,
          JSON.stringify(
            makeTranscript("sess-prewindow", [
              {
                stepId: 1,
                timestamp: "2026-12-06T12:00:00.000Z",
                promptTokens: 500,
                completionTokens: 50,
              },
            ]),
          ),
        );
        const dec6Sec = Math.floor(Date.parse("2026-12-06T12:00:00.000Z") / 1000);
        yield* fileSystem.utimes(preWindowPath, dec6Sec, dec6Sec);

        const instances = [makeInstance("devin", { DEVIN_CONFIG_DIR: configDir }, true)];
        const dec7Ms = Date.parse("2026-12-07T00:00:00.000Z");

        const cold = yield* scanWith(instances, dec7Ms);
        const warm = yield* scanWith(instances, dec7Ms);
        // sess-empty, sess-zero, sess-invalid fall through to EC (3 * 1100); sess-prewindow stays owned by ATIF.
        expect(scanTotalTokens(cold)).toBe(3300);
        expect(scanTotalTokens(warm)).toBe(3300);

        // Once sess-empty gains positive ATIF usage, ATIF takes ownership and EC no longer counts it.
        yield* fileSystem.writeFileString(
          emptyPath,
          JSON.stringify(
            makeTranscript("sess-empty", [
              {
                stepId: 1,
                timestamp: "2026-12-10T12:05:00.000Z",
                promptTokens: 400,
                completionTokens: 50,
              },
            ]),
          ),
        );
        const afterGrowth = yield* scanWith(instances, dec7Ms);
        expect(scanTotalTokens(afterGrowth)).toBe(450 + 2200);
      }).pipe(
        provideTest(() =>
          Effect.succeed({
            malformed: 0,
            turns: ["sess-empty", "sess-zero", "sess-invalid", "sess-prewindow"].map(
              (sessionId, index) => ({
                sessionId,
                turn: makeTurn({
                  id: `turn:${index + 1}`,
                  startedAt: "2026-12-10T11:59:00.000Z",
                  completedAt: "2026-12-10T12:00:00.000Z",
                  turnTokenUsage: {
                    usageScope: "main_agent",
                    usageStatus: "complete",
                    hasSubagents: false,
                    inputTokens: 1000,
                    outputTokens: 100,
                  },
                }),
              }),
            ),
          }),
        ),
      ),
  );

  it.effect(
    "isolates a corrupt sessions.db as partial while falling back to ATIF and EC turns",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "devin-corrupt-db-",
        });
        const transcripts = yield* writeTranscriptsDir(configDir);
        yield* fileSystem.writeFileString(
          path.join(configDir, "cli", "sessions.db"),
          "not a sqlite database",
        );
        yield* fileSystem.writeFileString(
          path.join(transcripts, "sess-atif.json"),
          JSON.stringify(
            makeTranscript("sess-atif", [
              {
                stepId: 1,
                timestamp: "2026-12-10T12:00:00.000Z",
                promptTokens: 300,
                completionTokens: 50,
              },
            ]),
          ),
        );
        const scans = yield* scanWith([
          makeInstance("devin", { DEVIN_CONFIG_DIR: configDir }, true),
        ]);
        const diskScan = scans.find((scan) => scan.dir !== "orchestration:devin")!;
        expect(diskScan.status).toBe("partial");
        expect(scanTotalTokens(scans)).toBe(350 + 150);
      }).pipe(
        provideTest(() =>
          Effect.succeed({
            malformed: 0,
            turns: [
              { sessionId: "sess-atif", turn: makeTurn({ id: "turn:1" }) },
              { sessionId: "sess-ec", turn: makeTurn({ id: "turn:2" }) },
            ],
          }),
        ),
      ),
  );

  it.effect(
    "isolates explicit DEVIN_CONFIG_DIR and discovers POSIX XDG_DATA_HOME without phantom missing scans",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-env-roots-" });
        const home = path.join(root, "home");
        const xdgData = path.join(root, "xdg-data");
        const customConfig = path.join(root, "custom-config");
        yield* writeSessionDb(path.join(xdgData, "devin"), [
          {
            sessionId: "sess-xdg",
            requestId: "req-xdg",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 200,
            outputTokens: 50,
          },
        ]);
        yield* writeSessionDb(path.join(home, ".local", "share", "devin"), [
          {
            sessionId: "sess-local-share",
            requestId: "req-local-share",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 300,
            outputTokens: 50,
          },
        ]);

        // Explicit DEVIN_CONFIG_DIR must not pull in XDG_DATA_HOME or ~/.local/share/devin.
        const isolated = yield* scanWith([
          makeInstance("devin", { DEVIN_CONFIG_DIR: customConfig, XDG_DATA_HOME: xdgData }, true),
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        expect(isolated).toHaveLength(1);
        expect(isolated[0]!.files).toBeNull();
        expect(isolated[0]!.status).toBe("ok");

        // POSIX XDG_DATA_HOME finds cli/sessions.db with no phantom missing scan for ~/.config/devin.
        const xdgScans = yield* scanWith([
          makeInstance(null, { XDG_DATA_HOME: xdgData }, false),
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        expect(xdgScans).toHaveLength(1);
        expect(xdgScans[0]!.status).toBe("ok");
        expect(scanTotalTokens(xdgScans)).toBe(250);

        // POSIX default without XDG_DATA_HOME finds ~/.local/share/devin/cli/sessions.db.
        const localShareScans = yield* scanWith([makeInstance(null, {}, false)]).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        expect(localShareScans).toHaveLength(1);
        expect(localShareScans[0]!.status).toBe("ok");
        expect(scanTotalTokens(localShareScans)).toBe(350);

        // Legacy ~/.config/devin transcripts merge alongside ~/.local/share/devin DB without duplicating DB sessions.
        const legacyTranscripts = yield* writeTranscriptsDir(path.join(home, ".config", "devin"));
        yield* fileSystem.writeFileString(
          path.join(legacyTranscripts, "sess-local-share.json"),
          JSON.stringify(
            makeTranscript("sess-local-share", [
              {
                stepId: 1,
                timestamp: "2026-12-10T12:00:00.000Z",
                promptTokens: 900,
                completionTokens: 100,
              },
            ]),
          ),
        );
        yield* fileSystem.writeFileString(
          path.join(legacyTranscripts, "sess-legacy-only.json"),
          JSON.stringify(
            makeTranscript("sess-legacy-only", [
              {
                stepId: 1,
                timestamp: "2026-12-10T12:00:00.000Z",
                promptTokens: 120,
                completionTokens: 30,
              },
            ]),
          ),
        );
        const dualPosixScans = yield* scanWith([makeInstance(null, {}, false)]).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        expect(dualPosixScans).toHaveLength(2);
        expect(scanTotalTokens(dualPosixScans)).toBe(350 + 150);

        // Windows APPDATA finds APPDATA/devin/cli/sessions.db, while explicit DEVIN_CONFIG_DIR stays isolated.
        const appData = path.join(root, "appdata");
        yield* writeSessionDb(path.join(appData, "devin"), [
          {
            sessionId: "sess-win",
            requestId: "req-win",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 400,
            outputTokens: 60,
          },
        ]);
        const winScans = yield* scanWith([makeInstance(null, { APPDATA: appData }, false)]).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        expect(winScans).toHaveLength(1);
        expect(winScans[0]!.status).toBe("ok");
        expect(scanTotalTokens(winScans)).toBe(460);

        const winIsolated = yield* scanWith([
          makeInstance("devin", { DEVIN_CONFIG_DIR: customConfig, APPDATA: appData }, true),
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        expect(winIsolated).toHaveLength(1);
        expect(winIsolated[0]!.files).toBeNull();
      }).pipe(provideTest()),
  );

  it.effect(
    "aligns per-instance history roots with effective instance homes on Windows and POSIX",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-inst-homes-" });
        const hostHome = path.join(root, "host-home");
        const instHome = path.join(root, "inst-home");
        const instXdg = path.join(root, "inst-xdg");
        const instAppData = path.join(root, "inst-appdata");

        // Windows host & instance native DBs under USERPROFILE/AppData/Roaming, mixed-case AppData, and tilde paths.
        yield* writeSessionDb(path.join(hostHome, "AppData", "Roaming", "devin"), [
          {
            sessionId: "sess-win-host",
            requestId: "req-win-host",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 100,
            outputTokens: 0,
          },
        ]);
        yield* writeSessionDb(path.join(instHome, "AppData", "Roaming", "devin"), [
          {
            sessionId: "sess-win-inst",
            requestId: "req-win-inst",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 200,
            outputTokens: 0,
          },
        ]);
        yield* writeSessionDb(path.join(instAppData, "devin"), [
          {
            sessionId: "sess-win-mixed-appdata",
            requestId: "req-win-mixed-appdata",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 300,
            outputTokens: 0,
          },
        ]);
        yield* writeSessionDb(path.join(instHome, "tilde-roaming", "devin"), [
          {
            sessionId: "sess-win-tilde-appdata",
            requestId: "req-win-tilde-appdata",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 400,
            outputTokens: 0,
          },
        ]);
        yield* writeSessionDb(path.join(instHome, "isolated-devin"), [
          {
            sessionId: "sess-tilde-config",
            requestId: "req-tilde-config",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 500,
            outputTokens: 0,
          },
        ]);

        // Windows USERPROFILE without APPDATA scans both default host and instance homes once each.
        const winProfileScans = yield* scanWith([
          makeInstance(null, {}, false),
          makeInstance("devin", { USERPROFILE: instHome }, true),
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, hostHome),
        );
        expect(scanTotalTokens(winProfileScans)).toBe(100 + 200);

        // Windows HOME fallback (no USERPROFILE/APPDATA), mixed-case AppData, and tilde APPDATA.
        const winFallbackScans = yield* scanWith([
          makeInstance("devin", { HOME: instHome }, true),
          makeInstance("devin", { AppData: instAppData }, true),
          makeInstance("devin", { USERPROFILE: instHome, APPDATA: "~/tilde-roaming" }, true),
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, hostHome),
        );
        expect(scanTotalTokens(winFallbackScans)).toBe(200 + 300 + 400);

        // Tilde DEVIN_CONFIG_DIR expands against effective instance home and stays isolated.
        const tildeConfigScans = yield* scanWith([
          makeInstance(
            "devin",
            { USERPROFILE: instHome, DEVIN_CONFIG_DIR: "~/isolated-devin" },
            true,
          ),
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, hostHome),
        );
        expect(scanTotalTokens(tildeConfigScans)).toBe(500);

        // POSIX host & instance data + legacy roots, absolute XDG, relative XDG fallback, and tilde XDG.
        yield* writeSessionDb(path.join(hostHome, ".local", "share", "devin"), [
          {
            sessionId: "sess-posix-host",
            requestId: "req-posix-host",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 110,
            outputTokens: 0,
          },
        ]);
        const hostLegacyTranscripts = yield* writeTranscriptsDir(
          path.join(hostHome, ".config", "devin"),
        );
        yield* fileSystem.writeFileString(
          path.join(hostLegacyTranscripts, "sess-host-legacy.json"),
          JSON.stringify(
            makeTranscript("sess-host-legacy", [
              {
                stepId: 1,
                timestamp: "2026-12-10T12:00:00.000Z",
                promptTokens: 15,
                completionTokens: 0,
              },
            ]),
          ),
        );
        yield* writeSessionDb(path.join(instHome, ".local", "share", "devin"), [
          {
            sessionId: "sess-posix-inst",
            requestId: "req-posix-inst",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 210,
            outputTokens: 0,
          },
        ]);
        const instLegacyTranscripts = yield* writeTranscriptsDir(
          path.join(instHome, ".config", "devin"),
        );
        yield* fileSystem.writeFileString(
          path.join(instLegacyTranscripts, "sess-inst-legacy.json"),
          JSON.stringify(
            makeTranscript("sess-inst-legacy", [
              {
                stepId: 1,
                timestamp: "2026-12-10T12:00:00.000Z",
                promptTokens: 25,
                completionTokens: 0,
              },
            ]),
          ),
        );
        yield* writeSessionDb(path.join(instXdg, "devin"), [
          {
            sessionId: "sess-posix-xdg",
            requestId: "req-posix-xdg",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 310,
            outputTokens: 0,
          },
        ]);
        yield* writeSessionDb(path.join(instHome, "xdg-tilde", "devin"), [
          {
            sessionId: "sess-posix-tilde-xdg",
            requestId: "req-posix-tilde-xdg",
            createdAt: "2026-12-10T12:00:00.000Z",
            inputTokens: 410,
            outputTokens: 0,
          },
        ]);

        // Linux & darwin with distinct default host and explicit HOME instance count both homes once each.
        for (const platform of ["linux", "darwin"] as const) {
          const dualHomeScans = yield* scanWith([
            makeInstance(null, {}, false),
            makeInstance("devin", { HOME: instHome }, true),
          ]).pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(HostProcess.HomeDirectory, hostHome),
          );
          expect(scanTotalTokens(dualHomeScans)).toBe(110 + 15 + 210 + 25);
        }

        // POSIX XDG_DATA_HOME + HOME reads instance XDG + instance legacy (NOT host legacy).
        const instXdgScans = yield* scanWith([
          makeInstance("devin", { HOME: instHome, XDG_DATA_HOME: instXdg }, true),
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, hostHome),
        );
        expect(scanTotalTokens(instXdgScans)).toBe(310 + 25);

        // Relative XDG falls back to instance ~/.local/share; tilde XDG expands against instance HOME.
        const relXdgScans = yield* scanWith([
          makeInstance("devin", { HOME: instHome, XDG_DATA_HOME: "relative/xdg" }, true),
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, hostHome),
        );
        expect(scanTotalTokens(relXdgScans)).toBe(210 + 25);

        const tildeXdgScans = yield* scanWith([
          makeInstance("devin", { HOME: instHome, XDG_DATA_HOME: "~/xdg-tilde" }, true),
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, hostHome),
        );
        expect(scanTotalTokens(tildeXdgScans)).toBe(410 + 25);

        // POSIX tilde DEVIN_CONFIG_DIR expands against effective HOME and stays isolated.
        const posixTildeConfig = yield* scanWith([
          makeInstance("devin", { HOME: instHome, DEVIN_CONFIG_DIR: "~/isolated-devin" }, true),
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, hostHome),
        );
        expect(scanTotalTokens(posixTildeConfig)).toBe(500);
      }).pipe(provideTest()),
  );

  it.effect(
    "dedupes mixed message-only and explicit request copies across databases before window filtering while keeping distinct placeholder requests",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "devin-multi-db-mixed-",
        });
        const dirOrig = path.join(root, "db-orig");
        const dirCopy = path.join(root, "db-copy");
        const dec6 = "2026-12-06T12:00:00.000Z";
        const dec7 = "2026-12-07T12:00:00.000Z";
        const dec8Ms = Date.parse("2026-12-08T00:00:00.000Z");
        const dec9 = "2026-12-09T12:00:00.000Z";
        const dec10 = "2026-12-10T12:00:00.000Z";
        const dec11 = "2026-12-11T12:00:00.000Z";

        yield* writeSessionDb(dirOrig, [
          {
            sessionId: "sess-orig-msg",
            requestId: null,
            messageId: "msg-cross",
            createdAt: dec6,
            inputTokens: 80,
            outputTokens: 20,
          },
          {
            sessionId: "sess-alias-orig",
            requestId: null,
            messageId: "msg-alias-secondary",
            createdAt: dec6,
            inputTokens: 40,
            outputTokens: 10,
          },
          {
            sessionId: "sess-p1",
            requestId: "req-p1",
            messageId: "msg-placeholder",
            createdAt: dec10,
            inputTokens: 30,
            outputTokens: 5,
          },
          // Local winner msg-disambig-p becomes globally ambiguous via dirCopy; msg-disambig-u still binds req-disambig-r to dec7.
          {
            sessionId: "sess-disambig-p",
            requestId: null,
            messageId: "msg-disambig-p",
            createdAt: dec6,
            inputTokens: 10,
            outputTokens: 5,
          },
          {
            sessionId: "sess-disambig-u",
            requestId: null,
            messageId: "msg-disambig-u",
            createdAt: dec7,
            inputTokens: 10,
            outputTokens: 5,
          },
          {
            sessionId: "sess-disambig-rp",
            requestId: "req-disambig-r",
            messageId: "msg-disambig-p",
            createdAt: dec9,
            inputTokens: 10,
            outputTokens: 5,
          },
          {
            sessionId: "sess-disambig-ru",
            requestId: "req-disambig-r",
            messageId: "msg-disambig-u",
            createdAt: dec10,
            inputTokens: 10,
            outputTokens: 5,
          },
        ]);
        yield* writeSessionDb(dirCopy, [
          {
            sessionId: "sess-copy-req",
            requestId: "req-cross",
            messageId: "msg-cross",
            createdAt: dec10,
            inputTokens: 80,
            outputTokens: 20,
          },
          {
            sessionId: "sess-alias-primary",
            requestId: "req-alias",
            messageId: "msg-alias-primary",
            createdAt: dec9,
            inputTokens: 40,
            outputTokens: 10,
          },
          {
            sessionId: "sess-alias-copy",
            requestId: "req-alias",
            messageId: "msg-alias-secondary",
            createdAt: dec10,
            inputTokens: 40,
            outputTokens: 10,
          },
          {
            sessionId: "sess-p2",
            requestId: "req-p2",
            messageId: "msg-placeholder",
            createdAt: dec10,
            inputTokens: 25,
            outputTokens: 5,
          },
          {
            sessionId: "sess-p-msg-only",
            requestId: null,
            messageId: "msg-placeholder",
            createdAt: dec6,
            inputTokens: 25,
            outputTokens: 5,
          },
          {
            sessionId: "sess-disambig-sp",
            requestId: "req-disambig-s",
            messageId: "msg-disambig-p",
            createdAt: dec11,
            inputTokens: 10,
            outputTokens: 5,
          },
        ]);

        const origFirst = [
          makeInstance("devin", { DEVIN_CONFIG_DIR: dirOrig }, true),
          makeInstance("devin", { DEVIN_CONFIG_DIR: dirCopy }, true),
        ];
        const copyFirst = [origFirst[1]!, origFirst[0]!];
        const summarize = (scans: Effect.Success<ReturnType<typeof scanWith>>) =>
          scans
            .flatMap((scan) => scan.files?.flatMap((file) => file.records) ?? [])
            .map((record) => ({
              sessionId: record.sessionId,
              timestampMs: record.timestampMs,
              tokens: totalTokens(record.totals),
            }))
            .toSorted((left, right) => left.sessionId.localeCompare(right.sessionId));

        const fullForward = yield* scanWith(origFirst, 0);
        const fullReverse = yield* scanWith(copyFirst, 0);
        const narrowForward = yield* scanWith(origFirst, dec8Ms);
        const narrowReverse = yield* scanWith(copyFirst, dec8Ms);

        const expectedFull = [
          { sessionId: "sess-alias-orig", timestampMs: Date.parse(dec6), tokens: 50 },
          { sessionId: "sess-disambig-sp", timestampMs: Date.parse(dec11), tokens: 15 },
          { sessionId: "sess-disambig-u", timestampMs: Date.parse(dec7), tokens: 15 },
          { sessionId: "sess-orig-msg", timestampMs: Date.parse(dec6), tokens: 100 },
          { sessionId: "sess-p1", timestampMs: Date.parse(dec10), tokens: 35 },
          { sessionId: "sess-p2", timestampMs: Date.parse(dec10), tokens: 30 },
        ];
        const expectedNarrow = expectedFull.filter((row) => row.timestampMs >= dec8Ms);

        expect(summarize(fullForward)).toEqual(expectedFull);
        expect(summarize(fullReverse)).toEqual(expectedFull);
        expect(summarize(narrowForward)).toEqual(expectedNarrow);
        expect(summarize(narrowReverse)).toEqual(expectedNarrow);
      }).pipe(
        provideTest(() =>
          Effect.succeed({
            malformed: 0,
            turns: [
              "sess-orig-msg",
              "sess-copy-req",
              "sess-alias-orig",
              "sess-alias-primary",
              "sess-alias-copy",
              "sess-p1",
              "sess-p2",
              "sess-p-msg-only",
              "sess-disambig-p",
              "sess-disambig-u",
              "sess-disambig-rp",
              "sess-disambig-ru",
              "sess-disambig-sp",
            ].map((sessionId, index) => ({
              sessionId,
              turn: makeTurn({
                id: `turn-mixed-cross:${index + 1}`,
                startedAt: "2026-12-10T11:59:00.000Z",
                completedAt: "2026-12-10T12:00:00.000Z",
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "complete",
                  hasSubagents: false,
                  inputTokens: 1000,
                  outputTokens: 100,
                },
              }),
            })),
          }),
        ),
      ),
  );
});
