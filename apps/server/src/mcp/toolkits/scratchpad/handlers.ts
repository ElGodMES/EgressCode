import { OrchestratorMcpFailure } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import type { Tool } from "effect/ai";

import {
  mutateTeamChecklist,
  mutateTeamScratchpad,
  readTeamChecklist,
  readTeamScratchpadNotes,
  resolveTeamThreadId,
  teamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import { isLeafInspectorPrompt } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, type Caller, loadCaller } from "../../threadAccess.ts";
import { ScratchpadToolkit } from "./tools.ts";

const MAX_LINEAGE_DEPTH = 8;
const LEAF_INSPECTOR_SCRATCHPAD_MUTATION_DENIED =
  "Leaf Inspector threads have read-only access to ec_scratchpad (action: 'read' only).";
const LEAF_INSPECTOR_CHECKLIST_DENIED =
  "Leaf Inspector threads have read-only access to ec_checklist (action: 'read' only).";

/**
 * The calling thread's team file pair. Subagents and delegated descendants
 * land on their top-level thread's pair in environment userdata; independent
 * threads (including forks) get their own.
 */
const resolveCallerTeamScope = Effect.fn("ScratchpadHandlers.resolveCallerTeamScope")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "Scratchpad");
  const teamThreadId = yield* resolveTeamThreadId(threadScope.thread.threadId);
  if (teamThreadId === null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  return yield* teamScratchpadScope(teamThreadId);
});

const isCallerLeafInspector = Effect.fn("ScratchpadHandlers.isCallerLeafInspector")(function* ({
  caller,
  threads,
}: Caller) {
  let childId = caller?.id ?? null;
  let parentId =
    caller?.lineage.relationshipToParent === "subagent" ? caller.lineage.parentThreadId : null;
  for (
    let depth = 0;
    depth < MAX_LINEAGE_DEPTH && childId !== null && parentId !== null;
    depth += 1
  ) {
    const { thread: parent, subagents } = yield* threads
      .getThreadRecords(parentId, ["subagents"])
      .pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to verify delegate lineage for scratchpad access.",
            }),
        ),
      );
    if (
      subagents.some(
        (task) =>
          task.origin === "app_owned" &&
          task.childThreadId === childId &&
          isLeafInspectorPrompt(task.prompt),
      )
    ) {
      return true;
    }
    childId = parent.id;
    parentId =
      parent.lineage.relationshipToParent === "subagent" ? parent.lineage.parentThreadId : null;
  }
  return false;
});

const requireMutatingScratchpadCaller = Effect.fn(
  "ScratchpadHandlers.requireMutatingScratchpadCaller",
)(function* () {
  const context = yield* loadCaller();
  if (yield* isCallerLeafInspector(context)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: LEAF_INSPECTOR_SCRATCHPAD_MUTATION_DENIED,
    });
  }
  yield* assertLiveCaller(context);
});

const requireMutatingChecklistCaller = Effect.fn(
  "ScratchpadHandlers.requireMutatingChecklistCaller",
)(function* () {
  const context = yield* loadCaller();
  if (yield* isCallerLeafInspector(context)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: LEAF_INSPECTOR_CHECKLIST_DENIED,
    });
  }
  yield* assertLiveCaller(context);
});

const scratchpad = Effect.fn("ScratchpadHandlers.ec_scratchpad")(function* (
  input: Tool.Parameters<typeof ScratchpadToolkit.tools.ec_scratchpad>,
) {
  const scope = yield* resolveCallerTeamScope();
  if (input.action === "read") {
    const result = yield* readTeamScratchpadNotes(scope, {
      limit: input.limit,
      tail: input.tail,
      since: input.since,
      author: input.author,
      maxBytes: input.maxBytes,
    });
    return {
      byteLength: result.byteLength,
      revision: result.revision,
      exists: result.exists,
      notes: result.notes,
      truncated: result.truncated,
    };
  }

  yield* requireMutatingScratchpadCaller();
  const result = yield* mutateTeamScratchpad(scope, {
    action: input.action,
    note: input.note,
    author: input.author,
    heading: input.heading,
    expectedRevision: input.expectedRevision,
  });
  return {
    byteLength: result.byteLength,
    revision: result.revision,
  };
});

const checklist = Effect.fn("ScratchpadHandlers.ec_checklist")(function* (
  input: Tool.Parameters<typeof ScratchpadToolkit.tools.ec_checklist>,
) {
  const scope = yield* resolveCallerTeamScope();
  if (input.action === "read") {
    const result = yield* readTeamChecklist(scope);
    return {
      revision: result.revision,
      items: result.items,
    };
  }

  yield* requireMutatingChecklistCaller();
  const result = yield* mutateTeamChecklist(scope, {
    ...input,
    action: input.action,
  }).pipe(
    Effect.catchTags({
      ScratchpadValidationError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        ),
    }),
  );
  return {
    revision: result.revision,
    items: result.items,
  };
});

const handlers = {
  ec_scratchpad: McpToolAccess.either(
    (input) => input.action === "read",
    McpToolAccess.readsAsCaller((input) => scratchpad(input)),
    McpToolAccess.actsAsCaller((input) => scratchpad(input)),
  ),
  ec_checklist: McpToolAccess.either(
    (input) => input.action === "read",
    McpToolAccess.readsAsCaller((input) => checklist(input)),
    McpToolAccess.actsAsCaller((input) => checklist(input)),
  ),
} satisfies McpToolAccess.Handlers<typeof ScratchpadToolkit.tools>;

export const layer = McpToolAccess.toLayer(ScratchpadToolkit, handlers);
