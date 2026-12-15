import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2UsageLimitAlternate,
  type ServerProvider,
} from "@egresscode/contracts";
import * as AcpRegistryRuntimeCoordinator from "@egresscode/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import type { UsageLimitBreakerEntry } from "@egresscode/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { STANDING_CHILD_PREAMBLE } from "../mcp/delegatedTaskModes.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { usageLimitBreakerFor } from "./subagentUsageLimitFallback.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  limitRecoveryCommand,
  recoveryRole,
  resolveSubagentUsageLimitFallback,
  usageLimitChoiceCommand,
} from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            }),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (
  failedAgoMs: number,
  resetAgoMs: number,
  overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate> = {},
): ProjectionStore.ProjectionLimitRecoveryCandidate => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  return {
    id: ThreadId.make("thread:limited"),
    projectId: ProjectId.make("project:limited"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
    ...overrides,
  };
};

// Persisted launch text from before the standing child preamble changed.
const historicalReviewOpening =
  "Before editing, call ec_lesson_read for the root named in the task, or the thread workspace when none is named. Read that root's AGENTS.md. Read the `.agents/skills/<name>/SKILL.md` whose description matches the task. Follow them. After a user correction, a failed approach, or a review finding that would recur, call ec_lesson_add on that root. A clean success writes no lesson. Before a cargo build, release.js, mini-release, or stage-deploy, call ec_build_hint on that folder with the files the build reads or writes. When clear is false, report the hint links to the user and wait. Do not build.\n\nBrief: [review]\nCheck the changes.";

const sampleAlternate: OrchestrationV2UsageLimitAlternate = {
  selection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-4-6",
  },
  label: "Claude · Sonnet 4.6",
  description: "Switch to Claude Sonnet 4.6",
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });

  it("does not block arming or resuming when only a usage_limit_choice card is pending", () => {
    const choicePending = {
      id: RuntimeRequestId.make("req:choice"),
      kind: "usage_limit_choice" as const,
      createdAt: DateTime.makeUnsafe(nowMs - 60_000),
      blocking: false,
      userOnly: true,
    };
    const futureThread = failedThread(5 * 60_000, -HOUR_MS, {
      pendingRuntimeRequest: choicePending,
    });
    assert.equal(limitRecoveryCommand(futureThread, true, nowMs)?.type, "thread.metadata.update");

    const resetThread = failedThread(2 * HOUR_MS, 1000, {
      pendingRuntimeRequest: choicePending,
      limitRecovery: {
        runId: RunId.make("run:limited"),
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 1000)),
        autoResume: true,
        snooze: false,
        requestId: CommandId.make("arm:1"),
      },
    });
    assert.equal(limitRecoveryCommand(resetThread, true, nowMs)?.type, "message.dispatch");

    const userInputPending = {
      ...choicePending,
      kind: "user_input" as const,
      blocking: true,
    };
    assert.isNull(
      limitRecoveryCommand(
        failedThread(5 * 60_000, -HOUR_MS, { pendingRuntimeRequest: userInputPending }),
        true,
        nowMs,
      ),
    );
  });
});

describe("usageLimitChoiceCommand", () => {
  it("offers a model or a future reset for an unarmed usage-limit failure", () => {
    const fresh = failedThread(5 * 60_000, -HOUR_MS);
    const offer = usageLimitChoiceCommand(fresh, [sampleAlternate], nowMs);
    assert.isNotNull(offer);
    assert.equal(offer?.type, "thread.usage-limit-choice.offer");
    assert.equal(offer?.runId, fresh.latestRunId);
    assert.equal(offer?.resetAt, fresh.usageLimitResetAt);
    assert.deepEqual(offer?.alternates, [sampleAlternate]);

    assert.deepEqual(usageLimitChoiceCommand(fresh, [], nowMs)?.alternates, []);
    for (const usageLimitResetAt of [
      null,
      "not-a-date",
      DateTime.formatIso(DateTime.makeUnsafe(nowMs - 1)),
    ]) {
      const noReset = { ...fresh, usageLimitResetAt };
      assert.isNull(usageLimitChoiceCommand(noReset, [], nowMs));
      assert.deepInclude(usageLimitChoiceCommand(noReset, [sampleAlternate], nowMs), {
        resetAt: null,
        alternates: [sampleAlternate],
      });
    }
    assert.isNull(
      usageLimitChoiceCommand(failedThread(2 * HOUR_MS, 1000), [sampleAlternate], nowMs)?.resetAt,
    );
    assert.isNull(
      usageLimitChoiceCommand(
        failedThread(5 * 60_000, -HOUR_MS, {
          limitRecovery: {
            runId: fresh.latestRunId!,
            resetAt: fresh.usageLimitResetAt!,
            autoResume: true,
          },
        }),
        [sampleAlternate],
        nowMs,
      ),
    );
    assert.isNull(
      usageLimitChoiceCommand(
        failedThread(5 * 60_000, -HOUR_MS, { settledOverride: "settled" }),
        [sampleAlternate],
        nowMs,
      ),
    );
    assert.isNull(
      usageLimitChoiceCommand(
        failedThread(5 * 60_000, -HOUR_MS, {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req:choice"),
            kind: "usage_limit_choice",
            createdAt: DateTime.makeUnsafe(nowMs),
            blocking: false,
            userOnly: true,
          },
        }),
        [sampleAlternate],
        nowMs,
      ),
    );
  });
});

