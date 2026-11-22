import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback } from "gt-i18n";

import {
  normalizeCompactToolLabel,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolGroupSummaryKind,
  toolItemForDisplay,
  type WorkLogPresentationEntry,
  workEntryHiddenByToolCallVisibility,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
  workEntryToolInput,
} from "./presentation.js";

function commandItem(
  fields: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make("command"),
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
    updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
    type: "command_execution",
    input: 'rg "command not found"',
    ...fields,
  };
}

describe("workEntryIndicatesToolFailure", () => {
  const base = {
    id: "w1",
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
  };

  it.each([
    [{ exitCode: 2 }, true],
    [{ output: "sh: missing-command: command not found" }, true],
    [{ output: `${"x".repeat(32_768)} command not found` }, false],
  ] as const)(
    "preserves command failure state after removing displayed output: %j",
    (fields, failed) => {
      const structuredPayload = commandItem(fields);
      const entry: WorkLogPresentationEntry = {
        ...base,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        structuredPayload,
      };
      expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(failed);
      expect(JSON.stringify(toolItemForDisplay(structuredPayload))).not.toContain('"output":');
    },
  );

  it.each([
    "logs/app.log:12: Error: ENOENT: no such file or directory",
    "fixtures/ci.txt:3: Process exited with exit code 2",
  ])("trusts a zero exit code over failure text in the output and command: %s", (output) => {
    const entry: WorkLogPresentationEntry = {
      ...base,
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
      command: 'rg -n "ENOENT|exit code" logs fixtures',
      structuredPayload: commandItem({ output, exitCode: 0, outputIndicatesFailure: true }),
    };
    expect(workEntryIndicatesToolFailure(entry)).toBe(false);
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
  });

  it("ignores failure phrases in reasoning text", () => {
    const entry: WorkLogPresentationEntry = {
      ...base,
      label: "Thinking",
      tone: "thinking",
      itemType: "reasoning",
      toolLifecycleStatus: "completed",
      detail: "That exit code 2 is just from listing the deleted directory, which is expected.",
    };
    expect(workEntryIndicatesToolFailure(entry)).toBe(false);
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
  });

  it("does not treat error text in a command as rendered failure", () => {
    const entry = {
      ...base,
      label: "Ran command",
      tone: "tool",
      toolLifecycleStatus: "completed",
      command: 'rg "file not found"',
      detail: "Found 3 matches",
    } satisfies WorkLogPresentationEntry;

    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);

    expect(workEntryIndicatesToolFailure(entry)).toBe(true);
    expect(workEntryDisplayIndicatesToolFailure({ ...entry, detail: "File not found" })).toBe(true);
  });
});

