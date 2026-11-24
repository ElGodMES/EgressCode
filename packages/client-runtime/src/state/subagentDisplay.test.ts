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
  resolveSubagentOptionTraits,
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

  it("deduplicates ACP call_mcp_tool wrapper delegations for eccode while keeping other servers visible", () => {
    const settled = subagent("acp-settled", "Inspect auth");
    const byRequest = subagent("acp-req", "Audit logs");
    const byText = subagent("acp-text", "Check tests");
    const wrappedSettled = {
      ...base,
      id: TurnItemId.make("wrapped-settled"),
      type: "dynamic_tool",
      toolName: "call_mcp_tool",
      title: "Calling delegate_task",
      status: "completed",
      input: {
        ServerName: "eccode",
        ToolName: "delegate_task",
        Arguments: { task: "Inspect auth" },
      },
      output: { taskId: settled.subagentId },
    } satisfies OrchestrationV2TurnItem;
    const wrappedRequest = {
      ...base,
      id: TurnItemId.make("wrapped-request"),
      type: "dynamic_tool",
      toolName: "mcp__antigravity__call_mcp_tool",
      title: "call_mcp_tool",
      input: {
        ServerName: "ec_code",
        ToolName: "delegate_task",
        Arguments: JSON.stringify({ clientRequestId: "acp-req", task: "Different" }),
      },
    } satisfies OrchestrationV2TurnItem;
    const wrappedText = {
      ...base,
      id: TurnItemId.make("wrapped-text"),
      type: "dynamic_tool",
      toolName: "call_mcp_tool",
      title: null,
      input: {
        ServerName: "eccode",
        ToolName: "delegate_task",
        Arguments: { task: " Check  tests " },
      },
    } satisfies OrchestrationV2TurnItem;
    const otherServer = {
      ...base,
      id: TurnItemId.make("other-server"),
      type: "dynamic_tool",
      toolName: "call_mcp_tool",
      title: "Calling delegate_task",
      input: {
        ServerName: "external-mcp",
        ToolName: "delegate_task",
        Arguments: { task: "Check tests" },
      },
    } satisfies OrchestrationV2TurnItem;

    expect(
      duplicateDelegateTaskItemIds([
        settled,
        byRequest,
        byText,
        wrappedSettled,
        wrappedRequest,
        wrappedText,
        otherServer,
      ]),
    ).toEqual(new Set([wrappedSettled.id, wrappedRequest.id, wrappedText.id]));
  });
});

