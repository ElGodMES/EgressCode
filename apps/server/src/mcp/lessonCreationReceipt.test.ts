import { Effect } from "effect";
import { expect, it } from "@effect/vitest";

import {
  issueLessonCreationReceipt,
  CodexLessonTurn,
  ClaudeLessonTurn,
  LESSON_CREATION_RECEIPT,
} from "./lessonCreationReceipt.ts";

const caller = {
  threadId: "thread-a",
  providerSessionId: "session-a",
  providerInstanceId: "codex",
};
const item = (receipt: string) => ({
  type: "mcpToolCall",
  server: "eccode",
  tool: "ec_lesson_add",
  status: "completed",
  result: { _meta: { [LESSON_CREATION_RECEIPT]: receipt } },
});

it.effect("joins a genuine receipt to its own completed turn, in either order, once", () =>
  Effect.gen(function* () {
    const models: string[] = [];
    const create = () =>
      item(
        issueLessonCreationReceipt(caller, (model) =>
          Effect.sync(() => {
            models.push(model);
          }),
        ),
      );
    const a = new CodexLessonTurn(caller, "native-thread", "a", "requested-a");
    const b = new CodexLessonTurn(caller, "native-thread", "b", "requested-b");
    const first = create();
    yield* a.result("native-thread", "a", first);
    yield* b.complete("native-thread", "b", true);
    yield* b.result("native-thread", "a", first);
    yield* b.result("native-thread", "b", first);
    yield* a.complete("native-thread", "b", true);
    expect(models).toEqual([]);
    yield* a.complete("native-thread", "a", true);
    yield* a.result("native-thread", "a", first);
    yield* b.result("native-thread", "b", first);
    yield* b.result("native-thread", "b", create());
    expect(models).toEqual(["requested-a", "requested-b"]);
  }),
);

it.effect("does not record mismatched sessions, errors, absent results or default model", () =>
  Effect.gen(function* () {
    const models: string[] = [];
    const make = () =>
      item(
        issueLessonCreationReceipt(caller, (model) =>
          Effect.sync(() => {
            models.push(model);
          }),
        ),
      );
    const foreign = new CodexLessonTurn(
      { ...caller, providerSessionId: "foreign" },
      "native-thread",
      "a",
      "wrong",
    );
    const a = new CodexLessonTurn(caller, "native-thread", "a", "default");
    const b = new CodexLessonTurn(caller, "native-thread", "b", "requested-b");
    const receipt = make();
    yield* foreign.complete("native-thread", "a", true);
    yield* foreign.result("native-thread", "a", receipt);
    yield* a.complete("native-thread", "a", true);
    yield* a.result("native-thread", "a", make());
    yield* b.complete("native-thread", "b", true);
    yield* b.result("native-thread", "b", { ...receipt, server: "other" });
    yield* b.result("native-thread", "b", { ...receipt, status: "failed" });
    yield* b.result("native-thread", "b", {
      ...receipt,
      result: { ...receipt.result, isError: true },
    });
    yield* b.result("wrong-native-thread", "b", receipt);
    yield* b.result("native-thread", "b", { ...receipt, result: null });
    const wrongAppThread = new CodexLessonTurn(
      { ...caller, threadId: "another" },
      "native-thread",
      "b",
      "incorrect",
    );
    yield* wrongAppThread.complete("native-thread", "b", true);
    yield* wrongAppThread.result("native-thread", "b", receipt);
    const unsuccessful = new CodexLessonTurn(caller, "native-thread", "c", "not-recorded");
    yield* unsuccessful.result("native-thread", "c", receipt);
    yield* unsuccessful.complete("native-thread", "c", false);
    yield* b.result("native-thread", "b", receipt);
    expect(models).toEqual([]);
  }),
);

it.effect.each([
  "sonnet",
  "OPUS",
  "haiku",
  "fable",
  "sonnet[1m]",
  "opusplan",
  "claude-sonnet-latest",
  "claude-sonnet-4-5",
  "claude-opus-4-5",
  "claude-3-5-sonnet",
  "claude-opus-4",
  "provider-default",
])("does not use ambiguous Claude model %s as an exact source", (alias) =>
  Effect.gen(function* () {
    const confirmed: string[] = [];
    const receipt = issueLessonCreationReceipt(caller, (model) =>
      Effect.sync(() => {
        confirmed.push(model);
      }),
    );
    const turn = new ClaudeLessonTurn(caller, "native-session");
    turn.started("native-session", null, "tool", "mcp__eccode__ec_lesson_add", alias, false);
    yield* turn.result(
      "native-session",
      null,
      "tool",
      {
        _meta: { [LESSON_CREATION_RECEIPT]: receipt },
      },
      false,
    );
    expect(confirmed).toEqual([]);
  }),
);

it.effect.each([
  "claude-sonnet-4-6",
  "claude-sonnet-5",
  "claude-sonnet-4-5-20250929",
  "claude-3-5-sonnet-20241022",
])(
  "uses only the root Claude assistant model %s for the matching genuine SDK result",
  (sourceModel) =>
    Effect.gen(function* () {
      const claude = { ...caller, providerInstanceId: "claude" };
      const confirmed: string[] = [];
      const receipt = issueLessonCreationReceipt(claude, (model, kind) =>
        Effect.sync(() => {
          confirmed.push(kind + "=" + model);
        }),
      );
      const result = { _meta: { [LESSON_CREATION_RECEIPT]: receipt } };
      const turn = new ClaudeLessonTurn(claude, "native-session");
      turn.started("other-session", null, "tool", "mcp__eccode__ec_lesson_add", "wrong", false);
      turn.started(
        "native-session",
        "subagent",
        "tool",
        "mcp__eccode__ec_lesson_add",
        "wrong",
        false,
      );
      turn.started("native-session", null, "tool", "mcp__eccode__ec_lesson_add", "replayed", true);
      turn.started(
        "native-session",
        null,
        "tool",
        "mcp__eccode__ec_lesson_add",
        "<synthetic>",
        false,
      );
      yield* turn.result("native-session", null, "tool", result, false);
      expect(confirmed).toEqual([]);
      turn.started(
        "native-session",
        null,
        "tool",
        "mcp__eccode__ec_lesson_add",
        sourceModel,
        false,
      );
      yield* turn.result("native-session", null, "tool", result, true);
      yield* turn.result("native-session", null, "wrong-tool", result, false);
      yield* turn.result("native-session", null, "tool", { content: [{ text: receipt }] }, false);
      expect(confirmed).toEqual([]);
      yield* turn.result("native-session", null, "tool", result, false);
      yield* turn.result("native-session", null, "tool", result, false);
      expect(confirmed).toEqual([`model=${sourceModel}`]);
    }),
);
