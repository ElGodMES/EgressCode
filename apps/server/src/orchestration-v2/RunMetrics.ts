import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
  ResolvedExecutionMode,
  RunId,
  ThreadId,
  UsageSaverMode,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";

import { normalizeModelMetricLabel } from "../observability/Attributes.ts";
import {
  metricAttributes,
  runDuration,
  runQueueWait,
  runsTotal,
} from "../observability/Metrics.ts";
import {
  classifyTokenAttribution,
  extractTelemetryTokensFromTurn,
  type ExecutionTelemetryAttribution,
  type ExecutionTelemetryCategory,
  type ExecutionTelemetryMonitor,
} from "./ExecutionTelemetryMonitor.ts";

const adaptiveRunsTotal = Metric.counter("ec_adaptive_runs_total", {
  description: "Finished runs labelled by resolved adaptive execution mode and outcome.",
});

const adaptiveRunDuration = Metric.timer("ec_adaptive_run_duration", {
  description: "Duration of finished runs labelled by resolved adaptive execution mode.",
});

const adaptiveTurnsTotal = Metric.counter("ec_adaptive_turns_total", {
  description: "Provider turns recorded with adaptive execution telemetry.",
});

const adaptiveTurnDuration = Metric.timer("ec_adaptive_turn_duration", {
  description: "Duration of provider turns recorded with adaptive execution telemetry.",
});

const adaptiveDirectTokensTotal = Metric.counter("ec_adaptive_direct_tokens_total", {
  description: "Direct execution tokens attributed to root or worker implementation.",
});

const adaptiveOverheadTokensTotal = Metric.counter("ec_adaptive_overhead_tokens_total", {
  description: "Coordination overhead tokens attributed to planning, orchestration, or handoffs.",
});

const REMEMBERED_RUNS = 4096;
// A rollback rewrites runs that already finished, stamping the rollback time as their completion,
// so it is not counted as an outcome. Declared here because ThreadManagementService imports
// EventSink.
const OUTCOMES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export interface AdaptiveRunOutcomeMetadata {
  readonly executionMode?: ResolvedExecutionMode;
  readonly usageSaverMode?: UsageSaverMode;
  readonly scopeKey?: string;
  readonly agentId?: string;
  readonly role?: string | null;
  readonly directTokens?: number;
  readonly coordinationOverheadTokens?: number;
}

export interface RunOutcomeAdaptiveTelemetryEvent {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly scopeKey: string;
  readonly agentId?: string;
  readonly role?: string | null;
  readonly provider: string;
  readonly modelFamily: string | undefined;
  readonly outcome: OrchestrationV2Run["status"];
  readonly delegated: boolean;
  readonly durationMs: number | undefined;
  readonly queueWaitMs: number | undefined;
  readonly executionMode?: ResolvedExecutionMode;
  readonly usageSaverMode?: UsageSaverMode;
  readonly directTokens?: number;
  readonly coordinationOverheadTokens?: number;
}

export interface RunOutcomeRecorderOptions<E2 = never, E3 = never> {
  readonly resolveAdaptiveMetadata?: (input: {
    readonly run: OrchestrationV2Run;
    readonly threadId: ThreadId;
    readonly delegated: boolean;
  }) => Effect.Effect<AdaptiveRunOutcomeMetadata | undefined, E2>;
  readonly onAdaptiveTelemetry?: (
    event: RunOutcomeAdaptiveTelemetryEvent,
  ) => Effect.Effect<void, E3>;
  readonly telemetryMonitor?: ExecutionTelemetryMonitor["Service"];
}

export interface RunOutcome {
  readonly runId: RunId;
  readonly attributes: ReturnType<typeof metricAttributes>;
  readonly queueWait: Duration.Duration | undefined;
  readonly duration: Duration.Duration | undefined;
  readonly adaptiveTelemetry?: RunOutcomeAdaptiveTelemetryEvent;
}

