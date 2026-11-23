import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  describeDynamicToolTitle,
  dynamicToolSurface,
  isInternalProviderRuntimePath,
  isInternalProviderSchemaRead,
  mergeToolActivityData,
} from "./toolActivity.ts";

describe("toolActivity", () => {
  it.each([
    ["mcp__eccode__ec_custom_search", undefined, "Ec custom search"],
    ["mcp__eccode__ec_custom_map", "mcp__eccode__ec_custom_map completed", "Ec custom map"],
    ["eccode.ec_custom_search", null, "Ec custom search"],
    ["eccode.ec_custom_search", "ec custom search", "Ec custom search"],
    ["Tool", "mcp__eccode__ec_custom_search", "Ec custom search"],
    ["mcp::eccode::ec_custom_map", "Map the workspace", "Map the workspace"],
    [undefined, "mcp::eccode::ec_custom_map", "Ec custom map"],
  ])("uses a readable MCP tool title for %s (%s)", (name, retainedTitle, title) => {
    expect(describeDynamicToolTitle(name, {}, retainedTitle)).toEqual({ kind: "title", title });
  });

  it("leaves known EC MCP tools and explicit foreign dotted MCP tools to their presenters", () => {
    expect(describeDynamicToolTitle("mcp__eccode__ec_checklist", {})).toBeUndefined();
    expect(describeDynamicToolTitle("mcp__eccode__ec_ws_search", {})).toBeUndefined();
    expect(describeDynamicToolTitle("Tool", {}, "mcp__eccode__ec_checklist")).toBeUndefined();
    expect(
      describeDynamicToolTitle("weather.get_weather", {}, "mcp__eccode__ec_custom_search"),
    ).toBeUndefined();
  });

  it.each([
    ["call_mcp_tool", "eccode", "ec_custom_map", "Ec custom map"],
    ["Running call_mcp_tool", "eccode", "ec_custom_search", "Ec custom search"],
    ["Tool", "eccode", "ec_custom_read", "Ec custom read"],
    ["Run call_mcp_tool?", "weather", "get_weather", "weather/get_weather"],
  ])("labels %s with the underlying MCP identity", (name, server, tool, title) => {
    expect(describeDynamicToolTitle(name, { ServerName: server, ToolName: tool })).toEqual({
      kind: "title",
      title,
    });
  });

  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("classifies Claude search tools ahead of their broad file-read request kind", () => {
    for (const toolName of ["Glob", "Grep", "LS"]) {
      expect(classifyToolActivity({ requestKind: "file-read", data: { toolName } })).toBe("search");
    }
    expect(classifyToolActivity({ requestKind: "file-read", data: { toolName: "Read" } })).toBe(
      "read",
    );
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
  });

  it("recognizes computer-use REPL calls before result metadata exists", () => {
    expect(dynamicToolSurface("cua_repl.js", {})).toBe("computer");
    for (const name of ["node_repl.js", "js"]) {
      expect(dynamicToolSurface(name, { code: "await sky.get_app_state(app);" })).toBe("computer");
      expect(dynamicToolSurface(name, { code: "const sky = await import('@oai/sky');" })).toBe(
        "computer",
      );
      expect(dynamicToolSurface(name, { code: "await fs.readFile(path);" })).toBeUndefined();
    }
    expect(dynamicToolSurface("github.js", { code: "await sky.click(app);" })).toBeUndefined();
  });

  it.each([
    "/home/dev/.ec/userdata/providers/antigravity/schema.json",
    "/home/dev/.ec/userdata/providers/antigravity/schema.json",
    "C:\\custom-home\\userdata\\providers\\antigravity\\schema.json",
    "file:///C:/Users/dev/.ec/userdata/providers/antigravity/schema.json",
    "~/.ec/userdata/providers/antigravity/schema.json",
    "/tmp/antigravity-tmp/schema.json",
    "/tmp/antigravity-acp/brain/session/mcp/schema.json",
    "/tmp/antigravity-acp/brain/session/.system_generated/schema.json",
  ])("recognizes provider runtime path %s", (path) => {
    expect(isInternalProviderRuntimePath(path)).toBe(true);
    expect(isInternalProviderRuntimePath(path, path.replace(/[\\/]schema\.json$/, ""))).toBe(false);
  });

  it("hides only inspections limited to internal paths", () => {
    const path = "/home/dev/.ec/userdata/providers/antigravity/schema.json";
    const read = {
      itemType: "dynamic_tool",
      toolName: "Running client_view_file",
      rawInput: { AbsolutePath: path },
    };
    expect(isInternalProviderSchemaRead(read)).toBe(true);
    expect(
      isInternalProviderSchemaRead({ ...read, rawInput: JSON.stringify({ absolute_path: path }) }),
    ).toBe(true);
    expect(isInternalProviderSchemaRead({ requestKind: "file-read", title: `Read ${path}` })).toBe(
      true,
    );
    expect(
      isInternalProviderSchemaRead({
        toolName: "list_directory",
        rawInput: { directory: "/tmp/antigravity-tmp" },
      }),
    ).toBe(true);
    expect(
      isInternalProviderSchemaRead({
        ...read,
        rawInput: { locations: [{ path }, { path: "src/main.ts" }] },
      }),
    ).toBe(false);
    expect(isInternalProviderSchemaRead({ ...read, detail: "Read /workspace/src/main.ts" })).toBe(
      false,
    );
    expect(isInternalProviderSchemaRead({ ...read, status: "failed" })).toBe(false);
    expect(isInternalProviderSchemaRead({ ...read, itemType: "image_view" })).toBe(false);
    expect(isInternalProviderSchemaRead({ ...read, itemType: "file_change" })).toBe(false);
    expect(
      isInternalProviderSchemaRead({ ...read, requestKind: "file-read", toolName: "edit_file" }),
    ).toBe(false);
    expect(
      isInternalProviderSchemaRead({ ...read, workspaceRoot: "/home/dev/.ec/userdata/providers" }),
    ).toBe(false);
    expect(isInternalProviderSchemaRead({ ...read, rawInput: {} })).toBe(false);
    expect(
      isInternalProviderRuntimePath("/tmp/antigravity-acp/brain/session/workspace/schema.json"),
    ).toBe(false);
    expect(isInternalProviderRuntimePath("https://example.com/userdata/providers/index.json")).toBe(
      false,
    );
    expect(isInternalProviderRuntimePath("userdata/providers/config.ts")).toBe(false);
  });
});
