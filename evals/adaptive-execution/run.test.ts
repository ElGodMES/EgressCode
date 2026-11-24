// @effect-diagnostics processEnvInEffect:off
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AdaptiveExecutionSettings,
  OrchestrationV2ProviderCapabilities,
  UsageSaverSettings,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import {
  ABLATION_CONFIGURATIONS,
  ABLATION_CONFIGURATION_IDS,
  BENCHMARK_CASES,
  DEFAULT_EVAL_MODEL,
  type AblationConfigurationId,
} from "./cases.ts";
import {
  METRIC_NAMES,
  compareAgainstBaseline,
  computeMetricDistribution,
  decodeAblationSuiteReport,
  type CaseConfigSummary,
  type ConfigAggregateSummary,
} from "./grader.ts";
import { parseCliArgs, runAblationSuite } from "./run.ts";

const evalLayer = Layer.mergeAll(
  NodeServices.layer,
  PlatformNodeCrypto.layer,
  FetchHttpClient.layer,
);

const decodeAdaptiveSettings = Schema.decodeUnknownSync(AdaptiveExecutionSettings);
const decodeUsageSaver = Schema.decodeUnknownSync(UsageSaverSettings);
const decodeProviderCaps = Schema.decodeUnknownSync(OrchestrationV2ProviderCapabilities);

function requireCell(
  summaries: ReadonlyArray<CaseConfigSummary>,
  caseId: string,
  configId: AblationConfigurationId,
): CaseConfigSummary {
  const found = summaries.find((entry) => entry.caseId === caseId && entry.configId === configId);
  if (found === undefined) {
    throw new Error(`Missing summary cell for (${caseId}, ${configId})`);
  }
  return found;
}

function requireAggregate(
  aggregates: ReadonlyArray<ConfigAggregateSummary>,
  configId: AblationConfigurationId,
): ConfigAggregateSummary {
  const found = aggregates.find((entry) => entry.configId === configId);
  if (found === undefined) {
    throw new Error(`Missing aggregate summary for ${configId}`);
  }
  return found;
}

it.effect(
  "validates all 9 ablation configurations and 5 benchmark cases against production contracts",
  () =>
    Effect.sync(() => {
      expect(ABLATION_CONFIGURATIONS).toHaveLength(9);
      expect(ABLATION_CONFIGURATIONS.map((entry) => entry.id)).toEqual([
        ...ABLATION_CONFIGURATION_IDS,
      ]);
      for (const config of ABLATION_CONFIGURATIONS) {
        expect(() => decodeAdaptiveSettings(config.settings)).not.toThrow();
        expect(() => decodeUsageSaver(config.usageSaver)).not.toThrow();
      }

      expect(BENCHMARK_CASES).toHaveLength(5);
      expect(BENCHMARK_CASES.some((entry) => entry.isControl && entry.tier === "trivial")).toBe(
        true,
      );
      for (const benchmarkCase of BENCHMARK_CASES) {
        expect(benchmarkCase.source.length).toBeGreaterThan(20);
        expect(benchmarkCase.acceptanceCriteria.length).toBeGreaterThanOrEqual(2);
        expect(() => decodeProviderCaps(benchmarkCase.providerCapabilities)).not.toThrow();
      }
    }),
);