it("resolves the team lead and delegated roles before matching provider and model", () => {
  const thread = failedThread(5 * 60_000, -HOUR_MS);
  const roles = [
    { id: "orchestrator", label: "Orchestrator" },
    { id: "coder", label: "Coder", fallbackModelSelection: sampleAlternate.selection },
    { id: "reviewer", label: "Reviewer", fallbackModelSelection: sampleAlternate.selection },
    { id: "inspector", label: "Inspector" },
  ];
  const assignments = {
    orchestrator: thread.modelSelection,
    coder: thread.modelSelection,
    reviewer: thread.modelSelection,
    inspector: thread.modelSelection,
  };
  assert.equal(
    recoveryRole(
      {
        ...thread,
        firstUserPrompt: "You are leading an agent team.",
      },
      roles,
      assignments,
    )?.id,
    "orchestrator",
  );
  const child = { ...thread, delegatedTaskId: NodeId.make("node:recovery-task") };
  assert.equal(
    recoveryRole(
      {
        ...child,
        firstUserPrompt: "Act as the implementation sub-agent for this task.\n\nFix it.",
      },
      roles,
      assignments,
    )?.id,
    "coder",
  );
  assert.equal(
    recoveryRole(
      {
        ...child,
        firstUserPrompt: "[[egresscode:leaf-inspector:v1]]\n\nInspect it.",
      },
      roles,
      assignments,
    )?.id,
    "inspector",
  );
  assert.equal(
    recoveryRole(child, roles, assignments, "Act as the coder sub-agent for this task.\n\nFix it.")
      ?.id,
    "coder",
  );
  assert.equal(
    recoveryRole(
      {
        ...child,
        firstUserPrompt: `${STANDING_CHILD_PREAMBLE}\n\nTeam Reviewer — inspect the diff.`,
      },
      roles,
      assignments,
    )?.id,
    "reviewer",
  );
  assert.equal(
    recoveryRole(
      {
        ...child,
        firstUserPrompt: `${STANDING_CHILD_PREAMBLE}\n\nBrief: [Coder]\nImplement the change.`,
      },
      roles,
      assignments,
    )?.id,
    "coder",
  );
  assert.equal(
    recoveryRole(
      {
        ...child,
        title: "Team Reviewer",
        firstUserPrompt: `${STANDING_CHILD_PREAMBLE}\n\nInspect the diff.`,
      },
      roles,
      assignments,
    )?.id,
    "reviewer",
  );
  assert.equal(
    recoveryRole(
      {
        ...child,
        title: "Reviewer",
        firstUserPrompt: `${STANDING_CHILD_PREAMBLE}\n\nInspect the diff.`,
      },
      roles,
      assignments,
    )?.id,
    "reviewer",
  );
  for (const proseCase of [
    {
      firstUserPrompt: `${STANDING_CHILD_PREAMBLE}\n\nFix the regression Reviewer reported in Orchestrator.ts.`,
    },
    {
      firstUserPrompt: `${STANDING_CHILD_PREAMBLE}\n\nAddress Team Reviewer findings.`,
    },
    {
      firstUserPrompt: `${STANDING_CHILD_PREAMBLE}\n\nImplement what Planner proposed in ec_scratchpad.`,
    },
    {
      title: "Fix Reviewer crash",
      firstUserPrompt: `${STANDING_CHILD_PREAMBLE}\n\nInvestigate the stack trace.`,
    },
  ]) {
    assert.isUndefined(
      recoveryRole(
        { ...child, ...proseCase },
        [...roles, { id: "planner", label: "Planner" }],
        assignments,
      ),
    );
    assert.equal(
      recoveryRole({ ...child, ...proseCase }, [...roles, { id: "planner", label: "Planner" }], {
        orchestrator: thread.modelSelection,
        coder: thread.modelSelection,
        reviewer: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
        },
        planner: sampleAlternate.selection,
      })?.id,
      "coder",
    );
  }
  assert.isUndefined(recoveryRole(child, roles, assignments));
  assert.equal(recoveryRole(child, roles, { coder: thread.modelSelection })?.id, "coder");
});

