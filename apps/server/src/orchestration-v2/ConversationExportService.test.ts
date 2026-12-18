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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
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

const encodeExportToJson = Schema.encodeSync(OrchestrationV2ConversationExport);

const collectStreamBytes = (stream: Stream.Stream<Uint8Array>) =>
  Stream.runCollect(stream).pipe(
    Effect.map((chunks) => {
      const list = Array.from(chunks);
      const total = list.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of list) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { chunks: list, merged };
    }),
  );

const gatedExportLayer = (
  projections: ReadonlyArray<OrchestrationV2ThreadProjection>,
  onReadProjection: (
    id: ThreadId,
    load: () => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorProjectionError>,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorProjectionError>,
) => {
  const threads = new Map(projections.map((value) => [value.thread.id, value]));
  const findThread = (id: ThreadId) => threads.get(id)?.thread ?? null;
  const loadProjection = (id: ThreadId) => {
    const found = threads.get(id);
    return found === undefined
      ? Effect.fail(
          new OrchestratorProjectionError({
            threadId: id,
            cause: new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id }),
          }),
        )
      : Effect.succeed(found);
  };
  return ConversationExport.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadProjection: (id) => onReadProjection(id, () => loadProjection(id)),
          getThreadRecords: (id) => loadProjection(id),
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
    Layer.provideMerge(ServerConfig.layerTest(".", { prefix: "conversation-export-gated-" })),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.effect("coalesces concurrent builds for the same thread only while in-flight", () =>
  Effect.gen(function* () {
    const threadA = ThreadId.make("sf-thread-a");
    let buildCalls = 0;
    const firstStarted = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const layer = gatedExportLayer([projection(threadA)], (_id, load) =>
      Effect.gen(function* () {
        buildCalls += 1;
        if (buildCalls === 1) {
          yield* Deferred.succeed(firstStarted, undefined);
          yield* Deferred.await(releaseFirst);
        }
        return yield* load();
      }),
    );

    yield* Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at));
      const service = yield* ConversationExport.ConversationExportService;
      const firstFiber = yield* Effect.forkChild(service.exportThread(threadA));
      yield* Deferred.await(firstStarted);
      const secondFiber = yield* Effect.forkChild(service.exportThread(threadA));
      const thirdStreamFiber = yield* Effect.forkChild(service.exportThreadStream(threadA));
      yield* Effect.yieldNow;
      expect(buildCalls).toBe(1);

      yield* Deferred.succeed(releaseFirst, undefined);
      const [first, second, thirdStream] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
        Fiber.join(thirdStreamFiber),
      ]);
      expect(buildCalls).toBe(1);
      expect(second).toEqual(first);
      const { merged } = yield* collectStreamBytes(thirdStream);
      expect(yield* decodeExportJson(new TextDecoder().decode(merged))).toEqual(first);

      // Completed builds are not cached: a subsequent call starts a fresh build.
      yield* TestClock.adjust("5 seconds");
      const fresh = yield* service.exportThread(threadA);
      expect(buildCalls).toBe(2);
      expect(fresh.exportedAt).toBe("2026-03-04T05:06:12.000Z");
      expect(fresh.exportedAt).not.toBe(first.exportedAt);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("enforces two permits across distinct threads while coalescing per thread", () =>
  Effect.gen(function* () {
    const threadA = ThreadId.make("sem-thread-a");
    const threadB = ThreadId.make("sem-thread-b");
    const threadC = ThreadId.make("sem-thread-c");
    const startedA = yield* Deferred.make<void>();
    const startedB = yield* Deferred.make<void>();
    const startedC = yield* Deferred.make<void>();
    const releaseA = yield* Deferred.make<void>();
    const releaseB = yield* Deferred.make<void>();
    const releaseC = yield* Deferred.make<void>();
    const started = new Map<ThreadId, Deferred.Deferred<void>>([
      [threadA, startedA],
      [threadB, startedB],
      [threadC, startedC],
    ]);
    const release = new Map<ThreadId, Deferred.Deferred<void>>([
      [threadA, releaseA],
      [threadB, releaseB],
      [threadC, releaseC],
    ]);
    const calls = new Map<ThreadId, number>();
    let activeBuilds = 0;
    let maxActiveBuilds = 0;

    const layer = gatedExportLayer(
      [projection(threadA), projection(threadB), projection(threadC)],
      (id, load) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            calls.set(id, (calls.get(id) ?? 0) + 1);
            activeBuilds += 1;
            if (activeBuilds > maxActiveBuilds) maxActiveBuilds = activeBuilds;
          }),
          () =>
            Deferred.succeed(started.get(id)!, undefined).pipe(
              Effect.andThen(Deferred.await(release.get(id)!)),
              Effect.andThen(load()),
            ),
          () =>
            Effect.sync(() => {
              activeBuilds -= 1;
            }),
        ),
    );

    yield* Effect.gen(function* () {
      const service = yield* ConversationExport.ConversationExportService;
      const a1 = yield* Effect.forkChild(service.exportThread(threadA));
      const b1 = yield* Effect.forkChild(service.exportThread(threadB));
      yield* Deferred.await(startedA);
      yield* Deferred.await(startedB);
      expect(activeBuilds).toBe(2);

      // Coalesced waiter on A must not need another permit; C callers must wait for a free permit.
      const a2 = yield* Effect.forkChild(service.exportThread(threadA));
      const c1 = yield* Effect.forkChild(service.exportThread(threadC));
      const c2 = yield* Effect.forkChild(service.exportThread(threadC));
      yield* Effect.yieldNow;
      expect(calls.get(threadC) ?? 0).toBe(0);
      expect(maxActiveBuilds).toBe(2);

      yield* Deferred.succeed(releaseA, undefined);
      const [resA1, resA2] = yield* Effect.all([Fiber.join(a1), Fiber.join(a2)]);
      expect(resA1.thread.threadId).toBe(threadA);
      expect(resA2).toEqual(resA1);

      yield* Deferred.await(startedC);
      expect(activeBuilds).toBe(2);
      expect(maxActiveBuilds).toBe(2);

      yield* Deferred.succeed(releaseB, undefined);
      yield* Deferred.succeed(releaseC, undefined);
      const [resB1, resC1, resC2] = yield* Effect.all([
        Fiber.join(b1),
        Fiber.join(c1),
        Fiber.join(c2),
      ]);
      expect(resB1.thread.threadId).toBe(threadB);
      expect(resC1.thread.threadId).toBe(threadC);
      expect(resC2).toEqual(resC1);
      expect(calls.get(threadA)).toBe(1);
      expect(calls.get(threadB)).toBe(1);
      expect(calls.get(threadC)).toBe(1);
      expect(maxActiveBuilds).toBe(2);
      expect(activeBuilds).toBe(0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("cancels shared build only when all waiters leave and releases permits cleanly", () =>
  Effect.gen(function* () {
    const threadA = ThreadId.make("cancel-thread-a");
    const threadB = ThreadId.make("cancel-thread-b");
    const threadC = ThreadId.make("cancel-thread-c");
    const aStarted1 = yield* Deferred.make<void>();
    const aRelease1 = yield* Deferred.make<void>();
    const aStarted2 = yield* Deferred.make<void>();
    const aInterrupted2 = yield* Deferred.make<void>();
    const bStarted = yield* Deferred.make<void>();
    const bRelease = yield* Deferred.make<void>();
    const cStarted = yield* Deferred.make<void>();
    let aCalls = 0;

    const layer = gatedExportLayer(
      [projection(threadA), projection(threadB), projection(threadC)],
      (id, load) => {
        if (id === threadA) {
          aCalls += 1;
          const attempt = aCalls;
          if (attempt === 1) {
            return Deferred.succeed(aStarted1, undefined).pipe(
              Effect.andThen(Deferred.await(aRelease1)),
              Effect.andThen(load()),
            );
          }
          if (attempt === 2) {
            return Deferred.succeed(aStarted2, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(aInterrupted2, undefined)),
              Effect.andThen(load()),
            );
          }
          return load();
        }
        if (id === threadB) {
          return Deferred.succeed(bStarted, undefined).pipe(
            Effect.andThen(Deferred.await(bRelease)),
            Effect.andThen(load()),
          );
        }
        return Deferred.succeed(cStarted, undefined).pipe(Effect.andThen(load()));
      },
    );

    yield* Effect.gen(function* () {
      const service = yield* ConversationExport.ConversationExportService;

      // Partial cancel: interrupting one waiter must not poison the remaining waiter.
      const w1 = yield* Effect.forkChild(service.exportThread(threadA));
      yield* Deferred.await(aStarted1);
      const w2 = yield* Effect.forkChild(service.exportThread(threadA));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(w1);
      yield* Deferred.succeed(aRelease1, undefined);
      expect((yield* Fiber.join(w2)).thread.threadId).toBe(threadA);
      expect(aCalls).toBe(1);

      // Full cancel: interrupting the last waiter interrupts the build and frees its permit for C.
      const holdA = yield* Effect.forkChild(service.exportThread(threadA));
      const holdB = yield* Effect.forkChild(service.exportThread(threadB));
      yield* Deferred.await(aStarted2);
      yield* Deferred.await(bStarted);
      const waitC = yield* Effect.forkChild(service.exportThread(threadC));
      yield* Effect.yieldNow;
      expect(yield* Deferred.isDone(cStarted)).toBe(false);

      yield* Fiber.interrupt(holdA);
      yield* Deferred.await(aInterrupted2);
      yield* Deferred.await(cStarted);
      expect((yield* Fiber.join(waitC)).thread.threadId).toBe(threadC);

      // A subsequent call on A starts fresh without poisoning.
      const recoveredA = yield* service.exportThread(threadA);
      expect(recoveredA.thread.threadId).toBe(threadA);
      expect(aCalls).toBe(3);

      yield* Deferred.succeed(bRelease, undefined);
      expect((yield* Fiber.join(holdB)).thread.threadId).toBe(threadB);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("recovers cleanly after typed failures and defects without poisoning later callers", () =>
  Effect.gen(function* () {
    const threadA = ThreadId.make("fail-thread-a");
    let attempt = 0;
    const failStarted = yield* Deferred.make<void>();
    const failRelease = yield* Deferred.make<void>();
    const defectStarted = yield* Deferred.make<void>();
    const defectRelease = yield* Deferred.make<void>();

    const layer = gatedExportLayer([projection(threadA)], (id, load) =>
      Effect.gen(function* () {
        attempt += 1;
        if (attempt === 1) {
          yield* Deferred.succeed(failStarted, undefined);
          yield* Deferred.await(failRelease);
          return yield* new OrchestratorProjectionError({
            threadId: id,
            cause: new Error("transient sqlite failure"),
          });
        }
        if (attempt === 2) {
          yield* Deferred.succeed(defectStarted, undefined);
          yield* Deferred.await(defectRelease);
          return yield* Effect.die(new Error("unexpected export defect"));
        }
        return yield* load();
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* ConversationExport.ConversationExportService;

      const f1 = yield* Effect.forkChild(Effect.flip(service.exportThread(threadA)));
      yield* Deferred.await(failStarted);
      const f2 = yield* Effect.forkChild(Effect.flip(service.exportThread(threadA)));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(failRelease, undefined);
      const [err1, err2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
      expect(err1._tag).toBe("OrchestratorProjectionError");
      expect(err2._tag).toBe("OrchestratorProjectionError");

      const d1 = yield* Effect.forkChild(Effect.exit(service.exportThread(threadA)));
      yield* Deferred.await(defectStarted);
      const d2 = yield* Effect.forkChild(Effect.exit(service.exportThread(threadA)));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(defectRelease, undefined);
      const [exit1, exit2] = yield* Effect.all([Fiber.join(d1), Fiber.join(d2)]);
      expect(Exit.isFailure(exit1)).toBe(true);
      expect(Exit.isFailure(exit2)).toBe(true);

      const recovered = yield* service.exportThread(threadA);
      expect(recovered.thread.threadId).toBe(threadA);
      expect(attempt).toBe(3);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "streams exact schema-encoded UTF-8 JSON across small chunk, surrogate, and escape boundaries",
  () =>
    Effect.gen(function* () {
      const childId = ThreadId.make("stream-child");
      const subagent = decodeSubagent({
        id: "sub-stream",
        threadId: rootId,
        runId: null,
        parentNodeId: "parent-node-stream",
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "codex",
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        title: 'Child "界" 🚀',
        prompt: "Inspect \u0000\b\t\n\f\r\\ edges",
        model: null,
        status: "completed",
        result: "Done",
        startedAt: at,
        completedAt: finished,
        updatedAt: finished,
      });
      // Place surrogate pairs, lone surrogates, 3-byte chars, and escapes across 5-char slices.
      const trickyText =
        'aaaa🚀bbbb界cccc\uD800dddd\uDC00eeee"\\\u0000\u001f\b\t\n\f\rffff🎉🚀界بيئة';
      const rootRows = [
        itemRow(rootId, 0, {
          type: "dynamic_tool",
          toolName: "tricky",
          input: { text: trickyText, edgeNumbers: [0, 1.5, -42, 1e10] },
          output: {
            nested: [trickyText, null, true, false],
            text: trickyText.repeat(3),
          },
        }),
        itemRow(rootId, 1, {
          type: "subagent",
          subagentId: subagent.id,
          childThreadId: childId,
          driver: subagent.driver,
          origin: subagent.origin,
          providerInstanceId: subagent.providerInstanceId,
          prompt: subagent.prompt,
          result: subagent.result,
        }),
      ];
      const childRows = [
        itemRow(childId, 0, { type: "reasoning", text: trickyText, streaming: false }),
      ];
      const root = projection(rootId, {
        subagents: [subagent],
        visibleTurnItems: rootRows,
      });
      const child = projection(childId, { visibleTurnItems: childRows });

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(at));
        const fs = yield* FileSystem.FileSystem;
        const scope = yield* teamScratchpadScope(rootId);
        yield* fs.makeDirectory(scope.dir, { recursive: true });
        yield* fs.writeFileString(
          scope.scratchpadPath,
          serializeScratchpad({ checklist: [], notes: `Notes ${trickyText}` }),
        );
        yield* fs.writeFileString(
          scope.checklistPath,
          serializeScratchpad({
            checklist: [
              {
                id: "chk_stream",
                text: `Checklist ${trickyText}`,
                status: "completed",
                owner: "coder",
              },
            ],
            notes: "",
          }),
        );

        const service = yield* ConversationExport.ConversationExportService;
        const exported = yield* service.exportThread(rootId);
        const expectedBytes = new TextEncoder().encode(
          JSON.stringify(encodeExportToJson(exported)),
        );

        for (const options of [{ chunkBytes: 17, stringSliceChars: 5 }, undefined] as const) {
          const { chunks, merged } = yield* collectStreamBytes(
            ConversationExport.streamConversationExportJson(exported, options),
          );
          if (options !== undefined) {
            expect(chunks.length).toBeGreaterThan(20);
          }
          const fatalDecoder = new TextDecoder("utf-8", { fatal: true });
          for (const chunk of chunks) {
            expect(() => fatalDecoder.decode(chunk)).not.toThrow();
          }
          expect(merged).toEqual(expectedBytes);
          expect(yield* decodeExportJson(fatalDecoder.decode(merged))).toEqual(exported);
        }
      }).pipe(Effect.provide(exportLayer([root, child])));
    }),
);

it.effect("provides independent streams so cancelling one consumer leaves another intact", () => {
  const bigText = "independent-stream-chunk-界🚀\n".repeat(4_000);
  const root = projection(rootId, {
    visibleTurnItems: [
      itemRow(rootId, 0, { type: "reasoning", text: bigText, streaming: false }),
      itemRow(rootId, 1, { type: "reasoning", text: bigText, streaming: false }),
    ],
  });

  return Effect.gen(function* () {
    const service = yield* ConversationExport.ConversationExportService;
    const expected = yield* service.exportThread(rootId);
    const [streamA, streamB] = yield* Effect.all(
      [service.exportThreadStream(rootId), service.exportThreadStream(rootId)],
      { concurrency: "unbounded" },
    );

    const firstChunkOnly = yield* streamA.pipe(Stream.take(1), Stream.runCollect);
    expect(Array.from(firstChunkOnly)).toHaveLength(1);

    const { chunks, merged } = yield* collectStreamBytes(streamB);
    expect(chunks.length).toBeGreaterThan(2);
    expect(
      yield* decodeExportJson(new TextDecoder("utf-8", { fatal: true }).decode(merged)),
    ).toEqual(expected);
  }).pipe(Effect.provide(exportLayer([root])));
});

it.effect("enforces the exact 64 MiB byte boundary before returning a stream", () => {
  const maxBytes = 64 * 1024 * 1024;
  const makeRoot = (text: string) =>
    projection(rootId, {
      visibleTurnItems: [itemRow(rootId, 0, { type: "reasoning", text, streaming: false })],
    });

  return Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(at));
    const emptyBase = yield* Effect.gen(function* () {
      const service = yield* ConversationExport.ConversationExportService;
      return yield* service.exportThread(rootId);
    }).pipe(Effect.provide(exportLayer([makeRoot("")])));

    const baseBytes = Buffer.byteLength(JSON.stringify(encodeExportToJson(emptyBase)), "utf8");
    const exactText = "界" + "x".repeat(maxBytes - baseBytes - 3);

    yield* Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at));
      const service = yield* ConversationExport.ConversationExportService;
      const stream = yield* service.exportThreadStream(rootId);
      let totalBytes = 0;
      let chunkCount = 0;
      const fatalDecoder = new TextDecoder("utf-8", { fatal: true });
      yield* Stream.runForEach(stream, (chunk) =>
        Effect.sync(() => {
          totalBytes += chunk.byteLength;
          chunkCount += 1;
          fatalDecoder.decode(chunk);
        }),
      );
      expect(totalBytes).toBe(maxBytes);
      expect(chunkCount).toBeGreaterThan(500);
    }).pipe(Effect.provide(exportLayer([makeRoot(exactText)])));

    const tooLargeError = yield* Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at));
      const service = yield* ConversationExport.ConversationExportService;
      return yield* Effect.flip(service.exportThreadStream(rootId));
    }).pipe(Effect.provide(exportLayer([makeRoot(`${exactText}x`)])));
    expect(tooLargeError).toEqual(
      new ConversationExport.ThreadExportTooLargeError({ threadId: rootId }),
    );
  });
});
