import "~/index.css";
import { toolGroupAction } from "@egresscode/client-runtime/work-log/presentation";
import {
  RunId,
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2ProjectedTurnItem,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { V2ItemInspector } from "./V2ItemInspector";
import { SimpleWorkEntryRow } from "./TimelineWorkEntryRow";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";
import { WorkGroupSection } from "./TimelineWorkGroupRows";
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

const sha = "68f3b7ddedc608a4d15c7bae13a3051c1aa81950";
const path = "apps/web/src/app.ts";
const root = "/workspace";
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

const acpTail = (text: string) => "[Earlier output truncated]\n\n" + text.slice(-8_000);
// Antigravity can cut the serialized content blocks, leaving a JSON-escaped tail.
const cutTextBlock = (text: string) => acpTail(JSON.stringify([{ type: "text", text }]));
const cutContentBlock = (text: string) =>
  acpTail(JSON.stringify([{ type: "content", content: { type: "text", text } }]));
const wrappedDiffArgs = (Arguments: Record<string, unknown>) => ({
  ServerName: "eccode",
  ToolName: "ec_diff",
  Arguments,
});
const binaryStatRows = Array.from(
  { length: 120 },
  (_, index) =>
    " .../fixtures/screenshots/very-long-binary-asset-name-" +
    String(index).padStart(3, "0") +
    ".png | Bin 0 -> " +
    (1_000 + index) +
    " bytes",
);
const statFull = [
  "diff L1-121/121 (working, stat)",
  ...binaryStatRows,
  " 120 files changed, 0 insertions(+), 0 deletions(-)",
].join("\n");
const patchFull = [
  "diff L1-402/402 (working)",
  "diff --git a/" + path + " b/" + path,
  "@@ -1,400 +1,400 @@",
  ...Array.from({ length: 800 }, (_, index) =>
    index % 2 === 0 ? "-  const old" + index + ' = "a";' : "+  const next" + index + ' = "b";',
  ),
].join("\n");

it.each([
  { name: "stat", output: acpTail(statFull), full: statFull, statOnly: true, rowKind: "stat-file" },
  {
    name: "patch",
    output: acpTail(patchFull),
    full: patchFull,
    statOnly: false,
    rowKind: "addition",
  },
  {
    name: "stat in a text block",
    output: cutTextBlock(statFull),
    full: statFull,
    statOnly: true,
    rowKind: "stat-file",
  },
  {
    name: "patch in a text block",
    output: cutTextBlock(patchFull),
    full: patchFull,
    statOnly: false,
    rowKind: "addition",
  },
  {
    name: "stat in a content block without statOnly",
    output: cutContentBlock(statFull),
    full: statFull,
    statOnly: undefined,
    rowKind: "stat-file",
  },
  {
    name: "patch in a content block without statOnly",
    output: cutContentBlock(patchFull),
    full: patchFull,
    statOnly: undefined,
    rowKind: "addition",
  },
])(
  "shows a provider-cut $name as a labeled diff card, not raw text",
  async ({ output, full, statOnly, rowKind }) => {
    const args = wrappedDiffArgs({
      root,
      paths: ["apps"],
      baseRef: "HEAD~1",
      ...(statOnly === undefined ? {} : { statOnly }),
    });
    await using screen = await render(
      inspector({ content: [{ type: "text", text: output }] }, args, "call_mcp_tool"),
    );
    const diff = screen.container.querySelector("[data-tool-diff-output]");
    expect(diff).not.toBeNull();
    const headerElement = diff?.querySelector("[data-tool-diff-header]");
    const header = headerElement?.textContent ?? "";
    expect(headerElement?.firstElementChild?.textContent).toBe("Earlier output not shown");
    expect(Array.from(headerElement?.children ?? [], (child) => child.textContent)).not.toContain(
      "",
    );
    expect(header.includes("stat")).toBe(rowKind === "stat-file");
    expect(header).not.toMatch(/L\d+-\d+/);
    const first = diff?.querySelector("[data-diff-line-kind]");
    expect(first?.getAttribute("data-diff-line-kind")).toBe("meta-note");
    expect(full).toContain(first?.textContent ?? "missing");
    expect(diff?.querySelector('[data-diff-line-kind="' + rowKind + '"]')).not.toBeNull();
    expect(diff?.querySelector('[data-diff-line-kind="file-header"]')).toBeNull();
    expect(screen.container.textContent).not.toContain("[Earlier output truncated]");
    expect(screen.container.textContent).not.toContain('"}]');
  },
);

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

function replaceEntry(
  id: string,
  status: "completed" | "running" | "failed" = "completed",
  editRoot: string | null = root,
  targetPath = path,
): TimelineWorkEntry {
  const itemId = TurnItemId.make(id);
  const projected = toolItem(
    status === "completed"
      ? replacePatch.replace(path, targetPath)
      : status === "failed"
        ? "No matching text"
        : null,
    { ...(editRoot ? { root: editRoot } : {}), ...replaceArgs, path: targetPath },
    "ec_ws_replace",
    status,
  );
  const projectedItem = {
    ...projected,
    sourceItemId: itemId,
    item: { ...projected.item, id: itemId },
  };
  return {
    id,
    createdAt: "2026-11-09T00:00:00Z",
    label: "Edited workspace files",
    tone: "tool",
    itemType: "dynamic_tool",
    toolLifecycleStatus: status === "running" ? "inProgress" : status,
    structuredPayload: projectedItem.item,
    projectedItem,
  };
}

function workSection(
  entries: TimelineWorkEntry[],
  isExpandedToolGroup: boolean,
  turnItemSource?: TurnItemSource,
) {
  const state: Partial<TimelineRowSharedState> = {
    activeThreadEnvironmentId: environmentId,
    threadRef: null,
    timestampFormat: "locale",
    pendingApprovals: new Map(),
    ...(turnItemSource ? { turnItemSource } : {}),
    onToggleWorkEntry: () => {},
    workspaceRoot: "/repo",
    workGroupViewState: { scrollPositions: new Map(), expandedEntries: new Set<string>() },
  };
  return (
    <TimelineRowCtx value={state as TimelineRowSharedState}>
      <WorkGroupSection
        anchorKey="group"
        groupedEntries={entries}
        isExpandedToolGroup={isExpandedToolGroup}
      />
    </TimelineRowCtx>
  );
}

it.each(["completed", "running"] as const)(
  "keeps both edits in a direct live group when the first edit is %s",
  async (firstStatus) => {
    const runId = RunId.make("edit-run");
    const entries = [replaceEntry("first", firstStatus), replaceEntry("second", "running")];
    const at = entries[0]!.createdAt;
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries.map((entry) => ({
        kind: "work",
        id: entry.id,
        createdAt: entry.createdAt,
        entry: { ...entry, runId },
      })),
      latestRun: { runId, status: "running", startedAt: at, completedAt: null },
      runningRunId: runId,
      isWorking: true,
      activeTurnStartedAt: at,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const row = rows.find((row) => row.kind === "work");
    if (!row || row.isExpandedToolGroup) throw new Error("Expected a direct workspace edit row");

    await using screen = await render(
      workSection([...row.groupedEntries], row.isExpandedToolGroup),
    );
    const group = screen.getByRole("button", { name: /Editing workspace files \(2\)/ });
    await expect.element(group).toBeVisible();
    await group.click();
    expect(
      Array.from(screen.container.querySelectorAll("[data-v2-item-inspector]"), (inspector) =>
        Array.from(inspector.querySelectorAll("dt"), (dt) => dt.textContent),
      ),
    ).toEqual([firstStatus === "completed" ? [] : ["path", "old", "new"], ["path", "old", "new"]]);
  },
);

it("shows one root above a failed attempt and a successful diff only while expanded", async () => {
  await using screen = await render(
    workSection(
      [
        replaceEntry("first", "failed", "/workspace/.", "src/first.ts"),
        replaceEntry("second", "completed", "/workspace", "src/second.ts"),
      ],
      false,
    ),
  );
  const group = screen.getByRole("button", { name: /Edited workspace files \(2\)/ });
  const roots = () =>
    [...screen.container.querySelectorAll("dt")]
      .filter((term) => term.textContent === "root")
      .map((term) => term.nextElementSibling?.textContent);
  expect(roots()).toEqual([]);
  await group.click();
  expect(roots()).toEqual(["/workspace"]);
  expect(
    screen.container.querySelector("[data-ws-replace-group-root]")?.nextElementSibling?.textContent,
  ).toContain("src/first.ts");
  await expect.element(screen.getByText("No matching text", { exact: true })).toBeVisible();
  expect(screen.container.querySelector("[data-tool-diff-output]")?.textContent).toContain(
    "src/second.ts",
  );
  expect(
    Array.from(
      screen.container.querySelectorAll("[data-v2-item-inspector] dt"),
      (term) => term.textContent,
    ),
  ).toEqual(["path", "old", "new"]);
  await group.getByText("Edited workspace files (2)", { exact: true }).click();
  expect(roots()).toEqual([]);
});

it.each([
  ["/workspace/sub/..", "/workspace"],
  ["\\workspace", "/workspace"],
  ["/workspace\\sub", "/workspace/sub"],
  ["//workspace\\sub", "//workspace/sub"],
  ["///server/share", "/server/share"],
  ["\\\\?\\C:\\workspace\\.", "//?/C:/workspace"],
  ["/workspace ", "/workspace"],
  ["c:\\Workspace\\.", "C:/workspace"],
])(
  "keeps distinct root arguments on a failed edit and a successful edit (%s)",
  async (first, second) => {
    await using screen = await render(
      workSection(
        [replaceEntry("first", "failed", first), replaceEntry("second", "completed", second)],
        false,
      ),
    );
    await screen.getByRole("button", { name: /Edited workspace files \(2\)/ }).click();
    expect(screen.container.querySelector("[data-ws-replace-group-root]")).toBeNull();
    expect(
      Array.from(
        screen.container.querySelectorAll("[data-v2-item-inspector]"),
        (inspector) =>
          [...inspector.querySelectorAll("dt")].find((term) => term.textContent === "root")
            ?.nextElementSibling?.textContent,
      ),
    ).toEqual([first, second]);
  },
);

it.each([false, true])("masks a spill root in workspace edits (grouped: %s)", async (grouped) => {
  const spill = "/tmp/.system_generated/steps/4/output.txt";
  const entries = [replaceEntry("first", "completed", spill)];
  if (grouped) entries.push(replaceEntry("second", "completed", spill));
  await using screen = await render(workSection(entries, false));
  await screen.getByRole("button", { name: /workspace files/i }).click();
  await expect
    .element(screen.getByText("truncated output (step 4)", { exact: true }))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain(spill);
  expect(screen.container.querySelector("[data-ws-replace-group-root]") !== null).toBe(grouped);
});

it.each([
  ["/workspace", ["/workspace"], true],
  ["/workspace-other", ["/workspace", "/workspace-other"], false],
  ["/workspace ", ["/workspace", "/workspace "], false],
  [null, ["/workspace"], false],
] as const)(
  "resolves group root from hydrated edit input %s",
  async (secondRoot, roots, shared) => {
    const first = replaceEntry("first");
    const second = replaceEntry("second", "completed", secondRoot);
    const projectedItem = second.projectedItem!;
    if (projectedItem.item.type !== "dynamic_tool") throw new Error("Expected a tool item");
    const item = {
      ...projectedItem.item,
      input: { truncated: true },
      output: { ecWsReplace: { path, root: "/workspace", additions: 1, deletions: 1 } },
      outputOmitted: true,
    };
    const loaded = Promise.withResolvers<OrchestrationV2GetTurnItemResult>();
    const detail = Atom.make(Effect.promise(() => loaded.promise));
    const source: TurnItemSource = {
      detail: () => detail,
      commandOutput: () => {
        throw new Error("Expected tool details");
      },
    };
    await using screen = await render(
      workSection(
        [first, { ...second, projectedItem: { ...projectedItem, item }, structuredPayload: item }],
        false,
        source,
      ),
    );
    await screen.getByRole("button", { name: /Edited workspace files \(2\)/ }).click();
    expect(screen.container.querySelector("[data-ws-replace-group-root]")).toBeNull();
    loaded.resolve({ item: projectedItem.item });
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("[data-tool-diff-output]")).toHaveLength(2);
      expect(screen.container.querySelector("[data-ws-replace-group-root]") !== null).toBe(shared);
      expect(
        [...screen.container.querySelectorAll("dt")]
          .filter((term) => term.textContent === "root")
          .map((term) => term.nextElementSibling?.textContent),
      ).toEqual(roots);
    });
  },
);

