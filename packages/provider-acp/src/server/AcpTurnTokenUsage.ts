import type { OrchestrationV2ProviderTurnTokenUsage } from "@egresscode/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";

interface NormalizedAcpUsageCounters {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number | undefined;
  readonly cachedWriteTokens: number | undefined;
  readonly thoughtTokens: number | undefined;
}

interface MutableAcpUsageCounters {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number | undefined;
  cachedWriteTokens: number | undefined;
  thoughtTokens: number | undefined;
}

export interface AcpTurnTokenUsageAccumulator {
  readonly keyedSteps: Map<string, NormalizedAcpUsageCounters>;
  readonly unkeyedTotals: MutableAcpUsageCounters;
  cumulativeFloor: NormalizedAcpUsageCounters | undefined;
  lastStepSignature: string | undefined;
  observed: boolean;
}

function asMetadataRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyStepId(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

const STEP_ID_KEYS = [
  "cognition.ai/stepId",
  "cognition.ai/requestId",
  "cognition.ai/inferenceId",
  "cognition.ai/messageId",
  "cognition.ai/turnStepId",
  "stepId",
  "requestId",
  "inferenceId",
  "messageId",
  "responseId",
  "callId",
] as const;

function extractAcpUsageStepMeta(metaValue: unknown): {
  readonly stepId: string | undefined;
  readonly cumulative: boolean;
} {
  const meta = asMetadataRecord(metaValue);
  if (meta === undefined) {
    return { stepId: undefined, cumulative: false };
  }
  const nested = asMetadataRecord(meta.usage);
  let stepId: string | undefined;
  for (const key of STEP_ID_KEYS) {
    stepId = nonEmptyStepId(meta[key]) ?? nonEmptyStepId(nested?.[key]);
    if (stepId !== undefined) break;
  }
  const cumulative =
    meta["cognition.ai/cumulative"] === true ||
    meta.cumulative === true ||
    nested?.cumulative === true ||
    meta.usageScope === "turn" ||
    meta.scope === "turn" ||
    nested?.usageScope === "turn" ||
    nested?.scope === "turn";
  return { stepId, cumulative };
}

function clampSubset(value: number | null | undefined, parent: number): number | undefined {
  if (value == null) return undefined;
  return Math.min(Math.max(0, Math.trunc(value)), parent);
}

export function normalizeAcpUsageCounters(
  usage: EffectAcpSchema.Usage,
  geminiUsage = false,
): NormalizedAcpUsageCounters {
  const rawInput = Math.max(0, Math.trunc(usage.inputTokens));
  const rawOutput = Math.max(0, Math.trunc(usage.outputTokens));
  let inputTokens = rawInput;
  let outputTokens = rawOutput;
  if (geminiUsage) {
    const cachedReadTokens = usage.cachedReadTokens ?? 0;
    const thoughtTokens = usage.thoughtTokens ?? 0;
    const totalTokens = usage.totalTokens;
    const totalMatchesInclusiveInputWithThoughts =
      thoughtTokens > 0 && totalTokens > 0 && totalTokens === rawInput + rawOutput + thoughtTokens;
    const inputExcludesCached =
      cachedReadTokens > 0 &&
      (rawInput < cachedReadTokens ||
        (!totalMatchesInclusiveInputWithThoughts &&
          totalTokens > 0 &&
          totalTokens >= rawInput + cachedReadTokens + rawOutput));
    inputTokens = inputExcludesCached ? rawInput + cachedReadTokens : rawInput;
    const outputExcludesThoughts =
      thoughtTokens > 0 &&
      (rawOutput < thoughtTokens ||
        (totalTokens > 0 && totalTokens >= inputTokens + rawOutput + thoughtTokens));
    outputTokens = outputExcludesThoughts ? rawOutput + thoughtTokens : rawOutput;
  }
  const cachedReadTokens = clampSubset(usage.cachedReadTokens, inputTokens);
  const cachedWriteTokens = clampSubset(
    usage.cachedWriteTokens,
    inputTokens - (cachedReadTokens ?? 0),
  );
  const thoughtTokens = clampSubset(usage.thoughtTokens, outputTokens);
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
  };
}

function addOptionalCount(
  current: number | undefined,
  delta: number | undefined,
): number | undefined {
  if (delta === undefined) return current;
  return (current ?? 0) + delta;
}

function maxOptionalCount(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.max(left, right);
}

