import {
  CommandId,
  isOrchestrationV2WorkActive,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentTokenBudgetState,
  type ProviderTurnId,
  type RunAttemptId,
  type RunId,
  type SubagentTokenBudget,
  type ThreadId,
  type UsageSaverSettings,
} from "@egresscode/contracts";
import { resolveUsageSaverProfile } from "@egresscode/provider-core/adaptiveRouter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { delegatedTaskRuns } from "./RestartBackgroundNote.ts";

export interface EffectiveSubagentBudget {
  readonly tokenBudget: SubagentTokenBudget | undefined;
  readonly durationLimitMs: number | undefined;
  readonly source: "explicit" | "usage_saver" | "none";
  readonly preserveVerificationQuality: boolean;
}

export interface ResolveEffectiveSubagentBudgetInput {
  readonly explicitBudget?: SubagentTokenBudget;
  readonly usageSaver?: UsageSaverSettings;
  readonly isVerificationRole?: boolean;
}

export interface SubagentDurationBudgetExceeded {
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly taskId: NodeId;
  readonly elapsedDurationMs: number;
  readonly durationLimitMs: number;
}

function deriveUsageSaverTokenAndDurationBudget(usageSaver: UsageSaverSettings): {
  readonly tokenBudget: SubagentTokenBudget | undefined;
  readonly durationLimitMs: number | undefined;
} {
  switch (usageSaver.mode) {
    case "efficiency-first":
      return {
        tokenBudget: { soft: 48_000, hard: 80_000 },
        durationLimitMs: 240_000,
      };
    case "balanced":
      return {
        tokenBudget: { soft: 128_000, hard: 200_000 },
        durationLimitMs: 600_000,
      };
    case "quality-first":
      return {
        tokenBudget: { soft: 240_000, hard: 360_000 },
        durationLimitMs: 1_200_000,
      };
    case "maximum-verification":
      return {
        tokenBudget: { soft: 400_000, hard: 600_000 },
        durationLimitMs: 1_800_000,
      };
    case "custom": {
      const custom = usageSaver.customBudget;
      const derivedHard =
        custom?.maxTotalTokens ??
        (custom?.maxInputTokens !== undefined || custom?.maxOutputTokens !== undefined
          ? (custom.maxInputTokens ?? 0) + (custom.maxOutputTokens ?? 0)
          : undefined);
      let tokenBudget: SubagentTokenBudget | undefined;
      if (derivedHard !== undefined && Number.isFinite(derivedHard) && derivedHard >= 1) {
        const hard = Math.floor(derivedHard);
        tokenBudget = hard >= 2 ? { soft: Math.max(1, Math.floor(hard * 0.8)), hard } : { hard };
      }
      return {
        tokenBudget,
        durationLimitMs: custom?.maxDurationMs,
      };
    }
  }
}

/**
 * Resolves the effective subagent token and duration budget. Explicit `tokenBudget` always wins;
 * when omitted, Usage Saver presets derive sensible soft/hard ceilings while never hard-blocking
 * verification roles when `preserveVerificationQuality` is enabled.
 */
export function resolveEffectiveSubagentBudget(
  input: ResolveEffectiveSubagentBudgetInput,
): EffectiveSubagentBudget {
  const profile =
    input.usageSaver !== undefined ? resolveUsageSaverProfile(input.usageSaver) : undefined;
  const preserveVerificationQuality = profile?.preserveVerificationQuality ?? true;
  const derived =
    input.usageSaver !== undefined
      ? deriveUsageSaverTokenAndDurationBudget(input.usageSaver)
      : undefined;
  const exemptHardForVerification =
    input.isVerificationRole === true && preserveVerificationQuality;

  if (input.explicitBudget !== undefined) {
    return {
      tokenBudget: input.explicitBudget,
      durationLimitMs: exemptHardForVerification ? undefined : derived?.durationLimitMs,
      source: "explicit",
      preserveVerificationQuality,
    };
  }

  if (derived === undefined) {
    return {
      tokenBudget: undefined,
      durationLimitMs: undefined,
      source: "none",
      preserveVerificationQuality,
    };
  }

  const effectiveTokenBudget =
    derived.tokenBudget === undefined
      ? undefined
      : exemptHardForVerification
        ? derived.tokenBudget.soft !== undefined
          ? { soft: derived.tokenBudget.soft }
          : undefined
        : derived.tokenBudget;
  const effectiveDurationLimitMs = exemptHardForVerification ? undefined : derived.durationLimitMs;

  return {
    tokenBudget: effectiveTokenBudget,
    durationLimitMs: effectiveDurationLimitMs,
    source:
      effectiveTokenBudget !== undefined || effectiveDurationLimitMs !== undefined
        ? "usage_saver"
        : "none",
    preserveVerificationQuality,
  };
}

