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

interface RoleEvidence {
  readonly role: string | undefined;
  readonly prompt: string | undefined;
  readonly title: string | undefined;
  readonly stored: boolean;
}

const isExplicitRole = (role: string | undefined) => role !== undefined && role !== "general";

/**
 * A title only names the role when no stored or prompt role exists. A legacy local task's own
 * title may still narrow an explicit read-only role to another read-only specialist, but a
 * linked title can be inherited from the parent thread and never overrides the prompt.
 */
function titleEvidence(
  role: string | undefined,
  prompt: string,
  title: string | null | undefined,
  surface: "local" | "linked",
): string | undefined {
  if (title === undefined || title === null) return undefined;
  if (!isExplicitRole(role)) return title;
  if (surface === "linked" || role === "inspector" || role === "planner") return undefined;
  return isReadOnlySpecialistRole(resolveSpecialistRoleId(role, prompt)) &&
    isReadOnlySpecialistRole(resolveSpecialistRoleId(role, prompt, title))
    ? title
    : undefined;
}

/** Stored assignment first, then the explicit prompt role, then title evidence. */
function authoritativeRoleEvidence(evidence: LineageEvidence): RoleEvidence {
  if ("task" in evidence) {
    const { task } = evidence;
    if (task.assignedRole !== undefined) {
      return { role: task.assignedRole, prompt: undefined, title: undefined, stored: true };
    }
    const role = delegatedRoleFromPrompt(task.prompt);
    return {
      role,
      prompt: task.prompt,
      title: titleEvidence(role, task.prompt, task.title ?? evidence.title, "local"),
      stored: false,
    };
  }
  const role = delegatedRoleFromPrompt(evidence.prompt);
  return {
    role,
    prompt: evidence.prompt,
    title: titleEvidence(role, evidence.prompt, evidence.title, "linked"),
    stored: false,
  };
}

function activeRole({
  role,
  prompt,
  title,
  stored,
}: RoleEvidence): DelegatedToolAccessRole | undefined {
  if (role === "inspector" || role === "planner") return role;
  if (
    stored &&
    (role === "implementer" || role === "integration-specialist" || role === "debugger")
  ) {
    return "coder";
  }
  const specialist = resolveSpecialistRoleId(role, prompt, title);
  if (isReadOnlySpecialistRole(specialist)) return specialist;
  switch (role) {
    case "review":
      return "reviewer";
    case "coder":
    case "implementation":
      return "coder";
    case "designer":
    case "design":
      return "designer";
    default:
      return undefined;
  }
}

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

function isIndependentReviewerEvidence({ role, prompt, title }: RoleEvidence) {
  if (role === "inspector" || role === "planner") return false;
  return isIndependentReviewerRole(role, prompt, title);
}

export const isIndependentReviewerInLineage = (threads: LineageThreads, caller: LineageThread) =>
  someDelegatedLineageEvidence(threads, caller, (evidence) =>
    isIndependentReviewerEvidence(authoritativeRoleEvidence(evidence)),
  );

interface DelegatedLineageAccess {
  readonly roles: readonly DelegatedToolAccessRole[];
  readonly isIndependentReviewer: boolean;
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
    if (scope.thread === undefined) return { roles: [], isIndependentReviewer: false };
    const child =
      caller ??
      (yield* threads
        .getThreadRecords(scope.thread.threadId, [])
        .pipe(Effect.mapError(lineageDenied))).thread;

    const roles: DelegatedToolAccessRole[] = [];
    let isIndependentReviewer = false;
    yield* someDelegatedLineageEvidence(threads, child, (evidence) => {
      const roleEvidence = authoritativeRoleEvidence(evidence);
      const assigned = activeRole(roleEvidence);
      if (assigned !== undefined) roles.push(assigned);
      if (isIndependentReviewerEvidence(roleEvidence)) isIndependentReviewer = true;
      return false;
    });
    return { roles, isIndependentReviewer };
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
