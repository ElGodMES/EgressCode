import { SIM_MEMORY_SCOPES, SIM_TRANSFER_STATUSES } from "@egresscode/contracts";
import {
  simMemoryDomainLabel,
  simMemoryScopeLabel,
  simMemoryStatusLabel,
  simMemoryTransferStatusLabel,
  simMemoryUncategorizedGroupLabel,
} from "@egresscode/client-runtime/sim-memory-presentation";
import { useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useId, useRef } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";

import type { SimMemoryFilterBarProps, SimMemoryLedgerFilter } from "./simMemoryLedger.logic";

interface FilterOption<Value extends string> {
  readonly value: Value;
  readonly label: string;
}

function FilterSelect<Value extends string>({
  label,
  value,
  options,
  labelValue,
  onChange,
}: {
  label: string;
  value: Value | undefined;
  options: readonly FilterOption<Value>[];
  labelValue: (value: Value) => string;
  onChange: (value: Value | undefined) => void;
}) {
  const gt = useGT();
  const id = useId();
  const items =
    value === undefined || options.some((option) => option.value === value)
      ? options
      : [{ value, label: labelValue(value) }, ...options];
  if (items.length === 0) return null;

  return (
    <div className="grid min-w-0 flex-[1_1_9rem] gap-1">
      <span id={id} className="text-xs text-muted-foreground wrap-anywhere">
        {label}
      </span>
      <Select<Value>
        items={items}
        value={value ?? null}
        onValueChange={(next) => onChange(next ?? undefined)}
      >
        <SelectTrigger aria-labelledby={id} size="sm" className="min-w-0">
          <SelectValue placeholder={gt("All")} />
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          <SelectItem value={null}>{gt("All")}</SelectItem>
          {items.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              <span className="block wrap-anywhere">{option.label}</span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

export function SimMemoryFilterBar({
  filter,
  facets,
  viewMode,
  environments = [],
  totalCount,
  filteredCount,
  onFilterChange,
  onClearFilters,
  onViewModeChange,
}: SimMemoryFilterBarProps) {
  const gt = useGT();
  const m = useMessages();
  const searchRef = useRef<HTMLInputElement>(null);

  const setFilter = <Key extends keyof SimMemoryLedgerFilter>(
    key: Key,
    value: SimMemoryLedgerFilter[Key],
  ) => onFilterChange({ ...filter, [key]: value });
  const selectFilter = <Value extends string>(
    label: string,
    currentValue: Value | undefined,
    values: readonly Value[],
    labelValue: (value: Value) => string,
    onChange: (value: Value | undefined) => void,
  ) => (
    <FilterSelect
      label={label}
      value={currentValue}
      options={values.map((value) => ({ value, label: labelValue(value) }))}
      labelValue={labelValue}
      onChange={onChange}
    />
  );

  const environmentLabel = (environmentId: string) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;
  const groupValue =
    filter.problemGroup === null
      ? "uncategorized"
      : filter.problemGroup === undefined
        ? undefined
        : `group:${filter.problemGroup}`;
  const groupLabel = (value: string) =>
    value === "uncategorized" ? simMemoryUncategorizedGroupLabel(m) : value.slice("group:".length);
  const groupLabelText = gt("Problem group");
  const latestLabel = gt("Latest revisions only");
  const chips: Array<{ key: keyof SimMemoryLedgerFilter; name: string; value: string }> = [];
  if (filter.query?.trim()) chips.push({ key: "query", name: gt("Search"), value: filter.query });
  if (filter.environmentId !== undefined)
    chips.push({
      key: "environmentId",
      name: gt("Environment"),
      value: environmentLabel(filter.environmentId),
    });
  if (filter.scope !== undefined)
    chips.push({ key: "scope", name: gt("Scope"), value: simMemoryScopeLabel(filter.scope, m) });
  if (filter.status !== undefined)
    chips.push({
      key: "status",
      name: gt("Status"),
      value: simMemoryStatusLabel(filter.status, m),
    });
  if (filter.domain !== undefined)
    chips.push({
      key: "domain",
      name: gt("Domain"),
      value: simMemoryDomainLabel(filter.domain, m),
    });
  if (filter.model !== undefined)
    chips.push({ key: "model", name: gt("Model"), value: filter.model });
  if (filter.role !== undefined) chips.push({ key: "role", name: gt("Role"), value: filter.role });
  if (groupValue !== undefined)
    chips.push({ key: "problemGroup", name: groupLabelText, value: groupLabel(groupValue) });
  if (filter.transferStatus !== undefined)
    chips.push({
      key: "transferStatus",
      name: gt("Transfer status"),
      value: simMemoryTransferStatusLabel(filter.transferStatus, m),
    });
  if (filter.latestRevisionOnly)
    chips.push({ key: "latestRevisionOnly", name: gt("Revisions"), value: latestLabel });

  return (
    <section aria-label={gt("Memory filters")} className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-[1_1_12rem]">
          <Input
            ref={searchRef}
            type="search"
            aria-label={gt("Search memory")}
            placeholder={gt("Search memory")}
            value={filter.query ?? ""}
            onChange={(event) => setFilter("query", event.target.value || undefined)}
          />
        </div>
        <ToggleGroup
          aria-label={gt("Memory view")}
          variant="segmented"
          value={[viewMode]}
          onValueChange={([mode]) => {
            if (mode === "grouped" || mode === "list") onViewModeChange(mode);
          }}
        >
          <Toggle value="grouped">{gt("Grouped")}</Toggle>
          <Toggle value="list">{gt("List")}</Toggle>
        </ToggleGroup>
      </div>
      <div className="flex flex-wrap gap-2">
        {selectFilter(
          gt("Environment"),
          filter.environmentId,
          environments.map((option) => option.environmentId),
          environmentLabel,
          (value) => setFilter("environmentId", value),
        )}
        {selectFilter(
          gt("Scope"),
          filter.scope,
          SIM_MEMORY_SCOPES,
          (value) => simMemoryScopeLabel(value, m),
          (value) => setFilter("scope", value),
        )}
        {selectFilter(
          gt("Status"),
          filter.status,
          facets.statuses,
          (value) => simMemoryStatusLabel(value, m),
          (value) => setFilter("status", value),
        )}
        {selectFilter(
          gt("Domain"),
          filter.domain,
          facets.domains,
          (value) => simMemoryDomainLabel(value, m),
          (value) => setFilter("domain", value),
        )}
        {selectFilter(
          gt("Model"),
          filter.model,
          facets.models,
          (value) => value,
          (value) => setFilter("model", value),
        )}
        <FilterSelect
          label={groupLabelText}
          value={groupValue}
          options={[
            ...facets.problemGroups.map((value) => ({ value: `group:${value}`, label: value })),
            ...(facets.hasUncategorized
              ? [{ value: "uncategorized", label: simMemoryUncategorizedGroupLabel(m) }]
              : []),
          ]}
          labelValue={groupLabel}
          onChange={(value) =>
            setFilter(
              "problemGroup",
              value === undefined
                ? undefined
                : value === "uncategorized"
                  ? null
                  : groupLabel(value),
            )
          }
        />
        {selectFilter(
          gt("Role"),
          filter.role,
          facets.roles,
          (value) => value,
          (value) => setFilter("role", value),
        )}
        {selectFilter(
          gt("Transfer status"),
          filter.transferStatus,
          SIM_TRANSFER_STATUSES,
          (value) => simMemoryTransferStatusLabel(value, m),
          (value) => setFilter("transferStatus", value),
        )}
        <FilterSelect
          label={gt("Revisions")}
          value={filter.latestRevisionOnly ? "latest" : undefined}
          options={[{ value: "latest", label: latestLabel }]}
          labelValue={() => latestLabel}
          onChange={(value) =>
            setFilter("latestRevisionOnly", value === undefined ? undefined : true)
          }
        />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <p aria-live="polite" className="text-xs text-muted-foreground">
          {gt("Showing {count} of {total} records", { count: filteredCount, total: totalCount })}
        </p>
        {chips.map(({ key, name, value }) => (
          <Button
            key={key}
            size="sm-pill"
            variant="outline"
            className="max-w-full"
            aria-label={
              key === "query" ? gt("Remove search filter") : gt("Remove {name} filter", { name })
            }
            title={value}
            onClick={() => {
              setFilter(key, undefined);
              searchRef.current?.focus();
            }}
          >
            <span className="min-w-0 truncate">{value}</span>
            <XIcon aria-hidden />
          </Button>
        ))}
        {chips.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onClearFilters();
              searchRef.current?.focus();
            }}
          >
            {gt("Clear filters")}
          </Button>
        )}
      </div>
    </section>
  );
}
