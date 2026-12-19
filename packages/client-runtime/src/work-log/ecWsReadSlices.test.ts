import { ThreadId, TurnItemId } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import type { WorkLogPresentationEntry } from "./presentation.ts";
import {
  getEcWsReadRunEnd,
  isEcWsReadToolCall,
  isEcWsReadWorkEntry,
  parseEcWsReadResult,
  parseEcWsReadSlicesFromToolCall,
  parseEcWsReadSlicesFromWorkEntry,
  resolveEcWsReadTimestampMs,
} from "./ecWsReadSlices.ts";

function readEntry(toolData?: unknown): WorkLogPresentationEntry {
  return { id: "read", createdAt: "", tone: "tool", label: "Tool", toolData };
}

describe("workspace read identity", () => {
  it.each([
    ["eccode", true],
    ["foreign", false],
  ] as const)("recognizes a JSON-string wrapper only for Egress Code (%s)", (server, expected) => {
    const args = JSON.stringify({
      ServerName: server,
      ToolName: "ec_ws_read",
      Arguments: { path: "src/app.ts" },
    });
    expect(
      isEcWsReadToolCall({
        toolName: "call_mcp_tool",
        args,
      }),
    ).toBe(expected);
    const entries = [
      readEntry({ toolName: "ec_ws_read" }),
      readEntry({ toolName: "call_mcp_tool", arguments: args }),
    ];
    expect(
      getEcWsReadRunEnd(
        entries,
        0,
        (entry) => entry,
        () => true,
      ),
    ).toBe(expected ? 2 : 1);
  });

  it("recognizes direct and wrapped calls without usable args but rejects foreign servers", () => {
    expect(
      isEcWsReadWorkEntry(
        readEntry({
          toolName: "eccode.ec_ws_read",
          arguments: { truncated: true, summary: "arguments omitted" },
        }),
      ),
    ).toBe(true);
    expect(
      isEcWsReadWorkEntry(
        readEntry({
          toolName: "call_mcp_tool",
          arguments: { ServerName: "eccode", ToolName: "ec_ws_read", Arguments: "malformed" },
        }),
      ),
    ).toBe(true);
    expect(
      isEcWsReadWorkEntry(
        readEntry({
          server: "foreign",
          tool: "ec_ws_read",
          output: "src/a.ts L1-1/1 (typescript, 4B)\n1| text",
        }),
      ),
    ).toBe(false);
  });

  it("stops on the first non-read or section boundary", () => {
    const read = readEntry({ toolName: "ec_ws_read" });
    const items = [
      { section: 1, entry: null },
      { section: 1, entry: read },
      { section: 1, entry: read },
      { section: 1, entry: null },
      { section: 1, entry: read },
      { section: 2, entry: read },
    ];
    const end = (start: number) =>
      getEcWsReadRunEnd(
        items,
        start,
        (item) => item.entry,
        (first, next) => first.section === next.section,
      );
    expect([end(0), end(1), end(4), end(6)]).toEqual([0, 3, 5, 6]);
  });
});

