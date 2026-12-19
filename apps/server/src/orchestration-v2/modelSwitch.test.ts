import {
  ContextHandoffId,
  MessageId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  type ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deliveredModelSwitchNote, modelSwitchSince } from "./modelSwitch.ts";

const instanceId = ProviderInstanceId.make("codex");
const selection = (model: string): ModelSelection => ({ instanceId, model });
const run = (
  message: string,
  ordinal: number,
  model: string,
  status: OrchestrationV2ThreadProjection["runs"][number]["status"] = "completed",
) =>
  ({
    ordinal,
    status,
    completedAt: null,
    contextHandoffId: null,
    userMessageId: MessageId.make(message),
    modelSelection: selection(model),
  }) as OrchestrationV2ThreadProjection["runs"][number];
const shown = (...messages: ReadonlyArray<string>) =>
  messages.map((message) => ({
    type: "user_message",
    messageId: MessageId.make(message),
    inputIntent: "turn_start",
    status: "completed",
    text: message,
    attachments: [],
  })) as unknown as OrchestrationV2ThreadProjection["turnItems"];

describe("modelSwitchSince", () => {
  it("measures from the latest run whose message is in the timeline", () => {
    // B failed before it started; its message shows "a -> b", so the next one must show "b -> a".
    expect(
      modelSwitchSince(
        {
          runs: [
            run("first", 1, "a"),
            run("failed", 2, "b", "failed"),
            run("queued", 3, "c", "queued"),
            run("undone", 4, "d", "rolled_back"),
          ],
          turnItems: shown("first", "failed", "queued", "undone"),
        },
        selection("a"),
      ),
    ).toEqual({ modelSwitch: { from: selection("b"), to: selection("a") } });
  });

  it("skips messages clients hide", () => {
    const [first, pending, compact, answer] = shown(
      "first",
      "pending",
      "/compact",
      "async-answer:question",
    );
    expect(
      modelSwitchSince(
        {
          runs: [
            run("first", 1, "a"),
            run("pending", 2, "b", "cancelled"),
            run("/compact", 3, "c"),
            run("async-answer:question", 4, "d"),
          ],
          turnItems: [
            first!,
            { ...pending!, inputIntent: "queued_turn", status: "pending" },
            compact!,
            answer!,
          ] as OrchestrationV2ThreadProjection["turnItems"],
        },
        selection("c"),
      ),
    ).toEqual({ modelSwitch: { from: selection("a"), to: selection("c") } });
  });

  it("counts a wake whose handoff row shows the swap", () => {
    const wake = {
      ...run("wake", 2, "other"),
      contextHandoffId: ContextHandoffId.make("handoff"),
    };
    expect(
      modelSwitchSince(
        { runs: [run("first", 1, "a"), wake], turnItems: shown("first") },
        selection("other"),
      ),
    ).toEqual({});
  });

  it("records nothing for a first run or an unchanged selection", () => {
    expect(modelSwitchSince({ runs: [], turnItems: [] }, selection("a"))).toEqual({});
    // A fork's first message compares with the run it forked from.
    expect(modelSwitchSince({ runs: [], turnItems: [] }, selection("a"), selection("b"))).toEqual({
      modelSwitch: { from: selection("b"), to: selection("a") },
    });
    expect(
      modelSwitchSince({ runs: [run("first", 1, "a")], turnItems: shown("first") }, selection("a")),
    ).toEqual({});
  });
});

