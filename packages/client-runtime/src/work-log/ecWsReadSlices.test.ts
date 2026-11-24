import { ThreadId, TurnItemId } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import type { WorkLogPresentationEntry } from "./presentation.ts";
import {
  parseEcWsReadSlicesFromToolCall,
  parseEcWsReadSlicesFromWorkEntry,
  resolveEcWsReadTimestampMs,
} from "./ecWsReadSlices.ts";

describe("parseEcWsReadSlicesFromToolCall", () => {
  it("matches direct, qualified, and MCP-wrapped ec_ws_read calls", () => {
    const toolVariants = [
      { toolName: "ec_ws_read", args: { path: "src/app.ts", start_line: 10, end_line: 40 } },
      { toolName: "eccode.ec_ws_read", args: { path: "src/app.ts", start_line: 10, end_line: 40 } },
      {
        toolName: "eccode-direct.ec_ws_read",
        args: { path: "src/app.ts", start_line: 10, end_line: 40 },
      },
      {
        toolName: "mcp__eccode__ec_ws_read",
        args: { path: "src/app.ts", start_line: 10, end_line: 40 },
      },
      {
        toolName: "mcp_eccode_ec_ws_read",
        args: { path: "src/app.ts", start_line: 10, end_line: 40 },
      },
      {
        toolName: "call_mcp_tool",
        args: {
          ServerName: "eccode",
          ToolName: "ec_ws_read",
          Arguments: { path: "src/app.ts", start_line: 10, end_line: 40 },
        },
      },
      {
        toolName: "call_mcp_tool",
        args: JSON.stringify({
          ServerName: "eccode",
          ToolName: "ec_ws_read",
          Arguments: JSON.stringify({ path: "src/app.ts", start_line: 10, end_line: 40 }),
        }),
      },
      {
        toolName: "ec_ws_read",
        args: JSON.stringify({ path: "src/app.ts", start_line: 10, end_line: 40 }),
      },
    ];

    for (const input of toolVariants) {
      const slices = parseEcWsReadSlicesFromToolCall(input, { workspaceRoot: "/repo" });
      expect(slices).toHaveLength(1);
      expect(slices?.[0]).toMatchObject({
        rawPath: "src/app.ts",
        displayPath: "src/app.ts",
        chipSuffix: ":10-40",
        chipLabel: "src/app.ts:10-40",
        cwd: "/repo",
        startLine: 10,
        endLine: 40,
      });
    }
  });

  it("ignores non-ec_ws_read tools, foreign MCP servers, summarized args, and empty paths", () => {
    expect(
      parseEcWsReadSlicesFromToolCall({
        toolName: "ec_ws_search",
        args: { path: "src/app.ts", query: "foo" },
      }),
    ).toBeNull();
    expect(
      parseEcWsReadSlicesFromToolCall({
        toolName: "mcp__github__ec_ws_read",
        args: { path: "src/app.ts" },
      }),
    ).toBeNull();
    expect(
      parseEcWsReadSlicesFromToolCall({
        toolName: "call_mcp_tool",
        args: {
          ServerName: "github",
          ToolName: "ec_ws_read",
          Arguments: { path: "src/app.ts" },
        },
      }),
    ).toBeNull();
    expect(
      parseEcWsReadSlicesFromToolCall({
        toolName: "ec_ws_read",
        args: { truncated: true, summary: "2000 bytes omitted" },
      }),
    ).toBeNull();
    expect(
      parseEcWsReadSlicesFromToolCall({
        toolName: "call_mcp_tool",
        args: {
          ServerName: "eccode",
          ToolName: "ec_ws_read",
          Arguments: { truncated: true, summary: "omitted" },
        },
      }),
    ).toBeNull();
    expect(
      parseEcWsReadSlicesFromToolCall({
        toolName: "ec_ws_read",
        args: { path: "   " },
      }),
    ).toBeNull();
    expect(
      parseEcWsReadSlicesFromToolCall({
        toolName: "ec_ws_read",
        args: { reads: [] },
      }),
    ).toBeNull();
  });

  it("parses batched reads, parameter aliases, and all chipSuffix formatting modes", () => {
    const slices = parseEcWsReadSlicesFromToolCall(
      {
        toolName: "eccode.ec_ws_read",
        args: {
          Root: "/explicit/root",
          reads: [
            { path: "a.ts", symbol: "parseSlices", context_lines: 3 },
            { path: "b.ts", startLine: 12, endLine: 25 },
            { path: "c.ts", StartLine: 10, MaxLines: 50 },
            { path: "d.ts", start_line: 42 },
            { path: "e.ts", max_lines: 120 },
            { path: "f.ts" },
            { path: "g.ts", Symbol: "MyClass.method", ContextLines: 2, start_line: 1, end_line: 9 },
          ],
        },
      },
      { workspaceRoot: "/fallback/root" },
    );

    expect(slices).toHaveLength(7);
    expect(slices?.map((slice) => slice.chipLabel)).toEqual([
      "a.ts#parseSlices",
      "b.ts:12-25",
      "c.ts:10-59",
      "d.ts:42",
      "e.ts:1-120",
      "f.ts",
      "g.ts#MyClass.method",
    ]);
    expect(slices?.map((slice) => slice.chipSuffix)).toEqual([
      "#parseSlices",
      ":12-25",
      ":10-59",
      ":42",
      ":1-120",
      "",
      "#MyClass.method",
    ]);
    expect(slices?.every((slice) => slice.cwd === "/explicit/root")).toBe(true);
    expect(slices?.[0]).toMatchObject({ symbol: "parseSlices", contextLines: 3 });
    expect(slices?.[2]).toMatchObject({ startLine: 10, maxLines: 50 });
    expect(slices?.[6]).toMatchObject({
      symbol: "MyClass.method",
      contextLines: 2,
      startLine: 1,
      endLine: 9,
    });
    expect(new Set(slices?.map((slice) => slice.key)).size).toBe(7);
  });

  it("normalizes displayPath across Windows slashes, drive casing, and sibling-prefix roots", () => {
    const insideWindowsRoot = parseEcWsReadSlicesFromToolCall(
      {
        toolName: "ec_ws_read",
        args: {
          path: "C:\\Repo\\Access\\Report\\rptCartonLabel-Bulk.json",
          start_line: 1,
          end_line: 20,
        },
      },
      { workspaceRoot: "c:/repo\\" },
    );
    expect(insideWindowsRoot?.[0]).toMatchObject({
      rawPath: "C:\\Repo\\Access\\Report\\rptCartonLabel-Bulk.json",
      displayPath: "Access/Report/rptCartonLabel-Bulk.json",
      chipLabel: "Access/Report/rptCartonLabel-Bulk.json:1-20",
      cwd: "c:/repo\\",
    });

    const siblingPrefix = parseEcWsReadSlicesFromToolCall(
      {
        toolName: "ec_ws_read",
        args: { path: "C:\\Repo2\\Access\\file.json" },
      },
      { workspaceRoot: "C:\\Repo" },
    );
    expect(siblingPrefix?.[0]).toMatchObject({
      rawPath: "C:\\Repo2\\Access\\file.json",
      displayPath: "C:/Repo2/Access/file.json",
      chipLabel: "C:/Repo2/Access/file.json",
    });

    const relativeBackslashes = parseEcWsReadSlicesFromToolCall({
      toolName: "ec_ws_read",
      args: { path: "Access\\Report\\rpt.json" },
    });
    expect(relativeBackslashes?.[0]).toMatchObject({
      rawPath: "Access\\Report\\rpt.json",
      displayPath: "Access/Report/rpt.json",
      cwd: null,
    });
  });

  it("assigns distinct keys to duplicate slice requests in a batch", () => {
    const slices = parseEcWsReadSlicesFromToolCall({
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "src/app.ts", start_line: 1, end_line: 10 },
          { path: "src/app.ts", start_line: 1, end_line: 10 },
        ],
      },
    });
    expect(slices).toHaveLength(2);
    expect(slices?.[0]?.key).not.toBe(slices?.[1]?.key);
  });
});

