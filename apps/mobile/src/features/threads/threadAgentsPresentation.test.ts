import { describe, expect, it } from "vite-plus/test";
import { resolveSubagentOptionTraits } from "@egresscode/client-runtime/state/subagent-display";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "@egresscode/client-runtime/state/subagentRuntime";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2SubagentWorkflow,
  type OrchestrationV2TurnItem,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";

import { buildThreadFeed } from "../../lib/threadActivity";
import {
  deriveMobileNestedSubagents,
  filterVisibleNestedChildren,
  nextWorkflowSelection,
  resolveNestedSubagentRowPresentation,
  resolveSubagentRowPresentation,
  resolveSubagentStopTarget,
  workflowMemberDetail,
  workflowMemberMetadata,
  workflowRail,
} from "./threadAgentsPresentation";

const base = {
  title: null,
  prompt: "Audit the timestamps",
  status: "running" as const,
  result: null,
  childThreadId: "thread-child" as never,
};

describe("resolveSubagentRowPresentation", () => {
  it("leads with progress while the agent is working", () => {
    const row = resolveSubagentRowPresentation({
      ...base,
      progress: "Reading files",
      result: "stale result",
    });

    expect(row.detail).toBe("Reading files");
    expect(row.tone).toBe("working");
    expect(row.live).toBe(true);
  });

  it("leads with the result once the agent has settled", () => {
    const row = resolveSubagentRowPresentation({
      ...base,
      status: "completed",
      progress: "Reading files",
      result: "Found two\n  problems",
    });

    expect(row.detail).toBe("Found two problems");
    expect(row.tone).toBe("completed");
    expect(row.statusLabel).toBe("Completed");
  });

  it("shows a failure's text, since that is where the error lands", () => {
    const row = resolveSubagentRowPresentation({ ...base, status: "failed", result: "Timed out" });

    expect(row.detail).toBe("Timed out");
    expect(row.tone).toBe("failed");
  });

  it("falls back to a trimmed prompt when the agent has no title", () => {
    const long = resolveSubagentRowPresentation({ ...base, prompt: "x".repeat(200) });
    const titled = resolveSubagentRowPresentation({ ...base, title: "Subagent: /root/my_worker" });

    expect(long.title).toHaveLength(80);
    expect(long.title.endsWith("...")).toBe(true);
    expect(titled.title).toBe("My Worker");
  });

  it("only offers a thread to open when the agent has one", () => {
    expect(resolveSubagentRowPresentation(base).canOpenThread).toBe(true);
    expect(resolveSubagentRowPresentation({ ...base, childThreadId: null }).canOpenThread).toBe(
      false,
    );
  });

  it("uses the status label when there is nothing to report yet", () => {
    const row = resolveSubagentRowPresentation({ ...base, status: "pending" });

    expect(row.detail).toBeNull();
    expect(row.statusLabel).toBe("Working");
  });

  it("bounds long result previews without dropping the agent's status", () => {
    const row = resolveSubagentRowPresentation({
      ...base,
      status: "failed",
      result: "x".repeat(400),
    });
    expect(row.detail).toBe(`${"x".repeat(280)}…`);
    expect(row.statusLabel).toBe("Failed");
  });
});

type WorkflowAgent = OrchestrationV2SubagentWorkflow["agents"][number];

const workflowRailOf = (
  agents: ReadonlyArray<WorkflowAgent>,
  status: "running" | "completed" = "running",
) =>
  workflowRail(
    deriveWorkflowGroups(
      projectedSubagentsToRuntime([
        {
          id: "workflow",
          title: "Mobile Stop review",
          prompt: "",
          model: null,
          status,
          result: null,
          startedAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-08-01T10:00:05.000Z"),
          workflow: {
            phases: [
              { index: 0, title: "Inspect" },
              { index: 1, title: "Verify" },
              { index: 2, title: "Report" },
            ],
            agents,
          },
        },
      ]),
    )[0]!,
  );

const agent = (
  index: number,
  phaseIndex: number | undefined,
  state: WorkflowAgent["state"],
  overrides: Partial<WorkflowAgent> = {},
): WorkflowAgent => ({
  index,
  label: `agent ${index}`,
  state,
  ...(phaseIndex === undefined ? {} : { phaseIndex }),
  ...overrides,
});

