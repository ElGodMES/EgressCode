import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type SimMemoryRecord,
} from "@egresscode/contracts";
import {
  collectSimMemoryFilterFacets,
  filterSimMemoryRecords,
  groupSimMemoryRecords,
  resolveSimMemoryLineage,
  summarizeSimMemoryLedger,
} from "@egresscode/client-runtime/sim-memory-presentation";
import { useState } from "react";
import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { SimMemoryDetailSheet } from "./SimMemoryDetailSheet";
import { SimMemoryFilterBar } from "./SimMemoryFilterBar";
import { SimMemoryKpiStrip } from "./SimMemoryKpiStrip";
import { SimMemoryProblemGroupSection } from "./SimMemoryProblemGroupSection";
import { SimMemoryRecordCard } from "./SimMemoryRecordCard";
import type {
  SimMemoryEnvironmentRecord,
  SimMemoryLedgerFilter,
  SimMemoryRecordKey,
  SimMemoryViewMode,
} from "./simMemoryLedger.logic";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const legacyRecord: SimMemoryRecord = {
  id: "rule",
  lessonId: "legacy",
  text: "Prefer a focused regression test",
  projectId: ProjectId.make("project"),
  scope: "project",
  date: "2026-06-01",
  updatedAt: "2026-06-01T00:00:00Z",
  occurrences: 1,
  revision: 1,
  status: "active",
  modelStats: [],
};
const legacy = { environmentId: local, record: legacyRecord };
const current = {
  environmentId: remote,
  record: {
    ...legacyRecord,
    text: "Wait for the persisted event",
    problemGroup: "Race conditions",
    domain: "testing",
    modelStats: [
      {
        model: "test-model",
        providerInstanceId: ProviderInstanceId.make("team-runner"),
        injections: 3,
        passes: 0,
        fails: 0,
        retries: 2,
        transferStatus: "untested",
      },
    ],
  },
} satisfies SimMemoryEnvironmentRecord;

function BrowseFixture() {
  const entries = [legacy, current];
  const [filter, setFilter] = useState<SimMemoryLedgerFilter>({});
  const [viewMode, setViewMode] = useState<SimMemoryViewMode>("grouped");
  const [selected, setSelected] = useState<SimMemoryRecordKey | null>(null);
  const filtered = filterSimMemoryRecords(entries, filter);
  return (
    <>
      <SimMemoryKpiStrip
        summary={summarizeSimMemoryLedger(filtered)}
        hasActiveFilters={filter.query !== undefined || filter.problemGroup !== undefined}
        totalUnfilteredCount={entries.length}
      />
      <SimMemoryFilterBar
        filter={filter}
        facets={collectSimMemoryFilterFacets(entries)}
        viewMode={viewMode}
        totalCount={entries.length}
        filteredCount={filtered.length}
        onFilterChange={setFilter}
        onClearFilters={() => setFilter({})}
        onViewModeChange={setViewMode}
      />
      {viewMode === "grouped"
        ? groupSimMemoryRecords(filtered).map((group) => (
            <SimMemoryProblemGroupSection
              key={group.key}
              group={group}
              selectedKey={selected}
              onSelectRecord={setSelected}
            />
          ))
        : filtered.map((entry) => (
            <SimMemoryRecordCard
              key={entry.environmentId}
              entry={entry}
              selected={
                selected?.environmentId === entry.environmentId && selected.id === entry.record.id
              }
              showProblemGroupBadge
              onSelect={setSelected}
            />
          ))}
    </>
  );
}

function detail(entry: SimMemoryEnvironmentRecord, entries = [entry], onSelectRecord = vi.fn()) {
  return (
    <SimMemoryDetailSheet
      entry={entry}
      open
      lineage={resolveSimMemoryLineage(entries, entry)}
      permissions={{
        canCreate: false,
        canRevise: false,
        canSetScope: false,
        canSetStatus: false,
        canRecordObservation: false,
      }}
      onClose={vi.fn()}
      onSelectRecord={onSelectRecord}
      onRevise={vi.fn()}
      onRecordObservation={vi.fn()}
      onRequestScopeChange={vi.fn()}
      onRequestStatusChange={vi.fn()}
    />
  );
}

it("filters grouped records and their KPIs, then removes a filter by keyboard", async () => {
  await using screen = await render(<BrowseFixture />);
  await expect.element(screen.getByRole("button", { name: /Uncategorized/ })).toBeVisible();

  const query = screen.getByRole("searchbox", { name: "Search memory" });
  await query.fill("persisted event");
  await expect.element(screen.getByText("Showing 1 of 2 records")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /Prefer a focused/ }))
    .not.toBeInTheDocument();
  const summary = screen.getByRole("region", { name: "Memory summary" });
  await expect.element(summary.getByText("Summary for 1 of 2 records")).toBeVisible();
  await expect.element(summary.getByText("1", { exact: true }).first()).toBeVisible();
  await expect.element(summary.getByText("No pass/fail verdicts")).toBeVisible();

  const dismiss = screen.getByRole("button", { name: /Remove search filter/ });
  await dismiss.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(query).toHaveValue("");
  await expect.element(query).toHaveFocus();
  await expect.element(screen.getByRole("button", { name: /Prefer a focused/ })).toBeVisible();
});