it("counts implicit and explicit workspace roots as one file", async () => {
  await using screen = await render(
    workSection(
      [replaceEntry("first", "completed", null), replaceEntry("second", "completed", "/repo")],
      false,
    ),
  );
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
});

it("opens both settled edits before a read with one click", async () => {
  const runId = RunId.make("edit-run");
  const first = replaceEntry("first");
  const read: TimelineWorkEntry = {
    id: "read",
    createdAt: first.createdAt,
    label: "Read workspace files",
    tone: "tool",
    toolLifecycleStatus: "completed",
    itemType: "dynamic_tool",
  };
  const rows = deriveMessagesTimelineRows({
    timelineEntries: [first, replaceEntry("second"), read].map((entry) => ({
      kind: "work",
      id: entry.id,
      createdAt: entry.createdAt,
      entry: { ...entry, runId },
    })),
    latestRun: null,
    expandedRunIds: new Set([runId]),
    isWorking: false,
    activeTurnStartedAt: null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });
  const row = rows.find((row) => row.kind === "work" || row.kind === "work-toggle");
  if (row?.kind !== "work" || row.isExpandedToolGroup) throw new Error("Expected direct edits");
  await using screen = await render(workSection([...row.groupedEntries], row.isExpandedToolGroup));
  const group = screen.getByRole("button", { name: /Edited workspace files \(2\)/ });
  await expect.element(group).toBeVisible();
  expect(group.element().textContent).toMatch(/1 file.*\+2.*-2/);
  await group.click();
  expect(screen.container.querySelectorAll("[data-tool-diff-output]")).toHaveLength(2);
});