describe("resolveSubagentOptionTraits", () => {
  const instanceId = ProviderInstanceId.make("devin-acp");
  const otherInstanceId = ProviderInstanceId.make("codex");
  const provider = {
    driver: ProviderDriverKind.make("acpRegistry"),
    models: [
      {
        slug: "devin-default",
        name: "Devin",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select" as const,
              options: [{ id: "high", label: "High" }],
            },
            {
              id: "fastMode",
              label: "Fast",
              type: "boolean" as const,
            },
            {
              id: "serviceTier",
              label: "Speed",
              type: "select" as const,
              options: [{ id: "fast", label: "Fast" }],
            },
            {
              id: "mode",
              label: "Execution Mode",
              type: "select" as const,
              options: [{ id: "smart", label: "Smart" }],
            },
            {
              id: "webSearch",
              label: "Web Search",
              type: "boolean" as const,
            },
          ],
        },
      },
      {
        slug: "empty-descriptors",
        name: "Empty Descriptors",
        isCustom: false,
        capabilities: {
          optionDescriptors: [],
        },
      },
    ],
  };

  it("formats non-effort and non-speed options using descriptors while excluding effort and speed", () => {
    expect(
      resolveSubagentOptionTraits({
        model: "devin-default",
        providerInstanceId: instanceId,
        provider,
        modelSelection: {
          instanceId,
          model: "devin-default",
          options: [
            { id: "effort", value: "high" },
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: true },
            { id: "serviceTier", value: "fast" },
            { id: "mode", value: "smart" },
            { id: "webSearch", value: true },
          ],
        },
      }),
    ).toEqual([
      { id: "mode", label: "Execution Mode", value: "Smart", text: "Execution Mode: Smart" },
      { id: "webSearch", label: "Web Search", value: "On", text: "Web Search: On" },
    ]);
  });

  it("falls back to humanized key/value labels when optionDescriptors is undefined or empty", () => {
    const selection = {
      instanceId,
      model: "empty-descriptors",
      options: [
        { id: "mode", value: "smart" },
        { id: "search_mode", value: "deep-research" },
        { id: "autoApprove", value: false },
      ],
    };

    expect(
      resolveSubagentOptionTraits({
        model: "empty-descriptors",
        providerInstanceId: instanceId,
        provider,
        modelSelection: selection,
      }),
    ).toEqual([
      { id: "mode", label: "Mode", value: "Smart", text: "Mode: Smart" },
      {
        id: "search_mode",
        label: "Search Mode",
        value: "Deep Research",
        text: "Search Mode: Deep Research",
      },
      { id: "autoApprove", label: "Auto Approve", value: "Off", text: "Auto Approve: Off" },
    ]);

    expect(
      resolveSubagentOptionTraits({
        model: null,
        providerInstanceId: instanceId,
        provider: undefined,
        modelSelection: selection,
      }),
    ).toEqual([
      { id: "mode", label: "Mode", value: "Smart", text: "Mode: Smart" },
      {
        id: "search_mode",
        label: "Search Mode",
        value: "Deep Research",
        text: "Search Mode: Deep Research",
      },
      { id: "autoApprove", label: "Auto Approve", value: "Off", text: "Auto Approve: Off" },
    ]);
  });

  it("retains selection options on matching providerInstanceId even when executedModel differs or is null", () => {
    const selection = {
      instanceId,
      model: "devin-default",
      options: [{ id: "mode", value: "smart" }],
    };

    expect(
      resolveSubagentOptionTraits({
        model: "claude-opus-4-6",
        providerInstanceId: instanceId,
        provider,
        modelSelection: selection,
      }),
    ).toEqual([
      { id: "mode", label: "Execution Mode", value: "Smart", text: "Execution Mode: Smart" },
    ]);

    expect(
      resolveSubagentOptionTraits({
        model: null,
        providerInstanceId: instanceId,
        provider,
        modelSelection: selection,
      }),
    ).toEqual([
      { id: "mode", label: "Execution Mode", value: "Smart", text: "Execution Mode: Smart" },
    ]);

    expect(
      resolveSubagentOptionTraits({
        model: "devin-default",
        providerInstanceId: otherInstanceId,
        provider,
        modelSelection: selection,
      }),
    ).toEqual([]);
  });

  it("humanizes _ec/session-mode as Mode and strips _ec/ prefix even without optionDescriptors", () => {
    const selection = {
      instanceId,
      model: "empty-descriptors",
      options: [
        { id: "_ec/session-mode", value: "smart" },
        { id: "_ec/custom-flag", value: true },
      ],
    };
    const expected = [
      { id: "_ec/session-mode", label: "Mode", value: "Smart", text: "Mode: Smart" },
      { id: "_ec/custom-flag", label: "Custom Flag", value: "On", text: "Custom Flag: On" },
    ];

    expect(
      resolveSubagentOptionTraits({
        model: "empty-descriptors",
        providerInstanceId: instanceId,
        provider,
        optionDescriptors: [],
        modelSelection: selection,
      }),
    ).toEqual(expected);

    expect(
      resolveSubagentOptionTraits({
        model: null,
        providerInstanceId: instanceId,
        provider: undefined,
        optionDescriptors: undefined,
        modelSelection: selection,
      }),
    ).toEqual(expected);

    expect(
      resolveSubagentOptionTraits({
        model: "empty-descriptors",
        providerInstanceId: instanceId,
        optionDescriptors: [
          {
            id: "_ec/session-mode",
            label: "Mode",
            type: "select",
            options: [{ id: "smart", label: "Smart" }],
          },
        ],
        modelSelection: {
          instanceId,
          model: "empty-descriptors",
          options: [{ id: "_ec/session-mode", value: "smart" }],
        },
      }),
    ).toEqual([{ id: "_ec/session-mode", label: "Mode", value: "Smart", text: "Mode: Smart" }]);
  });
});