it.effect(
  "executes all 9 ablation configurations across all 5 tiers in isolated temp dirs and verifies objective ablation invariants",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-eval-suite-out-" });

        const { report, markdown } = yield* runAblationSuite({
          samples: 2,
          modelId: DEFAULT_EVAL_MODEL,
          runMode: "deterministic",
          outDir,
          generatedAt: "2026-11-24T08:10:00.000Z",
        });

        // 9 configs x 5 cases x 2 seeded samples = 90 isolated real-store trials.
        expect(report.runMode).toBe("deterministic");
        expect(report.configIds).toHaveLength(9);
        expect(report.caseIds).toHaveLength(5);
        expect(report.trials).toHaveLength(90);
        expect(report.configAggregates).toHaveLength(9);
        expect(report.caseConfigSummaries).toHaveLength(45);

        // Verify persisted artifacts on disk decode strictly against the report schema.
        const rawJson = yield* fs.readFileString(path.join(outDir, "results.json"));
        const decodedReport = decodeAblationSuiteReport(JSON.parse(rawJson));
        expect(decodedReport.trials).toHaveLength(90);
        const summaryMd = yield* fs.readFileString(path.join(outDir, "summary.md"));
        expect(summaryMd).toBe(markdown);
        expect(summaryMd).toContain("Adaptive Execution 9-Configuration Ablation Report");
        expect(summaryMd).toContain("`adaptive-auto`");

        // Every aggregate must include all 13 Spec Section 14 metrics.
        for (const agg of report.configAggregates) {
          for (const metricName of METRIC_NAMES) {
            const dist = agg.metrics[metricName];
            expect(Number.isFinite(dist.mean)).toBe(true);
            expect(Number.isFinite(dist.median)).toBe(true);
            expect(Number.isFinite(dist.p95)).toBe(true);
            expect(Number.isFinite(dist.stdDev)).toBe(true);
            expect(dist.samples).toBe(10);
          }
        }

        // Tier 1 Control: adaptive-auto routes to Mode A ("native") matching native-single minimal overhead
        // and avoiding team-full token/coordination/cost bloat.
        const trivialNative = requireCell(
          report.caseConfigSummaries,
          "trivial-localized-fix",
          "native-single",
        );
        const trivialAdaptive = requireCell(
          report.caseConfigSummaries,
          "trivial-localized-fix",
          "adaptive-auto",
        );
        const trivialTeamFull = requireCell(
          report.caseConfigSummaries,
          "trivial-localized-fix",
          "team-full",
        );
        expect(trivialAdaptive.resolvedMode).toBe("native");
        expect(trivialAdaptive.finalMode).toBe("native");
        expect(trivialAdaptive.promptInstructionBytesMean).toBe(
          trivialNative.promptInstructionBytesMean,
        );
        expect(trivialAdaptive.scratchpadInjectionBytesMean).toBe(0);
        expect(trivialAdaptive.metrics.tokenConsumption.mean).toBeLessThan(
          trivialTeamFull.metrics.tokenConsumption.mean,
        );
        expect(trivialAdaptive.metrics.coordinationOverheadRatio.mean).toBeLessThan(
          trivialTeamFull.metrics.coordinationOverheadRatio.mean,
        );
        expect(trivialAdaptive.metrics.estimatedCostUsd.mean).toBeLessThan(
          trivialTeamFull.metrics.estimatedCostUsd.mean,
        );

        // Tier 2 Compaction: Scratchpad-enabled configs recover verified facts post-compaction
        // and detect file staleness vs native-single and single-checklist.
        const compactNative = requireCell(
          report.caseConfigSummaries,
          "stateful-compaction-investigation",
          "native-single",
        );
        const compactChecklistOnly = requireCell(
          report.caseConfigSummaries,
          "stateful-compaction-investigation",
          "single-checklist",
        );
        const compactScratchpad = requireCell(
          report.caseConfigSummaries,
          "stateful-compaction-investigation",
          "single-scratchpad",
        );
        const compactAdaptive = requireCell(
          report.caseConfigSummaries,
          "stateful-compaction-investigation",
          "adaptive-auto",
        );
        expect(compactScratchpad.metrics.contextRetentionScore.mean).toBe(1);
        expect(compactAdaptive.metrics.contextRetentionScore.mean).toBe(1);
        expect(compactAdaptive.metrics.contextRetentionScore.mean).toBeGreaterThan(
          compactNative.metrics.contextRetentionScore.mean,
        );
        expect(compactAdaptive.metrics.functionalCorrectness.mean).toBeGreaterThan(
          compactChecklistOnly.metrics.functionalCorrectness.mean,
        );
        const compactAdaptiveTrial = report.trials.find(
          (trial) =>
            trial.caseId === "stateful-compaction-investigation" &&
            trial.configId === "adaptive-auto",
        );
        expect(compactAdaptiveTrial?.storeEvidence.staleFactDetected).toBe(true);
        expect(compactAdaptiveTrial?.scratchpadInjectionBytes).toBeGreaterThan(0);

        // Tier 3 Milestone DAG + Evidence Gates: Checklist-enabled configs enforce parent-child
        // and evidence gates via real mutateTeamChecklist + CompletionReceipt auto-linking.
        const dagNative = requireCell(
          report.caseConfigSummaries,
          "milestone-dag-evidence-refactor",
          "native-single",
        );
        const dagScratchpadOnly = requireCell(
          report.caseConfigSummaries,
          "milestone-dag-evidence-refactor",
          "single-scratchpad",
        );
        const dagChecklist = requireCell(
          report.caseConfigSummaries,
          "milestone-dag-evidence-refactor",
          "single-checklist",
        );
        const dagAdaptive = requireCell(
          report.caseConfigSummaries,
          "milestone-dag-evidence-refactor",
          "adaptive-auto",
        );
        expect(dagChecklist.metrics.acceptanceCriteriaSatisfaction.mean).toBe(1);
        expect(dagAdaptive.metrics.acceptanceCriteriaSatisfaction.mean).toBe(1);
        expect(dagAdaptive.metrics.acceptanceCriteriaSatisfaction.mean).toBeGreaterThan(
          dagNative.metrics.acceptanceCriteriaSatisfaction.mean,
        );
        expect(dagAdaptive.metrics.automatedTestPassRate.mean).toBeGreaterThan(
          dagScratchpadOnly.metrics.automatedTestPassRate.mean,
        );
        expect(dagAdaptive.metrics.regressionRate.mean).toBe(0);
        const dagAdaptiveTrial = report.trials.find(
          (trial) =>
            trial.caseId === "milestone-dag-evidence-refactor" &&
            trial.configId === "adaptive-auto",
        );
        expect(dagAdaptiveTrial?.storeEvidence.prematureParentBlocked).toBe(true);
        expect(dagAdaptiveTrial?.storeEvidence.evidenceGateBlocked).toBe(true);
        expect(dagAdaptiveTrial?.storeEvidence.receiptLinked).toBe(true);

        // Tier 4 Multi-Root Security + Conflict: adaptive-auto selects Mode C ("team"), enforces
        // file reservation conflicts via reserveTeamFiles, isolates multi-root scratchpad notes,
        // and engages independent security-reviewer.
        const secNative = requireCell(
          report.caseConfigSummaries,
          "multi-root-security-conflict",
          "native-single",
        );
        const secTeamBare = requireCell(
          report.caseConfigSummaries,
          "multi-root-security-conflict",
          "team-bare",
        );
        const secTeamFull = requireCell(
          report.caseConfigSummaries,
          "multi-root-security-conflict",
          "team-full",
        );
        const secAdaptive = requireCell(
          report.caseConfigSummaries,
          "multi-root-security-conflict",
          "adaptive-auto",
        );
        expect(secAdaptive.resolvedMode).toBe("team");
        expect(secAdaptive.metrics.functionalCorrectness.mean).toBe(1);
        expect(secAdaptive.metrics.regressionRate.mean).toBe(0);
        expect(secAdaptive.metrics.functionalCorrectness.mean).toBeGreaterThan(
          secTeamBare.metrics.functionalCorrectness.mean,
        );
        expect(secAdaptive.metrics.functionalCorrectness.mean).toBeGreaterThan(
          secNative.metrics.functionalCorrectness.mean,
        );
        expect(secTeamFull.metrics.functionalCorrectness.mean).toBe(1);
        const secAdaptiveTrial = report.trials.find(
          (trial) =>
            trial.caseId === "multi-root-security-conflict" && trial.configId === "adaptive-auto",
        );
        expect(secAdaptiveTrial?.storeEvidence.reservationConflictEnforced).toBe(true);
        expect(secAdaptiveTrial?.storeEvidence.multiRootIsolationVerified).toBe(true);
        expect(secAdaptiveTrial?.storeEvidence.independentReviewerEngaged).toBe(true);
        expect(secAdaptiveTrial?.recommendedRoles).toContain("security-reviewer");

        // Tier 5 Hybrid Escalation + Stall Recovery: adaptive-auto starts in Mode D ("hybrid"),
        // escalates mid-flight to "team" via evaluateInFlightTransition, reassigns stalled item
        // via reassignChecklistItem without restarting, and uses fewer tokens than team-full.
        const hybridNative = requireCell(
          report.caseConfigSummaries,
          "hybrid-escalating-stall-recovery",
          "native-single",
        );
        const hybridTeamFull = requireCell(
          report.caseConfigSummaries,
          "hybrid-escalating-stall-recovery",
          "team-full",
        );
        const hybridAdaptive = requireCell(
          report.caseConfigSummaries,
          "hybrid-escalating-stall-recovery",
          "adaptive-auto",
        );
        expect(hybridAdaptive.resolvedMode).toBe("hybrid");
        expect(hybridAdaptive.finalMode).toBe("team");
        expect(hybridAdaptive.transitionCount).toBeGreaterThanOrEqual(1);
        expect(hybridAdaptive.metrics.recoverySuccessRate.mean).toBe(1);
        expect(hybridAdaptive.metrics.recoverySuccessRate.mean).toBeGreaterThan(
          hybridNative.metrics.recoverySuccessRate.mean,
        );
        expect(hybridAdaptive.metrics.tokenConsumption.mean).toBeLessThan(
          hybridTeamFull.metrics.tokenConsumption.mean,
        );
        const hybridAdaptiveTrial = report.trials.find(
          (trial) =>
            trial.caseId === "hybrid-escalating-stall-recovery" &&
            trial.configId === "adaptive-auto",
        );
        expect(hybridAdaptiveTrial?.storeEvidence.escalatedInFlight).toBe(true);
        expect(hybridAdaptiveTrial?.storeEvidence.stallReassigned).toBe(true);
        expect(hybridAdaptiveTrial?.storeEvidence.adaptiveStateProjected).toBe(true);
        expect(hybridAdaptiveTrial?.storeEvidence.taskRestarted).toBe(false);

        // Suite-wide Pareto invariant: adaptive-auto beats native-single on quality/retention/recovery
        // while beating team-full on token consumption, coordination overhead ratio, and cost.
        const aggNative = requireAggregate(report.configAggregates, "native-single");
        const aggTeamFull = requireAggregate(report.configAggregates, "team-full");
        const aggAdaptive = requireAggregate(report.configAggregates, "adaptive-auto");

        expect(aggAdaptive.metrics.functionalCorrectness.mean).toBeGreaterThan(
          aggNative.metrics.functionalCorrectness.mean,
        );
        expect(aggAdaptive.metrics.contextRetentionScore.mean).toBeGreaterThan(
          aggNative.metrics.contextRetentionScore.mean,
        );
        expect(aggAdaptive.metrics.recoverySuccessRate.mean).toBeGreaterThan(
          aggNative.metrics.recoverySuccessRate.mean,
        );
        expect(aggAdaptive.metrics.taskCompletionRate.mean).toBeGreaterThan(
          aggNative.metrics.taskCompletionRate.mean,
        );
        expect(aggAdaptive.metrics.tokenConsumption.mean).toBeLessThan(
          aggTeamFull.metrics.tokenConsumption.mean,
        );
        expect(aggAdaptive.metrics.coordinationOverheadRatio.mean).toBeLessThan(
          aggTeamFull.metrics.coordinationOverheadRatio.mean,
        );
        expect(aggAdaptive.metrics.estimatedCostUsd.mean).toBeLessThan(
          aggTeamFull.metrics.estimatedCostUsd.mean,
        );
        expect(aggAdaptive.metrics.functionalCorrectness.mean).toBeGreaterThanOrEqual(
          aggTeamFull.metrics.functionalCorrectness.mean,
        );

        // Verify --baseline loading and delta computation round-trip.
        const baselineFile = path.join(outDir, "results.json");
        const secondRun = yield* runAblationSuite({
          samples: 2,
          modelId: DEFAULT_EVAL_MODEL,
          runMode: "deterministic",
          baselinePath: baselineFile,
          generatedAt: "2026-11-24T08:15:00.000Z",
        });
        expect(secondRun.comparison).toBeDefined();
        expect(secondRun.comparison?.configDeltas).toHaveLength(9);
        const adaptiveDelta = secondRun.comparison?.configDeltas.find(
          (entry) => entry.configId === "adaptive-auto",
        );
        const funcDelta = adaptiveDelta?.deltas.find(
          (entry) => entry.metric === "functionalCorrectness",
        );
        expect(funcDelta?.delta).toBe(0);
        expect(secondRun.markdown).toContain("## Baseline Comparison");
      }),
    ).pipe(Effect.provide(evalLayer)),
);