export const INITIAL_SUBAGENT_TOKEN_BUDGET_STATE: OrchestrationV2SubagentTokenBudgetState = {
  usedTokens: 0,
  softWarningIssued: false,
  hardLimitTriggered: false,
};

type ResumeSourceBudget = Pick<OrchestrationV2Subagent, "tokenBudget" | "tokenBudgetState"> & {
  readonly id?: NodeId;
  readonly childThreadId?: ThreadId | null;
  readonly resumedFromTaskId?: NodeId | undefined;
};

export interface CarriedSubagentTokensOptions {
  readonly usageSaver?: UsageSaverSettings;
  readonly sourceUsageSaver?: UsageSaverSettings;
  readonly isVerificationRole?: boolean;
}

/**
 * Resuming with an identical `{ soft, hard }` ceiling carries prior `usedTokens` (including
 * explicit overrides or Usage Saver presets with the same ceiling); starting from zero requires
 * a different ceiling.
 */
export function carriedSubagentTokens(
  budget: SubagentTokenBudget | undefined,
  source: ResumeSourceBudget | undefined,
  options?: CarriedSubagentTokensOptions,
): number {
  const effectiveBudget =
    options?.usageSaver !== undefined
      ? resolveEffectiveSubagentBudget({
          ...(budget !== undefined ? { explicitBudget: budget } : {}),
          usageSaver: options.usageSaver,
          ...(options.isVerificationRole !== undefined
            ? { isVerificationRole: options.isVerificationRole }
            : {}),
        }).tokenBudget
      : budget;
  const sourceUsageSaver = options?.sourceUsageSaver ?? options?.usageSaver;
  const effectiveSourceBudget =
    source === undefined
      ? undefined
      : source.tokenBudget !== undefined
        ? source.tokenBudget
        : sourceUsageSaver !== undefined
          ? resolveEffectiveSubagentBudget({
              usageSaver: sourceUsageSaver,
              ...(options?.isVerificationRole !== undefined
                ? { isVerificationRole: options.isVerificationRole }
                : {}),
            }).tokenBudget
          : undefined;
  if (effectiveBudget === undefined || effectiveSourceBudget === undefined) return 0;
  if (source?.tokenBudgetState === undefined) return 0;
  if (
    effectiveBudget.soft !== effectiveSourceBudget.soft ||
    effectiveBudget.hard !== effectiveSourceBudget.hard
  ) {
    return 0;
  }
  return source.tokenBudgetState.usedTokens;
}

export function initialSubagentTokenBudgetState(
  budget: SubagentTokenBudget | undefined,
  source: ResumeSourceBudget | undefined,
  options?: CarriedSubagentTokensOptions,
): OrchestrationV2SubagentTokenBudgetState {
  const carried = carriedSubagentTokens(budget, source, options);
  if (carried === 0) return INITIAL_SUBAGENT_TOKEN_BUDGET_STATE;
  return {
    usedTokens: carried,
    softWarningIssued: source?.tokenBudgetState?.softWarningIssued ?? false,
    hardLimitTriggered: false,
  };
}

export interface SubagentTokenBudgetChildRecords {
  readonly thread: Pick<OrchestrationV2AppThread, "forkedFrom">;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion">
  >;
  readonly attempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "id" | "runId" | "providerTurnId">
  >;
  readonly providerTurns: ReadonlyArray<
    Pick<
      OrchestrationV2ProviderTurn,
      "id" | "runAttemptId" | "nodeId" | "tokenUsage" | "turnTokenUsage"
    >
  >;
}

