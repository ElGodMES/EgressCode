import {
  EnvironmentId,
  ThreadId,
  type AdaptiveExecutionDecision,
  type ExecutionModeTransition,
  type ExecutionTelemetrySnapshot,
  type OrchestrationV2FileReservation,
  type OrchestrationV2ThreadScratchpadItem,
  type ResolvedExecutionMode,
  type UsageSaverMode,
} from "@egresscode/contracts";
import { Atom } from "effect/reactivity";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("gt-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("gt-react")>();
  return {
    ...actual,
    useGT: () => (template: string, params?: Record<string, string | number>) => {
      if (!params) return template;
      return template.replace(/\{(\w+)\}/gu, (_, key: string) => String(params[key] ?? ""));
    },
    useLocale: () => "en",
  };
});

vi.mock("../../ChatMarkdown", () => ({
  default: ({ text, cwd }: { readonly text: string; readonly cwd?: string }) => (
    <div data-slot="chat-markdown" data-cwd={cwd ?? ""}>
      {text}
    </div>
  ),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock("~/state/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/session")>();
  return {
    ...actual,
    useEnvironmentScope: () => true,
  };
});

vi.mock("~/state/orchestration", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/orchestration")>();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      releaseReservation: {
        ...actual.orchestrationEnvironment.releaseReservation,
        permissionAtom: () => Atom.make(true),
      },
    },
  };
});

vi.mock("~/state/threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/threads")>();
  return {
    ...actual,
  };
});

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: () => true,
  };
});

import { PROVIDER_PRESENTATION } from "../../usage/usageProviders";
import { MissionControlChecklistDag } from "./MissionControlChecklistDag";
import { MissionControlChildRunsStrip } from "./MissionControlChildRunsStrip";
import { MissionControlReservationsBar } from "./MissionControlReservationsBar";
import { MissionControlVisualScratchpad } from "./MissionControlVisualScratchpad";

const environmentId = EnvironmentId.make("env-mc-1");
const threadId = ThreadId.make("thread-mc-1");
const childThreadId = ThreadId.make("thread-mc-child-1");

function makeDecision(overrides?: Partial<AdaptiveExecutionDecision>): AdaptiveExecutionDecision {
  return {
    requestedMode: "auto",
    resolvedMode: "team",
    rationaleSummary: "Coordinated team enabled for cross-surface verification.",
    reasonCodes: ["cross_surface_parity"],
    activatedCapabilities: ["scratchpad", "checklist", "team", "reservations"],
    recommendedRoles: ["security-reviewer", "test-engineer"],
    releasedRoles: ["researcher"],
    maxParallelAgents: 3,
    usageSaverMode: "balanced",
    decidedAt: "2026-11-24T03:00:00.000Z",
    ...overrides,
  };
}

