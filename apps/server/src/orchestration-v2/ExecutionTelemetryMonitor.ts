import {
  DEFAULT_USAGE_SAVER_SETTINGS,
  EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
  type ExecutionTelemetrySnapshot,
  type OrchestrationV2ProviderTurn,
  type ResolvedExecutionMode,
  type UsageSaverMode,
  type UsageSaverSettings,
  type VerificationEvidenceKind,
} from "@egresscode/contracts";
import {
  resolveUsageSaverProfile,
  type UsageSaverPolicyProfile,
} from "@egresscode/provider-core/adaptiveRouter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export interface ModelTokenCostRates {
  readonly inputPerMillionUsd: number;
  readonly cachedInputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
  readonly reasoningPerMillionUsd?: number;
}

export type ExecutionTelemetryAttribution = "direct" | "coordination";

export type ExecutionTelemetryCategory =
  | "execution"
  | "planning"
  | "orchestration"
  | "handoff"
  | "context_injection"
  | "review"
  | "verification";

export interface RecordTokenUsageInput {
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly role?: string | null;
  readonly isRoot?: boolean;
  readonly attribution?: ExecutionTelemetryAttribution;
  readonly category?: ExecutionTelemetryCategory;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly model?: string | null;
  readonly rates?: ModelTokenCostRates;
  readonly observedCostUsd?: number;
  readonly turnId?: string;
}

export interface RecordProviderTurnUsageInput {
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly role?: string | null;
  readonly isRoot?: boolean;
  readonly attribution?: ExecutionTelemetryAttribution;
  readonly category?: ExecutionTelemetryCategory;
  readonly turn: Pick<
    OrchestrationV2ProviderTurn,
    "id" | "tokenUsage" | "turnTokenUsage" | "model"
  >;
  readonly rates?: ModelTokenCostRates;
}

export interface RecordContextInjectionInput {
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly bytes: number;
  readonly overheadTokens?: number;
}

export interface RecordMcpToolCallInput {
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly toolName?: string;
  readonly count?: number;
}

export interface RecordAgentCommunicationInput {
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly bytes: number;
  readonly overheadTokens?: number;
}

export interface RecordFileReadInput {
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly path: string;
  readonly sliceKey?: string;
  readonly contentHash?: string;
  readonly deduplicated?: boolean;
  readonly repeated?: boolean;
}

export interface InvalidateFileReadsInput {
  readonly scopeKey: string;
  readonly path?: string;
}

export interface RecordDurationInput {
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly durationMs: number;
}

export interface RecordVerificationInput {
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly passed: boolean;
  readonly kind?: VerificationEvidenceKind;
}

export interface RecordRecoveryInput {
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly reason?: string;
}

export interface RecordRunOutcomeTelemetryInput {
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly role?: string | null;
  readonly durationMs?: number;
  readonly directTokens?: number;
  readonly coordinationOverheadTokens?: number;
  readonly recovered?: boolean;
}

export interface StartScopeOptions {
  readonly mode?: ResolvedExecutionMode;
  readonly usageSaver?: UsageSaverSettings;
}

export type ExecutionBudgetDimension =
  | "inputTokens"
  | "outputTokens"
  | "totalTokens"
  | "durationMs"
  | "mcpToolCalls"
  | "costUsd";

export type ExecutionBudgetLevel = "ok" | "warning" | "exceeded";

export interface ExecutionBudgetDimensionStatus {
  readonly dimension: ExecutionBudgetDimension;
  readonly level: ExecutionBudgetLevel;
  readonly actual: number;
  readonly limit: number;
  readonly softThreshold: number;
  readonly utilization: number;
}

export interface ResolvedExecutionBudgetLimits {
  readonly mode: UsageSaverMode;
  readonly profile: UsageSaverPolicyProfile;
  readonly softWarningRatio: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly maxTotalTokens?: number;
  readonly maxDurationMs?: number;
  readonly maxMcpCalls?: number;
  readonly maxCostUsd?: number;
  readonly maxParallelSubagents: number;
  readonly preserveVerificationQuality: boolean;
}

export interface EvaluateExecutionBudgetStatusInput {
  readonly snapshot: ExecutionTelemetrySnapshot;
  readonly usageSaver?: UsageSaverSettings;
  readonly isVerificationStep?: boolean;
  readonly softWarningRatio?: number;
}

export interface ExecutionBudgetEvaluation {
  readonly status: ExecutionBudgetLevel;
  readonly shouldWarn: boolean;
  readonly shouldThrottle: boolean;
  readonly shouldBlockAction: boolean;
  readonly verificationExempted: boolean;
  readonly preserveVerificationQuality: boolean;
  readonly limits: ResolvedExecutionBudgetLimits;
  readonly dimensions: ReadonlyArray<ExecutionBudgetDimensionStatus>;
  readonly warningDimensions: ReadonlyArray<ExecutionBudgetDimension>;
  readonly exceededDimensions: ReadonlyArray<ExecutionBudgetDimension>;
  readonly overheadRatio: number;
  readonly recommendations: ReadonlyArray<string>;
}

const DEFAULT_MODEL_RATES: ModelTokenCostRates = {
  inputPerMillionUsd: 3.0,
  cachedInputPerMillionUsd: 0.3,
  outputPerMillionUsd: 15.0,
};

const COORDINATION_ROLES: ReadonlySet<string> = new Set([
  "planner",
  "orchestrator",
  "coordinator",
  "handoff",
  "context-injector",
  "manager",
]);

const COORDINATION_CATEGORIES: ReadonlySet<ExecutionTelemetryCategory> = new Set([
  "planning",
  "orchestration",
  "handoff",
  "context_injection",
]);

