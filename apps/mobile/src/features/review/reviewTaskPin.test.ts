import {
  deriveChecklistDagState,
  extractVisualSnapshots,
  summarizeReservationConflicts,
} from "@egresscode/client-runtime/mission-control";
import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type CompletionReceiptSummary,
  type OrchestrationV2FileReservation,
  type ReviewVerifyDiffResult,
} from "@egresscode/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  buildReviewDiagnosticRouteParams,
  buildReviewDiffPreviewInput,
  buildReviewVerificationInput,
  buildReviewVerificationScopeKey,
  buildTaskVerificationAccessibilityLabel,
  resolveReviewVerificationCwd,
  reviewVerificationAction,
  taskVerificationBadgeTextProps,
  clearReviewTaskPin,
  deriveTaskReceiptDiagnostics,
  getReviewTaskPin,
  isSafeSingleOriginSnapshotUri,
  pinReviewTaskDiff,
  resolveActiveReviewDiagnostics,
  setReviewTaskPinIncludeAllFiles,
  setReviewVerificationResult,
} from "./reviewState";

const ENV_ID = EnvironmentId.make("env-mobile-test");
const THREAD_ID = ThreadId.make("thread-mobile-test");
const OTHER_THREAD_ID = ThreadId.make("thread-mobile-other");
const THREAD_KEY = `${ENV_ID}:${THREAD_ID}`;

function makeReceipt(overrides: Partial<CompletionReceiptSummary> = {}): CompletionReceiptSummary {
  return {
    id: "receipt-1",
    taskId: NodeId.make("node-1"),
    childThreadId: OTHER_THREAD_ID,
    checklistItemId: "p3-9",
    ownerRole: "Coder",
    baseSha: "abc1234def5678",
    headSha: "99988877766655",
    root: "/workspace/repo",
    files: ["apps/mobile/src/features/review/ReviewSheet.tsx"],
    additions: 42,
    deletions: 7,
    status: "failed",
    checks: [
      {
        source: "typecheck",
        exitCode: 1,
        errorCount: 1,
        warningCount: 0,
        summary: "apps/mobile/src/features/review/ReviewSheet.tsx:88:12 TS2322 Type mismatch",
      },
      {
        source: "lint",
        exitCode: 0,
        errorCount: 0,
        warningCount: 0,
      },
    ],
    completedAt: "2026-11-22T00:00:00.000Z",
    ...overrides,
  };
}

