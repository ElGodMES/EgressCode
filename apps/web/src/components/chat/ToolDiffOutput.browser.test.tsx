import "~/index.css";
import { toolGroupAction } from "@egresscode/client-runtime/work-log/presentation";
import {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { V2ItemInspector } from "./V2ItemInspector";
import { SimpleWorkEntryRow } from "./TimelineWorkEntryRow";
import {
  TimelineRowCtx,
  type TimelineRowSharedState,
  type TimelineWorkEntry,
} from "./timelineRowContext";

vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => false,
  CommandOutputPanel: () => null,
}));

const sha = "68f3b7ddedc608a4d15c7bae13a3051c1aa81950";
const path = "apps/web/src/app.ts";
const root = "C:\\Github\\EgressCode";
const input = { baseRef: sha, cursor: "0", maxLines: 200, root, paths: [path], staged: false };
const addition = '  const next: Result = "done" + 42;';
const patch = [
  "diff L1-8/8 (working, base=" + sha + ", offset=0, truncated)",
  "diff --git a/" + path + " b/" + path,
  "index 1234567..abcdef0 100644",
  "--- a/" + path,
  "+++ b/" + path,
  "@@ -1,2 +1,2 @@ fn",
  '-  const previous = "start";',
  "+" + addition,
  "   return next;",
].join("\n");

const environmentId = EnvironmentId.make("test");

function toolItem(
  output: unknown,
  args: unknown = input,
  toolName = "ec_diff",
  status: OrchestrationV2ProjectedTurnItem["item"]["status"] = "completed",
) {
  const threadId = ThreadId.make("thread");
  const itemId = TurnItemId.make("diff");
  const item: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: itemId,
    item: {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status,
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
      type: "dynamic_tool",
      toolName,
      input: args,
      output,
    },
  };
  return item;
}

function inspector(
  output: unknown,
  args?: unknown,
  toolName?: string,
  status?: OrchestrationV2ProjectedTurnItem["item"]["status"],
) {
  return (
    <V2ItemInspector
      projectedItem={toolItem(output, args, toolName, status)}
      environmentId={environmentId}
    />
  );
}

const replaceArgs = { path, old: "before", new: "after" };
const replacePatch = "OK " + path + " (1 replacement, L1-1, +1 -1)\n- before\n+ after";

it("keeps only root above an edit preview with highlighted changes", async () => {
  await using screen = await render(
    inspector(replacePatch, { root, ...replaceArgs }, "ec_ws_replace"),
  );
  const args = screen.container.querySelector("[data-tool-call-args]");
  expect(Array.from(args?.querySelectorAll("dt") ?? [], (label) => label.textContent)).toEqual([
    "root",
  ]);
  expect(args?.querySelector("dd")?.textContent).toBe(root);

  const diff = screen.container.querySelector("[data-tool-diff-output]");
  expect(diff?.querySelector("[data-tool-diff-header]")?.textContent).toContain(path);
  const added = diff?.querySelector('[data-diff-line-kind="addition"]');
  const removed = diff?.querySelector('[data-diff-line-kind="deletion"]');
  expect(added?.textContent).toBe("+after");
  expect(removed?.textContent).toBe("-before");
  if (!added || !removed) throw new Error("Missing replacement diff lines");
  expect(getComputedStyle(added).backgroundColor).not.toBe(
    getComputedStyle(removed).backgroundColor,
  );
});

it("shows just the edit preview when all arguments are redundant", async () => {
  await using screen = await render(inspector(replacePatch, replaceArgs, "ec_ws_replace"));
  expect(screen.container.querySelector("[data-tool-call-args]")).toBeNull();
  expect(screen.container.querySelector("[data-tool-diff-output]")).not.toBeNull();
});

it.each([
  { status: "running", output: null },
  { status: "failed", output: "Match not found" },
  {
    status: "completed",
    output: { isError: true, content: [{ type: "text", text: "Match not found" }] },
  },
  {
    status: "completed",
    output: { isError: true, content: [{ type: "text", text: replacePatch }] },
  },
] as const)(
  "retains edit arguments when status is $status and output is $output",
  async ({ status, output }) => {
    await using screen = await render(
      inspector(output, { root, ...replaceArgs }, "ec_ws_replace", status),
    );
    const args = screen.container.querySelector("[data-tool-call-args]");
    expect(Array.from(args?.querySelectorAll("dt") ?? [], (label) => label.textContent)).toEqual([
      "root",
      "path",
      "old",
      "new",
    ]);
  },
);