function maxUsageCounters(
  left: NormalizedAcpUsageCounters,
  right: NormalizedAcpUsageCounters,
): NormalizedAcpUsageCounters {
  const inputTokens = Math.max(left.inputTokens, right.inputTokens);
  const outputTokens = Math.max(left.outputTokens, right.outputTokens);
  const cachedReadTokens = clampSubset(
    maxOptionalCount(left.cachedReadTokens, right.cachedReadTokens),
    inputTokens,
  );
  const cachedWriteTokens = clampSubset(
    maxOptionalCount(left.cachedWriteTokens, right.cachedWriteTokens),
    inputTokens - (cachedReadTokens ?? 0),
  );
  const thoughtTokens = clampSubset(
    maxOptionalCount(left.thoughtTokens, right.thoughtTokens),
    outputTokens,
  );
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
  };
}

function toAcpSchemaUsage(counters: NormalizedAcpUsageCounters): EffectAcpSchema.Usage {
  return {
    inputTokens: counters.inputTokens,
    outputTokens: counters.outputTokens,
    totalTokens: counters.inputTokens + counters.outputTokens,
    ...(counters.cachedReadTokens === undefined
      ? {}
      : { cachedReadTokens: counters.cachedReadTokens }),
    ...(counters.cachedWriteTokens === undefined
      ? {}
      : { cachedWriteTokens: counters.cachedWriteTokens }),
    ...(counters.thoughtTokens === undefined ? {} : { thoughtTokens: counters.thoughtTokens }),
  };
}

function stepSignature(used: number, counters: NormalizedAcpUsageCounters): string {
  return [
    used,
    counters.inputTokens,
    counters.outputTokens,
    counters.cachedReadTokens ?? "",
    counters.cachedWriteTokens ?? "",
    counters.thoughtTokens ?? "",
  ].join(":");
}

export function createAcpTurnTokenUsageAccumulator(): AcpTurnTokenUsageAccumulator {
  return {
    keyedSteps: new Map(),
    unkeyedTotals: {
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: undefined,
      cachedWriteTokens: undefined,
      thoughtTokens: undefined,
    },
    cumulativeFloor: undefined,
    lastStepSignature: undefined,
    observed: false,
  };
}

function computeAccumulatedCounters(
  accumulator: AcpTurnTokenUsageAccumulator,
): NormalizedAcpUsageCounters {
  let inputTokens = accumulator.unkeyedTotals.inputTokens;
  let outputTokens = accumulator.unkeyedTotals.outputTokens;
  let cachedReadTokens = accumulator.unkeyedTotals.cachedReadTokens;
  let cachedWriteTokens = accumulator.unkeyedTotals.cachedWriteTokens;
  let thoughtTokens = accumulator.unkeyedTotals.thoughtTokens;

  for (const step of accumulator.keyedSteps.values()) {
    inputTokens += step.inputTokens;
    outputTokens += step.outputTokens;
    cachedReadTokens = addOptionalCount(cachedReadTokens, step.cachedReadTokens);
    cachedWriteTokens = addOptionalCount(cachedWriteTokens, step.cachedWriteTokens);
    thoughtTokens = addOptionalCount(thoughtTokens, step.thoughtTokens);
  }

  const summed: NormalizedAcpUsageCounters = {
    inputTokens,
    outputTokens,
    cachedReadTokens: clampSubset(cachedReadTokens, inputTokens),
    cachedWriteTokens: clampSubset(
      cachedWriteTokens,
      inputTokens - (clampSubset(cachedReadTokens, inputTokens) ?? 0),
    ),
    thoughtTokens: clampSubset(thoughtTokens, outputTokens),
  };

  return accumulator.cumulativeFloor === undefined
    ? summed
    : maxUsageCounters(summed, accumulator.cumulativeFloor);
}

export function getAcpAccumulatedUsage(
  accumulator: AcpTurnTokenUsageAccumulator | undefined,
): EffectAcpSchema.Usage | undefined {
  if (accumulator === undefined || !accumulator.observed) {
    return undefined;
  }
  return toAcpSchemaUsage(computeAccumulatedCounters(accumulator));
}