describe("reviewTaskPin", () => {
  it("preserves the full command and requires an explicit all-files selection", () => {
    const verifyCmd = "x".repeat(2_000);
    const pin = {
      checklistItemId: "item",
      baseSha: "abc123",
      verifyCmd,
      files: [],
      includeAllWorkspaceFiles: false,
    };
    expect(buildReviewVerificationInput("/leader", pin)).toEqual({
      cwd: "/leader",
      baseRef: "abc123",
      verifyCmd,
      checklistItemId: "item",
      scopedOnly: true,
    });
    expect(buildReviewVerificationInput("/leader", { ...pin, files: ["a.ts"] })).toMatchObject({
      scopedOnly: true,
      paths: ["a.ts"],
    });
    expect(
      buildReviewVerificationInput("/leader", {
        ...pin,
        files: ["a.ts"],
        includeAllWorkspaceFiles: true,
      }),
    ).toEqual({
      cwd: "/leader",
      baseRef: "abc123",
      verifyCmd,
      checklistItemId: "item",
      scopedOnly: false,
    });
  });
  it("lets the server resolve matched full pins and preserves unmatched overrides", () => {
    const verifyCmd = "x".repeat(2_000);
    const baseSha = "a".repeat(40);
    const pin = {
      checklistItemId: "item",
      baseSha,
      verifyCmd,
      files: ["a.ts"],
      includeAllWorkspaceFiles: true,
    };
    const storedItem = { id: "item", baseSha, verifyCmd };
    expect(buildReviewVerificationInput("/leader", pin, storedItem)).toEqual({
      cwd: "/leader",
      checklistItemId: "item",
      scopedOnly: false,
    });
    expect(
      buildReviewVerificationInput("/leader", pin, { ...storedItem, verifyCmd: "other" }),
    ).toEqual({
      cwd: "/leader",
      baseRef: baseSha,
      verifyCmd,
      checklistItemId: "item",
      scopedOnly: false,
    });
  });

  it("distinguishes permission denial from a missing leader checkout", () => {
    const allFiles = { includeAllWorkspaceFiles: true };
    const missing = resolveReviewVerificationCwd(allFiles, null, "/child");
    expect(missing).toBeNull();
    expect(reviewVerificationAction(true, missing)).toBe("unavailable");
    expect(reviewVerificationAction(false, "/leader")).toBe("denied");
    expect(reviewVerificationAction(false, missing)).toBe("denied");
    expect(
      reviewVerificationAction(true, resolveReviewVerificationCwd(allFiles, "/leader", "/child")),
    ).toBe("available");
    expect(resolveReviewVerificationCwd({ includeAllWorkspaceFiles: false }, null, "/child")).toBe(
      "/child",
    );
  });

  it("announces all four scope labels and allows their text to scale and wrap", () => {
    const labels = [
      "Child receipt · Partial, unverified",
      "Candidate review · Pending",
      "Integrated checkout · Failed",
      "Other checks · Passed",
    ];
    const label = buildTaskVerificationAccessibilityLabel(["Open task diff", null], labels);
    for (const scope of labels) expect(label).toContain(scope);
    expect(taskVerificationBadgeTextProps.allowFontScaling).toBe(true);
    expect(taskVerificationBadgeTextProps.className.split(" ")).toEqual(
      expect.arrayContaining(["max-w-full", "shrink"]),
    );
  });

  beforeEach(() => {
    clearReviewTaskPin(THREAD_KEY);
    setReviewVerificationResult(THREAD_KEY, "", null);
  });

  it("normalizes task-pinned files, rejects unsafe paths, and builds scoped ReviewDiffPreviewInput", () => {
    expect(
      pinReviewTaskDiff(THREAD_KEY, {
        checklistItemId: "p3-9",
        taskLabel: "Task pin",
        baseSha: "   ",
        files: ["apps/mobile/src/App.tsx"],
      }),
    ).toBeNull();

    const pinned = pinReviewTaskDiff(THREAD_KEY, {
      checklistItemId: "p3-9",
      taskLabel: "Mobile Mission Control parity",
      baseSha: "deadbeef1234567",
      files: [
        "./apps\\mobile\\src\\features\\review\\ReviewSheet.tsx",
        "apps/mobile/src/features/review/ReviewSheet.tsx",
        "../outside.ts",
        "apps/mobile/../../secret.ts",
        "/Users/alice/secret.png",
        "C:\\Users\\alice\\secret.png",
        "apps/mobile/src/features/threads/ThreadAgentsSheet.tsx",
      ],
      root: "/workspace/repo",
    });

    expect(pinned).not.toBeNull();
    expect(getReviewTaskPin(THREAD_KEY)?.files).toEqual([
      "apps/mobile/src/features/review/ReviewSheet.tsx",
      "apps/mobile/src/features/threads/ThreadAgentsSheet.tsx",
    ]);

    expect(buildReviewDiffPreviewInput("/workspace/repo", getReviewTaskPin(THREAD_KEY))).toEqual({
      cwd: "/workspace/repo",
      baseRef: "deadbeef1234567",
      paths: [
        "apps/mobile/src/features/review/ReviewSheet.tsx",
        "apps/mobile/src/features/threads/ThreadAgentsSheet.tsx",
      ],
    });
  });

  it("toggles includeAllWorkspaceFiles and reverses cleanly to full workspace diff on unpin", () => {
    pinReviewTaskDiff(THREAD_KEY, {
      checklistItemId: "p3-9",
      taskLabel: "Scoped task",
      baseSha: "cafebabe000111",
      files: ["apps/mobile/src/features/review/ReviewTaskPinBanner.tsx"],
    });

    setReviewTaskPinIncludeAllFiles(THREAD_KEY, true);
    expect(getReviewTaskPin(THREAD_KEY)?.includeAllWorkspaceFiles).toBe(true);
    expect(buildReviewDiffPreviewInput("/workspace/repo", getReviewTaskPin(THREAD_KEY))).toEqual({
      cwd: "/workspace/repo",
      baseRef: "cafebabe000111",
    });

    setReviewTaskPinIncludeAllFiles(THREAD_KEY, false);
    expect(buildReviewDiffPreviewInput("/workspace/repo", getReviewTaskPin(THREAD_KEY))).toEqual({
      cwd: "/workspace/repo",
      baseRef: "cafebabe000111",
      paths: ["apps/mobile/src/features/review/ReviewTaskPinBanner.tsx"],
    });

    // Reverse state: "Show full workspace diff" clears the task pin completely.
    clearReviewTaskPin(THREAD_KEY);
    expect(getReviewTaskPin(THREAD_KEY)).toBeNull();
    expect(buildReviewDiffPreviewInput("/workspace/repo", getReviewTaskPin(THREAD_KEY))).toEqual({
      cwd: "/workspace/repo",
    });
  });

  it("caps scoped diff preview paths at the 200-path RPC limit", () => {
    const manyFiles = Array.from({ length: 245 }, (_, index) => `apps/mobile/src/file-${index}.ts`);
    const pinned = pinReviewTaskDiff(THREAD_KEY, {
      checklistItemId: "p3-many",
      taskLabel: "Large task",
      baseSha: "abcdef0123456789",
      files: manyFiles,
    });
    const previewInput = buildReviewDiffPreviewInput("/workspace/repo", pinned);
    expect(previewInput.paths).toHaveLength(200);
    expect(previewInput.paths?.[0]).toBe("apps/mobile/src/file-0.ts");
    expect(previewInput.paths?.[199]).toBe("apps/mobile/src/file-199.ts");
  });

  it("resolves live verification diagnostics over receipt summaries and invalidates on scope change", () => {
    const receipt = makeReceipt();
    const pinned = pinReviewTaskDiff(THREAD_KEY, {
      checklistItemId: "p3-9",
      taskLabel: "Diagnostic check",
      baseSha: "abc1234def5678",
      files: receipt.files,
      receipt,
    });

    const receiptFallback = resolveActiveReviewDiagnostics({
      cwd: "/workspace/repo",
      taskPin: pinned,
      verificationResult: null,
    });
    expect(receiptFallback.verificationStatus).toBeNull();
    expect(receiptFallback.diagnostics).toEqual([
      {
        id: "receipt:receipt-1:typecheck:0",
        source: "typecheck",
        severity: "error",
        file: "apps/mobile/src/features/review/ReviewSheet.tsx",
        line: 88,
        column: 12,
        message: "apps/mobile/src/features/review/ReviewSheet.tsx:88:12 TS2322 Type mismatch",
      },
    ]);

    const scopeKey = buildReviewVerificationScopeKey("/workspace/repo", pinned);
    const verifyPayload: ReviewVerifyDiffResult = {
      runId: "verify-1",
      cwd: "/workspace/repo",
      status: "failed",
      startedAt: "2026-11-22T00:01:00.000Z",
      completedAt: "2026-11-22T00:01:03.000Z",
      checks: [],
      diagnostics: [
        {
          id: "diag-live-1",
          source: "lint",
          severity: "warning",
          file: "apps/mobile/src/features/threads/ThreadAgentsSheet.tsx",
          line: 44,
          column: 5,
          code: "no-unused-vars",
          message: "Unused symbol",
        },
      ],
      truncated: true,
    };
    setReviewVerificationResult(THREAD_KEY, scopeKey, verifyPayload);

    const active = resolveActiveReviewDiagnostics({
      cwd: "/workspace/repo",
      taskPin: getReviewTaskPin(THREAD_KEY),
      verificationResult: { scopeKey, result: verifyPayload },
    });
    expect(active.verificationStatus).toBe("failed");
    expect(active.truncated).toBe(true);
    expect(active.diagnostics).toEqual(verifyPayload.diagnostics);

    // Expanding to all workspace files changes the verification scope key, dropping stale scoped results.
    setReviewTaskPinIncludeAllFiles(THREAD_KEY, true);
    const afterScopeToggle = resolveActiveReviewDiagnostics({
      cwd: "/workspace/repo",
      taskPin: getReviewTaskPin(THREAD_KEY),
      verificationResult: { scopeKey, result: verifyPayload },
    });
    expect(afterScopeToggle.verificationStatus).toBeNull();
    expect(afterScopeToggle.diagnostics).toEqual(deriveTaskReceiptDiagnostics(receipt));
  });

  it("builds ThreadFile route params with file and line for tappable diagnostics and blocks traversal", () => {
    expect(
      buildReviewDiagnosticRouteParams({
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        workspaceRoot: "/workspace/repo",
        diagnostic: {
          file: "apps/mobile/src/features/review/ReviewSheet.tsx",
          line: 142,
        },
      }),
    ).toEqual({
      environmentId: "env-mobile-test",
      threadId: "thread-mobile-test",
      path: ["apps", "mobile", "src", "features", "review", "ReviewSheet.tsx"],
      line: "142",
      cwd: "/workspace/repo",
    });

    expect(
      buildReviewDiagnosticRouteParams({
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        workspaceRoot: "/workspace/repo",
        diagnostic: {
          file: "../../etc/passwd",
          line: 1,
        },
      }),
    ).toBeNull();

    expect(
      buildReviewDiagnosticRouteParams({
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        workspaceRoot: "/workspace/repo",
        diagnostic: {
          file: "   ",
          line: 10,
        },
      }),
    ).toBeNull();
  });
});

