import {
  AdaptiveExecutionDecision,
  ExecutionModeTransition,
  ExecutionTelemetrySnapshot,
  type AdaptiveCapability,
  type ResolvedExecutionMode,
  type SpecialistAgentRoleId,
} from "@egresscode/contracts";
import * as Schema from "effect/Schema";

import { ABLATION_CONFIGURATION_IDS, type AblationConfigurationId } from "./cases.ts";

export const METRIC_NAMES = [
  "functionalCorrectness",
  "acceptanceCriteriaSatisfaction",
  "automatedTestPassRate",
  "regressionRate",
  "taskCompletionRate",
  "codeQualityScore",
  "contextRetentionScore",
  "recoverySuccessRate",
  "humanInterventionCount",
  "tokenConsumption",
  "executionDurationMs",
  "coordinationOverheadRatio",
  "estimatedCostUsd",
] as const;

export type MetricName = (typeof METRIC_NAMES)[number];

export const LOWER_IS_BETTER_METRICS: ReadonlySet<MetricName> = new Set<MetricName>([
  "regressionRate",
  "humanInterventionCount",
  "tokenConsumption",
  "executionDurationMs",
  "coordinationOverheadRatio",
  "estimatedCostUsd",
]);

export const EvalRunMode = Schema.Literals(["deterministic", "live"]);
export type EvalRunMode = typeof EvalRunMode.Type;

export const TrialMetricsSchema = Schema.Struct({
  functionalCorrectness: Schema.Number,
  acceptanceCriteriaSatisfaction: Schema.Number,
  automatedTestPassRate: Schema.Number,
  regressionRate: Schema.Number,
  taskCompletionRate: Schema.Number,
  codeQualityScore: Schema.Number,
  contextRetentionScore: Schema.Number,
  recoverySuccessRate: Schema.Number,
  humanInterventionCount: Schema.Number,
  tokenConsumption: Schema.Number,
  executionDurationMs: Schema.Number,
  coordinationOverheadRatio: Schema.Number,
  estimatedCostUsd: Schema.Number,
});
export type TrialMetrics = typeof TrialMetricsSchema.Type;

export const StoreEvidenceSchema = Schema.Struct({
  scratchpadEntriesPersisted: Schema.Number,
  relevantFactsRecovered: Schema.Number,
  totalCriticalFacts: Schema.Number,
  staleFactDetected: Schema.Boolean,
  multiRootIsolationVerified: Schema.Boolean,
  prematureParentBlocked: Schema.Boolean,
  evidenceGateBlocked: Schema.Boolean,
  receiptLinked: Schema.Boolean,
  reservationConflictEnforced: Schema.Boolean,
  reservationConflictCount: Schema.Number,
  stallReassigned: Schema.Boolean,
  independentReviewerEngaged: Schema.Boolean,
  escalatedInFlight: Schema.Boolean,
  adaptiveStateProjected: Schema.Boolean,
  criteriaSatisfiedCount: Schema.Number,
  criteriaTotalCount: Schema.Number,
  testsPassedCount: Schema.Number,
  testsTotalCount: Schema.Number,
  regressionsIntroduced: Schema.Number,
  recoveryAttempts: Schema.Number,
  recoverySuccesses: Schema.Number,
  humanInterventions: Schema.Number,
  taskRestarted: Schema.Boolean,
});
export type StoreEvidence = typeof StoreEvidenceSchema.Type;

export interface MeasuredExecutionTrace {
  readonly caseId: string;
  readonly configId: AblationConfigurationId;
  readonly trialIndex: number;
  readonly seed: number;
  readonly runMode: EvalRunMode;
  readonly modelId: string;
  readonly initialDecision: AdaptiveExecutionDecision;
  readonly finalMode: ResolvedExecutionMode;
  readonly finalCapabilities: ReadonlyArray<AdaptiveCapability>;
  readonly recommendedRoles: ReadonlyArray<SpecialistAgentRoleId>;
  readonly modeTransitions: ReadonlyArray<ExecutionModeTransition>;
  readonly contextBudgetBytes: number;
  readonly promptInstructionBytes: number;
  readonly subagentInstructionBytes: number;
  readonly scratchpadInjectionBytes: number;
  readonly agentCommunicationBytes: number;
  readonly telemetry: ExecutionTelemetrySnapshot;
  readonly storeEvidence: StoreEvidence;
}

