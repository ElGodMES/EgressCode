import {
  CommandId,
  MessageId,
  RuntimeRequestId,
  type OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2UsageLimitAlternate,
  type OrchestrationV2Subagent,
  type ServerProvider,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@egresscode/contracts";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import {
  canAutomaticallySelectProvider,
  parseUsageLimitResetAtMs,
  usageLimitAlternateSelections,
} from "@egresscode/shared/usageLimits";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  recoveryRole,
  resolveSubagentUsageLimitFallback,
  usageLimitBreakerFor,
} from "./subagentUsageLimitFallback.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export { recoveryRole, resolveSubagentUsageLimitFallback };

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    (thread.pendingRuntimeRequest !== null &&
      thread.pendingRuntimeRequest.kind !== "usage_limit_choice")
  )
    return null;
  const resetMs = parseUsageLimitResetAtMs(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    resetMs === null ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

export function usageLimitChoiceCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  alternates: ReadonlyArray<OrchestrationV2UsageLimitAlternate>,
  nowMs: number,
): Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "thread.usage-limit-choice.offer" }
> | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const recovery = thread.limitRecovery;
  if (recovery?.runId === thread.latestRunId && recovery.resetAt === thread.usageLimitResetAt)
    return null;
  const resetMs = parseUsageLimitResetAtMs(thread.usageLimitResetAt);
  const resetAt = resetMs !== null && resetMs > nowMs ? (thread.usageLimitResetAt ?? null) : null;
  if (resetAt === null && alternates.length === 0) return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetAt === null ? "unknown" : resetMs}`;
  return {
    type: "thread.usage-limit-choice.offer",
    commandId: CommandId.make(`limit-ask:${identity}`),
    threadId: thread.id,
    requestId: RuntimeRequestId.make(`limit-choice:${identity}`),
    runId: thread.latestRunId,
    resetAt,
    alternates,
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  const reportStaleContinuation = Effect.fn("UsageLimitRecoveryWorker.reportStaleContinuation")(
    function* (
      thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
      staleReason: NonNullable<Orchestrator.OrchestratorDispatchError["staleReason"]>,
    ) {
      yield* Effect.logWarning("orchestration-v2.limit-recovery.stale-continuation", {
        threadId: thread.id,
        runId: thread.latestRunId,
        staleReason,
      });
      if (
        thread.limitRecovery != null &&
        staleReason !== "snoozed" &&
        staleReason !== "pending_request" &&
        staleReason !== "reset_not_elapsed"
      ) {
        yield* orchestrator.disarmStaleLimitRecovery(thread.id, thread.limitRecovery);
      }
      return null;
    },
  );
  return Effect.fn("UsageLimitRecoveryWorker.sweep")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    let acted = false;
    let earliestBackoffWakeAt: number | null = null;
    let providers: ReadonlyArray<ServerProvider> | null = null;
    const alternatesFor = Effect.fn("UsageLimitRecoveryWorker.alternatesFor")(function* (
      thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
    ) {
      providers ??= yield* providerRegistry.getProviders;
      const projectSettings = resolveProjectSettings(preferences, thread.projectId).settings;
      const roles = thread.agentRoles ?? projectSettings.agentRoles ?? [];
      const assignments = thread.agentRoleAssignments ?? projectSettings.agentRoleAssignments;
      let parentTask: OrchestrationV2Subagent | undefined;
      if (
        roles.some((role) => role.fallbackModelSelection != null) &&
        thread.delegatedTaskId != null &&
        thread.parentThreadId != null
      ) {
        const taskId = thread.delegatedTaskId;
        const parent = yield* projections
          .getThreadRecords(thread.parentThreadId, ["subagents"], { subagentIds: [taskId] })
          .pipe(Effect.catchIf(ProjectionStore.isThreadNotFound, () => Effect.succeed(null)));
        parentTask = parent?.subagents.find(
          (task) => task.id === taskId && task.childThreadId === thread.id,
        );
      }
      if (
        !canAutomaticallySelectProvider(thread.modelSelection, {
          providers,
          settings: preferences,
        })
      ) {
        return [];
      }
      const roleFallback =
        recoveryRole(thread, roles, assignments, parentTask?.prompt, parentTask?.assignedRole)
          ?.fallbackModelSelection ?? null;
      return usageLimitAlternateSelections({
        limitedSelection: thread.modelSelection,
        roleFallbackSelection: roleFallback,
        fallbackSelection: projectSettings.fallbackModelSelection,
        providers,
        now: nowMs,
        settings: preferences,
        projectId: thread.projectId,
      });
    });
    for (const thread of candidates) {
      if (thread.lastErrorClass === "usage_limit") {
        usageLimitBreakerFor(providerRegistry).recordFailure({
          instanceId: thread.modelSelection.instanceId,
          model: thread.modelSelection.model,
          resetAt: thread.usageLimitResetAt,
          nowMs,
        });
      }
      if (thread.delegatedTaskId != null && thread.parentThreadId != null) {
        const failedOver = yield* orchestrator
          .failoverSubagentUsageLimit(thread.id, thread.latestRunId ?? undefined)
          .pipe(
            Effect.catchCause((cause) => {
              acted = true;
              return Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
                threadId: thread.id,
                cause,
              }).pipe(Effect.as(null));
            }),
          );
        if (failedOver !== null) {
          if (failedOver.deferredUntilMs !== undefined) {
            earliestBackoffWakeAt =
              earliestBackoffWakeAt === null
                ? failedOver.deferredUntilMs
                : Math.min(earliestBackoffWakeAt, failedOver.deferredUntilMs);
          } else if (failedOver.replayed !== true) {
            acted = true;
          }
          continue;
        }
      }
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      let offer: ReturnType<typeof usageLimitChoiceCommand> = null;
      if (
        command?.type !== "message.dispatch" &&
        thread.pendingRuntimeRequest === null &&
        !(
          thread.limitRecovery?.runId === thread.latestRunId &&
          thread.limitRecovery.resetAt === thread.usageLimitResetAt
        )
      ) {
        const alternates = yield* Effect.result(alternatesFor(thread));
        if (Result.isFailure(alternates)) {
          acted = true;
          yield* Effect.logWarning("orchestration-v2.limit-recovery.parent-read-failed", {
            threadId: thread.id,
            parentThreadId: thread.parentThreadId,
            error: alternates.failure,
          });
          continue;
        }
        offer = usageLimitChoiceCommand(thread, alternates.success, nowMs);
      }
      if (command === null && offer === null) continue;
      yield* Effect.gen(function* () {
        if (offer !== null) {
          const result = yield* threads.dispatch(offer);
          if (result?.replayed !== true) acted = true;
        }
        if (command === null) return;
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          acted = true;
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          const result = yield* threads.dispatch(command).pipe(
            Effect.catchTags({
              OrchestratorDispatchError: (error) =>
                error.staleReason === undefined
                  ? Effect.fail(error)
                  : reportStaleContinuation(thread, error.staleReason),
              ThreadManagementProviderInstanceDisabledError: () =>
                reportStaleContinuation(thread, "provider_changed"),
            }),
          );
          if (result !== null && result?.replayed !== true) acted = true;
        }
      }).pipe(
        Effect.catchCause((cause) => {
          acted = true;
          return Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          });
        }),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    const nextWakeAt = Math.min(wakeAt ?? Infinity, earliestBackoffWakeAt ?? Infinity);
    yield* due.record(readVersion, nextWakeAt, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
