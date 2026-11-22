import {
  EnvironmentId,
  OrchestrationV2ConversationExport,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
} from "@egresscode/contracts";
import {
  formatConversationExportJson,
  formatConversationExportMarkdown,
} from "@egresscode/shared/conversationExport";
import { serializeScratchpad } from "@egresscode/shared/scratchpad";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { readTeamScratchpad, teamScratchpadScope } from "../teamScratchpadStore.ts";
import * as ConversationExport from "./ConversationExportService.ts";
import { OrchestratorProjectionError } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const rootId = ThreadId.make("export-root");
const environmentId = EnvironmentId.make("export-environment");
const iso = "2026-03-04T05:06:07.000Z";
const at = DateTime.makeUnsafe(iso);
const finished = DateTime.makeUnsafe("2026-03-04T05:06:12.000Z");
const decodeItem = Schema.decodeUnknownSync(OrchestrationV2TurnItem);
const decodeRun = Schema.decodeSync(OrchestrationV2Run);
const decodeAttempt = Schema.decodeSync(OrchestrationV2RunAttempt);
const decodeProviderTurn = Schema.decodeSync(OrchestrationV2ProviderTurn);
const decodeMessage = Schema.decodeSync(OrchestrationV2ConversationMessage);
const decodeSubagent = Schema.decodeSync(OrchestrationV2Subagent);
const decodeExportJson = Schema.decodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationExport),
);
const project = Schema.decodeSync(ProjectStore.ProjectRow)({
  projectId: "project:mcp-test",
  title: "Export project",
  workspaceRoot: "/work/export",
  hasCustomTitle: true,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: iso,
  updatedAt: iso,
  deletedAt: iso,
});

const projection = (id: ThreadId, overrides: Partial<OrchestrationV2ThreadProjection> = {}) => ({
  ...idleThreadProjection(liveThreadShell(id)),
  ...overrides,
});

const exportLayer = (
  projections: ReadonlyArray<OrchestrationV2ThreadProjection>,
  readOverrides?: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection | null>,
) => {
  const threads = new Map(projections.map((value) => [value.thread.id, value]));
  const findThread = (id: ThreadId) => threads.get(id)?.thread ?? null;
  const getThreadProjection = Effect.fn("ConversationExportTest.getThreadProjection")(function* (
    id: ThreadId,
  ) {
    const found = readOverrides?.has(id) ? readOverrides.get(id) : threads.get(id);
    if (found == null) {
      return yield* new OrchestratorProjectionError({
        threadId: id,
        cause: new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id }),
      });
    }
    return found;
  });
  return ConversationExport.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadProjection,
          getThreadRecords: getThreadProjection,
          getThreadShell: (id) => {
            const thread = findThread(id);
            return Effect.succeed(thread === null ? null : { ...liveThreadShell(id), ...thread });
          },
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: (id, options) =>
            Effect.succeed(
              Option.liftPredicate(
                project,
                (row) => row.projectId === id && options?.includeDeleted === true,
              ),
            ),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThread: (id) => Effect.succeed(findThread(id)),
        }),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
    Layer.provideMerge(ServerConfig.layerTest(".", { prefix: "conversation-export-" })),
    Layer.provideMerge(NodeServices.layer),
  );
};

function itemRow(
  threadId: ThreadId,
  position: number,
  fields: object,
): OrchestrationV2ProjectedTurnItem {
  const item = decodeItem({
    id: `${threadId}-item-${position}`,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: position,
    status: "completed",
    title: "Work",
    startedAt: at,
    completedAt: finished,
    updatedAt: finished,
    ...fields,
  });
  return { position, visibility: "local", sourceThreadId: threadId, sourceItemId: item.id, item };
}

