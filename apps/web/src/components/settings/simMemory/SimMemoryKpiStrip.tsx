import { simMemoryPassRatioLabel } from "@egresscode/client-runtime/sim-memory-presentation";
import { useGT, useMessages } from "gt-react";

import type { SimMemoryKpiStripProps } from "./simMemoryLedger.logic";

export function SimMemoryKpiStrip({
  summary,
  hasActiveFilters,
  totalUnfilteredCount,
  isLoading,
}: SimMemoryKpiStripProps) {
  const gt = useGT();
  const m = useMessages();
  const metrics = [
    { label: gt("Active rules"), value: summary.activeRules },
    { label: gt("Global rules"), value: summary.globalRules },
    { label: gt("Confirmed transfer"), value: summary.confirmedTransferRules },
    { label: gt("Regressed rules"), value: summary.regressedRules },
    {
      label: gt("Pass rate"),
      value:
        summary.verdictCount === 0
          ? gt("No pass/fail verdicts")
          : simMemoryPassRatioLabel(
              {
                passes: summary.totalPasses,
                verdictCount: summary.verdictCount,
                passRate: summary.passRate,
              },
              m,
            ),
    },
  ];

  return (
    <section aria-label={gt("Memory summary")} aria-busy={isLoading} className="min-w-0 space-y-2">
      {hasActiveFilters && totalUnfilteredCount !== undefined && !isLoading && (
        <p className="text-xs text-muted-foreground">
          {gt("Summary for {count} of {total} records", {
            count: summary.totalRecords,
            total: totalUnfilteredCount,
          })}
        </p>
      )}
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
        {metrics.map(({ label, value }) => (
          <div key={label} className="min-w-0 rounded-lg border border-border bg-card px-3 py-2">
            <dt className="text-xs text-muted-foreground wrap-anywhere">{label}</dt>
            <dd className="mt-0.5 text-sm font-semibold tabular-nums wrap-anywhere">
              {isLoading ? gt("Loading…") : value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
