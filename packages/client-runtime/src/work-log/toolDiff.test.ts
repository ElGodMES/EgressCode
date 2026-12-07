import { ThreadId, TurnItemId } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolArgValue,
  isEcDiffToolCall,
  isEcDiffWorkEntry,
  isEcLessonReadWorkEntry,
  isEcWsReplaceToolCall,
  isEcWsReplaceWorkEntry,
  parseToolDiffOutput,
  tokenizeDiffCodeLine,
  type ToolDiffLine,
} from "./toolDiff.ts";
import { turnItemOutputText } from "./itemDetail.ts";

it("identifies lesson reads without treating a foreign wrapper as an EC tool", () => {
  expect(isEcLessonReadWorkEntry({ label: "Reading workspace lessons" })).toBe(true);
  expect(isEcLessonReadWorkEntry({ label: "Tool", toolTitle: "mcp__eccode__ec_lesson_read" })).toBe(
    true,
  );
  const wrapped = (ServerName: string) => ({
    label: "Read workspace lessons",
    toolTitle: "call_mcp_tool",
    toolData: { input: { ServerName, ToolName: "ec_lesson_read", Arguments: {} } },
  });
  expect(isEcLessonReadWorkEntry(wrapped("eccode"))).toBe(true);
  expect(isEcLessonReadWorkEntry(wrapped("example"))).toBe(false);
  expect(isEcLessonReadWorkEntry({ label: "Read file" })).toBe(false);
});

it("only identifies edits when the entry is a tool or has no item type", () => {
  expect(isEcWsReplaceWorkEntry({ label: "Edited workspace files" })).toBe(true);
  expect(isEcWsReplaceWorkEntry({ label: "Edited workspace files", itemType: "reasoning" })).toBe(
    false,
  );
  expect(
    isEcWsReplaceWorkEntry({ label: "Tool", toolTitle: "ec_ws_replace", itemType: "dynamic_tool" }),
  ).toBe(true);
});

describe("workspace replace tool identity", () => {
  it.each([
    "ec_ws_replace",
    "eccode.ec_ws_replace",
    "eccode-direct.ec_ws_replace",
    "mcp__eccode__ec_ws_replace",
    "mcp_eccode_ec_ws_replace",
  ])("recognizes %s", (toolName) => {
    expect(isEcWsReplaceToolCall({ toolName })).toBe(true);
  });

  it.each(["Edited workspace files", "Editing workspace files", "Edit workspace files"])(
    "uses %s for a generic tool name",
    (title) => {
      expect(isEcWsReplaceToolCall({ toolName: "Running tool", title })).toBe(true);
    },
  );

  it.each([
    ["eccode", true],
    ["github", false],
  ])("checks the MCP wrapper server %s", (ServerName, expected) => {
    expect(
      isEcWsReplaceToolCall({
        toolName: "call_mcp_tool",
        title: "Edited workspace files",
        args: { ServerName, ToolName: "ec_ws_replace", Arguments: {} },
      }),
    ).toBe(expected);
  });

  it.each(["mcp__github__ec_ws_replace", "ec_ws_read"])("does not recognize %s", (toolName) => {
    expect(isEcWsReplaceToolCall({ toolName, title: "Edited workspace files" })).toBe(false);
  });
});

