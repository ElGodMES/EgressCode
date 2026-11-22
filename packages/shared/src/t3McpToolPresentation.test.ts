import { describe, expect, it } from "vite-plus/test";

import { resolveExportDynamicToolLabel } from "./conversationExport.ts";
import {
  EC_MCP_TOOL_NAMES,
  isEcMcpServerName,
  parseMcpQualifiedToolName,
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  resolveT3McpToolPresentation,
  unwrapMcpWrapperToolCall,
  unwrapMcpWrapperToolDetail,
} from "./t3McpToolPresentation.ts";

describe("parseMcpQualifiedToolName", () => {
  it("recognizes every EC MCP server alias and Hermes hash variant", () => {
    for (const alias of [
      "eccode",
      "ec_code",
      "eccode-direct",
      "ec_code_direct",
      "egress-code",
      "egress_code",
      "egresscode",
      "t3-code",
      "t3_code",
      "t3code",
      "t3-code-direct",
      "t3_code_direct",
      "editor_ec_code_1234abcd",
      "editor_eccode_1234abcd",
    ]) {
      expect(isEcMcpServerName(alias), alias).toBe(true);
      expect(parseMcpQualifiedToolName(`mcp__${alias}__ec_ws_search`), alias).toEqual({
        server: alias,
        tool: "ec_ws_search",
        isEcServer: true,
      });
    }
    expect(isEcMcpServerName("other")).toBe(false);
  });

  it.each([
    ["mcp__eccode__ec_ws_search", "eccode", "ec_ws_search", true],
    ["mcp::Egress_Code::ec_ws_map", "Egress_Code", "ec_ws_map", true],
    ["mcp__editor_eccode_1234abcd__ec_checklist", "editor_eccode_1234abcd", "ec_checklist", true],
    ["mcp::other::get_weather", "other", "get_weather", false],
  ])("parses %s", (name, server, tool, isEcServer) => {
    expect(parseMcpQualifiedToolName(name)).toEqual({ server, tool, isEcServer });
  });

  it.each([
    "mcp__eccode__",
    "mcp__   __ec_ws_search",
    "mcp::eccode::ec_ws_search()",
    "mcp__eccode__-ec_ws_map",
  ])("rejects an invalid server or tool identifier in %s", (name) => {
    expect(parseMcpQualifiedToolName(name)).toBeNull();
  });
});

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of EC_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__ec_code__",
        "mcp__eccode__",
        "mcp::eccode::",
        "t3-code.",
        "eccode.",
        "eccode-direct.",
        "mcp__ec_code_direct__",
        "ec_code/",
        "eccode:",
        "mcp_t3-code_",
        "mcp_eccode_",
        "mcp_ec_code_",
        "Egress Code ",
        "eccode · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveT3McpToolPresentation("eccode-thread_opencode2-adapter_delegate_task")?.displayName,
    ).toBe("Delegate a child task");
    expect(resolveT3McpToolPresentation("eccode-thread_opencode2-adapter_not_a_tool")).toBeNull();
  });
});

describe("resolveT3McpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolveT3McpToolDefinition("mcp__t3-code__preview_act", { action: "type" })?.labels,
    ).toEqual(resolveT3McpToolDefinition("preview_type")?.labels);
    expect(resolveT3McpToolDefinition("ec_thread_transfer", { action: "fork" })?.displayName).toBe(
      resolveT3McpToolDefinition("ec_thread_fork")?.displayName,
    );
    expect(resolveT3McpToolDefinition("preview_act", { action: "unknown" })?.labels[2]).toBe(
      "Used",
    );
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__ec_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("ec_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("ec_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("ec_thread_configure", {})).toBe("thread-configuration");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });

  it("maps every PR and CI MCP tool to its pull-request icon, summary action, and localized copy", async () => {
    const { mFallback } = await import("gt-i18n");
    const { resolveT3McpToolPresentation: resolveCopy } =
      await import("./t3McpToolPresentationCopy.ts");
    const expected = [
      ["pull_request_read", "read-pr", "Read a pull request"],
      ["pull_request_list", "list-repo-prs", "List pull requests"],
      ["pull_request_create", "create-pr", "Open a pull request"],
      ["pull_request_update", "update-pr", "Update a pull request"],
      ["pull_request_respond", "respond-pr", "Respond on a pull request"],
      ["pull_request_review", "review-pr", "Review a pull request"],
      ["pull_request_merge", "merge-pr", "Merge a pull request"],
      ["ci_logs", "ci-logs", "Read CI logs"],
      ["ci_rerun", "ci-rerun", "Re-run CI"],
    ] as const;

    for (const [toolName, summaryAction, displayName] of expected) {
      const definition = resolveT3McpToolDefinition(`mcp__eccode__${toolName}`);
      expect(definition?.icon, toolName).toBe("pull-request");
      expect(definition?.summaryAction, toolName).toBe(summaryAction);
      expect(definition?.displayName, toolName).toBe(displayName);
      let resolvedCalls = 0;
      const trackM = (<T extends string | null | undefined>(
        encodedMsg: T,
        options?: Parameters<typeof mFallback>[1],
      ) => {
        resolvedCalls += 1;
        return mFallback(encodedMsg, options);
      }) satisfies typeof mFallback;
      const copy = resolveCopy(`eccode.${toolName}`, undefined, trackM);
      expect(resolvedCalls, toolName).toBe(1);
      expect(copy, toolName).toEqual({
        displayName,
        logo: "eccode",
      });
    }
  });
});