export interface SubagentTokenBudgetEvaluation {
  readonly nextState: OrchestrationV2SubagentTokenBudgetState;
  readonly stateChanged: boolean;
  readonly shouldEmitSoftWarning: boolean;
  readonly shouldTriggerHardLimit: boolean;
  readonly durationExceeded: boolean;
}

export interface SubagentTokenBudgetSoftWarning {
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly taskId: NodeId;
  readonly usedTokens: number;
  readonly softLimit: number;
  readonly hardLimit: number | null;
}

export interface SubagentTokenBudgetHardInterrupt {
  readonly commandId: CommandId;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly taskId: NodeId;
  readonly usedTokens: number;
  readonly hardLimit: number;
  readonly reason: string;
}

export function subagentTokenBudgetHardCommandId(
  parentThreadId: ThreadId,
  taskId: NodeId,
): CommandId {
  return CommandId.make(`command:token-budget-hard:${parentThreadId}:${taskId}`);
}

function tokenUsageMatchesTurnTotals(
  tokenUsage: NonNullable<OrchestrationV2ProviderTurn["tokenUsage"]>,
  turnTokenUsage: NonNullable<OrchestrationV2ProviderTurn["turnTokenUsage"]>,
): boolean {
  const turnInput = turnTokenUsage.inputTokens;
  const turnOutput = turnTokenUsage.outputTokens;
  if (
    tokenUsage.inputTokens !== undefined &&
    turnInput !== undefined &&
    tokenUsage.inputTokens === turnInput &&
    (tokenUsage.outputTokens === undefined ||
      turnOutput === undefined ||
      tokenUsage.outputTokens === turnOutput)
  ) {
    return true;
  }
  return (
    turnInput !== undefined &&
    turnOutput !== undefined &&
    tokenUsage.usedTokens > 0 &&
    tokenUsage.usedTokens === turnInput + turnOutput
  );
}

export function extractProviderTurnTokens(
  turn: Pick<OrchestrationV2ProviderTurn, "tokenUsage" | "turnTokenUsage">,
): number {
  let liveTokens = 0;
  if (turn.tokenUsage !== undefined) {
    // Borrow turnTokenUsage.cachedInputTokens only for usedTokens-only/zeroed snapshots or matching
    // totals; multi-step turns report single-step tokenUsage alongside cumulative turnTokenUsage.
    const liveCached =
      turn.tokenUsage.cachedInputTokens ??
      (turn.turnTokenUsage?.cachedInputTokens !== undefined &&
      (turn.tokenUsage.inputTokens === undefined ||
        (turn.tokenUsage.inputTokens === 0 && (turn.tokenUsage.outputTokens ?? 0) === 0) ||
        tokenUsageMatchesTurnTotals(turn.tokenUsage, turn.turnTokenUsage))
        ? turn.turnTokenUsage.cachedInputTokens
        : 0);
    const uncachedInputPlusOutput =
      Math.max(0, (turn.tokenUsage.inputTokens ?? 0) - liveCached) +
      (turn.tokenUsage.outputTokens ?? 0);
    const uncachedUsedTokens = Math.max(0, turn.tokenUsage.usedTokens - liveCached);
    liveTokens = Math.max(uncachedUsedTokens, uncachedInputPlusOutput);
  }
  let turnTokens = 0;
  if (turn.turnTokenUsage !== undefined) {
    const turnCached =
      turn.turnTokenUsage.cachedInputTokens ??
      (turn.tokenUsage?.cachedInputTokens !== undefined &&
      tokenUsageMatchesTurnTotals(turn.tokenUsage, turn.turnTokenUsage)
        ? turn.tokenUsage.cachedInputTokens
        : 0);
    const uncachedMainInput = Math.max(0, (turn.turnTokenUsage.inputTokens ?? 0) - turnCached);
    turnTokens =
      uncachedMainInput +
      (turn.turnTokenUsage.outputTokens ?? 0) +
      (turn.turnTokenUsage.otherUsage?.inputTokens ?? 0) +
      (turn.turnTokenUsage.otherUsage?.outputTokens ?? 0);
  }
  return Math.max(liveTokens, turnTokens);
}