describe("resolveWorkEntryToolPresentation", () => {
  it.each([
    ["mcp__eccode__ec_ws_search", "ec ws search"],
    ["mcp::eccode::ec_ws_map complete", "ec ws map"],
  ])("removes the MCP namespace from the compact label %s", (label, expected) => {
    expect(normalizeCompactToolLabel(label)).toBe(expected);
  });

  it("recognizes a persisted checklist name in the tool identity, title, or label", () => {
    const name = "mcp__eccode__ec_checklist";
    const item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> = {
      id: TurnItemId.make("checklist"),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: name,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
      type: "dynamic_tool",
      toolName: "Tool",
      input: null,
    };
    const wrappedInput = {
      ServerName: "eccode",
      ToolName: "ec_checklist",
      Arguments: { action: "read" },
      toolSummary: "Read checklist",
    };
    const entries: Array<Parameters<typeof resolveWorkEntryToolPresentation>[0]> = [
      { label: name },
      { label: "Tool call", toolTitle: name },
      { label: "Tool call", toolData: { toolName: name } },
      { label: "Tool call", structuredPayload: { ...item, toolName: name, title: null } },
      { label: "Tool call", structuredPayload: item },
      {
        label: "Running call_mcp_tool",
        structuredPayload: {
          ...item,
          toolName: "Running call_mcp_tool",
          title: "Running call_mcp_tool",
          input: wrappedInput,
        },
      },
      { label: "Running call_mcp_tool", detail: JSON.stringify(wrappedInput) },
    ];
    for (const entry of entries) {
      expect(resolveWorkEntryToolPresentation(entry, "completed")?.displayName).toBe(
        "Updated the checklist",
      );
    }
    expect(workEntryToolInput(entries[5]!)).toEqual({ action: "read" });
    expect(
      resolveWorkEntryToolPresentation({
        label: name,
        structuredPayload: { ...item, toolName: "weather.ec_checklist" },
      }),
    ).toBeNull();
  });

  it("shows returned MCP errors as failures even in the live activity row", () => {
    const entry: WorkLogPresentationEntry = {
      id: "clone",
      createdAt: "2026-09-19T00:00:00.000Z",
      tone: "tool",
      label: "eccode.ec_project_clone",
      toolLifecycleStatus: "inProgress",
      itemType: "dynamic_tool",
      toolData: { output: { isError: true } },
    };
    expect(resolveWorkEntryToolPresentation(entry)?.displayName).toBe(
      "Failed to clone a repository",
    );
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(true);
    const childFailure = {
      ...entry,
      label: "eccode.task_status",
      toolLifecycleStatus: "completed" as const,
      toolData: { output: { taskId: "child", status: "failed", summary: "command not found" } },
    };
    expect(workEntryDisplayIndicatesToolFailure(childFailure)).toBe(false);
  });
  it.each([
    "mcp__t3-code__preview_click",
    "mcp__ec_code__preview_click",
    "mcp__eccode__preview_click",
    "eccode.preview_click",
    "eccode · preview_click completed",
    "ec_code/preview_click",
    "preview_click",
  ])("recognizes browser tool names across providers: %s", (label) => {
    expect(resolveWorkEntryToolPresentation({ label })).toEqual({
      displayName: "Clicking in the preview browser",
      icon: "browser",
    });
  });

  it("uses structured MCP identity when the provider supplies a custom title", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "Tool call complete",
        toolTitle: "Inspect the current page",
        toolData: { server: "eccode", tool: "preview_snapshot", result: { title: "Example" } },
      }),
    ).toEqual({ displayName: "Taking a snapshot of the preview page", icon: "browser" });
  });

  it("uses the summary's state only when the provider omitted a lifecycle status", () => {
    const entry = { label: "eccode.preview_click" };
    expect(resolveWorkEntryToolPresentation(entry, "inProgress")?.displayName).toBe(
      "Clicking in the preview browser",
    );
    expect(resolveWorkEntryToolPresentation(entry, "completed")?.displayName).toBe(
      "Clicked in the preview browser",
    );
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "completed" }, "inProgress")
        ?.displayName,
    ).toBe("Clicked in the preview browser");
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "failed" }, "completed")
        ?.displayName,
    ).toBe("Failed to click in the preview browser");
  });

  it.each([
    ["https://github.com/acme/web/pull/7", "PR #7"],
    ["https://gitlab.com/acme/web/-/merge_requests/7", "MR #7"],
  ])("names a linked change request with its host's term (%s)", (url, target) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "eccode.link_pull_request",
        toolLifecycleStatus: "completed",
        toolData: { arguments: { url } },
      })?.displayName,
    ).toMatch(new RegExp(` ${target}$`));
  });

  it("does not brand unknown tools or another server's matching tool name", () => {
    for (const label of [
      "mcp__github__preview_click",
      "eccode.unknown_tool",
      "eccode.toString",
      "Search files",
    ]) {
      expect(resolveWorkEntryToolPresentation({ label })).toBeNull();
    }
    expect(
      resolveWorkEntryToolPresentation({
        label: "preview_click",
        toolData: { server: "another-server", tool: "preview_click" },
      }),
    ).toBeNull();
  });

  it("localizes every PR and CI MCP tool row across lifecycle states and host-specific targets", () => {
    const tools = [
      [
        "pull_request_read",
        "Reading a pull request",
        "Read a pull request",
        "Failed to read a pull request",
      ],
      [
        "pull_request_list",
        "Listing pull requests",
        "Listed pull requests",
        "Failed to list pull requests",
      ],
      [
        "pull_request_create",
        "Opening a pull request",
        "Opened a pull request",
        "Failed to open a pull request",
      ],
      [
        "pull_request_update",
        "Updating a pull request",
        "Updated a pull request",
        "Failed to update a pull request",
      ],
      [
        "pull_request_respond",
        "Responding on a pull request",
        "Responded on a pull request",
        "Failed to respond on a pull request",
      ],
      [
        "pull_request_review",
        "Reviewing a pull request",
        "Reviewed a pull request",
        "Failed to review a pull request",
      ],
      [
        "pull_request_merge",
        "Merging a pull request",
        "Merged a pull request",
        "Failed to merge a pull request",
      ],
      ["ci_logs", "Reading CI logs", "Read CI logs", "Failed to read CI logs"],
      ["ci_rerun", "Re-running CI", "Re-ran CI", "Failed to re-run CI"],
    ] as const;

    for (const [toolName, running, completed, failed] of tools) {
      let resolvedCalls = 0;
      const countResolve = (<T extends string | null | undefined>(
        encodedMsg: T,
        options?: Parameters<typeof mFallback>[1],
      ) => {
        resolvedCalls += 1;
        return mFallback(encodedMsg, options);
      }) satisfies typeof mFallback;
      expect(
        resolveWorkEntryToolPresentation(
          { label: `mcp__eccode__${toolName}`, toolLifecycleStatus: "inProgress" },
          undefined,
          countResolve,
        ),
        toolName,
      ).toEqual({ displayName: running, icon: "pull-request" });
      expect(
        resolveWorkEntryToolPresentation(
          { label: `eccode.${toolName}`, toolLifecycleStatus: "completed" },
          undefined,
          countResolve,
        )?.displayName,
        toolName,
      ).toBe(completed);
      expect(
        resolveWorkEntryToolPresentation(
          { label: `eccode.${toolName}`, toolLifecycleStatus: "failed" },
          undefined,
          countResolve,
        )?.displayName,
        toolName,
      ).toBe(failed);
      expect(resolvedCalls, toolName).toBe(3);
    }

    const baseDynamicItem: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> = {
      id: TurnItemId.make("pr-item"),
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
      updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
      type: "dynamic_tool",
      toolName: "mcp__eccode__pull_request_respond",
      input: { url: "https://github.com/acme/web/pull/42" },
    };

    expect(
      resolveWorkEntryToolPresentation({
        label: "Tool call",
        toolLifecycleStatus: "completed",
        structuredPayload: baseDynamicItem,
      })?.displayName,
    ).toBe("Responded on PR #42");

    expect(
      resolveWorkEntryToolPresentation({
        label: "eccode.pull_request_merge",
        toolLifecycleStatus: "completed",
        toolData: {
          arguments: { url: "https://gitlab.com/acme/web/-/merge_requests/7", stack: true },
        },
      })?.displayName,
    ).toBe("Merged MR #7");

    expect(
      resolveWorkEntryToolPresentation({
        label: "eccode.pull_request_read",
        toolLifecycleStatus: "inProgress",
        toolData: { arguments: { number: 19 } },
      })?.displayName,
    ).toBe("Reading PR #19");

    // CI tools intentionally keep CI domain prominence rather than collapsing to PR #N.
    expect(
      resolveWorkEntryToolPresentation({
        label: "eccode.ci_logs",
        toolLifecycleStatus: "inProgress",
        toolData: { arguments: { number: 42 } },
      })?.displayName,
    ).toBe("Reading CI logs");
    expect(
      resolveWorkEntryToolPresentation({
        label: "eccode.ci_rerun",
        toolLifecycleStatus: "completed",
        toolData: { arguments: { url: "https://github.com/acme/web/pull/42" } },
      })?.displayName,
    ).toBe("Re-ran CI");
  });

  it("summarizes PR and CI work groups with the pull-request icon and partial-refusal failure state", () => {
    const entries: WorkLogPresentationEntry[] = [
      {
        id: "pr-1",
        createdAt: "2026-09-19T00:00:00.000Z",
        tone: "tool",
        label: "mcp__eccode__pull_request_create",
        itemType: "dynamic_tool",
        toolLifecycleStatus: "completed",
        toolData: { input: { title: "feat: add PR tools" }, output: { number: 12, created: true } },
      },
      {
        id: "ci-1",
        createdAt: "2026-09-19T00:00:01.000Z",
        tone: "tool",
        label: "mcp__eccode__ci_rerun",
        itemType: "dynamic_tool",
        toolLifecycleStatus: "completed",
        toolData: {
          input: { number: 12 },
          output: {
            checks: [
              { name: "unit", rerun: true },
              { name: "external", rerun: false },
            ],
          },
        },
      },
    ];

    expect(toolGroupSummaryKind(entries)).toBe("pull-request");
    expect(summarizeToolGroup(entries)).toEqual({
      summary: "Opened 1 pull request and re-ran 1 check, 1 refused",
      hasFailure: true,
    });
  });

  it("hides internal provider schema reads even under showAll unless failed or inside that workspace", () => {
    const schemaPath = "/home/dev/.ec/userdata/providers/antigravity/mcp/eccode/ec_ws_read.json";
    const schemaEntry: WorkLogPresentationEntry = {
      id: "schema-read",
      createdAt: "2026-09-19T00:00:00.000Z",
      tone: "tool",
      label: `Read ${schemaPath}`,
      itemType: "dynamic_tool",
      toolLifecycleStatus: "completed",
      toolData: { toolName: "Running client_view_file", input: { AbsolutePath: schemaPath } },
    };
    expect(workEntryHiddenByToolCallVisibility(schemaEntry, "showAll", "/workspace/app")).toBe(
      true,
    );
    expect(
      workEntryHiddenByToolCallVisibility(
        schemaEntry,
        "showAll",
        "/home/dev/.ec/userdata/providers",
      ),
    ).toBe(false);
    expect(
      workEntryHiddenByToolCallVisibility(
        { ...schemaEntry, toolLifecycleStatus: "failed" },
        "showAll",
        "/workspace/app",
      ),
    ).toBe(false);
    expect(
      workEntryHiddenByToolCallVisibility(
        { ...schemaEntry, detail: "File not found" },
        "showAll",
        "/workspace/app",
      ),
    ).toBe(false);
    expect(
      workEntryHiddenByToolCallVisibility(
        {
          id: "schema-cmd-failed",
          createdAt: "2026-09-19T00:00:00.000Z",
          tone: "tool",
          label: `cat ${schemaPath}`,
          itemType: "command_execution",
          toolLifecycleStatus: "completed",
          structuredPayload: commandItem({ input: `cat ${schemaPath}`, exitCode: 2 }),
        },
        "showAll",
        "/workspace/app",
      ),
    ).toBe(false);
  });
});