describe("parseEcWsReadSlicesFromWorkEntry", () => {
  it("extracts slices from dynamic_tool structuredPayload and call_mcp_tool toolData", () => {
    const dynamicEntry: Pick<
      WorkLogPresentationEntry,
      "label" | "toolTitle" | "toolData" | "detail" | "structuredPayload"
    > = {
      label: "Read workspace files",
      toolTitle: "eccode.ec_ws_read",
      structuredPayload: {
        id: TurnItemId.make("item-1"),
        threadId: ThreadId.make("thread-1"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "dynamic_tool",
        toolName: "eccode.ec_ws_read",
        title: "Read workspace files",
        status: "completed",
        input: {
          reads: [{ path: "packages/contracts/src/rpc.ts", start_line: 1540, end_line: 1555 }],
        },
        output: null,
        startedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
      },
    };

    const fromDynamic = parseEcWsReadSlicesFromWorkEntry(dynamicEntry, {
      workspaceRoot: "/workspace",
    });
    expect(fromDynamic).toHaveLength(1);
    expect(fromDynamic?.[0]).toMatchObject({
      displayPath: "packages/contracts/src/rpc.ts",
      chipLabel: "packages/contracts/src/rpc.ts:1540-1555",
      cwd: "/workspace",
    });

    const wrappedEntry: Pick<
      WorkLogPresentationEntry,
      "label" | "toolTitle" | "toolData" | "detail" | "structuredPayload"
    > = {
      label: "call_mcp_tool",
      toolTitle: "call_mcp_tool",
      toolData: {
        toolName: "call_mcp_tool",
        arguments: {
          ServerName: "eccode",
          ToolName: "ec_ws_read",
          Arguments: { path: "README.md", max_lines: 50 },
        },
      },
    };
    const fromWrapped = parseEcWsReadSlicesFromWorkEntry(wrappedEntry);
    expect(fromWrapped).toHaveLength(1);
    expect(fromWrapped?.[0]).toMatchObject({
      displayPath: "README.md",
      chipLabel: "README.md:1-50",
      maxLines: 50,
    });
  });

  it("extracts slices from server/tool toolData and returns null for summarized entries", () => {
    const mcpEntry: Pick<
      WorkLogPresentationEntry,
      "label" | "toolTitle" | "toolData" | "detail" | "structuredPayload"
    > = {
      label: "Read workspace files",
      toolData: {
        server: "eccode",
        tool: "ec_ws_read",
        arguments: { path: "src/index.ts", symbol: "main" },
      },
    };
    expect(parseEcWsReadSlicesFromWorkEntry(mcpEntry)?.[0]).toMatchObject({
      chipLabel: "src/index.ts#main",
      symbol: "main",
    });

    const summarizedEntry: Pick<
      WorkLogPresentationEntry,
      "label" | "toolTitle" | "toolData" | "detail" | "structuredPayload"
    > = {
      label: "Read workspace files",
      toolData: {
        server: "eccode",
        tool: "ec_ws_read",
        arguments: { truncated: true, summary: "omitted" },
      },
    };
    expect(parseEcWsReadSlicesFromWorkEntry(summarizedEntry)).toBeNull();
  });

  it("parses omitted 0-line deferred headers from output/detail without inverted endLine", () => {
    const detailEntry: Pick<
      WorkLogPresentationEntry,
      "label" | "toolTitle" | "toolData" | "detail" | "structuredPayload"
    > = {
      label: "Read workspace files",
      toolTitle: "eccode.ec_ws_read",
      detail: [
        "src/part1.ts L1-60/60 (typescript, 1200B)\n1| const ok = true;",
        "apps/server/src/mcp/toolkits/workspace/handlers.ts [omitted: batch output cap reached; re-read with start_line=1181] (typescript, 146011B, 3829 lines)",
        "src/worker.ts [fn process_batch L118-L175] [omitted: batch output cap reached; re-read with start_line=118] (typescript, 4096B, 300 lines, symbol_truncated)",
        "src/small.ts [past_eof] (typescript, 92B, 3 lines)",
        "empty.txt L1-0/0 (text, 0B)",
      ].join("\n\n"),
    };

    const slices = parseEcWsReadSlicesFromWorkEntry(detailEntry, { workspaceRoot: "/repo" });
    expect(slices).toHaveLength(5);
    expect(slices?.[0]).toMatchObject({
      displayPath: "src/part1.ts",
      startLine: 1,
      endLine: 60,
      chipLabel: "src/part1.ts:1-60",
    });
    expect(slices?.[1]).toMatchObject({
      displayPath: "apps/server/src/mcp/toolkits/workspace/handlers.ts",
      startLine: 1181,
      chipSuffix: ":1181",
      chipLabel: "apps/server/src/mcp/toolkits/workspace/handlers.ts:1181",
      cwd: "/repo",
    });
    expect(slices?.[1]?.endLine).toBeUndefined();
    expect(slices?.[2]).toMatchObject({
      displayPath: "src/worker.ts",
      symbol: "process_batch",
      startLine: 118,
      chipSuffix: "#process_batch",
      chipLabel: "src/worker.ts#process_batch",
    });
    expect(slices?.[2]?.endLine).toBeUndefined();
    expect(slices?.[3]).toMatchObject({
      displayPath: "src/small.ts",
      chipLabel: "src/small.ts",
    });
    expect(slices?.[3]?.startLine).toBeUndefined();
    expect(slices?.[3]?.endLine).toBeUndefined();
    expect(slices?.[4]).toMatchObject({
      displayPath: "empty.txt",
      chipLabel: "empty.txt",
    });
    expect(slices?.[4]?.startLine).toBeUndefined();
    expect(slices?.[4]?.endLine).toBeUndefined();

    const outputPayloadEntry: Pick<
      WorkLogPresentationEntry,
      "label" | "toolTitle" | "toolData" | "detail" | "structuredPayload"
    > = {
      label: "Read workspace files",
      toolTitle: "eccode.ec_ws_read",
      structuredPayload: {
        id: TurnItemId.make("item-omitted"),
        threadId: ThreadId.make("thread-1"),
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        type: "dynamic_tool",
        toolName: "eccode.ec_ws_read",
        title: "Read workspace files",
        status: "completed",
        input: null,
        output:
          "src/part3.ts [omitted: batch output cap reached; re-read with start_line=42] (typescript, 2560B, 60 lines)",
        startedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
      },
    };
    const fromOutput = parseEcWsReadSlicesFromWorkEntry(outputPayloadEntry, {
      workspaceRoot: "/repo",
    });
    expect(fromOutput).toHaveLength(1);
    expect(fromOutput?.[0]).toMatchObject({
      displayPath: "src/part3.ts",
      startLine: 42,
      chipLabel: "src/part3.ts:42",
    });
    expect(fromOutput?.[0]?.endLine).toBeUndefined();

    // Inverted end_line < start_line in args drops endLine rather than emitting ":1181-1180".
    const invertedArgs = parseEcWsReadSlicesFromToolCall({
      toolName: "eccode.ec_ws_read",
      args: { path: "src/handlers.ts", start_line: 1181, end_line: 1180 },
    });
    expect(invertedArgs?.[0]).toMatchObject({
      startLine: 1181,
      chipLabel: "src/handlers.ts:1181",
    });
    expect(invertedArgs?.[0]?.endLine).toBeUndefined();
  });
});

describe("resolveEcWsReadTimestampMs", () => {
  it("picks the first valid timestamp in completedAt, updatedAt, startedAt, createdAt order", () => {
    expect(
      resolveEcWsReadTimestampMs({
        completedAt: "2026-05-01T12:00:05.000Z",
        updatedAt: "2026-05-01T12:00:04.000Z",
        startedAt: "2026-05-01T12:00:01.000Z",
        createdAt: "2026-05-01T12:00:00.000Z",
      }),
    ).toBe(Date.parse("2026-05-01T12:00:05.000Z"));

    expect(
      resolveEcWsReadTimestampMs({
        completedAt: "not-a-date",
        updatedAt: null,
        startedAt: "2026-05-01T12:00:01.000Z",
        createdAt: "2026-05-01T12:00:00.000Z",
      }),
    ).toBe(Date.parse("2026-05-01T12:00:01.000Z"));

    expect(
      resolveEcWsReadTimestampMs({
        completedAt: undefined,
        updatedAt: "",
        startedAt: null,
        createdAt: "2026-05-01T12:00:00.000Z",
      }),
    ).toBe(Date.parse("2026-05-01T12:00:00.000Z"));

    expect(
      resolveEcWsReadTimestampMs({
        completedAt: DateTime.makeUnsafe("2026-05-01T12:00:05.000Z"),
        createdAt: "2026-05-01T12:00:00.000Z",
      }),
    ).toBe(Date.parse("2026-05-01T12:00:05.000Z"));

    expect(
      resolveEcWsReadTimestampMs({
        completedAt: null,
        updatedAt: "invalid",
        startedAt: undefined,
        createdAt: "1969-01-01T00:00:00.000Z",
      }),
    ).toBeUndefined();
  });
});