export interface AdaptiveTurnTelemetryEvent {
  readonly scopeKey: string;
  readonly turnId: string;
  readonly status: OrchestrationV2ProviderTurn["status"];
  readonly provider?: string;
  readonly modelFamily: string | undefined;
  readonly executionMode?: ResolvedExecutionMode;
  readonly usageSaverMode?: UsageSaverMode;
  readonly agentId?: string;
  readonly role?: string | null;
  readonly attribution: ExecutionTelemetryAttribution;
  readonly durationMs: number | undefined;
  readonly directTokens: number;
  readonly coordinationOverheadTokens: number;
}

export interface RecordAdaptiveTurnMetricsInput<E = never> {
  readonly scopeKey: string;
  readonly turn: Pick<
    OrchestrationV2ProviderTurn,
    "id" | "status" | "startedAt" | "completedAt" | "tokenUsage" | "turnTokenUsage" | "model"
  >;
  readonly provider?: string;
  readonly executionMode?: ResolvedExecutionMode;
  readonly usageSaverMode?: UsageSaverMode;
  readonly agentId?: string;
  readonly role?: string | null;
  readonly isRoot?: boolean;
  readonly attribution?: ExecutionTelemetryAttribution;
  readonly category?: ExecutionTelemetryCategory;
  readonly telemetryMonitor?: ExecutionTelemetryMonitor["Service"];
  readonly onAdaptiveTurnTelemetry?: (event: AdaptiveTurnTelemetryEvent) => Effect.Effect<void, E>;
}

/**
 * Records adaptive metrics for a provider turn and optionally forwards token/duration telemetry
 * to an `ExecutionTelemetryMonitor` or custom hook without failing the caller.
 */
export const recordAdaptiveTurnMetrics = Effect.fn("RunMetrics.recordAdaptiveTurnMetrics")(
  function* <E = never>(input: RecordAdaptiveTurnMetricsInput<E>) {
    const extracted = extractTelemetryTokensFromTurn(input.turn);
    const attribution = classifyTokenAttribution({
      ...(input.attribution !== undefined ? { attribution: input.attribution } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.isRoot !== undefined ? { isRoot: input.isRoot } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
    });
    const totalTurnTokens =
      extracted.inputTokens + Math.max(extracted.outputTokens, extracted.reasoningTokens);
    const directTokens = attribution === "direct" ? totalTurnTokens : 0;
    const coordinationOverheadTokens = attribution === "coordination" ? totalTurnTokens : 0;
    const duration =
      input.turn.startedAt !== null && input.turn.completedAt !== null
        ? DateTime.distance(input.turn.startedAt, input.turn.completedAt)
        : undefined;
    const durationMs =
      duration === undefined ? undefined : Math.max(0, Math.floor(Duration.toMillis(duration)));
    const modelFamily = normalizeModelMetricLabel(extracted.model);

    const attrs = metricAttributes({
      provider: input.provider,
      modelFamily,
      mode: input.executionMode,
      usageSaver: input.usageSaverMode,
      status: input.turn.status,
      attribution,
    });

    yield* Metric.update(Metric.withAttributes(adaptiveTurnsTotal, attrs), 1);
    if (duration !== undefined) {
      yield* Metric.update(Metric.withAttributes(adaptiveTurnDuration, attrs), duration);
    }
    if (directTokens > 0) {
      yield* Metric.update(Metric.withAttributes(adaptiveDirectTokensTotal, attrs), directTokens);
    }
    if (coordinationOverheadTokens > 0) {
      yield* Metric.update(
        Metric.withAttributes(adaptiveOverheadTokensTotal, attrs),
        coordinationOverheadTokens,
      );
    }

    if (input.telemetryMonitor !== undefined) {
      yield* input.telemetryMonitor.recordProviderTurnUsage({
        scopeKey: input.scopeKey,
        ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.isRoot !== undefined ? { isRoot: input.isRoot } : {}),
        attribution,
        ...(input.category !== undefined ? { category: input.category } : {}),
        turn: input.turn,
      });
      if (durationMs !== undefined && durationMs > 0) {
        yield* input.telemetryMonitor.recordDuration({
          scopeKey: input.scopeKey,
          ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
          durationMs,
        });
      }
    }

    const event: AdaptiveTurnTelemetryEvent = {
      scopeKey: input.scopeKey,
      turnId: input.turn.id,
      status: input.turn.status,
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      modelFamily,
      ...(input.executionMode !== undefined ? { executionMode: input.executionMode } : {}),
      ...(input.usageSaverMode !== undefined ? { usageSaverMode: input.usageSaverMode } : {}),
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      attribution,
      durationMs,
      directTokens,
      coordinationOverheadTokens,
    };

    if (input.onAdaptiveTurnTelemetry !== undefined) {
      yield* input.onAdaptiveTurnTelemetry(event).pipe(Effect.ignore);
    }

    return event;
  },
);

