import { describe, expect, it } from "@effect/vitest";

import { extractToolActivityPresentation } from "./toolPresentation.ts";

describe("extractToolActivityPresentation", () => {
  it.each(["mcp__eccode__ec_ws_search", "mcp::eccode::ec_ws_map", "mcp__eccode__ec_checklist"])(
    "recovers the MCP source from %s and preserves an explicit source",
    (toolName) => {
      const item = { type: "dynamic_tool", toolName };
      expect(extractToolActivityPresentation(item)).toEqual({
        toolSource: { key: "mcp:eccode", name: "eccode", kind: "integration" },
      });
      expect(
        extractToolActivityPresentation({
          type: "dynamic_tool",
          toolName: "Tool",
          title: toolName,
        }),
      ).toEqual({
        toolSource: { key: "mcp:eccode", name: "eccode", kind: "integration" },
      });
      const toolSource = { key: "custom", name: "Custom integration", kind: "integration" };
      expect(extractToolActivityPresentation({ ...item, toolSource })).toEqual({ toolSource });
    },
  );

  it("synthesizes external MCP sources, unwraps call_mcp_tool, and keeps dotted foreign tool names authoritative", () => {
    expect(
      extractToolActivityPresentation({
        type: "dynamic_tool",
        toolName: "mcp::weather_api::forecast",
      }),
    ).toEqual({
      toolSource: { key: "mcp:weather_api", name: "weather api", kind: "integration" },
    });
    expect(
      extractToolActivityPresentation({
        type: "dynamic_tool",
        toolName: "Running call_mcp_tool",
        toolSource: { key: "mcp:antigravity", name: "antigravity", kind: "integration" },
        input: { ServerName: "eccode", ToolName: "ec_ws_search", Arguments: { query: "mcp" } },
      }),
    ).toEqual({
      toolSource: { key: "mcp:eccode", name: "eccode", kind: "integration" },
    });
    expect(
      extractToolActivityPresentation({
        type: "dynamic_tool",
        toolName: "call_mcp_tool",
        detail: JSON.stringify({ ServerName: "weather_api", ToolName: "forecast" }),
      }),
    ).toEqual({
      toolSource: { key: "mcp:weather_api", name: "weather api", kind: "integration" },
    });
    expect(
      extractToolActivityPresentation({
        type: "dynamic_tool",
        toolName: "weather.forecast",
        title: "mcp__eccode__ec_ws_search",
      }),
    ).toEqual({});
  });

  it("recovers computer-use presentation for retained calls without result metadata", () => {
    const item = {
      type: "dynamic_tool",
      toolName: "js",
      input: { code: "await sky.get_app_state(app);" },
    };
    expect(extractToolActivityPresentation(item)).toEqual({
      toolSurface: "computer",
      toolSource: { key: "computer-use", name: "Computer Use", kind: "computer" },
    });
    expect(extractToolActivityPresentation({ ...item, toolSurface: "browser" })).toEqual({
      toolSurface: "browser",
    });
    expect(
      extractToolActivityPresentation({ ...item, input: { code: "await fs.readFile(path);" } }),
    ).toEqual({});
  });

  it("replaces a failed Sky call's generic node REPL source", () => {
    const source = { key: "mcp:node_repl", name: "node repl", kind: "integration" };
    const item = {
      type: "dynamic_tool",
      toolName: "node_repl.js",
      title: "js",
      status: "failed",
      toolSource: source,
      input: {
        title: "Restrict the breakpoint to Git actions",
        code: "await sky.type_text({app:'Egress Code (Nightly)',text:'debug(ga.run)'});",
      },
    };
    expect(extractToolActivityPresentation(item)).toEqual({
      toolSurface: "computer",
      toolSource: { key: "computer-use", name: "Computer Use", kind: "computer" },
    });
    expect(
      extractToolActivityPresentation({
        ...item,
        input: { code: "await fetch('http://127.0.0.1/json/list');" },
      }),
    ).toEqual({ toolSource: source });
  });

  it("retains valid image paths independently of redacted output", () => {
    expect(
      extractToolActivityPresentation({ viewedImagePath: " /workspace/reference.webp " }),
    ).toEqual({ viewedImagePath: "/workspace/reference.webp" });
    for (const viewedImagePath of [
      "/workspace/README.md",
      "/workspace/a.png\nother",
      "x".repeat(4097) + ".png",
    ])
      expect(extractToolActivityPresentation({ viewedImagePath })).toEqual({});
  });

  it("does not infer presentation from provider-specific payload data", () => {
    expect(
      extractToolActivityPresentation({
        data: {
          item: {
            arguments: { code: 'await sky.click({ app: "Finder" })' },
            result: {
              _meta: {
                "codex/toolSurface": {
                  kind: "computerUse",
                  app: { kind: "displayName", displayName: "Finder" },
                },
              },
            },
          },
        },
      }),
    ).toEqual({});
  });
});