describe("parseEcWsReadResult", () => {
  it("recognizes batched reads stored as a bare array of MCP text parts", () => {
    const first = "src/app.tsx L3-3/10 (tsx, 42B, truncated, next_start_line=4)\n3|   const a = 1;";
    const second = "src/app.tsx L8-8/10 (tsx, 42B)\n8|   return <div />;";
    const text = { type: "text", text: first + "\n\n" + second };
    expect(parseEcWsReadResult([text])).toMatchObject([
      { kind: "source", language: "tsx", note: "truncated, next_start_line=4", rawText: first },
      { kind: "source", lines: [{ number: 8, text: "  return <div />;" }] },
    ]);
    expect(parseEcWsReadResult([text, { type: "image", data: "opaque" }])).toBeNull();
  });

  it("retains recorded file metadata for the inspector", () => {
    expect(
      parseEcWsReadResult("src/app.ts L3-4/10 (typescript, 42B)\n3| const a = 1;\n4| a;")?.[0],
    ).toMatchObject({
      totalLines: 10,
      language: "typescript",
      bytes: 42,
    });
  });
  it("keeps ambiguous repeated-symbol notices out of file targets in mixed batches", () => {
    const source = "src/a.ts L1-1/1 (typescript, 4B)\n1| text";
    const stub =
      "src/parser.ts symbol parseConfig L40-85 [already read earlier in this run (covered by L40-85); reuse earlier output]";
    expect(parseEcWsReadResult(source + "\n\n" + stub)).toMatchObject([
      { kind: "source" },
      { kind: "raw", rawText: stub, slice: { rawPath: "" } },
    ]);
  });

  it("retains a partial-dedup notice above the remaining source", () => {
    const note = "[src/a.ts L1-2 already read earlier in this run]";
    const source = "src/a.ts L3-3/4 (typescript, 20B)\n3| remaining";
    const rawText = note + "\n" + source;
    expect(parseEcWsReadResult(rawText)).toMatchObject([
      { kind: "source", rawText, note, lines: [{ number: 3, text: "remaining" }] },
    ]);
  });

  it("rejects multipart text when the joined result exceeds the cap", () => {
    const source = "a.txt L1-1/1 (text, 1B)\n1| a";
    const output = (size: number) => ({
      content: [
        { type: "text", text: source },
        { type: "text", text: "x".repeat(size - source.length - 2) },
      ],
    });
    expect(parseEcWsReadResult(output(128 * 1024))).not.toBeNull();
    expect(parseEcWsReadResult(output(128 * 1024 + 1))).toBeNull();
  });

  it("decodes formatter blocks without losing numbered whitespace or raw diagnostics", () => {
    const source =
      "src/a.ts [fn build L2-L8] L3-5/12 (typescript, 88B, truncated, next_start_line=6)\r\n3|   tab\t \r\n4| \r\n5| 5| text";
    const dedup =
      "src/a.ts: already read earlier in this run at L3-L5; pass force: true to re-read [stall_warning: 3 repeated reads/searches without progress]";
    const diagnostic = "Unable to read file\n  underlying detail  ";
    const rawBlocks = [
      source,
      dedup,
      diagnostic,
      "empty.txt L1-0/0 (text, 0B)",
      "src/a.ts L13-12/12 (typescript, 88B, truncated)",
      "src/a.ts [fn build L2-L8] [omitted: batch output cap reached; re-read with start_line=2]",
    ];
    const blocks = parseEcWsReadResult({
      content: [{ type: "text", text: rawBlocks.join("\n\n") }],
    });
    expect(blocks?.map(({ rawText }) => rawText)).toEqual(rawBlocks);
    expect(blocks?.map(({ kind }) => kind)).toEqual([
      "source",
      "dedup",
      "raw",
      "empty",
      "past-eof",
      "omitted",
    ]);
    expect(blocks?.[0]).toMatchObject({
      slice: { rawPath: "src/a.ts", symbol: "build", startLine: 3, endLine: 5 },
      symbolAnnotation: "[fn build L2-L8]",
      lines: [
        { number: 3, text: "  tab\t " },
        { number: 4, text: "" },
        { number: 5, text: "5| text" },
      ],
      note: "truncated, next_start_line=6",
    });
    expect(blocks?.[1]?.note).toContain("[stall_warning:");
    expect(blocks?.[5]?.slice).toMatchObject({ symbol: "build", startLine: 2 });
    expect(new Set(blocks?.map(({ slice }) => slice.key)).size).toBe(rawBlocks.length);
  });

  it("leaves unframed, incomplete, summarized, and failed output for the raw inspector", () => {
    const source = "a.txt L2-2/3 (text, 12B, truncated)\n2| value";
    for (const output of [
      "read failed",
      "a.txt L1-2/2 (text, 10B)\n1| value",
      "a.txt L1-2/2 (text, 10B)\n1| value\n3| wrong number",
      "a.txt L1-1/1 (this is not metadata)\n1| value",
      { isError: true, content: [{ type: "text", text: source }] },
      { truncated: true, summary: source, text: source },
      {
        content: [
          { type: "text", text: source },
          { type: "image", data: "opaque" },
        ],
      },
    ]) {
      expect(parseEcWsReadResult(output)).toBeNull();
    }
  });
});

