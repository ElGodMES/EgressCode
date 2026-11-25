import {
  TurnItemId,
  NodeId,
  MessageId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderSessionId,
  ProviderDriverKind,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RunStatus,
  type OrchestrationV2RuntimeRequest,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { createModelCapabilities, createModelSelection } from "@egresscode/shared/model";
import { usageLimitBlockedRun } from "@egresscode/shared/orchestrationV2ThreadError";
import { describe, expect, it } from "vite-plus/test";

import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import {
  canResumeThread,
  deriveReportedModelSelection,
  deriveLatestThreadRun,
  deriveProviderSubagentStatus,
  deriveProviderExtensionStatuses,
  deriveResumableRunId,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveThreadRuntime,
  deriveTurnActorsByRunId,
  formatModelSelectionEffort,
  formatTurnActorTooltip,
  isBackgroundWorkStopPending,
  presentPendingBackgroundWork,
  presentProviderGoal,
  presentRunStop,
  threadRuntimeHasInterruptibleRun,
  turnActorsEqual,
  turnActorsMapEqual,
  type TurnActorProvider,
} from "./threadExecution.ts";

const now = DateTime.makeUnsafe("2026-07-28T10:00:00.000Z");

function request(
  id: string,
  status: OrchestrationV2RuntimeRequest["status"],
): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(id),
    nodeId: NodeId.make(`node-${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status,
    responseCapability: { type: "not_resumable", reason: "Session ended." },
    createdAt: now,
    resolvedAt: status === "pending" ? null : now,
  };
}

function run(id: string, ordinal: number, status: OrchestrationV2RunStatus) {
  return {
    id: RunId.make(id),
    threadId: v2Projection.thread.id,
    ordinal,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: status === "queued" ? null : now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

describe("thread execution presentation", () => {
  it("shows extension statuses only from the selected provider's current live session", () => {
    const instanceId = v2Projection.thread.modelSelection.instanceId;
    const providerThreadId = ProviderThreadId.make("native-status-thread");
    const sessionId = ProviderSessionId.make("native-status-session");
    const statuses = [{ key: "watch", text: "Watching" }];
    const projection = {
      thread: { ...v2Projection.thread, activeProviderThreadId: providerThreadId },
      providerThreads: [
        { id: providerThreadId, providerSessionId: sessionId, providerInstanceId: instanceId },
      ],
      providerSessions: [
        {
          id: sessionId,
          providerInstanceId: instanceId,
          status: "ready" as const,
          extensionStatuses: statuses,
        },
      ],
    };
    expect(deriveProviderExtensionStatuses(projection)).toEqual(statuses);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [
          ...projection.providerSessions,
          {
            ...projection.providerSessions[0]!,
            id: ProviderSessionId.make("unrelated"),
            extensionStatuses: [{ key: "wrong", text: "Wrong session" }],
          },
        ],
      }),
    ).toEqual(statuses);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [{ ...projection.providerSessions[0]!, status: "stopped" }],
      }),
    ).toEqual([]);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [{ ...projection.providerSessions[0]!, status: "error" }],
      }),
    ).toEqual(statuses);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [
          { ...projection.providerSessions[0]!, status: "error", extensionStatuses: [] },
        ],
      }),
    ).toEqual([]);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [{ ...projection.providerSessions[0]!, extensionStatuses: undefined }],
      }),
    ).toEqual([]);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        thread: {
          ...projection.thread,
          modelSelection: { instanceId: ProviderInstanceId.make("other"), model: "default" },
        },
      }),
    ).toEqual([]);
    expect(deriveProviderExtensionStatuses(null)).toEqual([]);
  });

  it("derives the current root failure without inheriting errors from children or previous runs", () => {
    const failed = { ...run("limited", 1, "failed"), rootNodeId: NodeId.make("root") };
    const item = {
      id: TurnItemId.make("limit-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "usage_limit" as const,
        message: "Plan limit reached",
        code: "usageLimitExceeded",
        retryable: null,
      },
    };
    const projection = { ...v2Projection, runs: [failed], turnItems: [item] };
    expect(deriveThreadRuntime(projection)).toMatchObject({
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
      lastErrorSource: "limit-error@2026-07-28T10:00:00.000Z",
    });
    // A retried run fails again through the same item, so only its failure time tells it apart.
    const later = DateTime.makeUnsafe("2026-07-28T10:05:00.000Z");
    const source = (input: Partial<Parameters<typeof deriveThreadRuntime>[0]>) =>
      deriveThreadRuntime({ ...projection, ...input })?.lastErrorSource;
    expect(source({ turnItems: [{ ...item, completedAt: later, updatedAt: later }] })).toBe(
      "limit-error@2026-07-28T10:05:00.000Z",
    );
    expect(source({ turnItems: [{ ...item, updatedAt: later }] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    const session = (lastError: string) => ({
      id: ProviderSessionId.make("failed-session"),
      driver: ProviderDriverKind.make("pi"),
      providerInstanceId: v2Projection.thread.providerInstanceId,
      status: "error" as const,
      cwd: "/repo",
      model: null,
      capabilities: {} as never,
      createdAt: now,
      updatedAt: later,
      lastError,
    });
    // A session that repeats the failure keeps its source, whatever the session's own updates.
    expect(source({ providerSessions: [session("Plan limit reached")] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    // Otherwise a session error belongs to the latest ended run, kept while a newer run starts.
    const ended = { ...failed, completedAt: now };
    const starting = [ended, run("next", 2, "starting")];
    expect(source({ runs: [ended], providerSessions: [session("Session failed")] })).toBe(
      "limited@2026-07-28T10:00:00.000Z",
    );
    expect(source({ runs: starting, providerSessions: [session("Session failed")] })).toBe(
      "limited@2026-07-28T10:00:00.000Z",
    );
    expect(source({ runs: starting, providerSessions: [session("Plan limit reached")] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(failed.id);
    expect(
      deriveThreadRuntime({
        ...projection,
        turnItems: [{ ...item, nodeId: NodeId.make("child") }],
      }),
    ).toMatchObject({ lastError: null, lastErrorClass: null });
    expect(
      deriveThreadRuntime({
        ...projection,
        runs: [{ ...failed, rootNodeId: NodeId.make("new-root") }],
      }),
    ).toMatchObject({ lastError: null, lastErrorClass: null });
    expect(
      deriveThreadRuntime({ ...projection, runs: [failed, run("new", 2, "running")] }),
    ).toMatchObject({ status: "running", lastError: null, lastErrorClass: null });
  });

  // regression: #15029 working timers no longer reset on every background wake
  it("counts a wake run's activity from the start of the work it continues", () => {
    const workStartedAt = DateTime.makeUnsafe("2026-07-28T09:20:00.000Z");
    const wake = { ...run("wake", 2, "running"), workStartedAt };
    expect(
      deriveThreadRuntime({ ...v2Projection, runs: [run("prompt", 1, "completed"), wake] })
        ?.activityStartedAt,
    ).toBe("2026-07-28T09:20:00.000Z");
    expect(
      deriveThreadRuntime({ ...v2Projection, runs: [run("prompt", 1, "running")] })
        ?.activityStartedAt,
    ).toBe("2026-07-28T10:00:00.000Z");
  });

  it("keeps a subscription limit visible while later messages stay queued", () => {
    const failed = {
      ...run("limited", 1, "failed"),
      rootNodeId: NodeId.make("root"),
      completedAt: now,
    };
    const queued = run("queued", 2, "queued");
    const item = {
      id: TurnItemId.make("limit-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "usage_limit" as const,
        message: "Plan limit reached",
        code: "usageLimitExceeded",
        retryable: null,
      },
    };
    const projection = { ...v2Projection, runs: [failed, queued], turnItems: [item] };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(failed.id);
    expect(deriveThreadActivityRun(projection)?.runId).toBe(failed.id);
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "failed",
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
    });
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(failed.id);
    const cancelledQueued = {
      ...run("cancelled-queued", 3, "cancelled"),
      startedAt: null,
      completedAt: now,
    };
    expect(
      usageLimitBlockedRun([failed, queued, cancelledQueued], projection.turnItems, null)?.id,
    ).toBe(failed.id);
    expect(
      deriveThreadRuntime({ ...projection, runs: [failed, queued, cancelledQueued] }),
    ).toMatchObject({ status: "failed", lastErrorClass: "usage_limit" });
    const providerError = {
      ...projection,
      turnItems: [{ ...item, failure: { ...item.failure, class: "provider_error" as const } }],
    };
    expect(deriveThreadRuntime(providerError)).toMatchObject({
      status: "queued",
      lastErrorClass: null,
    });
    expect(deriveResumableRunId(providerError, deriveThreadRuntime(providerError))).toBeNull();
  });

  it("keeps live activity attached to an executing run when a newer run is queued", () => {
    const runningRun = run("run-running", 1, "running");
    const queuedRun = run("run-queued", 2, "queued");
    const projection = { ...v2Projection, runs: [queuedRun, runningRun], updatedAt: now };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(queuedRun.id);
    expect(deriveThreadActivityRun(projection)).toMatchObject({
      runId: runningRun.id,
      status: "running",
    });

    const runtime = deriveThreadRuntime(projection);
    expect(runtime).toMatchObject({
      status: "running",
      activeRunId: runningRun.id,
    });
    expect(threadRuntimeHasInterruptibleRun(runtime)).toBe(true);
  });

  it("marks an open run whose provider turn already ended", () => {
    const attemptId = RunAttemptId.make("attempt-open");
    const openRun = { ...run("run-open", 1, "running"), activeAttemptId: attemptId };
    const providerTurn = (status: "running" | "failed") => ({
      id: ProviderTurnId.make("provider-turn-open"),
      providerThreadId: ProviderThreadId.make("provider-thread-open"),
      nodeId: NodeId.make("node-open"),
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status,
      startedAt: now,
      completedAt: status === "running" ? null : now,
    });
    const projection = (status: "running" | "failed") => ({
      ...v2Projection,
      runs: [openRun],
      providerTurns: [providerTurn(status)],
      updatedAt: now,
    });

    expect(deriveThreadActivityRun(projection("running"))?.turnEnded).toBeUndefined();
    expect(deriveThreadActivityRun(projection("failed"))).toMatchObject({
      status: "running",
      turnEnded: true,
    });
  });

  // The server marks a run running before the provider opens, which can take minutes.
  it("labels an open run whose provider has not started a turn", () => {
    const attemptId = RunAttemptId.make("attempt-starting");
    const openRun = { ...run("run-starting", 1, "running"), activeAttemptId: attemptId };
    const session = {
      id: ProviderSessionId.make("session-starting"),
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: openRun.providerInstanceId,
      status: "starting" as const,
      cwd: "/repo",
      model: null,
      // The label reads only the driver.
      capabilities: {} as never,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    const starting = { ...v2Projection, runs: [openRun], providerSessions: [session] };

    expect(deriveThreadActivityRun(starting)?.providerStartingLabel).toBe("Starting Claude");
    expect(
      deriveThreadActivityRun({ ...starting, providerSessions: [] })?.providerStartingLabel,
    ).toBe("Starting");
    expect(
      deriveThreadActivityRun({
        ...starting,
        providerTurns: [
          {
            id: ProviderTurnId.make("provider-turn-starting"),
            providerThreadId: ProviderThreadId.make("provider-thread-starting"),
            nodeId: NodeId.make("node-starting"),
            runAttemptId: attemptId,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        ],
      })?.providerStartingLabel,
    ).toBeUndefined();
  });

  it("presents a held queue as the stopped run instead of queued work", () => {
    const interrupted = { ...run("run-interrupted", 1, "interrupted"), completedAt: now };
    const held = { ...run("run-held", 2, "queued"), queueHeld: true };
    const projection = { ...v2Projection, runs: [interrupted, held], updatedAt: now };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(interrupted.id);
    expect(deriveThreadActivityRun(projection)?.runId).toBe(interrupted.id);
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "interrupted",
      activeRunId: null,
    });
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(interrupted.id);

    const resumed = { ...projection, runs: [interrupted, { ...held, queueHeld: false }] };
    expect(deriveThreadRuntime(resumed)).toMatchObject({ status: "queued" });

    const onlyHeld = {
      ...projection,
      runs: [held],
      thread: { ...projection.thread, activeProviderThreadId: null },
    };
    expect(deriveLatestThreadRun(onlyHeld)).toBeNull();
    expect(deriveThreadRuntime(onlyHeld)).toBeNull();
  });

  it.each([
    { name: "no requests", requests: [], runId: "run-stopped", held: false, expected: true },
    {
      name: "a pending request",
      requests: [request("approval", "pending")],
      runId: "run-stopped",
      held: false,
      expected: false,
    },
    {
      name: "only a resolved request",
      requests: [request("approval", "resolved")],
      runId: "run-stopped",
      held: false,
      expected: true,
    },
    {
      name: "a held queue behind a blocked continuation",
      requests: [request("approval", "pending")],
      runId: "run-stopped",
      held: true,
      expected: false,
    },
    {
      name: "a held queue with no run to continue",
      requests: [request("approval", "pending")],
      runId: null,
      held: true,
      expected: true,
    },
    { name: "nothing to resume", requests: [], runId: null, held: false, expected: false },
  ])("decides whether Resume can start with $name", ({ requests, runId, held, expected }) => {
    expect(
      canResumeThread(
        { runtimeRequests: requests },
        runId === null ? null : RunId.make(runId),
        held,
      ),
    ).toBe(expected);
  });

  it("does not expose a queued-only run as interruptible", () => {
    const queuedRun = run("run-queued", 1, "queued");
    const projection = { ...v2Projection, runs: [queuedRun], updatedAt: now };

    expect(deriveThreadActivityRun(projection)).toMatchObject({
      runId: queuedRun.id,
      status: "queued",
    });

    const runtime = deriveThreadRuntime(projection);
    expect(runtime).toMatchObject({
      status: "queued",
      activeRunId: null,
    });
    expect(threadRuntimeHasInterruptibleRun(runtime)).toBe(false);
  });
});

describe("presentRunStop", () => {
  const signal = (type: "run_interrupt_request" | "run_interrupt_result", runId: RunId) => ({
    id: TurnItemId.make(`${type}:${runId}`),
    threadId: v2Projection.thread.id,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: type === "run_interrupt_result" ? ("interrupted" as const) : ("completed" as const),
    title: "Interrupt",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type,
    message: "Stopped by user",
  });
  const running = run("run-stopping", 1, "running");
  const request = signal("run_interrupt_request", running.id);

  it.each([
    { name: "no Stop", runs: [running], turnItems: [], state: null },
    {
      name: "a Stop the agent is winding down",
      runs: [running],
      turnItems: [request],
      state: "stopping",
    },
    {
      name: "a Stop the provider never confirmed",
      runs: [running],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
    {
      name: "a Stop that ended the run",
      runs: [running],
      turnItems: [request, signal("run_interrupt_result", running.id)],
      state: null,
    },
    {
      name: "a settled run's background work still stopping",
      runs: [{ ...running, status: "completed" as const, completedAt: now }],
      turnItems: [request],
      state: null,
    },
    {
      name: "a settled run whose background work ignored Stop",
      runs: [{ ...running, status: "completed" as const, completedAt: now }],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
    {
      name: "a settled run whose background work ignored Stop, with a queued follow-up",
      runs: [
        { ...running, status: "completed" as const, completedAt: now },
        run("run-queued", 2, "queued"),
      ],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
  ])("presents $name", ({ runs, turnItems, state }) => {
    expect(presentRunStop({ runs, turnItems })?.state ?? null).toBe(state);
  });
});

describe("deriveRunlessWorkStartedAt", () => {
  const later = DateTime.makeUnsafe("2026-07-28T10:05:00.000Z");
  const rootTurn = (
    status: OrchestrationV2ExecutionNode["status"],
    startedAt = now,
  ): OrchestrationV2ExecutionNode => ({
    id: NodeId.make("child-root"),
    threadId: v2Projection.thread.id,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make("child-root"),
    kind: "root_turn",
    status,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt,
    completedAt: null,
  });

  const nativeChild = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      creationSource: "provider" as const,
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("parent"),
      },
    },
  };

  it("times a provider-native subagent from its runless root turn while it works", () => {
    const projection = {
      ...nativeChild,
      thread: {
        ...nativeChild.thread,
        activeProviderThreadId: ProviderThreadId.make("native-child"),
      },
      nodes: [rootTurn("running", later)],
    };
    expect(deriveRunlessWorkStartedAt(projection)).toBe("2026-07-28T10:05:00.000Z");
    expect(deriveThreadRuntime(projection)).toBeNull();
  });

  it("ignores root turns that belong to a run, and threads the provider does not run", () => {
    const owned = { ...rootTurn("running"), runId: RunId.make("run-1") };
    expect(deriveRunlessWorkStartedAt({ ...nativeChild, nodes: [owned] })).toBeNull();
    expect(
      deriveRunlessWorkStartedAt({ ...v2Projection, nodes: [rootTurn("running")] }),
    ).toBeNull();
  });
});

describe("deriveProviderSubagentStatus", () => {
  const root = {
    id: NodeId.make("child-root"),
    threadId: v2Projection.thread.id,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make("child-root"),
    kind: "root_turn" as const,
    status: "completed" as const,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: now,
  };
  const child = (creationSource: "provider" | "mcp") => ({
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      creationSource,
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("parent"),
      },
    },
    nodes: [root],
  });

  it("leaves EC delegated tasks and ordinary threads alone", () => {
    expect(deriveProviderSubagentStatus(child("mcp"))).toBeNull();
    expect(deriveProviderSubagentStatus({ ...v2Projection, nodes: [root] })).toBeNull();
  });
});

describe("provider-reported model selection", () => {
  const selected = v2Projection.thread.modelSelection;
  const reported = { ...selected, options: [{ id: "reasoningEffort", value: "default" }] };
  const providerThread = {
    id: ProviderThreadId.make("active"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: selected.instanceId,
    providerSessionId: ProviderSessionId.make("session"),
    appThreadId: v2Projection.thread.id,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle" as const,
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    nativeMetadata: { modelSelection: reported },
  };
  const projection = {
    ...v2Projection,
    thread: { ...v2Projection.thread, activeProviderThreadId: providerThread.id },
    providerThreads: [providerThread],
  };

  it("reads only the active provider thread's reported selection", () => {
    expect(deriveReportedModelSelection(projection)).toBe(reported);
    expect(
      deriveReportedModelSelection({
        ...projection,
        thread: { ...projection.thread, activeProviderThreadId: null },
      }),
    ).toBeNull();
    expect(
      deriveReportedModelSelection({
        ...projection,
        providerThreads: [
          { ...providerThread, providerInstanceId: ProviderInstanceId.make("other") },
        ],
      }),
    ).toBeNull();
  });
});

describe("formatModelSelectionEffort", () => {
  it("labels an old Ultracode effort by the effort it runs at", () => {
    const models = [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
            { id: "ultracode", label: "Ultracode", type: "boolean" },
          ],
        }),
      },
    ];
    const selection = createModelSelection(
      ProviderInstanceId.make("claudeAgent"),
      "claude-opus-5-5",
      [{ id: "effort", value: "ultracode" }],
    );

    expect(formatModelSelectionEffort(selection, models)).toBe("Extra High");
  });
});

describe("isBackgroundWorkStopPending", () => {
  const tasks = [{ taskId: "dev-server" }];
  const sent = { threadKey: "env:thread", taskIds: ["dev-server"], retryAt: null };
  const accepted = { ...sent, retryAt: 10_000 };

  it("stays pending after acceptance while a stopped task is still listed", () => {
    expect(isBackgroundWorkStopPending(sent, "env:thread", tasks, false)).toBe(true);
    expect(isBackgroundWorkStopPending(accepted, "env:thread", tasks, false)).toBe(true);
  });

  it("ends once the stopped tasks leave, even if new work starts", () => {
    expect(isBackgroundWorkStopPending(accepted, "env:thread", [], false)).toBe(false);
    expect(isBackgroundWorkStopPending(accepted, "env:thread", [{ taskId: "next" }], false)).toBe(
      false,
    );
  });

  it("allows retry at the deadline even if a stopped task remains", () => {
    const request = { ...accepted, retryAt: 10_000 };
    expect(isBackgroundWorkStopPending(request, "env:thread", tasks, false)).toBe(true);
    expect(isBackgroundWorkStopPending(request, "env:thread", tasks, true)).toBe(false);
  });

  it("only applies to the thread that sent the Stop", () => {
    expect(isBackgroundWorkStopPending(null, "env:thread", tasks, false)).toBe(false);
    expect(isBackgroundWorkStopPending(sent, "env:other", tasks, false)).toBe(false);
  });
});

describe("presentProviderGoal", () => {
  it("rolls token counts that round to 1000k over to 1m", () => {
    const usage = (tokensUsed: number) =>
      presentProviderGoal(
        { objective: "Ship the feature", status: "active", tokensUsed, tokenBudget: 2_000_000 },
        true,
      ).usage;
    expect(usage(999_499)).toBe("999k / 2m tokens");
    expect(usage(999_500)).toBe("1m / 2m tokens");
    expect(usage(999_999)).toBe("1m / 2m tokens");
    expect(usage(1_000_000)).toBe("1m / 2m tokens");
    expect(
      presentProviderGoal(
        {
          objective: "Ship the feature",
          status: "paused",
          tokensUsed: 999_500,
          tokenBudget: 999_500,
        },
        false,
      ).usage,
    ).toBe("1m / 1m tokens");
  });
});

describe("presentPendingBackgroundWork", () => {
  it("names a command by its script, not the shell that wraps it", () => {
    const presentation = presentPendingBackgroundWork([
      {
        taskId: "call_1",
        kind: "command",
        description: `/bin/zsh -lc "mv a.ts b.ts\ncat > b.ts <<'EOF'\nexport {};\nEOF"`,
      },
    ]);
    expect(presentation?.items[0]?.label).toBe("mv a.ts b.ts\ncat > b.ts <<'EOF'\nexport {};\nEOF");
  });
});

describe("deriveTurnActorsByRunId", () => {
  const codexInstanceId = ProviderInstanceId.make("codex");
  const codexSecondaryId = ProviderInstanceId.make("codex-secondary");
  const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
  const opencodeInstanceId = ProviderInstanceId.make("opencode");

  const providers: ReadonlyArray<TurnActorProvider> = [
    {
      instanceId: codexInstanceId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: true,
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                ],
              },
            ],
          }),
        },
        {
          slug: "gpt-5.4-mini",
          name: "GPT-5.4 Mini",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          }),
        },
      ],
    },
    {
      instanceId: claudeInstanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      accentColor: "#d97757",
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "max", label: "Max" },
                ],
              },
            ],
          }),
        },
      ],
    },
    {
      instanceId: opencodeInstanceId,
      driver: ProviderDriverKind.make("opencode"),
      displayName: "OpenCode",
      enabled: true,
      models: [
        {
          slug: "anthropic/claude-sonnet-4-6",
          name: "Anthropic · Claude Sonnet 4.6",
          subProvider: "Anthropic",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "variant",
                label: "Variant",
                type: "select",
                options: [{ id: "high", label: "High" }],
              },
            ],
          }),
        },
      ],
    },
  ];

  it("derives provider, short model, stated effort, and tooltip for a single-agent run while ignoring composer selection", () => {
    const activeRun = {
      ...run("run-1", 1, "running"),
      providerInstanceId: codexInstanceId,
      modelSelection: createModelSelection(codexInstanceId, "gpt-5.4", [
        { id: "reasoningEffort", value: "high" },
      ]),
    };

    const actors = deriveTurnActorsByRunId(
      {
        runs: [activeRun],
        attempts: [],
        providerTurns: [],
        providerThreads: [],
        messages: [
          {
            id: activeRun.userMessageId,
            role: "user",
            text: "Fix the race condition.",
            createdBy: "user",
            creationSource: "web",
          },
        ],
      },
      providers,
    );

    const actor = actors.get(activeRun.id);
    expect(actor).toMatchObject({
      runId: activeRun.id,
      providerInstanceId: codexInstanceId,
      driverKind: "codex",
      providerDisplayName: "Codex",
      modelSlug: "gpt-5.4",
      modelLabel: "GPT-5.4",
      fullModelLabel: "GPT-5.4",
      effortLabel: "High",
      roleLabel: null,
      showInstanceBadge: false,
    });
    expect(formatTurnActorTooltip(actor!)).toBe("Codex · GPT-5.4 · High");
  });

  it("attributes Orchestrator only to team-dispatched turns, avoids leakage to solo turns, and rejects quoted team text", () => {
    const teamRun = {
      ...run("run-team", 1, "completed"),
      providerInstanceId: claudeInstanceId,
      modelSelection: createModelSelection(claudeInstanceId, "claude-opus-4-6", [
        { id: "effort", value: "max" },
      ]),
    };
    const followUpTeamRun = {
      ...run("run-team-followup", 2, "completed"),
      providerInstanceId: claudeInstanceId,
      modelSelection: createModelSelection(claudeInstanceId, "claude-opus-4-6", [
        { id: "effort", value: "max" },
      ]),
    };
    const soloRun = {
      ...run("run-solo", 3, "running"),
      providerInstanceId: claudeInstanceId,
      modelSelection: createModelSelection(claudeInstanceId, "claude-opus-4-6", [
        { id: "effort", value: "max" },
      ]),
    };
    const quotedRun = {
      ...run("run-quoted", 4, "running"),
      providerInstanceId: claudeInstanceId,
      modelSelection: createModelSelection(claudeInstanceId, "claude-opus-4-6"),
    };
    const wakeupRun = {
      ...run("run-wakeup", 5, "running"),
      providerInstanceId: claudeInstanceId,
      modelSelection: createModelSelection(claudeInstanceId, "claude-opus-4-6"),
    };

    const actors = deriveTurnActorsByRunId(
      {
        runs: [teamRun, followUpTeamRun, soloRun, quotedRun, wakeupRun],
        attempts: [],
        providerTurns: [],
        providerThreads: [],
        messages: [
          {
            id: teamRun.userMessageId,
            role: "user",
            text: "Ultrathink:\nYou are leading an agent team.\n\nUser request:\nShip the feature.",
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: followUpTeamRun.userMessageId,
            role: "user",
            text: "You are leading this agent team. Keep going.\n\nUser follow-up request:\nCheck the tests.",
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: soloRun.userMessageId,
            role: "user",
            text: "Now fix a quick typo without the team.",
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: quotedRun.userMessageId,
            role: "user",
            text: "Why did the prompt say:\n> You are leading an agent team.\n\nUser request:\nNothing.",
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: wakeupRun.userMessageId,
            role: "user",
            text: "The delegated task finished.",
            createdBy: "system",
            creationSource: "server",
            delegatedCompletion: { parentRunId: followUpTeamRun.id, generation: 1, taskIds: [] },
          },
        ],
      },
      providers,
    );

    expect(actors.get(teamRun.id)?.roleLabel).toBe("Orchestrator");
    expect(actors.get(followUpTeamRun.id)?.roleLabel).toBe("Orchestrator");
    expect(actors.get(soloRun.id)?.roleLabel).toBeNull();
    expect(actors.get(quotedRun.id)?.roleLabel).toBeNull();
    expect(actors.get(wakeupRun.id)?.roleLabel).toBe("Orchestrator");
  });

  it("distinguishes delegated child roles even when sharing the same provider and model, and ignores user-authored spoofs", () => {
    const sharedSelection = createModelSelection(codexInstanceId, "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
    ]);
    const inspectorRun = {
      ...run("run-inspector", 1, "completed"),
      providerInstanceId: codexInstanceId,
      modelSelection: sharedSelection,
    };
    const implementationRun = {
      ...run("run-impl", 2, "running"),
      providerInstanceId: codexInstanceId,
      modelSelection: sharedSelection,
    };
    const spoofedRun = {
      ...run("run-spoof", 3, "running"),
      providerInstanceId: codexInstanceId,
      modelSelection: sharedSelection,
    };

    const actors = deriveTurnActorsByRunId(
      {
        runs: [inspectorRun, implementationRun, spoofedRun],
        attempts: [],
        providerTurns: [],
        providerThreads: [],
        messages: [
          {
            id: inspectorRun.userMessageId,
            role: "user",
            text: "[[egresscode:leaf-inspector:v1]]\nInspect the files.",
            createdBy: "agent",
            creationSource: "mcp",
          },
          {
            id: implementationRun.userMessageId,
            role: "user",
            text: "Act as the implementation sub-agent for this task.\n\nWrite the patch.",
            createdBy: "agent",
            creationSource: "mcp",
          },
          {
            id: spoofedRun.userMessageId,
            role: "user",
            text: "Act as the implementation sub-agent for this task.\n\nUser wrote this.",
            createdBy: "user",
            creationSource: "web",
          },
        ],
      },
      providers,
    );

    expect(actors.get(inspectorRun.id)?.roleLabel).toBe("Inspector");
    expect(actors.get(implementationRun.id)?.roleLabel).toBe("Implementation");
    expect(actors.get(spoofedRun.id)?.roleLabel).toBeNull();
  });

  it("handles F3, usage-limit, and restart continuations: preserves dispatch roles across chained continuations without leaking to solo turns", () => {
    const failedRun = {
      ...run("run-1", 1, "failed"),
      providerInstanceId: codexInstanceId,
      modelSelection: createModelSelection(codexInstanceId, "gpt-5.4", [
        { id: "reasoningEffort", value: "high" },
      ]),
    };
    const alternateRun = {
      ...run("run-2", 2, "failed"),
      providerInstanceId: claudeInstanceId,
      modelSelection: createModelSelection(claudeInstanceId, "claude-opus-4-6", [
        { id: "effort", value: "max" },
      ]),
      manualContinuationOfRunId: failedRun.id,
    };
    const usageLimitRun = {
      ...run("run-3", 3, "failed"),
      providerInstanceId: claudeInstanceId,
      modelSelection: createModelSelection(claudeInstanceId, "claude-opus-4-6", [
        { id: "effort", value: "max" },
      ]),
      usageLimitContinuationOfRunId: alternateRun.id,
    };
    const restartRun = {
      ...run("run-4", 4, "completed"),
      providerInstanceId: claudeInstanceId,
      modelSelection: createModelSelection(claudeInstanceId, "claude-opus-4-6", [
        { id: "effort", value: "max" },
      ]),
      restartContinuationOfRunId: usageLimitRun.id,
    };
    const soloRun = {
      ...run("run-5", 5, "completed"),
      providerInstanceId: claudeInstanceId,
      modelSelection: createModelSelection(claudeInstanceId, "claude-opus-4-6"),
    };
    const delegatedRun = {
      ...run("run-6", 6, "failed"),
      providerInstanceId: codexInstanceId,
      modelSelection: createModelSelection(codexInstanceId, "gpt-5.4", [
        { id: "reasoningEffort", value: "high" },
      ]),
    };
    const delegatedUsageLimitRun = {
      ...run("run-7", 7, "failed"),
      providerInstanceId: codexInstanceId,
      modelSelection: createModelSelection(codexInstanceId, "gpt-5.4", [
        { id: "reasoningEffort", value: "high" },
      ]),
      usageLimitContinuationOfRunId: delegatedRun.id,
    };
    const delegatedRestartRun = {
      ...run("run-8", 8, "running"),
      providerInstanceId: codexInstanceId,
      modelSelection: createModelSelection(codexInstanceId, "gpt-5.4", [
        { id: "reasoningEffort", value: "high" },
      ]),
      restartContinuationOfRunId: delegatedUsageLimitRun.id,
    };

    const actors = deriveTurnActorsByRunId(
      {
        runs: [
          failedRun,
          alternateRun,
          usageLimitRun,
          restartRun,
          soloRun,
          delegatedRun,
          delegatedUsageLimitRun,
          delegatedRestartRun,
        ],
        attempts: [],
        providerTurns: [],
        providerThreads: [],
        messages: [
          {
            id: failedRun.userMessageId,
            role: "user",
            text: "You are leading an agent team.\n\nUser request:\nBuild feature X.",
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: alternateRun.userMessageId,
            role: "user",
            text: "",
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: usageLimitRun.userMessageId,
            role: "user",
            text: "Continue where you left off.",
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: restartRun.userMessageId,
            role: "user",
            text: "Server restarted while this run was active.\n\nContinue where you left off.",
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: soloRun.userMessageId,
            role: "user",
            text: "Now handle a standalone solo follow-up.",
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: delegatedRun.userMessageId,
            role: "user",
            text: "Act as the implementation sub-agent for this task.\n\nImplement the fix.",
            createdBy: "agent",
            creationSource: "mcp",
          },
          {
            id: delegatedUsageLimitRun.userMessageId,
            role: "user",
            text: "Continue where you left off.",
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: delegatedRestartRun.userMessageId,
            role: "user",
            text: "Server restarted.\n\nContinue where you left off.",
            createdBy: "user",
            creationSource: "web",
          },
        ],
      },
      providers,
    );

    expect(actors.get(failedRun.id)).toMatchObject({
      driverKind: "codex",
      modelLabel: "GPT-5.4",
      effortLabel: "High",
      roleLabel: "Orchestrator",
    });
    expect(actors.get(alternateRun.id)).toMatchObject({
      driverKind: "claudeAgent",
      modelLabel: "Opus 4.6",
      effortLabel: "Max",
      roleLabel: "Orchestrator",
    });
    expect(actors.get(usageLimitRun.id)?.roleLabel).toBe("Orchestrator");
    expect(actors.get(restartRun.id)?.roleLabel).toBe("Orchestrator");
    expect(actors.get(soloRun.id)?.roleLabel).toBeNull();
    expect(actors.get(delegatedRun.id)?.roleLabel).toBe("Implementation");
    expect(actors.get(delegatedUsageLimitRun.id)?.roleLabel).toBe("Implementation");
    expect(actors.get(delegatedRestartRun.id)?.roleLabel).toBe("Implementation");
  });

  it("prefers latest root providerTurn.model over requested model without borrowing effort from a different model", () => {
    const rootNodeId = NodeId.make("root-1");
    const attemptId = RunAttemptId.make("attempt-1");
    const activeRun = {
      ...run("run-1", 1, "running"),
      providerInstanceId: codexInstanceId,
      rootNodeId,
      activeAttemptId: attemptId,
      modelSelection: createModelSelection(codexInstanceId, "gpt-5.4", [
        { id: "reasoningEffort", value: "high" },
      ]),
    };

    const actors = deriveTurnActorsByRunId(
      {
        runs: [activeRun],
        attempts: [
          {
            id: attemptId,
            runId: activeRun.id,
            attemptOrdinal: 1,
            rootNodeId,
            providerInstanceId: codexInstanceId,
            providerThreadId: ProviderThreadId.make("pt-run-1"),
            providerTurnId: ProviderTurnId.make("pt-2"),
            status: "running",
          },
        ],
        providerTurns: [
          {
            id: ProviderTurnId.make("pt-1"),
            runAttemptId: attemptId,
            nodeId: rootNodeId,
            ordinal: 1,
            model: "gpt-5.4",
          },
          {
            id: ProviderTurnId.make("pt-2"),
            runAttemptId: attemptId,
            nodeId: rootNodeId,
            ordinal: 2,
            model: "gpt-5.4-mini",
          },
        ],
        providerThreads: [],
        messages: [],
      },
      providers,
    );

    expect(actors.get(activeRun.id)).toMatchObject({
      modelSlug: "gpt-5.4-mini",
      modelLabel: "5.4 Mini",
      fullModelLabel: "GPT-5.4 Mini",
      effortLabel: null,
    });
  });

  it("reads live providerThread metadata only for matching live runs and never rewrites completed runs", () => {
    const providerThreadId = ProviderThreadId.make("pt-shared");
    const completedRun = {
      ...run("run-1", 1, "completed"),
      providerInstanceId: codexInstanceId,
      providerThreadId,
      modelSelection: createModelSelection(codexInstanceId, "gpt-5.4", [
        { id: "reasoningEffort", value: "low" },
      ]),
    };
    const liveRun = {
      ...run("run-2", 2, "running"),
      providerInstanceId: codexInstanceId,
      providerThreadId,
      modelSelection: createModelSelection(codexInstanceId, "gpt-5.4"),
    };

    const actors = deriveTurnActorsByRunId(
      {
        runs: [completedRun, liveRun],
        attempts: [],
        providerTurns: [],
        providerThreads: [
          {
            id: providerThreadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            status: "active",
            lastRunOrdinal: 2,
            nativeMetadata: {
              modelSelection: createModelSelection(codexInstanceId, "gpt-5.4-mini", [
                { id: "reasoningEffort", value: "high" },
              ]),
            },
          },
        ],
        messages: [],
      },
      providers,
    );

    expect(actors.get(completedRun.id)).toMatchObject({
      modelSlug: "gpt-5.4",
      modelLabel: "GPT-5.4",
      effortLabel: "Low",
    });
    expect(actors.get(liveRun.id)).toMatchObject({
      modelSlug: "gpt-5.4-mini",
      modelLabel: "5.4 Mini",
      effortLabel: "High",
    });
  });

  it("gracefully formats unknown slugs, strips subProvider qualifiers, avoids Unknown on unstated variants, and tracks multi-instance badges", () => {
    const opencodeRun = {
      ...run("run-oc", 1, "completed"),
      providerInstanceId: opencodeInstanceId,
      modelSelection: createModelSelection(opencodeInstanceId, "anthropic/claude-sonnet-4-6"),
    };
    const unknownSlugRun = {
      ...run("run-unknown", 2, "completed"),
      providerInstanceId: codexSecondaryId,
      modelSelection: createModelSelection(codexSecondaryId, "custom-fast-2026", [
        { id: "reasoningEffort", value: "high" },
      ]),
    };

    const multiProviders: ReadonlyArray<TurnActorProvider> = [
      ...providers,
      {
        instanceId: codexSecondaryId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex Work",
        enabled: true,
        accentColor: "#3b82f6",
        models: [],
      },
    ];

    const actors = deriveTurnActorsByRunId(
      {
        runs: [opencodeRun, unknownSlugRun],
        attempts: [],
        providerTurns: [],
        providerThreads: [],
        messages: [],
      },
      multiProviders,
    );

    expect(actors.get(opencodeRun.id)).toMatchObject({
      modelLabel: "Sonnet 4.6",
      fullModelLabel: "Claude Sonnet 4.6",
      effortLabel: null,
    });
    expect(actors.get(unknownSlugRun.id)).toMatchObject({
      driverKind: "codex",
      providerDisplayName: "Codex Work",
      modelSlug: "custom-fast-2026",
      modelLabel: "custom-fast-2026",
      effortLabel: "high",
      showInstanceBadge: true,
    });

    expect(turnActorsMapEqual(actors, new Map(actors))).toBe(true);
    expect(turnActorsEqual(actors.get(opencodeRun.id), actors.get(unknownSlugRun.id))).toBe(false);
  });
});
