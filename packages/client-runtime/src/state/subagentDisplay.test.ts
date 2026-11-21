import { describe, expect, it } from "vite-plus/test";
import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";

import {
  duplicateDelegateTaskItemIds,
  subagentCardDetail,
  subagentDetailPreview,
} from "./subagentDisplay.js";

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });
});

it.each([279, 280, 281])("preserves the preview boundary at %i characters", (length) => {
  const result = "x".repeat(length);
  expect(subagentDetailPreview({ status: "completed", result })).toBe(
    length > 280 ? "x".repeat(280) + "…" : result,
  );
});

it("normalizes Unicode whitespace and ignores a large hidden suffix", () => {
  const progress = " \u00a0Reading\tfiles\n" + "x".repeat(1_000_000);
  expect(subagentDetailPreview({ status: "running", progress })).toBe(
    "Reading files " + "x".repeat(266) + "…",
  );
  expect(
    subagentDetailPreview({ status: "completed", result: "x".repeat(280) + " \n\u2028" }),
  ).toBe("x".repeat(280));
  expect(subagentDetailPreview({ status: "completed", result: "x".repeat(279) + " \n y" })).toBe(
    "x".repeat(279) + "…",
  );
  expect(
    subagentDetailPreview({ status: "running", progress: "\uFEFF\u2029", result: " Done " }),
  ).toBe("Done");
  expect(subagentDetailPreview({ status: "failed", result: "x".repeat(279) + "😀" })).toBe(
    "x".repeat(279) + "…",
  );
});

describe("subagentCardDetail", () => {
  it.each([
    ["![screenshot](screenshots/shot.png) Verified", "screenshot Verified"],
    ["[docs](https://en.wikipedia.org/wiki/EC_(protocol))", "docs"],
    ["[report](outputs/report%20(final).md)", "report"],
    ["[report](outputs/report\\(final.md)", "report"],
    [
      "> ### 1. **Done** ###\n+ [x] __Checked__ _each file_ with *tools* and ~~old code~~\n```ts\nec_ws_read(file_name.ts)\n```\n<!-- hidden --> [details][ref]<br><b>yes</b> <https://example.com> 2 < 5",
      "Done Checked each file with tools and old code ec_ws_read(file_name.ts) details yes https://example.com 2 < 5",
    ],
  ])("strips markup from %s", (detail, expected) => {
    expect(subagentCardDetail(detail)).toBe(expected);
  });
});

describe("duplicateDelegateTaskItemIds", () => {
  const base = {
    threadId: ThreadId.make("parent"),
    runId: RunId.make("parent-run"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: "Inspect code",
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-20T00:00:00Z"),
  } as const;

  function subagent(id: string, prompt: string) {
    return {
      ...base,
      id: TurnItemId.make(id),
      subagentId: NodeId.make("node:command:mcp:parent:delegate-task:" + id),
      type: "subagent",
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: ThreadId.make("child-" + id),
      prompt,
      result: null,
    } satisfies OrchestrationV2TurnItem;
  }

  function delegate(id: string, input: unknown, output?: unknown) {
    return {
      ...base,
      id: TurnItemId.make(id),
      type: "dynamic_tool",
      toolName: "eccode.delegate_task",
      input,
      output,
    } satisfies OrchestrationV2TurnItem;
  }

  it("reserves children for settled and request ID matches before matching normalized text once", () => {
    const settled = subagent("settled", "Read files");
    const request = subagent("request%3A%20%F0%9F%93%81", "Read files");
    const prompt = subagent(
      "prompt",
      "[[egresscode:leaf-inspector:v1]]\r\n\r\nAct as the Inspector leaf sub-agent for this task.\r\n\r\nRead\n files",
    );
    const title = subagent("title", "Different prompt");
    const byText = delegate("by-text", { task: " Read  files " });
    const byRequest = delegate("by-request", { clientRequestId: "request: 📁", task: "different" });
    const byTitle = delegate("by-title", { title: " Inspect  code " });
    const byOutput = {
      ...delegate("by-output", {}, { taskId: settled.subagentId }),
      status: "completed",
    } as const;
    expect(
      duplicateDelegateTaskItemIds([
        settled,
        request,
        prompt,
        title,
        byText,
        byRequest,
        byTitle,
        byOutput,
        delegate("second-text", { task: "Read files" }),
      ]),
    ).toEqual(new Set([byOutput.id, byRequest.id, byText.id, byTitle.id]));
  });

  it("keeps failed, completed-without-ID, native, and other-run delegation rows visible", () => {
    const child = subagent("child", "Read files");
    const successful = delegate("success", { task: "Read files" });
    const failure = delegate(
      "output-error",
      { task: "Read files" },
      {
        content: [{ type: "content", content: { type: "text", text: '{"isError":true}' } }],
      },
    );
    const failed = {
      ...delegate("failed", {}, { taskId: child.subagentId }),
      status: "failed",
    } as const;
    const completed = {
      ...delegate("completed", { task: "Read files" }),
      status: "completed",
    } as const;
    const otherRun = {
      ...delegate("other-run", {}, { taskId: child.subagentId }),
      runId: RunId.make("other"),
    };
    const native = { ...subagent("native", "Read native"), origin: "provider_native" } as const;
    expect(
      duplicateDelegateTaskItemIds([
        child,
        native,
        failed,
        failure,
        completed,
        otherRun,
        successful,
        delegate("native-call", { task: "Read native" }),
      ]),
    ).toEqual(new Set([successful.id]));
  });
});