describe("deliveredModelSwitchNote", () => {
  const threadId = ProviderThreadId.make("provider-thread");
  const deliveredRun = (
    id: string,
    ordinal: number,
    model: string,
    providerThreadId: ProviderThreadId = threadId,
    status: OrchestrationV2Run["status"] = "completed",
  ) => ({
    run: {
      id: RunId.make(id),
      ordinal,
      status,
      providerThreadId,
      modelSelection: selection(model),
    },
    attempt: { id: RunAttemptId.make(`attempt-${id}`), runId: RunId.make(id) },
    turn: {
      providerThreadId,
      runAttemptId: RunAttemptId.make(`attempt-${id}`),
      status: "completed" as const,
    },
  });
  type DeliveredRun = ReturnType<typeof deliveredRun>;
  const note = (
    model: string,
    previous: ReadonlyArray<Omit<DeliveredRun, "turn"> & { turn: DeliveredRun["turn"] | null }>,
    options?: OrchestrationV2Run["modelSelection"]["options"],
  ) =>
    deliveredModelSwitchNote({
      run: {
        id: RunId.make("current"),
        ordinal: previous.length + 1,
        modelSelection: { ...selection(model), ...(options === undefined ? {} : { options }) },
        providerThreadId: threadId,
      },
      runs: previous.map((entry) => entry.run),
      providerTurns: previous.flatMap((entry) => (entry.turn === null ? [] : [entry.turn])),
      attempts: previous.map((entry) => entry.attempt),
    });

  it("names the model the provider thread last delivered, not just the previous run", () => {
    // The "b" run was cut before its turn reached the provider: its attempt has no
    // turn record, so the note still measures from delivered "a".
    const undelivered = { ...deliveredRun("undelivered", 2, "b", threadId, "failed"), turn: null };
    expect(note("b", [deliveredRun("first", 1, "a"), undelivered])).toBe(
      "Note: the model was changed from a to b.",
    );
  });

  it("measures from an interrupted turn, whose prompt the provider already had", () => {
    const interrupted = deliveredRun("interrupted", 2, "b", threadId, "interrupted");
    expect(note("c", [deliveredRun("first", 1, "a"), interrupted])).toBe(
      "Note: the model was changed from b to c.",
    );
  });

  it("stays quiet once the new model's turn delivered", () => {
    expect(note("b", [deliveredRun("first", 1, "a"), deliveredRun("second", 2, "b")])).toBe("");
    expect(note("b", [deliveredRun("first", 1, "b")])).toBe("");
    // The current run's own earlier attempt already carried the note (steering restart).
    const current = deliveredRun("current", 2, "b");
    expect(
      deliveredModelSwitchNote({
        run: { ...current.run, modelSelection: selection("b"), providerThreadId: threadId },
        runs: [deliveredRun("first", 1, "a").run, current.run],
        providerTurns: [deliveredRun("first", 1, "a").turn, current.turn],
        attempts: [deliveredRun("first", 1, "a").attempt, current.attempt],
      }),
    ).toBe("");
  });

  it("records nothing for a first run, a foreign thread, or a rolled-back run", () => {
    expect(note("b", [])).toBe("");
    expect(note("b", [deliveredRun("other", 1, "a", ProviderThreadId.make("other-thread"))])).toBe(
      "",
    );
    expect(note("b", [deliveredRun("rolled", 1, "a", threadId, "rolled_back")])).toBe("");
  });

  it("names stated options when only the effort changed", () => {
    const previous = deliveredRun("first", 1, "a");
    previous.run.modelSelection = {
      ...selection("a"),
      options: [{ id: "effort", value: "high" }],
    };
    expect(note("a", [previous], [{ id: "effort", value: "low" }])).toBe(
      "Note: the model was changed from a (effort=high) to a (effort=low).",
    );
  });

  it("names an added option after an undelivered attempt on the same model", () => {
    const previous = deliveredRun("first", 1, "claude-sonnet-4-6");
    const undelivered = {
      ...deliveredRun("undelivered", 2, "claude-sonnet-4-6", threadId, "failed"),
      turn: null,
    };
    undelivered.run.modelSelection = {
      ...selection("claude-sonnet-4-6"),
      options: [{ id: "contextWindow", value: "1m" }],
    };
    expect(
      note("claude-sonnet-4-6", [previous, undelivered], [{ id: "contextWindow", value: "1m" }]),
    ).toBe(
      "Note: the model was changed from claude-sonnet-4-6 to claude-sonnet-4-6 (contextWindow=1m).",
    );
  });
});