it("keeps diff metadata inline and preserves syntax-highlighted patch text", async () => {
  await using screen = await render(inspector(patch));
  const args = screen.container.querySelector("[data-tool-call-args]");
  expect(Array.from(args?.querySelectorAll("dt") ?? [], (label) => label.textContent)).toEqual(
    Object.keys(input),
  );
  expect(args?.querySelector("dt")?.classList.contains("text-muted-foreground")).toBe(true);
  for (const [kind, text] of [
    ["sha", sha],
    ["number", "0"],
    ["number", "200"],
    ["path", root],
    ["path-list", path],
    ["boolean", "false"],
  ]) {
    expect(
      Array.from(
        args?.querySelectorAll('[data-tool-arg-kind="' + kind + '"]') ?? [],
        (value) => value.textContent,
      ),
    ).toContain(text);
  }
  expect(args?.querySelector("pre")).toBeNull();
  const header = screen.container.querySelector("[data-tool-diff-header]");
  for (const label of ["L1-8/8", "working", "base=" + sha, "offset=0", "truncated"]) {
    expect(header?.textContent).toContain(label);
  }
  const added = screen.container.querySelector('[data-diff-line-kind="addition"]');
  const removed = screen.container.querySelector('[data-diff-line-kind="deletion"]');
  expect(added?.textContent).toBe("+" + addition);
  expect(removed?.firstElementChild?.textContent).toBe("-");
  expect(screen.container.querySelector('[data-diff-line-kind="context"]')?.textContent).toBe(
    "   return next;",
  );
  for (const kind of ["keyword", "type", "string", "number", "punctuation"]) {
    expect(added?.querySelector('[data-diff-token="' + kind + '"]')).toBeTruthy();
  }
});

it("wraps metadata and long diff lines in a 260px panel in both themes", async () => {
  const container = document.createElement("div");
  container.style.width = "260px";
  const longPath = path.repeat(15);
  await using screen = await render(
    inspector(patch.replaceAll(path, longPath).replace(addition, addition + "word".repeat(150)), {
      ...input,
      root: root + longPath,
      paths: [longPath],
    }),
    { container },
  );
  const added = screen.container.querySelector('[data-diff-line-kind="addition"]');
  const removed = screen.container.querySelector('[data-diff-line-kind="deletion"]');
  expect(added && removed).toBeTruthy();
  if (!added || !removed) return;
  const html = document.documentElement;
  const wasDark = html.classList.contains("dark");
  try {
    for (const dark of [false, true]) {
      html.classList.toggle("dark", dark);
      expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
      const additionStyle = getComputedStyle(added);
      const deletionStyle = getComputedStyle(removed);
      expect(additionStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      expect(deletionStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      expect(additionStyle.backgroundColor).not.toBe(deletionStyle.backgroundColor);
      expect(getComputedStyle(added.children[0]!).color).not.toBe(
        getComputedStyle(removed.children[0]!).color,
      );
    }
  } finally {
    html.classList.toggle("dark", wasDark);
  }
});

it("renders diffstat without changing ordinary JSON output", async () => {
  const stats =
    "diff L1-2/2 (working, stat)\n src/app.ts | 3 ++-\n 1 file changed, 2 insertions(+), 1 deletion(-)";
  await using screen = await render(inspector(stats, { statOnly: true }));
  expect(
    screen.container.querySelector('[data-diff-line-kind="stat-file"]')?.textContent,
  ).toContain("src/app.ts");
  expect(
    screen.container.querySelector('[data-diff-line-kind="stat-summary"]')?.textContent,
  ).toContain("2 insertions(+)");
  await screen.rerender(inspector('{"ok":true}', {}, "lookup"));
  expect(screen.container.querySelector("[data-tool-diff-output]")).toBeNull();
  expect(screen.container.querySelector("pre")?.textContent).toContain('"ok"');
});

it("opens an ACP diff classified as a read in the diff inspector", async () => {
  const projectedItem = toolItem(patch);
  const workEntry = {
    id: "acp-diff",
    createdAt: "2026-11-09T00:00:00Z",
    label: "Diff workspace",
    tone: "tool",
    itemType: "dynamic_tool",
    toolTitle: "ec_diff",
    toolData: { kind: "read", paths: [path] },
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
  await screen.getByRole("button", { name: /diff/i }).click();
  await expect.element(screen.getByText("L1-8/8", { exact: true })).toBeVisible();
});
