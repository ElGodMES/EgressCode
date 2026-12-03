import "~/index.css";
import {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { WorkGroupSection } from "./TimelineWorkGroupRows";
import { userEvent } from "vite-plus/test/browser";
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

const root = "/workspace";
const path = "src/app.ts";
const header = "src/app.ts L3-4/10 (typescript, 42B)";
const recorded = header + "\n3|   const a = 1;  \n4| ";
const stub = "src/app.ts: already read earlier in this run at L3-L4; pass force: true to re-read";

function item(
  output: unknown,
  status: OrchestrationV2ProjectedTurnItem["item"]["status"] = "completed",
  input: unknown = { root, path },
  toolName = "ec_ws_read",
) {
  const threadId = ThreadId.make("thread");
  const itemId = TurnItemId.make("read");
  return {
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
      input,
      output,
    },
  } satisfies OrchestrationV2ProjectedTurnItem;
}

const environmentId = EnvironmentId.make("test");

function entry(
  id: string,
  projectedItem: OrchestrationV2ProjectedTurnItem = item(recorded),
): TimelineWorkEntry {
  const itemId = TurnItemId.make(id);
  const payload = { ...projectedItem.item, id: itemId };
  return {
    id,
    createdAt: "2026-11-09T00:00:00Z",
    itemType: "dynamic_tool",
    tone: "tool",
    label: "Read workspace file",
    toolLifecycleStatus: payload.status === "failed" ? "failed" : "completed",
    structuredPayload: payload,
    projectedItem: { ...projectedItem, item: payload, sourceItemId: itemId },
  };
}

function section(
  entries: TimelineWorkEntry[],
  origins: string[],
  expanded = false,
  source?: TurnItemSource,
) {
  const state: Partial<TimelineRowSharedState> = {
    activeThreadEnvironmentId: environmentId,
    threadRef: null,
    workspaceRoot: root,
    timestampFormat: "locale",
    pendingApprovals: new Map(),
    onToggleWorkEntry: () => {},
    workGroupViewState: { scrollPositions: new Map(), expandedEntries: new Set() },
    ...(source ? { turnItemSource: source } : {}),
  };
  return (
    <TimelineRowCtx value={state as TimelineRowSharedState}>
      <WorkGroupSection
        anchorKey="activity"
        groupedEntries={entries}
        isExpandedToolGroup={expanded}
        {...(origins.length
          ? {
              workspaceReadRunIdByEntryId: new Map(
                entries.map((entry, i) => [entry.id, origins[i]!]),
              ),
            }
          : {})}
      />
    </TimelineRowCtx>
  );
}

it.each([false, true])(
  "opens one compact read group by keyboard (virtualized: %s)",
  async (expanded) => {
    const first = entry("first");
    const second = entry(
      "second",
      item(recorded.replace("L3-4", "L7-8").replace("3|", "7|").replace("4|", "8|")),
    );
    await using screen = await render(section([first, second], ["origin", "origin"], expanded));
    const group = screen.getByRole("button", { name: /Read workspace files \(2\)/ });
    expect(
      group.element().closest("[data-ws-read-group-id]")?.getAttribute("data-work-entry-id"),
    ).toBe("ec-ws-read-group:origin");
    await expect.element(group.getByText("1 file", { exact: true })).toBeVisible();
    expect(screen.container.querySelector("[data-ws-read-output]")).toBeNull();
    group.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(group).toHaveAttribute("aria-expanded", "true");
    const chip = screen.getByRole("button", { name: /^src\/app\.ts.*7/ });
    chip.element().focus();
    await userEvent.keyboard(" ");
    await expect.element(chip).toHaveAttribute("aria-pressed", "true");
    await expect.element(group).toHaveAttribute("aria-expanded", "true");
    expect(screen.container.querySelector('[data-ws-read-source-line="7"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-ws-read-source-line="3"]')).toBeNull();
    expect(screen.container.querySelector("[data-tool-call-args] dt")).toBeNull();
  },
);

it.each([[["one"]], [["one", "two"]], [[]]] as [string[]][])(
  "keeps unverified or split reads ordinary (%j)",
  async (origins) => {
    const entries = origins.length === 1 ? [entry("first")] : [entry("first"), entry("second")];
    await using screen = await render(section(entries, origins));
    expect(screen.container.querySelector("[data-ws-read-group-id]")).toBeNull();
    const first = screen.container.querySelector<HTMLElement>('[data-work-entry-id="first"]');
    expect(first).toHaveAttribute("aria-expanded", "false");
    first?.click();
    await expect.element(screen.getByText(header, { exact: true })).toBeVisible();
    expect(first?.querySelector('button[aria-label^="Preview "]')).toBeNull();
  },
);

