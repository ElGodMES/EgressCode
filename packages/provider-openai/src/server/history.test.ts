import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";

import {
  buildOpenAIReplayInput,
  collectUnresolvedInterruptedToolCalls,
  extractOpenAIReplayableOutputItems,
  formatOpenAIHistoryTargetKey,
  layerInMemoryOpenAIHistoryStore,
  makeAssistantMessageHistoryPayload,
  makeFunctionCallHistoryPayload,
  makeFunctionCallOutputHistoryPayload,
  makeReasoningHistoryPayload,
  makeSanitizedPendingFunctionCallPayload,
  makeUserMessageHistoryPayload,
  OpenAIHistoryStore,
  selectCommittedStepReplayEntries,
  type OpenAIHistoryEntry,
  type OpenAIHistoryScope,
} from "./history.ts";

const makeScope = (overrides?: Partial<OpenAIHistoryScope>): OpenAIHistoryScope => ({
  providerThreadId: ProviderThreadId.make("pt-1"),
  providerInstanceId: ProviderInstanceId.make("openai"),
  projectId: ProjectId.make("proj-1"),
  threadId: ThreadId.make("thread-1"),
  targetKey: formatOpenAIHistoryTargetKey({ organizationId: "org-a", projectId: "proj-a" }),
  ...overrides,
});