it.effect(
  "exports run metadata and full canonical items in timeline order through both serializers",
  () => {
    const run = decodeRun({
      id: "run-export",
      threadId: rootId,
      ordinal: 1,
      providerInstanceId: "codex",
      modelSelection: {
        instanceId: "codex",
        model: "requested-model",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      providerThreadId: "provider-thread",
      userMessageId: "user-message",
      rootNodeId: "root-node",
      activeAttemptId: "attempt",
      status: "completed",
      requestedAt: DateTime.makeUnsafe("2026-03-04T05:06:00.000Z"),
      startedAt: DateTime.makeUnsafe("2026-03-04T05:06:05.000Z"),
      workStartedAt: at,
      completedAt: finished,
      checkpointId: null,
      contextHandoffId: null,
      restartContinuationOfRunId: "prior-run",
    });
    const attempt = decodeAttempt({
      id: "attempt",
      runId: run.id,
      attemptOrdinal: 1,
      rootNodeId: "root-node",
      providerInstanceId: "codex",
      providerThreadId: "provider-thread",
      providerTurnId: "native-turn-1",
      reason: "initial",
      status: "completed",
      startedAt: at,
      completedAt: finished,
    });
    const tokenUsage = { usedTokens: 260, updatedAt: iso };
    const turnTokenUsage = {
      usageStatus: "complete",
      usageScope: "main_agent",
      inputTokens: 200,
      outputTokens: 60,
      hasSubagents: false,
    } as const;
    const providerTurn = decodeProviderTurn({
      id: "native-turn-2",
      providerThreadId: "provider-thread",
      nodeId: "root-node",
      runAttemptId: attempt.id,
      nativeTurnRef: null,
      ordinal: 2,
      status: "completed",
      startedAt: at,
      completedAt: finished,
      model: "executed-model",
      tokenUsage,
      turnTokenUsage,
    });
    const message = decodeMessage({
      id: "user-message",
      threadId: rootId,
      runId: run.id,
      nodeId: null,
      role: "user",
      text: "Task input",
      attachments: [],
      streaming: false,
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: "sender",
      linkedSender: { environmentId: "linked", threadId: "linked-sender", title: "Linked lead" },
      scheduledTaskId: "scheduled-task",
      createdAt: at,
      updatedAt: at,
    });
    const body = "full 界 output\n".repeat(4_000);
    const toolOutput = {
      content: [
        { type: "text", text: body },
        { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
      ],
      structuredContent: { result: body },
    };
    const rows = [
      itemRow(rootId, 0, { type: "reasoning", text: "Before run", streaming: false }),
      itemRow(rootId, 1, { type: "reasoning", runId: run.id, text: body, streaming: false }),
      itemRow(rootId, 2, { type: "command_execution", runId: run.id, input: body, output: body }),
      itemRow(rootId, 3, {
        type: "dynamic_tool",
        runId: run.id,
        toolName: "check",
        input: { query: body },
        output: toolOutput,
      }),
      itemRow(rootId, 4, {
        type: "file_change",
        runId: run.id,
        fileName: "notes.md",
        diffStr: body,
      }),
      itemRow(rootId, 5, { type: "reasoning", text: "After run", streaming: false }),
      itemRow(rootId, 6, {
        type: "reasoning",
        runId: run.id,
        text: "Resumed work",
        streaming: false,
      }),
    ];
    const base = projection(rootId);
    const root = projection(rootId, {
      thread: {
        ...base.thread,
        title: "Export root",
        worktreePath: "/work/export/topic",
        branch: "topic",
        agentRoles: [{ id: "coder", label: "Coder" }],
        agentRoleAssignments: { coder: run.modelSelection },
      },
      runs: [run],
      attempts: [attempt],
      providerTurns: [providerTurn, { ...providerTurn, ordinal: 1, model: "earlier-model" }],
      messages: [message],
      visibleTurnItems: rows,
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at));
      const service = yield* ConversationExport.ConversationExportService;
      const data = yield* service.exportThread(rootId);
      expect(data).toMatchObject({
        schemaVersion: 1,
        exportedAt: iso,
        environmentId,
        teamWorkspace: null,
        thread: {
          threadId: rootId,
          title: "Export root",
          projectTitle: project.title,
          workspaceRoot: project.workspaceRoot,
          worktreePath: "/work/export/topic",
          branch: "topic",
          createdAt: root.thread.createdAt,
          updatedAt: root.thread.updatedAt,
        },
      });
      expect(data.thread.turns.map((turn) => turn.runId)).toEqual([null, run.id, null, run.id]);
      expect(data.thread.turns[0]).toEqual({ runId: null, items: [rows[0]?.item] });
      const turn = data.thread.turns[1]!;
      expect(turn).toMatchObject({
        status: "completed",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: message.senderThreadId,
        linkedSender: message.linkedSender,
        scheduledTaskId: message.scheduledTaskId,
        agentRole: "Coder",
        providerInstanceId: "codex",
        providerDisplayName: "Codex",
        requestedModel: "requested-model",
        executedModel: "executed-model",
        options: run.modelSelection.options,
        requestedAt: run.requestedAt,
        startedAt: at,
        completedAt: finished,
        durationMs: 5_000,
        tokenUsage,
        turnTokenUsage,
        restartContinuationOfRunId: "prior-run",
      });
      expect(turn.items).toEqual([
        rows[1]?.item,
        rows[2]?.item,
        {
          ...rows[3]?.item,
          output: {
            ...toolOutput,
            content: [toolOutput.content[0], { type: "image", mimeType: "image/png" }],
          },
        },
        rows[4]?.item,
      ]);
      const markdown = formatConversationExportMarkdown(data);
      expect(markdown).toContain("executed-model");
      expect(markdown).toContain(body.trimEnd());
      expect(markdown).not.toContain("aGVsbG8=");
      expect(yield* decodeExportJson(formatConversationExportJson(data))).toEqual(data);
    }).pipe(Effect.provide(exportLayer([root])));
  },
);

