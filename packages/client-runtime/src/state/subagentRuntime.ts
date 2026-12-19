import { groupBy } from "effect/Array";
import * as DateTime from "effect/DateTime";
import type {
  ModelSelection,
  OrchestrationV2AppThread,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentWorkflow,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@egresscode/contracts";
import { isOrchestrationV2WorkActive, isProviderNativeSubagentThread } from "@egresscode/contracts";
import {
  delegatedRoleFromPrompt,
  normalizeDelegatedRole,
  stripDelegatedPromptMarker,
} from "@egresscode/shared/delegatedPrompt";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export type RuntimeSubagentStatus =
  | "pending"
  | "running"
  | "waiting"
  | "idle"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface SubagentUsage {
  readonly totalTokens: number;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly toolUses?: number;
  readonly durationMs?: number;
}

export interface SubagentActivityEntry {
  readonly at: string;
  readonly summary: string;
}

export interface SubagentWorkflowPhase {
  readonly index: number;
  readonly title: string;
}

export interface SubagentRunHandles {
  readonly runId?: string | undefined;
  readonly scriptPath?: string | undefined;
  readonly transcriptDir?: string | undefined;
  readonly sessionUrl?: string | undefined;
}

export interface RuntimeSubagent {
  readonly id: string;
  readonly kind: "subagent" | "subagent_batch" | "workflow" | "workflow_agent";
  readonly title: string;
  readonly role: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly speed?: string | undefined;
  readonly status: RuntimeSubagentStatus;
  readonly activationCount: number;
  readonly usage: SubagentUsage | null;
  readonly progress: string | null;
  readonly lastToolName: string | null;
  readonly result: string | null;
  readonly error: string | null;
  readonly outputFile: string | null;
  readonly parentAgentId: string | null;
  readonly agentIndex: number | null;
  readonly phaseIndex: number | null;
  readonly phaseTitle: string | null;
  readonly attempt: number | null;
  readonly workflowName: string | null;
  readonly phases: ReadonlyArray<SubagentWorkflowPhase>;
  readonly runHandles: SubagentRunHandles | null;
  readonly childThreadId: string | null;
  readonly recentActivity: ReadonlyArray<SubagentActivityEntry>;
  readonly firstSeenAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly updatedAt: string;
}

const TERMINAL_STATUSES: ReadonlySet<RuntimeSubagentStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export function isTerminalSubagentStatus(status: RuntimeSubagentStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function isActiveSubagentStatus(status: RuntimeSubagentStatus): boolean {
  return isOrchestrationV2WorkActive(status);
}

export function isLiveSubagentTurnItem(item: OrchestrationV2TurnItem): boolean {
  return item.type === "subagent" && isOrchestrationV2WorkActive(item.status);
}

export function waitingOnSubagentsLabel(count: number, resolve: MFunctionType = mFallback): string {
  return resolve(
    msg("{count, plural, =1 {Waiting on a subagent} other {Waiting on {count} subagents}}", {
      count,
    }),
  );
}

export interface SubagentWorkflowGroup {
  readonly workflow: RuntimeSubagent;
  readonly phases: ReadonlyArray<{
    readonly index: number;
    readonly title: string;
    readonly members: ReadonlyArray<RuntimeSubagent>;
    readonly state: "pending" | "running" | "done";
    readonly settledCount: number;
  }>;
  readonly unphasedMembers: ReadonlyArray<RuntimeSubagent>;
}

function workflowUsage(source: {
  readonly totalTokens?: number | undefined;
  readonly toolCalls?: number | undefined;
  readonly durationMs?: number | undefined;
}): SubagentUsage | null {
  if (source.totalTokens === undefined) return null;
  return {
    totalTokens: source.totalTokens,
    ...(source.toolCalls === undefined ? {} : { toolUses: source.toolCalls }),
    ...(source.durationMs === undefined ? {} : { durationMs: source.durationMs }),
  };
}

function isoFromEpochMillis(value: number | undefined): string | null {
  return value === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(value));
}

function workflowMembersToRuntime(
  coordinator: RuntimeSubagent,
  workflow: OrchestrationV2SubagentWorkflow,
): ReadonlyArray<RuntimeSubagent> {
  return workflow.agents.map((agent) => {
    const status =
      (agent.state === "queued" || agent.state === "running") &&
      isTerminalSubagentStatus(coordinator.status)
        ? coordinator.status
        : agent.state === "queued"
          ? "pending"
          : agent.state;
    const failed = status === "failed";
    const startedAt = isoFromEpochMillis(agent.startedAt);
    const completedAt = isTerminalSubagentStatus(status)
      ? (isoFromEpochMillis(agent.completedAt) ??
        (agent.startedAt !== undefined && agent.durationMs !== undefined
          ? isoFromEpochMillis(agent.startedAt + agent.durationMs)
          : coordinator.completedAt))
      : null;
    return {
      ...coordinator,
      id: `${coordinator.id}:agent:${agent.index}`,
      kind: "workflow_agent" as const,
      title: agent.label,
      model: agent.model ?? null,
      effort: agent.effort ?? null,
      ...(agent.speed === undefined ? {} : { speed: agent.speed }),
      status,
      activationCount: agent.attempt ?? 1,
      usage: workflowUsage(agent),
      progress: agent.prompt ?? null,
      result: failed ? null : (agent.result ?? null),
      error: failed ? (agent.result ?? null) : null,
      parentAgentId: coordinator.id,
      agentIndex: agent.index,
      phaseIndex: agent.phaseIndex ?? null,
      phaseTitle: agent.phaseTitle ?? null,
      attempt: agent.attempt ?? null,
      phases: [],
      childThreadId: agent.childThreadId ?? null,
      recentActivity: [],
      firstSeenAt: isoFromEpochMillis(agent.queuedAt) ?? startedAt ?? coordinator.firstSeenAt,
      startedAt,
      completedAt,
      updatedAt: completedAt ?? startedAt ?? coordinator.firstSeenAt,
    } satisfies RuntimeSubagent;
  });
}

function promptTitle(prompt: string): string {
  const cleaned = stripDelegatedPromptMarker(prompt);
  if (cleaned.length <= 80) return cleaned;
  let end = 77;
  const previous = cleaned.charCodeAt(end - 1);
  const next = cleaned.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return `${cleaned.slice(0, end)}...`;
}

export function workflowMemberModelSelection(
  member: Pick<RuntimeSubagent, "model" | "effort" | "speed">,
  instanceId: ModelSelection["instanceId"],
): ModelSelection | undefined {
  if (!member.model) return undefined;
  return {
    instanceId,
    model: member.model,
    options: [
      ...(member.effort ? [{ id: "effort", value: member.effort }] : []),
      ...(member.speed ? [{ id: "fastMode", value: member.speed === "fast" }] : []),
    ],
  };
}

export function projectedSubagentsToRuntime(
  subagents: ReadonlyArray<{
    readonly id: string;
    readonly title: string | null;
    readonly prompt: string;
    readonly assignedRole?: OrchestrationV2Subagent["assignedRole"];
    readonly model: string | null;
    readonly status: OrchestrationV2Subagent["status"];
    readonly progress?: string | undefined;
    readonly childThreadId?: string | null | undefined;
    readonly workflow?: OrchestrationV2SubagentWorkflow | undefined;
    readonly result: string | null;
    readonly startedAt: DateTime.Utc | null;
    readonly completedAt: DateTime.Utc | null;
    readonly updatedAt: DateTime.Utc;
  }>,
): ReadonlyArray<RuntimeSubagent> {
  return subagents.flatMap((subagent) => {
    const updatedAt = DateTime.formatIso(subagent.updatedAt);
    const startedAt = subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt);
    const firstSeenAt = startedAt ?? updatedAt;
    const { workflow } = subagent;
    const runHandles = workflow?.runHandles ?? null;
    const explicitTitle =
      subagent.title === null ? "" : stripDelegatedPromptMarker(subagent.title).trim();
    const coordinator = {
      id: subagent.id,
      kind: workflow === undefined ? "subagent" : "workflow",
      title: explicitTitle.length > 0 ? explicitTitle : promptTitle(subagent.prompt),
      role:
        workflow === undefined
          ? (normalizeDelegatedRole(
              subagent.assignedRole ?? delegatedRoleFromPrompt(subagent.prompt),
            ) ?? null)
          : null,
      model: subagent.model,
      effort: null,
      status: subagent.status,
      activationCount: 1,
      usage: workflow === undefined ? null : workflowUsage(workflow),
      progress: subagent.progress ?? null,
      lastToolName: null,
      result: subagent.result,
      error: subagent.status === "failed" ? (subagent.result ?? null) : null,
      outputFile: null,
      parentAgentId: null,
      agentIndex: null,
      phaseIndex: null,
      phaseTitle: null,
      attempt: null,
      workflowName: workflow?.name ?? null,
      phases: workflow?.phases ?? [],
      runHandles,
      childThreadId: subagent.childThreadId ?? null,
      recentActivity: [],
      firstSeenAt,
      startedAt,
      completedAt: subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
      updatedAt,
    } satisfies RuntimeSubagent;
    return workflow === undefined
      ? [coordinator]
      : [coordinator, ...workflowMembersToRuntime(coordinator, workflow)];
  });
}