/**
 * Finished runs can change again; deduplicate outcomes and use lineage for first subagent runs.
 * A failed lineage lookup must not block commit or publication.
 * `prepare` must read inside the write transaction; `record` must do no I/O under the publish lane,
 * or it can deadlock with a writer holding the connection while waiting for that lane.
 */
export const makeRunOutcomeRecorder = <E, E2 = never, E3 = never>(
  isSubagentThread: (threadId: ThreadId) => Effect.Effect<boolean, E>,
  options?: RunOutcomeRecorderOptions<E2, E3>,
) => {
  const counted = new Set<string>();
  const hasAdaptiveHooks =
    options?.resolveAdaptiveMetadata !== undefined ||
    options?.onAdaptiveTelemetry !== undefined ||
    options?.telemetryMonitor !== undefined;
  // Untraced: both run for every committed batch inside the EventSink operation's span.
  // Never reads or writes `counted`, so a transaction that rolls back reserves nothing.
  const prepare = Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2StoredEvent>) {
    const outcomes: Array<RunOutcome> = [];
    // Every finished run is prepared, in order, even one already counted: an earlier outcome in
    // this batch may evict it before `record` reaches it, so only `record` decides what counts.
    // Only the lineage read is shared.
    const delegatedThreads = new Map<ThreadId, boolean>();
    for (const { event } of events) {
      if (event.type !== "run.updated") continue;
      const run = event.payload;
      if (!OUTCOMES.has(run.status)) continue;
      let delegated = run.delegatedTaskId !== undefined || delegatedThreads.get(run.threadId);
      if (delegated === undefined) {
        delegated = yield* isSubagentThread(run.threadId).pipe(Effect.orElseSucceed(() => false));
        delegatedThreads.set(run.threadId, delegated);
      }
      const modelFamily = normalizeModelMetricLabel(run.modelSelection.model);
      const queueWait =
        run.startedAt === null ? undefined : DateTime.distance(run.requestedAt, run.startedAt);
      const duration =
        run.startedAt === null || run.completedAt === null
          ? undefined
          : DateTime.distance(run.startedAt, run.completedAt);

      let adaptiveTelemetry: RunOutcomeAdaptiveTelemetryEvent | undefined;
      if (hasAdaptiveHooks) {
        const meta =
          options?.resolveAdaptiveMetadata === undefined
            ? undefined
            : yield* options
                .resolveAdaptiveMetadata({ run, threadId: run.threadId, delegated })
                .pipe(Effect.orElseSucceed(() => undefined));
        adaptiveTelemetry = {
          runId: run.id,
          threadId: run.threadId,
          scopeKey: meta?.scopeKey ?? run.threadId,
          ...(meta?.agentId !== undefined ? { agentId: meta.agentId } : {}),
          ...(meta?.role !== undefined ? { role: meta.role } : {}),
          provider: run.providerInstanceId,
          modelFamily,
          outcome: run.status,
          delegated,
          durationMs:
            duration === undefined
              ? undefined
              : Math.max(0, Math.floor(Duration.toMillis(duration))),
          queueWaitMs:
            queueWait === undefined
              ? undefined
              : Math.max(0, Math.floor(Duration.toMillis(queueWait))),
          ...(meta?.executionMode !== undefined ? { executionMode: meta.executionMode } : {}),
          ...(meta?.usageSaverMode !== undefined ? { usageSaverMode: meta.usageSaverMode } : {}),
          ...(meta?.directTokens !== undefined ? { directTokens: meta.directTokens } : {}),
          ...(meta?.coordinationOverheadTokens !== undefined
            ? { coordinationOverheadTokens: meta.coordinationOverheadTokens }
            : {}),
        };
      }

      outcomes.push({
        runId: run.id,
        attributes: metricAttributes({
          provider: run.providerInstanceId,
          modelFamily,
          outcome: run.status,
          delegated,
        }),
        queueWait,
        duration,
        ...(adaptiveTelemetry !== undefined ? { adaptiveTelemetry } : {}),
      });
    }
    return outcomes;
  });
  // Uninterruptible so a run is never marked counted with only part of its measurements.
  const record = Effect.fnUntraced(function* (outcomes: ReadonlyArray<RunOutcome>) {
    for (const outcome of outcomes) {
      // Concurrent writers can prepare the same run; the first to publish counts it.
      if (counted.has(outcome.runId)) continue;
      counted.add(outcome.runId);
      if (counted.size > REMEMBERED_RUNS) counted.delete(counted.values().next().value!);
      yield* Metric.update(Metric.withAttributes(runsTotal, outcome.attributes), 1);
      if (outcome.queueWait !== undefined) {
        yield* Metric.update(
          Metric.withAttributes(runQueueWait, outcome.attributes),
          outcome.queueWait,
        );
      }
      if (outcome.duration !== undefined) {
        yield* Metric.update(
          Metric.withAttributes(runDuration, outcome.attributes),
          outcome.duration,
        );
      }
      const adaptive = outcome.adaptiveTelemetry;
      if (adaptive !== undefined) {
        const adaptiveAttrs = metricAttributes({
          provider: adaptive.provider,
          modelFamily: adaptive.modelFamily,
          outcome: adaptive.outcome,
          delegated: adaptive.delegated,
          mode: adaptive.executionMode,
          usageSaver: adaptive.usageSaverMode,
        });
        if (adaptive.executionMode !== undefined) {
          yield* Metric.update(Metric.withAttributes(adaptiveRunsTotal, adaptiveAttrs), 1);
          if (outcome.duration !== undefined) {
            yield* Metric.update(
              Metric.withAttributes(adaptiveRunDuration, adaptiveAttrs),
              outcome.duration,
            );
          }
        }
        if (adaptive.directTokens !== undefined && adaptive.directTokens > 0) {
          yield* Metric.update(
            Metric.withAttributes(adaptiveDirectTokensTotal, adaptiveAttrs),
            adaptive.directTokens,
          );
        }
        if (
          adaptive.coordinationOverheadTokens !== undefined &&
          adaptive.coordinationOverheadTokens > 0
        ) {
          yield* Metric.update(
            Metric.withAttributes(adaptiveOverheadTokensTotal, adaptiveAttrs),
            adaptive.coordinationOverheadTokens,
          );
        }
        if (options?.telemetryMonitor !== undefined) {
          yield* options.telemetryMonitor.recordRunOutcome({
            scopeKey: adaptive.scopeKey,
            ...(adaptive.agentId !== undefined ? { agentId: adaptive.agentId } : {}),
            ...(adaptive.role !== undefined ? { role: adaptive.role } : {}),
            ...(adaptive.durationMs !== undefined ? { durationMs: adaptive.durationMs } : {}),
            ...(adaptive.directTokens !== undefined ? { directTokens: adaptive.directTokens } : {}),
            ...(adaptive.coordinationOverheadTokens !== undefined
              ? { coordinationOverheadTokens: adaptive.coordinationOverheadTokens }
              : {}),
          });
        }
        if (options?.onAdaptiveTelemetry !== undefined) {
          yield* options.onAdaptiveTelemetry(adaptive).pipe(Effect.ignore);
        }
      }
    }
  }, Effect.uninterruptible);
  return { prepare, record };
};
