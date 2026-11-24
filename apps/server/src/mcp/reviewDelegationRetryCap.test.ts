import { assert, describe, it } from "@effect/vitest";
import { NodeId } from "@egresscode/contracts";

import {
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  STANDING_CHILD_PREAMBLE,
  formatHandoffContext,
} from "./delegatedTaskModes.ts";
import {
  MAX_CONSECUTIVE_FAILED_REVIEW_DELEGATIONS,
  evaluateReviewDelegationRetryStreak,
  formatReviewDelegationRetryCapMessage,
  isReviewOrAuditDelegation,
  type ReviewDelegationAttemptRecord,
  type ReviewDelegationClassificationSubagent,
} from "./reviewDelegationRetryCap.ts";

describe("reviewDelegationRetryCap", () => {
  it("exports the expected consecutive failure cap", () => {
    assert.equal(MAX_CONSECUTIVE_FAILED_REVIEW_DELEGATIONS, 2);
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
        kind: "projected",
        outcome: "failed",
        timestampMs: 1_000,
        projectionIndex: 0,
        taskId: t1,
        failureDetail: "Old failure before completion",
      },
      {
        kind: "projected",
        outcome: "completed",
        timestampMs: 1_000,
        projectionIndex: 1,
        taskId: t2,
      },
      {
        kind: "projected",
        outcome: "failed",
        timestampMs: 1_000,
        sequence: 1,
        taskId: t3,
        title: "Reviewer pass 3",
        failureDetail: "Child provider timed out after 30s",
      },
      {
        kind: "projected",
        outcome: "cancelled",
        timestampMs: 1_000,
        sequence: 2,
        taskId: t4,
      },
      {
        kind: "pre_dispatch",
        outcome: "failed",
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
        kind: "projected",
        taskId: t3,
        title: "Reviewer pass 3",
        detail: "Child provider timed out after 30s",
      },
      {
        kind: "pre_dispatch",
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
});
