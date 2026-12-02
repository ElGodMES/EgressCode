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