function runsForSubagentTask(
  child: Pick<SubagentTokenBudgetChildRecords, "thread" | "runs" | "messages">,
  taskId: NodeId,
): ReadonlyArray<OrchestrationV2Run> {
  const taggedRuns = delegatedTaskRuns(child, taskId);
  if (taggedRuns.length > 0) return taggedRuns;
  if (child.thread.forkedFrom?.type !== "node" || child.thread.forkedFrom.nodeId !== taskId) {
    return [];
  }
  const otherTaskIds = new Set<NodeId>();
  for (const run of child.runs) {
    if (run.delegatedTaskId !== undefined && run.delegatedTaskId !== taskId) {
      otherTaskIds.add(run.delegatedTaskId);
    }
  }
  if (otherTaskIds.size === 0) return child.runs;
  const excludedRunIds = new Set<RunId>();
  for (const otherTaskId of otherTaskIds) {
    for (const run of delegatedTaskRuns(child, otherTaskId)) {
      excludedRunIds.add(run.id);
    }
  }
  return child.runs.filter((run) => !excludedRunIds.has(run.id));
}

function collectSubagentTaskTurnTokens(
  child: SubagentTokenBudgetChildRecords,
  taskId: NodeId,
  incomingTurn?: Pick<
    OrchestrationV2ProviderTurn,
    "id" | "runAttemptId" | "nodeId" | "tokenUsage" | "turnTokenUsage"
  >,
): {
  readonly tokensByTurnId: Map<ProviderTurnId, number>;
  readonly ownsIncomingTurn: boolean;
  readonly hasRuns: boolean;
  readonly allRunsOwnedByTask: boolean;
} {
  const taskRuns = runsForSubagentTask(child, taskId);
  const tokensByTurnId = new Map<ProviderTurnId, number>();
  if (taskRuns.length === 0) {
    return {
      tokensByTurnId,
      ownsIncomingTurn: false,
      hasRuns: false,
      allRunsOwnedByTask: false,
    };
  }

  const taskRunIds = new Set<RunId>(taskRuns.map((run) => run.id));
  const allRunsOwnedByTask = taskRuns.length === child.runs.length;
  const attemptIds = new Set<RunAttemptId>();
  const linkedTurnIds = new Set<ProviderTurnId>();
  const rootNodeIds = new Set<NodeId>();

  for (const run of taskRuns) {
    if (run.activeAttemptId !== null) attemptIds.add(run.activeAttemptId);
    if (run.rootNodeId !== null) rootNodeIds.add(run.rootNodeId);
  }
  for (const attempt of child.attempts) {
    if (!taskRunIds.has(attempt.runId)) continue;
    attemptIds.add(attempt.id);
    if (attempt.providerTurnId !== null) linkedTurnIds.add(attempt.providerTurnId);
  }

  const belongsToTask = (
    turn: Pick<OrchestrationV2ProviderTurn, "id" | "runAttemptId" | "nodeId">,
  ): boolean =>
    linkedTurnIds.has(turn.id) ||
    (turn.runAttemptId !== null && attemptIds.has(turn.runAttemptId)) ||
    rootNodeIds.has(turn.nodeId) ||
    allRunsOwnedByTask;

  // Key by providerTurn.id so repeated usage ticks or event replays never double-count a turn.
  for (const turn of child.providerTurns) {
    if (!belongsToTask(turn)) continue;
    const tokens = extractProviderTurnTokens(turn);
    tokensByTurnId.set(turn.id, Math.max(tokensByTurnId.get(turn.id) ?? 0, tokens));
  }
  const ownsIncomingTurn = incomingTurn !== undefined && belongsToTask(incomingTurn);
  if (ownsIncomingTurn && incomingTurn !== undefined) {
    const tokens = extractProviderTurnTokens(incomingTurn);
    tokensByTurnId.set(incomingTurn.id, Math.max(tokensByTurnId.get(incomingTurn.id) ?? 0, tokens));
  }

  return {
    tokensByTurnId,
    ownsIncomingTurn,
    hasRuns: true,
    allRunsOwnedByTask,
  };
}

