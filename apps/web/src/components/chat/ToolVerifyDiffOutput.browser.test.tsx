import "~/index.css";
import {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  type ReviewVerifyDiffResult,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SimpleWorkEntryRow } from "./TimelineWorkEntryRow";
import { V2ItemInspector } from "./V2ItemInspector";
import {
  TimelineRowCtx,
  type TimelineRowSharedState,
  type TimelineWorkEntry,
} from "./timelineRowContext";

vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => false,
  CommandOutputPanel: () => null,
}));

const environmentId = EnvironmentId.make("test");
const threadId = ThreadId.make("thread");
const itemId = TurnItemId.make("verify");

const logLines = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix} line ${index}: "ok"`).join("\n");

const verifyArgs = {
  baseRef: "2fef0f42c448c27887feea36793e4d3c1347bd5a",
  cwd: "C:\\repo",
  paths: ["packages/client-runtime/src/work-log/toolVerifyDiff.ts", "apps/web/src/a.tsx"],
  scopedOnly: true,
};

function verifyResult(overrides: Partial<ReviewVerifyDiffResult> = {}): ReviewVerifyDiffResult {
  return {
    runId: "run-1",
    cwd: "C:\\repo",
    status: "failed",
    startedAt: "2026-12-06T10:00:00.000Z",
    completedAt: "2026-12-06T10:00:14.200Z",
    checks: [
      {
        source: "typecheck",
        status: "passed",
        exitCode: 0,
        durationMs: 8100,
        errorCount: 0,
        warningCount: 0,
        logTail: logLines("tsgo", 180),
      },
      {
        source: "lint",
        status: "failed",
        exitCode: 1,
        durationMs: 2300,
        errorCount: 1,
        warningCount: 2,
        outOfScopeErrorCount: 4,
        logTail: '{"source":"test","status":"passed"}\n' + logLines("oxlint", 12),
      },
      {
        source: "test",
        status: "passed",
        exitCode: 0,
        durationMs: 3800,
        errorCount: 0,
        warningCount: 0,
        logTail: "Test Files  4 passed (4)\n     Tests  31 passed (31)",
      },
    ],
    diagnostics: Array.from({ length: 10 }, (_, index) => ({
      id: `lint-${index}`,
      source: "lint" as const,
      severity: index === 0 ? ("error" as const) : ("warning" as const),
      file: `apps/web/src/components/chat/VeryLongComponentNameForWrapping${index}.tsx`,
      line: 12 + index,
      column: 3,
      code: "no-unused-vars",
      message: `Variable "unusedValue${index}" is declared but never read.`,
    })),
    truncated: false,
    ...overrides,
  };
}

/** The output from the bug report: an ACP text envelope cut to its last 8,000 characters. */
const picturedOutput =
  "[Earlier output truncated]\n\n" +
  JSON.stringify([{ type: "text", text: JSON.stringify(verifyResult()) }]).slice(-8_000);

function verifyItem(
  output: unknown,
  status: OrchestrationV2TurnItem["status"] = "completed",
  args: Record<string, unknown> = verifyArgs,
): OrchestrationV2ProjectedTurnItem {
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
      title: "Verified the diff",
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-12-06T10:00:15Z"),
      type: "dynamic_tool",
      toolName: "call_mcp_tool",
      input: { ServerName: "eccode", ToolName: "ec_verify_diff", Arguments: args },
      output,
    },
  };
}

const argLabels = (container: Element) =>
  Array.from(container.querySelectorAll("[data-tool-call-args] dt"), (label) => label.textContent);

const card = (container: Element) => container.querySelector("[data-tool-verify-diff-output]");

it("replaces the pictured truncated ACP output with a card of the surviving checks", async () => {
  await using screen = await render(
    <V2ItemInspector projectedItem={verifyItem(picturedOutput)} environmentId={environmentId} />,
  );
  expect(picturedOutput).not.toContain('\\"status\\":\\"failed\\",\\"startedAt');
  const verify = card(screen.container);
  expect(verify?.getAttribute("data-tool-verify-diff-output")).toBe("failed");
  expect(argLabels(screen.container)).toEqual(["cwd", "paths"]);
  expect(screen.container.textContent).not.toContain('\\"source\\"');
  const header = verify?.querySelector("[data-tool-verify-header]")?.textContent ?? "";
  for (const label of [
    "Failed",
    "status cut off",
    "1/2 checks passed",
    "base=2fef0f42c448",
    "scoped",
  ]) {
    expect(header).toContain(label);
  }
  // The lint failure makes the run failed, but the card says the overall status was cut off.
  expect(verify?.querySelector("[data-tool-verify-notice]")?.textContent).toContain(
    "including the overall status",
  );
  const checks = Array.from(verify?.querySelectorAll("[data-tool-verify-check]") ?? [], (row) =>
    row.getAttribute("data-tool-verify-check"),
  );
  expect(checks).toEqual(["lint", "test"]);
  expect(verify?.querySelector('[data-tool-verify-check="lint"]')?.textContent).toContain(
    "1 error · 2 warnings · 4 out of scope · exit 1 · 2.3s",
  );
  // Logs and the cut-off log stay collapsed: diagnostics already explain the lint failure.
  expect(verify?.querySelectorAll("[data-tool-verify-log]")).toHaveLength(0);
  expect(verify?.querySelector("[data-tool-verify-partial-log]")).not.toBeNull();
  expect(verify?.querySelectorAll("[data-tool-verify-diagnostic]")).toHaveLength(10);
});

it("shows an intact failed run and opens a log no diagnostic explains", async () => {
  const result = verifyResult({
    checks: [
      {
        source: "typecheck",
        status: "failed",
        exitCode: 2,
        durationMs: 640,
        errorCount: 0,
        warningCount: 0,
        logTail: "error TS2307: Cannot find module './missing'.\nFound 1 error.",
      },
      { ...verifyResult().checks[2]!, status: "skipped", durationMs: 0 },
    ],
    diagnostics: [],
  });
  await using screen = await render(
    <V2ItemInspector
      projectedItem={verifyItem({
        content: [{ type: "text", text: JSON.stringify(result) }],
      })}
      environmentId={environmentId}
    />,
  );
  const verify = card(screen.container);
  expect(verify?.querySelector("[data-tool-verify-notice]")).toBeNull();
  expect(verify?.querySelector("[data-tool-verify-header]")?.textContent).not.toContain(
    "status cut off",
  );
  expect(verify?.querySelector("[data-tool-verify-header]")?.textContent).toContain("14s");
  const log = verify?.querySelector("[data-tool-verify-log]");
  expect(log?.textContent).toBe("error TS2307: Cannot find module './missing'.\nFound 1 error.");
  expect(log && getComputedStyle(log).whiteSpace).toBe("pre-wrap");
  const toggle = screen.getByRole("button", { name: "Log" }).first();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  expect(toggle.element().getAttribute("aria-controls")).toBe(log?.id);
  (toggle.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  expect(verify?.querySelector("[data-tool-verify-log]")).toBeNull();
  expect(verify?.querySelector('[data-tool-verify-check="test"]')?.textContent).toContain(
    "Skipped",
  );
});

it("keeps raw output and every argument when the call failed or is unreadable", async () => {
  await using failed = await render(
    <V2ItemInspector
      projectedItem={verifyItem(JSON.stringify(verifyResult()), "failed")}
      environmentId={environmentId}
    />,
  );
  expect(card(failed.container)).toBeNull();
  expect(argLabels(failed.container)).toEqual(Object.keys(verifyArgs));
  await using unreadable = await render(
    <V2ItemInspector
      projectedItem={verifyItem("[Earlier output truncated]\n\nverification log only")}
      environmentId={environmentId}
    />,
  );
  expect(card(unreadable.container)).toBeNull();
  expect(unreadable.container.querySelector("pre")?.textContent).toContain("log only");
});

it("expands from the work log and toggles logs without collapsing the row", async () => {
  const projectedItem = verifyItem(picturedOutput);
  const workEntry = {
    id: "acp-verify",
    createdAt: "2026-12-06T10:00:15Z",
    label: "Verified the diff",
    tone: "tool",
    itemType: "dynamic_tool",
    toolTitle: "Verified the diff",
    toolData: { kind: "read", paths: ["C:\\repo"] },
    structuredPayload: projectedItem.item,
    projectedItem,
  } satisfies TimelineWorkEntry;
  const state = {
    activeThreadEnvironmentId: environmentId,
    threadRef: null,
    timestampFormat: "locale",
  } satisfies Partial<TimelineRowSharedState>;
  await using screen = await render(
    <TimelineRowCtx value={state as TimelineRowSharedState}>
      <SimpleWorkEntryRow workEntry={workEntry} workspaceRoot="C:\repo" />
    </TimelineRowCtx>,
  );
  await screen.getByRole("button").first().click();
  await expect.element(screen.getByText("1/2 checks passed")).toBeVisible();
  await screen.getByRole("button", { name: "Log", exact: true }).first().click();
  await expect.element(screen.getByText("oxlint line 11", { exact: false })).toBeVisible();
  expect(screen.container.querySelectorAll("[data-tool-verify-diff-output]")).toHaveLength(1);
});

it("keeps long non-SHA baseRef intact and preserves unshown baseRef/scopedOnly args", async () => {
  const item = verifyItem(JSON.stringify(verifyResult()), "completed", {
    baseRef: "origin/release-2026",
    scopedOnly: false,
    paths: ["src/a.ts"],
  });
  await using screen = await render(
    <V2ItemInspector projectedItem={item} environmentId={environmentId} />,
  );
  const header =
    card(screen.container)?.querySelector("[data-tool-verify-header]")?.textContent ?? "";
  expect(header).toContain("base=origin/release-2026");
  expect(header).not.toContain("scoped");
  expect(argLabels(screen.container)).toEqual(["scopedOnly", "paths"]);

  const blankBase = verifyItem(JSON.stringify(verifyResult()), "completed", {
    baseRef: "",
    scopedOnly: true,
  });
  await using blankScreen = await render(
    <V2ItemInspector projectedItem={blankBase} environmentId={environmentId} />,
  );
  expect(argLabels(blankScreen.container)).toEqual(["baseRef"]);
});

it("opens failed check log when only warning diagnostics exist and handles duplicate keys", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const duplicate = verifyResult({
      checks: [
        {
          source: "lint",
          status: "failed",
          exitCode: 1,
          durationMs: 200,
          errorCount: 0,
          warningCount: 1,
          logTail: "lint failed without error diagnostic",
        },
        {
          source: "lint",
          status: "passed",
          exitCode: 0,
          durationMs: 100,
          errorCount: 0,
          warningCount: 0,
          logTail: "second lint pass",
        },
      ],
      diagnostics: [
        {
          id: "dup-1",
          source: "lint",
          severity: "warning",
          file: "src/a.ts",
          message: "first warning",
        },
        {
          id: "dup-1",
          source: "lint",
          severity: "info",
          file: "src/b.ts",
          message: "second info",
        },
      ],
    });
    await using screen = await render(
      <V2ItemInspector
        projectedItem={verifyItem(JSON.stringify(duplicate))}
        environmentId={environmentId}
      />,
    );
    const verify = card(screen.container);
    expect(verify?.querySelectorAll("[data-tool-verify-check]")).toHaveLength(2);
    expect(verify?.querySelectorAll("[data-tool-verify-diagnostic]")).toHaveLength(2);
    expect(verify?.querySelector("[data-tool-verify-log]")?.textContent).toBe(
      "lint failed without error diagnostic",
    );
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("same key");
  } finally {
    errorSpy.mockRestore();
  }
});

it("wraps the card in a 260px panel in both themes", async () => {
  const container = document.createElement("div");
  container.style.width = "260px";
  await using screen = await render(
    <V2ItemInspector projectedItem={verifyItem(picturedOutput)} environmentId={environmentId} />,
    { container },
  );
  await screen.getByRole("button", { name: "Log from an earlier check" }).click();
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