describe("workflowRail", () => {
  it("keeps declared phases without agents and gives unphased agents a stop", () => {
    const rail = workflowRailOf([
      agent(1, 0, "completed"),
      agent(2, 1, "running"),
      agent(3, undefined, "queued"),
    ]);

    expect(rail.map((item) => [item.title, item.tone, item.members.length])).toEqual([
      ["Inspect", "completed", 1],
      ["Verify", "working", 1],
      ["Report", "queued", 0],
      ["Other", "queued", 1],
    ]);
  });

  it("counts only completed agents toward a failed phase's progress", () => {
    const [phase] = workflowRailOf([agent(1, 0, "failed"), agent(2, 0, "completed")], "completed");

    expect([phase!.tone, phase!.completedCount, phase!.members.length]).toEqual(["failed", 1, 2]);
  });
});

describe("nextWorkflowSelection", () => {
  const running = workflowRailOf([agent(1, 0, "completed"), agent(2, 1, "running")]);

  it("opens the running phase from the collapsed title, then collapses", () => {
    expect(nextWorkflowSelection(running, null)).toBe("1");
    expect(nextWorkflowSelection(running, "1")).toBeNull();
  });

  it("prefers the failed phase, then the latest phase with agents", () => {
    const failed = workflowRailOf([agent(1, 0, "failed"), agent(2, 1, "completed")], "completed");
    const done = workflowRailOf([agent(1, 0, "completed"), agent(2, 1, "completed")], "completed");

    expect(nextWorkflowSelection(failed, null)).toBe("0");
    expect(nextWorkflowSelection(done, null)).toBe("1");
    expect(nextWorkflowSelection(workflowRailOf([]), null)).toBeNull();
  });

  it("keeps one phase open: another replaces it and the open one collapses the card", () => {
    expect(nextWorkflowSelection(running, null, "0")).toBe("0");
    expect(nextWorkflowSelection(running, "1", "0")).toBe("0");
    expect(nextWorkflowSelection(running, "0", "0")).toBeNull();
  });
});

describe("workflow member rows", () => {
  it("keeps reported model, effort, and speed once an agent completes", () => {
    const [completed] = workflowRailOf(
      [
        agent(1, 0, "completed", {
          model: "claude-opus-5-5",
          effort: "high",
          speed: "fast",
          result: "Checked controls",
        }),
      ],
      "completed",
    )[0]!.members;

    expect(workflowMemberMetadata(completed!, undefined)).toEqual({
      model: "Claude Opus 5.5",
      effort: "High",
      speed: "Fast",
      fast: true,
    });
    expect(workflowMemberDetail(completed!)).toEqual({ detail: "Checked controls", error: null });
  });

  it("reports nothing the provider did not send", () => {
    expect(workflowMemberMetadata({ model: null, effort: null }, undefined)).toEqual({
      model: null,
      effort: null,
      speed: null,
      fast: false,
    });
  });

  it("labels effort from the catalog model a reported alias resolves to", () => {
    expect(
      workflowMemberMetadata(
        { model: "opus", effort: "xhigh" },
        {
          driver: ProviderDriverKind.make("claudeAgent"),
          models: [
            {
              slug: "claude-opus-5-5",
              name: "Claude Opus 5.5",
              shortName: "Opus 5.5",
              aliases: ["opus"],
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Reasoning",
                    type: "select",
                    options: [{ id: "xhigh", label: "Extra High" }],
                  },
                ],
              },
            },
          ],
        },
      ),
    ).toMatchObject({ model: "Opus 5.5", effort: "Extra High" });
  });

  it("shows a failed agent's error under its prompt", () => {
    const [failed] = workflowRailOf([
      agent(1, 0, "failed", { prompt: "Update session store", result: "Type error" }),
    ])[0]!.members;

    expect(workflowMemberDetail(failed!)).toEqual({
      detail: "Update session store",
      error: "Type error",
    });
  });
});

const stopAgent = {
  id: NodeId.make("agent"),
  threadId: ThreadId.make("parent"),
  childThreadId: ThreadId.make("child"),
  status: "running" as const,
  origin: "app_owned" as const,
  driver: ProviderDriverKind.make("codex"),
  runId: RunId.make("run"),
  nativeTaskRef: null,
};