it("hydrates only on expansion and preserves roots for raw or cross-root reads", async () => {
  const fetched = item(recorded);
  const detail = Atom.make(Effect.succeed({ item: fetched.item }));
  const source: TurnItemSource = {
    detail: vi.fn(() => detail),
    commandOutput: () => {
      throw new Error("Expected recorded item detail");
    },
  };
  await using screen = await render(
    section(
      [
        entry("first", {
          ...fetched,
          item: { ...fetched.item, output: null, outputOmitted: true },
        }),
        entry("second", item(recorded, "completed", { root: "/another", path })),
        entry("stub", item(stub)),
        entry("failed", item("Cannot read file", "failed")),
      ],
      ["first", "first", "first", "first"],
      false,
      source,
    ),
  );
  const group = screen.getByRole("button", { name: /Read workspace files \(4\)/ });
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  expect(source.detail).not.toHaveBeenCalled();
  await group.click();
  await expect.element(group.getByText("2 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(header, { exact: true })).toBeVisible();
  const details = () =>
    Array.from(
      screen.container.querySelectorAll("[data-tool-call-args] dt"),
      (node) => node.textContent,
    );
  expect(details()).toContain("root");
  await screen.getByRole("button", { name: "Read workspace file (3)" }).click();
  await expect.element(screen.getByText(stub)).toBeVisible();
  expect(details()).toContain("root");
  await screen.getByRole("button", { name: "Read workspace file (4)" }).click();
  await expect.element(screen.getByText("Cannot read file")).toBeVisible();
  expect(details()).toContain("root");
});

it("selects by recorded block position even when the request order differs", async () => {
  const other = "src/other.ts L1-1/1 (typescript, 2B)";
  const output = [recorded, "permission denied", other + "\n1| x;"].join("\n\n");
  await using screen = await render(
    section(
      [
        entry(
          "batch",
          item(output, "completed", { root, reads: [{ path: "src/other.ts" }, { path }] }),
        ),
        entry("next"),
      ],
      ["batch", "batch"],
    ),
  );
  await screen.getByRole("button", { name: /Read workspace files \(2\)/ }).click();
  await screen.getByRole("button", { name: /^src\/other\.ts/ }).click();
  await expect.element(screen.getByText(other, { exact: true })).toBeVisible();
  await expect.element(screen.getByText("permission denied", { exact: true })).toBeVisible();
  expect(screen.container.querySelector('[data-ws-read-source-line="3"]')).toBeNull();
});

it("does not fetch a read that arrives after a group is collapsed", async () => {
  const fetched = item(recorded);
  const detail = vi.fn(() => Atom.make(Effect.succeed({ item: fetched.item })));
  const source: TurnItemSource = {
    detail,
    commandOutput: () => {
      throw new Error("Expected recorded item detail");
    },
  };
  const entries = [entry("first"), entry("second")];
  await using screen = await render(section(entries, ["first", "first"], false, source));
  const group = screen.getByRole("button", { name: /Read workspace files \(2\)/ });
  await group.click();
  await expect.element(group).toHaveAttribute("aria-expanded", "true");
  await group.click();
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  const omitted = entry("third", {
    ...fetched,
    item: { ...fetched.item, output: null, outputOmitted: true },
  });
  await screen.rerender(section([...entries, omitted], ["first", "first", "first"], false, source));
  const updated = screen.getByRole("button", { name: /Read workspace files \(3\)/ });
  await expect.element(updated).toHaveAttribute("aria-expanded", "false");
  expect(detail).not.toHaveBeenCalled();
  await updated.click();
  expect(detail).toHaveBeenCalled();
});

it("counts equivalent relative paths once and retains the current-file action", async () => {
  const entries = [
    entry("first", item(recorded, "completed", { root, path: "./src/app.ts" })),
    entry("second"),
  ];
  await using screen = await render(section(entries, ["first", "first"]));
  const group = screen.getByRole("button", { name: /Read workspace files \(2\)/ });
  await expect.element(group.getByText("1 file", { exact: true })).toBeVisible();
  await group.click();
  await expect.element(screen.getByRole("button", { name: /^Preview src\/app\.ts/ })).toBeVisible();
});

it("preserves a shared filesystem root when a read spells it with a dot segment", async () => {
  const entries = [
    entry("first", item(recorded, "completed", { root: "/", path })),
    entry("second", item(recorded, "completed", { root: "/.", path })),
  ];
  await using screen = await render(section(entries, ["first", "first"]));
  const group = screen.getByRole("button", { name: /Read workspace files \(2\)/ });
  expect(group.element().textContent).toContain("1 file");
  await group.click();
  await expect.element(screen.getByText("/", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^Preview src\/app\.ts/ })).toBeVisible();
});