function sumTurnTokenMap(tokensByTurnId: ReadonlyMap<ProviderTurnId, number>): number {
  let total = 0;
  for (const tokens of tokensByTurnId.values()) {
    total += tokens;
  }
  return total;
}

function selectCanonicalBudgetedTaskForChild(
  budgetedTasks: ReadonlyArray<OrchestrationV2Subagent>,
  child: SubagentTokenBudgetChildRecords,
  incomingTurn: Pick<
    OrchestrationV2ProviderTurn,
    "id" | "runAttemptId" | "nodeId" | "tokenUsage" | "turnTokenUsage"
  >,
): OrchestrationV2Subagent | undefined {
  if (budgetedTasks.length <= 1) return budgetedTasks[0];
  let bestTask = budgetedTasks[0];
  let bestScore: readonly [number, number, number, number, number] | undefined;
  for (let index = 0; index < budgetedTasks.length; index++) {
    const task = budgetedTasks[index]!;
    const collected = collectSubagentTaskTurnTokens(child, task.id, incomingTurn);
    const score = [
      collected.ownsIncomingTurn ? 1 : 0,
      isOrchestrationV2WorkActive(task.status) ? 1 : 0,
      collected.hasRuns ? 1 : 0,
      DateTime.toEpochMillis(task.updatedAt),
      index,
    ] as const;
    if (
      bestScore === undefined ||
      score[0] > bestScore[0] ||
      (score[0] === bestScore[0] && score[1] > bestScore[1]) ||
      (score[0] === bestScore[0] && score[1] === bestScore[1] && score[2] > bestScore[2]) ||
      (score[0] === bestScore[0] &&
        score[1] === bestScore[1] &&
        score[2] === bestScore[2] &&
        score[3] > bestScore[3]) ||
      (score[0] === bestScore[0] &&
        score[1] === bestScore[1] &&
        score[2] === bestScore[2] &&
        score[3] === bestScore[3] &&
        score[4] > bestScore[4])
    ) {
      bestTask = task;
      bestScore = score;
    }
  }
  return bestTask;
}

export function aggregateSubagentTokens(
  child: SubagentTokenBudgetChildRecords,
  taskId: NodeId,
  incomingTurn?: Pick<
    OrchestrationV2ProviderTurn,
    "id" | "runAttemptId" | "nodeId" | "tokenUsage" | "turnTokenUsage"
  >,
): number {
  return sumTurnTokenMap(collectSubagentTaskTurnTokens(child, taskId, incomingTurn).tokensByTurnId);
}

export function evaluateSubagentTokenBudget(input: {
  readonly budget: SubagentTokenBudget;
  readonly previousState: OrchestrationV2SubagentTokenBudgetState | undefined;
  readonly usedTokens: number;
  readonly isActive: boolean;
  readonly elapsedDurationMs?: number;
  readonly durationLimitMs?: number;
}): SubagentTokenBudgetEvaluation {
  const prev = input.previousState ?? INITIAL_SUBAGENT_TOKEN_BUDGET_STATE;
  const nextUsedTokens = Math.max(prev.usedTokens, Math.max(0, Math.floor(input.usedTokens)));
  const softExceeded = input.budget.soft !== undefined && nextUsedTokens >= input.budget.soft;
  const tokenHardExceeded = input.budget.hard !== undefined && nextUsedTokens >= input.budget.hard;
  const durationExceeded =
    input.durationLimitMs !== undefined &&
    input.elapsedDurationMs !== undefined &&
    input.elapsedDurationMs >= input.durationLimitMs;
  const hardExceeded = tokenHardExceeded || durationExceeded;
  const shouldEmitSoftWarning =
    softExceeded && !prev.softWarningIssued && !hardExceeded && input.isActive;
  const shouldTriggerHardLimit = hardExceeded && !prev.hardLimitTriggered && input.isActive;
  const nextState: OrchestrationV2SubagentTokenBudgetState = {
    usedTokens: nextUsedTokens,
    softWarningIssued: prev.softWarningIssued || softExceeded,
    hardLimitTriggered: prev.hardLimitTriggered || shouldTriggerHardLimit,
  };
  const stateChanged =
    input.previousState === undefined ||
    nextState.usedTokens !== prev.usedTokens ||
    nextState.softWarningIssued !== prev.softWarningIssued ||
    nextState.hardLimitTriggered !== prev.hardLimitTriggered;
  return {
    nextState,
    stateChanged,
    shouldEmitSoftWarning,
    shouldTriggerHardLimit,
    durationExceeded,
  };
}

