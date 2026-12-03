import {
  effectiveSimMemoryProblemGroup,
  effectiveSimMemoryStatus,
  simMemoryDomainLabel,
  simMemoryPassRatioLabel,
  simMemoryRecordSelectionKey,
  simMemoryScopeLabel,
  simMemoryStatusLabel,
  simMemoryTransferStatusLabel,
  simMemoryUncategorizedGroupLabel,
  summarizeSimModelStat,
} from "@egresscode/client-runtime/sim-memory-presentation";
import { useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "~/components/ui/sheet";

import type {
  SimMemoryDetailSheetProps,
  SimMemoryEnvironmentRecord,
  SimMemoryRecordKey,
} from "./simMemoryLedger.logic";

export function SimMemoryDetailSheet({
  entry,
  open,
  lineage,
  environmentLabel,
  projectLabel,
  permissions,
  isBusy,
  staleNotice,
  onClose,
  onSelectRecord,
  onRevise,
  onRecordObservation,
  onRequestScopeChange,
  onRequestStatusChange,
}: SimMemoryDetailSheetProps) {
  const gt = useGT();
  const m = useMessages();
  const record = entry?.record;
  const status = record && effectiveSimMemoryStatus(record);
  const isSuperseded = status === "superseded" || lineage?.isSuperseded === true;

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <SheetPopup layer="dialog">
        <SheetHeader className="shrink-0">
          <div className="min-w-0 pe-8">
            <SheetTitle>{gt("Memory record")}</SheetTitle>
            {entry && (
              <SheetDescription>
                <span className="wrap-anywhere">{environmentLabel ?? entry.environmentId}</span>
              </SheetDescription>
            )}
          </div>
        </SheetHeader>
        {entry && record && status !== undefined ? (
          <div
            aria-busy={isBusy}
            className="grid min-h-0 min-w-0 gap-5 overflow-y-auto px-4 pb-6 sm:px-6"
          >
            {staleNotice && (
              <p
                role="status"
                className="rounded-lg border border-warning/32 bg-warning-surface p-3 text-sm text-warning-foreground wrap-anywhere"
              >
                {staleNotice}
              </p>
            )}
            <section className="min-w-0 space-y-2">
              <div className="flex flex-wrap gap-1.5">
                <Badge variant="outline">{simMemoryScopeLabel(record.scope, m)}</Badge>
                <Badge variant="secondary">{simMemoryStatusLabel(status, m)}</Badge>
              </div>
              <p className="text-base font-medium whitespace-pre-wrap wrap-anywhere">
                {record.text}
              </p>
              <dl className="grid min-w-0 grid-cols-2 gap-2">
                {record.scope === "project" && (
                  <DetailField label={gt("Project")} value={projectLabel ?? record.projectId} />
                )}
                <DetailField label={gt("Domain")} value={simMemoryDomainLabel(record.domain, m)} />
                <DetailField
                  label={gt("Problem group")}
                  value={
                    effectiveSimMemoryProblemGroup(record) ?? simMemoryUncategorizedGroupLabel(m)
                  }
                />
                <DetailField label={gt("Revision")} value={record.revision} />
                <DetailField label={gt("Occurrences")} value={record.occurrences} />
                <DetailField
                  label={gt("Recorded")}
                  value={<time dateTime={record.date}>{record.date}</time>}
                />
                <DetailField
                  label={gt("Last updated")}
                  value={<time dateTime={record.updatedAt}>{record.updatedAt}</time>}
                />
                {record.model && <DetailField label={gt("Source model")} value={record.model} />}
                {record.requestedModel && (
                  <DetailField label={gt("Requested model")} value={record.requestedModel} />
                )}
                {record.providerInstanceId && (
                  <DetailField label={gt("Source provider")} value={record.providerInstanceId} />
                )}
                {record.severity && <DetailField label={gt("Severity")} value={record.severity} />}
                {!!record.roles?.length && (
                  <DetailField label={gt("Roles")} value={record.roles.join(", ")} />
                )}
                {!!record.paths?.length && (
                  <div className="col-span-2 min-w-0">
                    <dt className="text-xs text-muted-foreground">{gt("Paths")}</dt>
                    <dd>
                      <ul className="text-sm wrap-anywhere">
                        {record.paths.map((path) => (
                          <li key={path}>
                            <code>{path}</code>
                          </li>
                        ))}
                      </ul>
                    </dd>
                  </div>
                )}
              </dl>
            </section>

            <section className="min-w-0 space-y-2">
              <h3 className="text-sm font-semibold">{gt("Causal chain")}</h3>
              <div className="grid min-w-0 gap-3 rounded-lg border border-border p-3">
                <dl className="grid min-w-0 gap-3">
                  <DetailField label={gt("Root cause")} value={record.rootCause} />
                  <DetailField label={gt("Rationale")} value={record.rationale} />
                </dl>
                <dl className="grid min-w-0 gap-3 border-t border-border pt-3 sm:grid-cols-2">
                  <DetailField label={gt("Predicted outcome")} value={record.predicted} />
                  <DetailField label={gt("Observed outcome")} value={record.observed} />
                </dl>
              </div>
            </section>

            <section className="min-w-0 space-y-2">
              <h3 className="text-sm font-semibold">{gt("Revision lineage")}</h3>
              {lineage?.supersedes ? (
                <LineageLink
                  label={gt("Supersedes")}
                  target={lineage.supersedes}
                  onSelect={onSelectRecord}
                />
              ) : record.supersedesId !== undefined ? (
                <p className="text-sm text-muted-foreground">
                  {gt("Previous record is unavailable.")}
                </p>
              ) : null}
              {lineage?.supersededBy.map((target) => (
                <LineageLink
                  key={simMemoryRecordSelectionKey({
                    environmentId: target.environmentId,
                    id: target.record.id,
                  })}
                  label={gt("Superseded by")}
                  target={target}
                  onSelect={onSelectRecord}
                />
              ))}
              {!lineage?.supersededBy.length &&
                (isSuperseded || (record.supersedesId === undefined && !lineage?.supersedes)) && (
                  <p className="text-sm text-muted-foreground">
                    {isSuperseded
                      ? gt("Replacement record is unavailable.")
                      : gt("No linked revisions.")}
                  </p>
                )}
            </section>

            <section className="min-w-0 space-y-2">
              <h3 className="text-sm font-semibold">{gt("Model evidence")}</h3>
              {record.modelStats.length === 0 ? (
                <p className="text-sm text-muted-foreground">{gt("No model evidence recorded.")}</p>
              ) : (
                <ul className="grid min-w-0 gap-2">
                  {record.modelStats.map((stat) => {
                    const { verdictCount, passRate } = summarizeSimModelStat(stat);
                    return (
                      <li
                        key={JSON.stringify([stat.model, stat.providerInstanceId])}
                        className="min-w-0 space-y-2 rounded-lg border border-border p-3"
                      >
                        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 wrap-anywhere">
                            <h4 className="text-sm font-medium">{stat.model}</h4>
                            {stat.providerInstanceId && (
                              <p className="text-xs text-muted-foreground">
                                {stat.providerInstanceId}
                              </p>
                            )}
                          </div>
                          <Badge variant="outline">
                            {simMemoryTransferStatusLabel(stat.transferStatus, m)}
                          </Badge>
                        </div>
                        <dl className="grid min-w-0 grid-cols-2 gap-2 tabular-nums sm:grid-cols-3">
                          <DetailField label={gt("Injections")} value={stat.injections} />
                          <DetailField label={gt("Passes")} value={stat.passes} />
                          <DetailField label={gt("Failures")} value={stat.fails} />
                          <DetailField label={gt("Retries")} value={stat.retries} />
                          <DetailField
                            label={gt("Pass rate")}
                            value={
                              verdictCount === 0
                                ? gt("No pass/fail verdicts")
                                : simMemoryPassRatioLabel(
                                    { passes: stat.passes, verdictCount, passRate },
                                    m,
                                  )
                            }
                          />
                        </dl>
                        {(stat.lastObservedSummary || stat.lastObservedAt) && (
                          <dl>
                            <DetailField
                              label={gt("Last observation")}
                              value={stat.lastObservedSummary}
                            />
                            {stat.lastObservedAt && (
                              <DetailField
                                label={gt("Observed at")}
                                value={
                                  <time dateTime={stat.lastObservedAt}>{stat.lastObservedAt}</time>
                                }
                              />
                            )}
                          </dl>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            {(permissions.canRecordObservation ||
              (!isSuperseded &&
                (permissions.canRevise ||
                  permissions.canSetScope ||
                  permissions.canSetStatus))) && (
              <div className="flex min-w-0 flex-wrap gap-2 border-t border-border pt-3">
                {permissions.canRevise && !isSuperseded && (
                  <>
                    <Button
                      variant="outline"
                      size="sm-multiline"
                      disabled={isBusy}
                      onClick={() => onRevise(entry, "update_in_place")}
                    >
                      {gt("Revise")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm-multiline"
                      disabled={isBusy}
                      onClick={() => onRevise(entry, "supersede")}
                    >
                      {gt("Supersede")}
                    </Button>
                  </>
                )}
                {permissions.canRecordObservation && (
                  <Button
                    variant="outline"
                    size="sm-multiline"
                    disabled={isBusy}
                    onClick={() => onRecordObservation(entry)}
                  >
                    {gt("Record observation")}
                  </Button>
                )}
                {permissions.canSetScope && !isSuperseded && (
                  <Button
                    variant="outline"
                    size="sm-multiline"
                    disabled={isBusy}
                    onClick={() =>
                      onRequestScopeChange(entry, record.scope === "project" ? "global" : "project")
                    }
                  >
                    {record.scope === "project" ? gt("Promote to global") : gt("Move to project")}
                  </Button>
                )}
                {permissions.canSetStatus && !isSuperseded && (
                  <Button
                    variant="outline"
                    size="sm-multiline"
                    disabled={isBusy}
                    onClick={() =>
                      onRequestStatusChange(entry, status === "retired" ? "active" : "retired")
                    }
                  >
                    {status === "retired" ? gt("Reactivate") : gt("Retire")}
                  </Button>
                )}
              </div>
            )}
          </div>
        ) : (
          <p role="status" className="px-6 pb-6 text-sm text-muted-foreground">
            {staleNotice ?? gt("No record available.")}
          </p>
        )}
      </SheetPopup>
    </Sheet>
  );
}

function DetailField({ label, value }: { label: string; value: ReactNode }) {
  const gt = useGT();
  const present = typeof value === "string" ? value.trim().length > 0 : value != null;
  return (
    <div className="min-w-0 space-y-0.5">
      <dt className="text-xs text-muted-foreground wrap-anywhere">{label}</dt>
      <dd className="text-sm whitespace-pre-wrap wrap-anywhere">
        {present ? value : <span className="text-muted-foreground">{gt("Not recorded")}</span>}
      </dd>
    </div>
  );
}

function LineageLink({
  label,
  target,
  onSelect,
}: {
  label: string;
  target: SimMemoryEnvironmentRecord;
  onSelect: (key: SimMemoryRecordKey) => void;
}) {
  return (
    <Button
      variant="outline"
      size="sm-multiline"
      className="w-full justify-start text-start"
      onClick={() => onSelect({ environmentId: target.environmentId, id: target.record.id })}
    >
      <span className="min-w-0 wrap-anywhere">
        <span className="block text-xs text-muted-foreground">{label}</span>
        <span className="line-clamp-2">{target.record.text}</span>
      </span>
    </Button>
  );
}
