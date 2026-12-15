import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import {
  mutateTeamScratchpad,
  readTeamScratchpad,
  recordAdaptiveStateToScratchpadStore,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as ExecutionTelemetryMonitor from "./ExecutionTelemetryMonitor.ts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const layerTest = ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer));

function importedItem(
  input:
    | {
        readonly role: "user";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      }
    | {
        readonly role: "assistant";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      },
): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const base = {
    id: TurnItemId.make(`turn-item:${input.id}`),
    threadId: ThreadId.make("thread:legacy-context"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:${input.id}`),
    text: input.text,
  };
  return input.role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "server",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
      }
    : {
        ...base,
        type: "assistant_message",
        streaming: false,
      };
}

it.layer(layerTest)("ContextHandoffService legacy import", (it) => {
  it.effect("prepares imported history for the first native v2 turn", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "one", text: "What did we decide?", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "two",
            text: "We decided to keep the migration lightweight.",
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.equal(handoff.strategy, "manual_context");
      assert.deepStrictEqual(handoff.fromProviderThreadIds, []);
      assert.include(handoff.summaryText, "What did we decide?");
      assert.include(handoff.summaryText, "keep the migration lightweight");
    }),
  );

  it.effect("preserves role attribution when truncating imported history", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "user",
            id: "long",
            text: `${"x".repeat(35_000)} retained final words`,
            ordinal: 1,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.isAtMost(handoff.summaryText.length, 32_000);
      assert.include(handoff.summaryText, "User:\n... retained final words");
      assert.notMatch(handoff.summaryText, /\n+x+ retained final words/);
    }),
  );

  it.effect("retains the newest oversized import even when it has no whitespace", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "assistant",
            id: "older",
            text: "older message",
            ordinal: 1,
          }),
          importedItem({
            role: "user",
            id: "long-single-token",
            text: `${"🧪".repeat(20_000)}LATEST_SINGLE_TOKEN`,
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.include(
        handoff.history?.omittedItemIds ?? [],
        TurnItemId.make("turn-item:long-single-token"),
      );
      assert.isAtMost(handoff.summaryText.length, 32_000);
      assert.include(handoff.summaryText, "User:\n... ");
      assert.include(handoff.summaryText, "LATEST_SINGLE_TOKEN");
      assert.notInclude(handoff.summaryText, "\ufffd");
    }),
  );
});

it.effect("caps the side chat context block without summarizing discarded parent history", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:side-chat-parent");
    let summarizedItems = 0;
    const parentItems = Array.from({ length: 60 }, (_, index) => ({
      ...importedItem({
        role: index % 2 === 0 ? "user" : "assistant",
        id: `parent-${index}`,
        text: `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`,
        ordinal: index,
      }),
      get text() {
        summarizedItems++;
        return `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`;
      },
    }));
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    const handoff = yield* service.prepareSideChatContext({
      parentThreadId,
      threadId: ThreadId.make("thread:side-chat"),
      targetRunId: RunId.make("run:side-chat"),
      transferId: ContextTransferId.make("transfer:side-chat"),
      toProviderThreadId: ProviderThreadId.make("provider-thread:side-chat"),
      fromProviderInstanceId: ProviderInstanceId.make("codex"),
      toProviderInstanceId: ProviderInstanceId.make("codex"),
      coveredRunOrdinals: { from: 1, to: 1 },
      parentItems,
      createdAt: DateTime.makeUnsafe(0),
    });
    const context = handoff.summaryText;
    assert.isBelow(summarizedItems, parentItems.length);

    assert.include(context, "- Earlier items truncated.");
    assert.notInclude(context, "item-0 ");
    assert.include(context, "- Assistant: item-59 ");
    assert.isAtMost(context.length, 8_000);
    assert.isTrue(context.isWellFormed());
    assert.isTrue(
      context.endsWith(
        `Use ec_thread_read on thread ${parentThreadId} to see the main thread's live state.`,
      ),
    );

    const framingOnly = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [],
    });
    assert.isTrue(framingOnly.startsWith("You are in a side chat beside the main thread."));
    assert.notInclude(framingOnly, "Main thread activity");

    const multiFilePatch = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [
        {
          id: TurnItemId.make("turn-item:patch"),
          threadId: parentThreadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 60,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(0),
          type: "file_change",
          fileName: "src/a.ts",
          changes: [
            { operation: "update", path: "src/a.ts" },
            { operation: "add", path: "src/b.ts" },
            { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
          ],
        },
      ],
    });
    assert.include(multiFilePatch, "- File change: src/a.ts, src/b.ts, src/new.ts");
  }).pipe(Effect.provide(layerTest)),
);

