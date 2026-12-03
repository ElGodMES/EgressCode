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
      toolName: "ec_ws_read",
      input: { root, path },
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
