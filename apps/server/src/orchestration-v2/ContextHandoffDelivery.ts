import type {
  OrchestrationV2ContextHandoff,
  OrchestrationV2ProviderThread,
} from "@egresscode/contracts";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import { ContextHandoffBudgetError } from "@egresscode/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  historyCost,
  renderHistory,
  selectHistory,
} from "@egresscode/provider-core/server/handoffBudget";

const STRIP_THREAD_READ_PATTERNS = [
  /Recover an omitted item only when the request needs it, with ec_thread_read\([^\n]*?\);\s*continue long text with textOffset=nextTextOffset until null\.\s*/g,
  /Recover history with ec_thread_read[^\n]*?for long items\.\s*/g,
] as const;

function sanitizeCoverageForRole(coverage: string, canReadThreads: boolean): string {
  if (canReadThreads) return coverage;
  let sanitized = coverage;
  for (const pattern of STRIP_THREAD_READ_PATTERNS) {
    sanitized = sanitized.replace(pattern, "");
  }
  return sanitized.replace(/[ \t]+\n/g, "\n").trim();
}

/** The provider prompt for a turn that carries inline context ahead of the user's text. */
export const withInlineContext = (context: string, userText: string): string =>
  context === "" || context === userText ? userText : `${context}\n\nUser message:\n${userText}`;

