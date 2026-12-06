import "~/index.css";
import { toolGroupAction } from "@egresscode/client-runtime/work-log/presentation";
import {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { SimpleWorkEntryRow } from "./TimelineWorkEntryRow";
import { FetchedToolOutput, V2ItemInspector } from "./V2ItemInspector";
import {
  TimelineRowCtx,
  type TimelineRowSharedState,
  type TimelineWorkEntry,
  type TurnItemSource,
} from "./timelineRowContext";

vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => false,
  CommandOutputPanel: () => null,
}));

const environmentId = EnvironmentId.make("test");
const threadId = ThreadId.make("thread");
const itemId = TurnItemId.make("search");
const base = {
  id: itemId,
  threadId,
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
  updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
} as const;

function projected(item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem {
  return { position: 0, visibility: "local", sourceThreadId: threadId, sourceItemId: itemId, item };
}

type DynamicTool = Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;

function dynamicTool(
  toolName: string,
  input: unknown,
  output: unknown,
  status: OrchestrationV2TurnItem["status"] = "completed",
): DynamicTool {
  return { ...base, status, type: "dynamic_tool", toolName, input, output };
}

function tool(...args: Parameters<typeof dynamicTool>) {
  return projected(dynamicTool(...args));
}

function inspector(item: OrchestrationV2ProjectedTurnItem) {
  return <V2ItemInspector projectedItem={item} environmentId={environmentId} />;
}

const argLabels = (container: Element) =>
  Array.from(container.querySelectorAll("[data-tool-call-args] dt"), (label) => label.textContent);

const search = [
  "2/9 hits, offset=20, next_cursor=22",
  "apps/web/src/app.ts",
  "  [function load L1-L9]",
  "  2- const before = 1;",
  '  3:9| const next: Result = "done";',
  "",
  "[inspector_budget: 18/25 calls, 180/3000 lines - wrap up exploration and synthesize your evidence brief soon]",
].join("\n");

it("replaces raw search output with one card and drops arguments it repeats", async () => {
  await using screen = await render(
    inspector(
      tool(
        "mcp__eccode__ec_ws_search",
        { query: "next", path: "apps/web/src/app.ts", cursor: "20" },
        search,
      ),
    ),
  );
  const card = screen.container.querySelector('[data-tool-workspace-output="ec-search"]');
  expect(card).not.toBeNull();
  expect(screen.container.querySelectorAll("[data-tool-workspace-output]")).toHaveLength(1);
  expect(screen.container.querySelector("pre")).toBeNull();
  expect(argLabels(screen.container)).toEqual(["query"]);
  const header = card?.querySelector("[data-tool-workspace-header]")?.textContent ?? "";
  for (const label of ["2/9 hits", "offset=20", "next_cursor=22"]) expect(header).toContain(label);
  const hit = card?.querySelector('[data-tool-workspace-row="hit"]');
  expect(hit?.textContent).toBe('3:9const next: Result = "done";');
  expect(hit?.firstElementChild?.classList.contains("select-none")).toBe(true);
  expect(card?.textContent?.match(/apps\/web\/src\/app\.ts/g)).toHaveLength(1);
  expect(card?.querySelector('[data-tool-workspace-row="note"]')?.textContent).toContain(
    "inspector_budget",
  );
});

it("renders a hydrated omitted output as the same card", async () => {
  const full = dynamicTool(
    "ec_ws_symbols",
    { name: "load", path: "src/a.ts" },
    "src/a.ts (1 symbols)\n3 def load: function load()",
  );
  const detail = Atom.make(Effect.succeed({ item: full }));
  const source: TurnItemSource = {
    detail: () => detail,
    commandOutput: () => {
      throw new Error("Expected recorded item detail");
    },
  };
  await using screen = await render(
    <V2ItemInspector
      projectedItem={projected({ ...full, output: null, outputOmitted: true })}
      environmentId={environmentId}
      source={source}
    />,
  );
  await expect.element(screen.getByText("load: function load()", { exact: false })).toBeVisible();
  expect(
    screen.container.querySelectorAll('[data-tool-workspace-output="ec-symbols"]'),
  ).toHaveLength(1);
  expect(screen.container.querySelector("pre")).toBeNull();
  expect(argLabels(screen.container)).toEqual(["name"]);
});

it.each([
  { label: "running", status: "running", output: search },
  { label: "failed", status: "failed", output: search },
  { label: "cancelled", status: "cancelled", output: search },
  { label: "interrupted", status: "interrupted", output: "0/0 hits" },
  {
    label: "isError",
    status: "completed",
    output: { isError: true, content: [{ type: "text", text: search }] },
  },
  { label: "JSON", status: "completed", output: '{"error":"capability_denied"}' },
] as const)("keeps raw output and every argument when $label", async ({ status, output }) => {
  const args = { query: "next", path: "apps/web/src/app.ts", cursor: "20" };
  await using screen = await render(inspector(tool("ec_ws_search", args, output, status)));
  expect(argLabels(screen.container)).toEqual(Object.keys(args));
  expect(screen.container.querySelector("[data-tool-workspace-output]")).toBeNull();
  expect(screen.container.querySelector("pre")).not.toBeNull();
});

it.each([
  { status: "completed", card: true },
  { status: "failed", card: false },
] as const)("gates fetched read output by status: $status", async ({ status, card }) => {
  const full = dynamicTool("ec_ws_search", { query: "next" }, search, status);
  const detail = Atom.make(Effect.succeed({ item: full }));
  const source: TurnItemSource = {
    detail: () => detail,
    commandOutput: () => {
      throw new Error("Expected recorded item detail");
    },
  };
  await using screen = await render(
    <FetchedToolOutput
      projectedItem={projected({ ...full, output: null, outputOmitted: true })}
      environmentId={environmentId}
      source={source}
    />,
  );
  await expect.element(screen.getByText("next_cursor=22", { exact: false })).toBeVisible();
  expect(screen.container.querySelector("[data-tool-workspace-output]") !== null).toBe(card);
  expect(screen.container.querySelector("pre") !== null).toBe(!card);
});

it("shows a Claude Grep result once and keeps arguments the card does not show", async () => {
  const args = { pattern: "loadThread", path: "/repo", output_mode: "content" };
  await using screen = await render(
    <V2ItemInspector
      projectedItem={tool(
        "Grep",
        args,
        "/repo/src/a.ts-2-const before = 1;\n/repo/src/a.ts:3:loadThread();",
      )}
      environmentId={environmentId}
      workspaceRoot="/repo"
    />,
  );
  const card = screen.container.querySelector('[data-tool-workspace-output="native-search"]');
  expect(screen.container.querySelectorAll("[data-tool-workspace-output]")).toHaveLength(1);
  expect(screen.container.querySelector("pre")).toBeNull();
  expect(argLabels(screen.container)).toEqual(["path", "output_mode"]);
  expect(card?.querySelector("[data-tool-workspace-header]")?.textContent).toBe("loadThread");
  expect(card?.querySelector('[data-tool-workspace-row="hit"]')?.textContent).toBe(
    "3loadThread();",
  );

  await using failed = await render(
    inspector(tool("Grep", args, "/repo/src/a.ts:3:loadThread();", "failed")),
  );
  expect(failed.container.querySelector("[data-tool-workspace-output]")).toBeNull();
  expect(argLabels(failed.container)).toEqual(Object.keys(args));
});

it("leaves JSON from other Egress Code tools as highlighted JSON", async () => {
  await using screen = await render(
    inspector(tool("ec_lesson_search", { query: "a" }, '[{"id":"lesson"}]')),
  );
  expect(screen.container.querySelector("[data-tool-workspace-output]")).toBeNull();
  expect(screen.container.querySelector("pre")?.textContent).toContain('"lesson"');
});

it("wraps a deep map in a 260px panel in both themes", async () => {
  const container = document.createElement("div");
  container.style.width = "260px";
  const lines = ["apps/web (1 files, 12 dirs, depth 12, truncated)"];
  for (let depth = 0; depth < 12; depth += 1) lines.push("  ".repeat(depth) + "nested-directory/");
  lines.push("  ".repeat(12) + "a-very-long-file-name".repeat(8) + ".tsx (1204B)");
  await using screen = await render(
    inspector(tool("ec_ws_map", { path: "apps/web", depth: 12, refresh: true }, lines.join("\n"))),
    { container },
  );
  expect(argLabels(screen.container)).toEqual(["refresh"]);
  const rows = screen.container.querySelectorAll('[data-tool-workspace-row="tree"]');
  expect(rows).toHaveLength(13);
  const html = document.documentElement;
  const wasDark = html.classList.contains("dark");
  try {
    for (const dark of [false, true]) {
      html.classList.toggle("dark", dark);
      expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
    }
  } finally {
    html.classList.toggle("dark", wasDark);
  }
});

it("shows a fetched web page once and keeps unsafe URLs as text", async () => {
  await using screen = await render(
    inspector(
      projected({
        ...base,
        type: "web_search",
        patterns: ["https://example.com/docs"],
        results: [{ title: "https://example.com/docs", url: "https://example.com/docs" }],
      }),
    ),
  );
  const card = screen.container.querySelector('[data-tool-workspace-output="web-search"]');
  expect(card?.textContent?.match(/example\.com\/docs/g)).toHaveLength(1);
  expect(card?.querySelector("a")?.getAttribute("href")).toBe("https://example.com/docs");

  await using unsafe = await render(
    inspector(
      projected({
        ...base,
        type: "web_search",
        patterns: ["effect schema"],
        results: [{ title: "Bad", url: "javascript:alert(1)", snippet: "Never a link" }],
      }),
    ),
  );
  expect(unsafe.container.querySelector("a")).toBeNull();
  expect(unsafe.container.textContent).toContain("effect schema");
  expect(unsafe.container.textContent).toContain("Never a link");
});

it("shows a file search query once", async () => {
  await using screen = await render(
    inspector(
      projected({
        ...base,
        type: "file_search",
        pattern: "*.tsx",
        results: [{ fileName: "*.tsx" }, { fileName: "src/a.tsx", line: 4, preview: "export" }],
      }),
    ),
  );
  const card = screen.container.querySelector('[data-tool-workspace-output="file-search"]');
  expect(screen.container.textContent?.match(/\*\.tsx/g)).toHaveLength(1);
  expect(card?.querySelector('[data-tool-workspace-row="result"]')?.textContent).toBe(
    "src/a.tsx:4export",
  );
});

it("shows an ACP search path once when its only result repeats it", async () => {
  await using screen = await render(
    inspector(
      projected({
        ...base,
        type: "file_search",
        pattern: "apps/web",
        results: [{ fileName: "apps/web", preview: "Searched 12 files" }],
      }),
    ),
  );
  expect(screen.container.textContent?.match(/apps\/web/g)).toHaveLength(1);
  expect(screen.container.textContent).toContain("Searched 12 files");
});

it("opens an ACP recent-files call classified as a read in the card inspector", async () => {
  const projectedItem = tool(
    "ec_ws_recent",
    { root: "/workspace" },
    "1 recent files\n2026-11-09T00:00:00Z  src/app.ts",
  );
  const workEntry = {
    id: "acp-recent",
    createdAt: "2026-11-09T00:00:00Z",
    label: "Listed recent workspace files",
    tone: "tool",
    itemType: "dynamic_tool",
    toolTitle: "ec_ws_recent",
    toolData: { kind: "read", paths: ["/workspace"] },
    structuredPayload: projectedItem.item,
    projectedItem,
  } satisfies TimelineWorkEntry;
  expect(toolGroupAction(workEntry)).toBe("read");
  const state = {
    activeThreadEnvironmentId: environmentId,
    threadRef: null,
    timestampFormat: "locale",
  } satisfies Partial<TimelineRowSharedState>;
  await using screen = await render(
    <TimelineRowCtx value={state as TimelineRowSharedState}>
      <SimpleWorkEntryRow workEntry={workEntry} workspaceRoot={undefined} />
    </TimelineRowCtx>,
  );
  await screen.getByRole("button").first().click();
  await expect.element(screen.getByText("src/app.ts", { exact: true })).toBeVisible();
  expect(
    screen.container.querySelectorAll('[data-tool-workspace-output="ec-recent"]'),
  ).toHaveLength(1);
  expect(argLabels(screen.container)).toEqual(["root"]);
});
