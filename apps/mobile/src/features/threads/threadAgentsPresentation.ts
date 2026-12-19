import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
  subagentCardDetail,
  subagentDetailPreview,
} from "@egresscode/client-runtime/state/subagent-display";
import {
  classifySubagentStatus,
  formatShellExecutionDetails,
  formatSubagentStatusSummary,
  isActiveSubagentStatus,
  shellTimingForSubagent,
  type RuntimeSubagent,
  type RuntimeSubagentStatus,
  type SubagentWorkflowGroup,
} from "@egresscode/client-runtime/state/subagentRuntime";
import type { ThreadStructure } from "@egresscode/client-runtime/state/models";
import {
  deriveNestedSubagentTree,
  deriveThreadRelationshipGraph,
  indexNestedSubagentNodes,
  sumNestedSubagentCounts,
  type NestedSubagentNode,
  type ThreadRelationshipGraph,
} from "@egresscode/client-runtime/state/thread-relationships";
import { REASONING_EFFORT_OPTION_IDS } from "@egresscode/client-runtime/state/thread-execution";
import {
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
  ThreadId,
} from "@egresscode/contracts";
import { resolveSelectableModel } from "@egresscode/shared/model";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { scopedThreadKey } from "../../lib/scopedEntities";

const PROMPT_TITLE_LIMIT = 80;

export type SubagentRowTone = "working" | "completed" | "failed" | "stopped";

export interface SubagentRowPresentation {
  readonly title: string;
  readonly detail: string | null;
  readonly statusLabel: string;
  readonly tone: SubagentRowTone;
  readonly live: boolean;
  readonly canOpenThread: boolean;
  /** The linked environment the task runs in, when it runs in one. */
  readonly runsOn: string | null;
}

/**
 * Where an agent's thread opens: here, or in the linked environment that runs
 * it. Null when there is no thread, or this app is not connected to that
 * environment.
 */