export function deriveWorkflowGroups(
  agents: ReadonlyArray<RuntimeSubagent>,
  resolve: MFunctionType = mFallback,
): ReadonlyArray<SubagentWorkflowGroup> {
  const workflows = agents
    .filter((agent) => agent.kind === "workflow")
    .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt) || a.id.localeCompare(b.id));
  const members = groupBy(
    agents.filter((agent) => agent.kind !== "workflow" && agent.parentAgentId !== null),
    (agent) => agent.parentAgentId!,
  );

  return workflows.map((workflow) => {
    const workflowMembers = Object.hasOwn(members, workflow.id) ? members[workflow.id]! : [];
    // Union, not either/or: the declared plan lags the members, because the
    // provider only admits a phase once something in it starts. Members seed
    // the map; the declared titles then overwrite whatever they guessed.
    const phaseTitles = new Map<number, string>();
    for (const member of workflowMembers) {
      if (member.phaseIndex === null) continue;
      phaseTitles.set(
        member.phaseIndex,
        member.phaseTitle ??
          phaseTitles.get(member.phaseIndex) ??
          resolve(msg("Phase {number}", { number: member.phaseIndex + 1 })),
      );
    }
    for (const phase of workflow.phases) phaseTitles.set(phase.index, phase.title);
    const knownPhases = Array.from(phaseTitles.entries())
      .map(([index, title]) => ({ index, title }))
      .sort((a, b) => a.index - b.index);

    const phases = knownPhases.map((phase) => {
      const phaseMembers = workflowMembers
        .filter((member) => member.phaseIndex === phase.index)
        .sort((a, b) => (a.agentIndex ?? 0) - (b.agentIndex ?? 0));
      const hasActiveMember = phaseMembers.some(
        // Idle members count as active for phase-liveness: a resumable Codex
        // member has not finished the phase.
        (member) => isActiveSubagentStatus(member.status) || member.status === "idle",
      );
      const settledCount = phaseMembers.filter((member) =>
        isTerminalSubagentStatus(member.status),
      ).length;
      const state: "pending" | "running" | "done" =
        phaseMembers.length === 0 ? "pending" : hasActiveMember ? "running" : "done";
      return {
        index: phase.index,
        title: phase.title,
        members: phaseMembers,
        state,
        settledCount,
      };
    });

    const unphasedMembers = workflowMembers
      .filter((member) => member.phaseIndex === null)
      .sort((a, b) => (a.agentIndex ?? 0) - (b.agentIndex ?? 0));

    return { workflow, phases, unphasedMembers };
  });
}