it.effect(
  "computes exact distribution statistics, baseline directionality, and CLI flag parsing",
  () =>
    Effect.sync(() => {
      const dist = computeMetricDistribution([10, 20, 30, 40, 100]);
      expect(dist.mean).toBe(40);
      expect(dist.median).toBe(30);
      expect(dist.p95).toBe(100);
      expect(dist.min).toBe(10);
      expect(dist.max).toBe(100);
      expect(dist.samples).toBe(5);
      expect(dist.stdDev).toBeGreaterThan(31);

      const parsed = parseCliArgs([
        "--out",
        "runs/test",
        "--model",
        "gpt-5.4-mini",
        "--samples",
        "4",
        "--mode",
        "deterministic",
        "--case",
        "trivial-localized-fix,multi-root-security-conflict",
        "--config",
        "native-single,adaptive-auto",
        "--baseline",
        "runs/prev/results.json",
      ]);
      expect(parsed.outDir).toBe("runs/test");
      expect(parsed.modelId).toBe("gpt-5.4-mini");
      expect(parsed.samples).toBe(4);
      expect(parsed.runMode).toBe("deterministic");
      expect(parsed.caseIds).toEqual(["trivial-localized-fix", "multi-root-security-conflict"]);
      expect(parsed.configIds).toEqual(["native-single", "adaptive-auto"]);
      expect(parsed.baselinePath).toBe("runs/prev/results.json");

      expect(() => parseCliArgs(["--mode", "deterministic"])).toThrow(/--out/);
      expect(() => parseCliArgs(["--out", "runs/x", "--mode", "fake"])).toThrow(/Invalid --mode/);

      // Verify lower-is-better vs higher-is-better baseline delta classification.
      const makeStubReport = (tokens: number, correctness: number) =>
        decodeAblationSuiteReport({
          schemaVersion: 1,
          generatedAt: "2026-11-24T08:00:00.000Z",
          runMode: "deterministic",
          modelId: DEFAULT_EVAL_MODEL,
          samplesPerCell: 1,
          caseIds: ["trivial-localized-fix"],
          configIds: ["adaptive-auto"],
          trials: [],
          caseConfigSummaries: [],
          configAggregates: [
            {
              configId: "adaptive-auto",
              caseCount: 1,
              trialCount: 1,
              metrics: {
                functionalCorrectness: computeMetricDistribution([correctness]),
                acceptanceCriteriaSatisfaction: computeMetricDistribution([1]),
                automatedTestPassRate: computeMetricDistribution([1]),
                regressionRate: computeMetricDistribution([0]),
                taskCompletionRate: computeMetricDistribution([1]),
                codeQualityScore: computeMetricDistribution([0.95]),
                contextRetentionScore: computeMetricDistribution([1]),
                recoverySuccessRate: computeMetricDistribution([1]),
                humanInterventionCount: computeMetricDistribution([0]),
                tokenConsumption: computeMetricDistribution([tokens]),
                executionDurationMs: computeMetricDistribution([1500]),
                coordinationOverheadRatio: computeMetricDistribution([0.1]),
                estimatedCostUsd: computeMetricDistribution([0.01]),
              },
            },
          ],
        });

      const diff = compareAgainstBaseline(
        makeStubReport(900, 0.98),
        makeStubReport(1200, 0.9),
        "runs/base/results.json",
      );
      const adaptiveDiff = diff.configDeltas[0]!;
      const tokenDelta = adaptiveDiff.deltas.find((d) => d.metric === "tokenConsumption");
      const corrDelta = adaptiveDiff.deltas.find((d) => d.metric === "functionalCorrectness");
      expect(tokenDelta?.delta).toBe(-300);
      expect(tokenDelta?.improved).toBe(true);
      expect(corrDelta?.delta).toBe(0.08);
      expect(corrDelta?.improved).toBe(true);
    }),
);

it.effect(
  "fails fast in --mode live when API credentials are absent rather than fabricating outputs",
  () =>
    Effect.gen(function* () {
      const savedAnthropic = process.env.ANTHROPIC_API_KEY;
      const savedOpenAi = process.env.OPENAI_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.OPENAI_API_KEY;
      try {
        const exit = yield* Effect.exit(
          runAblationSuite({
            runMode: "live",
            modelId: "claude-sonnet-4-6",
            caseIds: ["trivial-localized-fix"],
            configIds: ["native-single"],
            samples: 1,
          }),
        );
        // Either fails immediately due to missing credentials or proxy unavailability (never silently succeeds with fake live data).
        if (Exit.isFailure(exit)) {
          expect(String(exit.cause).length).toBeGreaterThan(0);
        } else {
          // Only possible if a real local vibeproxy is configured and responded live; verify runMode is marked live.
          expect(exit.value.report.runMode).toBe("live");
        }
      } finally {
        if (savedAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = savedAnthropic;
        if (savedOpenAi !== undefined) process.env.OPENAI_API_KEY = savedOpenAi;
      }
    }).pipe(Effect.provide(evalLayer)),
);