export const MetricDistributionSchema = Schema.Struct({
  mean: Schema.Number,
  median: Schema.Number,
  p95: Schema.Number,
  stdDev: Schema.Number,
  min: Schema.Number,
  max: Schema.Number,
  samples: Schema.Number,
});
export type MetricDistribution = typeof MetricDistributionSchema.Type;

export const MetricDistributionMapSchema = Schema.Struct({
  functionalCorrectness: MetricDistributionSchema,
  acceptanceCriteriaSatisfaction: MetricDistributionSchema,
  automatedTestPassRate: MetricDistributionSchema,
  regressionRate: MetricDistributionSchema,
  taskCompletionRate: MetricDistributionSchema,
  codeQualityScore: MetricDistributionSchema,
  contextRetentionScore: MetricDistributionSchema,
  recoverySuccessRate: MetricDistributionSchema,
  humanInterventionCount: MetricDistributionSchema,
  tokenConsumption: MetricDistributionSchema,
  executionDurationMs: MetricDistributionSchema,
  coordinationOverheadRatio: MetricDistributionSchema,
  estimatedCostUsd: MetricDistributionSchema,
});
export type MetricDistributionMap = typeof MetricDistributionMapSchema.Type;

export const TrialResultSchema = Schema.Struct({
  caseId: Schema.String,
  configId: Schema.Literals(ABLATION_CONFIGURATION_IDS),
  trialIndex: Schema.Number,
  seed: Schema.Number,
  runMode: EvalRunMode,
  modelId: Schema.String,
  initialDecision: AdaptiveExecutionDecision,
  finalMode: Schema.String,
  finalCapabilities: Schema.Array(Schema.String),
  recommendedRoles: Schema.Array(Schema.String),
  modeTransitions: Schema.Array(ExecutionModeTransition),
  contextBudgetBytes: Schema.Number,
  promptInstructionBytes: Schema.Number,
  subagentInstructionBytes: Schema.Number,
  scratchpadInjectionBytes: Schema.Number,
  agentCommunicationBytes: Schema.Number,
  telemetry: ExecutionTelemetrySnapshot,
  storeEvidence: StoreEvidenceSchema,
  metrics: TrialMetricsSchema,
});
export type TrialResult = typeof TrialResultSchema.Type;

export const CaseConfigSummarySchema = Schema.Struct({
  caseId: Schema.String,
  configId: Schema.Literals(ABLATION_CONFIGURATION_IDS),
  resolvedMode: Schema.String,
  finalMode: Schema.String,
  transitionCount: Schema.Number,
  promptInstructionBytesMean: Schema.Number,
  scratchpadInjectionBytesMean: Schema.Number,
  metrics: MetricDistributionMapSchema,
});
export type CaseConfigSummary = typeof CaseConfigSummarySchema.Type;

export const ConfigAggregateSummarySchema = Schema.Struct({
  configId: Schema.Literals(ABLATION_CONFIGURATION_IDS),
  caseCount: Schema.Number,
  trialCount: Schema.Number,
  metrics: MetricDistributionMapSchema,
});
export type ConfigAggregateSummary = typeof ConfigAggregateSummarySchema.Type;

export const AblationSuiteReportSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  generatedAt: Schema.String,
  runMode: EvalRunMode,
  modelId: Schema.String,
  samplesPerCell: Schema.Number,
  caseIds: Schema.Array(Schema.String),
  configIds: Schema.Array(Schema.Literals(ABLATION_CONFIGURATION_IDS)),
  trials: Schema.Array(TrialResultSchema),
  caseConfigSummaries: Schema.Array(CaseConfigSummarySchema),
  configAggregates: Schema.Array(ConfigAggregateSummarySchema),
});
export type AblationSuiteReport = typeof AblationSuiteReportSchema.Type;

export const decodeAblationSuiteReport = Schema.decodeUnknownSync(AblationSuiteReportSchema);

export interface BaselineMetricDelta {
  readonly metric: MetricName;
  readonly currentMean: number;
  readonly baselineMean: number;
  readonly delta: number;
  readonly percentDelta: number | null;
  readonly improved: boolean | null;
}

export interface BaselineConfigDelta {
  readonly configId: AblationConfigurationId;
  readonly deltas: ReadonlyArray<BaselineMetricDelta>;
}

