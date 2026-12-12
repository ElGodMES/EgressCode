import { describe, expect, it } from "vite-plus/test";
import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";

import {
  isJsonToolText,
  toolCallLines,
  turnItemHasDetail,
  turnItemOutputImages,
  turnItemOutputText,
} from "./itemDetail.ts";

it("formats spill references in tool output and args while retaining structured JSON", () => {
  const uri = "file://localhost/home/dev/.system_generated/steps/8/output.txt";
  const path = "C:\\Users\\Jane Doe\\.system_generated\\steps\\8\\output.txt";
  expect(turnItemOutputText(toolItem({ content: [{ type: "resource_link", uri }] }))).toBe(
    "[truncated output (step 8)]",
  );
  expect(turnItemOutputText(toolItem({ content: [{ type: "resource", resource: { uri } }] }))).toBe(
    "[truncated output (step 8)]",
  );
  expect(
    turnItemOutputText(toolItem({ content: [{ type: "text", text: JSON.stringify({ path }) }] })),
  ).toBe(JSON.stringify({ path: "[truncated output (step 8)]" }, null, 2));
  expect(toolCallLines({ args: { path, nested: [path] } }).args).toEqual([
    ["path", "truncated output (step 8)"],
    ["nested", '["[truncated output (step 8)]"]'],
  ]);
});

describe("ec_ws_replace toolCallLines deduplication", () => {
  const args = { root: "/repo", path: "src/a.ts", old: "before", new: "after" };
  const output = "OK src/a.ts (1 replacement, L1-1, +1 -1)\n- before\n+ after";
  const call = { toolName: "ec_ws_replace", args, output, status: "completed" } as const;

  it("keeps only metadata not already shown by a completed replacement diff", () => {
    expect(toolCallLines({ ...call, args: { ...args, line: 1 } }).args).toEqual([
      ["root", "/repo"],
      ["line", "1"],
    ]);
  });

  it.each([
    ["packages/a/b.ts", "packages\\a\\b.ts", "/repo"],
    ["src/a.ts", "./src/a.ts", "/repo"],
    ["src/a.ts", "c:\\work\\APP\\SRC\\A.ts", "C:\\work\\app"],
    ["src/a.ts", "\\\\server\\SHARE\\app\\SRC\\A.ts", "//SERVER/share/app/"],
    ["src/a.ts", "/repo/src/a.ts", "/repo"],
  ])("matches %s against %s with root %s", (headerPath, path, root) => {
    expect(
      toolCallLines({
        ...call,
        args: { ...args, path, root },
        output: output.replace("src/a.ts", headerPath),
      }).args,
    ).toEqual([["root", root]]);
  });

  it("leaves only output when every argument is redundant", () => {
    const minimal = { path: args.path, old: args.old, new: args.new };
    expect(toolCallLines({ ...call, args: minimal })).toEqual({
      command: null,
      args: null,
      argsText: null,
    });
    expect(
      turnItemHasDetail({ ...toolItem(output), toolName: call.toolName, input: minimal }),
    ).toBe(true);
  });

  it.each([
    ["", "after\nmore", "+2 -0", "+ after\n+ more"],
    ["before\nmore", "", "+0 -2", "- before\n- more"],
  ])("deduplicates an addition or deletion with old=%j and new=%j", (old, next, counts, patch) => {
    expect(
      toolCallLines({
        ...call,
        args: { ...args, old, new: next },
        output: "OK src/a.ts (1 replacement, L1-2, " + counts + ")\n" + patch,
      }).args,
    ).toEqual([["root", args.root]]);
  });

  it.each([
    "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-before\n+after",
    output.replace("src/a.ts", "src/other.ts"),
    output.replace("src/a.ts", "src/A.ts"),
  ])("keeps the path when the diff header does not match: %s", (output) => {
    expect(toolCallLines({ ...call, output }).args).toEqual([
      ["root", args.root],
      ["path", args.path],
    ]);
  });

  it.each([
    {
      toolName: "call_mcp_tool",
      args: { ServerName: "eccode", ToolName: "ec_ws_replace", Arguments: args },
    },
    { toolName: "Running tool", title: "Edited workspace files", args },
  ])("deduplicates a wrapped or label-only call: $toolName", (identity) => {
    expect(toolCallLines({ ...call, ...identity }).args).toEqual([["root", args.root]]);
  });

  it.each([
    { status: "running", output: null },
    { status: "running", output: undefined },
    { status: "running" },
    { status: "failed", output: "Match not found" },
    { status: "failed" },
    { failed: true },
    { status: "cancelled" },
    { output: "Match not found" },
    { output: "OK src/a.ts (0 replacements, L1-1, +0 -0, unchanged)" },
    { parsedDiff: null },
  ] as const)("retains arguments when no successful diff is displayed: %j", (state) => {
    expect(toolCallLines({ ...call, ...state }).args).toEqual(Object.entries(args));
  });

  it.each(["custom_replace", "mcp__github__ec_ws_replace", "ec_diff"])(
    "never suppresses arguments to %s",
    (toolName) => {
      expect(toolCallLines({ ...call, toolName }).args).toEqual(Object.entries(args));
    },
  );
});