it.effect("rejects accumulated export items whose escaped JSON exceeds 64 MiB", () => {
  const text = "\u0000".repeat(3 * 1024 * 1024);
  const rows = Array.from({ length: 4 }, (_, position) =>
    itemRow(rootId, position, { type: "reasoning", text, streaming: false }),
  );
  const root = projection(rootId, { visibleTurnItems: rows });
  return Effect.gen(function* () {
    const service = yield* ConversationExport.ConversationExportService;
    const error = yield* Effect.flip(service.exportThread(rootId));
    expect(error).toEqual(new ConversationExport.ThreadExportTooLargeError({ threadId: rootId }));
  }).pipe(Effect.provide(exportLayer([root])));
});

it.effect("resolves explicit delegated roles before model matches and skips ordinary runs", () => {
  const childId = ThreadId.make("role-child");
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "shared-model" };
  const roles = [
    { id: "coder", label: "Coder" },
    { id: "reviewer", label: "Reviewer" },
  ];
  const withRun = (id: ThreadId, text: string) => {
    const run = decodeRun({
      id: `${id}-run`,
      threadId: id,
      ordinal: 1,
      providerInstanceId: "codex",
      modelSelection: selection,
      userMessageId: `${id}-message`,
      providerThreadId: null,
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      requestedAt: at,
      startedAt: at,
      completedAt: finished,
      checkpointId: null,
      contextHandoffId: null,
    });
    const message = decodeMessage({
      id: run.userMessageId,
      threadId: id,
      runId: run.id,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: at,
      updatedAt: at,
    });
    return projection(id, {
      runs: [run],
      messages: [message],
      visibleTurnItems: [
        itemRow(id, 0, { type: "reasoning", runId: run.id, text: "Work", streaming: false }),
      ],
    });
  };
  const root = withRun(rootId, "Act as the review sub-agent for this task.\n\nAn ordinary prompt.");
  const child = withRun(childId, "Act as the review sub-agent for this task.\n\nReview the diff.");
  return Effect.gen(function* () {
    const service = yield* ConversationExport.ConversationExportService;
    const ordinary = yield* service.exportThread(rootId);
    const delegated = yield* service.exportThread(childId);
    expect([ordinary.thread.turns[0]?.agentRole, delegated.thread.turns[0]?.agentRole]).toEqual([
      null,
      "Reviewer",
    ]);
  }).pipe(
    Effect.provide(
      exportLayer([
        {
          ...root,
          thread: { ...root.thread, agentRoles: roles, agentRoleAssignments: { coder: selection } },
        },
        {
          ...child,
          thread: {
            ...child.thread,
            agentRoles: roles,
            agentRoleAssignments: { coder: selection, reviewer: selection },
            lineage: {
              rootThreadId: rootId,
              parentThreadId: rootId,
              relationshipToParent: "subagent",
            },
          },
        },
      ]),
    ),
  );
});