describe("OpenAI conversation history", () => {
  it("preserves encrypted reasoning and pairs function_call/function_call_output by call_id while dropping interrupted or orphan calls", () => {
    const turn1 = ProviderTurnId.make("turn-1");
    const reasoningPayload = makeReasoningHistoryPayload({
      id: "rs_1",
      summary: [{ type: "summary_text", text: "Planned step" }],
      encrypted_content: "enc_blob_123",
    });
    assert.isNotNull(reasoningPayload);

    const entries: ReadonlyArray<OpenAIHistoryEntry> = [
      {
        providerTurnId: turn1,
        runOrdinal: 1,
        itemIndex: 0,
        itemKind: "user_message",
        callId: null,
        status: "committed",
        payload: makeUserMessageHistoryPayload("Inspect file"),
        createdAtMs: 1,
      },
      {
        providerTurnId: turn1,
        runOrdinal: 1,
        itemIndex: 1,
        itemKind: "reasoning",
        callId: null,
        status: "committed",
        payload: reasoningPayload!,
        createdAtMs: 2,
      },
      {
        providerTurnId: turn1,
        runOrdinal: 1,
        itemIndex: 2,
        itemKind: "function_call",
        callId: "call_ok",
        status: "committed",
        payload: makeFunctionCallHistoryPayload({
          call_id: "call_ok",
          name: "ec_ws_read",
          arguments: '{"path":"README.md"}',
        }),
        createdAtMs: 3,
      },
      {
        providerTurnId: turn1,
        runOrdinal: 1,
        itemIndex: 3,
        itemKind: "function_call_output",
        callId: "call_ok",
        status: "committed",
        payload: makeFunctionCallOutputHistoryPayload("call_ok", "file content"),
        createdAtMs: 4,
      },
      // Orphan committed function_call without output must never be replayed.
      {
        providerTurnId: turn1,
        runOrdinal: 1,
        itemIndex: 4,
        itemKind: "function_call",
        callId: "call_orphan",
        status: "committed",
        payload: makeFunctionCallHistoryPayload({
          call_id: "call_orphan",
          name: "ec_ws_replace",
          arguments: '{"path":"a.ts"}',
        }),
        createdAtMs: 5,
      },
      // Interrupted call/output must never be replayed.
      {
        providerTurnId: turn1,
        runOrdinal: 1,
        itemIndex: 5,
        itemKind: "function_call",
        callId: "call_interrupted",
        status: "interrupted",
        payload: makeFunctionCallHistoryPayload({
          call_id: "call_interrupted",
          name: "run_command",
          arguments: '{"command":"echo"}',
        }),
        createdAtMs: 6,
      },
      {
        providerTurnId: turn1,
        runOrdinal: 1,
        itemIndex: 6,
        itemKind: "assistant_message",
        callId: null,
        status: "committed",
        payload: makeAssistantMessageHistoryPayload("Done."),
        createdAtMs: 7,
      },
    ];

    const replay = buildOpenAIReplayInput(entries);
    assert.strictEqual(replay.length, 5);
    assert.strictEqual(
      (replay[1] as { encrypted_content?: string }).encrypted_content,
      "enc_blob_123",
    );
    assert.strictEqual((replay[2] as { call_id?: string }).call_id, "call_ok");
    assert.strictEqual((replay[3] as { call_id?: string }).call_id, "call_ok");
    assert.isFalse(replay.some((item) => (item as { call_id?: string }).call_id === "call_orphan"));
    assert.isFalse(
      replay.some((item) => (item as { call_id?: string }).call_id === "call_interrupted"),
    );
  });

  it("preserves exact SDK output ordering, assistant id/phase/annotations, and drops orphan reasoning on interruption", () => {
    const extracted = extractOpenAIReplayableOutputItems([
      {
        id: "msg_probe",
        type: "message",
        role: "assistant",
        status: "completed",
        phase: "commentary",
        content: [
          {
            type: "output_text",
            text: "Checking the file first.",
            annotations: [
              {
                type: "url_citation",
                start_index: 0,
                end_index: 8,
                title: "Docs",
                url: "https://developers.openai.com/api/docs/guides/conversation-state",
              },
            ],
          },
        ],
      },
      {
        id: "rs_1",
        type: "reasoning",
        summary: [{ type: "summary_text", text: "Planning call 1" }],
        encrypted_content: "enc_abc_1",
      },
      {
        id: "fc_1",
        type: "function_call",
        call_id: "call_1",
        name: "ec_ws_search",
        arguments: '{"query":"foo"}',
      },
      {
        id: "rs_2",
        type: "reasoning",
        summary: [{ type: "summary_text", text: "Planning call 2" }],
        encrypted_content: "enc_abc_2",
      },
      {
        id: "fc_2",
        type: "function_call",
        call_id: "call_2",
        name: "ec_ws_read",
        arguments: '{"path":"README.md"}',
      },
    ]);

    assert.strictEqual(extracted.orderedItems.length, 5);
    assert.deepStrictEqual(
      extracted.orderedItems.map((item) => item.itemKind),
      ["assistant_message", "reasoning", "function_call", "reasoning", "function_call"],
    );
    assert.strictEqual(extracted.functionCalls.length, 2);

    const commentaryPayload = extracted.orderedItems[0]?.payload as {
      id?: string;
      phase?: string;
      content?: ReadonlyArray<{ annotations?: ReadonlyArray<unknown> }>;
    };
    assert.strictEqual(commentaryPayload.id, "msg_probe");
    assert.strictEqual(commentaryPayload.phase, "commentary");
    assert.strictEqual(commentaryPayload.content?.[0]?.annotations?.length, 1);

    const turnId = ProviderTurnId.make("turn-probe");

    // 1) Interrupted before call_1 settles: commentary message preserved with id/phase, orphan rs_1 dropped.
    const interruptedBeforeFirst = selectCommittedStepReplayEntries({
      orderedItems: extracted.orderedItems,
      settledCallOutputs: new Map(),
      providerTurnId: turnId,
      runOrdinal: 1,
      startItemIndex: 0,
      createdAtMs: 100,
    });
    assert.deepStrictEqual(
      interruptedBeforeFirst.map((entry) => entry.itemKind),
      ["assistant_message"],
    );
    const replayBeforeFirst = buildOpenAIReplayInput(interruptedBeforeFirst);
    assert.strictEqual(replayBeforeFirst.length, 1);
    assert.strictEqual((replayBeforeFirst[0] as { id?: string }).id, "msg_probe");
    assert.strictEqual((replayBeforeFirst[0] as { phase?: string }).phase, "commentary");

    // 2) Interrupted after call_1 settled and before call_2 settled: keeps msg_probe, rs_1, call_1, output_1; drops orphan rs_2 and call_2.
    const interruptedMidBatch = selectCommittedStepReplayEntries({
      orderedItems: extracted.orderedItems,
      settledCallOutputs: new Map([["call_1", "search-hit"]]),
      providerTurnId: turnId,
      runOrdinal: 1,
      startItemIndex: 0,
      createdAtMs: 100,
    });
    assert.deepStrictEqual(
      interruptedMidBatch.map((entry) => entry.itemKind),
      ["assistant_message", "reasoning", "function_call", "function_call_output"],
    );
    const replayMidBatch = buildOpenAIReplayInput(interruptedMidBatch);
    assert.strictEqual(replayMidBatch.length, 4);
    assert.strictEqual(
      (replayMidBatch[1] as { encrypted_content?: string }).encrypted_content,
      "enc_abc_1",
    );
    assert.strictEqual((replayMidBatch[2] as { call_id?: string }).call_id, "call_1");
    assert.strictEqual((replayMidBatch[3] as { call_id?: string }).call_id, "call_1");

    // 3) Both calls settle: exact original order preserved, followed by outputs in call order.
    const fullSettled = selectCommittedStepReplayEntries({
      orderedItems: extracted.orderedItems,
      settledCallOutputs: new Map([
        ["call_1", "search-hit"],
        ["call_2", "readme-body"],
      ]),
      providerTurnId: turnId,
      runOrdinal: 1,
      startItemIndex: 0,
      createdAtMs: 100,
    });
    assert.deepStrictEqual(
      fullSettled.map((entry) => entry.itemKind),
      [
        "assistant_message",
        "reasoning",
        "function_call",
        "reasoning",
        "function_call",
        "function_call_output",
        "function_call_output",
      ],
    );

    // 4) Defense-in-depth: buildOpenAIReplayInput strips orphan reasoning even if persisted ahead of an unpaired call or next user turn.
    const orphanEntries: ReadonlyArray<OpenAIHistoryEntry> = [
      {
        providerTurnId: turnId,
        runOrdinal: 1,
        itemIndex: 0,
        itemKind: "user_message",
        callId: null,
        status: "committed",
        payload: makeUserMessageHistoryPayload("Turn 1"),
        createdAtMs: 1,
      },
      {
        providerTurnId: turnId,
        runOrdinal: 1,
        itemIndex: 1,
        itemKind: "reasoning",
        callId: null,
        status: "committed",
        payload: extracted.orderedItems[1]!.payload,
        createdAtMs: 2,
      },
      {
        providerTurnId: turnId,
        runOrdinal: 1,
        itemIndex: 2,
        itemKind: "function_call",
        callId: "unpaired_call",
        status: "committed",
        payload: extracted.orderedItems[2]!.payload,
        createdAtMs: 3,
      },
      {
        providerTurnId: ProviderTurnId.make("turn-2"),
        runOrdinal: 2,
        itemIndex: 3,
        itemKind: "user_message",
        callId: null,
        status: "committed",
        payload: makeUserMessageHistoryPayload("Turn 2"),
        createdAtMs: 4,
      },
    ];
    const cleanReplay = buildOpenAIReplayInput(orphanEntries);
    assert.strictEqual(cleanReplay.length, 2);
    assert.isFalse(cleanReplay.some((item) => item.type === "reasoning"));
  });

  it.effect(
    "isolates history across project, thread, instance, and OpenAI target keys and supports rollback/fork",
    () =>
      Effect.gen(function* () {
        const store = yield* OpenAIHistoryStore;
        const scopeA = makeScope();
        const scopeDifferentTarget = makeScope({
          targetKey: formatOpenAIHistoryTargetKey({ organizationId: "org-b", projectId: "proj-a" }),
        });
        const scopeDifferentProject = makeScope({ projectId: ProjectId.make("proj-2") });
        const scopeFork = makeScope({
          providerThreadId: ProviderThreadId.make("pt-fork"),
          threadId: ThreadId.make("thread-fork"),
        });

        yield* store.append({
          scope: scopeA,
          entries: [
            {
              providerTurnId: ProviderTurnId.make("turn-1"),
              runOrdinal: 1,
              itemIndex: 0,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Turn 1"),
              createdAtMs: 10,
            },
            {
              providerTurnId: ProviderTurnId.make("turn-2"),
              runOrdinal: 2,
              itemIndex: 1,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Turn 2"),
              createdAtMs: 20,
            },
          ],
        });

        assert.strictEqual((yield* store.load(scopeDifferentTarget)).length, 0);
        assert.strictEqual((yield* store.load(scopeDifferentProject)).length, 0);
        assert.strictEqual((yield* store.load(scopeA)).length, 2);

        yield* store.fork({
          sourceScope: scopeA,
          targetScope: scopeFork,
          throughRunOrdinal: 1,
        });
        const forked = yield* store.load(scopeFork);
        assert.strictEqual(forked.length, 1);
        assert.strictEqual(forked[0]?.runOrdinal, 0);
        assert.strictEqual(forked[0]?.itemIndex, 0);

        yield* store.rollback({ scope: scopeA, keepThroughRunOrdinal: 1 });
        const rolledBack = yield* store.load(scopeA);
        assert.strictEqual(rolledBack.length, 1);
        assert.strictEqual(rolledBack[0]?.runOrdinal, 1);
      }).pipe(Effect.provide(layerInMemoryOpenAIHistoryStore)),
  );

  it.effect(
    "forks by exact providerTurnId cutoff excluding same-run retries, fails closed on missing turn, and settles pending calls once",
    () =>
      Effect.gen(function* () {
        const store = yield* OpenAIHistoryStore;
        const sourceScope = makeScope();
        const forkScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-fork-turn"),
          threadId: ThreadId.make("thread-fork-turn"),
        });
        const turn1 = ProviderTurnId.make("pturn-1");
        const turn1Retry = ProviderTurnId.make("pturn-1-retry");
        const turn2 = ProviderTurnId.make("pturn-2");

        yield* store.append({
          scope: sourceScope,
          entries: [
            {
              providerTurnId: null,
              runOrdinal: 0,
              itemIndex: 0,
              itemKind: "handoff",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Handoff context"),
              createdAtMs: 1,
            },
            {
              providerTurnId: turn1,
              runOrdinal: 5,
              itemIndex: 1,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Provider turn 1 on run 5"),
              createdAtMs: 2,
            },
            {
              providerTurnId: turn1,
              runOrdinal: 5,
              itemIndex: 2,
              itemKind: "assistant_message",
              callId: null,
              status: "committed",
              payload: makeAssistantMessageHistoryPayload("Turn 1 answer"),
              createdAtMs: 3,
            },
            {
              providerTurnId: turn1Retry,
              runOrdinal: 5,
              itemIndex: 3,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Same-run retry on run 5"),
              createdAtMs: 4,
            },
            {
              providerTurnId: turn2,
              runOrdinal: 6,
              itemIndex: 4,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Provider turn 2 on run 6"),
              createdAtMs: 5,
            },
          ],
        });

        // Fork through turn1: keeps handoff + turn1 only, excludes same-run retry and turn2.
        yield* store.fork({
          sourceScope,
          targetScope: forkScope,
          throughProviderTurnId: turn1,
        });
        const forked = yield* store.load(forkScope);
        assert.strictEqual(forked.length, 3);
        assert.strictEqual(forked[0]?.itemKind, "handoff");
        assert.strictEqual(forked[1]?.providerTurnId, turn1);
        assert.strictEqual(forked[2]?.providerTurnId, turn1);

        // Missing explicit providerTurnId fails closed and does NOT overwrite existing forkScope.
        const missingErr = yield* Effect.flip(
          store.fork({
            sourceScope,
            targetScope: forkScope,
            throughProviderTurnId: ProviderTurnId.make("pturn-missing"),
          }),
        );
        assert.strictEqual(missingErr.operation, "fork");
        assert.strictEqual((yield* store.load(forkScope)).length, 3);

        // Durable pending journal redacts credentials and settles atomically once.
        const pendingPayload = makeSanitizedPendingFunctionCallPayload(
          {
            call_id: "call_pending_1",
            name: "ec_ws_replace",
            arguments: '{"token":"Bearer secret-tok-12345","path":"a.ts"}',
          },
          "Bearer secret-tok-12345",
        );
        assert.notInclude(JSON.stringify(pendingPayload), "secret-tok-12345");

        yield* store.append({
          scope: forkScope,
          entries: [
            {
              providerTurnId: turn1,
              runOrdinal: 5,
              itemIndex: 3,
              itemKind: "function_call",
              callId: "call_pending_1",
              status: "interrupted",
              payload: pendingPayload,
              createdAtMs: 6,
            },
          ],
        });
        const unresolved = collectUnresolvedInterruptedToolCalls(yield* store.load(forkScope));
        assert.strictEqual(unresolved.length, 1);
        assert.strictEqual(unresolved[0]?.callId, "call_pending_1");
        assert.strictEqual(unresolved[0]?.name, "ec_ws_replace");
        assert.notInclude(unresolved[0]?.argumentsPreview ?? "", "secret-tok-12345");
        assert.isTrue(unresolved[0]?.argumentsRedacted);
        assert.isNull(unresolved[0]?.canonicalArguments);

        const firstSettle = yield* store.settlePendingCall({
          scope: forkScope,
          callId: "call_pending_1",
          committedEntries: [
            {
              providerTurnId: turn1,
              runOrdinal: 5,
              itemIndex: 3,
              itemKind: "function_call",
              callId: "call_pending_1",
              status: "committed",
              payload: pendingPayload,
              createdAtMs: 7,
            },
            {
              providerTurnId: turn1,
              runOrdinal: 5,
              itemIndex: 4,
              itemKind: "function_call_output",
              callId: "call_pending_1",
              status: "committed",
              payload: makeFunctionCallOutputHistoryPayload("call_pending_1", "ok"),
              createdAtMs: 8,
            },
          ],
        });
        assert.isTrue(firstSettle);
        // Second settle is a no-op (single settlement guarantee).
        const secondSettle = yield* store.settlePendingCall({
          scope: forkScope,
          callId: "call_pending_1",
          committedEntries: [],
        });
        assert.isFalse(secondSettle);
        assert.strictEqual(
          collectUnresolvedInterruptedToolCalls(yield* store.load(forkScope)).length,
          0,
        );

        // Rollback by providerTurnId removes same-run retry and later runs.
        yield* store.rollback({
          scope: sourceScope,
          keepThroughRunOrdinal: 5,
          keepThroughProviderTurnId: turn1,
        });
        const rolledBack = yield* store.load(sourceScope);
        assert.strictEqual(rolledBack.length, 3);
        assert.isFalse(rolledBack.some((e) => e.providerTurnId === turn1Retry));
        assert.isFalse(rolledBack.some((e) => e.providerTurnId === turn2));
      }).pipe(Effect.provide(layerInMemoryOpenAIHistoryStore)),
  );

  it.effect(
    "rebases forked history onto run 0 with sequential itemIndex for real target runs 1 and 2, nested forks, shared-workspace unresolved calls, and fail-closed missing-turn rollback",
    () =>
      Effect.gen(function* () {
        const store = yield* OpenAIHistoryStore;
        const sourceScope = makeScope();
        const selectedForkScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-fork-rebase-selected"),
          threadId: ThreadId.make("thread-fork-rebase-selected"),
        });
        const nestedForkScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-fork-rebase-nested"),
          threadId: ThreadId.make("thread-fork-rebase-nested"),
        });
        const wholeForkScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-fork-rebase-whole"),
          threadId: ThreadId.make("thread-fork-rebase-whole"),
        });
        const unrelatedScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-unrelated"),
          threadId: ThreadId.make("thread-unrelated"),
        });
        const selectedTurn = ProviderTurnId.make("pturn-selected");
        const retryTurn = ProviderTurnId.make("pturn-retry");
        const laterTurn = ProviderTurnId.make("pturn-later");
        const ownTurn1 = ProviderTurnId.make("pturn-own-1");
        const ownTurn2 = ProviderTurnId.make("pturn-own-2");

        yield* store.append({
          scope: sourceScope,
          entries: [
            {
              providerTurnId: null,
              runOrdinal: 0,
              itemIndex: 0,
              itemKind: "handoff",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("handoff"),
              createdAtMs: 1,
            },
            {
              providerTurnId: selectedTurn,
              runOrdinal: 5,
              itemIndex: 1,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("selected"),
              createdAtMs: 2,
            },
            {
              providerTurnId: selectedTurn,
              runOrdinal: 5,
              itemIndex: 2,
              itemKind: "function_call",
              callId: "call_selected_unknown",
              status: "interrupted",
              payload: makeSanitizedPendingFunctionCallPayload({
                call_id: "call_selected_unknown",
                name: "ec_ws_replace",
                arguments: '{"path":"src/a.ts","old":"1","new":"2"}',
              }),
              createdAtMs: 3,
            },
            {
              providerTurnId: retryTurn,
              runOrdinal: 5,
              itemIndex: 3,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("same-run-retry"),
              createdAtMs: 4,
            },
            {
              providerTurnId: laterTurn,
              runOrdinal: 6,
              itemIndex: 4,
              itemKind: "function_call",
              callId: "call_later_unknown",
              status: "interrupted",
              payload: makeSanitizedPendingFunctionCallPayload({
                call_id: "call_later_unknown",
                name: "run_command",
                arguments: '{"command":"npm test"}',
              }),
              createdAtMs: 5,
            },
          ],
        });
        yield* store.append({
          scope: unrelatedScope,
          entries: [
            {
              providerTurnId: ProviderTurnId.make("pturn-unrelated"),
              runOrdinal: 1,
              itemIndex: 0,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("unrelated"),
              createdAtMs: 1,
            },
          ],
        });

        // Selected-turn fork rebases inherited entries to runOrdinal=0, sequential itemIndex,
        // and preserves unresolved interrupted call within cutoff (excluding later call).
        yield* store.fork({
          sourceScope,
          targetScope: selectedForkScope,
          throughProviderTurnId: selectedTurn,
        });
        const forkedInitial = yield* store.load(selectedForkScope);
        assert.deepStrictEqual(
          forkedInitial.map((e) => [e.runOrdinal, e.itemIndex, e.status]),
          [
            [0, 0, "committed"],
            [0, 1, "committed"],
            [0, 2, "interrupted"],
          ],
        );
        assert.deepStrictEqual(
          collectUnresolvedInterruptedToolCalls(forkedInitial).map((c) => c.callId),
          ["call_selected_unknown"],
        );

        // Append target's own runs 1 and 2 (matching Orchestrator numbering for a new thread).
        yield* store.append({
          scope: selectedForkScope,
          entries: [
            {
              providerTurnId: ownTurn1,
              runOrdinal: 1,
              itemIndex: 3,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("own1"),
              createdAtMs: 10,
            },
            {
              providerTurnId: ownTurn2,
              runOrdinal: 2,
              itemIndex: 4,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("own2"),
              createdAtMs: 20,
            },
          ],
        });

        const extractTexts = (entries: ReadonlyArray<OpenAIHistoryEntry>) =>
          buildOpenAIReplayInput(entries).map(
            (item) => (item as { content?: ReadonlyArray<{ text?: string }> }).content?.[0]?.text,
          );

        assert.deepStrictEqual(extractTexts(yield* store.load(selectedForkScope)), [
          "handoff",
          "selected",
          "own1",
          "own2",
        ]);

        // Nested fork from selectedForkScope rebases all entries (run 0, 1, 2) onto run 0.
        yield* store.fork({
          sourceScope: selectedForkScope,
          targetScope: nestedForkScope,
          throughProviderTurnId: ownTurn1,
        });
        const nestedEntries = yield* store.load(nestedForkScope);
        assert.isTrue(nestedEntries.every((e) => e.runOrdinal === 0));
        assert.deepStrictEqual(
          nestedEntries.map((e) => e.itemIndex),
          nestedEntries.map((_, idx) => idx),
        );
        assert.deepStrictEqual(extractTexts(nestedEntries), ["handoff", "selected", "own1"]);

        // Explicit missing rollback turn fails closed without mutating target history.
        const missingRbErr = yield* Effect.flip(
          store.rollback({
            scope: selectedForkScope,
            keepThroughRunOrdinal: 1,
            keepThroughProviderTurnId: ProviderTurnId.make("pturn-missing-rb"),
          }),
        );
        assert.strictEqual(missingRbErr.operation, "rollback");
        assert.deepStrictEqual(extractTexts(yield* store.load(selectedForkScope)), [
          "handoff",
          "selected",
          "own1",
          "own2",
        ]);

        // Rollback target to own run 1 preserves inherited context + own1 and drops own2.
        yield* store.rollback({
          scope: selectedForkScope,
          keepThroughRunOrdinal: 1,
          keepThroughProviderTurnId: ownTurn1,
        });
        assert.deepStrictEqual(extractTexts(yield* store.load(selectedForkScope)), [
          "handoff",
          "selected",
          "own1",
        ]);

        // Whole fork rebases all source runs (0, 5, 6) onto run 0 in exact order.
        yield* store.fork({
          sourceScope,
          targetScope: wholeForkScope,
        });
        const wholeEntries = yield* store.load(wholeForkScope);
        assert.isTrue(wholeEntries.every((e) => e.runOrdinal === 0));
        assert.deepStrictEqual(
          wholeEntries.map((e) => e.itemIndex),
          wholeEntries.map((_, idx) => idx),
        );
        assert.deepStrictEqual(
          collectUnresolvedInterruptedToolCalls(wholeEntries).map((c) => c.callId),
          ["call_selected_unknown", "call_later_unknown"],
        );

        // Isolated-workspace fork omits unresolved interrupted calls.
        const isolatedForkScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-fork-rebase-isolated"),
          threadId: ThreadId.make("thread-fork-rebase-isolated"),
        });
        yield* store.fork({
          sourceScope,
          targetScope: isolatedForkScope,
          throughProviderTurnId: selectedTurn,
          preserveUnresolvedInterruptedCalls: false,
        });
        assert.strictEqual(
          collectUnresolvedInterruptedToolCalls(yield* store.load(isolatedForkScope)).length,
          0,
        );

        // Source and unrelated scopes remain completely unchanged.
        assert.strictEqual((yield* store.load(sourceScope)).length, 5);
        assert.strictEqual((yield* store.load(unrelatedScope)).length, 1);
      }).pipe(Effect.provide(layerInMemoryOpenAIHistoryStore)),
  );
});