/** Persist around injection; ambiguous delivery requires a fresh native thread. Call unsent if refused before prompt consumption. */
export const deliverContextHandoffs = Effect.fn("orchestrationV2.deliverContextHandoffs")(
  function* <InjectError = never, PersistError = never, BudgetError = never>(input: {
    readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly budget: number | Effect.Effect<number, BudgetError>;
    readonly deferInline?: boolean;
    readonly alreadyDeliveredItemIds: ReadonlySet<string>;
    readonly inject?: (
      history: ProviderAdapter.ProviderAdapterV2HistoricalContext,
    ) => Effect.Effect<boolean, InjectError>;
    readonly persist: (handoff: OrchestrationV2ContextHandoff) => Effect.Effect<void, PersistError>;
    /**
     * False when the receiving role's tool surface lacks ec_thread_read
     * (leaf Inspectors), so recovery hints stay tool-free.
     */
    readonly canReadThreads?: boolean;
    /**
     * A failover whose covered run produced no assistant or tool output
     * replays its original user prompt verbatim instead of a summary wrap.
     */
    readonly replayOriginalPrompt?:
      | {
          readonly handoffId: OrchestrationV2ContextHandoff["id"];
          readonly text: string;
        }
      | undefined;
  }) {
    const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId ?? undefined;
    const pending = input.handoffs.filter(
      (handoff) =>
        nativeThreadId === undefined ||
        handoff.delivery?.nativeThreadId !== nativeThreadId ||
        handoff.delivery.status === "pending",
    );
    if (pending.length === 0 || (input.deferInline && input.inject === undefined))
      return { context: "", delivered: Effect.void, unsent: Effect.void };
    const budget = typeof input.budget === "number" ? input.budget : yield* input.budget;
    const canReadThreads = input.canReadThreads !== false;
    const replayHandoffId = input.replayOriginalPrompt?.handoffId;
    const replayOnly =
      input.replayOriginalPrompt !== undefined &&
      pending.every((handoff) => handoff.id === input.replayOriginalPrompt!.handoffId);

    const selected = (() => {
      if (replayOnly) {
        return {
          messages: [] as ReadonlyArray<
            NonNullable<OrchestrationV2ContextHandoff["history"]>["messages"][number]
          >,
          omittedItemIds: [] as ReadonlyArray<string>,
          context: input.replayOriginalPrompt!.text,
          omittedItems: 0,
        };
      }
      const nonReplayPending = pending.filter((handoff) => handoff.id !== replayHandoffId);
      const hasReplay =
        replayHandoffId !== undefined && pending.some((handoff) => handoff.id === replayHandoffId);
      let otherCoverage = nonReplayPending
        .map((handoff) => {
          const recover = canReadThreads
            ? " Recover history with ec_thread_read, view=activity, afterPosition=-1; paginate with afterPosition=nextPosition, and use itemId/textOffset for long items."
            : "";
          const body =
            handoff.history?.coverage !== undefined
              ? sanitizeCoverageForRole(handoff.history.coverage, canReadThreads)
              : `From thread ${handoff.threadId}, runs ${handoff.coveredRunOrdinals.from}-${handoff.coveredRunOrdinals.to}.${recover}`;
          return `Context handoff (${handoff.strategy === "fork_delta_summary" ? "merge_back / fork_delta_summary" : handoff.strategy}):\n${body}`;
        })
        .join("\n");
      if (
        otherCoverage.length > 0 &&
        historyCost([], otherCoverage) > Math.min(4_000, budget / 2)
      ) {
        const strategies = Array.from(new Set(nonReplayPending.map((handoff) => handoff.strategy)));
        otherCoverage = `Context handoff (${strategies.join(", ")}). ${nonReplayPending.length} handoff records; detailed coverage references omitted.${
          canReadThreads
            ? ` Recover an omitted item only when the request needs it, with ec_thread_read({threadId:"${input.providerThread.appThreadId ?? nonReplayPending[0]!.threadId}",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Follow fork/handoff source references in activity.`
            : ""
        } Items included below need no read.`;
      }
      const coverage = hasReplay
        ? otherCoverage.length > 0
          ? `${input.replayOriginalPrompt!.text}\n${otherCoverage}`
          : input.replayOriginalPrompt!.text
        : otherCoverage;
      const seen = new Set(input.alreadyDeliveredItemIds);
      const messages = nonReplayPending
        .flatMap((handoff) => handoff.history?.messages ?? [])
        .filter((message) => {
          if (seen.has(message.itemId)) return false;
          seen.add(message.itemId);
          return true;
        });
      const oldContext = nonReplayPending
        .filter((handoff) => handoff.history === undefined)
        .map((handoff) => handoff.summaryText)
        .join("\n\n");
      const fullCoverage =
        oldContext && historyCost([], `${coverage}\n${oldContext}`) + 512 <= budget
          ? `${coverage}\n${oldContext}`
          : coverage;
      return selectHistory({
        messages,
        coverage: fullCoverage,
        omittedItems: nonReplayPending.reduce(
          (sum, handoff) => sum + (handoff.history?.omittedItems ?? 0),
          0,
        ),
        omittedItemIds: nonReplayPending.flatMap(
          (handoff) => handoff.history?.omittedItemIds ?? [],
        ),
        budget,
      });
    })();

    if (historyCost(selected.messages, selected.context) > budget) {
      if (input.deferInline) return { context: "", delivered: Effect.void, unsent: Effect.void };
      return yield* new ContextHandoffBudgetError();
    }
    const omittedItemIds = new Set(selected.omittedItemIds);
    const persist = (status: "pending" | "injected" | "inline") =>
      Effect.forEach(
        pending,
        (handoff) =>
          input.persist({
            ...handoff,
            ...(nativeThreadId === undefined
              ? {}
              : {
                  delivery: {
                    nativeThreadId,
                    status,
                    omittedItemIds: [
                      ...(handoff.history?.omittedItemIds ?? []),
                      ...(handoff.history?.messages ?? [])
                        .filter((message) => omittedItemIds.has(message.itemId))
                        .map((message) => message.itemId),
                    ],
                    itemIds:
                      handoff.id === replayHandoffId
                        ? (handoff.history?.messages ?? []).map((message) => message.itemId)
                        : selected.messages
                            .filter((message) =>
                              handoff.history?.messages.some(
                                (candidate) => candidate.itemId === message.itemId,
                              ),
                            )
                            .map((message) => message.itemId),
                  },
                }),
          }),
        { discard: true },
      );
    if (input.inject !== undefined && nativeThreadId !== undefined) {
      if (
        pending.some(
          (handoff) =>
            handoff.delivery?.nativeThreadId === nativeThreadId &&
            handoff.delivery.status === "pending",
        )
      ) {
        return yield* new ContextHandoffDeliveryUncertainError();
      }
      yield* persist("pending");
      const injected = yield* input.inject({
        messages: selected.messages,
        context: selected.context,
      });
      if (injected) {
        yield* persist("injected");
        return { context: "", delivered: Effect.void, unsent: Effect.void };
      }
    } else {
      yield* persist("pending");
    }
    if (input.deferInline) {
      // Compaction cannot carry inline transcripts; retain for the next turn if native injection is unsupported.
      yield* Effect.forEach(pending, input.persist, { discard: true });
      return { context: "", delivered: Effect.void, unsent: Effect.void };
    }
    return {
      context: replayOnly
        ? input.replayOriginalPrompt!.text
        : renderHistory(selected.messages, selected.context),
      delivered: persist("inline"),
      unsent: Effect.forEach(pending, input.persist, { discard: true }),
    };
  },
);

export class ContextHandoffDeliveryUncertainError extends Schema.TaggedError<ContextHandoffDeliveryUncertainError>()(
  "ContextHandoffDeliveryUncertainError",
  {},
) {
  override get message() {
    return "Historical context delivery is uncertain; replace the native thread before retrying.";
  }
}
