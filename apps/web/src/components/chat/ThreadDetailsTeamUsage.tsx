import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@egresscode/contracts";
import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import { threadKey } from "@egresscode/client-runtime/state/entities";
import { useLayoutEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useQuietThreadProjection, useQuietThreadShells } from "../../state/entities";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { formatTurnUsage, summarizeTurnUsage, type TurnUsageTotals } from "./turnUsage";

const usageSignature = (totals: TurnUsageTotals | null) =>
  totals === null
    ? ""
    : `${totals.inputTokens}:${totals.outputTokens}:${totals.costAmount ?? ""}:${totals.costCurrency ?? ""}`;

function ChildUsageProbe({
  threadRef,
  onUsage,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onUsage: (key: string, totals: TurnUsageTotals | null) => void;
}) {
  const projection = useQuietThreadProjection(threadRef);
  const totals = summarizeTurnUsage(projection?.projection.providerTurns ?? []);
  const key = threadKey(threadRef);
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- reports delegate token usage to the parent aggregator when totals change
  useLayoutEffect(() => {
    onUsage(key, totals);
  }, [key, onUsage, totals]);
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- clears delegate usage when a child probe unmounts
  useLayoutEffect(() => () => onUsage(key, null), [key, onUsage]);
  return null;
}

/** Token totals from delegate threads whose details are already loaded. */
export function ThreadDetailsTeamUsage({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const shells = useQuietThreadShells();
  const children = shells.filter((shell) => {
    if (shell.lineage.sideChat === true) return false;
    const delegatedHere =
      shell.delegatedFrom?.threadId === threadId &&
      shell.delegatedFrom.environmentId === environmentId;
    const childHere =
      shell.environmentId === environmentId &&
      shell.lineage.parentThreadId === threadId &&
      shell.lineage.relationshipToParent === "subagent";
    return delegatedHere || childHere;
  });
  const [byChild, setByChild] = useState<ReadonlyMap<string, TurnUsageTotals>>(new Map());
  const onUsage = useStableCallback((key: string, totals: TurnUsageTotals | null) => {
    setByChild((previous) => {
      const current = previous.get(key) ?? null;
      if (usageSignature(current) === usageSignature(totals)) return previous;
      const next = new Map(previous);
      if (totals === null) next.delete(key);
      else next.set(key, totals);
      return next;
    });
  });
  let inputTokens = 0;
  let outputTokens = 0;
  let costAmount = 0;
  let costCurrency: string | null = null;
  let mixed = false;
  let priced = 0;
  for (const totals of byChild.values()) {
    inputTokens += totals.inputTokens;
    outputTokens += totals.outputTokens;
    if (totals.costAmount === null || totals.costCurrency === null) continue;
    priced += 1;
    if (costCurrency === null) costCurrency = totals.costCurrency;
    else if (costCurrency !== totals.costCurrency) mixed = true;
    if (!mixed && costCurrency === totals.costCurrency) costAmount += totals.costAmount;
  }
  const combined =
    byChild.size === 0
      ? null
      : {
          inputTokens,
          outputTokens,
          costAmount: !mixed && priced > 0 && costAmount > 0 ? costAmount : null,
          costCurrency: mixed ? null : costCurrency,
        };
  return (
    <>
      {children.map((shell) => {
        const ref = scopeThreadRef(shell.environmentId, shell.id);
        return <ChildUsageProbe key={threadKey(ref)} threadRef={ref} onUsage={onUsage} />;
      })}
      {combined === null ? null : (
        <ThreadDetailsSection
          headingId="thread-details-team-usage-heading"
          title="Team usage"
          showHeading={false}
        >
          <p className="text-xs text-muted-foreground">Team · {formatTurnUsage(combined)}</p>
        </ThreadDetailsSection>
      )}
    </>
  );
}
