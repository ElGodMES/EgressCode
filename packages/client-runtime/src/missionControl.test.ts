import { describe, expect, it } from "vite-plus/test";
import type {
  CompletionReceiptSummary,
  OrchestrationV2FileReservation,
  OrchestrationV2ThreadScratchpadItem,
} from "@egresscode/contracts";
import { NodeId, ThreadId } from "@egresscode/contracts";

import {
  deriveChecklistDagState,
  extractVisualSnapshots,
  filterScratchpadEntries,
  formatDiagnosticLocation,
  normalizeScratchpadEntries,
  summarizeReservationConflicts,
} from "./missionControl.ts";

const checklistItem = (
  id: string,
  status: OrchestrationV2ThreadScratchpadItem["status"],
  dependsOn?: ReadonlyArray<string>,
): OrchestrationV2ThreadScratchpadItem => ({
  id,
  text: `Task ${id}`,
  status,
  ...(dependsOn === undefined ? {} : { dependsOn }),
});

const receipt = (checklistItemId: string): CompletionReceiptSummary => ({
  id: `receipt-${checklistItemId}`,
  taskId: NodeId.make(`task-${checklistItemId}`),
  childThreadId: ThreadId.make(`child-${checklistItemId}`),
  checklistItemId,
  baseSha: "abc123",
  headSha: "def456",
  root: "/repo",
  files: ["src/a.ts"],
  additions: 3,
  deletions: 1,
  status: "passed",
  checks: [{ source: "typecheck", exitCode: 0, errorCount: 0, warningCount: 0 }],
  completedAt: "2026-12-01T00:00:00.000Z",
});

describe("deriveChecklistDagState", () => {
  it("marks ready, blocked with blockingIds, in_progress, and completed items", () => {
    const items = [
      checklistItem("p3-1", "completed"),
      checklistItem("p3-2", "in_progress", ["p3-1"]),
      checklistItem("p3-3", "pending", ["p3-2"]),
      checklistItem("p3-4", "pending", ["p3-1"]),
      checklistItem("p3-5", "pending", ["p3-1", "p3-2"]),
      checklistItem("p3-6", "pending"),
    ];
    const derived = deriveChecklistDagState(items);
    expect(derived.map((item) => item.readiness)).toEqual([
      "completed",
      "in_progress",
      "blocked",
      "ready",
      "blocked",
      "ready",
    ]);
    expect(derived[2]!.blockingIds).toEqual(["p3-2"]);
    expect(derived[2]!.satisfiedIds).toEqual([]);
    expect(derived[4]!.blockingIds).toEqual(["p3-2"]);
    expect(derived[4]!.satisfiedIds).toEqual(["p3-1"]);
  });

  it("treats a cleared dependency id as satisfied", () => {
    const derived = deriveChecklistDagState([checklistItem("kept", "pending", ["cleared-away"])]);
    expect(derived[0]!.readiness).toBe("ready");
    expect(derived[0]!.blockingIds).toEqual([]);
    expect(derived[0]!.satisfiedIds).toEqual([]);
  });

  it("links a completion receipt to its checklist item", () => {
    const items = [checklistItem("p3-1", "completed"), checklistItem("p3-2", "pending")];
    const derived = deriveChecklistDagState(items, [receipt("p3-1")]);
    expect(derived[0]!.receipt?.id).toBe("receipt-p3-1");
    expect(derived[1]!.receipt).toBeNull();
  });
});

describe("summarizeReservationConflicts", () => {
  const reservation = (
    id: string,
    ownerThreadId: string,
    files: ReadonlyArray<string>,
    releasedAt: string | null = null,
  ): OrchestrationV2FileReservation => ({
    id,
    teamThreadId: ThreadId.make("team"),
    ownerThreadId: ThreadId.make(ownerThreadId),
    root: "/repo",
    files: [...files],
    mode: "warn",
    createdAt: "2026-12-01T00:00:00.000Z",
    expiresAt: null,
    releasedAt,
  });

  it("reports overlapping files between different owners only", () => {
    const a = reservation("r-a", "thread-a", ["src/a.ts", "src/shared.ts"]);
    const b = reservation("r-b", "thread-b", ["src/shared.ts", "src/b.ts"]);
    const c = reservation("r-c", "thread-c", ["src/c.ts"]);
    const summaries = summarizeReservationConflicts([a, b, c]);
    expect(summaries).toHaveLength(2);
    const summaryA = summaries.find((entry) => entry.reservation.id === "r-a")!;
    const summaryB = summaries.find((entry) => entry.reservation.id === "r-b")!;
    expect(summaryA.overlappingReservationIds).toEqual(["r-b"]);
    expect(summaryA.overlappingPaths).toEqual(["src/shared.ts"]);
    expect(summaryB.overlappingReservationIds).toEqual(["r-a"]);
    expect(summaryB.overlappingPaths).toEqual(["src/shared.ts"]);
  });

  it("ignores released reservations and same-owner overlap", () => {
    const held = reservation("r-held", "thread-a", ["src/a.ts"]);
    const released = reservation("r-gone", "thread-b", ["src/a.ts"], "2026-12-01T01:00:00.000Z");
    const sameOwner = reservation("r-same", "thread-a", ["src/a.ts"]);
    expect(summarizeReservationConflicts([held, released, sameOwner])).toEqual([]);
  });
});