it("covers the run range of a very long delta", () => {
  const runs = [
    { id: RunId.make("run:long-delta-early"), ordinal: 2 },
    { id: RunId.make("run:long-delta-late"), ordinal: 5 },
  ];
  const items = Array.from({ length: 150_000 }, (_, index) => ({
    runId: runs[index % 2]!.id,
  }));

  assert.deepEqual(
    ContextHandoffService.visibleDeltaRunOrdinals({ runs }, [...items, { runId: null }]),
    { from: 2, to: 5 },
  );
});

it.effect("inherited history stops at a missing fork ancestor", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const threadId = ThreadId.make("thread:fork-of-missing");
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:fork-of-missing"),
      title: "Fork of a missing thread",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: {
        type: "run",
        threadId: ThreadId.make("thread:missing-ancestor"),
        runId: RunId.make("run:missing-ancestor"),
      },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      deletedAt: null,
    };
    const items = yield* ContextHandoffService.readInheritedHandoffItems(
      {
        getThreadRecords: (missing) =>
          Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: missing })),
      },
      thread,
    );
    assert.deepEqual(items, []);
  }),
);

it.effect(
  "preserves existing persisted telemetry counters when writing a pre-handoff recovery checkpoint",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "ec-handoff-telemetry-",
      });
      const stateDir = path.join(tempDir, "state");
      yield* fileSystem.makeDirectory(stateDir, { recursive: true });

      const now = DateTime.makeUnsafe("2026-04-01T12:00:00.000Z");
      const threadId = ThreadId.make("thread:handoff-preserve-telemetry");
      const fromProvider = ProviderInstanceId.make("opencode");
      const toProvider = ProviderInstanceId.make("codex");
      const fromProviderThreadId = ProviderThreadId.make("pt-from-telemetry");
      const toProviderThreadId = ProviderThreadId.make("pt-to-telemetry");
      const serverConfigLayer = Layer.mock(ServerConfig.ServerConfig)({
        stateDir,
        worktreesDir: path.join(stateDir, "worktrees"),
      } as ServerConfig.ServerConfig["Service"]);

      yield* Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(threadId);
        yield* mutateTeamScratchpad(scope, {
          action: "append",
          heading: "Decision",
          note: "Keep persisted telemetry totals intact across provider switches.",
          kind: "decision",
          scope: "team",
          verified: true,
        });
        yield* recordAdaptiveStateToScratchpadStore(scope, {
          telemetry: {
            inputTokens: 1200,
            cachedInputTokens: 300,
            outputTokens: 250,
            reasoningTokens: 0,
            directTokens: 1200,
            coordinationOverheadTokens: 150,
            estimatedCostUsd: 0.05,
            contextInjectionBytes: 512,
            mcpToolCallCount: 2,
            agentCommunicationBytes: 0,
            repeatedFileReadCount: 4,
            deduplicatedReadCount: 0,
            durationMs: 1000,
            verificationPassCount: 1,
            verificationFailCount: 2,
            recoveryCount: 0,
          },
        });
      }).pipe(Effect.provide(serverConfigLayer));

      const testLayer = ContextHandoffService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            IdAllocator.layer,
            serverConfigLayer,
            ExecutionTelemetryMonitor.ExecutionTelemetryMonitorLive,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed({
                  id,
                  deletedAt: null,
                  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
                  delegatedFrom: null,
                } as unknown as OrchestrationV2ThreadShell),
            }),
          ),
        ),
      );

      const { snap, pad } = yield* Effect.gen(function* () {
        const handoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
        const monitor = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;
        for (let i = 0; i < 4; i++) {
          yield* monitor.recordFileRead({ scopeKey: String(threadId), path: "src/shared.ts" });
        }
        yield* monitor.recordVerification({ scopeKey: String(threadId), passed: false });
        yield* monitor.recordVerification({ scopeKey: String(threadId), passed: false });

        yield* handoffService.prepareProviderHandoff({
          threadId,
          targetRunId: RunId.make("run:switch-preserve"),
          transferId: ContextTransferId.make("transfer:switch-preserve"),
          fromProviderThreadIds: [fromProviderThreadId],
          toProviderThreadId,
          fromProviderInstanceId: fromProvider,
          toProviderInstanceId: toProvider,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "full_thread_summary",
          runs: [],
          items: [
            importedItem({ role: "user", id: "preserve-1", text: "Keep totals", ordinal: 1 }),
          ],
          createdAt: now,
        });

        return {
          snap: yield* monitor.getSnapshot(String(threadId)),
          pad: yield* readTeamScratchpad(threadId),
        };
      }).pipe(Effect.provide(testLayer));

      assert.equal(snap.recoveryCount, 1);
      assert.isTrue(
        pad.entries.some(
          (entry) =>
            entry.metadata?.kind === "checkpoint" &&
            entry.metadata.verified === true &&
            entry.text.includes("Keep persisted telemetry totals intact"),
        ),
      );
      assert.equal(pad.telemetry?.repeatedFileReadCount, 4);
      assert.equal(pad.telemetry?.verificationFailCount, 2);
      assert.equal(pad.telemetry?.inputTokens, 1200);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
