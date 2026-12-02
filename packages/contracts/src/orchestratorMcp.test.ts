import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  ORCHESTRATOR_MCP_DEFAULT_WAIT_TIMEOUT_MS,
  ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpTaskStatusInput,
  OrchestratorMcpThreadDetail,
  OrchestratorMcpThreadRun,
  OrchestratorMcpThreadWaitResult,
} from "./index.ts";

const decodeDelegateTaskInput = Schema.decodeSync(OrchestratorMcpDelegateTaskInput);
const decodeUnknownDelegateTaskInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
const decodeDelegateTaskResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
const decodeThreadDetail = Schema.decodeUnknownSync(OrchestratorMcpThreadDetail);
const decodeThreadRun = Schema.decodeUnknownSync(OrchestratorMcpThreadRun);
const decodeThreadWaitResult = Schema.decodeUnknownSync(OrchestratorMcpThreadWaitResult);

describe("orchestrator MCP contracts", () => {
  it("decodes task status requests with or without a transcript preference", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpTaskStatusInput);
    const request = { taskId: "node-task-1" };
    expect(decode(request)).toEqual(request);
    for (const includeFullTranscript of [true, false]) {
      const input = { ...request, includeFullTranscript };
      expect(decode(input)).toEqual(input);
    }
  });

  it("decodes cross-provider delegated task requests and durable results", () => {
    expect(ORCHESTRATOR_MCP_DEFAULT_WAIT_TIMEOUT_MS).toBe(120_000);
    expect(ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS).toBe(300_000);

    const request = decodeDelegateTaskInput({
      task: "Inspect the workspace and report the result.",
      target: {
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
      },
      role: "inspector",
      mode: "wait",
      timeoutMs: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS,
      clientRequestId: "delegate-1",
      runtimeMode: "inherit",
      interactionMode: "inherit",
    });
    const result = decodeDelegateTaskResult({
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      childRunId: "run-child-1",
      childNodeId: "node-task-1",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: "Workspace inspected.",
      resultContextTransferId: "context-transfer-result-1",
      latestTerminalRunId: "run-child-1",
      latestTerminalStatus: "completed",
      latestTerminalSummary: "Workspace inspected.",
      latestTerminalResultContextTransferId: "context-transfer-result-1",
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    });

    expect(request.target?.providerInstanceId).toBe("claudeAgent");
    expect(request.timeoutMs).toBe(300_000);
    expect(decodeUnknownDelegateTaskInput({ task: "Plan the work.", role: "planner" }).role).toBe(
      "planner",
    );
    expect(() =>
      decodeUnknownDelegateTaskInput({
        task: "Inspect the workspace and report the result.",
        mode: "wait",
        timeoutMs: Number.POSITIVE_INFINITY,
      }),
    ).toThrow();
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Workspace inspected.");
    expect(result.pendingApproval).toBeNull();
    const pendingApproval = {
      requestId: "request-approval-1",
      kind: "command",
      runId: "run-child-1",
    };
    expect(
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, input: { command: "private command" } },
      }).pendingApproval,
    ).toEqual(pendingApproval);
    expect(() =>
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, kind: "user_input" },
      }),
    ).toThrow();
  });

  it("decodes checklist links and completion receipts on delegated tasks", () => {
    const receipt = {
      id: "receipt-1",
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      checklistItemId: "p3-1",
      baseSha: "ac4e9c85",
      headSha: "dc0fa803",
      root: "/repo",
      files: ["packages/contracts/src/review.ts"],
      additions: 40,
      deletions: 2,
      status: "passed",
      checks: [
        { source: "typecheck", exitCode: 0, errorCount: 0, warningCount: 0 },
        { source: "test", exitCode: 0, durationMs: 900, errorCount: 0, warningCount: 0 },
      ],
      completedAt: "2026-12-01T00:00:00.000Z",
    } as const;
    const request = decodeUnknownDelegateTaskInput({
      task: "Implement the contracts.",
      checklistItemId: "p3-1",
    });
    expect(request.checklistItemId).toBe("p3-1");
    expect(() =>
      decodeUnknownDelegateTaskInput({ task: "x", checklistItemId: "a".repeat(65) }),
    ).toThrow();

    const result = decodeDelegateTaskResult({
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      childRunId: "run-child-1",
      childNodeId: "node-task-1",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: "Done.",
      resultContextTransferId: "context-transfer-result-1",
      latestTerminalRunId: "run-child-1",
      latestTerminalStatus: "completed",
      latestTerminalSummary: "Done.",
      latestTerminalResultContextTransferId: "context-transfer-result-1",
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
      baseSha: "ac4e9c85",
      receipt,
    });
    expect(result.baseSha).toBe("ac4e9c85");
    expect(result.receipt?.files).toEqual(["packages/contracts/src/review.ts"]);

    // Results from older environments omit both fields entirely.
    const { baseSha: _b, receipt: _r, ...legacy } = result;
    const decodedLegacy = decodeDelegateTaskResult(legacy);
    expect(decodedLegacy.baseSha).toBeUndefined();
    expect(decodedLegacy.receipt).toBeUndefined();
  });

  it("decodes delegated scratchpad recording and validates its bounds", () => {
    const task = "Review the changes.";
    const recordToScratchpad = { heading: "h".repeat(160), author: "a".repeat(64) };
    expect(decodeUnknownDelegateTaskInput({ task, recordToScratchpad })).toMatchObject({
      recordToScratchpad,
    });
    expect(
      decodeUnknownDelegateTaskInput({ task, recordToScratchpad: { heading: "Review" } }),
    ).toMatchObject({ recordToScratchpad: { heading: "Review" } });
    for (const invalid of [
      { heading: "" },
      { heading: "h".repeat(161) },
      { heading: "Review", author: "" },
      { heading: "Review", author: "a".repeat(65) },
    ]) {
      expect(() => decodeUnknownDelegateTaskInput({ task, recordToScratchpad: invalid })).toThrow();
    }
  });

  it("decodes one to eight sibling task ids, including long encoded ids", () => {
    const task = "Continue the implementation.";
    const encodedId =
      "node:delegated-task:command%3Amcp%3A66873745-c667-4010-8ffb-749bc2421e4d%3Adelegate-task%3Aphase-a-inspector-workspace-survey%3Acontracts-and-prompts-1";
    const handoffTaskIds = [
      encodedId,
      ...Array.from({ length: 7 }, (_, index) => `node-task-${index}`),
    ];
    expect(decodeUnknownDelegateTaskInput({ task, handoffTaskIds })).toMatchObject({
      handoffTaskIds,
    });
    for (const invalid of [[], [""], [...handoffTaskIds, "node-task-extra"]]) {
      expect(() => decodeUnknownDelegateTaskInput({ task, handoffTaskIds: invalid })).toThrow();
    }
  });

  it("decodes a running-task next written by another version", () => {
    const next = "Completion wakes this thread, so end your turn. Do not wait on it or poll it.";
    expect(
      decodeThreadWaitResult({
        threadId: "thread-child-1",
        runId: "run-child-1",
        status: "running",
        timedOut: true,
        next,
      }).next,
    ).toBe(next);
  });

  it("decodes optional nullable telemetry fields on delegate task results, thread details, and runs", () => {
    const usage = {
      inputTokens: 1200,
      cachedInputTokens: 300,
      outputTokens: 450,
      reasoningTokens: 80,
    };
    const baseTaskResult = {
      taskId: "node-task-telemetry",
      childThreadId: "thread-child-telemetry",
      childRunId: "run-child-telemetry",
      childNodeId: "node-task-telemetry",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: "Done.",
      resultContextTransferId: null,
      latestTerminalRunId: "run-child-telemetry",
      latestTerminalStatus: "completed",
      latestTerminalSummary: null,
      latestTerminalResultContextTransferId: null,
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    };
    const decodedTask = decodeDelegateTaskResult({
      ...baseTaskResult,
      durationMs: 4200,
      activeDurationMs: 3100,
      usage,
    });
    expect(decodedTask.durationMs).toBe(4200);
    expect(decodedTask.activeDurationMs).toBe(3100);
    expect(decodedTask.usage).toEqual(usage);

    const decodedTaskNulls = decodeDelegateTaskResult({
      ...baseTaskResult,
      durationMs: null,
      activeDurationMs: null,
      usage: null,
    });
    expect(decodedTaskNulls.durationMs).toBeNull();
    expect(decodedTaskNulls.activeDurationMs).toBeNull();
    expect(decodedTaskNulls.usage).toBeNull();

    const decodedTaskLegacy = decodeDelegateTaskResult(baseTaskResult);
    expect(decodedTaskLegacy.durationMs).toBeUndefined();
    expect(decodedTaskLegacy.activeDurationMs).toBeUndefined();
    expect(decodedTaskLegacy.usage).toBeUndefined();

    expect(() => decodeDelegateTaskResult({ ...baseTaskResult, durationMs: -1 })).toThrow();
    expect(() =>
      decodeDelegateTaskResult({
        ...baseTaskResult,
        usage: { ...usage, reasoningTokens: -5 },
      }),
    ).toThrow();

    const baseThreadDetail = {
      threadId: "thread-telemetry-1",
      projectId: "project-1",
      title: "Telemetry Thread",
      createdBy: "user",
      creationSource: "web",
      status: "completed",
      latestRunId: "run-1",
      activeRunId: null,
      providerInstanceId: "codex",
      model: "gpt-5.4",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      titleRegeneration: null,
      branch: null,
      worktreePath: null,
      parentThreadId: null,
      relationshipToParent: null,
      runCount: 1,
      itemCount: 2,
      pendingRequestCount: 0,
      archived: false,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      createdAt: "2026-11-23T00:00:00.000Z",
      updatedAt: "2026-11-23T00:00:05.000Z",
    };
    const decodedDetail = decodeThreadDetail({
      ...baseThreadDetail,
      durationMs: 5000,
      activeDurationMs: 4000,
      usage,
    });
    expect(decodedDetail.durationMs).toBe(5000);
    expect(decodedDetail.activeDurationMs).toBe(4000);
    expect(decodedDetail.usage).toEqual(usage);
    expect(decodeThreadDetail(baseThreadDetail).usage).toBeUndefined();

    const baseRun = {
      runId: "run-1",
      ordinal: 1,
      status: "completed",
      providerInstanceId: "codex",
      model: "gpt-5.4",
      requestedAt: "2026-11-23T00:00:00.000Z",
      startedAt: "2026-11-23T00:00:01.000Z",
      completedAt: "2026-11-23T00:00:05.000Z",
    };
    const decodedRun = decodeThreadRun({
      ...baseRun,
      durationMs: 4000,
      activeDurationMs: 3200,
      usage,
    });
    expect(decodedRun.durationMs).toBe(4000);
    expect(decodedRun.activeDurationMs).toBe(3200);
    expect(decodedRun.usage).toEqual(usage);
    expect(decodeThreadRun(baseRun).durationMs).toBeUndefined();
  });
});
