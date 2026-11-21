import { OrchestratorMcpFailure } from "@egresscode/contracts";
import * as Effect from "effect/Effect";

import {
  mutateTeamChecklist,
  mutateTeamScratchpad,
  readTeamChecklist,
  readTeamScratchpadNotes,
  resolveTeamThreadId,
  teamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { ScratchpadToolkit } from "./tools.ts";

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

const requireActiveCaller = loadCaller().pipe(Effect.tap(assertLiveCaller), Effect.asVoid);

const handlers = {
  ec_scratchpad: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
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

      yield* requireActiveCaller;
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
    }),
  ),
  ec_checklist: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* resolveCallerTeamScope();
      if (input.action === "read") {
        const result = yield* readTeamChecklist(scope);
        return {
          revision: result.revision,
          items: result.items,
        };
      }

      yield* requireActiveCaller;
      const result = yield* mutateTeamChecklist(scope, {
        action: input.action,
        items: input.items,
        id: input.id,
        text: input.text,
        status: input.status,
        owner: input.owner,
        onlyCompleted: input.onlyCompleted,
        expectedRevision: input.expectedRevision,
      });
      return {
        revision: result.revision,
        items: result.items,
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ScratchpadToolkit.tools>;

export const layer = McpToolAccess.toLayer(ScratchpadToolkit, handlers);
