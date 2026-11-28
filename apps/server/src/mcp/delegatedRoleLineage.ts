import {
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
  isReadOnlySpecialistRole,
  resolveSpecialistRoleId,
} from "./delegatedTaskModes.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

export type DelegatedLineageRole = "inspector" | "planner" | "coder" | "designer" | "reviewer";

export type DelegatedToolAccessRole = DelegatedLineageRole | SpecialistAgentRoleId;

type LineageThread = Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "delegatedFrom">;
type LineageThreads = Pick<ThreadManagementService["Service"], "getThreadRecords">;

function activeRole(
  prompt: string | undefined,
  title?: string | null,
): DelegatedToolAccessRole | undefined {
  const role = delegatedRoleFromPrompt(prompt);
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

export const resolveDelegatedToolAccessRoles = Effect.fn("DelegatedRoleLineage.resolveAccessRoles")(
  function* (
    scope: Pick<McpInvocationScope, "thread">,
    threads: LineageThreads,
    caller?: LineageThread,
  ): Effect.fn.Return<readonly DelegatedToolAccessRole[], OrchestratorMcpFailure> {
    if (scope.thread === undefined) return [];
    let child: LineageThread =
      caller ??
      (yield* threads
        .getThreadRecords(scope.thread.threadId, [])
        .pipe(Effect.mapError(lineageDenied))).thread;

    const roles: DelegatedToolAccessRole[] = [];
    const visited = new Set<ThreadId>([child.id]);
    for (let depth = 0; depth <= MAX_LINEAGE_DEPTH; depth++) {
      if (child.delegatedFrom != null) {
        // Linked delegates have no local parent task. The launch prompt is the first user message.
        const { messages } = yield* threads
          .getThreadRecords(child.id, ["messages"], { messageRoles: ["user"] })
          .pipe(Effect.mapError(lineageDenied));
        const openingMessage = messages[0];
        if (openingMessage === undefined) return yield* lineageDenied();
        const linkedRole = activeRole(openingMessage.text);
        if (linkedRole !== undefined) roles.push(linkedRole);
        return roles;
      }
      const relationshipToParent = child.lineage?.relationshipToParent;
      const parentThreadId = child.lineage?.parentThreadId ?? null;
      if (relationshipToParent !== "subagent" || parentThreadId === null) return roles;
      if (depth === MAX_LINEAGE_DEPTH || visited.has(parentThreadId)) return yield* lineageDenied();
      visited.add(parentThreadId);

      const childId = child.id;
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["subagents"], { subagentChildThreadIds: [childId] })
        .pipe(Effect.mapError(lineageDenied));
      const parentTask = parent.subagents.find((task) => task.childThreadId === childId);
      if (parentTask === undefined) return yield* lineageDenied();
      const assigned = activeRole(parentTask.prompt, parentTask.title);
      if (assigned !== undefined) roles.push(assigned);
      child = parent.thread;
    }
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