describe("MissionControlChecklistDag", () => {
  const modeCases: ReadonlyArray<{
    readonly resolvedMode: ResolvedExecutionMode;
    readonly usageSaverMode: UsageSaverMode;
    readonly expectedBadge: string;
    readonly expectedSaver: string;
  }> = [
    {
      resolvedMode: "native",
      usageSaverMode: "efficiency-first",
      expectedBadge: "Mode A: Single agent",
      expectedSaver: "Efficiency first",
    },
    {
      resolvedMode: "augmented",
      usageSaverMode: "balanced",
      expectedBadge: "Mode B: Augmented agent",
      expectedSaver: "Balanced",
    },
    {
      resolvedMode: "team",
      usageSaverMode: "quality-first",
      expectedBadge: "Mode C: Orchestrator team",
      expectedSaver: "Quality first",
    },
    {
      resolvedMode: "hybrid",
      usageSaverMode: "maximum-verification",
      expectedBadge: "Mode D: Hybrid adaptive",
      expectedSaver: "Maximum verification",
    },
  ];

  it.each(modeCases)(
    "renders active Execution Mode badge and Usage Saver profile for $resolvedMode",
    ({ resolvedMode, usageSaverMode, expectedBadge, expectedSaver }) => {
      const html = renderToStaticMarkup(
        <MissionControlChecklistDag
          environmentId={environmentId}
          threadId={threadId}
          checklist={[]}
          receipts={[]}
          adaptiveDecision={makeDecision({ resolvedMode, usageSaverMode })}
        />,
      );

      expect(html).toContain(expectedBadge);
      expect(html).toContain(expectedSaver);
      expect(html).toContain(`data-execution-mode="${resolvedMode}"`);
      expect(html).toContain(`data-usage-saver="${usageSaverMode}"`);
    },
  );

  it("strips private CoT thinking tags from strategy rationale and mode transitions", () => {
    const decision = makeDecision({
      rationaleSummary:
        "<thinking>secret internal chain of thought</thinking>Escalated to isolate parallel UI updates.",
    });
    const transitions: ReadonlyArray<ExecutionModeTransition> = [
      {
        fromMode: "native",
        toMode: "team",
        direction: "escalate",
        rationaleSummary:
          "<thought>hidden monologue</thought>Multi-file verification requires specialist roles.",
        reasonCodes: ["role:security-reviewer", "role:test-engineer"],
        activatedCapabilities: ["checklist", "reservations", "review"],
        deactivatedCapabilities: ["compaction"],
        releasedRoles: ["researcher"],
        transitionedAt: "2026-11-24T03:05:00.000Z",
      },
    ];

    const html = renderToStaticMarkup(
      <MissionControlChecklistDag
        environmentId={environmentId}
        threadId={threadId}
        checklist={[]}
        receipts={[]}
        adaptiveDecision={decision}
        modeTransitions={transitions}
        defaultStrategyExpanded
      />,
    );

    expect(html).toContain("Escalated to isolate parallel UI updates.");
    expect(html).toContain("Multi-file verification requires specialist roles.");
    expect(html).not.toContain("secret internal chain of thought");
    expect(html).not.toContain("hidden monologue");
    expect(html).not.toContain("<thinking>");
    expect(html).toContain("Mode A -&gt; Mode C (Escalated)");
    expect(html).toContain("File reservations");
    expect(html).toContain("Independent review");
    expect(html).toContain("+Security Reviewer");
    expect(html).toContain("+Test Engineer");
    expect(html).toContain("-Researcher");
  });

  it("renders hierarchical subtasks (parentId), child rollups, blocked/failed reasons, and VerificationEvidence badges", () => {
    const checklist: ReadonlyArray<OrchestrationV2ThreadScratchpadItem> = [
      {
        id: "root-task",
        text: "Ship Mission Control observability",
        status: "in_progress",
        owner: "Orchestrator",
      },
      {
        id: "child-verified",
        parentId: "root-task",
        text: "Wire adaptive execution view models",
        status: "completed",
        owner: "Coder",
        candidateReview: { status: "pending", targetReceiptId: "a".repeat(64) },
        checkoutEvidence: {
          runId: "checkout",
          root: "/leader",
          baseSha: "base",
          headSha: "head",
          digest: "b".repeat(64),
          recordedAt: "2026-11-24T03:10:00.000Z",
          outcome: "passed",
          freshness: "stale",
        },
        verificationEvidence: [
          {
            kind: "test",
            passed: true,
            summary: "Unit tests passed",
            recordedAt: "2026-11-24T03:10:00.000Z",
          },
          {
            kind: "typecheck",
            passed: true,
            summary: "Typecheck passed",
            recordedAt: "2026-11-24T03:10:10.000Z",
          },
        ],
      },
      {
        id: "child-blocked",
        parentId: "root-task",
        text: "Update mobile parity screen",
        status: "blocked",
        blockedReason: "Waiting on mobile navigation contract sign-off.",
      },
      {
        id: "child-failed",
        parentId: "root-task",
        text: "Run strict lint gate",
        status: "failed",
        failureReason: "Found unexpected raw color class in card.",
        verificationEvidence: [
          {
            kind: "lint",
            passed: false,
            summary: "Lint failed with 1 rule violation",
            recordedAt: "2026-11-24T03:11:00.000Z",
          },
        ],
      },
      {
        id: "child-unverified",
        parentId: "root-task",
        text: "Draft release changelog note",
        status: "completed",
      },
    ];

    const html = renderToStaticMarkup(
      <MissionControlChecklistDag
        environmentId={environmentId}
        threadId={threadId}
        checklist={checklist}
        receipts={[]}
        defaultCompact={false}
      />,
    );

    // Hierarchy depth & rollup (2 completed out of 4 children)
    expect(html).toContain('data-checklist-item-id="root-task" data-depth="0"');
    expect(html).toContain(
      'data-checklist-item-id="child-verified" data-depth="1" data-parent-id="root-task"',
    );
    expect(html).toContain("2/4");
    expect(html).toContain("1 failed");

    // Blocked and failed status badges + explicit reasons
    expect(html).toContain('data-execution-status="blocked"');
    expect(html).toContain("Waiting on mobile navigation contract sign-off.");
    expect(html).toContain('data-execution-status="failed"');
    expect(html).toContain("Found unexpected raw color class in card.");

    // VerificationEvidence badges, counts, and kinds
    expect(html).toContain('data-verification-status="verified"');
    expect(html).toContain("Other checks · Passed");
    expect(html).toContain(
      'data-verification-scope="candidate" data-verification-status="pending"',
    );
    expect(html).toContain('data-verification-scope="checkout" data-verification-status="stale"');
    expect(html).toContain('data-verification-kind="test"');
    expect(html).toContain('data-verification-kind="typecheck"');
    expect(html).toContain('data-verification-status="failed"');
    expect(html).toContain("Other checks · Failed");
    expect(html).toContain('data-verification-kind="lint"');
    expect(html).toContain('data-verification-status="unverified"');
    expect(html).toContain("Unverified");
    expect(html).not.toContain("1 verified");
    expect(html).toContain("4 unverified");
    const compact = renderToStaticMarkup(
      <MissionControlChecklistDag
        environmentId={environmentId}
        threadId={threadId}
        checklist={checklist}
        receipts={[]}
      />,
    );
    expect(compact).not.toContain("1 verified");
    expect(compact).toContain("4 unverified");
  });

  it("renders compact single-line rows by default and hides list when defaultChecklistExpanded is false", () => {
    const checklist: ReadonlyArray<OrchestrationV2ThreadScratchpadItem> = [
      {
        id: "t1",
        text: "Verify compact checklist layout",
        status: "in_progress",
        owner: "Coder",
        acceptanceCriteria: "Single-line row when compact",
      },
    ];

    const compactHtml = renderToStaticMarkup(
      <MissionControlChecklistDag
        environmentId={environmentId}
        threadId={threadId}
        checklist={checklist}
        receipts={[]}
      />,
    );

    expect(compactHtml).toContain('data-item-expanded="false"');
    expect(compactHtml).toContain("Verify compact checklist layout");
    expect(compactHtml).not.toContain("Coder");
    expect(compactHtml).toContain("Details");

    const collapsedHtml = renderToStaticMarkup(
      <MissionControlChecklistDag
        environmentId={environmentId}
        threadId={threadId}
        checklist={checklist}
        receipts={[]}
        defaultChecklistExpanded={false}
      />,
    );

    expect(collapsedHtml).toContain("Checklist");
    expect(collapsedHtml).toContain("0/1");
    expect(collapsedHtml).not.toContain("Thread checklist");
    expect(collapsedHtml).not.toContain("Verify compact checklist layout");
  });

  it("renders ExecutionTelemetrySnapshot overhead summary strip from scratchpad", () => {
    const telemetry: ExecutionTelemetrySnapshot = {
      inputTokens: 10_000,
      cachedInputTokens: 4_000,
      outputTokens: 2_500,
      reasoningTokens: 500,
      contextInjectionBytes: 12_000,
      mcpToolCallCount: 14,
      agentCommunicationBytes: 3_200,
      repeatedFileReadCount: 2,
      deduplicatedReadCount: 8,
      durationMs: 92_000,
      verificationPassCount: 5,
      verificationFailCount: 1,
      recoveryCount: 0,
      estimatedCostUsd: 0.42,
      directTokens: 9_600,
      coordinationOverheadTokens: 2_400,
    };

    const html = renderToStaticMarkup(
      <MissionControlChecklistDag
        environmentId={environmentId}
        threadId={threadId}
        checklist={[]}
        receipts={[]}
        scratchpad={{ telemetry }}
      />,
    );

    expect(html).toContain('data-slot="mission-control-telemetry"');
    expect(html).toContain("Direct 9.6k (80%)");
    expect(html).toContain("Overhead 2.4k (20%)");
    expect(html).toContain("Reads saved: 8");
    expect(html).toContain("MCP calls: 14");
    expect(html).toContain("Verify: 5 pass · 1 fail");
    expect(html).toContain("$0.42");
    expect(html).toContain("1m 32s");
  });
});