describe("unwrapMcpWrapperToolCall", () => {
  it.each([
    [
      "ec_lesson_read",
      "Running ec_lesson_read",
      { root: "workspace" },
      { root: "workspace" },
      "Read workspace lessons",
    ],
    [
      "ec_ws_read",
      "Running ec_ws_read",
      '{"path":"AGENTS.md"}',
      { path: "AGENTS.md" },
      "Read workspace files",
    ],
    ["ec_ws_map", "mcp__eccode__ec_ws_map", {}, {}, "Map the workspace"],
  ] as const)(
    "presents Antigravity %s calls before and after completion",
    (toolName, title, args, argumentsRecord, displayName) => {
      const rawInput = { arguments: args, toolSummary: "Workspace tool", toolAction: "Working" };
      for (const rawName of ["Tool", "call_mcp_tool"]) {
        expect(unwrapMcpWrapperToolCall({ toolName: rawName, title, args: rawInput })).toEqual({
          serverName: "eccode",
          toolName,
          argumentsRecord,
        });
      }
      expect(unwrapMcpWrapperToolDetail({ title, detail: JSON.stringify(rawInput) })).toEqual({
        serverName: "eccode",
        toolName,
        argumentsRecord,
      });
      const effectiveName = `eccode.${toolName}`;
      expect(
        resolveExportDynamicToolLabel({
          toolName: effectiveName,
          title: "Tool",
          input: argumentsRecord,
        }),
      ).toMatchObject({ effectiveName, displayName });
    },
  );

  it("unwraps wrapper variants, parses Arguments, and keeps explicit foreign names untouched", () => {
    for (const identity of [
      { toolName: "call_mcp_tool" },
      { toolName: "Running call_mcp_tool" },
      { toolName: "Run call_mcp_tool?" },
      { toolName: "mcp__antigravity__call_mcp_tool" },
      { toolName: "Tool", title: "Running call_mcp_tool" },
      { toolName: "Tool" },
    ]) {
      expect(
        unwrapMcpWrapperToolCall({
          ...identity,
          args: {
            ServerName: "eccode",
            ToolName: "ec_ws_search",
            Arguments: '{"query":"mcp","ServerName":"leaked"}',
            toolSummary: "Search code",
          },
        }),
      ).toEqual({
        serverName: "eccode",
        toolName: "ec_ws_search",
        argumentsRecord: { query: "mcp" },
      });
    }

    expect(
      unwrapMcpWrapperToolCall({
        toolName: "call_mcp_tool",
        args: { ServerName: "weather", ToolName: "get_weather", Arguments: null },
      }),
    ).toEqual({ serverName: "weather", toolName: "get_weather", argumentsRecord: {} });

    expect(
      unwrapMcpWrapperToolCall({
        toolName: "weather.get_weather",
        title: "Running call_mcp_tool",
        args: { ServerName: "eccode", ToolName: "ec_ws_search", Arguments: { query: "x" } },
      }),
    ).toBeUndefined();

    expect(
      unwrapMcpWrapperToolDetail({
        toolName: "Running call_mcp_tool",
        detail: JSON.stringify({
          ServerName: "eccode",
          ToolName: "ec_ws_read",
          Arguments: { path: "AGENTS.md" },
          toolAction: "Reading AGENTS.md",
        }),
      }),
    ).toEqual({
      serverName: "eccode",
      toolName: "ec_ws_read",
      argumentsRecord: { path: "AGENTS.md" },
    });

    expect(
      unwrapMcpWrapperToolDetail({
        toolName: "Running call_mcp_tool",
        detail: JSON.stringify({
          ServerName: "eccode",
          ToolName: "ec_ws_read",
          result: "unexpected non-wrapper field",
        }),
      }),
    ).toBeUndefined();
  });
});
