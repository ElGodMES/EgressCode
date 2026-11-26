import {
  MessageId,
  PlanId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { subagentResultForRun, subagentThreadTitle } from "./subagentProjection.ts";

describe("subagentThreadTitle", () => {
  it("clips a long prompt without splitting a surrogate pair", () => {
    const title = (prompt: string) =>
      subagentThreadTitle({ parentTitle: "Parent", prompt, ordinal: 1 });

    expect(title(`${"a".repeat(68)}😀 and more work.`)).toBe(`${"a".repeat(68)}...`);
    expect(title(`${"a".repeat(67)}😀 and more work.`)).toBe(`${"a".repeat(67)}😀...`);
  });
});

describe("subagentResultForRun", () => {
  const now = DateTime.makeUnsafe(0);
  const run: OrchestrationV2Run = {
    id: RunId.make("result-run"),
    threadId: ThreadId.make("result-thread"),
    ordinal: 1,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    providerThreadId: null,
    userMessageId: MessageId.make("request"),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  };
  const item = (ordinal: number) => ({
    id: TurnItemId.make(`item-${ordinal}`),
    threadId: run.threadId,
    runId: run.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  });
  const assistant = (ordinal: number, text: string) => ({
    ...item(ordinal),
    type: "assistant_message" as const,
    messageId: MessageId.make(`message-${ordinal}`),
    text,
    streaming: false,
  });
  const tool = (ordinal: number) => ({
    ...item(ordinal),
    type: "command_execution" as const,
    input: "vp test run",
  });
  const question = (ordinal: number) => ({
    ...item(ordinal),
    type: "user_input_request" as const,
    requestId: RuntimeRequestId.make(`question-${ordinal}`),
    questions: [],
  });
  const shortReport = assistant(5, "Use the rollback configuration.");
  const preTool = assistant(1, "Before testing, I think the issue is in the fallback. ".repeat(3));
  const report = assistant(
    5,
    "The regression test confirmed the fallback was at fault. The fix preserves the selected message and all tests pass.",
  );
  const ack = assistant(6, `Done.${" ".repeat(80)}`);

  const plan = {
    ...item(3),
    type: "proposed_plan" as const,
    planId: PlanId.make("plan-result"),
    markdown: "## Plan\n\n1. Cover the fallback with a regression.\n2. Update the routing.",
    streaming: false,
  };

  it("returns the completed proposed plan and its source item without a final assistant message", () => {
    expect(
      subagentResultForRun(
        {
          messages: [],
          turnItems: [
            preTool,
            tool(2),
            plan,
            { ...plan, ...item(5), markdown: " \n" },
            { ...plan, ...item(6), status: "running", streaming: true },
            { ...plan, ...item(7), runId: RunId.make("other-run") },
          ],
          providerTurns: [],
        },
        run,
      ),
    ).toEqual({ text: plan.markdown, messageId: null, turnItemId: plan.id });
  });

  it.each(["Done.", "All set."])("keeps the structured plan after a command and %s", (text) => {
    expect(
      subagentResultForRun(
        { messages: [], turnItems: [plan, tool(4), assistant(6, text)], providerTurns: [] },
        run,
      ),
    ).toEqual({ text: plan.markdown, messageId: null, turnItemId: plan.id });
  });

  const migrationReport = assistant(
    5,
    "The migration failed on staging. Roll back to version 3 before retrying.",
  );
  const correction = assistant(6, "Correction: keep configuration A.");
  it.each([
    {
      name: "the concise migration report before a compound acknowledgment",
      items: [tool(4), migrationReport, assistant(6, "Done, thanks.")],
      expected: migrationReport,
    },
    {
      name: "the report before a compound acknowledgment",
      items: [tool(4), report, assistant(6, "Done, thanks.")],
      expected: report,
    },
    {
      name: "the final concise correction after a longer report",
      items: [plan, tool(4), assistant(5, "Use configuration B. ".repeat(5)), correction],
      expected: correction,
    },
    {
      name: "the correction after user input superseded a completed plan",
      items: [plan, question(4), report],
      expected: report,
    },
    {
      name: "the concise correction after user input superseded a completed plan",
      items: [plan, question(4), shortReport],
      expected: shortReport,
    },
    {
      name: "the short report after user input instead of superseded commentary",
      items: [tool(2), assistant(3, preTool.text), question(4), shortReport],
      expected: shortReport,
    },
    {
      name: "the substantive report after user input instead of a short acknowledgment",
      items: [question(4), report, ack],
      expected: report,
    },
  ])("returns $name with its source IDs", ({ items, expected }) => {
    const result = { text: expected.text, messageId: expected.messageId, turnItemId: expected.id };
    expect(
      subagentResultForRun({ messages: [], turnItems: items, providerTurns: [] }, run),
    ).toEqual(result);
    expect(
      subagentResultForRun(
        {
          messages: [],
          turnItems: items.filter(
            (item) => item.type === "assistant_message" || item.type === "proposed_plan",
          ),
          providerTurns: [],
          lastTurnItemOrdinals: new Map([[run.id, 4]]),
        },
        run,
      ),
    ).toEqual(result);
  });

  it.each([
    {
      name: "the last substantial report after the last tool",
      items: [
        ack,
        preTool,
        tool(2),
        assistant(3, "Older report. ".repeat(20)),
        report,
        assistant(7, "\n "),
      ],
      expected: report,
    },
    {
      name: "the post-tool acknowledgment when previous text belongs to an earlier tool sequence",
      items: [preTool, tool(2), report, tool(6), assistant(7, "Done.")],
      expected: assistant(7, "Done."),
    },
    {
      name: "a substantive final message instead of the preceding report",
      items: [preTool, tool(2), report, assistant(6, "x".repeat(80))],
      expected: assistant(6, "x".repeat(80)),
    },
    {
      name: "the last nonempty message when no tool ran",
      items: [preTool, ack],
      expected: ack,
    },
    {
      name: "the last nonempty message when the tool has no subsequent text",
      items: [preTool, tool(2), assistant(3, " ")],
      expected: preTool,
    },
  ])("returns $name with its source IDs", ({ items, expected }) => {
    expect(
      subagentResultForRun({ messages: [], turnItems: items, providerTurns: [] }, run),
    ).toEqual({
      text: expected.text,
      messageId: expected.messageId,
      turnItemId: expected.id,
    });
  });
});
