import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { selectWorkLogRowOutput, type WorkLogRowOutputInput } from "./work-log-row-output";

type DynamicTool = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

function tool(toolName: string, input: unknown, output: unknown): DynamicTool {
  return {
    id: TurnItemId.make("tool"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-12-06T00:00:00Z"),
    type: "dynamic_tool",
    toolName,
    input,
    output,
  };
}

const NATIVE_TOOLS = [
  ["Glob", { pattern: "**/*.ts" }, "pattern"],
  ["find", { pattern: "*.ts" }, "pattern"],
  ["ls", { path: "src" }, "path"],
] as const;

function select(overrides: Partial<WorkLogRowOutputInput> & { projectedItem: DynamicTool }) {
  return selectWorkLogRowOutput({
    expanded: true,
    streamsOutput: false,
    isRead: false,
    rowFailed: false,
    fetchesDetail: true,
    fetchedItem: null,
    fetchSettled: false,
    fetchError: null,
    hasImageOutput: false,
    ...overrides,
  });
}

describe("selectWorkLogRowOutput", () => {
  describe.each(NATIVE_TOOLS)("%s with omitted output", (toolName, args, argKey) => {
    const projectedItem = { ...tool(toolName, args, undefined), outputOmitted: true };

    it.each([
      ["loading", {}],
      ["unavailable", { fetchSettled: true }],
      ["error", { fetchError: "読み込みに失敗しました：timeout" }],
      ["empty", { fetchedItem: tool(toolName, args, "") }],
    ] as const)("keeps the %s status out of the card and arguments", (kind, overrides) => {
      const selected = select({ projectedItem, ...overrides });
      expect(selected.fetchedOutput?.kind).toBe(kind);
      expect(selected.toolOutput).toBeNull();
      expect(selected.parsedWorkspace).toBeNull();
      expect(selected.call?.args?.map(([key]) => key)).toContain(argKey);
    });

    it("cards fetched output and hides the argument it shows", () => {
      const selected = select({
        projectedItem,
        fetchSettled: true,
        fetchedItem: tool(toolName, args, "a.ts\nb.ts"),
      });
      expect(selected.fetchedOutput).toEqual({ kind: "output", text: "a.ts\nb.ts" });
      expect(selected.parsedWorkspace?.rows).toHaveLength(2);
      expect(selected.call?.args ?? []).not.toContainEqual([argKey, expect.any(String)]);
    });
  });

  it("cards inline output without a fetch and leaves collapsed rows empty", () => {
    const projectedItem = tool("Glob", { pattern: "*.ts" }, "a.ts");
    expect(select({ projectedItem, fetchesDetail: false }).parsedWorkspace?.kind).toBe(
      "native-files",
    );
    expect(select({ projectedItem, expanded: false })).toMatchObject({
      fetchedOutput: null,
      toolOutput: null,
      parsedWorkspace: null,
      call: null,
    });
  });

  it("cards a fetched ec_verify_diff result and keeps failed calls raw", () => {
    const args = { baseRef: "abc1234", scopedOnly: true, paths: ["src/a.ts"] };
    const output = JSON.stringify({
      runId: "run",
      cwd: "/repo",
      status: "passed",
      startedAt: "2026-12-06T00:00:00Z",
      completedAt: "2026-12-06T00:00:01Z",
      checks: [],
      diagnostics: [],
      truncated: false,
    });
    const projectedItem = {
      ...tool("eccode.ec_verify_diff", args, undefined),
      outputOmitted: true,
    };
    const selected = select({
      projectedItem,
      fetchSettled: true,
      fetchedItem: tool("eccode.ec_verify_diff", args, output),
    });
    expect(selected.parsedVerifyDiff?.status).toBe("passed");
    expect(selected.parsedWorkspace).toBeNull();
    expect(selected.call?.args?.map(([key]) => key)).toEqual(["paths"]);
    const failed = select({
      projectedItem,
      rowFailed: true,
      fetchSettled: true,
      fetchedItem: tool("eccode.ec_verify_diff", args, output),
    });
    expect(failed.parsedVerifyDiff).toBeNull();
    expect(failed.call?.args?.map(([key]) => key)).toEqual(Object.keys(args));
    expect(select({ projectedItem }).parsedVerifyDiff).toBeNull();
  });

  it.each([
    ["no arguments", {}],
    ["only arguments the card shows", { baseRef: "abc1234", scopedOnly: true }],
  ])("opens an inline ec_verify_diff card with %s", (_name, args) => {
    const output = JSON.stringify({
      runId: "run",
      cwd: "/repo",
      status: "passed",
      startedAt: "2026-12-06T00:00:00Z",
      completedAt: "2026-12-06T00:00:01Z",
      checks: [],
      diagnostics: [],
      truncated: false,
    });
    const selected = select({
      projectedItem: tool("eccode.ec_verify_diff", args, output),
      fetchesDetail: false,
    });
    expect(selected.fetchedOutput).toBeNull();
    expect(selected.call).toEqual({ command: null, args: null, argsText: null });
    expect(selected.parsedVerifyDiff?.status).toBe("passed");
    expect(selected.hasCard).toBe(true);
    expect(select({ projectedItem: tool("Glob", {}, ""), expanded: false }).hasCard).toBe(false);
  });

  it("cards a fetched ec_diff stat whose start a provider cut off", () => {
    const rows = Array.from(
      { length: 120 },
      (_, index) => " .../assets/very-long-binary-name-" + index + ".png | Bin 0 -> 9 bytes",
    );
    const full = ["diff L1-121/121 (working, stat)", ...rows, " 120 files changed"].join("\n");
    const output = "[Earlier output truncated]\n\n" + full.slice(-8_000);
    const args = {
      ServerName: "eccode",
      ToolName: "ec_diff",
      Arguments: { root: "C:\\repo", statOnly: true },
    };
    const projectedItem = { ...tool("call_mcp_tool", args, undefined), outputOmitted: true };
    const selected = select({
      projectedItem,
      fetchSettled: true,
      fetchedItem: tool("call_mcp_tool", args, { content: [{ type: "text", text: output }] }),
    });
    expect(selected.parsedDiff?.header).toMatchObject({
      kind: "ec-diff",
      rangeLabel: null,
      earlierOutputTruncated: true,
      flags: [{ value: "stat" }],
    });
    expect(selected.parsedDiff?.lines[0]?.kind).toBe("meta-note");
    expect(selected.parsedDiff?.lines.at(-1)?.kind).toBe("stat-summary");
    expect(selected.hasCard).toBe(true);
  });

  it("cards an ec_diff patch cut inside its serialized content blocks", () => {
    const rows = Array.from({ length: 600 }, (_, index) =>
      index % 2 === 0 ? "-  const old" + index + ' = "a";' : "+  const next" + index + ' = "b";',
    );
    const full = ["diff L1-601/601 (working)", "@@ -1,300 +1,300 @@", ...rows].join("\n");
    const blocks = JSON.stringify([{ type: "content", content: { type: "text", text: full } }]);
    const output = "[Earlier output truncated]\n\n" + blocks.slice(-8_000);
    const args = { ServerName: "eccode", ToolName: "ec_diff", Arguments: { root: "C:\\repo" } };
    const selected = select({
      projectedItem: tool("call_mcp_tool", args, { content: [{ type: "text", text: output }] }),
      fetchesDetail: false,
    });
    expect(selected.parsedDiff?.header).toMatchObject({ earlierOutputTruncated: true, flags: [] });
    expect(selected.parsedDiff?.lines.at(-1)).toMatchObject({
      kind: "addition",
      content: '  const next599 = "b";',
    });
    expect(selected.hasCard).toBe(true);
  });
});