// Workflow scripts open with their `meta` export, after any leading comments.
// Each comment has one way to match, so a prompt of `////` divider lines cannot backtrack.
const WORKFLOW_SCRIPT_START =
  /^\s*(?:(?:\/\/[^\r\n\u2028\u2029]*(?:[\r\n\u2028\u2029]|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)\s*)*export\s+const\s+meta\b/;

/**
 * Whether a user message is the script a provider-native workflow runs. Servers mark every
 * subagent prompt either way; only threads recorded before the mark fall back to the text.
 */
export function isWorkflowScriptMessage(message: {
  readonly role: string;
  readonly text: string;
  readonly workflowScript?: boolean | undefined;
}): boolean {
  return (
    message.role === "user" && (message.workflowScript ?? WORKFLOW_SCRIPT_START.test(message.text))
  );
}

type ProjectedSubagent = Parameters<typeof projectedSubagentsToRuntime>[0][number] &
  Pick<OrchestrationV2Subagent, "driver" | "providerInstanceId">;

export interface WorkflowOpening {
  readonly messageId: string;
  readonly script: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly driver: OrchestrationV2Subagent["driver"] | null;
  readonly providerInstanceId: OrchestrationV2Subagent["providerInstanceId"] | null;
  /** Null until the parent thread's coordinator row is loaded. */
  readonly group: SubagentWorkflowGroup | null;
}

/**
 * The opening of a workflow coordinator's thread: its first user message is the workflow script,
 * shown as the workflow's plan. The coordinator row lives on the parent thread, so
 * `parentSubagents` is the parent projection's subagents, or null when it is not loaded.
 */
export function resolveWorkflowOpening(
  input: {
    readonly thread: Pick<OrchestrationV2AppThread, "id" | "lineage" | "creationSource">;
    readonly messages: ReadonlyArray<{
      readonly id: string;
      readonly role: string;
      readonly text: string;
      readonly workflowScript?: boolean | undefined;
    }>;
    readonly parentSubagents: ReadonlyArray<ProjectedSubagent> | null;
  },
  resolve: MFunctionType = mFallback,
): WorkflowOpening | null {
  if (!isProviderNativeSubagentThread(input.thread)) return null;
  const first = input.messages.find((message) => message.role === "user");
  if (first === undefined) return null;
  const coordinator = input.parentSubagents?.find(
    (subagent) => subagent.childThreadId === input.thread.id,
  );
  if (first.workflowScript === false) return null;
  if (coordinator?.workflow === undefined && !isWorkflowScriptMessage(first)) return null;
  return {
    messageId: first.id,
    script: first.text,
    name: coordinator?.workflow?.name ?? null,
    description: coordinator?.title ?? null,
    driver: coordinator?.driver ?? null,
    providerInstanceId: coordinator?.providerInstanceId ?? null,
    group:
      coordinator?.workflow === undefined
        ? null
        : (deriveWorkflowGroups(projectedSubagentsToRuntime([coordinator]), resolve)[0] ?? null),
  };
}

/**
 * The parent thread whose subagent rows describe this thread's workflow, or null when the thread
 * does not open with a workflow script. Gates loading the parent so ordinary subagent threads
 * never subscribe to their parent's detail.
 */
export function workflowOpeningParentThreadId(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "lineage" | "creationSource">;
  readonly messages: ReadonlyArray<Parameters<typeof isWorkflowScriptMessage>[0]>;
}): OrchestrationV2AppThread["id"] | null {
  if (!isProviderNativeSubagentThread(input.thread)) return null;
  const first = input.messages.find((message) => message.role === "user");
  return first !== undefined && isWorkflowScriptMessage(first)
    ? input.thread.lineage.parentThreadId
    : null;
}