export function recordAcpUsageUpdate(
  accumulator: AcpTurnTokenUsageAccumulator,
  input: {
    readonly usage: EffectAcpSchema.Usage;
    readonly used: number;
    readonly size: number;
    readonly _meta?: unknown;
    readonly updatedAt: string;
    readonly geminiUsage?: boolean;
  },
): {
  readonly stepTokenUsage: OrchestrationV2ProviderTurnTokenUsage;
  readonly turnTokenUsage: OrchestrationV2ProviderTurnTokenUsage;
  readonly cumulativeUsage: EffectAcpSchema.Usage;
} {
  const stepCounters = normalizeAcpUsageCounters(input.usage, input.geminiUsage === true);
  const { stepId, cumulative } = extractAcpUsageStepMeta(input._meta);
  const signature = stepSignature(input.used, stepCounters);

  if (cumulative) {
    accumulator.cumulativeFloor =
      accumulator.cumulativeFloor === undefined
        ? stepCounters
        : maxUsageCounters(accumulator.cumulativeFloor, stepCounters);
    accumulator.lastStepSignature = signature;
  } else if (stepId !== undefined) {
    const existing = accumulator.keyedSteps.get(stepId);
    accumulator.keyedSteps.set(
      stepId,
      existing === undefined ? stepCounters : maxUsageCounters(existing, stepCounters),
    );
    accumulator.lastStepSignature = signature;
  } else if (signature !== accumulator.lastStepSignature) {
    accumulator.unkeyedTotals.inputTokens += stepCounters.inputTokens;
    accumulator.unkeyedTotals.outputTokens += stepCounters.outputTokens;
    accumulator.unkeyedTotals.cachedReadTokens = addOptionalCount(
      accumulator.unkeyedTotals.cachedReadTokens,
      stepCounters.cachedReadTokens,
    );
    accumulator.unkeyedTotals.cachedWriteTokens = addOptionalCount(
      accumulator.unkeyedTotals.cachedWriteTokens,
      stepCounters.cachedWriteTokens,
    );
    accumulator.unkeyedTotals.thoughtTokens = addOptionalCount(
      accumulator.unkeyedTotals.thoughtTokens,
      stepCounters.thoughtTokens,
    );
    accumulator.lastStepSignature = signature;
  }

  accumulator.observed = true;
  const accumulatedCounters = computeAccumulatedCounters(accumulator);
  const usedTokens =
    input.used > 0 ? input.used : stepCounters.inputTokens + stepCounters.outputTokens;
  const maxTokensPart = input.size > 0 ? { maxTokens: input.size } : {};

  const stepTokenUsage: OrchestrationV2ProviderTurnTokenUsage = {
    usedTokens,
    ...maxTokensPart,
    inputTokens: stepCounters.inputTokens,
    ...(stepCounters.cachedReadTokens === undefined
      ? {}
      : { cachedInputTokens: stepCounters.cachedReadTokens }),
    outputTokens: stepCounters.outputTokens,
    ...(stepCounters.thoughtTokens === undefined
      ? {}
      : { reasoningOutputTokens: stepCounters.thoughtTokens }),
    updatedAt: input.updatedAt,
  };

  const turnTokenUsage: OrchestrationV2ProviderTurnTokenUsage = {
    usedTokens,
    ...maxTokensPart,
    inputTokens: accumulatedCounters.inputTokens,
    ...(accumulatedCounters.cachedReadTokens === undefined
      ? {}
      : { cachedInputTokens: accumulatedCounters.cachedReadTokens }),
    outputTokens: accumulatedCounters.outputTokens,
    ...(accumulatedCounters.thoughtTokens === undefined
      ? {}
      : { reasoningOutputTokens: accumulatedCounters.thoughtTokens }),
    updatedAt: input.updatedAt,
  };

  return {
    stepTokenUsage,
    turnTokenUsage,
    cumulativeUsage: toAcpSchemaUsage(accumulatedCounters),
  };
}

export function recordAcpPromptUsage(
  accumulator: AcpTurnTokenUsageAccumulator,
  promptUsage: EffectAcpSchema.Usage,
  geminiUsage = false,
): EffectAcpSchema.Usage {
  const normalizedPrompt = normalizeAcpUsageCounters(promptUsage, geminiUsage);
  accumulator.cumulativeFloor =
    accumulator.cumulativeFloor === undefined
      ? normalizedPrompt
      : maxUsageCounters(accumulator.cumulativeFloor, normalizedPrompt);
  accumulator.observed = true;
  return toAcpSchemaUsage(computeAccumulatedCounters(accumulator));
}
