import type { OrchestrationV2TurnItem } from "@egresscode/contracts";
import { ecToolResultIndicatesFailure } from "@egresscode/client-runtime/ecToolSummary";
import { toolCallLines, turnItemOutputText } from "@egresscode/client-runtime/work-log/item-detail";
import { parseToolDiffOutput } from "@egresscode/client-runtime/work-log/tool-diff";
import { parseToolVerifyDiffResult } from "@egresscode/client-runtime/work-log/tool-verify-diff";
import {
  fileSearchWorkspaceCard,
  parseToolWorkspaceResult,
  webSearchWorkspaceCard,
} from "@egresscode/client-runtime/work-log/tool-workspace";

/** What the expanded row shows below its arguments when no card replaces the output. */
export type WorkLogRowOutputText =
  | { readonly kind: "output"; readonly text: string }
  | { readonly kind: "empty" }
  | { readonly kind: "error"; readonly error: string }
  | { readonly kind: "unavailable" }
  | { readonly kind: "loading" };

export interface WorkLogRowOutputInput {
  readonly expanded: boolean;
  readonly streamsOutput: boolean;
  readonly isRead: boolean;
  readonly rowFailed: boolean;
  readonly fetchesDetail: boolean;
  readonly projectedItem: OrchestrationV2TurnItem;
  readonly fetchedItem: OrchestrationV2TurnItem | null;
  readonly fetchSettled: boolean;
  readonly fetchError: string | null;
  readonly hasImageOutput: boolean;
}

function outputText(input: WorkLogRowOutputInput): WorkLogRowOutputText | null {
  if (!input.expanded || input.streamsOutput) return null;
  const shown = input.fetchedItem ?? input.projectedItem;
  const text =
    shown.type === "file_search" || shown.type === "web_search" || input.fetchedItem
      ? turnItemOutputText(shown)
      : null;
  if (text !== null) return { kind: "output", text };
  if (shown.type === "file_search" || shown.type === "web_search") return null;
  if (input.fetchedItem) return input.hasImageOutput ? null : { kind: "empty" };
  if (input.fetchError !== null) return { kind: "error", error: input.fetchError };
  if (!input.fetchesDetail) return null;
  return input.fetchSettled ? { kind: "unavailable" } : { kind: "loading" };
}

/**
 * Selects an expanded work-log row's output, cards, and argument lines. Parsers and argument
 * suppression only see real tool output, never the fetch status shown in its place.
 */
export function selectWorkLogRowOutput(input: WorkLogRowOutputInput) {
  const shownItem = input.fetchedItem ?? input.projectedItem;
  const fetchedOutput = outputText(input);
  const toolOutput = !input.expanded
    ? null
    : shownItem.type === "dynamic_tool" && !input.fetchedItem
      ? turnItemOutputText(shownItem)
      : fetchedOutput?.kind === "output"
        ? fetchedOutput.text
        : null;
  const parsedDiff = toolOutput
    ? parseToolDiffOutput(
        toolOutput,
        shownItem.type === "dynamic_tool"
          ? { toolName: shownItem.toolName, title: shownItem.title, args: shownItem.input }
          : undefined,
      )
    : null;
  const toolFailed =
    shownItem.type === "dynamic_tool" &&
    (input.rowFailed || ecToolResultIndicatesFailure(shownItem.output));
  const parsedVerifyDiff =
    shownItem.type === "dynamic_tool" && !parsedDiff
      ? parseToolVerifyDiffResult({
          toolName: shownItem.toolName,
          title: shownItem.title,
          args: shownItem.input,
          output: toolOutput,
          status: shownItem.status,
          failed: toolFailed,
        })
      : null;
  const parsedWorkspace = !input.expanded
    ? null
    : shownItem.type === "file_search"
      ? fileSearchWorkspaceCard(shownItem)
      : shownItem.type === "web_search"
        ? webSearchWorkspaceCard(shownItem)
        : shownItem.type === "dynamic_tool" && !parsedDiff && !parsedVerifyDiff
          ? parseToolWorkspaceResult({
              toolName: shownItem.toolName,
              title: shownItem.title,
              args: shownItem.input,
              output: toolOutput,
              status: shownItem.status,
              failed: toolFailed,
            })
          : null;
  const call = !input.expanded
    ? null
    : !input.isRead && shownItem.type === "command_execution"
      ? toolCallLines({ command: shownItem.input })
      : !input.isRead && shownItem.type === "dynamic_tool"
        ? toolCallLines({
            args: shownItem.input,
            toolName: shownItem.toolName,
            title: shownItem.title,
            output: toolOutput,
            parsedDiff,
            parsedWorkspace,
            parsedVerifyDiff,
            status: shownItem.status,
            failed: toolFailed,
          })
        : shownItem.type === "file_search" && !parsedWorkspace
          ? toolCallLines({ args: { pattern: shownItem.pattern } })
          : shownItem.type === "web_search" && !parsedWorkspace
            ? toolCallLines({ args: { query: shownItem.patterns?.join(", ") } })
            : null;
  return {
    shownItem,
    fetchedOutput,
    toolOutput,
    parsedDiff,
    parsedWorkspace,
    parsedVerifyDiff,
    /** A card replaces the output, so the row opens even with no arguments or output text. */
    hasCard: Boolean(parsedDiff || parsedWorkspace || parsedVerifyDiff),
    call,
  };
}