export type SubagentStatusBucket = "working" | "completed" | "failed" | "stopped";

export interface SubagentStatusCounts {
  readonly total: number;
  readonly working: number;
  readonly completed: number;
  readonly failed: number;
  readonly stopped: number;
}

export const EMPTY_SUBAGENT_STATUS_COUNTS: SubagentStatusCounts = {
  total: 0,
  working: 0,
  completed: 0,
  failed: 0,
  stopped: 0,
};

const WORKING_SUBAGENT_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "queued",
  "pending",
  "running",
  "in_progress",
  "waiting",
  "blocked",
]);

const STOPPED_SUBAGENT_STATUSES: ReadonlySet<string> = new Set([
  "cancelled",
  "interrupted",
  "rolled_back",
  "idle",
]);

export function classifySubagentStatus(
  status: string | null | undefined,
): SubagentStatusBucket | null {
  if (status == null) return null;
  if (status === "completed") return "completed";
  if (status === "failed" || status === "error") return "failed";
  if (WORKING_SUBAGENT_STATUSES.has(status)) return "working";
  if (STOPPED_SUBAGENT_STATUSES.has(status)) return "stopped";
  return null;
}

export function addSubagentStatusCounts(
  left: SubagentStatusCounts,
  right: SubagentStatusCounts,
): SubagentStatusCounts {
  return {
    total: left.total + right.total,
    working: left.working + right.working,
    completed: left.completed + right.completed,
    failed: left.failed + right.failed,
    stopped: left.stopped + right.stopped,
  };
}

export function summarizeSubagentStatuses(
  statuses: ReadonlyArray<string | null | undefined>,
): SubagentStatusCounts {
  let working = 0;
  let completed = 0;
  let failed = 0;
  let stopped = 0;
  for (const status of statuses) {
    const bucket = classifySubagentStatus(status);
    if (bucket === "working") working += 1;
    else if (bucket === "completed") completed += 1;
    else if (bucket === "failed") failed += 1;
    else if (bucket === "stopped") stopped += 1;
  }
  return {
    total: statuses.length,
    working,
    completed,
    failed,
    stopped,
  };
}

function normalizeShellStatusToRuntime(status: string | null | undefined): RuntimeSubagentStatus {
  switch (status) {
    case "preparing":
    case "starting":
    case "queued":
    case "pending":
      return "pending";
    case "running":
    case "in_progress":
      return "running";
    case "waiting":
    case "blocked":
      return "waiting";
    case "idle":
      return "idle";
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
    case "rolled_back":
      return "interrupted";
    default:
      return "idle";
  }
}