it.each([false, true])("keeps edit totals after collapse (compact stats: %s)", async (compact) => {
  const full = [replaceEntry("first"), replaceEntry("second")];
  const detail = Atom.make(Effect.succeed({ item: full[0]!.projectedItem!.item }));
  const source: TurnItemSource = {
    detail: vi.fn(() => detail),
    commandOutput: () => {
      throw new Error("Expected tool details");
    },
  };
  const entries = full.map((entry) => {
    const projectedItem = entry.projectedItem!;
    if (projectedItem.item.type !== "dynamic_tool") throw new Error("Expected a tool item");
    const item = {
      ...projectedItem.item,
      input: { truncated: true },
      output: compact ? { ecWsReplace: { path, additions: 1, deletions: 1 } } : null,
      outputOmitted: true,
    };
    return { ...entry, projectedItem: { ...projectedItem, item }, structuredPayload: item };
  });
  await using screen = await render(workSection(entries, false, source));
  const group = screen.getByRole("button", { name: /Edited workspace files \(2\)/ });
  const expectTotals = async () => {
    await expect.element(group.getByText("1 file", { exact: true })).toBeVisible();
    await expect.element(group.getByText("+2", { exact: true })).toBeVisible();
    await expect.element(group.getByText("-2", { exact: true })).toBeVisible();
  };
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  expect(source.detail).not.toHaveBeenCalled();
  if (compact) await expectTotals();
  const label = group.getByText("Edited workspace files (2)", { exact: true });
  await label.click();
  await expect.element(group).toHaveAttribute("aria-expanded", "true");
  await expectTotals();
  await label.click();
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  await expectTotals();
  expect(screen.container.querySelector("[data-tool-diff-output]")).toBeNull();
});