export function subagentThreadTarget(
  subagent: Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">,
  environmentId: EnvironmentId,
  isKnownEnvironment: (environmentId: EnvironmentId) => boolean,
): { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null {
  if (subagent.childThreadId !== null) {
    return { environmentId, threadId: subagent.childThreadId };
  }
  const remote = subagent.remoteChild;
  return remote !== undefined && isKnownEnvironment(remote.environmentId)
    ? { environmentId: remote.environmentId, threadId: remote.threadId }
    : null;
}

function rowTitle(
  subagent: Pick<OrchestrationV2Subagent, "title" | "prompt">,
  resolve: MessageResolver,
): string {
  const title = subagent.title?.trim();
  if (title) return formatSubagentDisplayTitle(title);
  const prompt = subagent.prompt.trim();
  if (prompt.length === 0) return resolve(msg("Subagent"));
  return prompt.length > PROMPT_TITLE_LIMIT
    ? `${prompt.slice(0, PROMPT_TITLE_LIMIT - 3)}...`
    : prompt;
}

function rowTone(status: OrchestrationV2Subagent["status"]): SubagentRowTone {
  if (isActiveSubagentStatus(status)) return "working";
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "stopped";
}

function rowStatusLabel(
  status: OrchestrationV2Subagent["status"],
  resolve: MessageResolver,
): string {
  switch (status) {
    case "pending":
    case "running":
      return resolve(msg("Working", { $context: "agent status" }));
    case "waiting":
      return resolve(msg("Waiting", { $context: "agent status" }));
    case "idle":
      return resolve(msg("Idle", { $context: "agent status" }));
    case "completed":
      return resolve(msg("Completed", { $context: "agent status" }));
    case "failed":
      return resolve(msg("Failed", { $context: "agent status" }));
    case "cancelled":
      return resolve(msg("Cancelled", { $context: "agent status" }));
    case "interrupted":
      return resolve(msg("Interrupted", { $context: "agent status" }));
  }
}

export function resolveSubagentRowPresentation(
  subagent: Pick<
    OrchestrationV2Subagent,
    "title" | "prompt" | "status" | "progress" | "result" | "childThreadId" | "remoteChild"
  >,
  canOpenRemote = false,
  resolve: MessageResolver = m,
): SubagentRowPresentation {
  const live = isActiveSubagentStatus(subagent.status);
  return {
    title: rowTitle(subagent, resolve),
    detail: subagentDetailPreview(subagent),
    statusLabel: rowStatusLabel(subagent.status, resolve),
    tone: rowTone(subagent.status),
    live,
    canOpenThread:
      subagent.childThreadId !== null || (subagent.remoteChild !== undefined && canOpenRemote),
    runsOn: subagent.remoteChild?.label ?? null,
  };
}

export type WorkflowRailTone = SubagentRowTone | "queued";

export interface WorkflowRailItem {
  readonly key: string;
  readonly title: string;
  readonly members: ReadonlyArray<RuntimeSubagent>;
  readonly completedCount: number;
  readonly tone: WorkflowRailTone;
}

function railTone(members: ReadonlyArray<RuntimeSubagent>): WorkflowRailTone {
  if (members.every((member) => member.status === "pending")) return "queued";
  if (members.some((member) => isActiveSubagentStatus(member.status) || member.status === "idle")) {
    return "working";
  }
  if (members.some((member) => member.status === "failed")) return "failed";
  return members.every((member) => member.status === "completed") ? "completed" : "stopped";
}

export function workflowRail(
  group: SubagentWorkflowGroup,
  resolve: MessageResolver = m,
): ReadonlyArray<WorkflowRailItem> {
  const items = group.phases.map((phase) => ({
    key: String(phase.index),
    title: phase.title,
    members: phase.members,
  }));
  if (group.unphasedMembers.length > 0) {
    items.push({
      key: "unphased",
      title:
        items.length === 0
          ? resolve(msg("Agents"))
          : resolve(msg("Other", { $context: "group of agents outside any workflow phase" })),
      members: group.unphasedMembers,
    });
  }
  return items.map((item) => ({
    ...item,
    completedCount: item.members.filter((member) => member.status === "completed").length,
    tone: railTone(item.members),
  }));
}

export function nextWorkflowSelection(
  rail: ReadonlyArray<WorkflowRailItem>,
  selected: string | null,
  tapped?: string,
): string | null {
  const open = rail.some((item) => item.key === selected) ? selected : null;
  if (tapped !== undefined) return tapped === open ? null : tapped;
  if (open !== null) return null;
  const filled = rail.filter((item) => item.members.length > 0);
  return (
    (
      filled.find((item) => item.tone === "working") ??
      filled.find((item) => item.tone === "failed") ??
      filled.at(-1)
    )?.key ?? null
  );
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function workflowMemberMetadata(
  member: Pick<RuntimeSubagent, "model" | "effort" | "speed">,
  provider: Pick<ServerProvider, "driver" | "models"> | undefined,
  resolve: MessageResolver = m,
) {
  const model = member.model?.trim()
    ? resolveSubagentMetadata({ model: member.model, provider }, resolve).modelLabel
    : null;
  const slug = provider
    ? resolveSelectableModel(provider.driver, member.model, provider.models)
    : null;
  const effortChoice = provider?.models
    .find((candidate) => candidate.slug === slug)
    ?.capabilities?.optionDescriptors?.flatMap((descriptor) =>
      descriptor.type === "select" && REASONING_EFFORT_OPTION_IDS.includes(descriptor.id)
        ? descriptor.options
        : [],
    )
    .find((option) => option.id === member.effort);
  return {
    model,
    effort: member.effort ? (effortChoice?.label ?? capitalize(member.effort)) : null,
    speed: member.speed ? capitalize(member.speed) : null,
    fast: member.speed === "fast",
  };
}

export function workflowMemberDetail(
  member: Pick<RuntimeSubagent, "status" | "progress" | "result" | "error">,
) {
  return {
    detail: subagentCardDetail(subagentDetailPreview(member)),
    error: member.status === "failed" ? subagentCardDetail(member.error) : null,
  };
}

export function resolveSubagentStopTarget(
  subagent: Pick<
    OrchestrationV2Subagent,
    | "id"
    | "threadId"
    | "childThreadId"
    | "status"
    | "origin"
    | "driver"
    | "runId"
    | "nativeTaskRef"
    | "workflow"
  >,
) {
  if (!isActiveSubagentStatus(subagent.status)) return null;
  if (subagent.workflow !== undefined) {
    return subagent.status === "running" &&
      subagent.origin === "provider_native" &&
      subagent.driver === "claudeAgent" &&
      Boolean(subagent.nativeTaskRef?.nativeId)
      ? {
          kind: "workflow" as const,
          input: { threadId: subagent.threadId, subagentId: subagent.id },
        }
      : null;
  }
  if (subagent.origin === "app_owned" && subagent.childThreadId !== null) {
    return {
      kind: "subagent" as const,
      input: { threadId: subagent.threadId, subagentId: subagent.id },
    };
  }
  if (
    subagent.origin === "provider_native" &&
    subagent.driver === "claudeAgent" &&
    subagent.runId !== null &&
    subagent.nativeTaskRef?.strength === "strong" &&
    subagent.nativeTaskRef.nativeId !== null
  ) {
    return {
      kind: "subagent" as const,
      input: { threadId: subagent.threadId, subagentId: subagent.id },
    };
  }
  return null;
}

export interface NestedSubagentRowPresentation {
  readonly title: string;
  readonly statusLabel: string;
  readonly tone: SubagentRowTone;
  readonly detail: string | null;
  readonly nestedSummary: string | null;
  readonly live: boolean;
  readonly timing: {
    readonly status: RuntimeSubagentStatus;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  } | null;
  readonly canOpenThread: boolean;
}

function shellStatusLabel(status: string | null, resolve: MessageResolver): string {
  switch (status) {
    case "preparing":
    case "starting":
    case "queued":
    case "pending":
    case "running":
    case "in_progress":
      return resolve(msg("Working", { $context: "agent status" }));
    case "waiting":
    case "blocked":
      return resolve(msg("Waiting", { $context: "agent status" }));
    case "idle":
      return resolve(msg("Idle", { $context: "agent status" }));
    case "completed":
      return resolve(msg("Completed", { $context: "agent status" }));
    case "failed":
    case "error":
      return resolve(msg("Failed", { $context: "agent status" }));
    case "cancelled":
      return resolve(msg("Cancelled", { $context: "agent status" }));
    case "interrupted":
    case "rolled_back":
      return resolve(msg("Interrupted", { $context: "agent status" }));
    default:
      return resolve(msg("Unknown", { $context: "agent status" }));
  }
}

function shellRowTone(status: string | null): SubagentRowTone {
  if (
    status === "preparing" ||
    status === "starting" ||
    status === "queued" ||
    status === "pending" ||
    status === "running" ||
    status === "in_progress" ||
    status === "waiting" ||
    status === "blocked"
  ) {
    return "working";
  }
  if (status === "completed") return "completed";
  if (status === "failed" || status === "error") return "failed";
  return "stopped";
}

export function resolveNestedSubagentRowPresentation(
  node: Pick<NestedSubagentNode, "threadId" | "status" | "descendantCounts">,
  thread: OrchestrationV2ThreadShell | null,
  resolve: MessageResolver = m,
): NestedSubagentRowPresentation {
  const title = thread?.title?.trim()
    ? formatSubagentDisplayTitle(thread.title.trim())
    : resolve(msg("Subagent"));
  const status = node.status ?? (thread ? (thread.activityRunStatus ?? thread.status) : null);
  const timing = thread ? shellTimingForSubagent(thread) : null;
  return {
    title,
    statusLabel: shellStatusLabel(status, resolve),
    tone: shellRowTone(status),
    detail: thread ? formatShellExecutionDetails(thread, resolve) : null,
    nestedSummary: formatSubagentStatusSummary(node.descendantCounts, resolve),
    live: timing !== null && isActiveSubagentStatus(timing.status),
    timing,
    canOpenThread: thread !== null,
  };
}

export interface MobileNestedSubagentsState {
  readonly graph: ThreadRelationshipGraph;
  readonly nestedNodesByThreadId: ReadonlyMap<ThreadId, NestedSubagentNode>;
  readonly workflowMemberThreadIds: ReadonlySet<ThreadId>;
  readonly nestedTreeSummary: string | null;
  readonly hasLiveNested: boolean;
}

export function filterVisibleNestedChildren(
  node: Pick<NestedSubagentNode, "children"> | undefined,
  excludedThreadIds: ReadonlySet<ThreadId>,
): ReadonlyArray<NestedSubagentNode> {
  if (!node) return [];
  return excludedThreadIds.size === 0
    ? node.children
    : node.children.filter((child) => !excludedThreadIds.has(child.threadId));
}

function collectDisplayedRoots(
  nodes: ReadonlyArray<NestedSubagentNode>,
  displayedThreadIds: ReadonlySet<ThreadId>,
): ReadonlyArray<NestedSubagentNode> {
  const roots: NestedSubagentNode[] = [];
  for (const node of nodes) {
    if (displayedThreadIds.has(node.threadId)) {
      roots.push(node);
    } else {
      roots.push(...collectDisplayedRoots(node.children, displayedThreadIds));
    }
  }
  return roots;
}

export function deriveMobileNestedSubagents(input: {
  readonly environmentId: EnvironmentId;
  readonly rootThreadId: ThreadId;
  readonly subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "childThreadId">>;
  readonly workflowGroups: ReadonlyMap<string, SubagentWorkflowGroup>;
  readonly environmentShells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly hiddenKeys: ReadonlySet<string>;
  readonly projection: ThreadStructure | null;
  readonly resolve?: MessageResolver;
}): MobileNestedSubagentsState {
  const resolve = input.resolve ?? m;
  const workflowMemberThreadIds = new Set<ThreadId>();
  for (const group of input.workflowGroups.values()) {
    for (const phase of group.phases) {
      for (const member of phase.members) {
        if (member.childThreadId !== null) {
          workflowMemberThreadIds.add(ThreadId.make(member.childThreadId));
        }
      }
    }
    for (const member of group.unphasedMembers) {
      if (member.childThreadId !== null) {
        workflowMemberThreadIds.add(ThreadId.make(member.childThreadId));
      }
    }
  }
  const displayedThreadIds = new Set<ThreadId>(workflowMemberThreadIds);
  for (const subagent of input.subagents) {
    if (subagent.childThreadId !== null) {
      displayedThreadIds.add(subagent.childThreadId);
    }
  }
  const graph = deriveThreadRelationshipGraph({
    threads: input.environmentShells,
    projection: input.projection,
  });
  // Keep workflow members in traversal so their exclusive non-workflow descendants stay reachable.
  const tree = deriveNestedSubagentTree({
    graph,
    rootThreadId: input.rootThreadId,
    includeThread: (threadId) =>
      !input.hiddenKeys.has(scopedThreadKey(input.environmentId, threadId)),
  });
  const nestedNodesByThreadId = indexNestedSubagentNodes(tree);
  const displayedRoots = collectDisplayedRoots(tree, displayedThreadIds);
  const displayedIndex = indexNestedSubagentNodes(displayedRoots);
  let anyNested = false;
  let hasLiveNested = false;
  for (const node of displayedIndex.values()) {
    if (node.depth >= 2 && !workflowMemberThreadIds.has(node.threadId)) {
      anyNested = true;
      if (classifySubagentStatus(node.status) === "working") {
        hasLiveNested = true;
      }
    }
  }
  return {
    graph,
    nestedNodesByThreadId,
    workflowMemberThreadIds,
    nestedTreeSummary: anyNested
      ? formatSubagentStatusSummary(sumNestedSubagentCounts(displayedRoots), resolve)
      : null,
    hasLiveNested,
  };
}