export function shellTimingForSubagent(
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "status"
    | "activityRunStatus"
    | "activityRunStartedAt"
    | "latestRunStartedAt"
    | "latestRunCompletedAt"
  >,
): {
  readonly status: RuntimeSubagentStatus;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
} {
  const status = normalizeShellStatusToRuntime(shell.activityRunStatus ?? shell.status);
  const startedAt =
    shell.activityRunStatus != null
      ? (shell.activityRunStartedAt ?? shell.latestRunStartedAt ?? null)
      : (shell.latestRunStartedAt ?? shell.activityRunStartedAt ?? null);
  const completedAt = shell.activityRunStatus != null ? null : (shell.latestRunCompletedAt ?? null);
  return {
    status,
    startedAt: startedAt ? DateTime.formatIso(startedAt) : null,
    completedAt: completedAt ? DateTime.formatIso(completedAt) : null,
  };
}

/**
 * Surfaces real execution details available on a thread shell without guessing
 * completion percentages. Returns null when no concrete detail is reported.
 */
export function formatShellExecutionDetails(
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "status"
    | "activityRunStatus"
    | "lastError"
    | "pendingRuntimeRequest"
    | "blockedOnThreadWait"
    | "pendingBackgroundTasks"
  >,
  resolve: MFunctionType = mFallback,
): string | null {
  const parts: string[] = [];
  const effectiveStatus = shell.activityRunStatus ?? shell.status;
  const errorText = shell.lastError?.trim();
  if (effectiveStatus === "failed" && errorText) {
    parts.push(errorText);
  }
  if (shell.pendingRuntimeRequest !== null && shell.pendingRuntimeRequest !== undefined) {
    parts.push(resolve(msg("Waiting for input")));
  } else if (shell.blockedOnThreadWait === true) {
    parts.push(resolve(msg("Waiting on subagent")));
  }
  const backgroundTaskCount = shell.pendingBackgroundTasks?.length ?? 0;
  if (backgroundTaskCount > 0) {
    parts.push(
      resolve(
        msg("{count, plural, one {{count} background task} other {{count} background tasks}}", {
          count: backgroundTaskCount,
        }),
      ),
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function formatSubagentStatusSummary(
  counts: SubagentStatusCounts,
  resolve: MFunctionType = mFallback,
): string | null {
  if (counts.total === 0) return null;
  const parts = [
    ...(counts.working > 0
      ? [resolve(WORKFLOW_AGENT_COUNTS.working, { count: counts.working })]
      : []),
    ...(counts.completed > 0
      ? [resolve(WORKFLOW_AGENT_COUNTS.done, { count: counts.completed })]
      : []),
    ...(counts.failed > 0 ? [resolve(WORKFLOW_AGENT_COUNTS.failed, { count: counts.failed })] : []),
    ...(counts.stopped > 0
      ? [resolve(WORKFLOW_AGENT_COUNTS.stopped, { count: counts.stopped })]
      : []),
  ];
  if (parts.length > 0) return parts.join(" · ");
  return resolve(
    msg("{count, plural, one {{count} agent} other {{count} agents}}", { count: counts.total }),
  );
}

const WORKFLOW_AGENT_COUNTS = {
  working: msg("{count} working"),
  done: msg("{count} done"),
  failed: msg("{count} failed"),
  stopped: msg("{count} stopped"),
};

/** The opening block's heading: the workflow, what it does, and how its agents stand. */
export function workflowOpeningHeadline(
  opening: WorkflowOpening,
  resolve: MFunctionType = mFallback,
): {
  readonly title: string;
  readonly description: string | null;
  readonly agents: string | null;
} {
  const title = opening.name ?? opening.description ?? resolve(msg("Workflow"));
  const members =
    opening.group === null
      ? []
      : [
          ...opening.group.phases.flatMap((phase) => phase.members),
          ...opening.group.unphasedMembers,
        ];
  const counts = summarizeSubagentStatuses(
    members.map((member) =>
      isTerminalSubagentStatus(member.status)
        ? member.status === "completed"
          ? "completed"
          : member.status === "failed"
            ? "failed"
            : "cancelled"
        : "running",
    ),
  );
  const summary = formatSubagentStatusSummary(counts, resolve);
  const agents =
    members.length === 0
      ? null
      : [
          resolve(
            msg("{count, plural, one {{count} agent} other {{count} agents}}", {
              count: members.length,
            }),
          ),
          ...(summary === null ? [] : [summary]),
        ].join(" · ");
  return {
    title,
    description:
      opening.description !== null && opening.description !== title ? opening.description : null,
    agents,
  };
}
