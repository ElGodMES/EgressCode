import { assert, describe, it } from "@effect/vitest";
import { NodeId } from "@egresscode/contracts";

import {
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  STANDING_CHILD_PREAMBLE,
  formatHandoffContext,
} from "./delegatedTaskModes.ts";
import {
  checklistDelegationLimits,
  MAX_ITEM_IMPLEMENTATION_FIXES,
  MAX_ITEM_REVIEW_PASSES,
  MAX_STALLED_REVIEW_ATTEMPTS,
  classifyChecklistReview,
  countImplementationFixes,
  evaluateReviewDelegationRetryStreak,
  formatReviewDelegationRetryCapMessage,
  isReviewOrAuditDelegation,
  parseReviewVerdict,
  type ReviewDelegationAttemptRecord,
  type ReviewDelegationClassificationSubagent,
} from "./reviewDelegationRetryCap.ts";

describe("reviewDelegationRetryCap", () => {
  it("counts unique admitted fixes using their causal review or legacy dispatch time", () => {
    const failedReview = NodeId.make("review:fail");
    const passedReview = NodeId.make("review:pass");
    const explicit = {
      taskId: NodeId.make("implementation:explicit"),
      dispatchedAtMs: 20,
      outcome: "active" as const,
      fixForReviewTaskId: failedReview,
    };
    const crashed = {
      ...explicit,
      taskId: NodeId.make("implementation:crashed"),
      outcome: "crashed" as const,
    };
    const legacyCrash = {
      taskId: NodeId.make("implementation:legacy-crash"),
      dispatchedAtMs: 16,
      outcome: "crashed" as const,
    };
    assert.deepEqual(
      countImplementationFixes(
        [
          { taskId: passedReview, timestampMs: 30, verdict: "pass" },
          { taskId: failedReview, timestampMs: 10, verdict: "fail" },
        ],
        [
          {
            taskId: NodeId.make("implementation:original"),
            dispatchedAtMs: 5,
            outcome: "completed_pass",
          },
          {
            taskId: NodeId.make("implementation:legacy-fix"),
            dispatchedAtMs: 15,
            outcome: "completed_pass",
          },
          explicit,
          explicit,
          crashed,
          legacyCrash,
          {
            taskId: NodeId.make("implementation:after-pass"),
            dispatchedAtMs: 40,
            outcome: "completed_pass",
          },
        ],
      ),
      { count: 2, fixForReviewTaskId: undefined },
    );
  });

  it("retains a tied FAIL for legacy accounting without assuming same-time dispatch causality", () => {
    const failedReview = NodeId.make("review:fail");
    const verdicts = [
      { taskId: NodeId.make("review:pass"), timestampMs: 10, verdict: "pass" },
      { taskId: failedReview, timestampMs: 10, verdict: "fail" },
    ] as const;
    const implementations = [
      { taskId: NodeId.make("implementation:simultaneous"), dispatchedAtMs: 10, outcome: "active" },
      { taskId: NodeId.make("implementation:legacy-fix"), dispatchedAtMs: 20, outcome: "active" },
    ] as const;
    const expected = { count: 1, fixForReviewTaskId: failedReview };

    assert.deepEqual(countImplementationFixes(verdicts, implementations), expected);
    assert.deepEqual(countImplementationFixes(verdicts.toReversed(), implementations), expected);
    assert.deepEqual(
      countImplementationFixes(
        [
          ...verdicts,
          { taskId: NodeId.make("review:later-pass"), timestampMs: 30, verdict: "pass" },
        ],
        implementations,
      ),
      { count: 1, fixForReviewTaskId: undefined },
    );
  });

  it("clamps historical grants without raising the stalled-review limit", () => {
    assert.equal(MAX_STALLED_REVIEW_ATTEMPTS, 2);
    assert.equal(MAX_ITEM_REVIEW_PASSES, 6);
    assert.equal(MAX_ITEM_IMPLEMENTATION_FIXES, 4);
    assert.deepEqual(
      checklistDelegationLimits({ capExtensions: [{ reviewIncrement: 100, fixIncrement: 6 }] }),
      { review: 12, fix: 8 },
    );
  });

  it("classifies explicit review/audit roles, owner roles, and prompt role markers", () => {
    assert.isTrue(isReviewOrAuditDelegation({ role: "review", task: "Check diff." }));
    assert.isTrue(isReviewOrAuditDelegation({ role: "reviewer", task: "Check diff." }));
    assert.isTrue(isReviewOrAuditDelegation({ role: "audit", task: "Check diff." }));
    assert.isTrue(isReviewOrAuditDelegation({ ownerRole: "reviewer", task: "Check diff." }));
    assert.isTrue(
      isReviewOrAuditDelegation({
        task: "Act as the review sub-agent for this task.\n\nInspect the changes.",
      }),
    );
    assert.isTrue(
      isReviewOrAuditDelegation({
        task: "Ultrathink:\nAct as the reviewer sub-agent for this task.\n\nInspect the changes.",
      }),
    );
  });

  it("classifies anchored leading first-line headers in task and title", () => {
    const matchingTasks = [
      "Team Reviewer. Audit the diff.",
      "Team Review\nVerify the migration.",
      "Team Audit: check security boundaries.",
      "Brief: Team Reviewer — check slice 3",
      "[Reviewer] Audit the patch",
      "[Review] Check tests",
      "[Audit] Verify invariants",
      "Reviewer: inspect the worktree",
      "Review: inspect the worktree",
      "Audit: inspect the worktree",
      `${STANDING_CHILD_PREAMBLE}\n\n${formatHandoffContext("summary")}\n\nTeam Reviewer. Check slice 3.`,
      `${PREINJECTED_ROOT_CONTEXT_GUIDANCE}\n\n<preinjected_workspace_context root="/repo">\nAGENTS\n</preinjected_workspace_context>\n\n<recovery_context chars="9">\nprior err\n</recovery_context>\n\n[Audit] Check diff.`,
    ];
    for (const task of matchingTasks) {
      assert.isTrue(isReviewOrAuditDelegation({ task }), `Expected task to match: ${task}`);
    }

    const matchingTitles = [
      "Reviewer",
      "Review",
      "Audit",
      "Review: slice 3",
      "Audit: auth changes",
      "Reviewer pass 2",
      "Team Reviewer",
      "[Audit] Slice 3",
    ];
    for (const title of matchingTitles) {
      assert.isTrue(
        isReviewOrAuditDelegation({ title, task: "Inspect the files." }),
        `Expected title to match: ${title}`,
      );
    }
  });

  it("never matches unanchored prose mentions or explicit non-review roles", () => {
    const nonReviewInputs = [
      { task: "Fix what Reviewer reported in auth.ts" },
      { task: "Implement Planner's plan after Review" },
      { task: "Address Audit findings from the earlier pass" },
      { task: "Implement slice 3\nReviewer: check later" },
      { task: "Review the logs and fix the crash in parser.ts" },
      {
        role: "implementation",
        title: "Reviewer feedback fix",
        task: "Fix what Reviewer reported.",
      },
      {
        role: "planner",
        title: "Review plan",
        task: "Plan next steps.",
      },
      {
        role: "inspector",
        title: "Audit paths",
        task: "Inspect workspace files.",
      },
      {
        task: "Act as the implementation sub-agent for this task.\n\nTeam Reviewer noted a lint error; fix it.",
      },
    ];
    for (const input of nonReviewInputs) {
      assert.isFalse(
        isReviewOrAuditDelegation(input),
        `Expected non-review input not to match: ${JSON.stringify(input)}`,
      );
    }
  });

  it("uses persisted roles for checklist review slots and independent verdicts", () => {
    const title = "Reviewer: inspect the parser";
    assert.include(classifyChecklistReview({ ownerRole: " Planner ", title }), {
      countsAsReview: false,
      suppliesVerdict: false,
    });
    assert.include(classifyChecklistReview({ ownerRole: "general", title }), {
      countsAsReview: false,
      suppliesVerdict: false,
    });
    assert.include(classifyChecklistReview({ ownerRole: " AUDIT ", title }), {
      countsAsReview: true,
      suppliesVerdict: false,
    });
    assert.include(classifyChecklistReview({ ownerRole: "security-reviewer", title: "Plan" }), {
      countsAsReview: true,
      suppliesVerdict: true,
    });
    assert.include(classifyChecklistReview({ ownerRole: "test-engineer", title }), {
      countsAsReview: false,
      suppliesVerdict: true,
    });
    assert.include(classifyChecklistReview({ title }), {
      countsAsReview: true,
      suppliesVerdict: true,
    });
  });

  it.each([
    { task: "Team Audit: verify the parser." },
    { title: "Audit" },
    { title: "Team Audit", task: "Reviewer: inspect the parser." },
    { title: "Reviewer pass 2", task: "Team Audit. Inspect the parser." },
    { task: "Brief: [Audit] check the migration." },
    { title: "Audit - check the parser" },
    { task: "Audit — verify the parser." },
    { title: "Reviewer", task: "Act as the audit sub-agent for this task." },
  ])("reserves a slot without a verdict for legacy audit evidence %j", (input) => {
    assert.include(classifyChecklistReview(input), {
      countsAsReview: true,
      suppliesVerdict: false,
    });
  });

  it.each([
    { ownerRole: "review", task: "Team Audit: inspect the parser." },
    { ownerRole: "reviewer", title: "Audit" },
    { task: "Act as the review sub-agent for this task.", title: "Audit" },
    { task: "Act as the security-reviewer sub-agent for this task." },
    { task: "Team Review. Inspect the patch." },
    { task: "[Review] Inspect the patch." },
    { title: "Review" },
    { title: "Reviewer pass 2" },
    { task: "Team Reviewer. Audit the diff." },
  ])("reserves a slot and takes a verdict from independent review evidence %j", (input) => {
    assert.include(classifyChecklistReview(input), {
      countsAsReview: true,
      suppliesVerdict: true,
    });
  });

  it.each([
    { ownerRole: "test", title: "Team Audit" },
    { task: "Act as the test-engineer sub-agent for this task.", title: "Reviewer" },
    { task: "Test Engineer: inspect coverage." },
  ])("takes a verdict without a review slot from independent testing evidence %j", (input) => {
    assert.include(classifyChecklistReview(input), {
      countsAsReview: false,
      suppliesVerdict: true,
    });
  });

  it.each([
    { ownerRole: "coder", task: "Team Audit: inspect the parser." },
    { task: "Act as the implementation sub-agent for this task.", title: "Reviewer" },
    { task: "Act as the inspector sub-agent for this task.", title: "Review" },
    { task: "Act as the planner sub-agent for this task.", title: "Reviewer" },
    { task: "Fix the parser.\nTeam Reviewer: recheck afterward." },
  ])("ignores incidental review language on work that is not a review %j", (input) => {
    assert.include(classifyChecklistReview(input), {
      countsAsReview: false,
      suppliesVerdict: false,
    });
  });

  it.each([
    { title: "Reviewer: recheck parser", task: "Implementer: change the parser" },
    { title: "Implementer: change the parser", task: "Reviewer: recheck parser" },
    { title: "Planner: plan next steps", task: "Reviewer: recheck parser" },
    { title: "Reviewer: recheck parser", task: "Brief: [Implementer] change the parser" },
    { title: "Team Audit", task: "Implementer: change the parser" },
  ])("charges only the review slot for conflicting legacy roles %j", (input) => {
    assert.deepEqual(classifyChecklistReview(input), {
      countsAsReview: true,
      suppliesVerdict: false,
      isImplementation: false,
    });
  });

  it.each([
    { title: "Implementer: change the parser" },
    { task: "Implementer: change the parser" },
    { fixForReviewTaskId: null, title: "Reviewer: inspect the parser" },
    { fixForReviewTaskId: NodeId.make("node:failed-review"), task: "Fix it." },
    { title: "Coder: parser patch", task: "Implementer: change the parser" },
    { task: "Act as the implementation sub-agent for this task.", title: "Reviewer" },
    { ownerRole: "coder", title: "Reviewer", task: "Team Review: inspect the parser." },
  ])("recognizes unambiguous implementation roles %j", (input) => {
    assert.deepEqual(classifyChecklistReview(input), {
      countsAsReview: false,
      suppliesVerdict: false,
      isImplementation: true,
    });
  });

  it.each([
    { title: "Parser fix", task: "Fix the parser after review by the implementer." },
    { task: "Fix the parser.\nImplementer: apply the patch." },
    { title: "Planner: plan the fix", task: "Implementer: change the parser" },
    { ownerRole: "general", task: "Implementer: change the parser" },
    { ownerRole: "planner", fixForReviewTaskId: null, title: "[Implementer] change the parser" },
    { ownerRole: "unknown", title: "Reviewer", task: "Implementer: change the parser" },
  ])("ignores ambiguous or incidental role evidence %j", (input) => {
    assert.deepEqual(classifyChecklistReview(input), {
      countsAsReview: false,
      suppliesVerdict: false,
      isImplementation: false,
    });
  });

  it.each([
    { ownerRole: "performance-specialist", fixForReviewTaskId: NodeId.make("node:failed-review") },
    { task: "Act as the performance-specialist sub-agent for this task." },
  ])("does not count Performance Inspector dispatches as fixes %j", (input) => {
    assert.deepEqual(classifyChecklistReview(input), {
      countsAsReview: false,
      suppliesVerdict: false,
      isImplementation: false,
    });
  });

  const legacyHeaderClassifications = {
    review: { countsAsReview: true, suppliesVerdict: true, isImplementation: false },
    audit: { countsAsReview: true, suppliesVerdict: false, isImplementation: false },
    test: { countsAsReview: false, suppliesVerdict: true, isImplementation: false },
    implementation: { countsAsReview: false, suppliesVerdict: false, isImplementation: true },
    neutral: { countsAsReview: false, suppliesVerdict: false, isImplementation: false },
  };

  it.each([
    ["  bRiEf : [iMpLeMeNtEr]  apply the patch  ", "implementation"],
    ["[Team Debugger]: isolate the fault", "implementation"],
    ["## Implementer (parser): fix the crash", "implementation"],
    ["Performance_Specialist - measure allocations", "neutral"],
    ["Performance Inspector: measure allocations", "neutral"],
    ["[Integration Specialist] verify callbacks", "implementation"],
    ["Team Coder. Apply the patch", "implementation"],
    ["Implementation — patch parser", "implementation"],
    ["\r\n  Implementer  \r\nNotes", "implementation"],
    ["Team Reviewer. Inspect the patch", "review"],
    ["Review", "review"],
    ["Reviewer: inspect the patch", "review"],
    ["[Security Reviewer] inspect the patch", "review"],
    ["Audit", "audit"],
    ["Team Audit check the patch", "audit"],
    ["Brief: [Audit] check the patch", "audit"],
    ["Audit — check the patch", "audit"],
    ["\n  Brief:\n\t[Test Engineer] check the tests", "test"],
    ["Test: check the tests", "test"],
    ["Architect (API): inspect boundaries", "neutral"],
    ["[Researcher] inspect docs", "neutral"],
    ["Planner: plan next steps", "neutral"],
    ["Inspector. Read the parser", "neutral"],
    ["Designer - inspect the UI", "neutral"],
    ["General: handle the task", "neutral"],
    ["Fix what the Implementer reported", "neutral"],
    ["Fix parser\n[Implementer] apply the patch", "neutral"],
    ["[Implementer change the parser", "neutral"],
    ["[Implementer]ish follow-up", "neutral"],
    ["[Unknown] check the patch", "neutral"],
  ] as const)("classifies legacy header %j as %s in either field", (header, kind) => {
    const expected = legacyHeaderClassifications[kind];
    assert.deepEqual(classifyChecklistReview({ title: header }), expected);
    assert.deepEqual(classifyChecklistReview({ task: header }), expected);
  });

  it.each([
    ["[Implementer] change the parser", "Reviewer: recheck parser", "audit"],
    ["Brief: [Security Reviewer] check auth", "## Debugger: isolate fault", "audit"],
    ["[Audit] check auth", "Coder: apply the patch", "audit"],
    ["Test Engineer: verify the tests", "Team Coder. Patch the parser", "neutral"],
    ["[Researcher] inspect docs", "Implementation — fix the parser", "neutral"],
    ["Planner: plan next steps", "Reviewer: recheck parser", "audit"],
    ["Mention the Implementer in the notes", "Reviewer: recheck parser", "review"],
  ] as const)("applies the same conflict handling to %j and %j", (first, second, kind) => {
    const expected = legacyHeaderClassifications[kind];
    assert.deepEqual(classifyChecklistReview({ title: first, task: second }), expected);
    assert.deepEqual(classifyChecklistReview({ title: second, task: first }), expected);
  });

  it("only trusts canonical preambles in the task body", () => {
    const preamble = "Act as the reviewer sub-agent for this task.";
    const implementation = "[Implementer] fix parser";
    assert.deepEqual(
      classifyChecklistReview({ title: preamble, task: implementation }),
      legacyHeaderClassifications.implementation,
    );
    assert.deepEqual(
      classifyChecklistReview({ title: implementation, task: preamble }),
      legacyHeaderClassifications.review,
    );
  });

  it("accepts matching review aliases and respects persisted reviewers over conflicting headers", () => {
    const expected = { countsAsReview: true, suppliesVerdict: true, isImplementation: false };
    assert.deepEqual(
      classifyChecklistReview({ title: "Review", task: "Reviewer: recheck parser" }),
      expected,
    );
    assert.deepEqual(
      classifyChecklistReview({
        ownerRole: "review",
        title: "Implementer: change the parser",
        task: "Coder: apply the patch",
      }),
      expected,
    );
  });

  it("classifies resumeFromTaskId chains targeting a review/audit ancestor and guards cycles", () => {
    const task1 = NodeId.make("node:rev-1");
    const task2 = NodeId.make("node:rev-2");
    const taskCoder = NodeId.make("node:coder-1");
    const taskCycleA = NodeId.make("node:cycle-a");
    const taskCycleB = NodeId.make("node:cycle-b");
    const subagents: ReadonlyArray<ReviewDelegationClassificationSubagent> = [
      {
        id: task1,
        prompt: "Team Reviewer. Audit slice 3.",
        title: "Reviewer pass 1",
      },
      {
        id: task2,
        prompt: "Continue where you left off.",
        title: "Follow-up",
        resumedFromTaskId: task1,
      },
      {
        id: taskCoder,
        prompt: "Act as the implementation sub-agent for this task.\n\nImplement feature.",
        title: "Coder",
      },
      {
        id: taskCycleA,
        prompt: "Continue work.",
        resumedFromTaskId: taskCycleB,
      },
      {
        id: taskCycleB,
        prompt: "Continue work.",
        resumedFromTaskId: taskCycleA,
      },
    ];

    assert.isTrue(
      isReviewOrAuditDelegation({
        task: "Continue where you stopped.",
        resumeFromTaskId: task1,
        subagents,
      }),
    );
    assert.isTrue(
      isReviewOrAuditDelegation({
        task: "Try a third time.",
        resumeFromTaskId: task2,
        subagents,
      }),
    );
    assert.isFalse(
      isReviewOrAuditDelegation({
        task: "Continue implementation.",
        resumeFromTaskId: taskCoder,
        subagents,
      }),
    );
    assert.isFalse(
      isReviewOrAuditDelegation({
        task: "Continue cycle.",
        resumeFromTaskId: taskCycleA,
        subagents,
      }),
    );
  });

  it("tracks consecutive failure streaks with completion reset, cancellation neutrality, and deterministic tie-breaking", () => {
    const t1 = NodeId.make("node:r1");
    const t2 = NodeId.make("node:r2");
    const t3 = NodeId.make("node:r3");
    const t4 = NodeId.make("node:r4");

    const attempts: ReadonlyArray<ReviewDelegationAttemptRecord> = [
      {
        outcome: "crashed",
        timestampMs: 1_000,
        projectionIndex: 0,
        taskId: t1,
        failureDetail: "Old failure before completion",
      },
      {
        outcome: "completed_pass",
        timestampMs: 1_000,
        projectionIndex: 1,
        taskId: t2,
      },
      {
        outcome: "crashed",
        timestampMs: 1_000,
        sequence: 1,
        taskId: t3,
        title: "Reviewer pass 3",
        failureDetail: "Child provider timed out after 30s",
      },
      {
        outcome: "cancelled",
        timestampMs: 1_000,
        sequence: 2,
        taskId: t4,
      },
      {
        outcome: "crashed",
        timestampMs: 1_000,
        sequence: 3,
        title: "Reviewer pass 4",
        failureDetail: "Model review-fast is unavailable",
      },
    ];

    const streak = evaluateReviewDelegationRetryStreak(attempts);
    assert.equal(streak.consecutiveFailures, 2);
    assert.deepEqual(streak.failures, [
      {
        outcome: "crashed",
        taskId: t3,
        title: "Reviewer pass 3",
        detail: "Child provider timed out after 30s",
      },
      {
        outcome: "crashed",
        title: "Reviewer pass 4",
        detail: "Model review-fast is unavailable",
      },
    ]);

    const message = formatReviewDelegationRetryCapMessage(streak);
    assert.include(message, "2");
    assert.match(message, /stop retrying/i);
    assert.match(message, /escalate to the user/i);
    assert.include(message, "Child provider timed out after 30s");
    assert.include(message, "Model review-fast is unavailable");
    assert.notInclude(message, "Old failure before completion");
  });

  it("parses review verdicts from decorated first lines and explicit verdict lines without false positives", () => {
    assert.equal(parseReviewVerdict("FAIL"), "fail");
    assert.equal(parseReviewVerdict("**FAIL** - missing null check"), "fail");
    assert.equal(parseReviewVerdict("### FAIL\n- Issue in foo.ts"), "fail");
    assert.equal(parseReviewVerdict("> `FAIL`\nDetails"), "fail");
    assert.equal(parseReviewVerdict("- **Verdict:** FAIL\nDetails"), "fail");
    assert.equal(parseReviewVerdict("## Review\n\nVerdict: FAIL\n- Bug"), "fail");
    assert.equal(parseReviewVerdict("Verdict: REJECTED"), "fail");

    assert.equal(parseReviewVerdict("PASS"), "pass");
    assert.equal(parseReviewVerdict("**PASS**\nLooks good."), "pass");
    assert.equal(parseReviewVerdict("Verdict: APPROVED"), "pass");
    assert.equal(parseReviewVerdict("## Review\n\n**Verdict:** PASS"), "pass");

    assert.equal(parseReviewVerdict("LGTM"), "unknown");
    assert.equal(parseReviewVerdict("## Review\nFixed failure earlier."), "unknown");
    assert.equal(parseReviewVerdict(null), "unknown");
    assert.equal(parseReviewVerdict(""), "unknown");
  });

  it("trips stalled breaker after 2 crashes or 2 unchanged-diff FAILs, resets on diff change, and caps item fix loops at 4 passes", () => {
    const t1 = NodeId.make("node:split-1");
    const t2 = NodeId.make("node:split-2");
    const t3 = NodeId.make("node:split-3");
    const t4 = NodeId.make("node:split-4");

    const crashAttempts: ReadonlyArray<ReviewDelegationAttemptRecord> = [
      {
        outcome: "crashed",
        timestampMs: 1_000,
        taskId: t1,
        failureDetail: "Crash A",
      },
      {
        outcome: "crashed",
        timestampMs: 2_000,
        taskId: t2,
        failureDetail: "Crash B",
      },
    ];
    const crashedStreak = evaluateReviewDelegationRetryStreak(crashAttempts);
    assert.equal(crashedStreak.stalledAttempts, 2);
    assert.equal(crashedStreak.trippedReason, "stalled");

    const unchangedDiffAttempts: ReadonlyArray<ReviewDelegationAttemptRecord> = [
      {
        outcome: "completed_fail",
        timestampMs: 1_000,
        taskId: t1,
        diffFingerprint: "diff-A",
        failureDetail: "FAIL A1",
      },
      {
        outcome: "completed_fail",
        timestampMs: 2_000,
        taskId: t2,
        diffFingerprint: "diff-A",
        failureDetail: "FAIL A2",
      },
    ];
    const stalledSameDiff = evaluateReviewDelegationRetryStreak(unchangedDiffAttempts, {
      currentDiffFingerprint: "diff-A",
      checklistItemId: "item-1",
    });
    assert.equal(stalledSameDiff.stalledAttempts, 2);
    assert.equal(stalledSameDiff.trippedReason, "stalled");

    const resetNewDiff = evaluateReviewDelegationRetryStreak(unchangedDiffAttempts, {
      currentDiffFingerprint: "diff-B",
      checklistItemId: "item-1",
    });
    assert.equal(resetNewDiff.stalledAttempts, 0);
    assert.equal(resetNewDiff.completedPasses, 2);
    assert.isNull(resetNewDiff.trippedReason);

    const fourPassesChangingDiffs: ReadonlyArray<ReviewDelegationAttemptRecord> = [
      {
        outcome: "completed_fail",
        timestampMs: 1_000,
        taskId: t1,
        diffFingerprint: "diff-A",
        failureDetail: "FAIL 1",
      },
      {
        outcome: "completed_fail",
        timestampMs: 2_000,
        taskId: t2,
        diffFingerprint: "diff-B",
        failureDetail: "FAIL 2",
      },
      {
        outcome: "cancelled",
        timestampMs: 2_500,
        taskId: t3,
      },
      {
        outcome: "completed_fail",
        timestampMs: 3_000,
        taskId: t3,
        diffFingerprint: "diff-C",
        failureDetail: "FAIL 3",
      },
      {
        outcome: "completed_fail",
        timestampMs: 4_000,
        taskId: t4,
        diffFingerprint: "diff-D",
        failureDetail: "FAIL 4",
      },
    ];
    const fourPassStreak = evaluateReviewDelegationRetryStreak(fourPassesChangingDiffs, {
      currentDiffFingerprint: "diff-E",
      checklistItemId: "item-1",
      maxPasses: 4,
    });
    assert.equal(fourPassStreak.stalledAttempts, 0);
    assert.equal(fourPassStreak.completedPasses, 4);
    assert.equal(fourPassStreak.trippedReason, "max_passes");
    const fourPassMsg = formatReviewDelegationRetryCapMessage(fourPassStreak, {
      checklistItemId: "item-1",
      maxPasses: 4,
    });
    assert.include(fourPassMsg, "4");
    assert.match(fourPassMsg, /escalate to the user/i);
    assert.include(fourPassMsg, "FAIL 4");
  });

  it("keeps crashed streaks disjoint from unchangedDiffStalled and never trips stalled on undefined diffFingerprint", () => {
    const t1 = NodeId.make("node:remote-1");
    const t2 = NodeId.make("node:remote-2");
    const t3 = NodeId.make("node:remote-3");
    const t4 = NodeId.make("node:remote-4");

    // Remote/non-git reviews have diffFingerprint: undefined; 2 and 3 FAILs must not trip stalled.
    const remoteTwoFails: ReadonlyArray<ReviewDelegationAttemptRecord> = [
      { outcome: "completed_fail", timestampMs: 1_000, taskId: t1, failureDetail: "Remote FAIL 1" },
      { outcome: "completed_fail", timestampMs: 2_000, taskId: t2, failureDetail: "Remote FAIL 2" },
    ];
    const afterTwoRemote = evaluateReviewDelegationRetryStreak(remoteTwoFails, {
      currentDiffFingerprint: undefined,
      checklistItemId: "item-remote",
    });
    assert.equal(afterTwoRemote.stalledAttempts, 0);
    assert.equal(afterTwoRemote.completedPasses, 2);
    assert.isNull(afterTwoRemote.trippedReason);

    const remoteThreeFails: ReadonlyArray<ReviewDelegationAttemptRecord> = [
      ...remoteTwoFails,
      { outcome: "completed_fail", timestampMs: 3_000, taskId: t3, failureDetail: "Remote FAIL 3" },
    ];
    const afterThreeRemote = evaluateReviewDelegationRetryStreak(remoteThreeFails, {
      currentDiffFingerprint: undefined,
      checklistItemId: "item-remote",
    });
    assert.equal(afterThreeRemote.stalledAttempts, 0);
    assert.equal(afterThreeRemote.completedPasses, 3);
    assert.isNull(afterThreeRemote.trippedReason);

    const remoteFourFails: ReadonlyArray<ReviewDelegationAttemptRecord> = [
      ...remoteThreeFails,
      { outcome: "completed_fail", timestampMs: 4_000, taskId: t4, failureDetail: "Remote FAIL 4" },
    ];
    const afterFourRemote = evaluateReviewDelegationRetryStreak(remoteFourFails, {
      currentDiffFingerprint: undefined,
      checklistItemId: "item-remote",
    });
    assert.equal(afterFourRemote.stalledAttempts, 0);
    assert.equal(afterFourRemote.completedPasses, 4);
    assert.isNull(afterFourRemote.trippedReason);

    // A single crash followed by 1 completed_fail on the same diff must NOT sum to 2 stalled attempts.
    const crashThenFailSameDiff: ReadonlyArray<ReviewDelegationAttemptRecord> = [
      {
        outcome: "crashed",
        timestampMs: 1_000,
        taskId: t1,
        diffFingerprint: "diff-A",
        failureDetail: "Transient provider crash",
      },
      {
        outcome: "completed_fail",
        timestampMs: 2_000,
        taskId: t2,
        diffFingerprint: "diff-A",
        failureDetail: "FAIL A1",
      },
    ];
    const crashThenFail = evaluateReviewDelegationRetryStreak(crashThenFailSameDiff, {
      currentDiffFingerprint: "diff-A",
      checklistItemId: "item-disjoint",
    });
    assert.equal(crashThenFail.stalledAttempts, 1);
    assert.equal(crashThenFail.completedPasses, 1);
    assert.isNull(crashThenFail.trippedReason);

    // Crashes in between completed_fail attempts on the same diff do not reset unchanged-diff FAILs,
    // and the stalled failures report the 2 completed_fail attempts without mixing crash entries.
    const failCrashFailSameDiff: ReadonlyArray<ReviewDelegationAttemptRecord> = [
      {
        outcome: "completed_fail",
        timestampMs: 1_000,
        taskId: t1,
        diffFingerprint: "diff-A",
        failureDetail: "FAIL A1",
      },
      {
        outcome: "crashed",
        timestampMs: 2_000,
        taskId: t2,
        diffFingerprint: "diff-A",
        failureDetail: "Transient crash",
      },
      {
        outcome: "completed_fail",
        timestampMs: 3_000,
        taskId: t3,
        diffFingerprint: "diff-A",
        failureDetail: "FAIL A2",
      },
    ];
    const failCrashFail = evaluateReviewDelegationRetryStreak(failCrashFailSameDiff, {
      currentDiffFingerprint: "diff-A",
      checklistItemId: "item-disjoint",
    });
    assert.equal(failCrashFail.stalledAttempts, 2);
    assert.equal(failCrashFail.completedPasses, 2);
    assert.equal(failCrashFail.trippedReason, "stalled");
    assert.equal(failCrashFail.failures.length, 2);
    assert.isTrue(failCrashFail.failures.every((entry) => entry.outcome === "completed_fail"));

    // Two completed_fail attempts on diff-A followed by undefined currentDiffFingerprint must not trip stalled.
    const undefinedCurrent = evaluateReviewDelegationRetryStreak(
      [
        { outcome: "completed_fail", timestampMs: 1_000, taskId: t1, diffFingerprint: "diff-A" },
        { outcome: "completed_fail", timestampMs: 2_000, taskId: t2, diffFingerprint: "diff-A" },
      ],
      { currentDiffFingerprint: undefined, checklistItemId: "item-disjoint" },
    );
    assert.equal(undefinedCurrent.stalledAttempts, 0);
    assert.isNull(undefinedCurrent.trippedReason);
  });
});