describe("extractVisualSnapshots", () => {
  it("extracts structured markers and attachment image targets, deduplicated", () => {
    const text = [
      '<!-- ec-snapshot:v1 attachmentId="att-1" kind="workbench" title="Card" width="800" height="600" -->',
      "![Card](attachment:att-1)",
      "![Preview](attachment:att-2)",
    ].join("\n");
    const snapshots = extractVisualSnapshots(text);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toEqual({
      kind: "attachment",
      attachmentId: "att-1",
      sourceKind: "workbench",
      title: "Card",
      width: 800,
      height: 600,
    });
    expect(snapshots[1]).toMatchObject({
      kind: "attachment",
      attachmentId: "att-2",
      sourceKind: "attachment",
    });
  });

  it("extracts workspace-relative image links", () => {
    const snapshots = extractVisualSnapshots("![Shot](snapshots/run-1.webp)\n![P](a.png)");
    expect(snapshots).toEqual([
      { kind: "workspace-file", path: "snapshots/run-1.webp", title: "Shot" },
      { kind: "workspace-file", path: "a.png", title: "P" },
    ]);
  });

  it.each([
    "![Shot](C:\\shots\\run.png)",
    "![Shot](C:/shots/run.png)",
    "![Shot](/Users/dev/shots/run.png)",
    "![Shot](/home/dev/shots/run.png)",
    "![Shot](file:///Users/dev/shots/run.png)",
    "![Shot](file://server/share/run.png)",
  ])("classifies the raw local path in %s as unsupported", (line) => {
    const snapshots = extractVisualSnapshots(line);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.kind).toBe("unsupported-local-path");
    expect((snapshots[0] as { rawPath: string }).rawPath.length).toBeGreaterThan(0);
  });

  it("ignores non-image relative targets and bare text without throwing", () => {
    expect(extractVisualSnapshots("notes about C:\\shots\\run.png in prose")).toEqual([]);
    expect(extractVisualSnapshots("![doc](docs/readme.md)")).toEqual([]);
    expect(extractVisualSnapshots("plain notes")).toEqual([]);
  });
});

const NOTE_TEXT = [
  '<!-- ec-note:v1 ts=2026-12-01T10:00:00.000Z author="Planner" len=42 -->',
  "### [Planner] Phase 3 plan",
  "",
  "The plan body.",
  "",
  '<!-- ec-note:v1 ts=2026-12-01T11:00:00.000Z author="Coder" len=35 -->',
  "### [Coder] Progress",
  "",
  "Shipped p3-1.",
].join("\n");

describe("normalizeScratchpadEntries", () => {
  it("parses structured ec-note markers when entries are absent", () => {
    const entries = normalizeScratchpadEntries({ notes: NOTE_TEXT });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      index: 0,
      author: "Planner",
      heading: "Phase 3 plan",
      timestamp: "2026-12-01T10:00:00.000Z",
      body: "The plan body.",
    });
    expect(entries[1]).toMatchObject({ index: 1, author: "Coder", heading: "Progress" });
  });

  it("prefers server-provided entries and keeps their snapshot references", () => {
    const entries = normalizeScratchpadEntries({
      notes: "ignored",
      entries: [
        {
          text: "### [Reviewer] Verdict\n\n![Shot](attachment:att-9)",
          author: "Reviewer",
          structured: true,
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.author).toBe("Reviewer");
    expect(entries[0]!.heading).toBe("Verdict");
    expect(entries[0]!.snapshots).toEqual([
      {
        kind: "attachment",
        attachmentId: "att-9",
        sourceKind: "attachment",
        title: "Shot",
      },
    ]);
  });
});

describe("filterScratchpadEntries", () => {
  const entries = normalizeScratchpadEntries({ notes: NOTE_TEXT });

  it("returns the full set for an empty filter and on clear", () => {
    expect(filterScratchpadEntries(entries, {})).toEqual(entries);
    expect(filterScratchpadEntries(entries, { author: null, query: "  " })).toEqual(entries);
  });

  it("filters by case-insensitive author and query across mixed-case entries", () => {
    expect(filterScratchpadEntries(entries, { author: "Coder" })).toHaveLength(1);
    expect(filterScratchpadEntries(entries, { author: "coder" })).toHaveLength(1);
    expect(filterScratchpadEntries(entries, { author: "CODER" })).toHaveLength(1);
    expect(filterScratchpadEntries(entries, { author: "Inspector" })).toHaveLength(0);
    expect(filterScratchpadEntries(entries, { query: "PHASE" })).toHaveLength(1);
    expect(filterScratchpadEntries(entries, { author: "Planner", query: "shipped" })).toHaveLength(
      0,
    );

    const mixedCase = normalizeScratchpadEntries({
      notes: "",
      entries: [
        { text: "First note", author: "Coder", structured: true },
        { text: "Second note", author: "coder", structured: true },
        { text: "Third note", author: "Reviewer", structured: true },
      ],
    });
    expect(filterScratchpadEntries(mixedCase, { author: "Coder" })).toHaveLength(2);
    expect(filterScratchpadEntries(mixedCase, { author: "coder" })).toHaveLength(2);
  });
});

describe("formatDiagnosticLocation", () => {
  it("renders file, file:line, and file:line:column", () => {
    expect(formatDiagnosticLocation({ file: "src/a.ts" })).toBe("src/a.ts");
    expect(formatDiagnosticLocation({ file: "src/a.ts", line: 12 })).toBe("src/a.ts:12");
    expect(formatDiagnosticLocation({ file: "src/a.ts", line: 12, column: 3 })).toBe(
      "src/a.ts:12:3",
    );
  });
});
