import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@egresscode/contracts";
import type { ProviderUsageInstance } from "@egresscode/provider-core/server/usage";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { AcpRegistrySettings } from "../settings.ts";
import { devinUsageReader, normalizeDevinUsageUpdate, readDevinUsage } from "./devinUsage.ts";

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
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("clamps uncached input at zero when cached tokens exceed the prompt", () =>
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
              metrics: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 150 },
            },
          ],
        }),
      );
      const result = yield* readDevinUsage(dir, 0);
      expect(result.files[0]!.records[0]!.totals).toEqual({
        uncachedInputTokens: 0,
        cachedInputTokens: 150,
        cacheCreationTokens: 0,
        outputTokens: 10,
        reasoningTokens: 0,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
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
    }).pipe(Effect.provide(NodeServices.layer)),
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
    }).pipe(Effect.provide(NodeServices.layer)),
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
    }).pipe(Effect.provide(NodeServices.layer)),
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
    }).pipe(Effect.provide(NodeServices.layer)),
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
    }).pipe(Effect.provide(NodeServices.layer)),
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
      }).pipe(Effect.provide(NodeServices.layer)),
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
      }).pipe(Effect.provide(NodeServices.layer)),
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