it("retains distinct workspace roots in a collapsed group of projected edits", async () => {
  const path = "src/a.ts";
  const full = ["/repo-a", "/repo-b"].map((root) => replaceEntry(root, "completed", root, path));
  const details = new Map(
    full.map(({ projectedItem }) => [
      projectedItem!.item.id,
      Atom.make(Effect.succeed({ item: projectedItem!.item })),
    ]),
  );
  const source: TurnItemSource = {
    detail: ({ itemId }) => details.get(itemId)!,
    commandOutput: () => {
      throw new Error("Expected tool details");
    },
  };
  const entries = full.map((entry, index) => {
    const projectedItem = entry.projectedItem!;
    if (projectedItem.item.type !== "dynamic_tool") throw new Error("Expected a tool item");
    const item = {
      ...projectedItem.item,
      input: { summary: "Replacement input preview", truncated: true },
      output: {
        ecWsReplace: {
          path,
          root: index === 0 ? "/repo-a" : "/repo-b",
          additions: 1,
          deletions: 1,
        },
      },
      outputOmitted: true,
    };
    return { ...entry, projectedItem: { ...projectedItem, item }, structuredPayload: item };
  });
  await using screen = await render(workSection(entries, false, source));
  const group = screen.getByRole("button", { name: /Edited workspace files \(2\)/ });
  const label = group.getByText("Edited workspace files (2)", { exact: true });
  const expectTotals = async () => {
    await expect.element(group.getByText("2 files", { exact: true })).toBeVisible();
    await expect.element(group.getByText("+2", { exact: true })).toBeVisible();
    await expect.element(group.getByText("-2", { exact: true })).toBeVisible();
  };
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  await expectTotals();
  await label.click();
  await expect.element(group).toHaveAttribute("aria-expanded", "true");
  await label.click();
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  await expectTotals();
});

