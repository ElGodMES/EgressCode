import { expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import {
  ContextHandoffId,
  ProviderDriverKind,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@egresscode/contracts";
import { ContextHandoffBudgetError } from "@egresscode/provider-core/server/failure";
import { handoffCoverage } from "@egresscode/provider-core/server/handoffBudget";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";

const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");

const providerThread = {
  id: ProviderThreadId.make("pt-new"),
  appThreadId: ThreadId.make("thread-1"),
  nativeThreadRef: {
    driver: ProviderDriverKind.make("codex"),
    nativeId: "native-1",
    strength: "strong",
  },
} as OrchestrationV2ProviderThread;

const handoff = (
  overrides?: Partial<OrchestrationV2ContextHandoff>,
): OrchestrationV2ContextHandoff => ({
  id: ContextHandoffId.make("handoff-1"),
  threadId: ThreadId.make("thread-1"),
  targetRunId: RunId.make("run-2"),
  fromProviderThreadIds: [ProviderThreadId.make("pt-old")],
  toProviderThreadId: providerThread.id,
  coveredRunOrdinals: { from: 1, to: 1 },
  strategy: "full_thread_summary",
  status: "ready",
  summaryMessageId: null,
  summaryText: "SUMMARY",
  createdByProviderInstanceId: null,
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const deliver = (input: {
  readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
  readonly budget?: number;
  readonly canReadThreads?: boolean;
  readonly inject?: (
    history: ProviderAdapter.ProviderAdapterV2HistoricalContext,
  ) => Effect.Effect<boolean>;
  readonly replayOriginalPrompt?: {
    readonly handoffId: OrchestrationV2ContextHandoff["id"];
    readonly text: string;
  };
}) =>
  deliverContextHandoffs({
    handoffs: input.handoffs,
    providerThread,
    budget: input.budget ?? 16000,
    alreadyDeliveredItemIds: new Set(),
    ...(input.canReadThreads === undefined ? {} : { canReadThreads: input.canReadThreads }),
    ...(input.inject === undefined ? {} : { inject: input.inject }),
    ...(input.replayOriginalPrompt === undefined
      ? {}
      : { replayOriginalPrompt: input.replayOriginalPrompt }),
    persist: () => Effect.void,
  });

it.effect("renders the ec_thread_read recovery hint for roles that can read threads", () =>
  Effect.gen(function* () {
    const delivery = yield* deliver({ handoffs: [handoff()] });
    expect(delivery.context).toContain("Recover history with ec_thread_read");
  }),
);

it.effect("suppresses ec_thread_read recovery hints for roles that cannot read threads", () =>
  Effect.gen(function* () {
    const delivery = yield* deliver({ handoffs: [handoff()], canReadThreads: false });
    expect(delivery.context).not.toContain("ec_thread_read");
    expect(delivery.context).toContain("From thread thread-1, runs 1-1");
  }),
);

it.effect(
  "strips ec_thread_read hints from populated handoff.history.coverage when canReadThreads is false",
  () =>
    Effect.gen(function* () {
      const coverage = handoffCoverage({
        threadId: "thread.inspector.1",
        coveredRunOrdinals: { from: 1, to: 2 },
        items: [{ id: TurnItemId.make("item-1") } as OrchestrationV2TurnItem],
      });
      expect(coverage).toContain("ec_thread_read");
      const delivery = yield* deliver({
        handoffs: [
          handoff({
            history: {
              coverage,
              messages: [],
              omittedItems: 1,
              omittedItemIds: [TurnItemId.make("item-1")],
            },
          }),
        ],
        canReadThreads: false,
      });
      const coverageWithoutThreadRead = handoffCoverage({
        threadId: "thread.inspector.1",
        coveredRunOrdinals: { from: 1, to: 2 },
        items: [{ id: TurnItemId.make("item-1") } as OrchestrationV2TurnItem],
        canReadThreads: false,
      });
      expect(coverageWithoutThreadRead).not.toContain("ec_thread_read");
      expect(coverageWithoutThreadRead).toContain("Items included below need no read.");

      expect(delivery.context).not.toContain("ec_thread_read");
      expect(delivery.context).toContain("Provider context handoff. Thread: thread.inspector.1.");
      expect(delivery.context).toContain("Items included below need no read.");
    }),
);

it.effect(
  "replays a zero-output failover's original prompt verbatim without handoff wrapping",
  () =>
    Effect.gen(function* () {
      const original =
        "[[egresscode:leaf-inspector:v1]]\n\nAct as the Inspector leaf sub-agent.\n\nSurvey the module.";
      const recovery = handoff({ summaryText: "TURN_1_HISTORY_SUMMARY" });
      const delivery = yield* deliver({
        handoffs: [recovery],
        canReadThreads: false,
        replayOriginalPrompt: { handoffId: recovery.id, text: original },
      });
      expect(delivery.context).toBe(original);
      expect(delivery.context).not.toContain("Context handoff (");
      expect(delivery.context).not.toContain("ec_thread_read");
      expect(delivery.context).not.toContain("TURN_1_HISTORY_SUMMARY");
      expect(delivery.context.startsWith("[[egresscode:")).toBe(true);
    }),
);

it.effect(
  "preserves a large (>16KiB) replayOriginalPrompt intact for both inline and inject paths and enforces budget",
  () =>
    Effect.gen(function* () {
      const largeOriginal = `[[egresscode:leaf-inspector:v1]]\n\n${"x".repeat(17_000)}\nEND_OF_REPLAY`;
      const recovery = handoff({ summaryText: "TURN_1_HISTORY_SUMMARY" });

      let injectedContext: string | undefined;
      const injectedDelivery = yield* deliver({
        handoffs: [recovery],
        budget: 32_000,
        canReadThreads: false,
        inject: (history) => {
          injectedContext = history.context;
          return Effect.succeed(true);
        },
        replayOriginalPrompt: { handoffId: recovery.id, text: largeOriginal },
      });
      expect(injectedDelivery.context).toBe("");
      expect(injectedContext).toBe(largeOriginal);
      expect(injectedContext).not.toContain("detailed coverage references omitted");

      const inlineDelivery = yield* deliver({
        handoffs: [recovery],
        budget: 32_000,
        canReadThreads: false,
        replayOriginalPrompt: { handoffId: recovery.id, text: largeOriginal },
      });
      expect(inlineDelivery.context).toBe(largeOriginal);

      const overBudget = yield* Effect.exit(
        deliver({
          handoffs: [recovery],
          budget: 8_000,
          canReadThreads: false,
          replayOriginalPrompt: { handoffId: recovery.id, text: largeOriginal },
        }),
      );
      expect(overBudget._tag).toBe("Failure");
      if (overBudget._tag === "Failure") {
        expect(overBudget.cause.toString()).toContain(ContextHandoffBudgetError.name);
      }
    }),
);

it.effect("keeps the handoff wrapper for normal recovery handoffs alongside a large replay", () =>
  Effect.gen(function* () {
    const replay = handoff({ id: ContextHandoffId.make("handoff-replay") });
    const other = handoff({
      id: ContextHandoffId.make("handoff-other"),
      threadId: ThreadId.make("thread-parent"),
    });
    const largeReplay = `Do the original work.\n${"y".repeat(16_500)}\nEND_MIXED_REPLAY`;
    const delivery = yield* deliver({
      handoffs: [replay, other],
      budget: 32_000,
      replayOriginalPrompt: { handoffId: replay.id, text: largeReplay },
    });
    expect(delivery.context).toContain(largeReplay);
    expect(delivery.context).toContain("Context handoff (full_thread_summary):");
    expect(delivery.context).toContain("From thread thread-parent, runs 1-1");
    expect(delivery.context).not.toContain("detailed coverage references omitted");
  }),
);
