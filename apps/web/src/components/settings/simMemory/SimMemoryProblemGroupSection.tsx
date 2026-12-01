import {
  simMemoryRecordKeysEqual,
  simMemoryRecordSelectionKey,
  simMemoryUncategorizedGroupLabel,
} from "@egresscode/client-runtime/sim-memory-presentation";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useId } from "react";

import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";

import { SimMemoryRecordCard } from "./SimMemoryRecordCard";
import {
  projectLabelMapKey,
  type SimMemoryProblemGroupSectionProps,
} from "./simMemoryLedger.logic";

export function SimMemoryProblemGroupSection({
  group,
  selectedKey,
  environmentLabels,
  projectLabels,
  showEnvironmentBadge,
  defaultCollapsed = false,
  onSelectRecord,
}: SimMemoryProblemGroupSectionProps) {
  const gt = useGT();
  const m = useMessages();
  const titleId = useId();

  return (
    <Collapsible
      render={<section />}
      defaultOpen={!defaultCollapsed}
      aria-labelledby={titleId}
      className="min-w-0 space-y-1.5"
    >
      <h3>
        <CollapsibleTrigger
          render={<Button variant="ghost" size="sm-multiline" />}
          className="group w-full justify-start text-start"
        >
          <ChevronDownIcon
            aria-hidden
            className="-rotate-90 group-aria-expanded:rotate-0 rtl:rotate-90"
          />
          <span id={titleId} className="min-w-0 flex-1 wrap-anywhere">
            {group.problemGroup ?? simMemoryUncategorizedGroupLabel(m)}
          </span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {gt("{count, plural, one {{count} record} other {{count} records}}", {
              count: group.entries.length,
            })}
          </span>
        </CollapsibleTrigger>
      </h3>
      <CollapsiblePanel animate={false}>
        <ul className="grid min-w-0 gap-2">
          {group.entries.map((entry) => {
            const { environmentId, record } = entry;
            const key = { environmentId, id: record.id };
            const projectLabel = record.projectId
              ? projectLabels?.get(projectLabelMapKey(environmentId, record.projectId))
              : undefined;

            return (
              <li key={simMemoryRecordSelectionKey(key)} className="min-w-0">
                <SimMemoryRecordCard
                  entry={entry}
                  selected={simMemoryRecordKeysEqual(key, selectedKey)}
                  environmentLabel={environmentLabels?.get(environmentId)}
                  projectLabel={projectLabel}
                  showEnvironmentBadge={showEnvironmentBadge}
                  onSelect={onSelectRecord}
                />
              </li>
            );
          })}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}
