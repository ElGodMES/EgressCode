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
  delegatedRoleEvidence,
  isIndependentReviewerRole,
  isIndependentReviewerTask,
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

function activeRole(
  prompt: string | undefined,
  title?: string | null,
  role = delegatedRoleFromPrompt(prompt),
): DelegatedToolAccessRole | undefined {
  if (role === "inspector" || role === "planner") return role;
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

export const isIndependentReviewerInLineage = (threads: LineageThreads, caller: LineageThread) =>
  someDelegatedLineageEvidence(threads, caller, (evidence) =>
    "task" in evidence
      ? isIndependentReviewerTask(evidence.task, evidence.task.title ?? evidence.title)
      : isIndependentReviewerRole(
          delegatedRoleFromPrompt(evidence.prompt),
          evidence.prompt,
          evidence.title,
        ),
  );

function activeTaskRole(task: OrchestrationV2Subagent): DelegatedToolAccessRole | undefined {
  const { assignedRole } = task;
  if (
    assignedRole === "implementer" ||
    assignedRole === "integration-specialist" ||
    assignedRole === "debugger"
  ) {
    return "coder";
  }
  const { prompt, title, role } = delegatedRoleEvidence(task);
  return activeRole(prompt, title, role);
}

export const resolveDelegatedToolAccessRoles = Effect.fn("DelegatedRoleLineage.resolveAccessRoles")(
  function* (
    scope: Pick<McpInvocationScope, "thread">,
    threads: LineageThreads,
    caller?: LineageThread,
  ): Effect.fn.Return<readonly DelegatedToolAccessRole[], OrchestratorMcpFailure> {
    if (scope.thread === undefined) return [];
    const child =
      caller ??
      (yield* threads
        .getThreadRecords(scope.thread.threadId, [])
        .pipe(Effect.mapError(lineageDenied))).thread;

    const roles: DelegatedToolAccessRole[] = [];
    yield* someDelegatedLineageEvidence(threads, child, (evidence) => {
      const assigned =
        "task" in evidence ? activeTaskRole(evidence.task) : activeRole(evidence.prompt);
      if (assigned !== undefined) roles.push(assigned);
      return false;
    });
    return roles;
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
