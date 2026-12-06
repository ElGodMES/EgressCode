import {
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  type SpecialistAgentRoleId,
  type ThreadId,
} from "@egresscode/contracts";
import { MAX_LINEAGE_DEPTH } from "@egresscode/shared/scratchpad";
import * as Effect from "effect/Effect";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import {
  delegatedRoleFromPrompt,
  isIndependentReviewerRole,
  isReadOnlySpecialistRole,
  resolveSpecialistRoleId,
} from "./delegatedTaskModes.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

export type DelegatedLineageRole = "inspector" | "planner" | "coder" | "designer" | "reviewer";

export type DelegatedToolAccessRole = DelegatedLineageRole | SpecialistAgentRoleId;

type LineageThread = Pick<OrchestrationV2ThreadShell, "id" | "title" | "lineage" | "delegatedFrom">;
type LineageThreads = Pick<ThreadManagementService["Service"], "getThreadRecords">;
type LineageEvidence =
  | { readonly task: OrchestrationV2Subagent; readonly title: string | null }
  | { readonly prompt: string; readonly title: string | null };

interface HopRole {
  readonly role: DelegatedToolAccessRole | undefined;
  /** False when only a mutable display title named the role: it restricts but never grants. */
  readonly grantsAuthority: boolean;
}

const isExplicitRole = (role: string | undefined) => role !== undefined && role !== "general";

const nonEmptyTitle = (title: string | null | undefined) =>
  title === undefined || title === null || title.trim().length === 0 ? undefined : title;

const titleSpecialist = (title: string) => resolveSpecialistRoleId(undefined, undefined, title);

/** Maps a launch role and its specialist to the lane or specialist the hop runs as. */
function laneRole(
  role: string | undefined,
  specialist: SpecialistAgentRoleId | undefined,
): DelegatedToolAccessRole | undefined {
  if (role === "inspector" || role === "planner") return role;
  if (isReadOnlySpecialistRole(specialist)) return specialist;
  switch (role) {
    case "review":
      return "reviewer";
    case "test":
      return "test-engineer";
    case "coder":
    case "implementation":
      return "coder";
    case "designer":
    case "design":
      return "designer";
  }
  return specialist === "implementer" ||
    specialist === "integration-specialist" ||
    specialist === "debugger"
    ? "coder"
    : specialist;
}

/** A legacy task title narrows a read-only role to another one without gaining reviewer status. */
function narrowedReadOnlySpecialist(
  base: SpecialistAgentRoleId | undefined,
  taskTitle: string | undefined,
): SpecialistAgentRoleId | undefined {
  if (taskTitle === undefined || !isReadOnlySpecialistRole(base)) return base;
  const narrowed = titleSpecialist(taskTitle);
  return isReadOnlySpecialistRole(narrowed) &&
    (isIndependentReviewerRole(base) || !isIndependentReviewerRole(narrowed))
    ? narrowed
    : base;
}

/**
 * Precedence: stored assignment (including `general`), then the immutable launch prompt (marker,
 * prefix, header, or built-in brief), then the immutable legacy task title. A mutable or
 * inherited thread title is a last resort that only names read-only or reviewer roles.
 */
function hopRole(evidence: LineageEvidence): HopRole {
  const task = "task" in evidence ? evidence.task : undefined;
  if (task?.assignedRole !== undefined) {
    const assigned = task.assignedRole;
    return { role: laneRole(assigned, resolveSpecialistRoleId(assigned)), grantsAuthority: true };
  }
  const prompt = "task" in evidence ? evidence.task.prompt : evidence.prompt;
  const promptRole = delegatedRoleFromPrompt(prompt);
  if (promptRole === "inspector" || promptRole === "planner") {
    return { role: promptRole, grantsAuthority: true };
  }
  const taskTitle = nonEmptyTitle(task?.title);
  const promptSpecialist = resolveSpecialistRoleId(promptRole, prompt);
  if (isExplicitRole(promptRole) || promptSpecialist !== undefined) {
    const specialist = narrowedReadOnlySpecialist(promptSpecialist, taskTitle);
    return { role: laneRole(promptRole, specialist), grantsAuthority: true };
  }
  if (taskTitle !== undefined) {
    return { role: laneRole(undefined, titleSpecialist(taskTitle)), grantsAuthority: true };
  }
  const displayTitle = nonEmptyTitle(evidence.title);
  const restricted = displayTitle === undefined ? undefined : titleSpecialist(displayTitle);
  const restricts = isReadOnlySpecialistRole(restricted) || restricted === "test-engineer";
  return { role: restricts ? restricted : undefined, grantsAuthority: false };
}

const TOOL_ACCESS_LANES = new Set<string>(["inspector", "planner", "coder", "designer"]);

const toolAccessRole = (role: DelegatedToolAccessRole | undefined) =>
  role !== undefined && (TOOL_ACCESS_LANES.has(role) || isReadOnlySpecialistRole(role))
    ? role
    : undefined;

const isIndependentReviewerLane = (role: DelegatedToolAccessRole | undefined) =>
  role !== undefined && !TOOL_ACCESS_LANES.has(role) && isIndependentReviewerRole(role);

