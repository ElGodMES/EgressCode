import { describe, expect, it } from "vite-plus/test";
import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";

import {
  ecWorkspaceToolId,
  fileSearchWorkspaceCard,
  isEcWorkspaceWorkEntry,
  isToolWorkspaceCardWorkEntry,
  parseToolWorkspaceOutput,
  parseToolWorkspaceResult,
  webSearchWorkspaceCard,
  workspaceCardArgKeys,
  type ToolWorkspaceRow,
} from "./toolWorkspace.ts";

const rowsOf = (rows: ReadonlyArray<ToolWorkspaceRow>) => rows.map(({ id: _id, ...row }) => row);

describe("ecWorkspaceToolId", () => {
  it.each([
    [{ toolName: "ec_ws_search" }, "ec_ws_search"],
    [{ toolName: "eccode.ec_ws_map" }, "ec_ws_map"],
    [{ toolName: "mcp__eccode__ec_ws_symbols" }, "ec_ws_symbols"],
    [{ toolName: "eccode-direct.ec_ws_recent" }, "ec_ws_recent"],
    [{ toolName: "Running tool", title: "Searched workspace symbols" }, "ec_ws_symbols"],
    [{ toolName: "Tool", title: "Listed recent workspace files" }, "ec_ws_recent"],
    [
      {
        toolName: "call_mcp_tool",
        args: { ServerName: "eccode", ToolName: "ec_ws_search", Arguments: { query: "a" } },
      },
      "ec_ws_search",
    ],
    [{ toolName: "mcp__github__ec_ws_search" }, null],
    [
      {
        toolName: "call_mcp_tool",
        args: { ServerName: "github", ToolName: "ec_ws_search", Arguments: {} },
      },
      null,
    ],
    [{ toolName: "ec_ws_read" }, null],
    [{ toolName: "ec_lesson_search" }, null],
    [{ toolName: "Grep" }, null],
  ] as const)("resolves %j to %s", (identity, expected) => {
    expect(ecWorkspaceToolId(identity)).toBe(expected);
  });

  it("matches projected work entries but not other item types", () => {
    const entry = { label: "Mapped the workspace" };
    expect(isEcWorkspaceWorkEntry(entry)).toBe(true);
    expect(isEcWorkspaceWorkEntry({ ...entry, itemType: "dynamic_tool" })).toBe(true);
    expect(isEcWorkspaceWorkEntry({ ...entry, itemType: "file_search" })).toBe(false);
    expect(isEcWorkspaceWorkEntry({ ...entry, label: "Read workspace files" })).toBe(false);
  });
});

describe("parseToolWorkspaceResult", () => {
  const output = "1/1 hits\nsrc/a.ts\n  3:1| const a = 1;";

  it.each([
    ["running", false],
    ["failed", false],
    ["cancelled", false],
    ["interrupted", false],
    ["completed", true],
  ] as const)("renders parseable %s output as a card: %s", (status, card) => {
    expect(parseToolWorkspaceResult({ toolName: "ec_ws_search", output, status }) !== null).toBe(
      card,
    );
  });

  it("keeps parseable output raw when the result reports an error", () => {
    expect(
      parseToolWorkspaceResult({
        toolName: "ec_ws_search",
        output,
        status: "completed",
        failed: true,
      }),
    ).toBeNull();
    expect(parseToolWorkspaceResult({ toolName: "ec_ws_search", output })).not.toBeNull();
    expect(parseToolWorkspaceResult({ toolName: "ec_ws_search", output: null })).toBeNull();
  });
});