export interface SubagentTokenBudgetGuardDeps<
  E1 = unknown,
  E2 = unknown,
  E3 = unknown,
  E4 = unknown,
> {
  readonly appOwnedSubagentParentThreadId: (
    childThreadId: ThreadId,
  ) => Effect.Effect<ThreadId | undefined, E1>;
  readonly withParentLock: <A, E, R>(
    parentThreadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly loadParentSubagents: (
    parentThreadId: ThreadId,
    childThreadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Subagent>, E2>;
  readonly loadChildTokenRecords: (
    childThreadId: ThreadId,
  ) => Effect.Effect<SubagentTokenBudgetChildRecords, E2>;
  readonly loadResumeSourceTask?: (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) => Effect.Effect<ResumeSourceBudget | undefined, E2>;
  readonly resolveUsageSaverSettings?: (
    parentThreadId: ThreadId,
  ) => Effect.Effect<UsageSaverSettings | undefined, E2>;
  readonly writeSubagentUpdated: (
    parentThreadId: ThreadId,
    updatedTask: OrchestrationV2Subagent,
    now: DateTime.Utc,
  ) => Effect.Effect<void, E3>;
  readonly interruptChild: (input: SubagentTokenBudgetHardInterrupt) => Effect.Effect<void, E4>;
  readonly onSoftWarning?: (event: SubagentTokenBudgetSoftWarning) => Effect.Effect<void, E4>;
  readonly onHardLimit?: (event: SubagentTokenBudgetHardInterrupt) => Effect.Effect<void>;
  readonly onDurationLimit?: (event: SubagentDurationBudgetExceeded) => Effect.Effect<void, E4>;
}

export function makeSubagentTokenBudgetGuard<E1, E2, E3, E4>(
  deps: SubagentTokenBudgetGuardDeps<E1, E2, E3, E4>,
) {
  const hardInterruptInFlight = new Set<string>();

  const handleProviderTurnUpdated = Effect.fn("SubagentTokenBudgetGuard.handleProviderTurnUpdated")(
    function* (stored: OrchestrationV2StoredEvent) {
      if (stored.event.type !== "provider-turn.updated") return;
      const turn = stored.event.payload;
      if (turn.tokenUsage === undefined && turn.turnTokenUsage === undefined) return;

      const childThreadId = stored.event.threadId;
      const parentThreadId = yield* deps.appOwnedSubagentParentThreadId(childThreadId);
      if (parentThreadId === undefined) return;

      const acquiredKeys: Array<string> = [];

      yield* Effect.gen(function* () {
        const pending = yield* deps.withParentLock(
          parentThreadId,
          Effect.gen(function* () {
            const parentSubagents = yield* deps.loadParentSubagents(parentThreadId, childThreadId);
            const usageSaver =
              deps.resolveUsageSaverSettings === undefined
                ? undefined
                : yield* deps.resolveUsageSaverSettings(parentThreadId);
            const effectiveBudgetByTaskId = new Map<NodeId, EffectiveSubagentBudget>();
            const budgetedTasks: Array<OrchestrationV2Subagent> = [];
            for (const task of parentSubagents) {
              if (task.origin !== "app_owned" || task.childThreadId !== childThreadId) continue;
              const effective = resolveEffectiveSubagentBudget({
                ...(task.tokenBudget !== undefined ? { explicitBudget: task.tokenBudget } : {}),
                ...(usageSaver !== undefined ? { usageSaver } : {}),
              });
              if (effective.tokenBudget === undefined && effective.durationLimitMs === undefined) {
                continue;
              }
              effectiveBudgetByTaskId.set(task.id, effective);
              budgetedTasks.push(task);
            }
            if (budgetedTasks.length === 0)
              return {
                softWarnings: [] as ReadonlyArray<SubagentTokenBudgetSoftWarning>,
                interrupts: [] as ReadonlyArray<SubagentTokenBudgetHardInterrupt>,
                durationEvents: [] as ReadonlyArray<SubagentDurationBudgetExceeded>,
              };

            const childRecords = yield* deps.loadChildTokenRecords(childThreadId);
            const now = yield* DateTime.now;
            const softWarnings: Array<SubagentTokenBudgetSoftWarning> = [];
            const interrupts: Array<SubagentTokenBudgetHardInterrupt> = [];
            const durationEvents: Array<SubagentDurationBudgetExceeded> = [];
            const turnIsActive = turn.status === "running" || turn.status === "pending";

            const canonicalTask = selectCanonicalBudgetedTaskForChild(
              budgetedTasks,
              childRecords,
              turn,
            );
            const tasksToEvaluate = canonicalTask === undefined ? [] : [canonicalTask];

            for (const task of tasksToEvaluate) {
              const effective = effectiveBudgetByTaskId.get(task.id);
              if (effective === undefined) continue;
              const budget: SubagentTokenBudget = effective.tokenBudget ?? {};
              const key = `${parentThreadId}:${task.id}`;
              const source =
                task.resumedFromTaskId === undefined || deps.loadResumeSourceTask === undefined
                  ? undefined
                  : yield* deps.loadResumeSourceTask(parentThreadId, task.resumedFromTaskId);
              const carried = carriedSubagentTokens(
                task.tokenBudget,
                source,
                usageSaver !== undefined ? { usageSaver } : undefined,
              );
              const collectedTask = collectSubagentTaskTurnTokens(childRecords, task.id, turn);
              const taskTokens = sumTurnTokenMap(collectedTask.tokensByTurnId);
              const sourceSharesChildThread =
                source !== undefined &&
                (source.childThreadId === childThreadId ||
                  parentSubagents.some(
                    (candidate) =>
                      candidate.id === task.resumedFromTaskId &&
                      candidate.childThreadId === childThreadId,
                  ));
              let usedTokens: number;
              if (
                !sourceSharesChildThread ||
                carried === 0 ||
                task.resumedFromTaskId === undefined
              ) {
                usedTokens = carried + taskTokens;
              } else {
                const sourceTaskId = source.id ?? task.resumedFromTaskId;
                const collectedSource = collectSubagentTaskTurnTokens(childRecords, sourceTaskId);
                if (collectedSource.tokensByTurnId.size > 0) {
                  const union = new Map(collectedSource.tokensByTurnId);
                  for (const [turnId, tokens] of collectedTask.tokensByTurnId) {
                    union.set(turnId, Math.max(union.get(turnId) ?? 0, tokens));
                  }
                  const carriedPriorHops = Math.max(
                    0,
                    carried - sumTurnTokenMap(collectedSource.tokensByTurnId),
                  );
                  usedTokens = carriedPriorHops + sumTurnTokenMap(union);
                } else if (
                  collectedTask.allRunsOwnedByTask &&
                  source.resumedFromTaskId === undefined
                ) {
                  usedTokens = Math.max(carried, taskTokens);
                } else {
                  usedTokens = carried + taskTokens;
                }
              }
              const isActive =
                isOrchestrationV2WorkActive(task.status) && !hardInterruptInFlight.has(key);
              const elapsedDurationMs =
                task.startedAt === null
                  ? undefined
                  : Math.max(
                      0,
                      DateTime.toEpochMillis(now) - DateTime.toEpochMillis(task.startedAt),
                    );
              const evaluation = evaluateSubagentTokenBudget({
                budget,
                previousState: task.tokenBudgetState,
                usedTokens,
                isActive,
                ...(elapsedDurationMs !== undefined ? { elapsedDurationMs } : {}),
                ...(effective.durationLimitMs !== undefined
                  ? { durationLimitMs: effective.durationLimitMs }
                  : {}),
              });

              if (evaluation.stateChanged) {
                yield* deps.writeSubagentUpdated(
                  parentThreadId,
                  {
                    ...task,
                    tokenBudgetState: evaluation.nextState,
                    updatedAt: now,
                  },
                  now,
                );
              }

              if (
                evaluation.shouldEmitSoftWarning &&
                budget.soft !== undefined &&
                isActive &&
                turnIsActive &&
                !evaluation.shouldTriggerHardLimit &&
                (budget.hard === undefined || evaluation.nextState.usedTokens < budget.hard)
              ) {
                softWarnings.push({
                  parentThreadId,
                  childThreadId,
                  taskId: task.id,
                  usedTokens: evaluation.nextState.usedTokens,
                  softLimit: budget.soft,
                  hardLimit: budget.hard ?? null,
                });
              }

              if (
                evaluation.shouldTriggerHardLimit &&
                (budget.hard !== undefined || effective.durationLimitMs !== undefined)
              ) {
                const tokenHardExceeded =
                  budget.hard !== undefined && evaluation.nextState.usedTokens >= budget.hard;
                hardInterruptInFlight.add(key);
                acquiredKeys.push(key);
                if (
                  evaluation.durationExceeded &&
                  effective.durationLimitMs !== undefined &&
                  elapsedDurationMs !== undefined
                ) {
                  durationEvents.push({
                    parentThreadId,
                    childThreadId,
                    taskId: task.id,
                    elapsedDurationMs,
                    durationLimitMs: effective.durationLimitMs,
                  });
                }
                interrupts.push({
                  commandId: subagentTokenBudgetHardCommandId(parentThreadId, task.id),
                  parentThreadId,
                  childThreadId,
                  taskId: task.id,
                  usedTokens: evaluation.nextState.usedTokens,
                  hardLimit: tokenHardExceeded
                    ? budget.hard!
                    : (budget.hard ?? effective.durationLimitMs!),
                  reason: tokenHardExceeded
                    ? `Subagent token budget hard limit exceeded (${evaluation.nextState.usedTokens} >= ${budget.hard} tokens).`
                    : `Subagent duration budget hard limit exceeded (${elapsedDurationMs}ms >= ${effective.durationLimitMs}ms).`,
                });
              }
            }

            return { softWarnings, interrupts, durationEvents };
          }),
        );

        // Soft steers and hard interrupts dispatch outside the parent lock so
        // parent and child locks are acquired sequentially.
        for (const warningEvent of pending.softWarnings) {
          yield* Effect.logWarning(
            "orchestration-v2.subagent.token-budget.soft-exceeded",
            warningEvent,
          );
          if (deps.onSoftWarning !== undefined) {
            yield* deps.onSoftWarning(warningEvent).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.subagent.token-budget.soft-steer-failed", {
                  parentThreadId: warningEvent.parentThreadId,
                  childThreadId: warningEvent.childThreadId,
                  taskId: warningEvent.taskId,
                  cause,
                }),
              ),
            );
          }
        }

        for (const durationEvent of pending.durationEvents) {
          yield* Effect.logWarning(
            "orchestration-v2.subagent.duration-budget.exceeded",
            durationEvent,
          );
          if (deps.onDurationLimit !== undefined) {
            yield* deps.onDurationLimit(durationEvent).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.subagent.duration-budget.hook-failed", {
                  parentThreadId: durationEvent.parentThreadId,
                  childThreadId: durationEvent.childThreadId,
                  taskId: durationEvent.taskId,
                  cause,
                }),
              ),
            );
          }
        }

        for (const interrupt of pending.interrupts) {
          yield* Effect.logWarning("orchestration-v2.subagent.token-budget.hard-exceeded", {
            parentThreadId: interrupt.parentThreadId,
            childThreadId: interrupt.childThreadId,
            taskId: interrupt.taskId,
            commandId: interrupt.commandId,
            usedTokens: interrupt.usedTokens,
            hardLimit: interrupt.hardLimit,
          });
          if (deps.onHardLimit !== undefined) {
            yield* deps.onHardLimit(interrupt);
          }
          yield* deps.interruptChild(interrupt).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.subagent.token-budget.hard-interrupt-failed", {
                parentThreadId: interrupt.parentThreadId,
                childThreadId: interrupt.childThreadId,
                taskId: interrupt.taskId,
                commandId: interrupt.commandId,
                cause,
              }),
            ),
          );
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const key of acquiredKeys) {
              hardInterruptInFlight.delete(key);
            }
          }),
        ),
      );
    },
  );

  return {
    handleProviderTurnUpdated,
  } as const;
}
