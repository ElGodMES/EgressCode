import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@egresscode/contracts";
import {
  buildOpenAIReplayInput,
  collectUnresolvedInterruptedToolCalls,
  formatOpenAIHistoryTargetKey,
  makeAssistantMessageHistoryPayload,
  makeFunctionCallHistoryPayload,
  makeFunctionCallOutputHistoryPayload,
  makeReasoningHistoryPayload,
  makeSanitizedPendingFunctionCallPayload,
  makeUserMessageHistoryPayload,
  OpenAIHistoryStore,
  type OpenAIHistoryScope,
} from "@egresscode/provider-openai/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as OpenAIHistoryLive from "./OpenAIHistoryLive.ts";

const makeScope = (overrides?: Partial<OpenAIHistoryScope>): OpenAIHistoryScope => ({
  providerThreadId: ProviderThreadId.make("pt-sql-1"),
  providerInstanceId: ProviderInstanceId.make("openai"),
  projectId: ProjectId.make("proj-sql-1"),
  threadId: ThreadId.make("thread-sql-1"),
  targetKey: formatOpenAIHistoryTargetKey({ organizationId: "org-1", projectId: "proj-1" }),
  ...overrides,
});

describe("OpenAIHistoryLive (SQLite)", () => {
  it.effect(
    "persists encrypted reasoning and call_id pairs, isolates scopes/targets, and supports rollback and fork",
    () =>
      Effect.gen(function* () {
        const store = yield* OpenAIHistoryStore;
        const scope = makeScope();
        const otherTarget = makeScope({
          targetKey: formatOpenAIHistoryTargetKey({ organizationId: "org-2", projectId: "proj-1" }),
        });
        const forkScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-sql-fork"),
          threadId: ThreadId.make("thread-sql-fork"),
        });

        const reasoning = makeReasoningHistoryPayload({
          id: "rs_sql_1",
          summary: [{ type: "summary_text", text: "Analyzed" }],
          encrypted_content: "enc_sql_payload",
        })!;

        yield* store.append({
          scope,
          entries: [
            {
              providerTurnId: ProviderTurnId.make("turn-1"),
              runOrdinal: 1,
              itemIndex: 0,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("First turn"),
              createdAtMs: 100,
            },
            {
              providerTurnId: ProviderTurnId.make("turn-1"),
              runOrdinal: 1,
              itemIndex: 1,
              itemKind: "reasoning",
              callId: null,
              status: "committed",
              payload: reasoning,
              createdAtMs: 101,
            },
            {
              providerTurnId: ProviderTurnId.make("turn-1"),
              runOrdinal: 1,
              itemIndex: 2,
              itemKind: "function_call",
              callId: "call_sql_1",
              status: "committed",
              payload: makeFunctionCallHistoryPayload({
                call_id: "call_sql_1",
                name: "ec_ws_read",
                arguments: '{"path":"a.ts"}',
              }),
              createdAtMs: 102,
            },
            {
              providerTurnId: ProviderTurnId.make("turn-1"),
              runOrdinal: 1,
              itemIndex: 3,
              itemKind: "function_call_output",
              callId: "call_sql_1",
              status: "committed",
              payload: makeFunctionCallOutputHistoryPayload("call_sql_1", "contents"),
              createdAtMs: 103,
            },
            {
              providerTurnId: ProviderTurnId.make("turn-2"),
              runOrdinal: 2,
              itemIndex: 4,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Second turn"),
              createdAtMs: 200,
            },
          ],
        });

        const unrelatedProjectScope = makeScope({
          projectId: ProjectId.make("proj-sql-unrelated"),
        });
        yield* store.append({
          scope: unrelatedProjectScope,
          entries: [
            {
              providerTurnId: ProviderTurnId.make("turn-other-1"),
              runOrdinal: 1,
              itemIndex: 0,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Unrelated project turn 1"),
              createdAtMs: 150,
            },
            {
              providerTurnId: ProviderTurnId.make("turn-other-2"),
              runOrdinal: 2,
              itemIndex: 1,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Unrelated project turn 2"),
              createdAtMs: 250,
            },
          ],
        });

        assert.strictEqual((yield* store.load(otherTarget)).length, 0);
        const loaded = yield* store.load(scope);
        assert.strictEqual(loaded.length, 5);
        const replay = buildOpenAIReplayInput(loaded);
        assert.strictEqual(replay.length, 5);
        assert.strictEqual(
          (replay[1] as { encrypted_content?: string }).encrypted_content,
          "enc_sql_payload",
        );

        yield* store.fork({ sourceScope: scope, targetScope: forkScope, throughRunOrdinal: 1 });
        assert.strictEqual((yield* store.load(forkScope)).length, 4);

        yield* store.rollback({ scope, keepThroughRunOrdinal: 1 });
        assert.strictEqual((yield* store.load(scope)).length, 4);
        // Unrelated project sharing the same thread/providerThread/instance/target remains untouched.
        assert.strictEqual((yield* store.load(unrelatedProjectScope)).length, 2);
      }).pipe(Effect.provide(OpenAIHistoryLive.layer.pipe(Layer.provide(Sqlite.layerMemory)))),
  );

  it.effect(
    "forks by exact providerTurnId on mismatched app runs excluding same-run retries, fails closed on missing id, rolls back by turn id, and settles pending calls atomically once in SQLite",
    () =>
      Effect.gen(function* () {
        const store = yield* OpenAIHistoryStore;
        const sourceScope = makeScope();
        const forkTurn1Scope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-sql-fork-turn1"),
          threadId: ThreadId.make("thread-sql-fork-turn1"),
        });
        const forkAllScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-sql-fork-all"),
          threadId: ThreadId.make("thread-sql-fork-all"),
        });
        const otherProjectScope = makeScope({
          projectId: ProjectId.make("proj-sql-other"),
        });
        const turn1 = ProviderTurnId.make("pturn-sql-1");
        const turn1Retry = ProviderTurnId.make("pturn-sql-1-retry");
        const turn2 = ProviderTurnId.make("pturn-sql-2");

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
              payload: makeUserMessageHistoryPayload("Prior provider handoff"),
              createdAtMs: 10,
            },
            {
              providerTurnId: null,
              runOrdinal: 0,
              itemIndex: 1,
              itemKind: "assistant_message",
              callId: null,
              status: "committed",
              payload: makeAssistantMessageHistoryPayload("Prior assistant summary"),
              createdAtMs: 11,
            },
            {
              providerTurnId: turn1,
              runOrdinal: 5,
              itemIndex: 2,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Turn 1 on app run 5"),
              createdAtMs: 20,
            },
            {
              providerTurnId: turn1,
              runOrdinal: 5,
              itemIndex: 3,
              itemKind: "assistant_message",
              callId: null,
              status: "committed",
              payload: makeAssistantMessageHistoryPayload("Turn 1 reply"),
              createdAtMs: 21,
            },
            {
              providerTurnId: turn1Retry,
              runOrdinal: 5,
              itemIndex: 4,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Retry on same app run 5"),
              createdAtMs: 30,
            },
            {
              providerTurnId: turn2,
              runOrdinal: 6,
              itemIndex: 5,
              itemKind: "user_message",
              callId: null,
              status: "committed",
              payload: makeUserMessageHistoryPayload("Turn 2 on app run 6"),
              createdAtMs: 40,
            },
          ],
        });

        // Selected-turn fork preserves full handoff + turn1, excludes same-run retry and turn2.
        yield* store.fork({
          sourceScope,
          targetScope: forkTurn1Scope,
          throughProviderTurnId: turn1,
        });
        const forkedTurn1 = yield* store.load(forkTurn1Scope);
        assert.strictEqual(forkedTurn1.length, 4);
        assert.deepStrictEqual(
          forkedTurn1.map((e) => e.providerTurnId),
          [null, null, turn1, turn1],
        );

        // Fork all copies every committed entry.
        yield* store.fork({
          sourceScope,
          targetScope: forkAllScope,
        });
        assert.strictEqual((yield* store.load(forkAllScope)).length, 6);

        // Missing explicit providerTurnId fails closed and preserves existing target rows.
        const missingErr = yield* Effect.flip(
          store.fork({
            sourceScope,
            targetScope: forkTurn1Scope,
            throughProviderTurnId: ProviderTurnId.make("pturn-does-not-exist"),
          }),
        );
        assert.strictEqual(missingErr.operation, "fork");
        assert.strictEqual((yield* store.load(forkTurn1Scope)).length, 4);

        // Cross-project scope fails closed even if providerTurnId exists in another project.
        const crossProjectErr = yield* Effect.flip(
          store.fork({
            sourceScope: otherProjectScope,
            targetScope: forkAllScope,
            throughProviderTurnId: turn1,
          }),
        );
        assert.strictEqual(crossProjectErr.operation, "fork");

        // Durable pending call journal + atomic single settlement in SQLite.
        const pendingPayload = makeSanitizedPendingFunctionCallPayload(
          {
            call_id: "call_sql_pending",
            name: "ec_ws_replace",
            arguments: '{"path":"src/a.ts"}',
          },
          "Bearer sql-secret-token-1234",
        );
        yield* store.append({
          scope: forkTurn1Scope,
          entries: [
            {
              providerTurnId: turn1,
              runOrdinal: 5,
              itemIndex: 4,
              itemKind: "function_call",
              callId: "call_sql_pending",
              status: "interrupted",
              payload: pendingPayload,
              createdAtMs: 50,
            },
          ],
        });
        assert.strictEqual(
          collectUnresolvedInterruptedToolCalls(yield* store.load(forkTurn1Scope)).length,
          1,
        );

        const settled1 = yield* store.settlePendingCall({
          scope: forkTurn1Scope,
          callId: "call_sql_pending",
          committedEntries: [
            {
              providerTurnId: turn1,
              runOrdinal: 5,
              itemIndex: 4,
              itemKind: "function_call",
              callId: "call_sql_pending",
              status: "committed",
              payload: pendingPayload,
              createdAtMs: 51,
            },
            {
              providerTurnId: turn1,
              runOrdinal: 5,
              itemIndex: 5,
              itemKind: "function_call_output",
              callId: "call_sql_pending",
              status: "committed",
              payload: makeFunctionCallOutputHistoryPayload("call_sql_pending", "applied"),
              createdAtMs: 52,
            },
          ],
        });
        assert.isTrue(settled1);
        const settled2 = yield* store.settlePendingCall({
          scope: forkTurn1Scope,
          callId: "call_sql_pending",
          committedEntries: [],
        });
        assert.isFalse(settled2);
        assert.strictEqual((yield* store.load(forkTurn1Scope)).length, 6);
        assert.strictEqual(
          collectUnresolvedInterruptedToolCalls(yield* store.load(forkTurn1Scope)).length,
          0,
        );

        // Rollback by providerTurnId removes same-run retry and later runs in SQLite.
        yield* store.rollback({
          scope: sourceScope,
          keepThroughRunOrdinal: 5,
          keepThroughProviderTurnId: turn1,
        });
        const afterRollback = yield* store.load(sourceScope);
        assert.strictEqual(afterRollback.length, 4);
        assert.isFalse(afterRollback.some((e) => e.providerTurnId === turn1Retry));
        assert.isFalse(afterRollback.some((e) => e.providerTurnId === turn2));
      }).pipe(Effect.provide(OpenAIHistoryLive.layer.pipe(Layer.provide(Sqlite.layerMemory)))),
  );

  it.effect(
    "rebases selected and whole forks onto run 0 with sequential item_index in SQLite, preserves order for own runs 1/2 and rollback, supports nested forks, preserves shared-workspace unresolved calls, and fails closed on unknown rollback turn",
    () =>
      Effect.gen(function* () {
        const store = yield* OpenAIHistoryStore;
        const sourceScope = makeScope();
        const selectedForkScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-sql-rebase-selected"),
          threadId: ThreadId.make("thread-sql-rebase-selected"),
        });
        const nestedForkScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-sql-rebase-nested"),
          threadId: ThreadId.make("thread-sql-rebase-nested"),
        });
        const wholeForkScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-sql-rebase-whole"),
          threadId: ThreadId.make("thread-sql-rebase-whole"),
        });
        const unrelatedScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-sql-unrelated"),
          threadId: ThreadId.make("thread-sql-unrelated"),
        });

        const selectedTurn = ProviderTurnId.make("pturn-sql-selected");
        const retryTurn = ProviderTurnId.make("pturn-sql-retry");
        const laterTurn = ProviderTurnId.make("pturn-sql-later");
        const ownTurn1 = ProviderTurnId.make("pturn-sql-own1");
        const ownTurn2 = ProviderTurnId.make("pturn-sql-own2");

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
              callId: "call_sql_selected_unknown",
              status: "interrupted",
              payload: makeSanitizedPendingFunctionCallPayload({
                call_id: "call_sql_selected_unknown",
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
              callId: "call_sql_later_unknown",
              status: "interrupted",
              payload: makeSanitizedPendingFunctionCallPayload({
                call_id: "call_sql_later_unknown",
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
              providerTurnId: ProviderTurnId.make("pturn-sql-unrelated"),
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

        const extractTexts = (
          entries: ReadonlyArray<Awaited<ReturnType<typeof buildOpenAIReplayInput>>[number]>,
        ) =>
          entries.map(
            (item) => (item as { content?: ReadonlyArray<{ text?: string }> }).content?.[0]?.text,
          );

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
          ["call_sql_selected_unknown"],
        );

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

        assert.deepStrictEqual(
          extractTexts(buildOpenAIReplayInput(yield* store.load(selectedForkScope))),
          ["handoff", "selected", "own1", "own2"],
        );

        // Nested fork from selectedForkScope rebases onto run 0 with sequential item_index.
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
        assert.deepStrictEqual(extractTexts(buildOpenAIReplayInput(nestedEntries)), [
          "handoff",
          "selected",
          "own1",
        ]);

        // Unknown explicit rollback turn fails closed without mutating SQLite rows.
        const missingRbErr = yield* Effect.flip(
          store.rollback({
            scope: selectedForkScope,
            keepThroughRunOrdinal: 1,
            keepThroughProviderTurnId: ProviderTurnId.make("pturn-sql-missing-rb"),
          }),
        );
        assert.strictEqual(missingRbErr.operation, "rollback");
        assert.deepStrictEqual(
          extractTexts(buildOpenAIReplayInput(yield* store.load(selectedForkScope))),
          ["handoff", "selected", "own1", "own2"],
        );

        // Rollback to own run 1 preserves inherited context + own1 and drops own2.
        yield* store.rollback({
          scope: selectedForkScope,
          keepThroughRunOrdinal: 1,
          keepThroughProviderTurnId: ownTurn1,
        });
        assert.deepStrictEqual(
          extractTexts(buildOpenAIReplayInput(yield* store.load(selectedForkScope))),
          ["handoff", "selected", "own1"],
        );

        // Whole fork rebases all source runs onto run 0 in exact order.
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
          ["call_sql_selected_unknown", "call_sql_later_unknown"],
        );

        // Isolated-workspace fork omits unresolved interrupted calls in SQLite.
        const isolatedForkScope = makeScope({
          providerThreadId: ProviderThreadId.make("pt-sql-rebase-isolated"),
          threadId: ThreadId.make("thread-sql-rebase-isolated"),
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

        // Original source and unrelated scope untouched.
        assert.strictEqual((yield* store.load(sourceScope)).length, 5);
        assert.strictEqual((yield* store.load(unrelatedScope)).length, 1);
      }).pipe(Effect.provide(OpenAIHistoryLive.layer.pipe(Layer.provide(Sqlite.layerMemory)))),
  );
});