describe("parseToolWorkspaceOutput", () => {
  it("parses search hits, context, scopes, and trailing notes", () => {
    const parsed = parseToolWorkspaceOutput(
      [
        "2/7 hits, offset=20, truncated, count incomplete, next_cursor=22",
        "src/a.ts",
        "  [function load L1-L9]",
        "  2- const before = 1;",
        "  3:5| const hit = 2;",
        "  4:1|",
        "src/b (copy).ts",
        "  9:2| other",
        "",
        "[inspector_budget: 18/25 calls, 180/3000 lines - wrap up exploration and synthesize your evidence brief soon]",
        "… output truncated for transport",
      ].join("\r\n"),
      { toolName: "ec_ws_search" },
    );
    expect(parsed?.kind).toBe("ec-search");
    expect(parsed?.header).toEqual({
      label: "2/7 hits",
      labelKind: "count",
      flags: [
        { key: "offset", value: "20", kind: "number" },
        { key: null, value: "truncated", kind: "warning" },
        { key: null, value: "count incomplete", kind: "muted" },
        { key: "next_cursor", value: "22", kind: "number" },
      ],
    });
    expect(rowsOf(parsed?.rows ?? [])).toEqual([
      { kind: "file", path: "src/a.ts" },
      { kind: "scope", text: "function load L1-L9" },
      { kind: "context", line: 2, text: "const before = 1;" },
      { kind: "hit", line: 3, column: 5, text: "const hit = 2;" },
      { kind: "hit", line: 4, column: 1, text: "" },
      { kind: "file", path: "src/b (copy).ts" },
      { kind: "hit", line: 9, column: 2, text: "other" },
      {
        kind: "note",
        text: "[inspector_budget: 18/25 calls, 180/3000 lines - wrap up exploration and synthesize your evidence brief soon]",
        tone: "warning",
      },
      { kind: "note", text: "… output truncated for transport", tone: "warning" },
    ]);
    expect(new Set(parsed?.rows.map((row) => row.id)).size).toBe(parsed?.rows.length);
  });

  it("keeps an empty search as a header-only card", () => {
    expect(parseToolWorkspaceOutput("0/0 hits", { toolName: "ec_ws_search" })).toMatchObject({
      header: { label: "0/0 hits", flags: [] },
      rows: [],
    });
  });

  it("parses grouped file matches with counts, locations, and continuation", () => {
    const parsed = parseToolWorkspaceOutput(
      [
        "2/8 files, 16 hits (count, first line, path), offset=2, truncated, count incomplete, next_cursor=4",
        "4 L7 src/api, v2.ts",
        "1 L12 7 L9 api.ts",
      ].join("\n"),
      { toolName: "ec_ws_search" },
    );
    expect(parsed?.header).toEqual({
      label: "2/8 files",
      labelKind: "count",
      flags: [
        { key: null, value: "16 hits (count, first line, path)", kind: "muted" },
        { key: "offset", value: "2", kind: "number" },
        { key: null, value: "truncated", kind: "warning" },
        { key: null, value: "count incomplete", kind: "muted" },
        { key: "next_cursor", value: "4", kind: "number" },
      ],
    });
    expect(rowsOf(parsed?.rows ?? [])).toEqual([
      { kind: "file", path: "src/api, v2.ts", detail: "4 hits, L7" },
      { kind: "file", path: "7 L9 api.ts", detail: "1 hit, L12" },
    ]);
  });

  it("keeps glob-only paths literal and parses empty file summaries", () => {
    const parsed = parseToolWorkspaceOutput("2/2 files\n7 L9 api.ts\n  another, file.ts", {
      toolName: "ec_ws_search",
    });
    expect(rowsOf(parsed?.rows ?? [])).toEqual([
      { kind: "file", path: "7 L9 api.ts" },
      { kind: "file", path: "  another, file.ts" },
    ]);
    expect(
      parseToolWorkspaceOutput("0/0 files, 0 hits (count, first line, path)", {
        toolName: "ec_ws_search",
      }),
    ).toMatchObject({ header: { label: "0/0 files" }, rows: [] });
  });

  it("parses map overview and continuation flags without splitting the parent path", () => {
    const parsed = parseToolWorkspaceOutput(
      "src (9 files, 5 dirs, depth 2, walk truncated, overview: narrow with path or set depth, parent=src/a, b (old), next_cursor=18)\n  api.ts (10B)",
      { toolName: "ec_ws_map" },
    );
    expect(parsed?.header?.flags).toEqual([
      { key: null, value: "9 files", kind: "muted" },
      { key: null, value: "5 dirs", kind: "muted" },
      { key: null, value: "depth 2", kind: "muted" },
      { key: null, value: "walk truncated", kind: "warning" },
      { key: null, value: "overview: narrow with path or set depth", kind: "muted" },
      { key: "parent", value: "src/a, b (old)", kind: "muted" },
      { key: "next_cursor", value: "18", kind: "number" },
    ]);
    expect(rowsOf(parsed?.rows ?? [])).toEqual([
      { kind: "tree", depth: 1, name: "api.ts", directory: false, size: "10B" },
    ]);
  });

  it.each([
    ["\n\nroots", ", next_cursor=18", [{ kind: "section", text: "roots" }]],
    [
      "\nroots\n* main  C:/Repo",
      "",
      [
        { kind: "section", text: "roots" },
        { kind: "root", selected: true, label: "main", path: "C:/Repo" },
      ],
    ],
    [
      "\n- docs site  C:/Docs, old",
      "",
      [{ kind: "root", selected: false, label: "docs site", path: "C:/Docs, old" }],
    ],
  ] as const)("parses a page split across the map roots section (%j)", (body, flag, rows) => {
    const parsed = parseToolWorkspaceOutput(`src (9 files, 5 dirs, depth 2${flag})${body}`, {
      toolName: "ec_ws_map",
    });
    expect(rowsOf(parsed?.rows ?? [])).toEqual(rows);
  });

  it("parses a map tree with sizes and the roots section", () => {
    const parsed = parseToolWorkspaceOutput(
      [
        "apps/web (2 files, 2 dirs, depth 3, truncated)",
        "src/",
        "  chat/",
        "    Row.tsx (1204B)",
        "README (draft).md",
        "",
        "roots",
        "* main  C:/Repo",
        "- docs site  C:/Docs",
      ].join("\n"),
      { toolName: "ec_ws_map" },
    );
    expect(parsed?.header).toEqual({
      label: "apps/web",
      labelKind: "path",
      flags: [
        { key: null, value: "2 files", kind: "muted" },
        { key: null, value: "2 dirs", kind: "muted" },
        { key: null, value: "depth 3", kind: "muted" },
        { key: null, value: "truncated", kind: "warning" },
      ],
    });
    expect(rowsOf(parsed?.rows ?? [])).toEqual([
      { kind: "tree", depth: 0, name: "src", directory: true },
      { kind: "tree", depth: 1, name: "chat", directory: true },
      { kind: "tree", depth: 2, name: "Row.tsx", directory: false, size: "1204B" },
      { kind: "tree", depth: 0, name: "README (draft).md", directory: false },
      { kind: "section", text: "roots" },
      { kind: "root", selected: true, label: "main", path: "C:/Repo" },
      { kind: "root", selected: false, label: "docs site", path: "C:/Docs" },
    ]);
  });

  it("parses symbol groups, the summary, and diagnostics with statuses", () => {
    const parsed = parseToolWorkspaceOutput(
      [
        "src/a (old).ts (2/5 symbols, truncated)",
        "3 def load: function load()",
        "8 import Effect from effect",
        "2/5 symbols, truncated, count incomplete",
        "diagnostics (1/2, truncated)",
        "src/a.ts:3:7| [TS2322/error] Type 'string' is not assignable.",
        "apps/web: tsc timed out.",
      ].join("\n"),
      { toolName: "ec_ws_symbols" },
    );
    expect(parsed?.header).toEqual({
      label: "2/5 symbols",
      labelKind: "count",
      flags: [
        { key: null, value: "truncated", kind: "warning" },
        { key: null, value: "count incomplete", kind: "muted" },
      ],
    });
    expect(rowsOf(parsed?.rows ?? [])).toEqual([
      { kind: "file", path: "src/a (old).ts", detail: "2/5 symbols, truncated" },
      { kind: "symbol", line: 3, symbolKind: "def", text: "load: function load()" },
      { kind: "symbol", line: 8, symbolKind: "import", text: "Effect from effect" },
      { kind: "section", text: "diagnostics (1/2, truncated)" },
      {
        kind: "diagnostic",
        path: "src/a.ts",
        line: 3,
        column: 7,
        code: "TS2322",
        severity: "error",
        message: "Type 'string' is not assignable.",
      },
      { kind: "note", text: "apps/web: tsc timed out.", tone: "muted" },
    ]);
  });

  it("parses empty symbols", () => {
    expect(
      parseToolWorkspaceOutput("0 symbols, count incomplete", { toolName: "ec_ws_symbols" }),
    ).toMatchObject({
      header: { label: "0 symbols", flags: [{ key: null, value: "count incomplete" }] },
      rows: [],
    });
  });

  it("parses recent files and the non-repository state", () => {
    expect(
      rowsOf(
        parseToolWorkspaceOutput(
          "2/9 recent files, truncated\n2026-12-01T10:00:00Z  src/a.ts\n2026-11-30T09:00:00Z  docs/my notes.md",
          { toolName: "ec_ws_recent" },
        )?.rows ?? [],
      ),
    ).toEqual([
      { kind: "recent", timestamp: "2026-12-01T10:00:00Z", path: "src/a.ts" },
      { kind: "recent", timestamp: "2026-11-30T09:00:00Z", path: "docs/my notes.md" },
    ]);
    expect(
      parseToolWorkspaceOutput("0 recent files (not a git repository)", {
        toolName: "ec_ws_recent",
      })?.header,
    ).toEqual({
      label: "0 recent files",
      labelKind: "count",
      flags: [{ key: null, value: "not a git repository", kind: "muted" }],
    });
  });

  it.each([
    ["ec_ws_search", '{"error":"capability_denied"}'],
    ["ec_ws_search", "Search failed: invalid regex"],
    ["ec_ws_search", "1/1 hits\n  3:1| orphan line before any file"],
    ["ec_ws_search", "1/1 hits\nsrc/a.ts\n  not a hit row"],
    ["ec_ws_map", "Path not found: src"],
    ["ec_ws_map", "src (1 files, 0 dirs, depth 1)\n a.ts"],
    ["ec_ws_symbols", "src/a.ts (1 symbols)\nnot a symbol row"],
    ["ec_ws_symbols", "3 def orphan"],
    ["ec_ws_recent", "1 recent files\nsrc/a.ts"],
    ["ec_lesson_search", "1/1 hits\nsrc/a.ts\n  3:1| a"],
    ["mcp__github__ec_ws_search", "1/1 hits\nsrc/a.ts\n  3:1| a"],
  ] as const)("keeps raw output for %s %j", (toolName, text) => {
    expect(parseToolWorkspaceOutput(text, { toolName })).toBeNull();
  });

  it("parses large outputs and leaves oversized ones raw", () => {
    const lines = ["5000/5000 hits", "src/a.ts"];
    for (let line = 1; line <= 5000; line += 1) lines.push(`  ${line}:1| ${"x".repeat(40)}`);
    const text = lines.join("\n");
    expect(parseToolWorkspaceOutput(text, { toolName: "ec_ws_search" })?.rows).toHaveLength(5001);
    expect(
      parseToolWorkspaceOutput(text + "\n" + "  1:1| x".repeat(30_000), {
        toolName: "ec_ws_search",
      }),
    ).toBeNull();
  });
});

