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
  default: ({ text }: { readonly text: string }) => <div data-slot="chat-markdown">{text}</div>,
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
    expect(html).toContain("2 checks verified");
    expect(html).toContain('data-verification-kind="test"');
    expect(html).toContain('data-verification-kind="typecheck"');
    expect(html).toContain('data-verification-status="failed"');
    expect(html).toContain("1 check failed");
    expect(html).toContain('data-verification-kind="lint"');
    expect(html).toContain('data-verification-status="unverified"');
    expect(html).toContain("Unverified");
    expect(html).toContain("1 verified");
    expect(html).toContain("3 unverified");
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
    expect(html).toContain("#contracts");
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
});