describe("resolveSubagentStopTarget", () => {
  it.each(["pending", "running", "waiting"] as const)(
    "stops the parent task and child of an app-owned %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toEqual({
        kind: "subagent",
        input: { threadId: stopAgent.threadId, subagentId: stopAgent.id },
      });
      expect(resolveSubagentStopTarget({ ...stopAgent, status, childThreadId: null })).toBeNull();
    },
  );

  it.each(["idle", "completed", "failed", "cancelled", "interrupted"] as const)(
    "offers no Stop for a %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toBeNull();
    },
  );

  const native = {
    ...stopAgent,
    origin: "provider_native" as const,
    driver: ProviderDriverKind.make("claudeAgent"),
    childThreadId: null,
    nativeTaskRef: {
      driver: ProviderDriverKind.make("claudeAgent"),
      strength: "strong" as const,
      nativeId: "native-task",
    },
  };

  it("targets a supported native task without interrupting its parent run", () => {
    expect(resolveSubagentStopTarget(native)).toEqual({
      kind: "subagent",
      input: { threadId: native.threadId, subagentId: native.id },
    });
  });

  it("hides native Stop when the task cannot be identified or stopped", () => {
    expect(resolveSubagentStopTarget({ ...native, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, strength: "weak" },
      }),
    ).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: null },
      }),
    ).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, runId: null })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, status: "completed" })).toBeNull();
    expect(
      resolveSubagentStopTarget({ ...native, driver: ProviderDriverKind.make("codex") }),
    ).toBeNull();
  });

  it("stops the whole workflow through its own command", () => {
    const workflow = { name: "Review", phases: [], agents: [] };
    expect(resolveSubagentStopTarget({ ...native, workflow })).toEqual({
      kind: "workflow",
      input: { threadId: native.threadId, subagentId: native.id },
    });
    expect(resolveSubagentStopTarget({ ...native, workflow, status: "waiting" })).toBeNull();
    expect(resolveSubagentStopTarget({ ...stopAgent, workflow })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, workflow, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        workflow,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: "" },
      }),
    ).toBeNull();
  });
});