describe("resolveSubagentUsageLimitFallback", () => {
  const fallbackProvider: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T11:55:00.000Z",
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Sonnet 4.6",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };

  it("returns the role fallback once and stops after the fallback selection already ran", () => {
    const at = DateTime.makeUnsafe(nowMs);
    const taskId = NodeId.make("node:delegated-task");
    const runId = RunId.make("run:blocked");
    const rootNodeId = NodeId.make("node:child-root");
    const primarySelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    };
    const fallbackSelection = {
      instanceId: fallbackProvider.instanceId,
      model: "claude-sonnet-4-6",
    };
    const blockedRun = {
      id: runId,
      threadId: ThreadId.make("thread:child"),
      userMessageId: MessageId.make("message:child-1"),
      ordinal: PositiveInt.make(1),
      providerInstanceId: primarySelection.instanceId,
      providerThreadId: ProviderThreadId.make("provider-thread:child"),
      modelSelection: primarySelection,
      status: "failed" as const,
      activeAttemptId: RunAttemptId.make("attempt:1"),
      rootNodeId,
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      checkpointId: null,
      contextHandoffId: null,
    };
    const baseInput = {
      childThread: {
        projectId: ProjectId.make("project:limited"),
        lineage: {
          parentThreadId: ThreadId.make("thread:parent"),
          relationshipToParent: "subagent" as const,
          rootThreadId: ThreadId.make("thread:parent"),
        },
        forkedFrom: {
          type: "node" as const,
          threadId: ThreadId.make("thread:parent"),
          nodeId: taskId,
        },
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        agentRoles: [{ id: "coder", label: "Coder", fallbackModelSelection: fallbackSelection }],
        agentRoleAssignments: { coder: primarySelection },
        title: "Team Coder",
      },
      blockedRun,
      taskRuns: [blockedRun],
      turnItems: [
        {
          id: TurnItemId.make("item:error"),
          threadId: blockedRun.threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: blockedRun.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: PositiveInt.make(1),
          status: "failed" as const,
          title: "Usage limit",
          startedAt: at,
          completedAt: at,
          updatedAt: at,
          type: "error" as const,
          failure: {
            class: "usage_limit" as const,
            message: "Codex usage limit reached.",
            code: null,
            retryable: null,
            resetAt: null,
          },
        },
      ],
      runtimeRequests: [],
      firstUserPrompt: "Act as the implementation sub-agent for this task.\n\nFix it.",
      parentTask: {
        id: taskId,
        origin: "app_owned" as const,
        result: null,
        prompt: "Fix it.",
      },
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [fallbackProvider],
      nowMs,
    };

    const reviewerSelection = { ...fallbackSelection, model: "review-fallback" };
    const complianceSelection = { ...fallbackSelection, model: "compliance-fallback" };
    const assignedInput = {
      ...baseInput,
      firstUserPrompt: "Act as the review sub-agent for this task.",
      childThread: {
        ...baseInput.childThread,
        agentRoles: [
          { id: "general", label: "General", fallbackModelSelection: fallbackSelection },
          { id: "reviewer", label: "Reviewer", fallbackModelSelection: reviewerSelection },
          { id: "review", label: "Compliance Review", fallbackModelSelection: complianceSelection },
        ],
      },
      parentTask: {
        ...baseInput.parentTask,
        assignedRole: "general" as const,
        prompt: "Act as the review sub-agent for this task.",
      },
    };
    assert.deepEqual(
      resolveSubagentUsageLimitFallback(assignedInput)?.selection,
      fallbackSelection,
    );
    assert.isNull(
      resolveSubagentUsageLimitFallback({
        ...assignedInput,
        childThread: {
          ...assignedInput.childThread,
          agentRoles: assignedInput.childThread.agentRoles.slice(1),
        },
      }),
    );
    assert.deepEqual(
      resolveSubagentUsageLimitFallback({
        ...assignedInput,
        firstUserPrompt: "Check the changes.",
        parentTask: {
          ...assignedInput.parentTask,
          prompt: "Check the changes.",
          assignedRole: "review",
        },
      })?.selection,
      reviewerSelection,
    );
    const historical = resolveSubagentUsageLimitFallback({
      ...assignedInput,
      firstUserPrompt: "Continue.",
      parentTask: { ...baseInput.parentTask, prompt: assignedInput.firstUserPrompt },
    });
    assert.equal(historical?.role.id, "review");
    assert.deepEqual(historical?.selection, complianceSelection);
    const historicalInput = {
      ...assignedInput,
      childThread: {
        ...assignedInput.childThread,
        title: "Check the changes",
        agentRoleAssignments: { review: primarySelection, reviewer: primarySelection },
      },
      firstUserPrompt: historicalReviewOpening,
      parentTask: baseInput.parentTask,
    };
    assert.deepEqual(
      resolveSubagentUsageLimitFallback(historicalInput)?.selection,
      complianceSelection,
    );
    assert.deepEqual(
      resolveSubagentUsageLimitFallback({
        ...historicalInput,
        parentTask: { ...historicalInput.parentTask, assignedRole: "review" },
      })?.selection,
      reviewerSelection,
    );
    const eligible = resolveSubagentUsageLimitFallback(baseInput);
    assert.equal(eligible?.role.id, "coder");
    assert.deepEqual(eligible?.selection, fallbackSelection);

    assert.isNull(
      resolveSubagentUsageLimitFallback({
        ...baseInput,
        taskRuns: [
          blockedRun,
          { id: RunId.make("run:fallback"), modelSelection: fallbackSelection },
        ],
      }),
    );
    assert.isNull(
      resolveSubagentUsageLimitFallback({
        ...baseInput,
        parentTask: { ...baseInput.parentTask, cancelledRunId: runId },
      }),
    );
    assert.isNull(
      resolveSubagentUsageLimitFallback({
        ...baseInput,
        parentTask: { ...baseInput.parentTask, result: "Already settled" },
      }),
    );
    assert.isNull(
      resolveSubagentUsageLimitFallback({
        ...baseInput,
        providers: [],
      }),
    );

    const selectionWithStaleOptions = {
      ...fallbackSelection,
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "thinking_level", value: "medium" },
      ],
    };
    const providerWithOptionDescriptors: ServerProvider = {
      ...fallbackProvider,
      models: [
        {
          slug: "claude-sonnet-4-6",
          name: "Sonnet 4.6",
          isCustom: false,
          isDefault: true,
          capabilities: {
            optionDescriptors: [
              {
                id: "thinking_level",
                label: "Thinking",
                type: "select",
                options: [{ id: "medium", label: "Medium" }],
              },
            ],
          },
        },
      ],
    };
    assert.deepEqual(
      resolveSubagentUsageLimitFallback({
        ...baseInput,
        childThread: {
          ...baseInput.childThread,
          agentRoles: [
            { id: "coder", label: "Coder", fallbackModelSelection: selectionWithStaleOptions },
          ],
        },
        providers: [providerWithOptionDescriptors],
      })?.selection,
      {
        ...fallbackSelection,
        options: [{ id: "thinking_level", value: "medium" }],
      },
    );
    assert.deepEqual(
      resolveSubagentUsageLimitFallback({
        ...baseInput,
        childThread: {
          ...baseInput.childThread,
          agentRoles: [
            {
              id: "coder",
              label: "Coder",
              fallbackModelSelection: {
                ...fallbackSelection,
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            },
          ],
        },
        providers: [providerWithOptionDescriptors],
      })?.selection,
      fallbackSelection,
    );
    assert.deepEqual(
      resolveSubagentUsageLimitFallback({
        ...baseInput,
        childThread: {
          ...baseInput.childThread,
          agentRoles: [
            { id: "coder", label: "Coder", fallbackModelSelection: selectionWithStaleOptions },
          ],
        },
        providers: [fallbackProvider],
      })?.selection,
      selectionWithStaleOptions,
    );
  });

  it("defers cross-provider failover with a short-burst backoff for transient or <=60s reset windows", () => {
    const runId = RunId.make("run:short-burst");
    const taskId = NodeId.make("node:short-burst");
    const rootNodeId = NodeId.make("node:short-burst-root");
    const at = DateTime.makeUnsafe(nowMs);
    const primarySelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
    };
    const sameProviderSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-astra",
    };
    const fallbackSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-6",
    };
    const codexProvider: ServerProvider = {
      instanceId: primarySelection.instanceId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-19T11:55:00.000Z",
      models: [
        {
          slug: "gpt-6.2-sol",
          name: "GPT 6.2 Sol",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
        {
          slug: "gpt-6.2-astra",
          name: "GPT 6.2 Astra",
          isCustom: false,
          isDefault: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const claudeProvider: ServerProvider = {
      instanceId: fallbackSelection.instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-19T11:55:00.000Z",
      models: [
        {
          slug: "claude-sonnet-4-6",
          name: "Sonnet 4.6",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const blockedRun = {
      id: runId,
      threadId: ThreadId.make("thread:child-short-burst"),
      userMessageId: MessageId.make("msg:short-burst"),
      ordinal: PositiveInt.make(1),
      providerInstanceId: primarySelection.instanceId,
      providerThreadId: ProviderThreadId.make("provider-thread:child-short-burst"),
      modelSelection: primarySelection,
      status: "failed" as const,
      activeAttemptId: RunAttemptId.make("attempt:short-burst"),
      rootNodeId,
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      checkpointId: null,
      contextHandoffId: null,
    };
    const makeInput = (
      failure: {
        readonly message: string;
        readonly code: string | null;
        readonly retryable: boolean | null;
        readonly resetAt: string | null;
      },
      options?: {
        readonly nowMs?: number;
        readonly fallback?: typeof fallbackSelection;
      },
    ) => ({
      childThread: {
        projectId: ProjectId.make("project:1"),
        lineage: {
          parentThreadId: ThreadId.make("thread:parent"),
          relationshipToParent: "subagent" as const,
          rootThreadId: ThreadId.make("thread:parent"),
        },
        forkedFrom: {
          type: "node" as const,
          threadId: ThreadId.make("thread:parent"),
          nodeId: taskId,
        },
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        agentRoles: [
          {
            id: "coder",
            label: "Coder",
            fallbackModelSelection: options?.fallback ?? fallbackSelection,
          },
        ],
        agentRoleAssignments: { coder: primarySelection },
        title: "Team Coder",
      },
      blockedRun,
      taskRuns: [blockedRun],
      turnItems: [
        {
          id: TurnItemId.make("item:short-burst-error"),
          threadId: blockedRun.threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: blockedRun.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: PositiveInt.make(1),
          status: "failed" as const,
          title: "Rate limit",
          startedAt: at,
          completedAt: at,
          updatedAt: at,
          type: "error" as const,
          failure: {
            class: "usage_limit" as const,
            ...failure,
          },
        },
      ],
      runtimeRequests: [],
      firstUserPrompt: "Act as the implementation sub-agent for this task.\n\nFix it.",
      parentTask: {
        id: taskId,
        origin: "app_owned" as const,
        result: null,
        prompt: "Fix it.",
      },
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [codexProvider, claudeProvider],
      nowMs: options?.nowMs ?? nowMs,
    });

    // <= 60s reset window defers cross-provider failover until resetAt.
    const within45s = resolveSubagentUsageLimitFallback(
      makeInput({
        message: "Rate limit exceeded.",
        code: "429",
        retryable: true,
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 45_000)),
      }),
    ) as { readonly backoffUntilMs?: number } | null;
    assert.equal(within45s?.backoffUntilMs, nowMs + 45_000);

    const within60s = resolveSubagentUsageLimitFallback(
      makeInput({
        message: "Codex usage limit reached.",
        code: null,
        retryable: null,
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 60_000)),
      }),
    ) as { readonly backoffUntilMs?: number } | null;
    assert.equal(within60s?.backoffUntilMs, nowMs + 60_000);

    // > 60s reset window fails over immediately.
    const over60s = resolveSubagentUsageLimitFallback(
      makeInput({
        message: "Codex usage limit reached.",
        code: null,
        retryable: null,
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 61_000)),
      }),
    ) as { readonly backoffUntilMs?: number } | null;
    assert.isUndefined(over60s?.backoffUntilMs);

    // Transient retryable rate limit without resetAt backs off 45s.
    const transientNoReset = resolveSubagentUsageLimitFallback(
      makeInput({
        message: "HTTP 429 too many requests; rate limit exceeded.",
        code: "429",
        retryable: true,
        resetAt: null,
      }),
    ) as { readonly backoffUntilMs?: number } | null;
    assert.equal(transientNoReset?.backoffUntilMs, nowMs + 45_000);

    // Once backoff elapses, failover proceeds immediately.
    const afterBackoff = resolveSubagentUsageLimitFallback(
      makeInput(
        {
          message: "HTTP 429 too many requests; rate limit exceeded.",
          code: "429",
          retryable: true,
          resetAt: null,
        },
        { nowMs: nowMs + 45_000 },
      ),
    ) as { readonly backoffUntilMs?: number } | null;
    assert.isDefined(afterBackoff);
    assert.isUndefined(afterBackoff?.backoffUntilMs);

    // Same-provider fallback does not wait for cross-provider backoff.
    const sameProvider = resolveSubagentUsageLimitFallback(
      makeInput(
        {
          message: "HTTP 429 rate limit exceeded.",
          code: "429",
          retryable: true,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 45_000)),
        },
        { fallback: sameProviderSelection },
      ),
    ) as { readonly backoffUntilMs?: number } | null;
    assert.isDefined(sameProvider);
    assert.isUndefined(sameProvider?.backoffUntilMs);
  });
});

