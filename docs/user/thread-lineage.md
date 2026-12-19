# Thread lineage and nested subagents

The lineage view shows how threads and subagents relate to the current conversation on web, desktop, and mobile.

## Nested subagent hierarchy

When a subagent delegates work to another subagent, the hierarchy appears directly under its parent row.

- Expand a parent subagent row to inspect its child subagents at any depth up to the traversal limit.
- Each parent row summarizes descendant counts by actual state (for example, `2 working · 1 done · 1 failed`). No completion percentages are guessed.
- Nested rows show only execution details reported by the thread shell, such as active elapsed time, `Waiting for input`, `Waiting on subagent`, pending background task counts, and failure errors.
- Cycles, self-loops, and duplicate diamond paths are guarded automatically; each reachable subagent appears once at its shortest visible depth.

## Filtering and grouping

- Hidden threads and their exclusive descendants stay hidden.
- Finished direct subagents remain in the **Previous agents** section unless they have an active descendant, in which case they stay visible in the active group so running nested work is not hidden.
- Provider workflows keep their phase and member layout without duplicating workflow members as nested subagent rows.
- Parent thread precedence, remote environment navigation, and stop permissions remain unchanged. On nested descendants loaded from thread shells, open the descendant thread to use full stop or turn controls.

## Mobile

On mobile, open the **Agents** sheet for a thread to see the overall status summary when nested subagents exist, expand nested branches beneath each subagent, inspect reported execution details, and tap any loaded descendant to open its thread.
