import { OrchestratorMcpFailure } from "@t3tools/contracts";
import {
  appendScratchpadNote,
  normalizeChecklistItems,
  parseScratchpad,
  serializeScratchpad,
  updateChecklistItem,
  type ChecklistItem,
  type ChecklistItemInput,
} from "@t3tools/shared/scratchpad";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  readScratchpadFile,
  resolveTeamThreadId,
  scratchpadContentHash,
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

const writeOrRemoveScratchpad = Effect.fn("ScratchpadHandlers.writeOrRemoveScratchpad")(function* (
  filePath: string,
  content: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (content.trim().length === 0) {
    yield* fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore);
    return false;
  }
  yield* fileSystem
    .makeDirectory(path.dirname(filePath), { recursive: true })
    .pipe(
      Effect.andThen(fileSystem.writeFileString(filePath, content)),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `Failed to write ${filePath}.`,
          }),
      ),
    );
  return true;
});

const formatChecklistItems = (items: ReadonlyArray<ChecklistItem>) =>
  items.map((item) => ({
    id: item.id,
    text: item.text,
    status: item.status,
    ...(item.owner ? { owner: item.owner } : {}),
  }));

const checklistResult = (filePath: string, items: ReadonlyArray<ChecklistItem>) => {
  const inProgress = items.find((item) => item.status === "in_progress");
  const completedCount = items.filter((item) => item.status === "completed").length;
  return {
    path: filePath,
    items: formatChecklistItems(items),
    inProgressId: inProgress?.id ?? null,
    completedCount,
    totalCount: items.length,
  };
};

const scratchpadMetadata = (filePath: string, content: string) => {
  const byteLength = Buffer.byteLength(content, "utf8");
  const revision = byteLength === 0 ? "0" : scratchpadContentHash(content);
  return {
    path: filePath,
    byteLength,
    revision,
  };
};

const requireActiveCaller = loadCaller().pipe(Effect.tap(assertLiveCaller), Effect.asVoid);

const handlers = {
  ec_scratchpad: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* resolveCallerTeamScope();
      const filePath = scope.scratchpadPath;
      const current = yield* readScratchpadFile(filePath);
      if (input.action === "read") {
        const parsed = parseScratchpad(current.raw);
        return {
          ...scratchpadMetadata(filePath, current.raw),
          exists: current.exists && current.raw.trim().length > 0,
          notes: parsed.notes,
          checklist: formatChecklistItems(parsed.checklist),
        };
      }

      yield* requireActiveCaller;
      if (input.action === "clear") {
        yield* writeOrRemoveScratchpad(filePath, "");
        return scratchpadMetadata(filePath, "");
      }

      if (input.action === "append") {
        const note = input.note?.trim() ?? "";
        if (note.length === 0) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass a non-empty 'note' when calling ec_scratchpad with action 'append'.",
          });
        }
        const updated = appendScratchpadNote(current.raw, {
          note,
          author: input.author,
          heading: input.heading,
        });
        yield* writeOrRemoveScratchpad(filePath, updated.content);
        return scratchpadMetadata(filePath, updated.content);
      }

      const existing = parseScratchpad(current.raw);
      const nextNotes = input.note ?? "";
      const content = serializeScratchpad({
        checklist: existing.checklist,
        notes: nextNotes,
      });
      yield* writeOrRemoveScratchpad(filePath, content);
      return scratchpadMetadata(filePath, content);
    }),
  ),
  ec_checklist: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* resolveCallerTeamScope();
      const filePath = scope.checklistPath;
      const current = yield* readScratchpadFile(filePath);
      const existing = parseScratchpad(current.raw);
      if (input.action === "read") {
        return checklistResult(filePath, existing.checklist);
      }

      yield* requireActiveCaller;
      let nextChecklist: ReadonlyArray<ChecklistItem> = existing.checklist;

      if (input.action === "set") {
        nextChecklist = normalizeChecklistItems(input.items ?? []);
      } else if (input.action === "add") {
        // Non-empty items win; text is the single-item shorthand, not an extra row.
        const itemInputs = input.items ?? [];
        const added: Array<ChecklistItemInput> =
          itemInputs.length > 0
            ? [...itemInputs]
            : input.text !== undefined && input.text.trim().length > 0
              ? [
                  {
                    text: input.text,
                    status: input.status,
                    owner: input.owner,
                  },
                ]
              : [];
        if (added.length === 0) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass 'items' or 'text' when calling ec_checklist with action 'add'.",
          });
        }
        nextChecklist = normalizeChecklistItems([...existing.checklist, ...added]);
      } else if (input.action === "update") {
        const updated = updateChecklistItem(existing.checklist, {
          id: input.id,
          text: input.text,
          status: input.status,
          owner: input.owner,
        });
        if (!updated.matched) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `No checklist item matched '${input.id ?? input.text ?? ""}'. Call ec_checklist with action 'read' to inspect item ids.`,
          });
        }
        nextChecklist = updated.items;
      } else if (input.action === "clear") {
        nextChecklist =
          input.onlyCompleted === true
            ? normalizeChecklistItems(
                existing.checklist.filter((item) => item.status !== "completed"),
              )
            : [];
      }

      const content = serializeScratchpad({
        checklist: nextChecklist,
        notes: existing.notes,
      });
      yield* writeOrRemoveScratchpad(filePath, content);
      return checklistResult(filePath, nextChecklist);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ScratchpadToolkit.tools>;

export const layer = McpToolAccess.toLayer(ScratchpadToolkit, handlers);
