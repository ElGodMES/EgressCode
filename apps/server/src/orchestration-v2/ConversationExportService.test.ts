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
        startedAt: run.startedAt,
        completedAt: finished,
        durationMs: 7_000,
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

it.effect.each([
  {
    assignedRole: undefined,
    prompt: "Act as the review sub-agent for this task.",
    expected: "Reviewer",
    customReview: false,
  },
  {
    assignedRole: undefined,
    prompt: "Act as the review sub-agent for this task.",
    expected: "Compliance Review",
    customReview: true,
  },
  {
    assignedRole: "review",
    prompt: "Check the changes.",
    expected: "Reviewer",
    customReview: true,
  },
  {
    assignedRole: "general",
    prompt: "Act as the review sub-agent for this task.",
    expected: "General",
    customReview: true,
  },
] as const)(
  "exports $expected for assignment $assignedRole through follow-up turns",
  ({ assignedRole, prompt, expected, customReview }) => {
    const childId = ThreadId.make("role-child");
    const forkId = ThreadId.make("role-child-fork");
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "shared-model" };
    const roles = [
      { id: "coder", label: "Coder" },
      { id: "reviewer", label: "Reviewer" },
      ...(customReview ? [{ id: "review", label: "Compliance Review" }] : []),
    ];
    const withRun = (id: ThreadId, text: string, ordinal = 1) => {
      const run = decodeRun({
        id: `${id}-run-${ordinal}`,
        threadId: id,
        ordinal,
        providerInstanceId: "codex",
        modelSelection: selection,
        userMessageId: `${id}-message-${ordinal}`,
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
          itemRow(id, ordinal, {
            type: "reasoning",
            runId: run.id,
            text: "Work",
            streaming: false,
          }),
        ],
      });
    };
    const root = withRun(
      rootId,
      "Act as the review sub-agent for this task.\n\nAn ordinary prompt.",
    );
    const child = withRun(childId, prompt);
    const followUp = withRun(childId, "Continue.", 2);
    const task = decodeSubagent({
      id: "role-task",
      threadId: rootId,
      runId: null,
      parentNodeId: "parent",
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: "codex",
      providerThreadId: null,
      childThreadId: childId,
      nativeTaskRef: null,
      prompt,
      title: prompt,
      model: null,
      status: "completed",
      result: null,
      startedAt: at,
      completedAt: finished,
      updatedAt: finished,
      assignedRole,
    });
    return Effect.gen(function* () {
      const service = yield* ConversationExport.ConversationExportService;
      const ordinary = yield* service.exportThread(rootId);
      const delegated = yield* service.exportThread(childId);
      expect(ordinary.thread.turns[0]?.agentRole).toBeNull();
      const nested = ordinary.thread.turns.at(-1)?.items.at(-1);
      expect(nested).toMatchObject({
        childExport: {
          status: "exported",
          thread: { turns: [{ agentRole: expected }, { agentRole: expected }] },
        },
      });
      const followUpRole = assignedRole === undefined ? null : expected;
      expect(delegated.thread.turns.map((turn) => turn.agentRole)).toEqual([
        expected,
        followUpRole,
      ]);
      const fork = yield* service.exportThread(forkId);
      expect(fork.thread.turns.map((turn) => turn.agentRole)).toEqual([expected, followUpRole]);
    }).pipe(
      Effect.provide(
        exportLayer([
          {
            ...root,
            subagents: [task],
            visibleTurnItems: [
              ...root.visibleTurnItems,
              itemRow(rootId, 2, {
                type: "subagent",
                subagentId: task.id,
                childThreadId: childId,
                driver: task.driver,
                origin: task.origin,
                providerInstanceId: task.providerInstanceId,
                prompt: task.prompt,
                result: task.result,
              }),
            ],
            thread: {
              ...root.thread,
              agentRoles: roles,
              agentRoleAssignments: { coder: selection },
            },
          },
          projection(forkId, {
            visibleTurnItems: [...child.visibleTurnItems, ...followUp.visibleTurnItems].map(
              (row) => ({
                ...row,
                visibility: "inherited",
              }),
            ),
          }),
          {
            ...child,
            runs: [...child.runs, ...followUp.runs],
            messages: [...child.messages, ...followUp.messages],
            visibleTurnItems: [...child.visibleTurnItems, ...followUp.visibleTurnItems],
            thread: {
              ...child.thread,
              forkedFrom: { type: "node", nodeId: task.id },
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
  },
);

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

it.effect(
  "deduplicates child transcript exports when multiple subagent entries share a childThreadId",
  () => {
    const childId = ThreadId.make("shared-child-thread");
    const makeTask = (ordinal: number) => {
      const subagentId = `shared-subagent-${ordinal}`;
      const subagent = decodeSubagent({
        id: subagentId,
        threadId: rootId,
        runId: null,
        parentNodeId: "parent-node",
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "codex",
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        prompt: `Attempt ${ordinal}`,
        title: "Shared worker",
        model: "gpt-5.4",
        status: ordinal === 1 ? "failed" : "completed",
        result: ordinal === 1 ? "Rate limited" : "Completed cleanly",
        startedAt: at,
        completedAt: finished,
        updatedAt: finished,
      });
      const item = decodeItem({
        id: `shared-item-${ordinal}`,
        threadId: rootId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        type: "subagent",
        status: subagent.status,
        title: subagent.title,
        startedAt: at,
        completedAt: finished,
        updatedAt: finished,
        subagentId,
        origin: "app_owned",
        driver: "codex",
        providerInstanceId: "codex",
        childThreadId: childId,
        prompt: subagent.prompt,
        result: subagent.result,
      });
      const row: OrchestrationV2ProjectedTurnItem = {
        position: ordinal,
        visibility: "local",
        sourceThreadId: rootId,
        sourceItemId: item.id,
        item,
      };
      return { subagent, row };
    };
    const first = makeTask(1);
    const second = makeTask(2);
    const childMessageItem = decodeItem({
      id: "child-msg-1",
      threadId: childId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "assistant_message",
      messageId: "child-msg-1",
      streaming: false,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: finished,
      updatedAt: finished,
      text: "Child transcript body",
    });
    const childMessageRow: OrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: childId,
      sourceItemId: childMessageItem.id,
      item: childMessageItem,
    };
    return Effect.gen(function* () {
      const service = yield* ConversationExport.ConversationExportService;
      const data = yield* service.exportThread(rootId);
      const firstItem = data.thread.turns[0]?.items[0];
      const secondItem = data.thread.turns[1]?.items[0];
      expect(firstItem?.type).toBe("subagent");
      expect(secondItem?.type).toBe("subagent");
      if (firstItem?.type !== "subagent" || secondItem?.type !== "subagent") {
        throw new Error("Expected subagent items");
      }
      expect(firstItem.childExport?.status).toBe("exported");
      expect(secondItem.childExport).toBeUndefined();
      const json = formatConversationExportJson(data);
      expect(json.split("Child transcript body").length - 1).toBe(1);
    }).pipe(
      Effect.provide(
        exportLayer([
          projection(rootId, {
            subagents: [first.subagent, second.subagent],
            visibleTurnItems: [first.row, second.row],
          }),
          projection(childId, {
            visibleTurnItems: [childMessageRow],
          }),
        ]),
      ),
    );
  },
);

it.effect(
  "reports per-turn startedAt and durationMs from run.startedAt or providerTurn.startedAt for ordinal >= 2 completed and failed turns",
  () => {
    const turn1WorkStart = DateTime.makeUnsafe("2026-03-04T05:00:00.000Z");
    const run2Requested = DateTime.makeUnsafe("2026-03-04T05:05:00.000Z");
    const run2Started = DateTime.makeUnsafe("2026-03-04T05:05:02.000Z");
    const run2Completed = DateTime.makeUnsafe("2026-03-04T05:05:08.000Z");

    const run3Requested = DateTime.makeUnsafe("2026-03-04T05:10:00.000Z");
    const run3ProviderStarted = DateTime.makeUnsafe("2026-03-04T05:10:01.000Z");
    const run3Completed = DateTime.makeUnsafe("2026-03-04T05:10:04.000Z");

    const run4Requested = DateTime.makeUnsafe("2026-03-04T05:12:00.000Z");
    const run4Completed = DateTime.makeUnsafe("2026-03-04T05:12:03.000Z");

    const run2 = decodeRun({
      id: "run-2",
      threadId: rootId,
      ordinal: 2,
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      providerThreadId: "provider-thread",
      userMessageId: "user-2",
      rootNodeId: "node-2",
      activeAttemptId: "attempt-2",
      status: "completed",
      requestedAt: run2Requested,
      startedAt: run2Started,
      workStartedAt: turn1WorkStart,
      completedAt: run2Completed,
      checkpointId: null,
      contextHandoffId: null,
    });
    const run3 = decodeRun({
      id: "run-3",
      threadId: rootId,
      ordinal: 3,
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      providerThreadId: "provider-thread",
      userMessageId: "user-3",
      rootNodeId: "node-3",
      activeAttemptId: "attempt-3",
      status: "failed",
      requestedAt: run3Requested,
      startedAt: null,
      workStartedAt: turn1WorkStart,
      completedAt: run3Completed,
      checkpointId: null,
      contextHandoffId: null,
    });
    const run4 = decodeRun({
      id: "run-4",
      threadId: rootId,
      ordinal: 4,
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      providerThreadId: "provider-thread",
      userMessageId: "user-4",
      rootNodeId: "node-4",
      activeAttemptId: null,
      status: "failed",
      requestedAt: run4Requested,
      startedAt: null,
      workStartedAt: turn1WorkStart,
      completedAt: run4Completed,
      checkpointId: null,
      contextHandoffId: null,
    });
    const providerTurn3 = decodeProviderTurn({
      id: "provider-turn-3",
      providerThreadId: "provider-thread",
      nodeId: "node-3",
      runAttemptId: "attempt-3",
      nativeTurnRef: null,
      ordinal: 3,
      status: "failed",
      startedAt: run3ProviderStarted,
      completedAt: run3Completed,
    });
    const makeRow = (ordinal: number, runId: string): OrchestrationV2ProjectedTurnItem => {
      const item = decodeItem({
        id: `item-${ordinal}`,
        threadId: rootId,
        runId,
        nodeId: `node-${ordinal}`,
        providerThreadId: "provider-thread",
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        type: "assistant_message",
        messageId: `msg-${ordinal}`,
        streaming: false,
        status: "completed",
        title: null,
        startedAt: run2Started,
        completedAt: run2Completed,
        updatedAt: run2Completed,
        text: `Turn ${ordinal}`,
      });
      return {
        position: ordinal,
        visibility: "local",
        sourceThreadId: rootId,
        sourceItemId: item.id,
        item,
      };
    };

    return Effect.gen(function* () {
      const service = yield* ConversationExport.ConversationExportService;
      const data = yield* service.exportThread(rootId);
      expect(data.thread.turns).toHaveLength(3);
      expect(data.thread.turns[0]).toMatchObject({
        runId: run2.id,
        startedAt: run2Started,
        completedAt: run2Completed,
        durationMs: 6_000,
      });
      expect(data.thread.turns[1]).toMatchObject({
        runId: run3.id,
        startedAt: run3ProviderStarted,
        completedAt: run3Completed,
        durationMs: 3_000,
      });
      expect(data.thread.turns[2]).toMatchObject({
        runId: run4.id,
        startedAt: run4Requested,
        completedAt: run4Completed,
        durationMs: 3_000,
      });
    }).pipe(
      Effect.provide(
        exportLayer([
          projection(rootId, {
            runs: [run2, run3, run4],
            providerTurns: [providerTurn3],
            visibleTurnItems: [makeRow(2, run2.id), makeRow(3, run3.id), makeRow(4, run4.id)],
          }),
        ]),
      ),
    );
  },
);