const base = {
  id: TurnItemId.make("search"),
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
} as const;

type FileSearch = Extract<OrchestrationV2TurnItem, { type: "file_search" }>;
type WebSearch = Extract<OrchestrationV2TurnItem, { type: "web_search" }>;

describe("provider search cards", () => {
  it("drops file results that only repeat the query and duplicate rows", () => {
    const item: FileSearch = {
      ...base,
      type: "file_search",
      pattern: "*.ts",
      results: [
        { fileName: "*.ts" },
        { fileName: "src/a.ts", line: 3, column: 2, preview: "const a = 1;" },
        { fileName: "src/a.ts", line: 3, column: 2, preview: "const a = 1;" },
        { fileName: "src/b.ts" },
      ],
    };
    const card = fileSearchWorkspaceCard(item);
    expect(card?.header).toEqual({ label: "*.ts", labelKind: "query", flags: [] });
    expect(rowsOf(card?.rows ?? [])).toEqual([
      { kind: "result", path: "src/a.ts", location: "3:2", preview: "const a = 1;" },
      { kind: "result", path: "src/b.ts" },
    ]);
    expect(fileSearchWorkspaceCard({ ...item, pattern: undefined, results: [] })).toBeNull();
  });

  it("shows an ACP search path once when its only result repeats it with a preview", () => {
    const card = fileSearchWorkspaceCard({
      ...base,
      type: "file_search",
      pattern: "apps/web",
      results: [{ fileName: "apps/web", preview: "Searched 12 files" }],
    });
    expect(card?.header).toBeNull();
    expect(rowsOf(card?.rows ?? [])).toEqual([
      { kind: "result", path: "apps/web", preview: "Searched 12 files" },
    ]);
  });

  it("formats an ACP preview made of grep matches as file and hit rows", () => {
    const card = fileSearchWorkspaceCard({
      ...base,
      type: "file_search",
      pattern: "loadThread",
      results: [
        {
          fileName: "loadThread",
          preview: "src/a.ts:3:const a = loadThread();\nsrc/a.ts:9:  loadThread()\nsrc/b.ts:1:x",
        },
      ],
    });
    expect(card?.header).toEqual({ label: "loadThread", labelKind: "query", flags: [] });
    expect(rowsOf(card?.rows ?? [])).toEqual([
      { kind: "file", path: "src/a.ts" },
      { kind: "hit", line: 3, text: "const a = loadThread();" },
      { kind: "hit", line: 9, text: "  loadThread()" },
      { kind: "file", path: "src/b.ts" },
      { kind: "hit", line: 1, text: "x" },
    ]);
  });

  it("shows each web URL once and hides a fetch URL that the only result repeats", () => {
    const fetched: WebSearch = {
      ...base,
      type: "web_search",
      patterns: ["https://example.com"],
      results: [{ title: "https://example.com", url: "https://example.com" }],
    };
    const fetchCard = webSearchWorkspaceCard(fetched);
    expect(fetchCard?.header).toBeNull();
    expect(rowsOf(fetchCard?.rows ?? [])).toEqual([{ kind: "link", url: "https://example.com" }]);

    const searched = webSearchWorkspaceCard({
      ...fetched,
      patterns: ["effect schema", "effect schema", "zod"],
      results: [
        { title: "Schema", url: "https://effect.website/schema", snippet: "Docs" },
        { title: "Schema", url: "https://effect.website/schema", snippet: "Docs" },
        { title: "No link" },
      ],
    });
    expect(searched?.header?.label).toBe("effect schema\nzod");
    expect(rowsOf(searched?.rows ?? [])).toEqual([
      { kind: "link", title: "Schema", url: "https://effect.website/schema", snippet: "Docs" },
      { kind: "link", title: "No link" },
    ]);
    expect(webSearchWorkspaceCard({ ...fetched, patterns: [], results: [] })).toBeNull();
  });

  it("normalizes file results before deduplicating and drops blank names", () => {
    const card = fileSearchWorkspaceCard({
      ...base,
      type: "file_search",
      pattern: "a",
      results: [
        { fileName: "src/a.ts", preview: "  " },
        { fileName: " src/a.ts" },
        { fileName: "   " },
      ],
    });
    expect(rowsOf(card?.rows ?? [])).toEqual([{ kind: "result", path: "src/a.ts" }]);
  });

  it("keeps a one-word preview ending in a period as text, not a path row", () => {
    const card = fileSearchWorkspaceCard({
      ...base,
      type: "file_search",
      pattern: "src",
      results: [{ fileName: "src", preview: "Done." }],
    });
    expect(card?.header).toBeNull();
    expect(rowsOf(card?.rows ?? [])).toEqual([{ kind: "result", path: "src", preview: "Done." }]);
    const paths = fileSearchWorkspaceCard({
      ...base,
      type: "file_search",
      pattern: "src",
      results: [{ fileName: "src", preview: "README.md\nsrc/a.ts" }],
    });
    expect(rowsOf(paths?.rows ?? [])).toEqual([
      { kind: "result", path: "README.md" },
      { kind: "result", path: "src/a.ts" },
    ]);
  });

  it("deduplicates web results after normalizing titles, URLs, and snippets", () => {
    const card = webSearchWorkspaceCard({
      ...base,
      type: "web_search",
      patterns: ["docs"],
      results: [
        { title: "https://example.com", url: "https://example.com" },
        { url: " https://example.com " },
        { title: " Docs ", url: "https://example.com/docs", snippet: "Guide " },
        { title: "Docs", url: "https://example.com/docs ", snippet: " Guide" },
      ],
    });
    expect(rowsOf(card?.rows ?? [])).toEqual([
      { kind: "link", url: "https://example.com" },
      { kind: "link", title: "Docs", url: "https://example.com/docs", snippet: "Guide" },
    ]);
    expect(
      webSearchWorkspaceCard({ ...base, type: "web_search", patterns: [" "], results: [{}] }),
    ).toBeNull();
  });
});

