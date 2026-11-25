import {
  isCompactionCommandMessage,
  type ModelSelection,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@egresscode/contracts";
import { modelSelectionsEqual } from "@egresscode/shared/model";
import { runRanAfter } from "@egresscode/shared/orchestrationV2ThreadError";

/**
 * Clients hide pending queued messages, fold async answers into their question, and replace
 * `/compact` with a compaction row.
 */
export const isShownUserMessageItem = (item: OrchestrationV2TurnItem): boolean =>
  item.type === "user_message" &&
  !(item.inputIntent === "queued_turn" && item.status === "pending") &&
  !item.messageId.startsWith("async-answer:") &&
  !isCompactionCommandMessage({ role: "user", ...item });

type ModelSwitchRun = OrchestrationV2ThreadProjection["runs"][number];

/** A run that has not been undone and has started or can start. */
export const isModelSwitchCandidate = (run: ModelSwitchRun): boolean =>
  run.status !== "rolled_back" && run.status !== "queued";

/** A run `modelSwitchSince` can measure from: its prompt is shown, or its handoff row shows it. */
export const anchorsModelSwitch = (run: ModelSwitchRun, shownMessageIds: ReadonlySet<string>) =>
  isModelSwitchCandidate(run) &&
  (shownMessageIds.has(run.userMessageId) || run.contextHandoffId !== null);

/**
 * The model or effort change a new run brings, measured from the latest run the timeline shows
 * through its message or its handoff row, so consecutive dividers always chain. `baseline` stands
 * in when there is none, such as a fork's source run. Callers skip starts with a context handoff;
 * the handoff item already shows those.
 */
export function modelSwitchSince(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  to: ModelSelection,
  baseline?: ModelSelection,
): Pick<Extract<OrchestrationV2TurnItem, { type: "user_message" }>, "modelSwitch"> {
  const shown = new Set(
    projection.turnItems.flatMap((item) =>
      item.type === "user_message" && isShownUserMessageItem(item) ? [item.messageId] : [],
    ),
  );
  let previous: ModelSwitchRun | undefined;
  for (const run of projection.runs) {
    // A wake shows as a notification, but its context handoff row still shows the swap.
    if (!anchorsModelSwitch(run, shown)) continue;
    if (previous === undefined || runRanAfter(run, previous)) previous = run;
  }
  const from = previous?.modelSelection ?? baseline;
  return from === undefined || modelSelectionsEqual(from, to) ? {} : { modelSwitch: { from, to } };
}

const describeModelSelection = (selection: ModelSelection) => {
  const options = (selection.options ?? []).map((option) => `${option.id}=${option.value}`);
  return options.length === 0 ? selection.model : `${selection.model} (${options.join(", ")})`;
};

/**
 * The provider-facing counterpart of the timeline divider, measured from the latest run on the
 * same provider thread whose turn reached the provider — the selection the agent actually ran
 * last — so the note lands exactly once per change without a stored flag.
 */
export function deliveredModelSwitchNote(input: {
  readonly run: Pick<OrchestrationV2Run, "id" | "ordinal" | "modelSelection" | "providerThreadId">;
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "providerThreadId" | "modelSelection">
  >;
  readonly providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "runAttemptId">
  >;
  readonly attempts: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "id" | "runId">>;
}): string {
  const providerThreadId = input.run.providerThreadId;
  if (providerThreadId === null) return "";
  const deliveredAttemptIds = new Set(
    input.providerTurns
      .filter((turn) => turn.providerThreadId === providerThreadId)
      .map((turn) => turn.runAttemptId),
  );
  const deliveredRunIds = new Set(
    input.attempts
      .filter((attempt) => deliveredAttemptIds.has(attempt.id))
      .map((attempt) => attempt.runId),
  );
  // A restarted attempt of this run reuses the prompt; its first turn already carried the note.
  if (deliveredRunIds.has(input.run.id)) return "";
  const from = input.runs.findLast(
    (source) =>
      source.ordinal < input.run.ordinal &&
      source.providerThreadId === providerThreadId &&
      source.status !== "rolled_back" &&
      deliveredRunIds.has(source.id),
  )?.modelSelection;
  return from === undefined || modelSelectionsEqual(from, input.run.modelSelection)
    ? ""
    : `Note: the model was changed from ${describeModelSelection(from)} to ${describeModelSelection(input.run.modelSelection)}.`;
}
