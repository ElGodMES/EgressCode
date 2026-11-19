import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2RunAttempt,
  RunId,
} from "@egresscode/contracts";

import { formatContextWindowTokens } from "../../lib/contextWindow";

export interface TurnUsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costAmount: number | null;
  readonly costCurrency: string | null;
}

/** Complete turns only. Cost is included when every reported price uses one currency. */
export function summarizeTurnUsage(
  turns: readonly OrchestrationV2ProviderTurn[],
): TurnUsageTotals | null {
  let inputTokens = 0;
  let outputTokens = 0;
  let complete = 0;
  let costAmount = 0;
  let costCurrency: string | null = null;
  let mixedCurrency = false;
  for (const turn of turns) {
    const usage = turn.turnTokenUsage;
    if (usage?.usageStatus !== "complete") continue;
    complete += 1;
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    const cost = usage.cost;
    if (cost === undefined || !Number.isFinite(cost.amount) || cost.amount <= 0) continue;
    if (costCurrency === null) costCurrency = cost.currency;
    else if (costCurrency !== cost.currency) mixedCurrency = true;
    if (costCurrency === cost.currency) costAmount += cost.amount;
  }
  if (complete === 0) return null;
  return {
    inputTokens,
    outputTokens,
    costAmount: !mixedCurrency && costCurrency !== null && costAmount > 0 ? costAmount : null,
    costCurrency: mixedCurrency ? null : costCurrency,
  };
}

export function formatUsd(amount: number): string {
  return amount.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export function formatTurnUsage(totals: TurnUsageTotals): string {
  const tokens = `${formatContextWindowTokens(totals.inputTokens)} in / ${formatContextWindowTokens(totals.outputTokens)} out`;
  if (totals.costAmount === null || totals.costCurrency === null) return tokens;
  const price =
    totals.costCurrency === "USD"
      ? formatUsd(totals.costAmount)
      : `${totals.costAmount.toLocaleString("en-US")} ${totals.costCurrency}`;
  return `${tokens} · ${price}`;
}

/** Join provider turns onto runs through the attempt that owns each turn. */
export function formatTurnUsageByRunId(
  attempts: readonly Pick<OrchestrationV2RunAttempt, "id" | "runId">[],
  turns: readonly OrchestrationV2ProviderTurn[],
): ReadonlyMap<RunId, string> {
  const runByAttempt = new Map(attempts.map((attempt) => [attempt.id, attempt.runId]));
  const byRun = new Map<RunId, OrchestrationV2ProviderTurn[]>();
  for (const turn of turns) {
    if (turn.runAttemptId === null) continue;
    const runId = runByAttempt.get(turn.runAttemptId);
    if (runId === undefined) continue;
    const list = byRun.get(runId);
    if (list) list.push(turn);
    else byRun.set(runId, [turn]);
  }
  const labels = new Map<RunId, string>();
  for (const [runId, runTurns] of byRun) {
    const totals = summarizeTurnUsage(runTurns);
    if (totals) labels.set(runId, formatTurnUsage(totals));
  }
  return labels;
}