it("labels a group of interrupted edits as stopped", async () => {
  const entries = ["first", "second"].map((id) => ({
    ...replaceEntry(id),
    label: "Stopped editing workspace files",
    tone: "tool" as const,
    toolLifecycleStatus: "stopped" as const,
  }));
  await using screen = await render(workSection(entries, false));
  await expect
    .element(screen.getByRole("button", { name: /Stopped editing workspace files \(2\)/ }))
    .toBeVisible();
});

it("shows fetched running arguments until the completed edit diff arrives", async () => {
  const first = replaceEntry("first", "completed", root, "src/a.ts");
  const running = replaceEntry("second", "running", root, "src/b.ts");
  const completed = replaceEntry("second", "completed", root, "src/b.ts");
  const summarize = (entry: TimelineWorkEntry): TimelineWorkEntry => {
    const projectedItem = entry.projectedItem;
    if (projectedItem?.item.type !== "dynamic_tool") throw new Error("Expected a tool item");
    const item = {
      ...projectedItem.item,
      input: { truncated: true, summary: "Replacement input preview" },
      output: null,
      outputOmitted: true,
    };
    return { ...entry, projectedItem: { ...projectedItem, item }, structuredPayload: item };
  };
  const live = Promise.withResolvers<OrchestrationV2GetTurnItemResult>();
  const final = Promise.withResolvers<OrchestrationV2GetTurnItemResult>();
  const liveDetail = Atom.make(Effect.promise(() => live.promise));
  const finalDetail = Atom.make(Effect.promise(() => final.promise));
  const source: TurnItemSource = {
    detail: ({ revision }) => (revision === "live" ? liveDetail : finalDetail),
    commandOutput: () => {
      throw new Error("Expected tool details, not command output");
    },
  };

  await using screen = await render(workSection([first, summarize(running)], false, source));
  const group = screen.getByRole("button", { name: /Editing workspace files \(2\)/ });
  expect(group.element().textContent).not.toContain("1 file");
  expect(group.element().textContent).toContain("+1-1");
  await group.click();
  const inspectors = () => screen.container.querySelectorAll("[data-v2-item-inspector]");
  const argNames = () =>
    Array.from(
      inspectors()[1]?.querySelectorAll("[data-tool-call-args] dt") ?? [],
      (dt) => dt.textContent,
    );

  await expect.element(screen.getByText(/Replacement input preview/)).toBeVisible();
  expect(argNames()).toEqual([]);
  expect(screen.container.querySelector("[data-ws-replace-group-root]")).toBeNull();
  live.resolve({ item: running.projectedItem!.item });
  await vi.waitFor(() => expect(argNames()).toEqual(["path", "old", "new"]));
  expect(screen.container.querySelector("[data-ws-replace-group-root]")?.textContent).toContain(
    root,
  );
  expect(inspectors()[1]?.querySelector("[data-tool-diff-output]")).toBeNull();

  expect(group.element().textContent).toContain("2 files");
  expect(group.element().textContent).toContain("+1-1");
  await screen.rerender(workSection([first, summarize(completed)], false, source));
  const header = screen.getByRole("button", { name: /Edited workspace files \(2\)/ });
  expect(
    header.getByText(/Edited workspace files/).element().parentElement?.textContent,
  ).not.toContain("+1");
  expect(header.element().textContent).not.toContain("1 file");
  final.resolve({ item: completed.projectedItem!.item });
  await vi.waitFor(() => {
    expect(
      inspectors()[1]?.querySelector('[data-diff-line-kind="addition"]')?.textContent,
    ).toContain("after");
    expect(argNames()).toEqual([]);
    expect(screen.container.querySelector("[data-ws-replace-group-root]")?.textContent).toContain(
      root,
    );
  });
  await expect.element(header.getByText("+2", { exact: true })).toBeVisible();
  await expect.element(header.getByText("-2", { exact: true })).toBeVisible();
  await expect.element(header.getByText("2 files", { exact: true })).toBeVisible();
});

