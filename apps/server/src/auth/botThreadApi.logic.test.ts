import {
  MessageId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2Run,
} from "@egresscode/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { resolveUserMessagePresentation } from "../../../../packages/client-runtime/src/userMessage.ts";
import {
  BotInvalidMessageCursorError,
  botChecklistFromProjection,
  formatBotEtIso,
  formatBotPrefixedMessageText,
  pageBotThreadMessages,
  selectDefaultBotProjectShell,
} from "./botThreadApi.ts";

const january = DateTime.makeUnsafe("2026-01-15T15:00:00.000Z");
const july = DateTime.makeUnsafe("2026-07-15T15:00:00.000Z");

it("formats Eastern offsets for standard and daylight instants", () => {
  expect(formatBotEtIso(january)).toBe("2026-01-15T10:00:00.000-05:00");
  expect(formatBotEtIso(july)).toBe("2026-07-15T11:00:00.000-04:00");
});

it("pages messages and rejects unknown cursors", () => {
  const at = (id: string, offset: number) =>
    ({
      id: MessageId.make(id),
      role: "user",
      text: id,
      createdAt: DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, offset)),
      updatedAt: january,
      threadId: ThreadId.make("thread-1"),
      runId: null,
      nodeId: null,
      streaming: false,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    }) satisfies OrchestrationV2ConversationMessage;
  const messages = [at("m1", 0), at("m2", 1), at("m3", 2)];
  const first = pageBotThreadMessages({ messages, limit: 2 });
  expect(first.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
  expect(first.nextCursor).toBe("m2");
  const second = pageBotThreadMessages({ messages, cursor: "m2", limit: 2 });
  expect(second.messages.map((message) => message.id)).toEqual(["m3"]);
  expect(second.nextCursor).toBeNull();
  expect(() => pageBotThreadMessages({ messages, cursor: "missing" })).toThrow(
    BotInvalidMessageCursorError,
  );
});

it("prefixes bot posts for ordinary user bubbles", () => {
  const text = formatBotPrefixedMessageText("Procury", "Status update: all tests passing.");
  expect(text).toBe("[Bot: Procury] Status update: all tests passing.");
  const presentation = resolveUserMessagePresentation({
    role: "user",
    text,
    createdBy: "user",
    creationSource: "web",
  });
  expect(presentation.attribution).toBeNull();
  expect(presentation.text).toBe(text);
});

it("prefers pinned projects, then the most recently updated active project", () => {
  const makeShell = (
    id: string,
    options?: { pinnedAt?: string | null; updatedAt?: string; archivedAt?: string | null },
  ) =>
    ({
      id,
      title: id,
      workspaceRoot: `/work/${id}`,
      scripts: [],
      createdAt: january,
      updatedAt: DateTime.makeUnsafe(options?.updatedAt ?? "2026-01-01T00:00:00.000Z"),
      archivedAt: options?.archivedAt ?? null,
      pinnedAt: options?.pinnedAt ?? null,
    }) as never;
  expect(
    selectDefaultBotProjectShell([
      makeShell("older", { updatedAt: "2026-02-01T00:00:00.000Z" }),
      makeShell("newer", { updatedAt: "2026-06-01T00:00:00.000Z" }),
    ])?.id,
  ).toBe("newer");
  expect(
    selectDefaultBotProjectShell([
      makeShell("unpinned", { updatedAt: "2026-09-01T00:00:00.000Z" }),
      makeShell("pinned", {
        pinnedAt: "2026-01-02T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ])?.id,
  ).toBe("pinned");
  expect(
    selectDefaultBotProjectShell([
      makeShell("archived", { archivedAt: "2026-03-01T00:00:00.000Z" }),
    ]),
  ).toBeUndefined();
});

it("maps the latest todo_list plan to checklist items", () => {
  const runs = [
    {
      id: "run-1",
      ordinal: 1,
    },
  ] as unknown as ReadonlyArray<OrchestrationV2Run>;
  const plans = [
    {
      id: "plan-1",
      kind: "todo_list",
      status: "active",
      runId: "run-1",
      nodeId: "node-1",
      steps: [
        { id: "s1", text: "First", status: "completed" },
        { id: "s2", text: "Second", status: "running" },
      ],
    },
  ] as unknown as ReadonlyArray<OrchestrationV2PlanArtifact>;
  const checklist = botChecklistFromProjection({
    plans,
    runs,
  } as never);
  expect(checklist.items).toEqual([
    { id: "s1", text: "First", status: "completed" },
    { id: "s2", text: "Second", status: "running" },
  ]);
});
