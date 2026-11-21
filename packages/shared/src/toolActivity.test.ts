import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  describeDynamicToolTitle,
  dynamicToolSurface,
  mergeToolActivityData,
} from "./toolActivity.ts";

describe("toolActivity", () => {
  it.each([
    ["mcp__eccode__ec_ws_search", undefined, "Ec ws search"],
    ["mcp__eccode__ec_ws_map", "mcp__eccode__ec_ws_map completed", "Ec ws map"],
    ["eccode.ec_ws_search", null, "Ec ws search"],
    ["eccode.ec_ws_search", "ec ws search", "Ec ws search"],
    ["Tool", "mcp__eccode__ec_ws_search", "Ec ws search"],
    ["mcp::eccode::ec_ws_map", "Map the workspace", "Map the workspace"],
    [undefined, "mcp::eccode::ec_ws_map", "Ec ws map"],
  ])("uses a readable MCP tool title for %s (%s)", (name, retainedTitle, title) => {
    expect(describeDynamicToolTitle(name, {}, retainedTitle)).toEqual({ kind: "title", title });
  });

  it("leaves known checklist and explicit foreign dotted MCP tools to their presenters", () => {
    expect(describeDynamicToolTitle("mcp__eccode__ec_checklist", {})).toBeUndefined();
    expect(describeDynamicToolTitle("Tool", {}, "mcp__eccode__ec_checklist")).toBeUndefined();
    expect(
      describeDynamicToolTitle("weather.get_weather", {}, "mcp__eccode__ec_ws_search"),
    ).toBeUndefined();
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
});