describe("Mission Control companion components and usage providers", () => {
  it("renders epistemic badges, stale reasons, scope/root tags, and epistemic filter chips in MissionControlVisualScratchpad", () => {
    const html = renderToStaticMarkup(
      <MissionControlVisualScratchpad
        environmentId={environmentId}
        threadId={threadId}
        cursor={null}
        isOlderPending={false}
        olderError={null}
        defaultExpanded
        onLoadOlder={() => {}}
        onShowLatest={() => {}}
        notesPage={{
          notes: "",
          entries: [
            {
              text: "Confirmed contracts schema passes tests.",
              author: "Coder",
              heading: "Schema verified",
              structured: true,
              metadata: {
                id: "sp-1",
                version: 1,
                kind: "verified_fact",
                scope: "project",
                verified: true,
                root: "C:/Github/EgressCode",
                tags: ["contracts"],
              },
            },
            {
              text: "Suspect stale cache caused mismatch.",
              author: "Inspector",
              heading: "Cache hypothesis",
              structured: true,
              metadata: {
                id: "sp-2",
                version: 1,
                kind: "hypothesis",
                scope: "task",
                verified: false,
                stale: true,
                staleReason: "Underlying file changed after inspection.",
              },
            },
            {
              text: "Avoid rewriting full catalogs on Windows.",
              author: "Reviewer",
              heading: "Catalog constraint",
              structured: true,
              metadata: {
                id: "sp-3",
                version: 1,
                kind: "failed_approach",
                scope: "workspace",
                verified: false,
              },
            },
          ],
        }}
      />,
    );

    expect(html).toContain('data-slot="scratchpad-epistemic-filters"');
    expect(html).toContain("Verified");
    expect(html).toContain("Hypotheses");
    expect(html).toContain("Decisions");
    expect(html).toContain("Issues");
    expect(html).toContain("Hypothesis");
    expect(html).toContain("Failed approach");
    expect(html).toContain('data-stale-badge="true"');
    expect(html).toContain('data-slot="scratchpad-stale-reason"');
    expect(html).toContain("Underlying file changed after inspection.");
    expect(html).toContain('data-scope-badge="project"');
    expect(html).toContain("Project");
    expect(html).toContain('data-root-tag="true"');
    expect(html).toContain('data-cwd="C:/Github/EgressCode"');
    expect(html).toContain("#contracts");
  });

  it("returns empty markup when checklist, strategy, and telemetry are all empty", () => {
    const html = renderToStaticMarkup(
      <MissionControlChecklistDag
        environmentId={environmentId}
        threadId={threadId}
        checklist={[]}
        receipts={[]}
      />,
    );
    expect(html).toBe("");
  });

  it("formats dynamic specialist role labels in MissionControlChildRunsStrip", () => {
    const html = renderToStaticMarkup(
      <MissionControlChildRunsStrip
        environmentId={environmentId}
        parentThreadId={threadId}
        runs={[
          {
            id: "run-sec",
            environmentId,
            threadId: childThreadId,
            title: "Audit reservation scopes",
            role: "security-reviewer",
            status: "running",
            startedAt: null,
            completedAt: null,
          },
          {
            id: "run-perf",
            environmentId,
            threadId: childThreadId,
            title: "Profile DAG layout",
            role: null,
            specialistRole: "performance-specialist",
            status: "completed",
            startedAt: null,
            completedAt: null,
          },
        ]}
      />,
    );

    expect(html).toContain("Security Reviewer");
    expect(html).toContain('data-specialist-role="security-reviewer"');
  });

  it("renders Enforce and Advisory conflict mode badges in MissionControlReservationsBar", () => {
    const reservations: ReadonlyArray<OrchestrationV2FileReservation> = [
      {
        id: "res-enforce",
        teamThreadId: threadId,
        ownerThreadId: childThreadId,
        ownerLabel: "Coder",
        root: "C:/Github/EgressCode",
        files: ["apps/web/src/components/usage/usageProviders.ts"],
        mode: "block",
        createdAt: "2026-11-24T03:00:00.000Z",
        expiresAt: null,
        releasedAt: null,
      },
      {
        id: "res-advisory",
        teamThreadId: threadId,
        ownerThreadId: threadId,
        ownerLabel: "Reviewer",
        root: "C:/Github/EgressCode",
        files: ["apps/web/src/components/chat/missionControl/MissionControlChecklistDag.tsx"],
        mode: "warn",
        createdAt: "2026-11-24T03:00:00.000Z",
        expiresAt: null,
        releasedAt: null,
      },
    ];

    const html = renderToStaticMarkup(
      <MissionControlReservationsBar
        environmentId={environmentId}
        threadId={threadId}
        reservations={reservations}
        conflictMode="enforce"
      />,
    );

    expect(html).toContain('data-conflict-mode="enforce"');
    expect(html).toContain("Enforce");
    expect(html).toContain('data-conflict-mode="warn"');
    expect(html).toContain("Advisory");
  });

  it("defines UsageProviderKind presentation metadata for kiro, fx, and acpRegistry", () => {
    expect(PROVIDER_PRESENTATION.kiro.label).toBe("Kiro");
    expect(PROVIDER_PRESENTATION.kiro.driverKind).toBe("kiro");
    expect(PROVIDER_PRESENTATION.fx.label).toBe("fx");
    expect(PROVIDER_PRESENTATION.fx.driverKind).toBe("fx");
    expect(PROVIDER_PRESENTATION.acpRegistry.label).toBe("ACP Registry");
    expect(PROVIDER_PRESENTATION.acpRegistry.driverKind).toBe("acpRegistry");
  });

  it("renders circuit-breaker badge and 3-line summary while deduplicating fallback blockedReason and preserving distinct blockedReason", () => {
    const breakerSummary = [
      "Circuit breaker tripped after 3 identical verification failures.",
      "Root error: TS2322 Property 'circuitBreakerTripped' is missing.",
      "Action: revise verifyCmd or acceptanceCriteria before retrying.",
    ].join("\n");

    const overflowSummary = [
      "Line 1: breaker tripped",
      "Line 2: identical root error",
      "Line 3: revise plan",
      "Line 4: extra diagnostic detail",
    ].join("\n");

    const checklist: ReadonlyArray<OrchestrationV2ThreadScratchpadItem> = [
      {
        id: "cb-dedup",
        text: "Fix contract schema drift",
        status: "blocked",
        verificationRetryCount: 3,
        consecutiveSameRootErrorCount: 3,
        circuitBreakerTripped: true,
        circuitBreakerSummary: breakerSummary,
      },
      {
        id: "cb-distinct-blocked",
        text: "Migrate worker outbox",
        status: "blocked",
        blockedReason: "Waiting for maintainer approval on schema bump.",
        verificationRetryCount: 3,
        consecutiveSameRootErrorCount: 3,
        circuitBreakerTripped: true,
        circuitBreakerSummary: overflowSummary,
      },
    ];

    const html = renderToStaticMarkup(
      <MissionControlChecklistDag
        environmentId={environmentId}
        threadId={threadId}
        checklist={checklist}
        receipts={[]}
        defaultCompact={false}
      />,
    );

    // Split per list item so assertions verify per-item behavior cleanly
    const dedupStart = html.indexOf('data-checklist-item-id="cb-dedup"');
    const distinctStart = html.indexOf('data-checklist-item-id="cb-distinct-blocked"');
    expect(dedupStart).toBeGreaterThan(-1);
    expect(distinctStart).toBeGreaterThan(dedupStart);

    const dedupHtml = html.slice(dedupStart, distinctStart);
    const distinctHtml = html.slice(distinctStart);

    // First item: circuit breaker tripped, badge + 3-line summary rendered, fallback blockedReason deduplicated
    expect(dedupHtml).toContain('data-circuit-breaker="tripped"');
    expect(dedupHtml).toContain('data-slot="checklist-circuit-breaker-badge"');
    expect(dedupHtml).toContain("Stopped");
    expect(dedupHtml).toContain("circuit_breaker(3×)");
    expect(dedupHtml).toContain('data-slot="checklist-circuit-breaker-summary"');
    expect(dedupHtml).toContain('role="note"');
    expect(dedupHtml).toContain("[overflow-wrap:anywhere]");
    expect(dedupHtml).toContain("Circuit breaker tripped after 3 identical verification failures.");
    expect(dedupHtml).toContain("Action: revise verifyCmd or acceptanceCriteria before retrying.");
    expect(dedupHtml).not.toContain('data-slot="checklist-blocked-reason"');
    // Retry chip escalates to error tone when circuitBreakerTripped
    expect(dedupHtml).toContain('data-slot="checklist-retry-chip"');
    expect(dedupHtml).toContain('data-retry-count="3"');
    expect(dedupHtml).toContain("Retry ×3");

    // Second item: >3 line summary clamped to 3 lines with Show button, distinct blockedReason preserved below summary
    expect(distinctHtml).toContain('data-slot="checklist-circuit-breaker-summary"');
    expect(distinctHtml).toContain("Line 1: breaker tripped");
    expect(distinctHtml).toContain("Line 3: revise plan");
    expect(distinctHtml).not.toContain("Line 4: extra diagnostic detail");
    expect(distinctHtml).toContain(">Show<");
    expect(distinctHtml).toContain('data-slot="checklist-blocked-reason"');
    expect(distinctHtml).toContain("Waiting for maintainer approval on schema bump.");
    expect(distinctHtml.indexOf('data-slot="checklist-circuit-breaker-summary"')).toBeLessThan(
      distinctHtml.indexOf('data-slot="checklist-blocked-reason"'),
    );
  });

  it("renders verification retry counter chip with tone escalation even when verificationEvidence is empty", () => {
    const checklist: ReadonlyArray<OrchestrationV2ThreadScratchpadItem> = [
      {
        id: "retry-zero",
        text: "Fresh task with no retries",
        status: "in_progress",
        verificationRetryCount: 0,
      },
      {
        id: "retry-one",
        text: "Task with single retry",
        status: "in_progress",
        verificationRetryCount: 1,
      },
      {
        id: "retry-two",
        text: "Task at lesson distillation threshold",
        status: "in_progress",
        verificationRetryCount: 2,
      },
    ];

    const html = renderToStaticMarkup(
      <MissionControlChecklistDag
        environmentId={environmentId}
        threadId={threadId}
        checklist={checklist}
        receipts={[]}
        defaultCompact={false}
      />,
    );

    const zeroStart = html.indexOf('data-checklist-item-id="retry-zero"');
    const oneStart = html.indexOf('data-checklist-item-id="retry-one"');
    const twoStart = html.indexOf('data-checklist-item-id="retry-two"');
    const zeroHtml = html.slice(zeroStart, oneStart);
    const oneHtml = html.slice(oneStart, twoStart);
    const twoHtml = html.slice(twoStart);

    // 0 retries: hidden
    expect(zeroHtml).not.toContain('data-slot="checklist-retry-chip"');
    expect(zeroHtml).not.toContain('data-slot="checklist-verification-row"');

    // 1 retry: renders verification row even without verificationEvidence, neutral outline badge
    expect(oneHtml).toContain('data-slot="checklist-verification-row"');
    expect(oneHtml).not.toContain('data-slot="checklist-verification-badge"');
    expect(oneHtml).toContain('data-slot="checklist-retry-chip"');
    expect(oneHtml).toContain('data-retry-count="1"');
    expect(oneHtml).toContain("Retry ×1");
    expect(oneHtml).toContain("border-input");

    // 2+ retries: warning tone badge
    expect(twoHtml).toContain('data-slot="checklist-retry-chip"');
    expect(twoHtml).toContain('data-retry-count="2"');
    expect(twoHtml).toContain("Retry ×2");
    expect(twoHtml).toContain("bg-warning/8");
  });

  it("renders lesson distillation indicators for required and distilled items while hiding not_required and waived_non_constraint", () => {
    const checklist: ReadonlyArray<OrchestrationV2ThreadScratchpadItem> = [
      {
        id: "lesson-not-required",
        text: "No distillation needed",
        status: "completed",
        lessonDistillationStatus: "not_required",
      },
      {
        id: "lesson-waived",
        text: "Transient flake waived",
        status: "completed",
        lessonDistillationStatus: "waived_non_constraint",
      },
      {
        id: "lesson-required",
        text: "Must record lesson before settling",
        status: "in_progress",
        verificationRetryCount: 2,
        lessonDistillationStatus: "required",
      },
      {
        id: "lesson-distilled-with-id",
        text: "Recorded lesson with hash id",
        status: "completed",
        verificationRetryCount: 2,
        lessonDistillationStatus: "distilled",
        distilledLessonId: "18f08cf2abcdef99",
      },
      {
        id: "lesson-distilled-no-id",
        text: "Recorded lesson without explicit id",
        status: "completed",
        verificationRetryCount: 2,
        lessonDistillationStatus: "distilled",
      },
    ];

    const html = renderToStaticMarkup(
      <MissionControlChecklistDag
        environmentId={environmentId}
        threadId={threadId}
        checklist={checklist}
        receipts={[]}
        defaultCompact={false}
      />,
    );

    const notReqStart = html.indexOf('data-checklist-item-id="lesson-not-required"');
    const waivedStart = html.indexOf('data-checklist-item-id="lesson-waived"');
    const reqStart = html.indexOf('data-checklist-item-id="lesson-required"');
    const distIdStart = html.indexOf('data-checklist-item-id="lesson-distilled-with-id"');
    const distNoIdStart = html.indexOf('data-checklist-item-id="lesson-distilled-no-id"');

    const notReqHtml = html.slice(notReqStart, waivedStart);
    const waivedHtml = html.slice(waivedStart, reqStart);
    const reqHtml = html.slice(reqStart, distIdStart);
    const distIdHtml = html.slice(distIdStart, distNoIdStart);
    const distNoIdHtml = html.slice(distNoIdStart);

    // not_required & waived_non_constraint hide the visual badge
    expect(notReqHtml).not.toContain('data-slot="checklist-lesson-badge"');
    expect(notReqHtml).not.toContain("data-lesson-distillation=");
    expect(waivedHtml).not.toContain('data-slot="checklist-lesson-badge"');
    expect(waivedHtml).toContain('data-lesson-distillation="waived_non_constraint"');

    // required: warning badge with ec_lesson_add + Required
    expect(reqHtml).toContain('data-lesson-distillation="required"');
    expect(reqHtml).toContain('data-slot="checklist-lesson-badge"');
    expect(reqHtml).toContain('data-lesson-status="required"');
    expect(reqHtml).toContain("ec_lesson_add");
    expect(reqHtml).toContain("Required");

    // distilled with ID: success badge with 8-char truncated ID and no native title attribute
    expect(distIdHtml).toContain('data-lesson-distillation="distilled"');
    expect(distIdHtml).toContain('data-slot="checklist-lesson-badge"');
    expect(distIdHtml).toContain('data-lesson-status="distilled"');
    expect(distIdHtml).toContain('data-lesson-id="18f08cf2abcdef99"');
    expect(distIdHtml).toContain("lesson:18f08cf2");
    expect(distIdHtml).not.toContain(" title=");

    // distilled without ID: fallback lesson:distilled
    expect(distNoIdHtml).toContain('data-slot="checklist-lesson-badge"');
    expect(distNoIdHtml).toContain('data-lesson-status="distilled"');
    expect(distNoIdHtml).toContain("lesson:distilled");
  });
});