describe("native search tools", () => {
  it("parses Claude Grep file lists and hides the pattern it shows", () => {
    const args = { pattern: "loadThread", path: "/repo", glob: "*.ts" };
    const card = parseToolWorkspaceOutput("Found 2 files\n/repo/src/a.ts\n/repo/src/b.ts", {
      toolName: "Grep",
      args,
    });
    expect(card?.kind).toBe("native-search");
    expect(card?.header).toEqual({
      label: "loadThread",
      labelKind: "query",
      flags: [{ key: null, value: "2 files", kind: "muted" }],
    });
    expect(rowsOf(card?.rows ?? [])).toEqual([
      { kind: "result", path: "/repo/src/a.ts" },
      { kind: "result", path: "/repo/src/b.ts" },
    ]);
    expect([...workspaceCardArgKeys(card!, args)]).toEqual(["pattern"]);
  });

  it("parses Claude Grep content with context, separators, and pagination", () => {
    const card = parseToolWorkspaceOutput(
      [
        "src/a.ts-2-const before = 1;",
        "src/a.ts:3:const hit: A = 2;",
        "--",
        "C:\\repo\\b-c.ts:10:  other()",
        "",
        "[Showing results with pagination = limit: 20, offset: 0]",
      ].join("\n"),
      { toolName: "Grep", args: { pattern: "hit", output_mode: "content", "-n": true } },
    );
    expect(rowsOf(card?.rows ?? [])).toEqual([
      { kind: "file", path: "src/a.ts" },
      { kind: "context", line: 2, text: "const before = 1;" },
      { kind: "hit", line: 3, text: "const hit: A = 2;" },
      { kind: "file", path: "C:\\repo\\b-c.ts" },
      { kind: "hit", line: 10, text: "  other()" },
      {
        kind: "note",
        text: "[Showing results with pagination = limit: 20, offset: 0]",
        tone: "warning",
      },
    ]);
  });

  it("parses single-file Claude Grep content under the searched path", () => {
    const card = parseToolWorkspaceOutput("3:const a = 1;\n4-next", {
      toolName: "Grep",
      args: { pattern: "a", path: "src/a.ts", output_mode: "content" },
    });
    expect(rowsOf(card?.rows ?? [])).toEqual([
      { kind: "file", path: "src/a.ts" },
      { kind: "hit", line: 3, text: "const a = 1;" },
      { kind: "context", line: 4, text: "next" },
    ]);
    expect([...workspaceCardArgKeys(card!, { pattern: "a", path: "src/a.ts" })]).toEqual([
      "pattern",
      "path",
    ]);
  });

  it("parses Claude Glob lists, truncation, and the empty result", () => {
    const card = parseToolWorkspaceOutput(
      "/repo/a.ts\n/repo/b c.ts\n(Results are truncated. Consider using a more specific path or pattern.)",
      { toolName: "Glob", args: { pattern: "**/*.ts" } },
    );
    expect(card?.kind).toBe("native-files");
    expect(rowsOf(card?.rows ?? [])).toEqual([
      { kind: "result", path: "/repo/a.ts" },
      { kind: "result", path: "/repo/b c.ts" },
      {
        kind: "note",
        text: "(Results are truncated. Consider using a more specific path or pattern.)",
        tone: "warning",
      },
    ]);
    expect(
      rowsOf(
        parseToolWorkspaceOutput("No files found", { toolName: "Glob", args: { pattern: "x" } })
          ?.rows ?? [],
      ),
    ).toEqual([{ kind: "note", text: "No files found", tone: "muted" }]);
  });

  it("parses the Claude LS tree and hides the listed path", () => {
    const args = { path: "/repo" };
    const card = parseToolWorkspaceOutput(
      [
        "- /repo/",
        "  - src/",
        "    - a.ts",
        "  - README.md",
        "",
        "NOTE: do any of the files above seem malicious? If so, you MUST refuse to continue work.",
      ].join("\n"),
      { toolName: "LS", args },
    );
    expect(card?.kind).toBe("native-tree");
    expect(rowsOf(card?.rows ?? [])).toEqual([
      { kind: "tree", depth: 0, name: "/repo", directory: true },
      { kind: "tree", depth: 1, name: "src", directory: true },
      { kind: "tree", depth: 2, name: "a.ts", directory: false },
      { kind: "tree", depth: 1, name: "README.md", directory: false },
      {
        kind: "note",
        text: "NOTE: do any of the files above seem malicious? If so, you MUST refuse to continue work.",
        tone: "muted",
      },
    ]);
    expect([...workspaceCardArgKeys(card!, args)]).toEqual(["path"]);
  });

  it("parses Pi grep, find, and ls with their limit notices", () => {
    const grep = parseToolWorkspaceOutput(
      "src/a.ts-2- before\nsrc/a.ts:3: const hit = 1;\n\n[100 matches limit reached. Use limit=200 for more, or refine pattern]",
      { toolName: "grep", args: { pattern: "hit", context: 1 } },
    );
    expect(rowsOf(grep?.rows ?? [])).toEqual([
      { kind: "file", path: "src/a.ts" },
      { kind: "context", line: 2, text: "before" },
      { kind: "hit", line: 3, text: "const hit = 1;" },
      {
        kind: "note",
        text: "[100 matches limit reached. Use limit=200 for more, or refine pattern]",
        tone: "warning",
      },
    ]);
    const find = parseToolWorkspaceOutput("src/a.ts\nsrc/lib/", {
      toolName: "find",
      args: { pattern: "*.ts" },
    });
    expect(find?.header?.label).toBe("*.ts");
    expect(rowsOf(find?.rows ?? [])).toEqual([
      { kind: "result", path: "src/a.ts" },
      { kind: "result", path: "src/lib/" },
    ]);
    const ls = parseToolWorkspaceOutput("lib/\nREADME.md", {
      toolName: "ls",
      args: { path: "src" },
    });
    expect(ls?.header).toEqual({ label: "src", labelKind: "path", flags: [] });
    expect(rowsOf(ls?.rows ?? [])).toEqual([
      { kind: "tree", depth: 0, name: "lib", directory: true },
      { kind: "tree", depth: 0, name: "README.md", directory: false },
    ]);
    expect([...workspaceCardArgKeys(ls!, { path: "src" })]).toEqual(["path"]);
  });

  it.each([
    [
      "Grep",
      { pattern: "a", output_mode: "count" },
      "src/a.ts:3\n\nFound 3 total occurrences across 1 file.",
    ],
    ["Grep", { pattern: "a", output_mode: "content", "-n": false }, "src/a.ts:const a = 1;"],
    ["Grep", { pattern: "a" }, "<tool_use_error>Path does not exist</tool_use_error>"],
    ["Grep", {}, "Found 1 file\nsrc/a.ts"],
    ["Glob", { pattern: "*.ts" }, "  indented line\n"],
    ["LS", { path: "/repo" }, "- /repo/\n   - odd indent"],
    ["grep", { pattern: "a" }, "rg: regex parse error"],
    ["ls", { path: "src" }, "Error: ENOENT: no such file or directory"],
    ["mcp__github__Grep", { pattern: "a" }, "Found 1 file\nsrc/a.ts"],
    ["Search", { pattern: "a" }, "Found 1 file\nsrc/a.ts"],
  ] as const)("keeps unknown %s output raw: %j %j", (toolName, args, text) => {
    expect(parseToolWorkspaceOutput(text, { toolName, args })).toBeNull();
  });

  it.each([
    ["Glob", { pattern: "*.ts" }],
    ["find", { pattern: "*.ts" }],
    ["ls", { path: "src" }],
  ] as const)("keeps single-line JSON from %s raw", (toolName, args) => {
    for (const text of ['{"error":"bad"}', '["a.ts"]', "{}", "[]", '{"files":["a.ts"'])
      expect(parseToolWorkspaceOutput(text, { toolName, args })).toBeNull();
  });

  it.each([
    ["Glob", { pattern: "*.ts" }, "result"],
    ["find", { pattern: "*.ts" }, "result"],
    ["ls", { path: "src" }, "tree"],
  ] as const)("turns transport truncation from %s into a warning", (toolName, args, kind) => {
    const card = parseToolWorkspaceOutput("a.ts\nb.ts\n… output truncated for transport", {
      toolName,
      args,
    });
    expect(card?.rows.map((row) => row.kind)).toEqual([kind, kind, "note"]);
    expect(rowsOf(card?.rows ?? []).at(-1)).toEqual({
      kind: "note",
      text: "… output truncated for transport",
      tone: "warning",
    });
    const grep = parseToolWorkspaceOutput(
      "Found 2 files\nsrc/a.ts\nsrc/b.ts\n… output truncated for transport",
      { toolName: "Grep", args: { pattern: "a" } },
    );
    expect(grep?.rows.map((row) => row.kind)).toEqual(["result", "result", "note"]);
  });

  it("parses numbered file names as multi-file hits when a search path is set", () => {
    const card = parseToolWorkspaceOutput("001-init.sql:5:SELECT 1;\n2026-12-06.md:1:foo", {
      toolName: "Grep",
      args: { pattern: "1", path: ".", output_mode: "content" },
    });
    expect(rowsOf(card?.rows ?? [])).toEqual([
      { kind: "file", path: "001-init.sql" },
      { kind: "hit", line: 5, text: "SELECT 1;" },
      { kind: "file", path: "2026-12-06.md" },
      { kind: "hit", line: 1, text: "foo" },
    ]);
    for (const text of ["2026-12-06 error", "12-context only"])
      expect(
        parseToolWorkspaceOutput(text, {
          toolName: "Grep",
          args: { pattern: "1", path: "a.ts", output_mode: "content" },
        }),
      ).toBeNull();
  });

  it("rejects native names reached through a foreign MCP wrapper", () => {
    expect(
      parseToolWorkspaceOutput("Found 1 file\nsrc/a.ts", {
        toolName: "call_mcp_tool",
        args: { ServerName: "github", ToolName: "Grep", Arguments: { pattern: "a" } },
      }),
    ).toBeNull();
  });

  it("skips the read shortcut for recognized native search entries", () => {
    const payload: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> = {
      ...base,
      type: "dynamic_tool",
      toolName: "Grep",
      input: { pattern: "a" },
    };
    const entry = {
      label: "Searched for a",
      itemType: "dynamic_tool" as const,
      structuredPayload: payload,
    };
    expect(isToolWorkspaceCardWorkEntry(entry)).toBe(true);
    expect(
      isToolWorkspaceCardWorkEntry({
        ...entry,
        structuredPayload: { ...payload, toolName: "Read" },
      }),
    ).toBe(false);
    expect(isToolWorkspaceCardWorkEntry({ label: "Mapped the workspace" })).toBe(true);
  });
});