const lineageDenied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Unable to verify the caller's delegated role.",
  });

const someDelegatedLineageEvidence = Effect.fn("DelegatedRoleLineage.someEvidence")(function* (
  threads: LineageThreads,
  caller: LineageThread,
  matches: (evidence: LineageEvidence) => boolean,
): Effect.fn.Return<boolean, OrchestratorMcpFailure> {
  let child = caller;
  const visited = new Set<ThreadId>([child.id]);
  for (let depth = 0; depth <= MAX_LINEAGE_DEPTH; depth++) {
    if (child.delegatedFrom != null) {
      // Linked delegates have no local parent task. The launch prompt is the first user message.
      const { messages } = yield* threads
        .getThreadRecords(child.id, ["messages"], { messageRoles: ["user"] })
        .pipe(Effect.mapError(lineageDenied));
      const openingMessage = messages[0];
      if (openingMessage === undefined) return yield* lineageDenied();
      return matches({ prompt: openingMessage.text, title: child.title });
    }
    if (child.lineage?.relationshipToParent !== "subagent") return false;
    const parentThreadId = child.lineage.parentThreadId;
    if (parentThreadId == null || depth === MAX_LINEAGE_DEPTH || visited.has(parentThreadId)) {
      return yield* lineageDenied();
    }
    visited.add(parentThreadId);

    const childId = child.id;
    const parent = yield* threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentChildThreadIds: [childId] })
      .pipe(Effect.mapError(lineageDenied));
    const parentTask = parent.subagents.find((task) => task.childThreadId === childId);
    if (parentTask === undefined) return yield* lineageDenied();
    if (matches({ task: parentTask, title: child.title })) return true;
    child = parent.thread;
  }
  return yield* lineageDenied();
});

export const isIndependentReviewerInLineage = (threads: LineageThreads, caller: LineageThread) =>
  someDelegatedLineageEvidence(threads, caller, (evidence) =>
    isIndependentReviewerLane(hopRole(evidence).role),
  );

export interface DelegatedLineageAccess {
  readonly roles: readonly DelegatedToolAccessRole[];
  /** Zero-chat-context isolation; a display title alone may impose it. */
  readonly isIndependentReviewer: boolean;
  /** Reviewer verification authority; only persisted launch facts grant it. */
  readonly canVerifyAsReviewer: boolean;
}

/**
 * Reads the caller's lineage once and derives its tool-access roles and reviewer status from
 * the same authoritative role evidence at every hop.
 */
export const resolveDelegatedLineageAccess = Effect.fn("DelegatedRoleLineage.resolveAccess")(
  function* (
    scope: Pick<McpInvocationScope, "thread">,
    threads: LineageThreads,
    caller?: LineageThread,
  ): Effect.fn.Return<DelegatedLineageAccess, OrchestratorMcpFailure> {
    if (scope.thread === undefined) {
      return { roles: [], isIndependentReviewer: false, canVerifyAsReviewer: false };
    }
    const child =
      caller ??
      (yield* threads
        .getThreadRecords(scope.thread.threadId, [])
        .pipe(Effect.mapError(lineageDenied))).thread;

    const roles: DelegatedToolAccessRole[] = [];
    let isIndependentReviewer = false;
    let canVerifyAsReviewer = false;
    yield* someDelegatedLineageEvidence(threads, child, (evidence) => {
      const { role, grantsAuthority } = hopRole(evidence);
      const assigned = toolAccessRole(role);
      if (assigned !== undefined) roles.push(assigned);
      if (isIndependentReviewerLane(role)) {
        isIndependentReviewer = true;
        if (grantsAuthority) canVerifyAsReviewer = true;
      }
      return false;
    });
    return { roles, isIndependentReviewer, canVerifyAsReviewer };
  },
);

export const resolveDelegatedToolAccessRoles = Effect.fn("DelegatedRoleLineage.resolveAccessRoles")(
  function* (
    scope: Pick<McpInvocationScope, "thread">,
    threads: LineageThreads,
    caller?: LineageThread,
  ): Effect.fn.Return<readonly DelegatedToolAccessRole[], OrchestratorMcpFailure> {
    return (yield* resolveDelegatedLineageAccess(scope, threads, caller)).roles;
  },
);

export const resolveCallerDelegatedRole = Effect.fn("DelegatedRoleLineage.resolveCaller")(
  function* (
    scope: Pick<McpInvocationScope, "thread">,
    threads: LineageThreads,
    caller?: LineageThread,
  ): Effect.fn.Return<DelegatedLineageRole | undefined, OrchestratorMcpFailure> {
    const roles = yield* resolveDelegatedToolAccessRoles(scope, threads, caller);
    if (roles.includes("inspector")) return "inspector";
    const specialist = roles.findLast((role) => isReadOnlySpecialistRole(role));
    if (specialist !== undefined) {
      return specialist === "reviewer" || specialist === "security-reviewer"
        ? "reviewer"
        : "inspector";
    }
    if (roles.includes("planner")) return "planner";
    const role = roles[0];
    return role === "coder" || role === "designer" ? role : undefined;
  },
);