describe("mobile subagent delegation deduplication & option traits", () => {
  const parentThreadId = ThreadId.make("parent");
  const runId = RunId.make("run-1");
  const updatedAt = DateTime.makeUnsafe("2026-11-20T00:00:00Z");

  function projectedItem(
    item: OrchestrationV2TurnItem,
    position: number,
  ): OrchestrationV2ProjectedTurnItem {
    return {
      position,
      visibility: "local",
      sourceThreadId: parentThreadId,
      sourceItemId: item.id,
      item,
    };
  }

  it("deduplicates ACP call_mcp_tool delegate_task rows in buildThreadFeed while keeping other MCP calls visible", () => {
    const baseItem = {
      threadId: parentThreadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      startedAt: null,
      completedAt: null,
      updatedAt,
    } as const;
    const subagent: OrchestrationV2TurnItem = {
      ...baseItem,
      id: TurnItemId.make("subagent-item"),
      type: "subagent",
      subagentId: NodeId.make("node:command:mcp:parent:delegate-task:req-1"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("acpRegistry"),
      providerInstanceId: ProviderInstanceId.make("devin"),
      childThreadId: ThreadId.make("child-1"),
      title: "Inspect auth",
      prompt: "Inspect auth flow",
      status: "running",
      result: null,
    };
    const wrappedDelegate: OrchestrationV2TurnItem = {
      ...baseItem,
      id: TurnItemId.make("wrapped-delegate"),
      type: "dynamic_tool",
      toolName: "call_mcp_tool",
      title: "Calling delegate_task",
      status: "running",
      input: {
        ServerName: "eccode",
        ToolName: "delegate_task",
        Arguments: { clientRequestId: "req-1", task: "Inspect auth flow" },
      },
      output: undefined,
    };
    const nonEcWrapper: OrchestrationV2TurnItem = {
      ...baseItem,
      id: TurnItemId.make("other-mcp-delegate"),
      type: "dynamic_tool",
      toolName: "call_mcp_tool",
      title: "Calling delegate_task",
      status: "running",
      input: {
        ServerName: "other-server",
        ToolName: "delegate_task",
        Arguments: { clientRequestId: "req-1", task: "Inspect auth flow" },
      },
      output: undefined,
    };

    const feed = buildThreadFeed([
      projectedItem(wrappedDelegate, 0),
      projectedItem(subagent, 1),
      projectedItem(nonEcWrapper, 2),
    ]);
    const activityIds = feed.flatMap((entry) =>
      entry.type === "activity-group"
        ? entry.activities.map((activity) => activity.projectedItem.item.id)
        : [],
    );

    expect(activityIds).toEqual([subagent.id, nonEcWrapper.id]);
  });

  it("resolves non-effort subagent option traits even when runtime model differs or descriptors are missing", () => {
    const instanceId = ProviderInstanceId.make("devin");
    expect(
      resolveSubagentOptionTraits({
        model: "claude-sonnet-4-6",
        providerInstanceId: instanceId,
        modelSelection: {
          instanceId,
          model: "devin-default",
          options: [
            { id: "effort", value: "high" },
            { id: "fastMode", value: true },
            { id: "mode", value: "smart" },
          ],
        },
        provider: undefined,
      }),
    ).toEqual([{ id: "mode", label: "Mode", value: "Smart", text: "Mode: Smart" }]);
  });
});

describe("resolveNestedSubagentRowPresentation", () => {
  it("surfaces real shell execution details and descendant status totals", () => {
    const started = DateTime.makeUnsafe("2026-08-01T10:00:00.000Z");
    const row = resolveNestedSubagentRowPresentation(
      {
        threadId: ThreadId.make("grand"),
        status: "failed",
        descendantCounts: { total: 2, working: 1, completed: 1, failed: 0, stopped: 0 },
      },
      {
        title: "Subagent: /root/worker",
        status: "failed",
        activityRunStatus: null,
        activityRunStartedAt: null,
        latestRunStartedAt: started,
        latestRunCompletedAt: null,
        lastError: "Timed out",
        pendingRuntimeRequest: null,
        blockedOnThreadWait: true,
        pendingBackgroundTasks: [{ id: "task-1" }],
      } as never,
    );
    expect(row).toMatchObject({
      title: "Worker",
      statusLabel: "Failed",
      tone: "failed",
      detail: "Timed out · Waiting on subagent · 1 background task",
      nestedSummary: "1 working · 1 done",
      canOpenThread: true,
      live: false,
    });
  });

  it("handles missing shells safely without inventing details", () => {
    const row = resolveNestedSubagentRowPresentation(
      {
        threadId: ThreadId.make("missing"),
        status: null,
        descendantCounts: { total: 0, working: 0, completed: 0, failed: 0, stopped: 0 },
      },
      null,
    );
    expect(row).toMatchObject({
      title: "Subagent",
      statusLabel: "Unknown",
      tone: "stopped",
      detail: null,
      nestedSummary: null,
      canOpenThread: false,
      timing: null,
    });
  });
});

describe("deriveMobileNestedSubagents", () => {
  const environmentId = EnvironmentId.make("env-1");
  const rootThreadId = ThreadId.make("root");
  const shell = (input: {
    readonly id: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly status: string;
    readonly activityRunStatus?: string | null;
  }) =>
    ({
      id: input.id,
      title: input.id,
      status: input.status,
      activityRunStatus: input.activityRunStatus ?? null,
      archivedAt: null,
      forkedFrom: null,
      createdAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
      lineage: {
        rootThreadId,
        parentThreadId: input.parentThreadId,
        relationshipToParent: "subagent",
      },
    }) as never;

  it("excludes unrelated completed earlier turns from mobile summary totals and live ticking", () => {
    const currentChild = ThreadId.make("current-child");
    const currentGrand = ThreadId.make("current-grand");
    const oldChild = ThreadId.make("old-child");
    const oldGrand = ThreadId.make("old-grand");

    const state = deriveMobileNestedSubagents({
      environmentId,
      rootThreadId,
      subagents: [{ childThreadId: currentChild }],
      workflowGroups: new Map(),
      environmentShells: [
        shell({ id: currentChild, parentThreadId: rootThreadId, status: "completed" }),
        shell({
          id: currentGrand,
          parentThreadId: currentChild,
          status: "running",
          activityRunStatus: "running",
        }),
        shell({ id: oldChild, parentThreadId: rootThreadId, status: "completed" }),
        shell({ id: oldGrand, parentThreadId: oldChild, status: "completed" }),
      ],
      hiddenKeys: new Set(),
      projection: null,
    });

    expect(state.nestedTreeSummary).toBe("1 working · 1 done");
    expect(state.hasLiveNested).toBe(true);

    const noCurrentNested = deriveMobileNestedSubagents({
      environmentId,
      rootThreadId,
      subagents: [{ childThreadId: currentChild }],
      workflowGroups: new Map(),
      environmentShells: [
        shell({ id: currentChild, parentThreadId: rootThreadId, status: "completed" }),
        shell({ id: oldChild, parentThreadId: rootThreadId, status: "completed" }),
        shell({
          id: oldGrand,
          parentThreadId: oldChild,
          status: "running",
          activityRunStatus: "running",
        }),
      ],
      hiddenKeys: new Set(),
      projection: null,
    });

    expect(noCurrentNested.nestedTreeSummary).toBeNull();
    expect(noCurrentNested.hasLiveNested).toBe(false);
  });

  it.each(["workflow", "root"] as const)(
    "keeps exclusive descendants of workflow members reachable under the member when parented to %s without duplicating members or revealing hidden subtrees",
    (memberParentKind) => {
      const workflowThreadId = ThreadId.make("workflow-thread");
      const memberId = ThreadId.make("member-thread");
      const descendantId = ThreadId.make("member-descendant");
      const hiddenMemberId = ThreadId.make("hidden-member");
      const hiddenDescendantId = ThreadId.make("hidden-descendant");
      const oldChild = ThreadId.make("old-child");
      const memberParentId = memberParentKind === "workflow" ? workflowThreadId : rootThreadId;

      const groups = new Map(
        deriveWorkflowGroups(
          projectedSubagentsToRuntime([
            {
              id: "workflow-node",
              title: "Build workflow",
              prompt: "",
              model: null,
              status: "completed",
              result: null,
              childThreadId: workflowThreadId,
              startedAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
              completedAt: DateTime.makeUnsafe("2026-08-01T10:05:00.000Z"),
              updatedAt: DateTime.makeUnsafe("2026-08-01T10:05:00.000Z"),
              workflow: {
                phases: [{ index: 0, title: "Run" }],
                agents: [
                  {
                    index: 1,
                    phaseIndex: 0,
                    label: "Member agent",
                    state: "completed",
                    childThreadId: memberId,
                  },
                  {
                    index: 2,
                    phaseIndex: 0,
                    label: "Hidden member",
                    state: "completed",
                    childThreadId: hiddenMemberId,
                  },
                ],
              },
            },
          ]),
        ).map((group) => [group.workflow.id, group]),
      );

      const state = deriveMobileNestedSubagents({
        environmentId,
        rootThreadId,
        subagents: [{ childThreadId: workflowThreadId }],
        workflowGroups: groups,
        environmentShells: [
          shell({ id: workflowThreadId, parentThreadId: rootThreadId, status: "completed" }),
          shell({ id: memberId, parentThreadId: memberParentId, status: "completed" }),
          shell({
            id: descendantId,
            parentThreadId: memberId,
            status: "running",
            activityRunStatus: "running",
          }),
          shell({ id: hiddenMemberId, parentThreadId: memberParentId, status: "completed" }),
          shell({
            id: hiddenDescendantId,
            parentThreadId: hiddenMemberId,
            status: "running",
            activityRunStatus: "running",
          }),
          shell({ id: oldChild, parentThreadId: rootThreadId, status: "completed" }),
        ],
        hiddenKeys: new Set([`${environmentId}:${hiddenMemberId}`]),
        projection: null,
      });

      const workflowNode = state.nestedNodesByThreadId.get(workflowThreadId);
      const memberNode = state.nestedNodesByThreadId.get(memberId);
      expect(
        filterVisibleNestedChildren(workflowNode, state.workflowMemberThreadIds).map(
          (node) => node.threadId,
        ),
      ).toEqual([]);
      expect(memberNode?.children.map((node) => node.threadId)).toEqual([descendantId]);
      expect(state.nestedNodesByThreadId.has(hiddenMemberId)).toBe(false);
      expect(state.nestedNodesByThreadId.has(hiddenDescendantId)).toBe(false);
      expect(state.hasLiveNested).toBe(true);
      expect(state.nestedTreeSummary).toBe("1 working · 2 done");
    },
  );
});