describe("diff tool identity", () => {
  it.each([
    "ec_diff",
    "eccode.ec_diff",
    "eccode-direct.ec_diff",
    "mcp__eccode__ec_diff",
    "mcp_eccode_ec_diff",
  ])("recognizes %s", (toolName) => {
    expect(isEcDiffToolCall({ toolName })).toBe(true);
  });

  it("resolves generic names and wrapped tools without matching other servers", () => {
    const args = { ServerName: "eccode-direct", ToolName: "ec_diff", Arguments: "{}" };
    expect(isEcDiffToolCall({ toolName: "call_mcp_tool", args })).toBe(true);
    expect(isEcDiffToolCall({ toolName: "Running tool", title: "eccode.ec_diff" })).toBe(true);
    expect(isEcDiffToolCall({ toolName: "Tool call", title: "Diffed the workspace" })).toBe(true);
    expect(isEcDiffToolCall({ toolName: "mcp__github__ec_diff", title: "ec_diff" })).toBe(false);
    expect(
      isEcDiffToolCall({ toolName: "call_mcp_tool", args: { ...args, ServerName: "github" } }),
    ).toBe(false);
    expect(isEcDiffToolCall({ toolName: "ec_ws_read", title: "ec_diff" })).toBe(false);
  });

  it("recognizes a diff wrapped in a dynamic tool payload", () => {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    expect(
      isEcDiffWorkEntry({
        label: "Tool",
        structuredPayload: {
          id: TurnItemId.make("diff"),
          threadId: ThreadId.make("thread"),
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          type: "dynamic_tool",
          toolName: "call_mcp_tool",
          title: "call_mcp_tool",
          status: "completed",
          input: { ServerName: "eccode-direct", ToolName: "ec_diff" },
          output: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      }),
    ).toBe(true);
  });

  it("finds entries by tool data, label, title, or serialized MCP wrapper", () => {
    expect(isEcDiffWorkEntry({ label: "Diffed the workspace" })).toBe(true);
    expect(isEcDiffWorkEntry({ label: "Tool", toolTitle: "eccode-direct.ec_diff" })).toBe(true);
    expect(
      isEcDiffWorkEntry({ label: "Tool", toolData: { server: "eccode", tool: "ec_diff" } }),
    ).toBe(true);
    expect(
      isEcDiffWorkEntry({
        label: "Tool",
        toolTitle: "call_mcp_tool",
        detail: '{"ServerName":"eccode","ToolName":"ec_diff"}',
      }),
    ).toBe(true);
    expect(
      isEcDiffWorkEntry({
        label: "Diffed the workspace",
        toolData: { server: "github", tool: "ec_diff" },
      }),
    ).toBe(false);
  });
});

describe("classifyToolArgValue", () => {
  it.each([
    ["paths", '["src/a.ts", "src/b.ts"]', { kind: "path-list", items: ["src/a.ts", "src/b.ts"] }],
    ["files", '["a"]', { kind: "path-list", items: ["a"] }],
    ["paths", '["a",""]', { kind: "json-block" }],
    ["paths", "[]", { kind: "json-block" }],
    ["other", '  {"k": 2}', { kind: "json-block" }],
    ["other", "{oops", { kind: "text" }],
    ["offset", "0", { kind: "number" }],
    ["other", "200", { kind: "number" }],
    ["other", "-2.5", { kind: "number" }],
    ["cursor", "12:34", { kind: "number" }],
    ["other", "12:34", { kind: "text" }],
    ["staged", "true", { kind: "boolean" }],
    ["staged", "false", { kind: "boolean" }],
    ["baseRef", "null", { kind: "null" }],
    ["path", '""', { kind: "null" }],
    ["baseSha", "68f3b7ddedc608a4d15c7bae13a3051c1aa81950", { kind: "sha" }],
    ["commit", "1234567", { kind: "sha" }],
    ["other", "1234567", { kind: "number" }],
    ["other", "abc1234", { kind: "sha" }],
    ["baseRef", "HEAD~1", { kind: "ref" }],
    ["receiptId", "receipt-1", { kind: "ref" }],
    ["oldPath", "src/a.ts", { kind: "path" }],
    ["other", "/src/a.ts", { kind: "path" }],
    ["other", "C:\\src\\a.ts", { kind: "path" }],
    ["other", "\\\\host\\share", { kind: "path" }],
  ] as const)("classifies %s = %s", (key, value, expected) => {
    expect(classifyToolArgValue(key, value)).toEqual(
      expected.kind === "path-list" ? expected : { ...expected, text: value },
    );
  });
});

describe("parseToolDiffOutput", () => {
  it("keeps a paginated patch in hunk mode and preserves indentation", () => {
    const text = [
      "diff L31-36/70 (base=HEAD~1, receipt=abc, offset=30, truncated, output_truncated, line_truncated, invalid_utf8, next_cursor=36)",
      "-    old",
      "+    new",
      "     context",
      "+++count",
      "---flag",
      "\\ No newline at end of file",
    ].join("\r\n");
    const parsed = parseToolDiffOutput(text);
    expect(parsed?.header).toEqual({
      kind: "ec-diff",
      rangeLabel: "L31-36/70",
      emptyLabel: null,
      flags: [
        { key: "base", value: "HEAD~1", kind: "ref" },
        { key: "receipt", value: "abc", kind: "ref" },
        { key: "offset", value: "30", kind: "number" },
        ...["truncated", "output_truncated", "line_truncated", "invalid_utf8"].map((value) => ({
          key: null,
          value,
          kind: "warning",
        })),
        { key: "next_cursor", value: "36", kind: "number" },
      ],
    });
    expect(parsed?.lines).toMatchObject([
      { kind: "deletion", marker: "-", content: "    old" },
      { kind: "addition", marker: "+", content: "    new" },
      { kind: "context", marker: " ", content: "    context" },
      { kind: "addition", content: "++count" },
      { kind: "deletion", content: "--flag" },
      { kind: "meta-note", text: "\\ No newline at end of file" },
    ]);
    expect(parsed?.lines[0]?.id).toBe(text.indexOf("-    old") + ":deletion");
    expect(parseToolDiffOutput(text)).toEqual(parsed);
  });

  it("handles file boundaries, hunk ranges, and truncation notes", () => {
    const parsed = parseToolDiffOutput(
      [
        "diff L1-10/10 (working)",
        "diff --git a/a b/a",
        "index 1234567..abcdef0 100644",
        "--- a/a",
        "+++ b/a",
        "@@ -1 +1 @@ function f()",
        "-before",
        "+after",
        "--- a/b",
        "+++ b/b",
        "@@@ -1 -1 +1 @@@",
        "[truncated]",
        "[... delegated receipt patch truncated ...]",
      ].join("\n"),
    );
    expect(parsed?.lines).toMatchObject([
      { kind: "file-header" },
      { kind: "file-meta" },
      { kind: "file-meta" },
      { kind: "file-meta" },
      { kind: "hunk-header", range: "@@ -1 +1 @@", context: "function f()" },
      { kind: "deletion" },
      { kind: "addition" },
      { kind: "file-meta" },
      { kind: "file-meta" },
      { kind: "hunk-header", range: "@@@ -1 -1 +1 @@@", context: "" },
      { kind: "meta-note" },
      { kind: "meta-note" },
    ]);
  });

  it.each(["0 diff lines", "0/42 diff lines"])("keeps %s as an empty header", (emptyLabel) => {
    expect(parseToolDiffOutput(emptyLabel + " (not a git repository)")).toEqual({
      header: {
        kind: "ec-diff",
        rangeLabel: null,
        emptyLabel,
        flags: [{ key: null, value: "not a git repository", kind: "muted" }],
      },
      lines: [],
    });
  });

  it("parses normal, short and binary stat rows and the summary", () => {
    const parsed = parseToolDiffOutput(
      [
        "diff L1-4/4 (staged, stat)",
        " src/a.ts | 10 +++---",
        " src/b.ts | +4 -2",
        " img.png | Bin 0 -> 120 bytes",
        " 3 files changed, 4 insertions(+), 2 deletions(-)",
      ].join("\n"),
    );
    expect(parsed?.lines).toMatchObject([
      { kind: "stat-file", path: "src/a.ts", count: 10, plusPart: "+++", minusPart: "---" },
      { kind: "stat-file", path: "src/b.ts", plusPart: "+4", minusPart: "-2" },
      { kind: "stat-file", path: "img.png", detail: "Bin 0 -> 120 bytes" },
      {
        kind: "stat-summary",
        filesText: "3 files changed",
        insertionsText: "4 insertions(+)",
        deletionsText: "2 deletions(-)",
      },
    ]);
  });

  it("strips the replace preview separator without losing code indentation", () => {
    const parsed = parseToolDiffOutput(
      "OK src/a (copy).ts (1 replacement, L4-9, +3 -2)\n-   before\n  ... (8 lines omitted)\n+   after\n",
    );
    expect(parsed?.header).toEqual({
      kind: "ec-replace",
      path: "src/a (copy).ts",
      summaryLabel: "1 replacement",
      rangeLabel: "L4-9",
      additions: 3,
      deletions: 2,
      unchanged: false,
    });
    expect(parsed?.lines).toMatchObject([
      { kind: "deletion", content: "  before" },
      { kind: "meta-note", text: "  ... (8 lines omitted)" },
      { kind: "addition", content: "  after" },
    ]);
    expect(
      parseToolDiffOutput("OK a (0 replacements, L1-1, +0 -0, unchanged)")?.header,
    ).toMatchObject({ unchanged: true });
  });

  it.each([
    "diff --git a/a b/a\nBinary files a/a and b/a differ",
    "diff --git a/a b/a\n--- a/a\n+++ b/a",
    "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new",
    "--- a/a\n+++ b/a\n@@@ -1 -1 +1 @@@\n+new",
  ])("recognizes a standalone unified diff: %s", (text) => {
    expect(parseToolDiffOutput(text)?.header).toBeNull();
  });

  it.each([
    "Plain prose",
    "- first\n+ second",
    '{"diff":"--- file"}',
    "Invalid git baseRef: main",
    "git diff failed: unable to resolve revision",
    "diff --git a/a b/a",
    "--- a\n+++ b",
    "@@ -1 +1 @@\n+ lone hunk",
  ])("does not infer a diff from %s", (text) => {
    expect(parseToolDiffOutput(text, { toolName: "ec_diff" })).toBeNull();
  });
});

describe("parseToolDiffOutput with a provider-truncated start", () => {
  // Antigravity keeps the last 8,000 characters of long tool text behind this marker.
  const acpTail = (text: string) => "[Earlier output truncated]\n\n" + text.slice(-8_000);
  const wrapped = (Arguments: Record<string, unknown>) => ({
    toolName: "call_mcp_tool",
    args: { ServerName: "eccode", ToolName: "ec_diff", Arguments },
  });
  const statRows = Array.from(
    { length: 120 },
    (_, index) =>
      " .../fixtures/screenshots/very-long-binary-asset-name-" +
      String(index).padStart(3, "0") +
      ".png | Bin 0 -> " +
      (1_000 + index) +
      " bytes",
  );
  const statOutput = [
    "diff L1-121/121 (working, base=HEAD~1, stat)",
    ...statRows,
    " 120 files changed, 0 insertions(+), 0 deletions(-)",
  ].join("\n");
  const statTail = acpTail(statOutput);
  const statArgs = { root: "C:\\repo", paths: ["apps"], baseRef: "HEAD~1", statOnly: true };
  const statFlag = { key: null, value: "stat", kind: "muted" };
  const truncatedHeader = (stat: boolean) => ({
    kind: "ec-diff",
    rangeLabel: null,
    emptyLabel: null,
    earlierOutputTruncated: true,
    flags: stat ? [statFlag] : [],
  });

  it("labels a cut stat, keeps the partial first row raw, and parses only whole rows", () => {
    const tail = statTail.slice("[Earlier output truncated]\n\n".length);
    const partial = tail.slice(0, tail.indexOf("\n"));
    expect(statRows).not.toContain(partial);
    const parsed = parseToolDiffOutput(statTail, wrapped(statArgs));
    expect(parsed?.header).toEqual(truncatedHeader(true));
    expect(parsed?.lines[0]).toMatchObject({ kind: "meta-note", text: partial });
    const files = parsed?.lines.filter((line) => line.kind === "stat-file") ?? [];
    const whole = tail.split("\n").slice(1, -1);
    expect(files.map((line) => line.kind === "stat-file" && " " + line.path)).toEqual(
      whole.map((row) => row.slice(0, row.lastIndexOf("|")).trimEnd()),
    );
    expect(files[0]).toMatchObject({ detail: expect.stringMatching(/^Bin 0 -> \d+ bytes$/) });
    expect(parsed?.lines.at(-1)).toMatchObject({
      kind: "stat-summary",
      filesText: "120 files changed",
    });
    expect(parsed?.lines).toHaveLength(tail.split("\n").length);
  });

  it("infers a cut stat from its surviving summary when arguments are missing", () => {
    expect(parseToolDiffOutput(statTail, { toolName: "mcp_eccode_ec_diff" })?.header).toEqual(
      truncatedHeader(true),
    );
  });

  it.each([
    ["a final [truncated] note", acpTail(statOutput + "\n[truncated]")],
    [
      "a paginated page without its summary",
      acpTail(statOutput.slice(0, statOutput.lastIndexOf("\n"))),
    ],
  ])("infers a cut stat behind %s when arguments are missing", (_label, tail) => {
    const parsed = parseToolDiffOutput(tail, { toolName: "mcp_eccode_ec_diff" });
    expect(parsed?.header).toEqual(truncatedHeader(true));
    expect(parsed?.lines.filter((line) => line.kind === "stat-file").length).toBeGreaterThan(50);
  });

  it("reads statOnly from stringified wrapper arguments", () => {
    const args = JSON.stringify({ ServerName: "eccode", ToolName: "ec_diff", Arguments: statArgs });
    expect(parseToolDiffOutput(statTail, { toolName: "call_mcp_tool", args })?.header).toEqual(
      truncatedHeader(true),
    );
    const patchArgsText = JSON.stringify({ statOnly: false });
    expect(parseToolDiffOutput(statTail, { toolName: "ec_diff", args: patchArgsText })).toBeNull();
  });

  const patchRows = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) =>
      index % 3 === 0
        ? "-  const " + prefix + index + " = old(" + index + ");"
        : index % 3 === 1
          ? "+  const " + prefix + index + " = next(" + index + ");"
          : "   keep(" + index + ");",
    );
  const patchOutput = [
    "diff L1-420/420 (working, base=HEAD~1)",
    "diff --git a/src/big.ts b/src/big.ts",
    "index 1234567..abcdef0 100644",
    "--- a/src/big.ts",
    "+++ b/src/big.ts",
    "@@ -1,400 +1,400 @@ export function big()",
    ...patchRows("value", 400),
    "diff --git a/src/small.ts b/src/small.ts",
    "--- a/src/small.ts",
    "+++ b/src/small.ts",
    "@@ -3,2 +3,2 @@",
    "-small(1);",
    "+small(2);",
    "\\ No newline at end of file",
  ].join("\r\n");
  const patchTail = acpTail(patchOutput);
  const patchArgs = { root: "C:\\repo", paths: ["src"], baseRef: "HEAD~1", statOnly: false };

  it("restores a cut patch that begins mid-hunk without inventing its file header", () => {
    const tail = patchTail.slice("[Earlier output truncated]\n\n".length);
    const partial = tail.slice(0, tail.indexOf("\n")).replace(/\r$/, "");
    const parsed = parseToolDiffOutput(patchTail, wrapped(patchArgs));
    expect(parsed?.header).toEqual(truncatedHeader(false));
    expect(parsed?.lines[0]).toMatchObject({ kind: "meta-note", text: partial });
    expect(parsed?.lines.slice(1, 4).map((line) => line.kind)).toEqual(
      expect.arrayContaining(["addition", "deletion", "context"]),
    );
    expect(parsed?.lines.filter((line) => line.kind === "file-header")).toEqual([
      expect.objectContaining({ text: "diff --git a/src/small.ts b/src/small.ts" }),
    ]);
    expect(parsed?.lines.at(-1)).toMatchObject({ kind: "meta-note" });
    expect(parsed?.lines).toHaveLength(tail.split("\n").length);
    const firstCode = parsed?.lines[1];
    expect(firstCode?.id).toBe(patchTail.indexOf("\n", 28) + 1 + ":" + firstCode?.kind);
  });

  it.each([
    ["no tool identity", patchTail, undefined],
    ["another tool", patchTail, { toolName: "ec_ws_read", args: patchArgs }],
    [
      "a foreign MCP server",
      patchTail,
      {
        ...wrapped(patchArgs),
        args: { ServerName: "github", ToolName: "ec_diff", Arguments: patchArgs },
      },
    ],
    [
      "cut prose",
      "[Earlier output truncated]\n\nerror: something\nfailed badly\n",
      { toolName: "ec_diff" },
    ],
    ["a stat request with patch rows", patchTail, wrapped(statArgs)],
    ["a patch request with stat rows", statTail, wrapped(patchArgs)],
    ["only a partial row", "[Earlier output truncated]\n\n+partial", { toolName: "ec_diff" }],
    [
      "a cut JSON tail of another tool",
      acpTail(JSON.stringify([{ type: "text", text: patchOutput }])),
      { toolName: "ec_ws_read" },
    ],
    [
      "a cut JSON tail that reports an error",
      acpTail(
        JSON.stringify([
          {
            type: "text",
            text: JSON.stringify({ content: [{ type: "text", text: patchOutput }], isError: true }),
          },
        ]),
      ),
      wrapped(patchArgs),
    ],
    [
      "a cut JSON tail that ends inside an object",
      acpTail(JSON.stringify([{ type: "text", text: patchOutput, extra: 1 }])),
      wrapped(patchArgs),
    ],
  ] as const)("keeps the raw view for %s", (_label, text, options) => {
    expect(parseToolDiffOutput(text, options)).toBeNull();
  });

  // Antigravity cuts the serialized content blocks, so the client sees a JSON-escaped tail.
  const now = DateTime.makeUnsafe("2026-12-07T00:00:00.000Z");
  const deliveredText = (output: string) =>
    turnItemOutputText({
      id: TurnItemId.make("diff"),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      type: "dynamic_tool",
      toolName: "call_mcp_tool",
      title: null,
      status: "completed",
      input: {},
      output,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    }) ?? "";
  const withoutIds = (lines: ReadonlyArray<ToolDiffLine>) =>
    lines.map(({ id: _id, ...line }) => line);
  const expectWholeRowsRestored = (
    text: string,
    full: string,
    options: Parameters<typeof parseToolDiffOutput>[1],
    stat: boolean,
  ) => {
    const parsed = parseToolDiffOutput(text, options);
    expect(parsed?.header).toEqual(truncatedHeader(stat));
    expect(parsed?.lines[0]?.kind).toBe("meta-note");
    const whole = parsed?.lines.slice(1) ?? [];
    expect(whole.length).toBeGreaterThan(20);
    const original = parseToolDiffOutput(full, options)?.lines ?? [];
    expect(withoutIds(whole)).toEqual(withoutIds(original.slice(-whole.length)));
    return whole;
  };
  const envelopes = [
    ["a text block", (text: string) => JSON.stringify([{ type: "text", text }])],
    [
      "a content block",
      (text: string) => JSON.stringify([{ type: "content", content: { type: "text", text } }]),
    ],
    [
      "an MCP result inside a text block",
      (text: string) =>
        JSON.stringify([
          {
            type: "text",
            text: JSON.stringify({ content: [{ type: "text", text }], isError: false }),
          },
        ]),
    ],
  ] as const;

  describe.each(envelopes)("inside %s", (_name, envelope) => {
    it.each([
      ["stat", statOutput, wrapped(statArgs), true],
      ["stat without statOnly", statOutput, { toolName: "mcp_eccode_ec_diff" }, true],
      ["patch", patchOutput, wrapped(patchArgs), false],
      ["patch without statOnly", patchOutput, wrapped({ root: "C:\\repo" }), false],
    ] as const)("restores a cut %s", (_label, full, options, stat) => {
      const text = deliveredText(acpTail(envelope(full)));
      expect(text.startsWith("[Earlier output truncated]\n\n")).toBe(true);
      expectWholeRowsRestored(text, full, options, stat);
    });
  });

  describe("when the cut lands inside an escape", () => {
    // Source rows hold a literal backslash-n and quotes, which JSON escapes as \\n and \".
    const escapeRows = Array.from({ length: 1_000 }, (_, index) =>
      index % 2 === 0 ? '-  log("old\\n' + index + '");' : '+  log("new\\n' + index + '");',
    );
    const full = ["diff L1-1002/1002 (working)", "@@ -1,500 +1,500 @@", ...escapeRows].join("\n");
    // The tail after a cut at `at`, still JSON-escaped, closing its text block.
    const tailFrom = (at: number) =>
      JSON.stringify([{ type: "text", text: full.slice(at) }]).slice(
        '[{"type":"text","text":"'.length,
      );
    const near = full.length - 6_000;
    const literalBackslash = full.indexOf("\\n", near);
    const newline = full.indexOf("\n", near);
    const quote = full.indexOf('"', near);

    it.each([
      // A lone backslash before `n` must not become a newline that splits the partial row.
      ["a literal backslash", "\\" + tailFrom(literalBackslash + 1), literalBackslash],
      ["a newline escape", "n" + tailFrom(newline + 1), newline],
      ["an escaped quote", '"' + tailFrom(quote + 1), quote],
    ] as const)("keeps the partial row whole after %s", (_label, fragment, at) => {
      const text = deliveredText("[Earlier output truncated]\n\n" + fragment);
      const whole = expectWholeRowsRestored(text, full, { toolName: "ec_diff" }, false);
      expect(whole).toHaveLength(full.slice(at + 1).split("\n").length - 1);
    });
  });
});