it("selects and clears the Uncategorized facet without treating it as All", async () => {
  await using screen = await render(<BrowseFixture />);
  const picker = screen.getByRole("combobox", { name: "Problem group" });
  await picker.click();
  await page.getByRole("option", { name: "Uncategorized" }).click();
  await expect.element(screen.getByText("Showing 1 of 2 records")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /Wait for the persisted event/ }))
    .not.toBeInTheDocument();

  await picker.click();
  await page.getByRole("option", { name: "All", exact: true }).click();
  await expect.element(screen.getByText("Showing 2 of 2 records")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /Wait for the persisted event/ }))
    .toBeVisible();
});

it("collapses a group and supports list selection with environment-qualified identity", async () => {
  await using screen = await render(<BrowseFixture />);
  const group = screen.getByRole("button", { name: /Race conditions/ });
  await group.click();
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(screen.getByRole("button", { name: /Wait for the persisted event/ }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "List" }).click();
  const remoteCard = screen.getByRole("button", { name: /Wait for the persisted event/ });
  await expect.element(remoteCard).toBeVisible();
  await remoteCard.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(remoteCard).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(screen.getByRole("button", { name: /Prefer a focused/ }))
    .toHaveAttribute("aria-pressed", "false");
});

it("shows missing legacy causal data without inventing evidence or offering writes", async () => {
  await using _screen = await render(detail(legacy));
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await expect.element(sheet.getByText(legacy.record.text, { exact: true })).toBeVisible();
  await expect.element(sheet.getByText("No model evidence recorded.")).toBeVisible();
  await expect.element(sheet.getByText("Not recorded", { exact: true }).first()).toBeVisible();
  await expect.element(sheet.getByRole("button", { name: "Revise" })).not.toBeInTheDocument();
});

it("shows the predecessor when a superseded record's replacement is unavailable", async () => {
  const middle = {
    ...legacy,
    record: {
      ...legacy.record,
      id: "middle",
      status: "superseded",
      supersedesId: legacy.record.id,
    },
  } satisfies SimMemoryEnvironmentRecord;
  const replacement = {
    ...legacy,
    record: {
      ...legacy.record,
      id: "newest",
      text: "Newest rule",
      supersedesId: middle.record.id,
    },
  };
  const onSelectRecord = vi.fn();
  await using screen = await render(detail(middle, [legacy, middle, replacement], onSelectRecord));
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await sheet.getByRole("button", { name: /Superseded by Newest rule/ }).click();
  expect(onSelectRecord).toHaveBeenCalledWith({ environmentId: local, id: "newest" });
  const unavailable = sheet.getByText("Replacement record is unavailable.");
  await expect.element(unavailable).not.toBeInTheDocument();

  await screen.rerender(detail(middle, [legacy, middle], onSelectRecord));
  await expect
    .element(sheet.getByRole("button", { name: /Supersedes Prefer a focused regression test/ }))
    .toBeVisible();
  await expect.element(unavailable).toBeVisible();
});

it("wraps long causal details and shows untested evidence and navigable lineage", async () => {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(320, 720);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(width, height) };
  const text = "unbroken".repeat(95);
  const predecessor = {
    ...current,
    record: { ...current.record, id: "older", text: "Previous rule" },
  };
  const entry = {
    ...current,
    record: {
      ...current.record,
      supersedesId: predecessor.record.id,
      rootCause: text,
      predicted: "Waiter receives the committed payload",
      observed: "Waiter received the committed payload",
    },
  };
  const onSelectRecord = vi.fn();
  await using _screen = await render(detail(entry, [entry, predecessor], onSelectRecord));
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await expect.element(sheet.getByText(entry.record.predicted)).toBeVisible();
  await expect.element(sheet.getByText(entry.record.observed)).toBeVisible();
  await expect.element(sheet.getByText("team-runner", { exact: true })).toBeVisible();
  await expect.element(sheet.getByText("No pass/fail verdicts")).toBeVisible();
  await expect.element(sheet.getByText("0%", { exact: true })).not.toBeInTheDocument();
  const rootCause = sheet.getByText(text, { exact: true }).element();
  expect(rootCause.clientWidth).toBeGreaterThan(0);
  expect(rootCause.scrollWidth).toBeLessThanOrEqual(rootCause.clientWidth);
  expect(sheet.element().scrollWidth).toBeLessThanOrEqual(sheet.element().clientWidth);
  await sheet.getByRole("button", { name: /Previous rule/ }).click();
  expect(onSelectRecord).toHaveBeenCalledWith({ environmentId: remote, id: "older" });
});
