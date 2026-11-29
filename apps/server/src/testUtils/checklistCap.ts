import * as Effect from "effect/Effect";
import {
  confirmChecklistCapContinuation,
  decideChecklistCapExtension,
  readTeamChecklist,
  requestChecklistCapExtension,
  type ChecklistCapExtensionInput,
  type TeamScratchpadScope,
} from "../teamScratchpadStore.ts";

export const approveChecklistCap = Effect.fn("test.approveChecklistCap")(function* (
  scope: TeamScratchpadScope,
  input: ChecklistCapExtensionInput,
) {
  const result = yield* requestChecklistCapExtension(scope, input, false);
  const request = result.items.find((item) => item.id === input.checklistItemId)!.capRequest!;
  yield* decideChecklistCapExtension({
    threadId: scope.teamThreadId,
    checklistItemId: request.checklistItemId,
    requestId: request.requestId,
    decision: "approve",
  });
  yield* confirmChecklistCapContinuation(scope, request);
  return yield* readTeamChecklist(scope);
});