describe("tokenizeDiffCodeLine", () => {
  it("preserves text and offsets while distinguishing code categories", () => {
    const code =
      '  const my2: Readable = ["a\\"b", 0xff, 0b10, 0o7, 1.2e-3ms, .5rem, 3n, 20%] // end';
    const tokens = tokenizeDiffCodeLine(code);
    expect(tokens.map((token) => token.text).join("")).toBe(code);
    for (const token of tokens) {
      expect(code.slice(token.offset, token.offset + token.text.length)).toBe(token.text);
    }
    expect(
      tokens.filter(({ kind }) => kind !== "plain").map(({ kind, text }) => [kind, text]),
    ).toEqual([
      ["keyword", "const"],
      ["punctuation", ":"],
      ["type", "Readable"],
      ["punctuation", "="],
      ["punctuation", "["],
      ["string", '"a\\"b"'],
      ["punctuation", ","],
      ["number", "0xff"],
      ["punctuation", ","],
      ["number", "0b10"],
      ["punctuation", ","],
      ["number", "0o7"],
      ["punctuation", ","],
      ["number", "1.2e-3ms"],
      ["punctuation", ","],
      ["number", ".5rem"],
      ["punctuation", ","],
      ["number", "3n"],
      ["punctuation", ","],
      ["number", "20%"],
      ["punctuation", "]"],
      ["comment", "// end"],
    ]);
  });

  it.each([
    ["#!/usr/bin/env python", "comment", "#!/usr/bin/env python"],
    ["  # comment", "comment", "# comment"],
    ["  #", "comment", "#"],
    ["x /* open", "comment", "/* open"],
    ["x /* closed */ y", "comment", "/* closed */"],
    ["x 'unfinished", "string", "'unfinished"],
    ["x " + String.fromCharCode(96) + "template", "string", String.fromCharCode(96) + "template"],
  ])("handles comments and truncated strings in %s", (code, kind, text) => {
    expect(tokenizeDiffCodeLine(code)).toContainEqual({ kind, text, offset: code.indexOf(text) });
  });

  it("does not highlight CSS hash values or identifier digits and coalesces plain text", () => {
    expect(tokenizeDiffCodeLine("#fff #id name123")).toEqual([
      { kind: "plain", text: "#fff #id name123", offset: 0 },
    ]);
    expect(tokenizeDiffCodeLine("x# bad")).toEqual([{ kind: "plain", text: "x# bad", offset: 0 }]);
  });

  it("groups multi-character operators and classifies common literal words", () => {
    const code =
      "=> === !== == != <= >= && || ?? ?. :: -> ... true false null undefined None True False string";
    expect(
      tokenizeDiffCodeLine(code)
        .filter(({ kind }) => kind !== "plain")
        .map(({ kind }) => kind),
    ).toEqual([
      ...Array.from({ length: 14 }, () => "punctuation"),
      ...Array.from({ length: 7 }, () => "keyword"),
      "type",
    ]);
  });

  it("returns long lines whole and leaves empty input empty", () => {
    const long = "const x = ".padEnd(1_001, "a");
    expect(tokenizeDiffCodeLine(long)).toEqual([{ kind: "plain", text: long, offset: 0 }]);
    expect(tokenizeDiffCodeLine("")).toEqual([]);
  });
});