describe("ThreadMissionControl derivations and single-origin snapshot safety", () => {
  it("derives checklist DAG readiness, links completion receipts, and flags cross-thread reservation conflicts", () => {
    const receipt = makeReceipt({ status: "passed", checks: [] });
    const dag = deriveChecklistDagState(
      [
        { id: "p3-2", text: "Server verifyDiff RPC", status: "completed" },
        {
          id: "p3-9",
          text: "Mobile Mission Control parity",
          status: "in_progress",
          dependsOn: ["p3-2"],
        },
        {
          id: "p3-10",
          text: "Follow-up task",
          status: "pending",
          dependsOn: ["p3-9"],
        },
      ],
      [receipt],
    );

    expect(dag.map((entry) => ({ id: entry.item.id, readiness: entry.readiness }))).toEqual([
      { id: "p3-2", readiness: "completed" },
      { id: "p3-9", readiness: "in_progress" },
      { id: "p3-10", readiness: "blocked" },
    ]);
    expect(dag[1]?.receipt?.id).toBe("receipt-1");
    expect(dag[2]?.blockingIds).toEqual(["p3-9"]);

    const reservations: ReadonlyArray<OrchestrationV2FileReservation> = [
      {
        id: "res-1",
        teamThreadId: THREAD_ID,
        ownerThreadId: THREAD_ID,
        ownerLabel: "Coder A",
        root: "/workspace/repo",
        files: ["apps/mobile/src/features/review/ReviewSheet.tsx"],
        mode: "warn",
        createdAt: "2026-11-22T00:00:00.000Z",
        expiresAt: null,
        releasedAt: null,
      },
      {
        id: "res-2",
        teamThreadId: THREAD_ID,
        ownerThreadId: OTHER_THREAD_ID,
        ownerLabel: "Coder B",
        root: "/workspace/repo",
        files: ["apps/mobile/src/features/review/ReviewSheet.tsx"],
        mode: "block",
        createdAt: "2026-11-22T00:00:05.000Z",
        expiresAt: null,
        releasedAt: null,
      },
    ];
    const conflicts = summarizeReservationConflicts(reservations);
    expect(conflicts).toHaveLength(2);
    expect(conflicts[0]?.overlappingPaths).toEqual([
      "apps/mobile/src/features/review/ReviewSheet.tsx",
    ]);
  });

  it("classifies local host paths as unsupported-local-path and allows only single-origin HTTP(S) URIs into Image", () => {
    const snapshots = extractVisualSnapshots(
      [
        '<!-- ec-snapshot:v1 attachmentId="att-123" kind="preview_snapshot" title="Review Banner" -->',
        "![Workspace shot](docs/screenshots/mobile-review.png)",
        "![Mac host](file:///Users/alice/Desktop/leak.png)",
        "![Win host](C:\\Users\\alice\\Desktop\\leak.png)",
        "![Posix host](/Users/alice/Desktop/leak.png)",
      ].join("\n"),
    );

    expect(snapshots).toEqual([
      {
        kind: "attachment",
        attachmentId: "att-123",
        sourceKind: "preview_snapshot",
        title: "Review Banner",
      },
      {
        kind: "workspace-file",
        path: "docs/screenshots/mobile-review.png",
        title: "Workspace shot",
      },
      {
        kind: "unsupported-local-path",
        rawPath: "file:///Users/alice/Desktop/leak.png",
        title: "Mac host",
      },
      {
        kind: "unsupported-local-path",
        rawPath: "C:\\Users\\alice\\Desktop\\leak.png",
        title: "Win host",
      },
      {
        kind: "unsupported-local-path",
        rawPath: "/Users/alice/Desktop/leak.png",
        title: "Posix host",
      },
    ]);

    expect(
      isSafeSingleOriginSnapshotUri("https://relay.egresscode.local/api/assets/tok/att-123"),
    ).toBe(true);
    expect(isSafeSingleOriginSnapshotUri("http://127.0.0.1:3773/api/assets/tok/att-123")).toBe(
      true,
    );
    expect(isSafeSingleOriginSnapshotUri("file:///Users/alice/Desktop/leak.png")).toBe(false);
    expect(isSafeSingleOriginSnapshotUri("C:\\Users\\alice\\Desktop\\leak.png")).toBe(false);
    expect(isSafeSingleOriginSnapshotUri("/Users/alice/Desktop/leak.png")).toBe(false);
    expect(isSafeSingleOriginSnapshotUri("/api/assets/relative-only")).toBe(false);
    expect(isSafeSingleOriginSnapshotUri("")).toBe(false);
    expect(isSafeSingleOriginSnapshotUri(null)).toBe(false);
  });
});
