import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { OrchestratorToolkit } from "./tools.ts";

// Oversized page sizes clamp on decode, so the schema has no `maximum`; Codex also drops
// bounds from its TypeScript view. The description is the only place a model sees a limit.
it("states ec_thread_read and delegate_task limits in the parameter descriptions", () => {
  const threadReadSchema = Tool.getJsonSchema(OrchestratorToolkit.tools.ec_thread_read) as {
    readonly properties: Readonly<Record<string, { readonly description?: string }>>;
  };
  const limits = { limit: "100", runLimit: "50", maxCharsPerItem: "20000" };
  for (const [name, maximum] of Object.entries(limits)) {
    expect(threadReadSchema.properties[name]?.description, name).toContain(maximum);
  }

  const delegateTaskSchema = Tool.getJsonSchema(OrchestratorToolkit.tools.delegate_task) as {
    readonly properties: Readonly<Record<string, { readonly description?: string }>>;
  };
  const timeoutDescription = delegateTaskSchema.properties.timeoutMs?.description;
  expect(timeoutDescription).toMatch(/wait only/i);
  expect(timeoutDescription).toContain("300 s");
  expect(timeoutDescription).toMatch(/timeout leaves child running/i);
});

it("refuses a ec_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.ec_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("exposes checklistItemId on delegate_task and decodes baseSha and completion receipts on task results", () => {
  const delegateTaskSchema = Tool.getJsonSchema(OrchestratorToolkit.tools.delegate_task) as {
    readonly properties: Readonly<Record<string, unknown>>;
  };
  expect(delegateTaskSchema.properties.checklistItemId).toBeDefined();
  expect(delegateTaskSchema.properties.reuseWorktreeFromTaskId).toBeDefined();
  expect(OrchestratorToolkit.tools.task_cancel.description).toContain("reservations");

  const decodeInput = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.delegate_task.parametersSchema,
  );
  expect(
    Exit.isSuccess(
      decodeInput({
        task: "Implement reservations",
        checklistItemId: "p3-4",
        reuseWorktreeFromTaskId: "node:prior-task",
      }),
    ),
  ).toBe(true);
  expect(
    Exit.isFailure(decodeInput({ task: "Implement reservations", reuseWorktreeFromTaskId: 42 })),
  ).toBe(true);
  expect(
    Exit.isFailure(decodeInput({ task: "Implement reservations", checklistItemId: "   " })),
  ).toBe(true);
  expect(
    Exit.isFailure(
      decodeInput({
        task: "Implement reservations",
        checklistItemId: "x".repeat(65),
      }),
    ),
  ).toBe(true);

  const decodeSuccess = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.delegate_task.successSchema,
  );
  expect(
    Exit.isSuccess(
      decodeSuccess({
        taskId: "node:task-1",
        childThreadId: "thread:child-1",
        childRunId: "run:child-1",
        childNodeId: "node:task-1",
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        latestTerminalRunId: "run:child-1",
        latestTerminalStatus: "completed",
        latestTerminalSummary: "Done",
        latestTerminalResultContextTransferId: null,
        providerInstanceId: "codex",
        model: "gpt-5.6-terra",
        summary: "Done",
        resultContextTransferId: null,
        hasPendingQuestion: false,
        pendingApproval: null,
        waitTimedOut: false,
        baseSha: "0123456789abcdef0123456789abcdef01234567",
        receipt: {
          id: "rcpt_node:task-1",
          taskId: "node:task-1",
          childThreadId: "thread:child-1",
          checklistItemId: "p3-4",
          ownerRole: "coder",
          baseSha: "0123456789abcdef0123456789abcdef01234567",
          headSha: "89abcdef0123456789abcdef0123456789abcdef",
          root: "/repo",
          files: ["src/index.ts"],
          additions: 12,
          deletions: 3,
          status: "passed",
          checks: [
            {
              source: "test",
              exitCode: 0,
              durationMs: 420,
              errorCount: 0,
              warningCount: 0,
              summary: "vp test run src/index.test.ts",
            },
          ],
          completedAt: "2026-10-03T10:10:00.000Z",
        },
      }),
    ),
  ).toBe(true);
});