describe("parseEcWsReadSlicesFromToolCall", () => {
  it("masks a provider spill in the chip but retains the original slice target", () => {
    const path = "/home/dev/.system_generated/steps/17/output.txt";
    const slices = parseEcWsReadSlicesFromToolCall({
      toolName: "ec_ws_read",
      args: { path, start_line: 1, end_line: 20 },
    });
    expect(slices?.[0]).toMatchObject({
      rawPath: path,
      displayPath: "truncated output (step 17)",
      chipLabel: "truncated output (step 17):1-20",
    });
  });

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

  it("guards against inverted end_line < start_line ranges so chip suffixes never render start > end", () => {
    const slices = parseEcWsReadSlicesFromToolCall({
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "src/big.ts", start_line: 2232, end_line: 2231 },
          { path: "src/first.ts", start_line: 1, end_line: 0 },
        ],
      },
    });
    expect(slices).toHaveLength(2);
    expect(slices?.[0]).toMatchObject({
      chipLabel: "src/big.ts:2232",
      chipSuffix: ":2232",
      startLine: 2232,
    });
    expect(slices?.[0]?.endLine).toBeUndefined();
    expect(slices?.[1]).toMatchObject({
      chipLabel: "src/first.ts:1",
      chipSuffix: ":1",
      startLine: 1,
    });
    expect(slices?.[1]?.endLine).toBeUndefined();
  });

  it("parses ec_ws_read block headers from output/detail when args are missing while still rejecting summarized args", () => {
    for (const stub of [
      "src/seen.ts: already read earlier in this conversation at L10-L40; pass force: true to re-read",
      "src/seen.ts L10-L40 [already read earlier in this conversation]",
    ]) {
      const slices = parseEcWsReadSlicesFromToolCall({ toolName: "ec_ws_read", detail: stub });
      expect(slices?.map((slice) => slice.chipLabel)).toEqual(["src/seen.ts:10-40"]);
    }

    const outputText = [
      "src/live.ts L1-20/100 (typescript, 2048B, truncated, next_start_line=21)\n1| const a = 1;",
      "src/worker.ts [fn process_batch L118-L175] [omitted: batch output cap reached; re-read with start_line=118]",
      "src/extra.ts [omitted: batch output cap reached; re-read with start_line=50]",
      "empty.txt L1-0/0 (text, 0B)",
      "src/eof.ts [past_eof]",
      "src/legacy.ts L2232-2231/2484 (typescript, 8000B, truncated, next_start_line=2232)",
      "src/seen.ts: already read earlier in this run at L10-L40; pass force: true to re-read",
    ].join("\n\n");

    const fromOutput = parseEcWsReadSlicesFromToolCall(
      {
        toolName: "eccode.ec_ws_read",
        detail: outputText,
      },
      { workspaceRoot: "/repo" },
    );
    expect(fromOutput?.map((slice) => slice.chipLabel)).toEqual([
      "src/live.ts:1-20",
      "src/worker.ts#process_batch",
      "src/extra.ts:50",
      "empty.txt",
      "src/eof.ts",
      "src/legacy.ts:2232",
      "src/seen.ts:10-40",
    ]);
    expect(fromOutput?.[1]).toMatchObject({ symbol: "process_batch", startLine: 118 });
    expect(fromOutput?.[2]).toMatchObject({ startLine: 50 });
    expect(fromOutput?.[2]?.endLine).toBeUndefined();
    expect(fromOutput?.[3]?.chipSuffix).toBe("");
    expect(fromOutput?.[5]?.endLine).toBeUndefined();

    // Summarized args must still return null even when fallback detail/output is present.
    expect(
      parseEcWsReadSlicesFromToolCall({
        toolName: "ec_ws_read",
        args: { truncated: true, summary: "2000 bytes omitted" },
        detail: outputText,
      }),
    ).toBeNull();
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

  it("falls back to work-entry output headers when args are missing while preserving deferred symbol and startLine", () => {
    const entryWithOutput: Pick<
      WorkLogPresentationEntry,
      "label" | "toolTitle" | "toolData" | "detail" | "structuredPayload"
    > = {
      label: "Read workspace files",
      toolTitle: "eccode.ec_ws_read",
      structuredPayload: {
        id: TurnItemId.make("item-2"),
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
        output: [
          "src/worker.ts [fn run L10-L40] [omitted: batch output cap reached; re-read with start_line=10]",
          "src/tail.ts [omitted: batch output cap reached; re-read with start_line=75]",
        ].join("\n\n"),
        startedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
      },
    };
    const slices = parseEcWsReadSlicesFromWorkEntry(entryWithOutput, {
      workspaceRoot: "/workspace",
    });
    expect(slices).toHaveLength(2);
    expect(slices?.[0]).toMatchObject({
      chipLabel: "src/worker.ts#run",
      symbol: "run",
      startLine: 10,
    });
    expect(slices?.[1]).toMatchObject({
      chipLabel: "src/tail.ts:75",
      startLine: 75,
    });
    expect(slices?.[1]?.endLine).toBeUndefined();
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
