import type * as EffectAcpSchema from "effect-acp/compat";

export interface AcpTurnUsageAccumulator {
  readonly steps: Map<string, EffectAcpSchema.Usage>;
  currentUnkeyedEpoch: number;
  lastUnkeyedHasSample: boolean;
  lastUnkeyedRawUsage: EffectAcpSchema.Usage | undefined;
  sawStepBoundarySinceLastUnkeyed: boolean;
}

const STEP_ID_BASE_KEYS = [
  "request_id",
  "requestId",
  "step_id",
  "stepId",
  "inference_id",
  "inferenceId",
  "turn_step_id",
  "turnStepId",
  "message_id",
  "messageId",
  "streamingMessageId",
  "id",
] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeStepIdValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function pickStepIdFromRecord(record: Record<string, unknown> | undefined): string | undefined {
  if (record === undefined) return undefined;
  for (const key of STEP_ID_BASE_KEYS) {
    const cognitionValue = normalizeStepIdValue(record[`cognition.ai/${key}`]);
    if (cognitionValue !== undefined) return cognitionValue;
  }
  for (const key of STEP_ID_BASE_KEYS) {
    const value = normalizeStepIdValue(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Extracts a per-inference step/request identifier from `usage_update._meta` or `notification._meta`. */
export function acpUsageStepIdFromNotification(
  notification: EffectAcpSchema.SessionNotification,
): string | undefined {
  const updateMeta = asRecord(
    "_meta" in notification.update ? notification.update._meta : undefined,
  );
  const nestedUsageMeta = asRecord(updateMeta?.usage);
  const notificationMeta = asRecord(notification._meta);
  return (
    pickStepIdFromRecord(updateMeta) ??
    pickStepIdFromRecord(nestedUsageMeta) ??
    pickStepIdFromRecord(notificationMeta)
  );
}

/** Updates that separate discrete unkeyed inference steps within a single ACP prompt turn. */
export function isAcpUsageStepBoundaryUpdate(
  sessionUpdate: EffectAcpSchema.SessionUpdate["sessionUpdate"],
): boolean {
  switch (sessionUpdate) {
    case "tool_call":
    case "tool_call_update":
    case "agent_message_chunk":
    case "agent_message":
    case "agent_thought_chunk":
    case "agent_thought":
      return true;
    default:
      return false;
  }
}

export function markAcpTurnUsageStepBoundary(
  accumulators: Map<string, AcpTurnUsageAccumulator>,
  sessionId: string,
): void {
  const accumulator = accumulators.get(sessionId);
  if (accumulator !== undefined && accumulator.lastUnkeyedHasSample) {
    accumulator.sawStepBoundarySinceLastUnkeyed = true;
  }
}

function sameUsageSnapshot(
  left: EffectAcpSchema.Usage | undefined,
  right: EffectAcpSchema.Usage,
): boolean {
  if (left === undefined) return false;
  return (
    left.inputTokens === right.inputTokens &&
    left.outputTokens === right.outputTokens &&
    left.totalTokens === right.totalTokens &&
    (left.cachedReadTokens ?? undefined) === (right.cachedReadTokens ?? undefined) &&
    (left.cachedWriteTokens ?? undefined) === (right.cachedWriteTokens ?? undefined) &&
    (left.thoughtTokens ?? undefined) === (right.thoughtTokens ?? undefined)
  );
}

function isNonMonotonicUsageSnapshot(
  previous: EffectAcpSchema.Usage | undefined,
  next: EffectAcpSchema.Usage,
): boolean {
  if (previous === undefined) return false;
  return (
    next.inputTokens < previous.inputTokens ||
    next.outputTokens < previous.outputTokens ||
    (next.cachedReadTokens ?? 0) < (previous.cachedReadTokens ?? 0) ||
    (next.cachedWriteTokens ?? 0) < (previous.cachedWriteTokens ?? 0) ||
    (next.thoughtTokens ?? 0) < (previous.thoughtTokens ?? 0)
  );
}

function sumStepUsages(steps: Iterable<EffectAcpSchema.Usage>): EffectAcpSchema.Usage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let hasCachedRead = false;
  let cachedWriteTokens = 0;
  let hasCachedWrite = false;
  let thoughtTokens = 0;
  let hasThought = false;
  for (const step of steps) {
    inputTokens += step.inputTokens;
    outputTokens += step.outputTokens;
    if (step.cachedReadTokens != null) {
      cachedReadTokens += step.cachedReadTokens;
      hasCachedRead = true;
    }
    if (step.cachedWriteTokens != null) {
      cachedWriteTokens += step.cachedWriteTokens;
      hasCachedWrite = true;
    }
    if (step.thoughtTokens != null) {
      thoughtTokens += step.thoughtTokens;
      hasThought = true;
    }
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(hasCachedRead ? { cachedReadTokens } : {}),
    ...(hasCachedWrite ? { cachedWriteTokens } : {}),
    ...(hasThought ? { thoughtTokens } : {}),
  };
}

/**
 * Records a `usage_update` snapshot for a turn session and returns the cumulative turn usage.
 * Keyed updates replace the matching `stepId` entry; unkeyed updates advance across step
 * boundaries or non-monotonic snapshots while deduplicating identical re-emissions.
 */
export function recordAcpTurnUsageUpdate(input: {
  readonly accumulators: Map<string, AcpTurnUsageAccumulator>;
  readonly sessionId: string;
  readonly rawUsage: EffectAcpSchema.Usage;
  readonly normalizedUsage: EffectAcpSchema.Usage;
  readonly stepId?: string | undefined;
}): EffectAcpSchema.Usage {
  let accumulator = input.accumulators.get(input.sessionId);
  if (accumulator === undefined) {
    accumulator = {
      steps: new Map(),
      currentUnkeyedEpoch: 0,
      lastUnkeyedHasSample: false,
      lastUnkeyedRawUsage: undefined,
      sawStepBoundarySinceLastUnkeyed: false,
    };
    input.accumulators.set(input.sessionId, accumulator);
  }
  if (input.stepId !== undefined) {
    accumulator.steps.set(`id:${input.stepId}`, input.normalizedUsage);
  } else if (sameUsageSnapshot(accumulator.lastUnkeyedRawUsage, input.rawUsage)) {
    accumulator.steps.set(`epoch:${accumulator.currentUnkeyedEpoch}`, input.normalizedUsage);
  } else if (!accumulator.lastUnkeyedHasSample) {
    accumulator.steps.set(`epoch:${accumulator.currentUnkeyedEpoch}`, input.normalizedUsage);
    accumulator.lastUnkeyedHasSample = true;
    accumulator.lastUnkeyedRawUsage = input.rawUsage;
    accumulator.sawStepBoundarySinceLastUnkeyed = false;
  } else if (
    accumulator.sawStepBoundarySinceLastUnkeyed ||
    isNonMonotonicUsageSnapshot(accumulator.lastUnkeyedRawUsage, input.rawUsage)
  ) {
    accumulator.currentUnkeyedEpoch += 1;
    accumulator.steps.set(`epoch:${accumulator.currentUnkeyedEpoch}`, input.normalizedUsage);
    accumulator.lastUnkeyedRawUsage = input.rawUsage;
    accumulator.sawStepBoundarySinceLastUnkeyed = false;
  } else {
    accumulator.steps.set(`epoch:${accumulator.currentUnkeyedEpoch}`, input.normalizedUsage);
    accumulator.lastUnkeyedRawUsage = input.rawUsage;
  }
  return sumStepUsages(accumulator.steps.values());
}