it("keeps a lone workspace edit as an ordinary disclosure", async () => {
  await using screen = await render(workSection([replaceEntry("single")], false));
  expect(screen.container.querySelector("[data-ws-replace-group-id]")).toBeNull();
  await screen.getByRole("button", { name: /workspace files/i }).click();
  expect(screen.container.querySelectorAll("[data-tool-diff-output]")).toHaveLength(1);
  expect(screen.container.querySelectorAll("[data-tool-call-args] dt")).toHaveLength(1);
});

it.each([false, true])(
  "discloses all edits together in a work group (virtualized: %s)",
  async (virtualized) => {
    const entries = [replaceEntry("first"), replaceEntry("second"), replaceEntry("third")];
    await using screen = await render(workSection(entries, virtualized));
    const group = screen.getByRole("button", { name: /Edited workspace files \(3\)/ });
    await expect.element(group).toHaveAttribute("aria-expanded", "false");
    expect(group.element().textContent).toMatch(/1 file.*\+3.*-3/);
    expect(screen.container.querySelectorAll("[data-tool-diff-output]")).toHaveLength(0);
    await group.click();
    await expect.element(group).toHaveAttribute("aria-expanded", "true");
    expect(screen.container.querySelectorAll("[data-tool-diff-output]")).toHaveLength(3);
    expect(
      Array.from(
        screen.container.querySelectorAll("[data-tool-call-args] dt"),
        (dt) => dt.textContent,
      ),
    ).toEqual(["root"]);
  },
);

it("splits edits at other tools and keeps full arguments for unsuccessful edits", async () => {
  const separator = {
    ...replaceEntry("read"),
    label: "Read results",
    itemType: "command_execution",
  } as const;
  const entries = [
    replaceEntry("good"),
    replaceEntry("failed", "failed"),
    replaceEntry("running", "running"),
    separator,
    replaceEntry("another"),
    replaceEntry("last"),
  ];
  await using screen = await render(workSection(entries, true));
  const group = screen.getByRole("button", { name: /Editing workspace files \(3\)/ });
  await expect.element(group).toBeVisible();
  expect(screen.container.querySelectorAll("[data-ws-replace-group-id]")).toHaveLength(2);
  await group.click();
  expect(screen.container.querySelectorAll("[data-tool-diff-output]")).toHaveLength(1);
  expect(
    Array.from(screen.container.querySelectorAll("[data-tool-call-args]"), (args) =>
      Array.from(args.querySelectorAll("dt"), (dt) => dt.textContent),
    ),
  ).toEqual([["root"], ["path", "old", "new"], ["path", "old", "new"]]);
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