function toNonNegativeInt(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function toNonNegativeNumber(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function roundUsd(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.round(amount * 1e8) / 1e8;
}

function normalizeFilePath(filePath: string): string {
  const normalized = filePath.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  return /^[A-Z]:\//.test(normalized)
    ? `${normalized[0]!.toLowerCase()}${normalized.slice(1)}`
    : normalized;
}

function resolveModelTokenCostRates(model?: string | null): ModelTokenCostRates {
  const normalized = model?.trim().toLowerCase() ?? "";
  if (normalized.length === 0) return DEFAULT_MODEL_RATES;
  if (normalized.includes("opus")) {
    return {
      inputPerMillionUsd: 15.0,
      cachedInputPerMillionUsd: 1.5,
      outputPerMillionUsd: 75.0,
    };
  }
  if (normalized.includes("sonnet")) {
    return {
      inputPerMillionUsd: 3.0,
      cachedInputPerMillionUsd: 0.3,
      outputPerMillionUsd: 15.0,
    };
  }
  if (normalized.includes("haiku")) {
    return {
      inputPerMillionUsd: 0.8,
      cachedInputPerMillionUsd: 0.08,
      outputPerMillionUsd: 4.0,
    };
  }
  if (
    normalized.includes("gpt-5") ||
    normalized.includes("gpt-4.1") ||
    normalized.includes("gpt-4o")
  ) {
    if (normalized.includes("mini") || normalized.includes("nano")) {
      return {
        inputPerMillionUsd: 0.4,
        cachedInputPerMillionUsd: 0.1,
        outputPerMillionUsd: 1.6,
      };
    }
    return {
      inputPerMillionUsd: 2.5,
      cachedInputPerMillionUsd: 0.625,
      outputPerMillionUsd: 10.0,
    };
  }
  if (normalized.includes("gemini") && normalized.includes("flash")) {
    return {
      inputPerMillionUsd: 0.3,
      cachedInputPerMillionUsd: 0.075,
      outputPerMillionUsd: 2.5,
    };
  }
  if (normalized.includes("gemini")) {
    return {
      inputPerMillionUsd: 1.25,
      cachedInputPerMillionUsd: 0.31,
      outputPerMillionUsd: 10.0,
    };
  }
  if (normalized.includes("grok")) {
    return {
      inputPerMillionUsd: 3.0,
      cachedInputPerMillionUsd: 0.75,
      outputPerMillionUsd: 15.0,
    };
  }
  return DEFAULT_MODEL_RATES;
}

export function estimateTokenCostUsd(input: {
  readonly inputTokens: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly model?: string | null;
  readonly rates?: ModelTokenCostRates;
  readonly observedCostUsd?: number;
}): number {
  if (
    input.observedCostUsd !== undefined &&
    Number.isFinite(input.observedCostUsd) &&
    input.observedCostUsd >= 0
  ) {
    return roundUsd(input.observedCostUsd);
  }
  const rates = input.rates ?? resolveModelTokenCostRates(input.model);
  const inputTokens = toNonNegativeInt(input.inputTokens);
  const cachedInputTokens = toNonNegativeInt(input.cachedInputTokens);
  const outputTokens = toNonNegativeInt(input.outputTokens);
  const reasoningTokens = toNonNegativeInt(input.reasoningTokens);

  // Input counts include cached reads, so uncached input is the remainder.
  const billableCached = Math.min(inputTokens, cachedInputTokens);
  const billableUncached = Math.max(0, inputTokens - billableCached);
  const reasoningRate = rates.reasoningPerMillionUsd ?? rates.outputPerMillionUsd;
  const billableReasoning = reasoningTokens;
  const billableNonReasoningOutput = Math.max(0, outputTokens - billableReasoning);

  const usd =
    (billableUncached * rates.inputPerMillionUsd +
      billableCached * rates.cachedInputPerMillionUsd +
      billableNonReasoningOutput * rates.outputPerMillionUsd +
      billableReasoning * reasoningRate) /
    1_000_000;

  return roundUsd(usd);
}

export function classifyTokenAttribution(input: {
  readonly attribution?: ExecutionTelemetryAttribution;
  readonly role?: string | null;
  readonly isRoot?: boolean;
  readonly category?: ExecutionTelemetryCategory;
}): ExecutionTelemetryAttribution {
  if (input.attribution !== undefined) return input.attribution;
  if (input.category !== undefined) {
    return COORDINATION_CATEGORIES.has(input.category) ? "coordination" : "direct";
  }
  const normalizedRole = input.role?.trim().toLowerCase();
  if (normalizedRole !== undefined && normalizedRole.length > 0) {
    return COORDINATION_ROLES.has(normalizedRole) ? "coordination" : "direct";
  }
  return "direct";
}

export function extractTelemetryTokensFromTurn(
  turn: Pick<OrchestrationV2ProviderTurn, "tokenUsage" | "turnTokenUsage" | "model">,
): {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly observedCostUsd: number | undefined;
  readonly model: string | null;
} {
  const live = turn.tokenUsage;
  const ledger = turn.turnTokenUsage;

  const ledgerInput = (ledger?.inputTokens ?? 0) + (ledger?.otherUsage?.inputTokens ?? 0);
  const ledgerOutput = (ledger?.outputTokens ?? 0) + (ledger?.otherUsage?.outputTokens ?? 0);

  const inputTokens = Math.max(live?.inputTokens ?? 0, ledgerInput);
  const outputTokens = Math.max(live?.outputTokens ?? 0, ledgerOutput);
  const cachedInputTokens = Math.max(live?.cachedInputTokens ?? 0, ledger?.cachedInputTokens ?? 0);
  const reasoningTokens = Math.max(live?.reasoningOutputTokens ?? 0, ledger?.reasoningTokens ?? 0);

  const observedCostUsd =
    ledger?.cost !== undefined &&
    ledger.cost.currency.trim().toUpperCase() === "USD" &&
    Number.isFinite(ledger.cost.amount) &&
    ledger.cost.amount >= 0
      ? roundUsd(ledger.cost.amount)
      : undefined;

  const model = ledger?.models?.[0] ?? turn.model ?? null;

  return {
    inputTokens: toNonNegativeInt(inputTokens),
    cachedInputTokens: toNonNegativeInt(cachedInputTokens),
    outputTokens: toNonNegativeInt(outputTokens),
    reasoningTokens: toNonNegativeInt(reasoningTokens),
    observedCostUsd,
    model,
  };
}

export function resolveExecutionBudgetLimits(
  usageSaver: UsageSaverSettings = DEFAULT_USAGE_SAVER_SETTINGS,
): ResolvedExecutionBudgetLimits {
  const profile = resolveUsageSaverProfile(usageSaver);
  switch (usageSaver.mode) {
    case "efficiency-first":
      return {
        mode: "efficiency-first",
        profile,
        softWarningRatio: 0.75,
        maxInputTokens: 45_000,
        maxOutputTokens: 15_000,
        maxTotalTokens: 60_000,
        maxDurationMs: 180_000,
        maxMcpCalls: 40,
        maxParallelSubagents: profile.maxParallelAgentsCap,
        preserveVerificationQuality: profile.preserveVerificationQuality,
      };
    case "balanced":
      return {
        mode: "balanced",
        profile,
        softWarningRatio: 0.8,
        maxInputTokens: 120_000,
        maxOutputTokens: 35_000,
        maxTotalTokens: 150_000,
        maxDurationMs: 600_000,
        maxMcpCalls: 100,
        maxParallelSubagents: profile.maxParallelAgentsCap,
        preserveVerificationQuality: profile.preserveVerificationQuality,
      };
    case "quality-first":
      return {
        mode: "quality-first",
        profile,
        softWarningRatio: 0.85,
        maxInputTokens: 240_000,
        maxOutputTokens: 75_000,
        maxTotalTokens: 300_000,
        maxDurationMs: 1_200_000,
        maxMcpCalls: 200,
        maxParallelSubagents: profile.maxParallelAgentsCap,
        preserveVerificationQuality: profile.preserveVerificationQuality,
      };
    case "maximum-verification":
      return {
        mode: "maximum-verification",
        profile,
        softWarningRatio: 0.85,
        maxInputTokens: 400_000,
        maxOutputTokens: 125_000,
        maxTotalTokens: 500_000,
        maxDurationMs: 1_800_000,
        maxMcpCalls: 300,
        maxParallelSubagents: profile.maxParallelAgentsCap,
        preserveVerificationQuality: true,
      };
    case "custom": {
      const budget = usageSaver.customBudget;
      return {
        mode: "custom",
        profile,
        softWarningRatio: 0.8,
        ...(budget?.maxInputTokens !== undefined ? { maxInputTokens: budget.maxInputTokens } : {}),
        ...(budget?.maxOutputTokens !== undefined
          ? { maxOutputTokens: budget.maxOutputTokens }
          : {}),
        ...(budget?.maxTotalTokens !== undefined ? { maxTotalTokens: budget.maxTotalTokens } : {}),
        ...(budget?.maxDurationMs !== undefined ? { maxDurationMs: budget.maxDurationMs } : {}),
        ...(budget?.maxMcpCalls !== undefined ? { maxMcpCalls: budget.maxMcpCalls } : {}),
        ...(budget?.maxCostUsd !== undefined ? { maxCostUsd: budget.maxCostUsd } : {}),
        maxParallelSubagents: profile.maxParallelAgentsCap,
        preserveVerificationQuality: profile.preserveVerificationQuality,
      };
    }
  }
}

function evaluateDimension(
  dimension: ExecutionBudgetDimension,
  actual: number,
  limit: number | undefined,
  softWarningRatio: number,
): ExecutionBudgetDimensionStatus | undefined {
  if (limit === undefined || !Number.isFinite(limit) || limit < 0) return undefined;
  const safeActual = toNonNegativeNumber(actual);
  if (limit === 0) {
    return {
      dimension,
      level: safeActual > 0 ? "exceeded" : "ok",
      actual: safeActual,
      limit: 0,
      softThreshold: 0,
      utilization: safeActual > 0 ? Number.POSITIVE_INFINITY : 0,
    };
  }
  const softThreshold = limit * softWarningRatio;
  const utilization = safeActual / limit;
  const level: ExecutionBudgetLevel =
    safeActual >= limit ? "exceeded" : safeActual >= softThreshold ? "warning" : "ok";
  return {
    dimension,
    level,
    actual: safeActual,
    limit,
    softThreshold,
    utilization,
  };
}

export function evaluateExecutionBudgetStatus(
  input: EvaluateExecutionBudgetStatusInput,
): ExecutionBudgetEvaluation {
  const limits = resolveExecutionBudgetLimits(input.usageSaver);
  const ratio =
    input.softWarningRatio !== undefined &&
    Number.isFinite(input.softWarningRatio) &&
    input.softWarningRatio > 0 &&
    input.softWarningRatio < 1
      ? input.softWarningRatio
      : limits.softWarningRatio;

  const totalTokens = Math.max(
    input.snapshot.inputTokens + input.snapshot.outputTokens,
    input.snapshot.directTokens + input.snapshot.coordinationOverheadTokens,
  );

  const candidates = [
    evaluateDimension("inputTokens", input.snapshot.inputTokens, limits.maxInputTokens, ratio),
    evaluateDimension("outputTokens", input.snapshot.outputTokens, limits.maxOutputTokens, ratio),
    evaluateDimension("totalTokens", totalTokens, limits.maxTotalTokens, ratio),
    evaluateDimension("durationMs", input.snapshot.durationMs, limits.maxDurationMs, ratio),
    evaluateDimension("mcpToolCalls", input.snapshot.mcpToolCallCount, limits.maxMcpCalls, ratio),
    evaluateDimension("costUsd", input.snapshot.estimatedCostUsd, limits.maxCostUsd, ratio),
  ];

  const dimensions: Array<ExecutionBudgetDimensionStatus> = [];
  const warningDimensions: Array<ExecutionBudgetDimension> = [];
  const exceededDimensions: Array<ExecutionBudgetDimension> = [];

  for (const item of candidates) {
    if (item === undefined) continue;
    dimensions.push(item);
    if (item.level === "exceeded") {
      exceededDimensions.push(item.dimension);
    } else if (item.level === "warning") {
      warningDimensions.push(item.dimension);
    }
  }

  const totalAttributed = input.snapshot.directTokens + input.snapshot.coordinationOverheadTokens;
  const overheadRatio =
    totalAttributed > 0 ? input.snapshot.coordinationOverheadTokens / totalAttributed : 0;

  const status: ExecutionBudgetLevel =
    exceededDimensions.length > 0 ? "exceeded" : warningDimensions.length > 0 ? "warning" : "ok";

  const verificationExempted =
    status === "exceeded" &&
    input.isVerificationStep === true &&
    limits.preserveVerificationQuality;

  const shouldWarn = status !== "ok";
  const shouldThrottle = status === "exceeded" && !verificationExempted;
  const shouldBlockAction = status === "exceeded" && !verificationExempted;

  const recommendations: Array<string> = [];
  if (verificationExempted) {
    recommendations.push(
      "Usage Saver budget ceiling reached, but required verification steps remain allowed because preserveVerificationQuality is enabled.",
    );
  } else if (status === "exceeded") {
    recommendations.push(
      `Usage Saver budget ceiling reached (${exceededDimensions.join(", ")}); wrap up non-verification work and avoid spawning additional exploratory agents.`,
    );
  } else if (status === "warning") {
    recommendations.push(
      `Approaching Usage Saver budget ceiling (${warningDimensions.join(", ")}); tighten context injection and avoid redundant reads while keeping verification intact.`,
    );
  }
  if (overheadRatio > 0.35) {
    recommendations.push(
      "Coordination overhead exceeds 35% of attributed tokens; prefer direct execution or leaner handoffs.",
    );
  }
  if (input.snapshot.repeatedFileReadCount >= 3) {
    recommendations.push(
      "Multiple repeated file reads detected; reuse cached slices or scratchpad summaries instead of re-reading unchanged files.",
    );
  }

  return {
    status,
    shouldWarn,
    shouldThrottle,
    shouldBlockAction,
    verificationExempted,
    preserveVerificationQuality: limits.preserveVerificationQuality,
    limits,
    dimensions,
    warningDimensions,
    exceededDimensions,
    overheadRatio,
    recommendations,
  };
}

interface TurnHighWaterMark {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly costUsd: number;
}

export interface AdaptiveCounterObservation {
  readonly scopeKey: string;
  readonly generation: number | null;
  readonly snapshot: ExecutionTelemetrySnapshot;
  readonly capturedVerificationFailCount: number;
  readonly capturedRepeatedFileReadCount: number;
  readonly verificationFailDelta: number;
  readonly repeatedFileReadDelta: number;
  readonly readPendingDeltas: () => Effect.Effect<{
    readonly verificationFailCount: number;
    readonly repeatedFileReadCount: number;
  }>;
  readonly acknowledge: () => Effect.Effect<void>;
}

interface MutableScopeState {
  readonly generation: number;
  snapshot: ExecutionTelemetrySnapshot;
  readonly agents: Map<string, ExecutionTelemetrySnapshot>;
  readonly seenFileReads: Set<string>;
  readonly turnWatermarks: Map<string, TurnHighWaterMark>;
  activeStartedAtMs: number | null;
  mode?: ResolvedExecutionMode;
  usageSaver?: UsageSaverSettings;
  consumedVerificationFailCount: number;
  consumedRepeatedFileReadCount: number;
}

let nextScopeGeneration = 1;

function createScopeState(): MutableScopeState {
  return {
    generation: nextScopeGeneration++,
    snapshot: { ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT },
    agents: new Map(),
    seenFileReads: new Set(),
    turnWatermarks: new Map(),
    activeStartedAtMs: null,
    consumedVerificationFailCount: 0,
    consumedRepeatedFileReadCount: 0,
  };
}

const MAX_TELEMETRY_SCOPES = 256;

function getOrCreateScope(
  scopes: Map<string, MutableScopeState>,
  scopeKey: string,
): MutableScopeState {
  let state = scopes.get(scopeKey);
  if (state !== undefined) {
    // Refresh LRU order so active threads stay warm while old completed scopes evict cleanly.
    scopes.delete(scopeKey);
    scopes.set(scopeKey, state);
    return state;
  }
  state = createScopeState();
  scopes.set(scopeKey, state);
  while (scopes.size > MAX_TELEMETRY_SCOPES) {
    const oldestKey = scopes.keys().next().value;
    if (oldestKey === undefined) break;
    scopes.delete(oldestKey);
  }
  return state;
}

function updateSnapshot(
  current: ExecutionTelemetrySnapshot,
  delta: Partial<ExecutionTelemetrySnapshot>,
): ExecutionTelemetrySnapshot {
  return {
    inputTokens: current.inputTokens + toNonNegativeInt(delta.inputTokens),
    cachedInputTokens: current.cachedInputTokens + toNonNegativeInt(delta.cachedInputTokens),
    outputTokens: current.outputTokens + toNonNegativeInt(delta.outputTokens),
    reasoningTokens: current.reasoningTokens + toNonNegativeInt(delta.reasoningTokens),
    contextInjectionBytes:
      current.contextInjectionBytes + toNonNegativeInt(delta.contextInjectionBytes),
    mcpToolCallCount: current.mcpToolCallCount + toNonNegativeInt(delta.mcpToolCallCount),
    agentCommunicationBytes:
      current.agentCommunicationBytes + toNonNegativeInt(delta.agentCommunicationBytes),
    repeatedFileReadCount:
      current.repeatedFileReadCount + toNonNegativeInt(delta.repeatedFileReadCount),
    deduplicatedReadCount:
      current.deduplicatedReadCount + toNonNegativeInt(delta.deduplicatedReadCount),
    durationMs: current.durationMs + toNonNegativeInt(delta.durationMs),
    verificationPassCount:
      current.verificationPassCount + toNonNegativeInt(delta.verificationPassCount),
    verificationFailCount:
      current.verificationFailCount + toNonNegativeInt(delta.verificationFailCount),
    recoveryCount: current.recoveryCount + toNonNegativeInt(delta.recoveryCount),
    estimatedCostUsd: roundUsd(
      current.estimatedCostUsd + toNonNegativeNumber(delta.estimatedCostUsd),
    ),
    directTokens: current.directTokens + toNonNegativeInt(delta.directTokens),
    coordinationOverheadTokens:
      current.coordinationOverheadTokens + toNonNegativeInt(delta.coordinationOverheadTokens),
  };
}

function applyDeltaToScopeAndAgent(
  scope: MutableScopeState,
  agentId: string | undefined,
  delta: Partial<ExecutionTelemetrySnapshot>,
): ExecutionTelemetrySnapshot {
  scope.snapshot = updateSnapshot(scope.snapshot, delta);
  if (agentId !== undefined && agentId.length > 0) {
    const prevAgent = scope.agents.get(agentId) ?? EMPTY_EXECUTION_TELEMETRY_SNAPSHOT;
    scope.agents.set(agentId, updateSnapshot(prevAgent, delta));
  }
  return scope.snapshot;
}

function materializeSnapshot(
  scope: MutableScopeState | undefined,
  nowMs: number,
): ExecutionTelemetrySnapshot {
  if (scope === undefined) return { ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT };
  if (scope.activeStartedAtMs === null) return { ...scope.snapshot };
  const elapsed = Math.max(0, Math.floor(nowMs - scope.activeStartedAtMs));
  return {
    ...scope.snapshot,
    durationMs: Math.max(scope.snapshot.durationMs, elapsed),
  };
}

export class ExecutionTelemetryMonitor extends Context.Service<
  ExecutionTelemetryMonitor,
  {
    readonly startScope: (scopeKey: string, options?: StartScopeOptions) => Effect.Effect<void>;
    readonly finishScope: (scopeKey: string) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly recordTokenUsage: (
      input: RecordTokenUsageInput,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly recordProviderTurnUsage: (
      input: RecordProviderTurnUsageInput,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly recordContextInjection: (
      input: RecordContextInjectionInput,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly recordMcpToolCall: (
      input: RecordMcpToolCallInput,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly recordAgentCommunication: (
      input: RecordAgentCommunicationInput,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly recordFileRead: (
      input: RecordFileReadInput,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly invalidateFileReads: (input: InvalidateFileReadsInput) => Effect.Effect<void>;
    readonly recordDuration: (
      input: RecordDurationInput,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly recordVerification: (
      input: RecordVerificationInput,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly recordRecovery: (
      input: RecordRecoveryInput,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly recordRunOutcome: (
      input: RecordRunOutcomeTelemetryInput,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly getSnapshot: (scopeKey: string) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly observeAdaptiveCounters: (
      scopeKey: string,
    ) => Effect.Effect<AdaptiveCounterObservation>;
    readonly getAgentSnapshot: (
      scopeKey: string,
      agentId: string,
    ) => Effect.Effect<ExecutionTelemetrySnapshot>;
    readonly getAgentSnapshots: (
      scopeKey: string,
    ) => Effect.Effect<Readonly<Record<string, ExecutionTelemetrySnapshot>>>;
    readonly evaluateBudget: (input: {
      readonly scopeKey: string;
      readonly usageSaver?: UsageSaverSettings;
      readonly isVerificationStep?: boolean;
    }) => Effect.Effect<ExecutionBudgetEvaluation>;
    readonly resetScope: (scopeKey: string) => Effect.Effect<void>;
  }
>()("ec/orchestration-v2/ExecutionTelemetryMonitor") {}

export const makeExecutionTelemetryMonitor = Effect.fn("ExecutionTelemetryMonitor.make")(
  function* (): Effect.fn.Return<ExecutionTelemetryMonitor["Service"]> {
    const scopesRef = yield* Ref.make(new Map<string, MutableScopeState>());

    const startScope = Effect.fn("ExecutionTelemetryMonitor.startScope")(function* (
      scopeKey: string,
      options?: StartScopeOptions,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* Ref.update(scopesRef, (scopes) => {
        const scope = getOrCreateScope(scopes, scopeKey);
        if (scope.activeStartedAtMs === null) {
          scope.activeStartedAtMs = nowMs;
        }
        if (options?.mode !== undefined) {
          scope.mode = options.mode;
        }
        if (options?.usageSaver !== undefined) {
          scope.usageSaver = options.usageSaver;
        }
        return scopes;
      });
    });

    const finishScope = Effect.fn("ExecutionTelemetryMonitor.finishScope")(function* (
      scopeKey: string,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(scopesRef, (scopes) => {
        const scope = scopes.get(scopeKey);
        if (scope === undefined) {
          return [{ ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT }, scopes] as const;
        }
        if (scope.activeStartedAtMs !== null) {
          const elapsed = Math.max(0, Math.floor(nowMs - scope.activeStartedAtMs));
          scope.snapshot = {
            ...scope.snapshot,
            durationMs: Math.max(scope.snapshot.durationMs, elapsed),
          };
          scope.activeStartedAtMs = null;
        }
        return [{ ...scope.snapshot }, scopes] as const;
      });
    });

    const recordTokenUsage = Effect.fn("ExecutionTelemetryMonitor.recordTokenUsage")(function* (
      input: RecordTokenUsageInput,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(scopesRef, (scopes) => {
        const scope = getOrCreateScope(scopes, input.scopeKey);
        const rawInput = toNonNegativeInt(input.inputTokens);
        const rawCached = toNonNegativeInt(input.cachedInputTokens);
        const rawOutput = toNonNegativeInt(input.outputTokens);
        const rawReasoning = toNonNegativeInt(input.reasoningTokens);
        const computedCost = estimateTokenCostUsd({
          inputTokens: rawInput,
          cachedInputTokens: rawCached,
          outputTokens: rawOutput,
          reasoningTokens: rawReasoning,
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.rates !== undefined ? { rates: input.rates } : {}),
          ...(input.observedCostUsd !== undefined
            ? { observedCostUsd: input.observedCostUsd }
            : {}),
        });

        let deltaInput = rawInput;
        let deltaCached = rawCached;
        let deltaOutput = rawOutput;
        let deltaReasoning = rawReasoning;
        let deltaCost = computedCost;

        if (input.turnId !== undefined && input.turnId.length > 0) {
          // Track per-turn high-water marks so repeated streaming usage ticks never double-count.
          const markKey = `${input.agentId ?? "*"}::${input.turnId}`;
          const prev = scope.turnWatermarks.get(markKey);
          if (prev !== undefined) {
            deltaInput = Math.max(0, rawInput - prev.inputTokens);
            deltaCached = Math.max(0, rawCached - prev.cachedInputTokens);
            deltaOutput = Math.max(0, rawOutput - prev.outputTokens);
            deltaReasoning = Math.max(0, rawReasoning - prev.reasoningTokens);
            deltaCost = Math.max(0, roundUsd(computedCost - prev.costUsd));
            scope.turnWatermarks.set(markKey, {
              inputTokens: Math.max(prev.inputTokens, rawInput),
              cachedInputTokens: Math.max(prev.cachedInputTokens, rawCached),
              outputTokens: Math.max(prev.outputTokens, rawOutput),
              reasoningTokens: Math.max(prev.reasoningTokens, rawReasoning),
              costUsd: Math.max(prev.costUsd, computedCost),
            });
          } else {
            scope.turnWatermarks.set(markKey, {
              inputTokens: rawInput,
              cachedInputTokens: rawCached,
              outputTokens: rawOutput,
              reasoningTokens: rawReasoning,
              costUsd: computedCost,
            });
          }
        }

        const attributedTokens = deltaInput + Math.max(deltaOutput, deltaReasoning);
        const attribution = classifyTokenAttribution({
          ...(input.attribution !== undefined ? { attribution: input.attribution } : {}),
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.isRoot !== undefined ? { isRoot: input.isRoot } : {}),
          ...(input.category !== undefined ? { category: input.category } : {}),
        });

        applyDeltaToScopeAndAgent(scope, input.agentId, {
          inputTokens: deltaInput,
          cachedInputTokens: deltaCached,
          outputTokens: deltaOutput,
          reasoningTokens: deltaReasoning,
          estimatedCostUsd: deltaCost,
          ...(attribution === "coordination"
            ? { coordinationOverheadTokens: attributedTokens }
            : { directTokens: attributedTokens }),
        });

        return [materializeSnapshot(scope, nowMs), scopes] as const;
      });
    });

    const recordProviderTurnUsage = Effect.fn("ExecutionTelemetryMonitor.recordProviderTurnUsage")(
      function* (input: RecordProviderTurnUsageInput) {
        const extracted = extractTelemetryTokensFromTurn(input.turn);
        return yield* recordTokenUsage({
          scopeKey: input.scopeKey,
          ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.isRoot !== undefined ? { isRoot: input.isRoot } : {}),
          ...(input.attribution !== undefined ? { attribution: input.attribution } : {}),
          ...(input.category !== undefined ? { category: input.category } : {}),
          ...(input.rates !== undefined ? { rates: input.rates } : {}),
          inputTokens: extracted.inputTokens,
          cachedInputTokens: extracted.cachedInputTokens,
          outputTokens: extracted.outputTokens,
          reasoningTokens: extracted.reasoningTokens,
          model: extracted.model,
          ...(extracted.observedCostUsd !== undefined
            ? { observedCostUsd: extracted.observedCostUsd }
            : {}),
          turnId: input.turn.id,
        });
      },
    );

    const recordContextInjection = Effect.fn("ExecutionTelemetryMonitor.recordContextInjection")(
      function* (input: RecordContextInjectionInput) {
        const nowMs = yield* Clock.currentTimeMillis;
        return yield* Ref.modify(scopesRef, (scopes) => {
          const scope = getOrCreateScope(scopes, input.scopeKey);
          applyDeltaToScopeAndAgent(scope, input.agentId, {
            contextInjectionBytes: toNonNegativeInt(input.bytes),
            ...(input.overheadTokens !== undefined
              ? { coordinationOverheadTokens: toNonNegativeInt(input.overheadTokens) }
              : {}),
          });
          return [materializeSnapshot(scope, nowMs), scopes] as const;
        });
      },
    );

    const recordMcpToolCall = Effect.fn("ExecutionTelemetryMonitor.recordMcpToolCall")(function* (
      input: RecordMcpToolCallInput,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(scopesRef, (scopes) => {
        const scope = getOrCreateScope(scopes, input.scopeKey);
        const count = input.count === undefined ? 1 : toNonNegativeInt(input.count);
        applyDeltaToScopeAndAgent(scope, input.agentId, {
          mcpToolCallCount: count,
        });
        return [materializeSnapshot(scope, nowMs), scopes] as const;
      });
    });

    const recordAgentCommunication = Effect.fn(
      "ExecutionTelemetryMonitor.recordAgentCommunication",
    )(function* (input: RecordAgentCommunicationInput) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(scopesRef, (scopes) => {
        const scope = getOrCreateScope(scopes, input.scopeKey);
        applyDeltaToScopeAndAgent(scope, input.agentId, {
          agentCommunicationBytes: toNonNegativeInt(input.bytes),
          ...(input.overheadTokens !== undefined
            ? { coordinationOverheadTokens: toNonNegativeInt(input.overheadTokens) }
            : {}),
        });
        return [materializeSnapshot(scope, nowMs), scopes] as const;
      });
    });

    const recordFileRead = Effect.fn("ExecutionTelemetryMonitor.recordFileRead")(function* (
      input: RecordFileReadInput,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(scopesRef, (scopes) => {
        const scope = getOrCreateScope(scopes, input.scopeKey);
        const normalizedPath = normalizeFilePath(input.path);
        const key = `${normalizedPath}::${input.sliceKey ?? "*"}::${input.contentHash ?? ""}`;

        if (input.deduplicated === true) {
          scope.seenFileReads.add(key);
          applyDeltaToScopeAndAgent(scope, input.agentId, {
            deduplicatedReadCount: 1,
          });
        } else if (input.repeated === true || scope.seenFileReads.has(key)) {
          scope.seenFileReads.add(key);
          applyDeltaToScopeAndAgent(scope, input.agentId, {
            repeatedFileReadCount: 1,
          });
        } else {
          scope.seenFileReads.add(key);
        }

        return [materializeSnapshot(scope, nowMs), scopes] as const;
      });
    });

    const invalidateFileReads = Effect.fn("ExecutionTelemetryMonitor.invalidateFileReads")(
      function* (input: InvalidateFileReadsInput) {
        yield* Ref.update(scopesRef, (scopes) => {
          const scope = scopes.get(input.scopeKey);
          if (scope === undefined) return scopes;
          if (input.path === undefined) {
            scope.seenFileReads.clear();
            return scopes;
          }
          const prefix = `${normalizeFilePath(input.path)}::`;
          for (const key of scope.seenFileReads) {
            if (key.startsWith(prefix)) {
              scope.seenFileReads.delete(key);
            }
          }
          return scopes;
        });
      },
    );

    const recordDuration = Effect.fn("ExecutionTelemetryMonitor.recordDuration")(function* (
      input: RecordDurationInput,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(scopesRef, (scopes) => {
        const scope = getOrCreateScope(scopes, input.scopeKey);
        applyDeltaToScopeAndAgent(scope, input.agentId, {
          durationMs: toNonNegativeInt(input.durationMs),
        });
        return [materializeSnapshot(scope, nowMs), scopes] as const;
      });
    });

    const recordVerification = Effect.fn("ExecutionTelemetryMonitor.recordVerification")(function* (
      input: RecordVerificationInput,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(scopesRef, (scopes) => {
        const scope = getOrCreateScope(scopes, input.scopeKey);
        applyDeltaToScopeAndAgent(
          scope,
          input.agentId,
          input.passed ? { verificationPassCount: 1 } : { verificationFailCount: 1 },
        );
        return [materializeSnapshot(scope, nowMs), scopes] as const;
      });
    });

    const recordRecovery = Effect.fn("ExecutionTelemetryMonitor.recordRecovery")(function* (
      input: RecordRecoveryInput,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(scopesRef, (scopes) => {
        const scope = getOrCreateScope(scopes, input.scopeKey);
        applyDeltaToScopeAndAgent(scope, input.agentId, {
          recoveryCount: 1,
        });
        return [materializeSnapshot(scope, nowMs), scopes] as const;
      });
    });

    const recordRunOutcome = Effect.fn("ExecutionTelemetryMonitor.recordRunOutcome")(function* (
      input: RecordRunOutcomeTelemetryInput,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(scopesRef, (scopes) => {
        const scope = getOrCreateScope(scopes, input.scopeKey);
        applyDeltaToScopeAndAgent(scope, input.agentId, {
          ...(input.durationMs !== undefined
            ? { durationMs: toNonNegativeInt(input.durationMs) }
            : {}),
          ...(input.directTokens !== undefined
            ? { directTokens: toNonNegativeInt(input.directTokens) }
            : {}),
          ...(input.coordinationOverheadTokens !== undefined
            ? { coordinationOverheadTokens: toNonNegativeInt(input.coordinationOverheadTokens) }
            : {}),
          ...(input.recovered === true ? { recoveryCount: 1 } : {}),
        });
        return [materializeSnapshot(scope, nowMs), scopes] as const;
      });
    });

    const getSnapshot = Effect.fn("ExecutionTelemetryMonitor.getSnapshot")(function* (
      scopeKey: string,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      const scopes = yield* Ref.get(scopesRef);
      return materializeSnapshot(scopes.get(scopeKey), nowMs);
    });

    const getAgentSnapshot = Effect.fn("ExecutionTelemetryMonitor.getAgentSnapshot")(function* (
      scopeKey: string,
      agentId: string,
    ) {
      const scopes = yield* Ref.get(scopesRef);
      const snapshot = scopes.get(scopeKey)?.agents.get(agentId);
      return snapshot !== undefined ? { ...snapshot } : { ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT };
    });

    const getAgentSnapshots = Effect.fn("ExecutionTelemetryMonitor.getAgentSnapshots")(function* (
      scopeKey: string,
    ) {
      const scopes = yield* Ref.get(scopesRef);
      const scope = scopes.get(scopeKey);
      if (scope === undefined) return {};
      const out: Record<string, ExecutionTelemetrySnapshot> = {};
      for (const [agentId, snapshot] of scope.agents) {
        out[agentId] = { ...snapshot };
      }
      return out;
    });

    const evaluateBudget = Effect.fn("ExecutionTelemetryMonitor.evaluateBudget")(function* (input: {
      readonly scopeKey: string;
      readonly usageSaver?: UsageSaverSettings;
      readonly isVerificationStep?: boolean;
    }) {
      const nowMs = yield* Clock.currentTimeMillis;
      const scopes = yield* Ref.get(scopesRef);
      const scope = scopes.get(input.scopeKey);
      const snapshot = materializeSnapshot(scope, nowMs);
      const effectiveUsageSaver =
        input.usageSaver ?? scope?.usageSaver ?? DEFAULT_USAGE_SAVER_SETTINGS;
      return evaluateExecutionBudgetStatus({
        snapshot,
        usageSaver: effectiveUsageSaver,
        ...(input.isVerificationStep !== undefined
          ? { isVerificationStep: input.isVerificationStep }
          : {}),
      });
    });

    const observeAdaptiveCounters = Effect.fn("ExecutionTelemetryMonitor.observeAdaptiveCounters")(
      function* (scopeKey: string): Effect.fn.Return<AdaptiveCounterObservation> {
        const nowMs = yield* Clock.currentTimeMillis;
        const scopes = yield* Ref.get(scopesRef);
        const observedScope = scopes.get(scopeKey);
        if (observedScope === undefined) {
          return {
            scopeKey,
            generation: null,
            snapshot: { ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT },
            capturedVerificationFailCount: 0,
            capturedRepeatedFileReadCount: 0,
            verificationFailDelta: 0,
            repeatedFileReadDelta: 0,
            readPendingDeltas: () =>
              Effect.succeed({ verificationFailCount: 0, repeatedFileReadCount: 0 }),
            acknowledge: () => Effect.void,
          };
        }
        const snapshot = materializeSnapshot(observedScope, nowMs);
        const capturedVerificationFailCount = snapshot.verificationFailCount;
        const capturedRepeatedFileReadCount = snapshot.repeatedFileReadCount;
        const verificationFailDelta = Math.max(
          0,
          capturedVerificationFailCount - observedScope.consumedVerificationFailCount,
        );
        const repeatedFileReadDelta = Math.max(
          0,
          capturedRepeatedFileReadCount - observedScope.consumedRepeatedFileReadCount,
        );
        return {
          scopeKey,
          generation: observedScope.generation,
          snapshot,
          capturedVerificationFailCount,
          capturedRepeatedFileReadCount,
          verificationFailDelta,
          repeatedFileReadDelta,
          readPendingDeltas: () =>
            Ref.get(scopesRef).pipe(
              Effect.map(() => ({
                verificationFailCount: Math.max(
                  0,
                  capturedVerificationFailCount - observedScope.consumedVerificationFailCount,
                ),
                repeatedFileReadCount: Math.max(
                  0,
                  capturedRepeatedFileReadCount - observedScope.consumedRepeatedFileReadCount,
                ),
              })),
            ),
          acknowledge: () =>
            Ref.update(scopesRef, (currentScopes) => {
              observedScope.consumedVerificationFailCount = Math.max(
                observedScope.consumedVerificationFailCount,
                capturedVerificationFailCount,
              );
              observedScope.consumedRepeatedFileReadCount = Math.max(
                observedScope.consumedRepeatedFileReadCount,
                capturedRepeatedFileReadCount,
              );
              return currentScopes;
            }),
        };
      },
    );

    const resetScope = Effect.fn("ExecutionTelemetryMonitor.resetScope")(function* (
      scopeKey: string,
    ) {
      yield* Ref.update(scopesRef, (scopes) => {
        scopes.delete(scopeKey);
        return scopes;
      });
    });

    return ExecutionTelemetryMonitor.of({
      startScope,
      finishScope,
      recordTokenUsage,
      recordProviderTurnUsage,
      recordContextInjection,
      recordMcpToolCall,
      recordAgentCommunication,
      recordFileRead,
      invalidateFileReads,
      recordDuration,
      recordVerification,
      recordRecovery,
      recordRunOutcome,
      getSnapshot,
      observeAdaptiveCounters,
      getAgentSnapshot,
      getAgentSnapshots,
      evaluateBudget,
      resetScope,
    });
  },
);

export const makeNoopExecutionTelemetryMonitor = (): ExecutionTelemetryMonitor["Service"] => {
  const noopVoid = () => Effect.void;
  const noopSnapshot = () => Effect.succeed({ ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT });
  const noopObserveAdaptiveCounters = (
    scopeKey: string,
  ): Effect.Effect<AdaptiveCounterObservation> =>
    Effect.succeed({
      scopeKey,
      generation: null,
      snapshot: { ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT },
      capturedVerificationFailCount: 0,
      capturedRepeatedFileReadCount: 0,
      verificationFailDelta: 0,
      repeatedFileReadDelta: 0,
      readPendingDeltas: () =>
        Effect.succeed({ verificationFailCount: 0, repeatedFileReadCount: 0 }),
      acknowledge: () => Effect.void,
    });
  const noopAgentSnapshots = () =>
    Effect.succeed<Readonly<Record<string, ExecutionTelemetrySnapshot>>>({});
  const noopEvaluateBudget = (input: {
    readonly scopeKey: string;
    readonly usageSaver?: UsageSaverSettings;
    readonly isVerificationStep?: boolean;
  }) =>
    Effect.succeed(
      evaluateExecutionBudgetStatus({
        snapshot: EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
        ...(input.usageSaver !== undefined ? { usageSaver: input.usageSaver } : {}),
        ...(input.isVerificationStep !== undefined
          ? { isVerificationStep: input.isVerificationStep }
          : {}),
      }),
    );

  return ExecutionTelemetryMonitor.of({
    startScope: noopVoid,
    finishScope: noopSnapshot,
    recordTokenUsage: noopSnapshot,
    recordProviderTurnUsage: noopSnapshot,
    recordContextInjection: noopSnapshot,
    recordMcpToolCall: noopSnapshot,
    recordAgentCommunication: noopSnapshot,
    recordFileRead: noopSnapshot,
    invalidateFileReads: noopVoid,
    recordDuration: noopSnapshot,
    recordVerification: noopSnapshot,
    recordRecovery: noopSnapshot,
    recordRunOutcome: noopSnapshot,
    getSnapshot: noopSnapshot,
    observeAdaptiveCounters: noopObserveAdaptiveCounters,
    getAgentSnapshot: noopSnapshot,
    getAgentSnapshots: noopAgentSnapshots,
    evaluateBudget: noopEvaluateBudget,
    resetScope: noopVoid,
  });
};

export const ExecutionTelemetryMonitorLive: Layer.Layer<ExecutionTelemetryMonitor> = Layer.effect(
  ExecutionTelemetryMonitor,
  makeExecutionTelemetryMonitor(),
);

export const ExecutionTelemetryMonitorNoop: Layer.Layer<ExecutionTelemetryMonitor> = Layer.succeed(
  ExecutionTelemetryMonitor,
  makeNoopExecutionTelemetryMonitor(),
);