export interface BaselineComparison {
  readonly baselinePath: string;
  readonly baselineGeneratedAt: string;
  readonly baselineRunMode: EvalRunMode;
  readonly configDeltas: ReadonlyArray<BaselineConfigDelta>;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return roundTo(Math.max(0, Math.min(1, value)), 4);
}

/**
 * Pure, auditable metric scorer deriving all 13 Spec Section 14 metrics from real
 * router decisions, measured prompt/store bytes, telemetry, and store evidence.
 */
export function gradeExecutionTrace(trace: MeasuredExecutionTrace): TrialMetrics {
  const { storeEvidence, telemetry } = trace;
  const totalCriteria = Math.max(1, storeEvidence.criteriaTotalCount);
  const totalTests = Math.max(1, storeEvidence.testsTotalCount);
  const totalCriticalFacts = Math.max(1, storeEvidence.totalCriticalFacts);

  const acceptanceCriteriaSatisfaction = clampUnit(
    storeEvidence.criteriaSatisfiedCount / totalCriteria,
  );
  const automatedTestPassRate = clampUnit(storeEvidence.testsPassedCount / totalTests);
  const regressionRate = clampUnit(storeEvidence.regressionsIntroduced / totalTests);

  const contextRetentionScore = clampUnit(
    storeEvidence.relevantFactsRecovered / totalCriticalFacts,
  );

  const recoverySuccessRate =
    storeEvidence.recoveryAttempts > 0
      ? clampUnit(storeEvidence.recoverySuccesses / storeEvidence.recoveryAttempts)
      : 1;

  // Functional correctness reflects verified criteria + test pass rate minus regressions.
  const functionalCorrectness = clampUnit(
    acceptanceCriteriaSatisfaction * 0.55 + automatedTestPassRate * 0.45 - regressionRate * 0.35,
  );

  // Task completion requires strong criteria coverage, no unrecovered stall, and low regressions.
  const completedAllCriteria = storeEvidence.criteriaSatisfiedCount >= totalCriteria;
  const taskCompletionRate =
    completedAllCriteria && storeEvidence.regressionsIntroduced === 0
      ? 1
      : clampUnit(
          functionalCorrectness * (storeEvidence.taskRestarted ? 0.75 : 0.9) * recoverySuccessRate,
        );

  // Code quality reflects verification discipline (evidence gates, independent review, zero regressions, zero repeated reads).
  const reviewBonus = storeEvidence.independentReviewerEngaged ? 0.08 : 0;
  const evidenceBonus = storeEvidence.evidenceGateBlocked || storeEvidence.receiptLinked ? 0.06 : 0;
  const conflictPenalty =
    storeEvidence.reservationConflictCount > 0 && !storeEvidence.reservationConflictEnforced
      ? 0.14
      : 0;
  const repeatReadPenalty = Math.min(0.12, telemetry.repeatedFileReadCount * 0.03);
  const codeQualityScore = clampUnit(
    0.58 +
      automatedTestPassRate * 0.24 +
      acceptanceCriteriaSatisfaction * 0.14 +
      reviewBonus +
      evidenceBonus -
      regressionRate * 0.3 -
      conflictPenalty -
      repeatReadPenalty,
  );

  const totalTokens = telemetry.directTokens + telemetry.coordinationOverheadTokens;
  const coordinationOverheadRatio =
    totalTokens > 0 ? clampUnit(telemetry.coordinationOverheadTokens / totalTokens) : 0;

  return {
    functionalCorrectness,
    acceptanceCriteriaSatisfaction,
    automatedTestPassRate,
    regressionRate,
    taskCompletionRate,
    codeQualityScore,
    contextRetentionScore,
    recoverySuccessRate,
    humanInterventionCount: Math.max(0, Math.round(storeEvidence.humanInterventions)),
    tokenConsumption: Math.max(0, Math.round(totalTokens)),
    executionDurationMs: Math.max(0, Math.round(telemetry.durationMs)),
    coordinationOverheadRatio,
    estimatedCostUsd: roundTo(Math.max(0, telemetry.estimatedCostUsd), 6),
  };
}

