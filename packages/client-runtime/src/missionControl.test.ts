import { describe, expect, it } from "vite-plus/test";
import type {
  AdaptiveExecutionDecision,
  CompletionReceiptSummary,
  ExecutionTelemetrySnapshot,
  OrchestrationV2FileReservation,
  OrchestrationV2ThreadScratchpadItem,
  ScratchpadEntryMetadata,
  VerificationEvidence,
} from "@egresscode/contracts";
import { NodeId, ThreadId } from "@egresscode/contracts";

import {
  buildChecklistHierarchyTree,
  checkoutVerificationStatus,
  deriveVerificationScopes,
  deriveAdaptiveDecisionViewModel,
  deriveChecklistDagState,
  deriveExecutionModeTransitionViewModels,
  deriveExecutionTelemetryViewModel,
  extractVisualSnapshots,
  filterScratchpadEntries,
  flattenVisibleChecklistTree,
  formatDiagnosticLocation,
  formatReservationConflictMode,
  normalizeScratchpadEntries,
  sanitizeCotText,
  summarizeReservationConflicts,
  summarizeScratchpadEpistemics,
  summarizeVerificationEvidence,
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

describe("deriveVerificationScopes", () => {
  const checkout = {
    runId: "verify-1",
    root: "/leader",
    baseSha: "abc",
    headSha: "def",
    digest: "a".repeat(64),
    recordedAt: "2026-12-01T00:00:00.000Z",
    outcome: "passed",
    freshness: "current",
  } as const;

  it.each(["pending", "passed", "failed", "stale"] as const)(
    "keeps a %s candidate distinct from revision checks",
    (status) => {
      const implementation = receipt("task");
      const historical = implementation.checks[0]!;
      const current = { ...historical, source: "lint" as const, editEpoch: 2 };
      const candidateReview = { status, targetReceiptId: "b".repeat(64) };
      const other = {
        kind: "test",
        passed: true,
        summary: "Focused tests",
        recordedAt: implementation.completedAt,
      } as const;
      const scopes = deriveVerificationScopes(
        {
          ...checklistItem("task", "completed"),
          candidateReview,
          checkoutEvidence: checkout,
          verificationEvidence: [
            other,
            { ...other, kind: "completion_receipt", receiptId: "older" },
            { ...other, kind: "diff_verified", candidateReceiptId: "c".repeat(64) },
          ],
        },
        { ...implementation, finalEditEpoch: 2, checks: [historical, current] },
      );
      const [entry] = deriveChecklistDagState(
        [{ ...checklistItem("task", "completed"), candidateReview, checkoutEvidence: checkout }],
        [implementation],
      );
      expect(entry?.verificationSummary.status).toBe(
        status === "passed" ? "verified" : status === "failed" ? "failed" : "unverified",
      );
      expect(scopes).toMatchObject({
        child: { checks: [current], historicalChecks: [historical], summary: { totalCount: 1 } },
        candidate: candidateReview,
        checkout,
        other: [other],
      });
    },
  );

  it("rolls up failing and stale checkout evidence independently of child receipts", () => {
    const [parent, failed, stale] = deriveChecklistDagState(
      [
        checklistItem("parent", "in_progress"),
        {
          ...checklistItem("failed", "completed"),
          parentId: "parent",
          checkoutEvidence: { ...checkout, outcome: "failed", freshness: "stale" },
        },
        {
          ...checklistItem("stale", "completed"),
          parentId: "parent",
          checkoutEvidence: { ...checkout, freshness: "stale" },
        },
      ],
      [receipt("stale")],
    );
    expect(failed?.verificationSummary.status).toBe("failed");
    expect(stale?.verificationSummary.status).toBe("unverified");
    expect(parent?.childRollup).toMatchObject({
      verified: 0,
      failedVerification: 1,
      unverified: 1,
    });
  });

  it.each([
    ["passed", "current", "passed"],
    ["passed", "stale", "stale"],
    ["passed", "unknown", "unknown"],
    ["failed", "current", "failed"],
    ["failed", "stale", "failed"],
    ["failed", "unknown", "failed"],
  ] as const)("maps checkout %s with %s freshness to %s", (outcome, freshness, expected) => {
    expect(checkoutVerificationStatus({ ...checkout, outcome, freshness })).toBe(expected);
  });

  it.each(["failed", "partial"] as const)(
    "prefers legacy implementation %s evidence over later reviews",
    (status) => {
      const item = checklistItem("task", "completed");
      const coder = {
        kind: "completion_receipt",
        receiptId: "coder-1",
        verifierRole: "Coder",
        passed: false,
        summary: `Completion receipt coder-1 (${status}): lint:exit=1`,
        recordedAt: "2026-12-01T00:00:00.000Z",
      } as const;
      const roleless = {
        kind: "completion_receipt",
        passed: true,
        summary: "Legacy pass",
        recordedAt: "2026-12-02T00:00:00.000Z",
      } as const;
      const review = { ...roleless, verifierRole: "security-reviewer" };
      expect(
        deriveVerificationScopes({ ...item, verificationEvidence: [coder, review, roleless] }).child
          .summary.status,
      ).toBe(status === "partial" ? "unverified" : "failed");
      expect(
        deriveVerificationScopes({ ...item, verificationEvidence: [review] }).child.summary
          .totalCount,
      ).toBe(0);
    },
  );

  it("uses legacy receipt evidence when available and leaves missing evidence unverified", () => {
    const item = checklistItem("task", "completed");
    expect(deriveVerificationScopes(item)).toMatchObject({
      child: { summary: { status: "unverified", totalCount: 0 }, checks: [], historicalChecks: [] },
      candidate: null,
      checkout: null,
      other: [],
    });
    expect(
      deriveVerificationScopes({
        ...item,
        verificationEvidence: [
          {
            kind: "completion_receipt",
            passed: true,
            summary: "Child checks passed",
            recordedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      }).child.summary.status,
    ).toBe("verified");
  });
});

describe("deriveChecklistDagState", () => {
  it("keeps the latest implementation receipt ahead of older passes and later reviews", () => {
    const earlier = { ...receipt("task"), ownerRole: "coder" };
    const latest = {
      ...earlier,
      id: "latest",
      status: "partial" as const,
      finalEditEpoch: 2,
      completedAt: "2026-12-02T00:00:00.000Z",
    };
    const review = {
      ...earlier,
      id: "review",
      ownerRole: "reviewer",
      completedAt: "2026-12-03T00:00:00.000Z",
    };
    const [entry] = deriveChecklistDagState(
      [checklistItem("task", "completed")],
      [
        { ...review, id: "legacy", ownerRole: "" },
        review,
        { ...earlier, completedAt: "invalid" },
        earlier,
        latest,
      ],
    );
    expect(entry?.receipt?.id).toBe("latest");
    expect(entry?.verificationSummary.status).toBe("unverified");
    expect(summarizeVerificationEvidence(undefined, latest)).toMatchObject({
      status: "unverified",
      label: "Receipt partial",
      failedCount: 0,
    });
  });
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

  it("derives retry, circuit-breaker, and lesson-distillation state and blocks tripped items", () => {
    const breakerSummary =
      "Line 1: Repeated root error\nLine 2: Reset to baseSha\nLine 3: Needs Planner update";
    const items: ReadonlyArray<OrchestrationV2ThreadScratchpadItem> = [
      checklistItem("clean", "pending"),
      {
        id: "retried-once",
        text: "Retry once without distillation",
        status: "in_progress",
        verificationRetryCount: 1,
        consecutiveSameRootErrorCount: 1,
        lastRootErrorSignature: "vitest:assertion-error",
      },
      {
        id: "distillation-required",
        text: "Retried more than once",
        status: "in_progress",
        verificationRetryCount: 2,
        consecutiveSameRootErrorCount: 1,
        lastRootErrorSignature: "ts2322:missionControl.ts",
        lessonDistillationStatus: "required",
      },
      {
        id: "distillation-inferred",
        text: "Retried more than once without explicit status",
        status: "in_progress",
        verificationRetryCount: 2,
      },
      {
        id: "distilled",
        text: "Distilled lesson linked",
        status: "completed",
        verificationRetryCount: 2,
        lessonDistillationStatus: "distilled",
        distilledLessonId: "61c42511",
      },
      {
        id: "parent-epic",
        text: "Parent epic",
        status: "in_progress",
      },
      {
        id: "tripped-fallback",
        text: "Circuit breaker tripped without blockedReason",
        status: "in_progress",
        parentId: "parent-epic",
        verificationRetryCount: 3,
        consecutiveSameRootErrorCount: 3,
        lastRootErrorSignature: "oxlint:no-test-in-loop",
        circuitBreakerTripped: true,
        circuitBreakerSummary: breakerSummary,
        lessonDistillationStatus: "required",
      },
      {
        id: "tripped-explicit-reason",
        text: "Circuit breaker tripped with explicit blockedReason",
        status: "pending",
        blockedReason: "Waiting for Planner spec rewrite",
        circuitBreakerTripped: true,
        circuitBreakerSummary: breakerSummary,
      },
      {
        id: "tripped-empty-reason",
        text: "Circuit breaker tripped with blank blockedReason",
        status: "failed",
        blockedReason: "   ",
        circuitBreakerTripped: true,
        circuitBreakerSummary: breakerSummary,
      },
    ];

    const derived = deriveChecklistDagState(items);
    const byId = new Map(derived.map((entry) => [entry.item.id, entry] as const));

    expect(byId.get("clean")).toMatchObject({
      readiness: "ready",
      executionStatus: "ready",
      verificationRetryCount: 0,
      consecutiveSameRootErrorCount: 0,
      lastRootErrorSignature: null,
      circuitBreakerTripped: false,
      circuitBreakerSummary: null,
      lessonDistillationStatus: "not_required",
      distilledLessonId: null,
    });

    expect(byId.get("retried-once")).toMatchObject({
      readiness: "in_progress",
      executionStatus: "in_progress",
      verificationRetryCount: 1,
      consecutiveSameRootErrorCount: 1,
      lastRootErrorSignature: "vitest:assertion-error",
      circuitBreakerTripped: false,
      lessonDistillationStatus: "not_required",
      distilledLessonId: null,
    });

    expect(byId.get("distillation-required")).toMatchObject({
      verificationRetryCount: 2,
      lessonDistillationStatus: "required",
      distilledLessonId: null,
    });

    expect(byId.get("distillation-inferred")).toMatchObject({
      verificationRetryCount: 2,
      lessonDistillationStatus: "required",
      distilledLessonId: null,
    });

    expect(byId.get("distilled")).toMatchObject({
      readiness: "completed",
      executionStatus: "completed",
      verificationRetryCount: 2,
      lessonDistillationStatus: "distilled",
      distilledLessonId: "61c42511",
    });

    expect(byId.get("tripped-fallback")).toMatchObject({
      readiness: "blocked",
      executionStatus: "blocked",
      blockedReason: breakerSummary,
      verificationRetryCount: 3,
      consecutiveSameRootErrorCount: 3,
      lastRootErrorSignature: "oxlint:no-test-in-loop",
      circuitBreakerTripped: true,
      circuitBreakerSummary: breakerSummary,
      lessonDistillationStatus: "required",
    });
    expect(byId.get("parent-epic")?.childRollup.blocked).toBe(1);

    expect(byId.get("tripped-explicit-reason")).toMatchObject({
      readiness: "blocked",
      executionStatus: "blocked",
      blockedReason: "Waiting for Planner spec rewrite",
      circuitBreakerTripped: true,
      circuitBreakerSummary: breakerSummary,
    });

    expect(byId.get("tripped-empty-reason")).toMatchObject({
      readiness: "blocked",
      executionStatus: "blocked",
      blockedReason: breakerSummary,
      circuitBreakerTripped: true,
      circuitBreakerSummary: breakerSummary,
    });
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

describe("hierarchical checklist DAG, blocked/failed statuses, and verification evidence", () => {
  const makeEvidence = (
    kind: VerificationEvidence["kind"],
    passed: boolean,
    recordedAt = "2026-11-24T01:00:00.000Z",
  ): VerificationEvidence => ({
    kind,
    passed,
    summary: passed ? `${kind} passed` : `${kind} failed`,
    recordedAt,
  });

  it("derives parentId trees, depth, collapsed child rollups, and blocked/failed reasons", () => {
    const items: ReadonlyArray<OrchestrationV2ThreadScratchpadItem> = [
      { id: "epic-1", text: "Ship adaptive mode", status: "in_progress" },
      {
        id: "sub-1",
        text: "Contracts",
        status: "completed",
        parentId: "epic-1",
        verificationEvidence: [makeEvidence("typecheck", true), makeEvidence("test", true)],
      },
      {
        id: "sub-2",
        text: "Client runtime",
        status: "blocked",
        parentId: "epic-1",
        blockedReason: "Waiting on schema review",
      },
      {
        id: "sub-3",
        text: "Lint verification",
        status: "failed",
        parentId: "sub-2",
        discoveredFromId: "sub-2",
        failureReason: "oxlint found 2 issues",
        verificationEvidence: [makeEvidence("lint", false, "2026-11-24T02:00:00.000Z")],
      },
      {
        id: "downstream",
        text: "Deploy",
        status: "pending",
        dependsOn: ["sub-3"],
      },
    ];

    const derived = deriveChecklistDagState(items);
    const byId = new Map(derived.map((entry) => [entry.item.id, entry] as const));

    expect(byId.get("epic-1")?.depth).toBe(0);
    expect(byId.get("sub-1")?.depth).toBe(1);
    expect(byId.get("sub-3")?.depth).toBe(2);
    expect(byId.get("sub-3")?.discoveredFromId).toBe("sub-2");
    expect(byId.get("sub-2")?.executionStatus).toBe("blocked");
    expect(byId.get("sub-2")?.readiness).toBe("blocked");
    expect(byId.get("sub-2")?.blockedReason).toBe("Waiting on schema review");
    expect(byId.get("sub-3")?.executionStatus).toBe("failed");
    expect(byId.get("sub-3")?.readiness).toBe("blocked");
    expect(byId.get("sub-3")?.failureReason).toBe("oxlint found 2 issues");
    expect(byId.get("downstream")?.blockingIds).toEqual(["sub-3"]);
    expect(byId.get("downstream")?.readiness).toBe("blocked");

    expect(byId.get("sub-1")?.verificationSummary).toMatchObject({
      status: "verified",
      passedCount: 2,
      failedCount: 0,
      label: "2 checks verified",
    });
    expect(byId.get("sub-3")?.verificationSummary).toMatchObject({
      status: "failed",
      passedCount: 0,
      failedCount: 1,
      label: "1 check failed",
    });
    expect(byId.get("sub-2")?.verificationSummary.status).toBe("unverified");

    // Transitive child rollup on root epic-1 covers sub-1, sub-2, and sub-3.
    expect(byId.get("epic-1")?.childRollup).toEqual({
      total: 3,
      completed: 1,
      inProgress: 0,
      ready: 0,
      blocked: 1,
      failed: 1,
      verified: 1,
      failedVerification: 1,
      unverified: 1,
    });

    const expandedTree = buildChecklistHierarchyTree(derived);
    expect(flattenVisibleChecklistTree(expandedTree).map((node) => node.dagItem.item.id)).toEqual([
      "epic-1",
      "sub-1",
      "sub-2",
      "sub-3",
      "downstream",
    ]);

    const collapsedTree = buildChecklistHierarchyTree(derived, { collapsedParentIds: ["epic-1"] });
    const visibleCollapsed = flattenVisibleChecklistTree(collapsedTree);
    expect(visibleCollapsed.map((node) => node.dagItem.item.id)).toEqual(["epic-1", "downstream"]);
    expect(visibleCollapsed[0]?.isCollapsed).toBe(true);
    expect(visibleCollapsed[0]?.rollup.total).toBe(3);
  });

  it("handles cyclic parentId links without infinite recursion and falls back to receipt verification", () => {
    const cyclic: ReadonlyArray<OrchestrationV2ThreadScratchpadItem> = [
      { id: "a", text: "Node A", status: "pending", parentId: "b" },
      { id: "b", text: "Node B", status: "pending", parentId: "a" },
    ];
    const derived = deriveChecklistDagState(cyclic);
    const tree = buildChecklistHierarchyTree(derived);
    expect(flattenVisibleChecklistTree(tree)).toHaveLength(2);

    const receiptSummary = summarizeVerificationEvidence(undefined, receipt("p3-1"));
    expect(receiptSummary).toMatchObject({
      status: "verified",
      label: "Receipt verified",
      kinds: ["completion_receipt"],
    });
  });
});

describe("epistemic scratchpad badges and filtering", () => {
  const makeMeta = (
    overrides: Partial<ScratchpadEntryMetadata> & Pick<ScratchpadEntryMetadata, "id" | "kind">,
  ): ScratchpadEntryMetadata => ({
    scope: "team",
    verified: overrides.kind === "verified_fact",
    version: 1,
    ...overrides,
  });

  const epistemicEntries = normalizeScratchpadEntries(
    {
      notes: "",
      entries: [
        {
          text: "### [Inspector] Verified contract schema\nConfirmed replay default.",
          author: "Inspector",
          structured: true,
          metadata: makeMeta({
            id: "m1",
            kind: "verified_fact",
            scope: "team",
            root: "C:\\Github\\EgressCode",
            tags: ["contracts", "replay"],
          }),
        },
        {
          text: "### [Debugger] Possible race in outbox\nNeeds repro.",
          author: "Debugger",
          structured: true,
          metadata: makeMeta({
            id: "m2",
            kind: "hypothesis",
            scope: "task",
            verified: false,
            confidence: 0.4,
            root: "C:/Github/EgressCode/",
            tags: ["race"],
          }),
        },
        {
          text: "### [Architect] Keep Readiness union stable\nAvoid breaking switches.",
          author: "Architect",
          structured: true,
          metadata: makeMeta({
            id: "m3",
            kind: "decision",
            scope: "project",
            verified: true,
            root: "/other/repo",
          }),
        },
        {
          text: "### [Coder] Do not widen union directly\nBroke web build.",
          author: "Coder",
          structured: true,
          metadata: makeMeta({
            id: "m4",
            kind: "failed_approach",
            scope: "task",
            verified: false,
            stale: true,
            staleReason: "Superseded by executionStatus field",
          }),
        },
        {
          text: "### [Orchestrator] Wave 2E checkpoint\nExpiring snapshot.",
          author: "Orchestrator",
          structured: true,
          metadata: makeMeta({
            id: "m5",
            kind: "checkpoint",
            scope: "workspace",
            verified: true,
            expiresAt: "2026-11-24T00:00:00.000Z",
          }),
        },
        {
          text: "### [Security] No em-dash in copy\nEnforced by oxlint.",
          author: "Security",
          structured: true,
          metadata: makeMeta({
            id: "m6",
            kind: "constraint",
            scope: "workspace",
            verified: true,
          }),
        },
      ],
    },
    { nowMs: Date.parse("2026-11-24T01:00:00.000Z") },
  );

  it("assigns epistemic badges, staleness, and root/scope/epistemic filters accurately", () => {
    expect(epistemicEntries[0]?.epistemicBadge).toMatchObject({
      kind: "verified_fact",
      label: "Verified",
      tone: "verified",
      verified: true,
      stale: false,
    });
    expect(epistemicEntries[1]?.epistemicBadge).toMatchObject({
      kind: "hypothesis",
      label: "Hypothesis",
      tone: "hypothesis",
      verified: false,
      confidence: 0.4,
    });
    expect(epistemicEntries[3]?.isStale).toBe(true);
    expect(epistemicEntries[3]?.staleReason).toBe("Superseded by executionStatus field");
    expect(epistemicEntries[4]?.isStale).toBe(true);
    expect(epistemicEntries[4]?.staleReason).toBe("Entry expired");

    expect(filterScratchpadEntries(epistemicEntries, { epistemicStatus: "verified" })).toHaveLength(
      4,
    );
    expect(
      filterScratchpadEntries(epistemicEntries, { epistemicStatus: "hypothesis" }).map(
        (entry) => entry.metadata?.id,
      ),
    ).toEqual(["m2"]);
    expect(
      filterScratchpadEntries(epistemicEntries, { kinds: ["decision", "constraint"] }).map(
        (entry) => entry.metadata?.id,
      ),
    ).toEqual(["m3", "m6"]);
    expect(
      filterScratchpadEntries(epistemicEntries, { scopes: ["workspace"] }).map(
        (entry) => entry.metadata?.id,
      ),
    ).toEqual(["m5", "m6"]);
    expect(
      filterScratchpadEntries(epistemicEntries, { root: "c:/github/egresscode" }).map(
        (entry) => entry.metadata?.id,
      ),
    ).toEqual(["m1", "m2"]);
    expect(filterScratchpadEntries(epistemicEntries, { includeStale: false })).toHaveLength(4);
    expect(filterScratchpadEntries(epistemicEntries, { staleOnly: true })).toHaveLength(2);
    expect(filterScratchpadEntries(epistemicEntries, { tag: "REPLAY" })).toHaveLength(1);

    const summary = summarizeScratchpadEpistemics(epistemicEntries);
    expect(summary).toMatchObject({
      total: 6,
      verifiedCount: 4,
      hypothesisCount: 1,
      decisionCount: 1,
      constraintCount: 1,
      failedApproachCount: 1,
      checkpointCount: 1,
      staleCount: 2,
    });
  });
});

describe("CoT-safe adaptive decision, transition, and reservation view-models", () => {
  it("strips thinking/reasoning XML tags including unclosed tags without leaking CoT", () => {
    const raw =
      "<thinking>Secret internal chain of thought\nline 2</thinking>Escalated for multi-file edit. <reasoning>hidden</reasoning> <thought>unclosed secret tail";
    expect(sanitizeCotText(raw)).toBe("Escalated for multi-file edit.");
    expect(sanitizeCotText("<thinking>only hidden</thinking>")).toBe("");
    expect(sanitizeCotText("Clean text</thinking>")).toBe("Clean text");
  });

  it("formats AdaptiveExecutionDecision, ExecutionModeTransition deltas, and enforce vs warn reservations", () => {
    const decision: AdaptiveExecutionDecision = {
      requestedMode: "auto",
      resolvedMode: "hybrid",
      rationaleSummary:
        "<thinking>Internal check</thinking>Selected hybrid mode for cross-surface verification.",
      reasonCodes: ["cross_surface_parity", "dynamic_escalation_enabled"],
      activatedCapabilities: ["scratchpad", "checklist", "team", "reservations", "review"],
      recommendedRoles: ["security-reviewer", "test-engineer"],
      releasedRoles: ["researcher"],
      maxParallelAgents: 4,
      usageSaverMode: "balanced",
      signals: {
        complexityScore: 0.72,
        riskScore: 0.65,
        uncertaintyScore: 0.58,
        estimatedFileCount: 5,
        estimatedStepCount: 4,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 2,
        requiresCrossSurfaceParity: true,
        requiresIndependentVerification: true,
        hasSecuritySensitiveScope: false,
        hasExistingScratchpadState: false,
        hasExistingChecklistState: false,
        promptCharCount: 420,
        complexityTier: "complex",
        riskLevel: "high",
      },
      decidedAt: "2026-11-24T02:00:00.000Z",
    };

    const decisionVm = deriveAdaptiveDecisionViewModel(decision, {
      reservationConflictMode: "enforce",
    });
    expect(decisionVm).not.toBeNull();
    expect(decisionVm?.modeCode).toBe("Mode D");
    expect(decisionVm?.badgeLabel).toBe("Mode D: Hybrid adaptive");
    expect(decisionVm?.rationaleSummary).toBe(
      "Selected hybrid mode for cross-surface verification.",
    );
    expect(decisionVm?.rationaleSummary).not.toContain("<thinking>");
    expect(decisionVm?.recommendedRoles.map((role) => role.label)).toEqual([
      "Security Reviewer",
      "Test Engineer",
    ]);
    expect(decisionVm?.releasedRoles.map((role) => role.label)).toEqual(["Researcher"]);
    expect(decisionVm?.reservationMode).toMatchObject({
      mode: "enforce",
      label: "Enforce",
      blocksWrites: true,
    });

    const transitions = deriveExecutionModeTransitionViewModels(
      [
        {
          fromMode: "native",
          toMode: "team",
          direction: "escalate",
          rationaleSummary: "<antThinking>secret</antThinking>Parallel changes detected.",
          reasonCodes: ["parallel_workstreams", "role:security-reviewer"],
          activatedCapabilities: ["scratchpad", "checklist", "team", "reservations"],
          deactivatedCapabilities: ["compaction"],
          introducedRoles: ["test-engineer"],
          releasedRoles: ["researcher"],
          transitionedAt: "2026-11-24T02:05:00.000Z",
          turnId: "turn-2",
        },
        {
          fromMode: "team",
          toMode: "augmented",
          direction: "deescalate",
          rationaleSummary: "<thinking>entirely hidden</thinking>",
          reasonCodes: ["workstreams_converged"],
          activatedCapabilities: [],
          deactivatedCapabilities: ["team", "reservations"],
          releasedRoles: ["security-reviewer"],
          transitionedAt: "2026-11-24T02:15:00.000Z",
        },
      ],
      { reservationConflictMode: "warn" },
    );

    expect(transitions).toHaveLength(2);
    expect(transitions[0]?.headline).toBe("Mode A -> Mode C (Escalated)");
    expect(transitions[0]?.rationaleSummary).toBe("Parallel changes detected.");
    expect(transitions[0]?.introducedRoles.map((role) => role.id)).toEqual([
      "test-engineer",
      "security-reviewer",
    ]);
    expect(transitions[0]?.releasedRoles.map((role) => role.id)).toEqual(["researcher"]);
    expect(transitions[0]?.deactivatedCapabilities.map((cap) => cap.label)).toEqual([
      "Context compaction",
    ]);
    expect(transitions[1]?.headline).toBe("Mode C -> Mode B (De-escalated)");
    expect(transitions[1]?.rationaleSummary).toBe(
      "De-escalated from Orchestrator team to Augmented agent.",
    );

    expect(formatReservationConflictMode("block")).toMatchObject({
      mode: "enforce",
      blocksWrites: true,
    });
    expect(formatReservationConflictMode("warn")).toMatchObject({
      mode: "warn",
      blocksWrites: false,
    });
  });
});

describe("deriveExecutionTelemetryViewModel", () => {
  it("computes direct vs coordination overhead ratio, deduplicated reads, verification rate, cost, and duration", () => {
    const snapshot: ExecutionTelemetrySnapshot = {
      inputTokens: 100_000,
      cachedInputTokens: 60_000,
      outputTokens: 20_000,
      reasoningTokens: 5_000,
      contextInjectionBytes: 12_000,
      mcpToolCallCount: 14,
      agentCommunicationBytes: 4_500,
      repeatedFileReadCount: 2,
      deduplicatedReadCount: 8,
      durationMs: 135_000,
      verificationPassCount: 3,
      verificationFailCount: 1,
      recoveryCount: 1,
      estimatedCostUsd: 0.425,
      directTokens: 80_000,
      coordinationOverheadTokens: 20_000,
    };

    const vm = deriveExecutionTelemetryViewModel(snapshot);
    expect(vm.hasActivity).toBe(true);
    expect(vm.attributedTokens).toBe(100_000);
    expect(vm.totalTokens).toBe(120_000);
    expect(vm.directRatio).toBeCloseTo(0.8);
    expect(vm.overheadRatio).toBeCloseTo(0.2);
    expect(vm.directPercent).toBe(80);
    expect(vm.overheadPercent).toBe(20);
    expect(vm.cacheHitPercent).toBe(60);
    expect(vm.deduplicatedReadsSaved).toBe(8);
    expect(vm.deduplicationPercent).toBe(80);
    expect(vm.mcpToolCallCount).toBe(14);
    expect(vm.verificationPassRate).toBeCloseTo(0.75);
    expect(vm.verificationFailRate).toBeCloseTo(0.25);
    expect(vm.verificationPassPercent).toBe(75);
    expect(vm.formattedCostUsd).toBe("$0.42");
    expect(vm.formattedDuration).toBe("2m 15s");
  });

  it("does not double-count reasoning tokens already included in outputTokens while keeping cached input in totals", () => {
    const withIncludedReasoning = deriveExecutionTelemetryViewModel({
      inputTokens: 100,
      cachedInputTokens: 30,
      outputTokens: 20,
      reasoningTokens: 8,
      contextInjectionBytes: 0,
      mcpToolCallCount: 0,
      agentCommunicationBytes: 0,
      repeatedFileReadCount: 0,
      deduplicatedReadCount: 0,
      durationMs: 0,
      verificationPassCount: 0,
      verificationFailCount: 0,
      recoveryCount: 0,
      estimatedCostUsd: 0,
      directTokens: 0,
      coordinationOverheadTokens: 0,
    });
    expect(withIncludedReasoning.totalTokens).toBe(120);
    expect(withIncludedReasoning.cachedInputTokens).toBe(30);
    expect(withIncludedReasoning.cacheHitPercent).toBe(30);

    const reasoningOnlyOutput = deriveExecutionTelemetryViewModel({
      inputTokens: 100,
      cachedInputTokens: 30,
      outputTokens: 0,
      reasoningTokens: 8,
      contextInjectionBytes: 0,
      mcpToolCallCount: 0,
      agentCommunicationBytes: 0,
      repeatedFileReadCount: 0,
      deduplicatedReadCount: 0,
      durationMs: 0,
      verificationPassCount: 0,
      verificationFailCount: 0,
      recoveryCount: 0,
      estimatedCostUsd: 0,
      directTokens: 0,
      coordinationOverheadTokens: 0,
    });
    expect(reasoningOnlyOutput.totalTokens).toBe(108);
  });

  it("handles empty or null telemetry safely without NaN or division by zero", () => {
    const empty = deriveExecutionTelemetryViewModel(null);
    expect(empty.hasActivity).toBe(false);
    expect(empty.overheadRatio).toBe(0);
    expect(empty.overheadPercent).toBe(0);
    expect(empty.verificationPassRate).toBeNull();
    expect(empty.formattedCostUsd).toBe("$0.00");
    expect(empty.formattedDuration).toBe("0s");
  });
});