describe("UsageLimitRecoveryWorker choice sweep", () => {
  const alternateProvider: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T11:55:00.000Z",
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Sonnet 4.6",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };

  it.effect.each([
    {
      assignedRole: "general",
      customReview: true,
      expectedModel: "general-fallback",
      readError: false,
    },
    {
      assignedRole: "review",
      customReview: true,
      expectedModel: "claude-configured-fallback",
      readError: false,
    },
    {
      assignedRole: undefined,
      customReview: true,
      expectedModel: "compliance-fallback",
      readError: false,
    },
    {
      assignedRole: undefined,
      customReview: false,
      expectedModel: "claude-configured-fallback",
      readError: false,
    },
    {
      assignedRole: "review",
      customReview: true,
      expectedModel: "claude-configured-fallback",
      readError: true,
    },
  ] as const)(
    "offers $expectedModel for $assignedRole with custom review $customReview and first parent read error $readError, then parks",
    ({ assignedRole, customReview, expectedModel, readError }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        type Offer = Extract<
          OrchestrationV2ServerCommand,
          { type: "thread.usage-limit-choice.offer" }
        >;
        const dispatched = yield* Ref.make<ReadonlyArray<Offer>>([]);
        const sweeps = yield* Ref.make(0);
        const fallbackModelSelection = {
          instanceId: alternateProvider.instanceId,
          model: "claude-configured-fallback",
        };
        const parentId = ThreadId.make("parent");
        const taskId = NodeId.make("assigned-general");
        const generalSelection = { ...fallbackModelSelection, model: "general-fallback" };
        const limitedSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
        const delegated = failedThread(5 * 60_000, -HOUR_MS, {
          id: ThreadId.make("assigned-child"),
          usageLimitResetAt: null,
          delegatedTaskId: taskId,
          parentThreadId: parentId,
          firstUserPrompt: historicalReviewOpening,
          title: "Check the changes",
          agentRoleAssignments: {
            general: limitedSelection,
            reviewer: limitedSelection,
            review: limitedSelection,
          },
          agentRoles: [
            { id: "general", label: "General", fallbackModelSelection: generalSelection },
            { id: "reviewer", label: "Reviewer", fallbackModelSelection },
            ...(customReview
              ? [
                  {
                    id: "review",
                    label: "Compliance Review",
                    fallbackModelSelection: {
                      ...fallbackModelSelection,
                      model: "compliance-fallback",
                    },
                  },
                ]
              : []),
          ],
        });
        const parent = idleThreadProjection(liveThreadShell(parentId));
        const candidate = failedThread(5 * 60_000, -HOUR_MS, {
          usageLimitResetAt: null,
          firstUserPrompt: "You are leading an agent team.",
          agentRoles: [{ id: "orchestrator", label: "Orchestrator", fallbackModelSelection }],
        });
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () =>
                  Ref.updateAndGet(sweeps, (count) => count + 1).pipe(
                    Effect.map((count) => {
                      if (count === 1) return [delegated, candidate];
                      return readError && count === 2 ? [delegated] : [];
                    }),
                  ),
                getThreadRecords: () =>
                  Effect.gen(function* () {
                    if (readError && (yield* Ref.get(sweeps)) === 1) {
                      return yield* new ProjectionStore.ProjectionStoreReadError({
                        threadId: parentId,
                        cause: new Error("Invalid persisted subagent record"),
                      });
                    }
                    return {
                      ...parent,
                      subagents: [
                        {
                          id: taskId,
                          threadId: parentId,
                          childThreadId: delegated.id,
                          assignedRole,
                          prompt: "Brief: [general]\nCheck the changes.",
                          title: null,
                          result: null,
                          model: null,
                          status: "running",
                          origin: "app_owned",
                          createdBy: "agent",
                          driver: alternateProvider.driver,
                          providerInstanceId: delegated.modelSelection.instanceId,
                          providerThreadId: null,
                          nativeTaskRef: null,
                          parentNodeId: taskId,
                          runId: null,
                          updatedAt: delegated.updatedAt,
                          startedAt: null,
                          completedAt: null,
                        },
                      ],
                    };
                  }),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) => {
                  assert(command.type === "thread.usage-limit-choice.offer");
                  return Ref.update(dispatched, (list) => [...list, command]).pipe(
                    Effect.as({ sequence: 1, replayed: false } as never),
                  );
                },
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
                failoverSubagentUsageLimit: () => Effect.succeed(null),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([alternateProvider]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  autoResumeLimitedThreads: false,
                  snoozeLimitedThreads: false,
                }),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("0 seconds");
          const firstSweep = yield* Ref.get(dispatched);
          assert.deepEqual(
            firstSweep.map((command) => command.threadId),
            readError ? [candidate.id] : [delegated.id, candidate.id],
          );
          yield* TestClock.adjust("30 seconds");
          const sent = yield* Ref.get(dispatched);
          assert.equal(sent.length, 2);
          const delegatedOffer = sent.find((command) => command.threadId === delegated.id);
          assert(delegatedOffer?.type === "thread.usage-limit-choice.offer");
          assert.deepEqual(delegatedOffer.alternates[0]?.selection, {
            ...fallbackModelSelection,
            model: expectedModel,
          });
          const offer = sent.find((command) => command.threadId === candidate.id);
          assert(offer?.type === "thread.usage-limit-choice.offer");
          assert.isNull(offer.resetAt);
          assert.deepEqual(offer.alternates[0]?.selection, fallbackModelSelection);
          assert.equal(yield* Ref.get(sweeps), readError ? 3 : 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("disarms a stale usage-limit continuation and parks its sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const attempts = yield* Ref.make(0);
      const disarmed = yield* Ref.make(false);
      const initial = failedThread(HOUR_MS, 60_000);
      const limitRecovery = {
        runId: initial.latestRunId!,
        resetAt: initial.usageLimitResetAt!,
        autoResume: true,
      };
      const candidate = { ...initial, limitRecovery };
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () =>
                Ref.get(disarmed).pipe(Effect.map((done) => (done ? [] : [candidate]))),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Ref.update(attempts, (count) => count + 1).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new Orchestrator.OrchestratorDispatchError({
                        commandId: command.commandId,
                        commandType: command.type,
                        staleReason: "provider_changed",
                      }),
                    ),
                  ),
                ),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
              disarmStaleLimitRecovery: (threadId, expected) =>
                Effect.sync(() => {
                  assert.equal(threadId, candidate.id);
                  assert.deepEqual(expected, limitRecovery);
                }).pipe(Effect.andThen(Ref.set(disarmed, true))),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("30 seconds");
        assert.isTrue(yield* Ref.get(disarmed));
        assert.equal(yield* Ref.get(attempts), 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "offers alternates alongside auto-arming and stops sweeping when an offer replays",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const armed = yield* Ref.make<ReadonlyArray<string>>([]);
        const sweeps = yield* Ref.make(0);
        const candidate = failedThread(5 * 60_000, -HOUR_MS);
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () =>
                  Ref.updateAndGet(sweeps, (count) => count + 1).pipe(
                    Effect.map((count) =>
                      count === 1
                        ? [candidate]
                        : [
                            {
                              ...candidate,
                              limitRecovery: {
                                runId: candidate.latestRunId!,
                                resetAt: candidate.usageLimitResetAt!,
                                autoResume: true,
                                snooze: false,
                                requestId: CommandId.make("arm:1"),
                              },
                            },
                          ],
                    ),
                  ),
                getLimitRecoveryWakeAt: () => Effect.succeed(nowMs + HOUR_MS),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Ref.update(dispatched, (list) => [...list, command]).pipe(
                    Effect.as({ sequence: 1, replayed: true } as never),
                  ),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
                autoArmLimitRecovery: (input) =>
                  Ref.update(armed, (list) => [...list, input.commandId]).pipe(Effect.asVoid),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([alternateProvider]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  autoResumeLimitedThreads: true,
                  snoozeLimitedThreads: false,
                }),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("5 seconds");
          yield* TestClock.adjust("30 seconds");
          const sent = yield* Ref.get(dispatched);
          assert.equal(sent.length, 1);
          assert.equal(sent[0]?.type, "thread.usage-limit-choice.offer");
          assert.equal((yield* Ref.get(armed)).length, 1);
          assert.equal(yield* Ref.get(sweeps), 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "delegates subagent usage-limit failover to the orchestrator without offering a user-only choice card",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const failovers = yield* Ref.make<ReadonlyArray<string>>([]);
        const sweeps = yield* Ref.make(0);
        const candidate = failedThread(5 * 60_000, -HOUR_MS, {
          delegatedTaskId: NodeId.make("node:delegated-task"),
          parentThreadId: ThreadId.make("thread:parent"),
        });
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () =>
                  Ref.updateAndGet(sweeps, (count) => count + 1).pipe(
                    Effect.map((count) => (count === 1 ? [candidate] : [])),
                  ),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Ref.update(dispatched, (list) => [...list, command]).pipe(
                    Effect.as({ sequence: 1, replayed: false } as never),
                  ),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
                failoverSubagentUsageLimit: (threadId, runId) =>
                  Ref.update(failovers, (list) => [...list, `${threadId}:${runId}`]).pipe(
                    Effect.as({}),
                  ),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([alternateProvider]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  autoResumeLimitedThreads: true,
                  snoozeLimitedThreads: false,
                }),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("5 seconds");
          yield* TestClock.adjust("30 seconds");
          assert.deepEqual(yield* Ref.get(failovers), [`${candidate.id}:${candidate.latestRunId}`]);
          assert.deepEqual(yield* Ref.get(dispatched), []);
          assert.equal(yield* Ref.get(sweeps), 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "propagates Devin usage-limit trips into an attached AcpRegistryRuntimeCoordinator and clears after resetAt",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const devinId = ProviderInstanceId.make("acpRegistry_devin");
        const resetAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 10 * 60_000));
        const candidate = failedThread(60_000, -10 * 60_000, {
          modelSelection: {
            instanceId: devinId,
            model: "swe-2-high",
          },
          usageLimitResetAt: resetAt,
        });
        const providerRegistryLayer = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        });
        const coordinatorLayer = AcpRegistryRuntimeCoordinator.layer;
        const bridgeLayer = Layer.effectDiscard(
          Effect.gen(function* () {
            const providers = yield* ProviderRegistry.ProviderRegistry;
            const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
            yield* coordinator.attachUsageLimitBreaker(usageLimitBreakerFor(providers));
          }),
        );
        const deps = Layer.mergeAll(
          Scheduler.layer,
          coordinatorLayer,
          providerRegistryLayer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.succeed([candidate]),
            getLimitRecoveryWakeAt: () => Effect.succeed(null),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
            autoArmLimitRecovery: () => Effect.void,
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              autoResumeLimitedThreads: false,
              snoozeLimitedThreads: false,
            }),
            streamChanges: Stream.never,
          }),
        );
        const layer = Layer.mergeAll(UsageLimitRecoveryWorker.layer, bridgeLayer).pipe(
          Layer.provideMerge(deps),
        );

        yield* Effect.gen(function* () {
          const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
          const updates = yield* Queue.unbounded<ReadonlyArray<UsageLimitBreakerEntry>>();
          const watcher = yield* coordinator
            .watchUsageLimits(devinId, (failures) =>
              Queue.offer(updates, failures).pipe(Effect.asVoid),
            )
            .pipe(Effect.forkChild);

          const limited = yield* Queue.take(updates);
          assert.deepEqual(
            limited.map((entry) => [entry.instanceId, entry.scopeKey, entry.resetAt]),
            [[devinId, "model:swe-2-high", resetAt]],
          );

          yield* TestClock.adjust("10 minutes");
          const recovered = yield* Queue.take(updates);
          assert.deepEqual(recovered, []);
          yield* Fiber.interrupt(watcher);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "parks sweeps until deferredUntilMs when subagent failover backs off on a short-burst rate limit",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const failovers = yield* Ref.make<ReadonlyArray<string>>([]);
        const sweeps = yield* Ref.make(0);
        const backoffUntilMs = nowMs + 45_000;
        const candidate = failedThread(0, -45_000, {
          delegatedTaskId: NodeId.make("node:delegated-short-burst"),
          parentThreadId: ThreadId.make("thread:parent"),
        });
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () =>
                  Effect.gen(function* () {
                    yield* Ref.update(sweeps, (count) => count + 1);
                    const now = DateTime.toEpochMillis(yield* DateTime.now);
                    return now < backoffUntilMs + 5_000 ? [candidate] : [];
                  }),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Ref.update(dispatched, (list) => [...list, command]).pipe(
                    Effect.as({ sequence: 1, replayed: false } as never),
                  ),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
                failoverSubagentUsageLimit: (threadId, runId) =>
                  Effect.gen(function* () {
                    yield* Ref.update(failovers, (list) => [...list, `${threadId}:${runId}`]);
                    const currentMs = DateTime.toEpochMillis(yield* DateTime.now);
                    if (currentMs < backoffUntilMs) {
                      return { deferredUntilMs: backoffUntilMs } as { readonly replayed?: true };
                    }
                    return {};
                  }),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([alternateProvider]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  autoResumeLimitedThreads: true,
                  snoozeLimitedThreads: false,
                }),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          // Initial tick triggers the first failover attempt which returns deferredUntilMs.
          yield* TestClock.adjust("5 seconds");
          // Subsequent ticks before 45s must stay parked via DueHint (no extra SQL sweeps).
          yield* TestClock.adjust("30 seconds");
          assert.equal((yield* Ref.get(failovers)).length, 1);
          assert.equal(yield* Ref.get(sweeps), 1);
          assert.deepEqual(yield* Ref.get(dispatched), []);

          // Once the 45s backoff elapses, DueHint wakes the sweep and completes failover.
          yield* TestClock.adjust("15 seconds");
          assert.equal((yield* Ref.get(failovers)).length, 2);
          assert.deepEqual(yield* Ref.get(dispatched), []);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "re-parks sweeps until the updated deferredUntilMs when subagent failover re-defers",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const failovers = yield* Ref.make<ReadonlyArray<number>>([]);
        const sweeps = yield* Ref.make(0);
        const firstBackoffUntilMs = nowMs + 20_000;
        const secondBackoffUntilMs = nowMs + 45_000;
        const candidate = failedThread(0, -45_000, {
          delegatedTaskId: NodeId.make("node:delegated-redefer"),
          parentThreadId: ThreadId.make("thread:parent"),
        });
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () =>
                  Effect.gen(function* () {
                    yield* Ref.update(sweeps, (count) => count + 1);
                    const now = DateTime.toEpochMillis(yield* DateTime.now);
                    return now < secondBackoffUntilMs + 5_000 ? [candidate] : [];
                  }),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
                failoverSubagentUsageLimit: () =>
                  Effect.gen(function* () {
                    const currentMs = DateTime.toEpochMillis(yield* DateTime.now);
                    yield* Ref.update(failovers, (list) => [...list, currentMs - nowMs]);
                    if (currentMs < firstBackoffUntilMs) {
                      return { deferredUntilMs: firstBackoffUntilMs };
                    }
                    if (currentMs < secondBackoffUntilMs) {
                      return { deferredUntilMs: secondBackoffUntilMs };
                    }
                    return {};
                  }),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([alternateProvider]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  autoResumeLimitedThreads: true,
                  snoozeLimitedThreads: false,
                }),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("5 seconds");
          yield* TestClock.adjust("10 seconds");
          assert.equal((yield* Ref.get(failovers)).length, 1);
          assert.equal(yield* Ref.get(sweeps), 1);

          // At 20s, DueHint wakes, failover re-defers to 45s, and sweeps re-park through 40s.
          yield* TestClock.adjust("5 seconds");
          yield* TestClock.adjust("20 seconds");
          assert.equal((yield* Ref.get(failovers)).length, 2);
          assert.equal(yield* Ref.get(sweeps), 2);

          // At 45s, DueHint wakes again and failover completes.
          yield* TestClock.adjust("5 seconds");
          assert.equal((yield* Ref.get(failovers)).length, 3);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "offers reset-only recovery and preserves opted-in same-account resume for OpenAI while excluding cross-provider alternates and unrecoverable failures",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const openAiNamedId = ProviderInstanceId.make("openai-billed");
        const openAiOtherId = ProviderInstanceId.make("openai-other");
        const openAiProvider = {
          ...alternateProvider,
          instanceId: openAiNamedId,
          driver: ProviderDriverKind.make("openai"),
          provider: ProviderDriverKind.make("openai"),
          models: [
            {
              slug: "gpt-6.2-sol",
              name: "GPT-6.2 Sol",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
          ],
        };
        const openAiOtherProvider = {
          ...openAiProvider,
          instanceId: openAiOtherId,
        };
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const codexCandidate = failedThread(60_000, -10_000);
        const openAiFutureReset = failedThread(60_000, -10_000, {
          id: ThreadId.make("thread:openai-limited"),
          modelSelection: { instanceId: openAiNamedId, model: "gpt-6.2-sol" },
        });
        // Previously opted in to wait until reset, and the reset window has elapsed.
        const optedInResetAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 5_000));
        const openAiOptedInReady = failedThread(20_000, 5_000, {
          id: ThreadId.make("thread:openai-opted-in"),
          modelSelection: { instanceId: openAiNamedId, model: "gpt-6.2-sol" },
          limitRecovery: {
            runId: RunId.make("run:limited"),
            resetAt: optedInResetAt,
            autoResume: true,
            snooze: false,
          },
        });
        // No reset timestamp (e.g. $0 balance / insufficient quota): no offer, no retry.
        const openAiNoReset = failedThread(60_000, -10_000, {
          id: ThreadId.make("thread:openai-no-reset"),
          modelSelection: { instanceId: openAiNamedId, model: "gpt-6.2-sol" },
          usageLimitResetAt: null,
        });
        // Ambiguous / non-usage_limit failure: no implicit retry or offer.
        const openAiAmbiguous = failedThread(60_000, -10_000, {
          id: ThreadId.make("thread:openai-ambiguous"),
          modelSelection: { instanceId: openAiNamedId, model: "gpt-6.2-sol" },
          lastErrorClass: "provider_error",
        });
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () =>
                  Effect.succeed([
                    codexCandidate,
                    openAiFutureReset,
                    openAiOptedInReady,
                    openAiNoReset,
                    openAiAmbiguous,
                  ]),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Ref.update(dispatched, (list) => [...list, command]).pipe(
                    Effect.as({ sequence: 1, replayed: false } as never),
                  ),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  openAiProvider,
                  openAiOtherProvider,
                  alternateProvider,
                ]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  autoResumeLimitedThreads: false,
                  snoozeLimitedThreads: false,
                  fallbackModelSelection: { instanceId: openAiNamedId, model: "gpt-6.2-sol" },
                  providerInstances: {
                    ...DEFAULT_SERVER_SETTINGS.providerInstances,
                    [openAiNamedId]: {
                      driver: ProviderDriverKind.make("openai"),
                      enabled: true,
                    },
                    [openAiOtherId]: {
                      driver: ProviderDriverKind.make("openai"),
                      enabled: true,
                    },
                  },
                }),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("5 seconds");
          const commands = yield* Ref.get(dispatched);
          // Future-reset OpenAI thread receives a reset-only choice offer with zero alternates.
          const openAiOffer = commands.find(
            (command) =>
              command.type === "thread.usage-limit-choice.offer" &&
              command.threadId === ThreadId.make("thread:openai-limited"),
          );
          assert.isDefined(openAiOffer);
          if (openAiOffer?.type === "thread.usage-limit-choice.offer") {
            assert.equal(openAiOffer.resetAt, openAiFutureReset.usageLimitResetAt);
            assert.deepEqual(openAiOffer.alternates, []);
          }
          // Previously opted-in OpenAI thread resumes on the same account/model after reset.
          const optedInResume = commands.find(
            (command) =>
              command.type === "message.dispatch" &&
              command.threadId === ThreadId.make("thread:openai-opted-in"),
          );
          assert.isDefined(optedInResume);
          // No-reset ($0 / quota) and ambiguous failures receive no offer or retry.
          assert.deepEqual(
            commands.filter(
              (command) =>
                "threadId" in command &&
                (command.threadId === ThreadId.make("thread:openai-no-reset") ||
                  command.threadId === ThreadId.make("thread:openai-ambiguous")),
            ),
            [],
          );
          // Neither Codex nor OpenAI is ever offered an OpenAI alternate.
          const offeredOpenAiAlternates = commands.flatMap((command) =>
            command.type === "thread.usage-limit-choice.offer"
              ? command.alternates.filter(
                  (alt) =>
                    alt.selection.instanceId === openAiNamedId ||
                    alt.selection.instanceId === openAiOtherId,
                )
              : [],
          );
          assert.deepEqual(offeredOpenAiAlternates, []);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "preserves auto-resume arming and reset-only offer for a named OpenAI thread when its runtime snapshot is missing while excluding alternates",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const openAiNamedId = ProviderInstanceId.make("openai-missing-snap");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const armed = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
        const openAiCandidate = failedThread(60_000, -10_000, {
          id: ThreadId.make("thread:openai-missing-snap"),
          modelSelection: { instanceId: openAiNamedId, model: "gpt-6.2-sol" },
        });
        const codexCandidate = failedThread(60_000, -10_000, {
          id: ThreadId.make("thread:codex-with-openai-fallback"),
        });
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () => Effect.succeed([openAiCandidate, codexCandidate]),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Ref.update(dispatched, (list) => [...list, command]).pipe(
                    Effect.as({ sequence: 1, replayed: false } as never),
                  ),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
                autoArmLimitRecovery: (input) =>
                  Ref.update(armed, (ids) => [...ids, input.threadId]),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                // Snapshot for openai-missing-snap is absent; claudeAgent alternate is ready.
                getProviders: Effect.succeed([alternateProvider]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  autoResumeLimitedThreads: true,
                  snoozeLimitedThreads: false,
                  fallbackModelSelection: { instanceId: openAiNamedId, model: "gpt-6.2-sol" },
                  providerInstances: {
                    ...DEFAULT_SERVER_SETTINGS.providerInstances,
                    [openAiNamedId]: {
                      driver: ProviderDriverKind.make("openai"),
                      enabled: false,
                    },
                  },
                }),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("5 seconds");
          const commands = yield* Ref.get(dispatched);
          const openAiOffer = commands.find(
            (command) =>
              command.type === "thread.usage-limit-choice.offer" &&
              command.threadId === ThreadId.make("thread:openai-missing-snap"),
          );
          assert.isDefined(openAiOffer);
          if (openAiOffer?.type === "thread.usage-limit-choice.offer") {
            assert.equal(openAiOffer.resetAt, openAiCandidate.usageLimitResetAt);
            assert.deepEqual(openAiOffer.alternates, []);
          }
          assert.include(yield* Ref.get(armed), ThreadId.make("thread:openai-missing-snap"));
          const codexOffer = commands.find(
            (command) =>
              command.type === "thread.usage-limit-choice.offer" &&
              command.threadId === ThreadId.make("thread:codex-with-openai-fallback"),
          );
          assert.isDefined(codexOffer);
          if (codexOffer?.type === "thread.usage-limit-choice.offer") {
            assert.deepEqual(
              codexOffer.alternates.map((alt) => alt.selection.instanceId),
              [alternateProvider.instanceId],
            );
          }
        }).pipe(Effect.provide(layer));
      }),
  );
});
