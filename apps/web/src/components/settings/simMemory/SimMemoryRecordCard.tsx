import {
  effectiveSimMemoryProblemGroup,
  effectiveSimMemoryStatus,
  simMemoryDomainLabel,
  simMemoryPassRatioLabel,
  simMemoryScopeLabel,
  simMemoryStatusLabel,
  simMemoryTransferStatusLabel,
  simMemoryUncategorizedGroupLabel,
  summarizeSimMemoryRecordStats,
} from "@egresscode/client-runtime/sim-memory-presentation";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";

import type { SimMemoryRecordCardProps } from "./simMemoryLedger.logic";

export function SimMemoryRecordCard({
  entry,
  selected,
  environmentLabel,
  projectLabel,
  showEnvironmentBadge,
  showProblemGroupBadge,
  onSelect,
}: SimMemoryRecordCardProps) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, record } = entry;
  const status = effectiveSimMemoryStatus(record);
  const stats = summarizeSimMemoryRecordStats(record);
  const group = effectiveSimMemoryProblemGroup(record);
  const source = record.model ?? record.providerInstanceId;

  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={() => onSelect({ environmentId, id: record.id })}
      className={cn(
        "grid w-full min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-lg border border-border bg-card p-3 text-start outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected && "border-ring bg-accent/50",
      )}
    >
      <span className="grid min-w-0 gap-2">
        <span className="line-clamp-3 text-sm font-medium whitespace-pre-line wrap-anywhere">
          {record.text}
        </span>
        <span className="flex flex-wrap items-start gap-1.5">
          <Badge variant="outline">{simMemoryScopeLabel(record.scope, m)}</Badge>
          <RecordLabel>{simMemoryDomainLabel(record.domain, m)}</RecordLabel>
          <Badge variant="secondary">{simMemoryStatusLabel(status, m)}</Badge>
          {showProblemGroupBadge && (
            <RecordLabel>{group ?? simMemoryUncategorizedGroupLabel(m)}</RecordLabel>
          )}
          {showEnvironmentBadge && <RecordLabel>{environmentLabel ?? environmentId}</RecordLabel>}
          {record.scope === "project" && projectLabel && <RecordLabel>{projectLabel}</RecordLabel>}
        </span>
        {source && (
          <span className="flex flex-wrap gap-x-1.5 text-xs wrap-anywhere">
            <span className="text-muted-foreground">
              {record.model ? gt("Source model") : gt("Source provider")}
            </span>
            <span>{source}</span>
          </span>
        )}
        {record.requestedModel && (
          <span className="flex flex-wrap gap-x-1.5 text-xs wrap-anywhere">
            <span className="text-muted-foreground">{gt("Requested model")}</span>
            <span>{record.requestedModel}</span>
          </span>
        )}
        <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground wrap-anywhere">
          <span>{gt("Revision {revision}", { revision: record.revision })}</span>
          {stats.modelCount === 0 ? (
            <span>{gt("No model evidence recorded.")}</span>
          ) : (
            <>
              <span>{simMemoryTransferStatusLabel(stats.overallTransferStatus, m)}</span>
              {stats.verdictCount > 0 && (
                <span>
                  {simMemoryPassRatioLabel(
                    {
                      passes: stats.totalPasses,
                      verdictCount: stats.verdictCount,
                      passRate: stats.passRate,
                    },
                    m,
                  )}
                </span>
              )}
            </>
          )}
        </span>
      </span>
      <ChevronRightIcon
        aria-hidden
        className="mt-0.5 size-4 text-muted-foreground rtl:rotate-180"
      />
    </button>
  );
}

function RecordLabel({ children }: { children: string }) {
  return (
    <Badge variant="outline" className="max-w-full" title={children}>
      <span className="truncate">{children}</span>
    </Badge>
  );
}