it.effect(
  "joins inherited subagents and walks local children with cycle, missing, deleted, and remote statuses",
  () => {
    const sourceId = ThreadId.make("ancestor");
    const childId = ThreadId.make("child");
    const grandchildId = ThreadId.make("grandchild");
    const deletedId = ThreadId.make("deleted");
    const missingId = ThreadId.make("missing");
    const newlyDeletedId = ThreadId.make("newly-deleted");
    const newlyMissingId = ThreadId.make("newly-missing");
    const remoteChild = { environmentId, threadId: ThreadId.make("remote-child"), label: "Remote" };
    const task = (threadId: ThreadId, position: number, childThreadId: ThreadId | null) => {
      const subagent = decodeSubagent({
        id: `${threadId}-task-${position}`,
        threadId,
        childThreadId,
        runId: null,
        parentNodeId: "root-node",
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "codex",
        providerThreadId: null,
        nativeTaskRef: null,
        prompt: "Complete task",
        title: "Task",
        model: null,
        status: "completed",
        result: "Task result",
        startedAt: at,
        completedAt: finished,
        updatedAt: finished,
        ...(childThreadId === null ? { remoteChild } : {}),
      });
      const row = itemRow(threadId, position, {
        type: "subagent",
        subagentId: subagent.id,
        childThreadId,
        driver: subagent.driver,
        origin: subagent.origin,
        providerInstanceId: subagent.providerInstanceId,
        prompt: subagent.prompt,
        result: subagent.result,
      });
      return { subagent, row };
    };
    const inherited = task(sourceId, 0, childId);
    const child = task(childId, 0, grandchildId);
    const fallbacks = [rootId, deletedId, missingId, null, newlyDeletedId, newlyMissingId].map(
      (id, index) => task(grandchildId, index, id),
    );
    const deleted = projection(deletedId);
    const newlyDeleted = projection(newlyDeletedId);
    return Effect.gen(function* () {
      const service = yield* ConversationExport.ConversationExportService;
      const data = yield* service.exportThread(rootId);
      const inheritedItem = data.thread.turns[0]?.items[0];
      expect(inheritedItem).toMatchObject({ subagent: inherited.subagent });
      if (inheritedItem?.type !== "subagent" || inheritedItem.childExport?.status !== "exported") {
        throw new Error("Expected the inherited child export");
      }
      const childNode = inheritedItem.childExport.thread;
      expect(childNode.threadId).toBe(childId);
      const childItem = childNode.turns[0]?.items[0];
      if (childItem?.type !== "subagent" || childItem.childExport?.status !== "exported") {
        throw new Error("Expected the grandchild export");
      }
      const grandchild = childItem.childExport.thread;
      expect(grandchild.threadId).toBe(grandchildId);
      expect(
        grandchild.turns.map((turn) => {
          const item = turn.items[0];
          return item?.type === "subagent" ? item.childExport : undefined;
        }),
      ).toEqual([
        { status: "cycle_detected", threadId: rootId },
        { status: "deleted", threadId: deletedId },
        { status: "not_found", threadId: missingId },
        { status: "remote", remoteChild },
        { status: "deleted", threadId: newlyDeletedId },
        { status: "not_found", threadId: newlyMissingId },
      ]);
      for (const turn of grandchild.turns.slice(-2)) {
        expect(turn.items[0]).toMatchObject({
          subagent: { prompt: "Complete task", result: "Task result" },
        });
      }
      expect(formatConversationExportJson(data)).toContain('"cycle_detected"');
    }).pipe(
      Effect.provide(
        exportLayer(
          [
            projection(rootId, {
              visibleTurnItems: [{ ...inherited.row, visibility: "inherited" }],
            }),
            projection(sourceId, { subagents: [inherited.subagent] }),
            projection(childId, { subagents: [child.subagent], visibleTurnItems: [child.row] }),
            projection(grandchildId, {
              subagents: fallbacks.map((task) => task.subagent),
              visibleTurnItems: fallbacks.map((task) => task.row),
            }),
            { ...deleted, thread: { ...deleted.thread, deletedAt: at } },
            newlyDeleted,
            projection(newlyMissingId),
          ],
          new Map([
            [
              newlyDeletedId,
              { ...newlyDeleted, thread: { ...newlyDeleted.thread, deletedAt: at } },
            ],
            [newlyMissingId, null],
          ]),
        ),
      ),
    );
  },
);

it.effect("includes the complete team workspace for a delegated child", () => {
  const childId = ThreadId.make("direct-child");
  const child = projection(childId);
  const root = projection(rootId);
  const notes = "First line\n" + "界".repeat(15_000) + "\nLast line";
  const checklist = [
    { id: "verify", text: "Verify export", owner: "Coder", status: "completed" },
  ] as const;
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const scope = yield* teamScratchpadScope(rootId);
    yield* fs.makeDirectory(scope.dir, { recursive: true });
    yield* fs.writeFileString(scope.scratchpadPath, serializeScratchpad({ checklist: [], notes }));
    yield* fs.writeFileString(scope.checklistPath, serializeScratchpad({ checklist, notes: "" }));
    const paged = yield* readTeamScratchpad(childId, { maxBytes: 32 * 1024 });
    expect(paged.truncated).toBe(true);
    const service = yield* ConversationExport.ConversationExportService;
    const data = yield* service.exportThread(childId);
    expect(data.teamWorkspace).toEqual({ checklist, notes });
  }).pipe(
    Effect.provide(
      exportLayer([
        root,
        {
          ...child,
          thread: {
            ...child.thread,
            lineage: {
              rootThreadId: rootId,
              parentThreadId: rootId,
              relationshipToParent: "subagent",
            },
          },
        },
      ]),
    ),
  );
});
