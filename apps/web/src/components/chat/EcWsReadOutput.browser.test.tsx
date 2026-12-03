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
import { V2ItemInspector } from "./V2ItemInspector";
import type { TurnItemSource } from "./timelineRowContext";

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

it("renders hydrated recorded source with exact whitespace and highlighted line numbers", async () => {
  const full = item({ content: [{ type: "text", text: recorded }] });
  const detail = Atom.make(Effect.succeed({ item: full.item }));
  const source: TurnItemSource = {
    detail: () => detail,
    commandOutput: () => {
      throw new Error("Expected recorded item detail");
    },
  };
  const projectedItem = {
    ...full,
    item: { ...full.item, output: null, outputOmitted: true },
  };
  await using screen = await render(
    <V2ItemInspector projectedItem={projectedItem} environmentId={environmentId} source={source} />,
  );
  await expect.element(screen.getByText(header, { exact: true })).toBeVisible();
  await expect.element(screen.getByText(root, { exact: true })).toBeVisible();
  const code = screen.container.querySelector("[data-ws-read-output]");
  await vi.waitFor(() => {
    expect(code?.querySelector('[data-ws-read-source-line="3"] [style*="color"]')).not.toBeNull();
  });
  expect(code?.querySelector('[data-ws-read-source-line="3"]')?.textContent).toBe(
    "  const a = 1;  ",
  );
  expect(code?.querySelector('[data-ws-read-source-line="4"]')?.textContent).toBe("");
  expect(
    Array.from(code?.querySelectorAll("[aria-hidden]") ?? [], (line) => line.textContent),
  ).toEqual(["3", "4"]);
});

it("renders recorded source for a JSON-string Egress Code wrapper", async () => {
  const input = JSON.stringify({
    ServerName: "eccode",
    ToolName: "ec_ws_read",
    Arguments: { root, path, force: true },
  });
  await using screen = await render(
    <V2ItemInspector
      projectedItem={item(recorded, "completed", input, "call_mcp_tool")}
      environmentId={environmentId}
      hideReadRoot
    />,
  );
  await expect.element(screen.getByText(header, { exact: true })).toBeVisible();
  await expect.element(screen.getByText("force", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(root, { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("path", { exact: true })).not.toBeInTheDocument();
});

it("retains nested roots and unrepresented arguments even for successful reads", async () => {
  const input = { root, force: true, reads: [{ path, root: "/other-workspace" }], max_lines: 50 };
  await using screen = await render(
    <V2ItemInspector
      projectedItem={item(recorded, "completed", input)}
      environmentId={environmentId}
    />,
  );
  await expect.element(screen.getByText("force", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(/other-workspace/)).toBeVisible();
  await expect.element(screen.getByText("max_lines", { exact: true })).toBeVisible();
});

it("shows the recorded symbol kind and declaration range in the source header", async () => {
  const symbolHeader = "src/app.ts [fn build L2-L8] L3-4/10 (typescript, 42B)";
  await using screen = await render(
    <V2ItemInspector
      projectedItem={item(recorded.replace(header, symbolHeader))}
      environmentId={environmentId}
    />,
  );
  await expect.element(screen.getByText(symbolHeader, { exact: true })).toBeVisible();
});

it("preserves a sibling source notice in batch order without expanding that source", async () => {
  const note = "truncated, next_start_line=5";
  const other = "src/other.ts L1-1/1 (typescript, 2B)";
  const mixed = [recorded.replace("42B)", `42B, ${note})`), other + "\n1| x;"].join("\n\n");
  await using screen = await render(
    <V2ItemInspector
      projectedItem={item(mixed)}
      environmentId={environmentId}
      readSliceIndex={1}
    />,
  );
  await expect.element(screen.getByText(note, { exact: true })).toBeVisible();
  const output = screen.container.querySelector("[data-ws-read-output]");
  expect(Array.from(output?.children ?? [], (child) => child.textContent)).toEqual([
    header + note,
    other + "1x;\n",
  ]);
  expect(output?.querySelector('[data-ws-read-source-line="3"]')).toBeNull();
});

it("selects a recorded slice without hiding mixed notices", async () => {
  const other = "src/other.ts L1-1/1 (typescript, 2B)";
  const mixed = [recorded, "permission denied", other + "\n1| x;"].join("\n\n");
  await using screen = await render(
    <V2ItemInspector
      projectedItem={item(mixed)}
      environmentId={environmentId}
      hideReadRoot
      readSliceIndex={2}
    />,
  );
  await expect.element(screen.getByText(other, { exact: true })).toBeVisible();
  await expect.element(screen.getByText("permission denied", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("path", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(root, { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText(header, { exact: true })).not.toBeInTheDocument();
});

it.each([
  ["stub-only", "completed", stub],
  ["failed", "failed", recorded],
] as const)(
  "keeps the original arguments and %s output in the raw inspector",
  async (_label, status, output) => {
    await using screen = await render(
      <V2ItemInspector projectedItem={item(output, status)} environmentId={environmentId} />,
    );
    await expect.element(screen.getByText("path", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText(status === "failed" ? /3\|\s+const a/ : stub))
      .toBeVisible();
    expect(screen.container.querySelector("[data-ws-read-output]")).toBeNull();
  },
);