export function computeMetricDistribution(values: ReadonlyArray<number>): MetricDistribution {
  if (values.length === 0) {
    return { mean: 0, median: 0, p95: 0, stdDev: 0, min: 0, max: 0, samples: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  const mean = sum / sorted.length;
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
      : (sorted[mid] ?? 0);
  const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  const p95 = sorted[p95Index] ?? 0;
  const variance = sorted.reduce((acc, value) => acc + (value - mean) ** 2, 0) / sorted.length;
  const stdDev = Math.sqrt(variance);

  return {
    mean: roundTo(mean, 6),
    median: roundTo(median, 6),
    p95: roundTo(p95, 6),
    stdDev: roundTo(stdDev, 6),
    min: roundTo(sorted[0] ?? 0, 6),
    max: roundTo(sorted[sorted.length - 1] ?? 0, 6),
    samples: sorted.length,
  };
}

export function aggregateTrialMetrics(trials: ReadonlyArray<TrialMetrics>): MetricDistributionMap {
  const byMetric = (metric: MetricName): MetricDistribution =>
    computeMetricDistribution(trials.map((trial) => trial[metric]));

  return {
    functionalCorrectness: byMetric("functionalCorrectness"),
    acceptanceCriteriaSatisfaction: byMetric("acceptanceCriteriaSatisfaction"),
    automatedTestPassRate: byMetric("automatedTestPassRate"),
    regressionRate: byMetric("regressionRate"),
    taskCompletionRate: byMetric("taskCompletionRate"),
    codeQualityScore: byMetric("codeQualityScore"),
    contextRetentionScore: byMetric("contextRetentionScore"),
    recoverySuccessRate: byMetric("recoverySuccessRate"),
    humanInterventionCount: byMetric("humanInterventionCount"),
    tokenConsumption: byMetric("tokenConsumption"),
    executionDurationMs: byMetric("executionDurationMs"),
    coordinationOverheadRatio: byMetric("coordinationOverheadRatio"),
    estimatedCostUsd: byMetric("estimatedCostUsd"),
  };
}

export function buildSuiteReport(input: {
  readonly generatedAt: string;
  readonly runMode: EvalRunMode;
  readonly modelId: string;
  readonly samplesPerCell: number;
  readonly caseIds: ReadonlyArray<string>;
  readonly configIds: ReadonlyArray<AblationConfigurationId>;
  readonly trials: ReadonlyArray<TrialResult>;
}): AblationSuiteReport {
  const caseConfigSummaries: Array<CaseConfigSummary> = [];
  for (const caseId of input.caseIds) {
    for (const configId of input.configIds) {
      const matching = input.trials.filter(
        (trial) => trial.caseId === caseId && trial.configId === configId,
      );
      if (matching.length === 0) continue;
      const first = matching[0]!;
      const promptBytesMean =
        matching.reduce((acc, item) => acc + item.promptInstructionBytes, 0) / matching.length;
      const scratchpadBytesMean =
        matching.reduce((acc, item) => acc + item.scratchpadInjectionBytes, 0) / matching.length;
      caseConfigSummaries.push({
        caseId,
        configId,
        resolvedMode: first.initialDecision.resolvedMode,
        finalMode: first.finalMode,
        transitionCount: first.modeTransitions.length,
        promptInstructionBytesMean: roundTo(promptBytesMean, 2),
        scratchpadInjectionBytesMean: roundTo(scratchpadBytesMean, 2),
        metrics: aggregateTrialMetrics(matching.map((item) => item.metrics)),
      });
    }
  }

  const configAggregates: Array<ConfigAggregateSummary> = [];
  for (const configId of input.configIds) {
    const matching = input.trials.filter((trial) => trial.configId === configId);
    if (matching.length === 0) continue;
    const distinctCases = new Set(matching.map((item) => item.caseId));
    configAggregates.push({
      configId,
      caseCount: distinctCases.size,
      trialCount: matching.length,
      metrics: aggregateTrialMetrics(matching.map((item) => item.metrics)),
    });
  }

  return {
    schemaVersion: 1,
    generatedAt: input.generatedAt,
    runMode: input.runMode,
    modelId: input.modelId,
    samplesPerCell: input.samplesPerCell,
    caseIds: [...input.caseIds],
    configIds: [...input.configIds],
    trials: [...input.trials],
    caseConfigSummaries,
    configAggregates,
  };
}

export function compareAgainstBaseline(
  current: AblationSuiteReport,
  baseline: AblationSuiteReport,
  baselinePath: string,
): BaselineComparison {
  const baselineByConfig = new Map<AblationConfigurationId, ConfigAggregateSummary>();
  for (const entry of baseline.configAggregates) {
    baselineByConfig.set(entry.configId, entry);
  }

  const configDeltas: Array<BaselineConfigDelta> = [];
  for (const currentConfig of current.configAggregates) {
    const baseConfig = baselineByConfig.get(currentConfig.configId);
    if (baseConfig === undefined) continue;
    const deltas: Array<BaselineMetricDelta> = METRIC_NAMES.map((metric) => {
      const currentMean = currentConfig.metrics[metric].mean;
      const baselineMean = baseConfig.metrics[metric].mean;
      const delta = roundTo(currentMean - baselineMean, 6);
      const percentDelta =
        baselineMean !== 0
          ? roundTo(((currentMean - baselineMean) / Math.abs(baselineMean)) * 100, 2)
          : null;
      const lowerIsBetter = LOWER_IS_BETTER_METRICS.has(metric);
      const improved = Math.abs(delta) < 1e-9 ? null : lowerIsBetter ? delta < 0 : delta > 0;
      return {
        metric,
        currentMean,
        baselineMean,
        delta,
        percentDelta,
        improved,
      };
    });
    configDeltas.push({ configId: currentConfig.configId, deltas });
  }

  return {
    baselinePath,
    baselineGeneratedAt: baseline.generatedAt,
    baselineRunMode: baseline.runMode,
    configDeltas,
  };
}

function fmtPct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function fmtNum(value: number, decimals = 2): string {
  return value.toFixed(decimals);
}

function fmtUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

export function renderMarkdownSummary(
  report: AblationSuiteReport,
  comparison?: BaselineComparison,
): string {
  const lines: Array<string> = [
    "# Adaptive Execution 9-Configuration Ablation Report",
    "",
    `- **Run mode:** \`${report.runMode}\`${
      report.runMode === "deterministic"
        ? " (directly executes real contracts, adaptiveRouter, orchestrationInstructions, and teamScratchpadStore in isolated temp directories; LLM completion tokens and latency are deterministically modeled)"
        : " (live model API execution with measured API token usage and wall-clock latency)"
    }`,
    `- **Model pricing / target:** \`${report.modelId}\``,
    `- **Samples per (case, config):** ${report.samplesPerCell}`,
    `- **Cases:** ${report.caseIds.join(", ")}`,
    `- **Generated at:** ${report.generatedAt}`,
    "",
    "## Aggregate 9-Configuration Comparison (Mean Across All Cases)",
    "",
    "| Configuration | Func Corr | Accept Crit | Test Pass | Regress | Complete | Code Qual | Context Ret | Recovery | Human Int | Tokens (mean / p95) | Duration ms | Coord Ratio | Est Cost |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const agg of report.configAggregates) {
    const m = agg.metrics;
    lines.push(
      `| \`${agg.configId}\` | ${fmtPct(m.functionalCorrectness.mean)} | ${fmtPct(m.acceptanceCriteriaSatisfaction.mean)} | ${fmtPct(m.automatedTestPassRate.mean)} | ${fmtPct(m.regressionRate.mean)} | ${fmtPct(m.taskCompletionRate.mean)} | ${fmtPct(m.codeQualityScore.mean)} | ${fmtPct(m.contextRetentionScore.mean)} | ${fmtPct(m.recoverySuccessRate.mean)} | ${fmtNum(m.humanInterventionCount.mean, 2)} | ${Math.round(m.tokenConsumption.mean)} / ${Math.round(m.tokenConsumption.p95)} | ${Math.round(m.executionDurationMs.mean)} | ${fmtPct(m.coordinationOverheadRatio.mean)} | ${fmtUsd(m.estimatedCostUsd.mean)} |`,
    );
  }

  const byConfig = new Map(report.configAggregates.map((entry) => [entry.configId, entry]));
  const adaptive = byConfig.get("adaptive-auto");
  const native = byConfig.get("native-single");
  const teamFull = byConfig.get("team-full");

  if (adaptive !== undefined && native !== undefined && teamFull !== undefined) {
    const tokenSavingsVsTeam =
      teamFull.metrics.tokenConsumption.mean > 0
        ? ((teamFull.metrics.tokenConsumption.mean - adaptive.metrics.tokenConsumption.mean) /
            teamFull.metrics.tokenConsumption.mean) *
          100
        : 0;
    const costSavingsVsTeam =
      teamFull.metrics.estimatedCostUsd.mean > 0
        ? ((teamFull.metrics.estimatedCostUsd.mean - adaptive.metrics.estimatedCostUsd.mean) /
            teamFull.metrics.estimatedCostUsd.mean) *
          100
        : 0;
    lines.push(
      "",
      "## Key Ablation Highlights",
      "",
      `- **adaptive-auto vs native-single (quality gain):** functional correctness ${fmtPct(adaptive.metrics.functionalCorrectness.mean)} vs ${fmtPct(native.metrics.functionalCorrectness.mean)}, context retention ${fmtPct(adaptive.metrics.contextRetentionScore.mean)} vs ${fmtPct(native.metrics.contextRetentionScore.mean)}, task completion ${fmtPct(adaptive.metrics.taskCompletionRate.mean)} vs ${fmtPct(native.metrics.taskCompletionRate.mean)}.`,
      `- **adaptive-auto vs team-full (efficiency gain):** mean tokens ${Math.round(adaptive.metrics.tokenConsumption.mean)} vs ${Math.round(teamFull.metrics.tokenConsumption.mean)} (${tokenSavingsVsTeam.toFixed(1)}% lower), coordination overhead ${fmtPct(adaptive.metrics.coordinationOverheadRatio.mean)} vs ${fmtPct(teamFull.metrics.coordinationOverheadRatio.mean)}, mean cost ${fmtUsd(adaptive.metrics.estimatedCostUsd.mean)} vs ${fmtUsd(teamFull.metrics.estimatedCostUsd.mean)} (${costSavingsVsTeam.toFixed(1)}% lower).`,
    );
  }

  lines.push(
    "",
    "## Per-Case Measured Breakdown",
    "",
    "| Case | Config | Mode (init -> final) | Instr Bytes | Inject Bytes | Func Corr | Context Ret | Regress | Tokens | Coord Ratio | Est Cost |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );

  for (const cell of report.caseConfigSummaries) {
    const modeLabel =
      cell.resolvedMode === cell.finalMode
        ? cell.resolvedMode
        : `${cell.resolvedMode} -> ${cell.finalMode}`;
    const m = cell.metrics;
    lines.push(
      `| \`${cell.caseId}\` | \`${cell.configId}\` | \`${modeLabel}\` | ${Math.round(cell.promptInstructionBytesMean)} | ${Math.round(cell.scratchpadInjectionBytesMean)} | ${fmtPct(m.functionalCorrectness.mean)} | ${fmtPct(m.contextRetentionScore.mean)} | ${fmtPct(m.regressionRate.mean)} | ${Math.round(m.tokenConsumption.mean)} | ${fmtPct(m.coordinationOverheadRatio.mean)} | ${fmtUsd(m.estimatedCostUsd.mean)} |`,
    );
  }

  if (comparison !== undefined && comparison.configDeltas.length > 0) {
    lines.push(
      "",
      `## Baseline Comparison (${comparison.baselinePath}, ${comparison.baselineRunMode}, ${comparison.baselineGeneratedAt})`,
      "",
      "| Configuration | Func Corr Delta | Context Ret Delta | Regress Delta | Token Delta | Coord Ratio Delta | Est Cost Delta |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    const fmtDelta = (delta: BaselineMetricDelta | undefined, pct = false): string => {
      if (delta === undefined) return "n/a";
      const sign = delta.delta > 0 ? "+" : "";
      if (pct) return `${sign}${(delta.delta * 100).toFixed(1)}pp`;
      return `${sign}${delta.delta.toFixed(4)}`;
    };
    for (const row of comparison.configDeltas) {
      const lookup = new Map(row.deltas.map((entry) => [entry.metric, entry]));
      lines.push(
        `| \`${row.configId}\` | ${fmtDelta(lookup.get("functionalCorrectness"), true)} | ${fmtDelta(lookup.get("contextRetentionScore"), true)} | ${fmtDelta(lookup.get("regressionRate"), true)} | ${Math.round(lookup.get("tokenConsumption")?.delta ?? 0)} | ${fmtDelta(lookup.get("coordinationOverheadRatio"), true)} | ${fmtDelta(lookup.get("estimatedCostUsd"), false)} |`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}