describe("isJsonToolText", () => {
  it.each([
    ['{"screenshot":{"mimeType":"image/png"}}', true],
    ['[{"threadId":"thread-1"}]', true],
    ['{\n\n  "status": "completed"\n}', true],
    ['{\n  "count": 1\n}\n\n{\n  "count": 2\n}', true],
    ["false", true],
    ["null", true],
    ["42", true],
    ['"completed"', true],
    ['{"partial":', false],
    ['{"count":1}\n\nFinished.', false],
    ["No output.", false],
    ["", false],
  ] as const)("classifies %j as JSON: %s", (text, expected) => {
    expect(isJsonToolText(text)).toBe(expected);
  });
});

function toolItem(output: unknown): Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> {
  return {
    id: TurnItemId.make("images"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
    type: "dynamic_tool",
    toolName: "screenshots",
    input: {},
    output,
  };
}

describe("tool image output parsing", () => {
  it.each(["image-only", "summary", "json"] as const)(
    "keeps structured fields beside %s content",
    (shape) => {
      const content = [
        { type: "image", mimeType: "image/png" },
        ...(shape === "image-only"
          ? []
          : [{ type: "text", text: shape === "summary" ? "Sunny" : '{"temp":21}' }]),
      ];
      for (const structuredContent of [
        { temp: 21 },
        { type: "text", text: "Sunny", temp: 21 },
        { content: [{ type: "text", text: "Sunny" }], temp: 21 },
      ]) {
        const item = toolItem({ structuredContent, content });
        expect(turnItemOutputText(item)).toBe(JSON.stringify(structuredContent, null, 2));
        expect(turnItemOutputImages(item)).toHaveLength(1);
      }
      for (const structuredContent of [null, {}, [], ""]) {
        const item = toolItem({ structuredContent, content: [{ type: "text", text: "Sunny" }] });
        expect(turnItemOutputText(item)).toBe("Sunny");
      }
      expect(
        turnItemOutputText(
          toolItem({
            content: [{ type: "text", text: "File contents" }],
            structuredContent: { path: "read.ts", ready: true },
          }),
        ),
      ).toBe("File contents");
    },
  );
  it.each(["array", "content", "structured"] as const)(
    "keeps markers for images beyond the served positions in %s output",
    (shape) => {
      // Detail responses retain image metadata after the server strips image bytes.
      const image = { type: "image", mimeType: "image/png" };
      const blocks = Array.from({ length: 8 }, () => ({ ...image }));
      const wrap = (content: unknown[]) =>
        shape === "array"
          ? content
          : shape === "structured"
            ? { content, structuredContent: { temp: 21 } }
            : { content };
      const withinLimit = toolItem(wrap(blocks));
      expect(turnItemOutputText(withinLimit)).toBe(
        shape === "structured" ? '{\n  "temp": 21\n}' : null,
      );
      expect(turnItemOutputImages(withinLimit)).toHaveLength(8);

      const overflow = toolItem(
        wrap([
          ...blocks,
          { type: "text", text: "Two additional screenshots:" },
          { ...image, sizeBytes: 100 },
          { type: "image", source: { type: "base64", media_type: "image/jpeg" } },
        ]),
      );
      expect(turnItemOutputImages(overflow)).toHaveLength(8);
      expect(turnItemOutputText(overflow)).toBe(
        (shape === "structured" ? '{\n  "temp": 21\n}' : "Two additional screenshots:") +
          "\n[image]\n[image]",
      );
    },
  );
});

describe("tool text output formatting", () => {
  it.each([false, true])("shows expandable ACP output (serialized: %s)", (serialized) => {
    const content = [
      {
        type: "content",
        content: { type: "text", text: '{"status":"ok"}' },
      },
    ];
    const item = toolItem(serialized ? JSON.stringify(content) : content);
    expect(turnItemOutputText(item)).toBe('{\n  "status": "ok"\n}');
    expect(turnItemHasDetail(item)).toBe(true);
    expect(
      turnItemHasDetail(toolItem([{ type: "content", content: { type: "text", text: "" } }])),
    ).toBe(false);
    const wrappedEmpty: OrchestrationV2TurnItem = {
      ...toolItem(null),
      toolName: "Running call_mcp_tool",
      title: "Running call_mcp_tool",
      input: {
        ServerName: "eccode",
        ToolName: "ec_checklist",
        Arguments: null,
        toolSummary: "Read checklist",
      },
    };
    expect(turnItemHasDetail(wrappedEmpty)).toBe(false);
    expect(
      toolCallLines({
        toolName: "Running call_mcp_tool",
        args: { ServerName: "eccode", ToolName: "ec_ws_search", Arguments: { query: "mcp" } },
      }),
    ).toEqual({
      command: null,
      args: [["query", "mcp"]],
      argsText: null,
    });
  });
  it.each([
    '{"id":1234567890123456789,"name":"x"}',
    '{"id":1}\n{"id":-9007199254740993}',
    '{"id":9.007199254740993e15}',
    '{"id":1e309}',
  ])("keeps %j as returned when parsing would change a number", (text) => {
    expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(text);
  });

  it.each(['{"id":42,"note":"12345678901234567890"}', '{"ratio":0.1234567890123456789}'])(
    "still pretty-prints %j",
    (text) => {
      expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(
        JSON.stringify(JSON.parse(text), null, 2),
      );
    },
  );
});

describe("MCP app tool output", () => {
  it("shows the tool result, not the app wrapper", () => {
    const text = "Notice\nview\tcount\n/home\t42";
    const item = toolItem({
      ecMcpApp: {
        attachmentId: "app-html",
        server: "repro",
        tool: "aggregate_rum_events",
        resourceUri: "ui://repro/dataviz",
      },
      result: { content: [{ type: "text", text }] },
    });
    expect(turnItemOutputText(item)).toBe(text);
  });

  it("reads a result with metadata and marks images it cannot preview", () => {
    const item = toolItem({
      ecMcpApp: {
        attachmentId: "app-html",
        server: "repro",
        tool: "chart",
        resourceUri: "ui://repro/chart",
      },
      result: {
        content: [
          { type: "text", text: "chart" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
        _meta: { "ui/resourceUri": "ui://repro/chart" },
      },
    });
    expect(turnItemOutputText(item)).toBe("chart\n[image]");

    const bounded = toolItem({
      ecMcpApp: {
        attachmentId: "app-html",
        server: "repro",
        tool: "chart",
        resourceUri: "ui://repro/chart",
      },
      result: [
        { type: "text", text: "chart" },
        { type: "image", mimeType: "image/png" },
      ],
    });
    expect(turnItemOutputText(bounded)).toBe("chart\n[image]");
  });
});

describe("workspace card toolCallLines deduplication", () => {
  const search = {
    toolName: "mcp__eccode__ec_ws_search",
    status: "completed",
    output: "1/4 hits, offset=20, next_cursor=21\nsrc/a.ts\n  3:5| const a = 1;",
  } as const;

  it("drops arguments the search card shows and keeps the query", () => {
    expect(
      toolCallLines({
        ...search,
        args: { query: "const a", path: "./src/a.ts", cursor: "20", glob: "*.ts" },
      }).args,
    ).toEqual([
      ["query", "const a"],
      ["glob", "*.ts"],
    ]);
  });

  it("keeps a directory scope that differs from the single matched file", () => {
    expect(toolCallLines({ ...search, args: { query: "a", path: "src" } }).args).toEqual([
      ["query", "a"],
      ["path", "src"],
    ]);
  });

  it("keeps input cursors that match map and file-summary continuation cursors", () => {
    expect(
      toolCallLines({
        toolName: "ec_ws_map",
        status: "completed",
        output: "src (2 files, 1 dirs, depth 2, parent=src/a, next_cursor=4)\n  b.ts",
        args: { path: "src", depth: 2, cursor: "4" },
      }).args,
    ).toEqual([["cursor", "4"]]);
    expect(
      toolCallLines({
        ...search,
        output:
          "1/8 files, 16 hits (count, first line, path), offset=3, next_cursor=4\n4 L7 src/api.ts",
        args: { path: "src/api.ts", query: "api", cursor: "4", files_only: true },
      }).args,
    ).toEqual([
      ["query", "api"],
      ["cursor", "4"],
      ["files_only", "true"],
    ]);
  });

  it("drops map path and depth that repeat the header but keeps other options", () => {
    expect(
      toolCallLines({
        toolName: "ec_ws_map",
        status: "completed",
        output: "apps/web (2 files, 1 dirs, depth 2)\nsrc/\n  a.ts (10B)\nb.ts",
        args: { root: "C:\\Repo", path: "apps\\web\\", depth: 2, refresh: true },
      }).args,
    ).toEqual([
      ["root", "C:\\Repo"],
      ["refresh", "true"],
    ]);
  });

  it("drops a map root that the header repeats when no path was given", () => {
    expect(
      toolCallLines({
        toolName: "ec_ws_map",
        status: "completed",
        output: "C:/Repo (0 files, 0 dirs, depth 3)",
        args: { root: "c:\\repo\\", depth: 1 },
      }).args,
    ).toEqual([["depth", "1"]]);
  });

  it("drops a single symbols file and the diagnostics switch", () => {
    expect(
      toolCallLines({
        toolName: "ec_ws_symbols",
        status: "completed",
        output:
          "src/a.ts (1 symbols)\n3 def a: const a = 1\ndiagnostics (0/0)\nNo owning tsconfig.json or Cargo package found in scope.",
        args: { name: "a", path: "src/a.ts", diagnostics: true },
      }).args,
    ).toEqual([["name", "a"]]);
  });

  it.each([
    { status: "running" },
    { status: "failed" },
    { failed: true },
    { output: '{"error":"bad"}' },
    { parsedWorkspace: null },
  ] as const)("retains every argument when no card is shown: %j", (state) => {
    const args = { query: "a", path: "src/a.ts", cursor: "20" };
    expect(toolCallLines({ ...search, args, ...state }).args).toEqual(Object.entries(args));
  });

  it("does not treat a foreign server's search as a workspace card", () => {
    const args = { query: "a", path: "src/a.ts", cursor: "20" };
    expect(toolCallLines({ ...search, toolName: "mcp__github__ec_ws_search", args }).args).toEqual(
      Object.entries(args),
    );
  });
});

describe("web search output text", () => {
  it("shows a URL once when the title repeats it", () => {
    expect(
      turnItemOutputText({
        ...toolItem(null),
        type: "web_search",
        patterns: ["https://example.com"],
        results: [
          { title: "https://example.com", url: "https://example.com", snippet: "Example" },
          { title: "Docs", url: "https://example.com/docs" },
        ],
      }),
    ).toBe("https://example.com\nExample\n\nDocs\nhttps://example.com/docs");
  });

  it("compares a padded URL to its title and has no detail without visible content", () => {
    const item = {
      ...toolItem(null),
      type: "web_search",
      patterns: [" "],
      results: [{ title: "https://example.com", url: " https://example.com " }],
    } as const;
    expect(turnItemOutputText(item)).toBe("https://example.com");
    expect(turnItemHasDetail(item)).toBe(true);
    expect(turnItemHasDetail({ ...item, results: [{}] })).toBe(false);
    expect(turnItemOutputText({ ...item, results: [{}, { title: " " }] })).toBeNull();
  });
});

describe("native search arguments", () => {
  const grep = { toolName: "Grep", output: "Found 1 file\nsrc/a.ts" } as const;

  it("drops the pattern a completed Grep card shows and keeps the rest", () => {
    expect(
      toolCallLines({
        ...grep,
        args: { pattern: "a", path: "src", glob: "*.ts" },
        status: "completed",
      }).args,
    ).toEqual([
      ["path", "src"],
      ["glob", "*.ts"],
    ]);
  });

  it.each([{ status: "failed" }, { status: "running" }, { failed: true }] as const)(
    "keeps every Grep argument when %j",
    (state) => {
      const args = { pattern: "a", path: "src" };
      expect(toolCallLines({ ...grep, args, ...state }).args).toEqual(Object.entries(args));
    },
  );
});
