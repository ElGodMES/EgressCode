import { type OrchestrationV2ThreadShell, OrchestratorMcpFailure } from "@egresscode/contracts";
import * as Effect from "effect/Effect";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { delegatedRoleFromPrompt } from "./delegatedTaskModes.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

export type DelegatedLineageRole = "inspector" | "planner" | "coder" | "designer" | "reviewer";

type LineageThread = Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "delegatedFrom">;
type LineageThreads = Pick<ThreadManagementService["Service"], "getThreadRecords">;

const MAX_LINEAGE_DEPTH = 8;

function activeRole(prompt: string | undefined): DelegatedLineageRole | undefined {
  switch (delegatedRoleFromPrompt(prompt)) {
    case "inspector":
      return "inspector";
    case "planner":
      return "planner";
    case "coder":
    case "implementation":
      return "coder";
    case "designer":
    case "design":
      return "designer";
    case "reviewer":
    case "review":
      return "reviewer";
    default:
      return undefined;
  }
}

const lineageDenied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Unable to verify the caller's delegated role.",
  });

export const resolveCallerDelegatedRole = Effect.fn("DelegatedRoleLineage.resolveCaller")(
  function* (
    scope: Pick<McpInvocationScope, "thread">,
    threads: LineageThreads,
    caller?: LineageThread,
  ): Effect.fn.Return<DelegatedLineageRole | undefined, OrchestratorMcpFailure> {
    if (scope.thread === undefined) return undefined;
    let child: LineageThread =
      caller ??
      (yield* threads
        .getThreadRecords(scope.thread.threadId, [])
        .pipe(Effect.mapError(lineageDenied))).thread;

    let role: DelegatedLineageRole | undefined;
    for (let depth = 0; depth <= MAX_LINEAGE_DEPTH; depth++) {
      if (child.delegatedFrom != null) {
        // Linked delegates have no local parent task. The launch prompt is the first user message.
        const { messages } = yield* threads
          .getThreadRecords(child.id, ["messages"], { messageRoles: ["user"] })
          .pipe(Effect.mapError(lineageDenied));
        const openingMessage = messages[0];
        if (openingMessage === undefined) return yield* lineageDenied();
        const linkedRole = activeRole(openingMessage.text);
        return linkedRole === "inspector" || linkedRole === "planner"
          ? linkedRole
          : (role ?? linkedRole);
      }
      const relationshipToParent = child.lineage?.relationshipToParent;
      const parentThreadId = child.lineage?.parentThreadId ?? null;
      if (relationshipToParent !== "subagent" || parentThreadId === null) return role;
      if (depth === MAX_LINEAGE_DEPTH) return yield* lineageDenied();

      const childId = child.id;
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["subagents"], { subagentChildThreadIds: [childId] })
        .pipe(Effect.mapError(lineageDenied));
      const parentTask = parent.subagents.find((task) => task.childThreadId === childId);
      if (parentTask === undefined) return yield* lineageDenied();
      const assigned = activeRole(parentTask.prompt);
      if (assigned === "inspector") return assigned;
      if (assigned === "planner") role = assigned;
      else role ??= assigned;
      child = parent.thread;
    }
    return role;
  },
);
