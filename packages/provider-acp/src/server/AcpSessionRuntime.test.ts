import { describe, expect, it } from "vite-plus/test";

import { acpSessionMcpServers, summarizeAcpInvalidParams } from "./AcpSessionRuntime.ts";

describe("summarizeAcpInvalidParams", () => {
  it("keeps actionable union issues and drops unrelated schema branches", () => {
    const message = [
      "Invalid params",
      '├─ Expected { readonly action: "read"; readonly path: string }',
      '│  └─ ["path"]',
      "│     └─ Expected string, got 42",
      '└─ Expected { readonly action: "clear" }',
      '   └─ ["action"]',
      '      └─ Expected "clear", got "read"',
    ].join("\n");
    expect(summarizeAcpInvalidParams(message)).toBe("path: Expected string, got 42");
  });

  it("keeps a discriminant mismatch when it is the only issue", () => {
    expect(
      summarizeAcpInvalidParams('Invalid params\n└─ ["mode"]\n   └─ Expected "wait", got 42'),
    ).toBe('mode: Expected "wait", got 42');
  });

  it("preserves concise messages and caps verbose provider messages", () => {
    expect(summarizeAcpInvalidParams("Invalid params: unknown model")).toBe(
      "Invalid params: unknown model",
    );
    expect(summarizeAcpInvalidParams("x".repeat(1000) + "\ncheck model\nextra")).toBe(
      "x".repeat(239) + "…\ncheck model",
    );
  });
});

describe("acpSessionMcpServers", () => {
  const stdioEccode = {
    name: "eccode",
    command: "node",
    args: ["acp-mcp-bridge"],
    env: [],
  };
  const stdioMarketplace = {
    type: "stdio" as const,
    name: "github-mcp",
    command: "npx",
    args: ["-y", "github-mcp"],
    env: [],
  };
  const httpEccode = {
    type: "http" as const,
    name: "eccode",
    url: "http://127.0.0.1:43123/mcp",
    headers: [{ name: "Authorization", value: "Bearer token" }],
  };

  it("selects HTTP MCP when mcpCapabilities.http is true and falls back to stdio otherwise", () => {
    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
        mcpServers: [stdioEccode],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode]);

    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: false } },
        },
        mcpServers: [stdioEccode],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([stdioEccode]);
  });

  it("preserves marketplace stdio servers alongside HTTP eccode only when stdio is supported for the negotiated protocol version", () => {
    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
        mcpServers: [stdioEccode, stdioMarketplace],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode, stdioMarketplace]);

    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 2,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
        mcpServers: [stdioEccode, stdioMarketplace],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode]);

    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 2,
          agentCapabilities: { mcpCapabilities: { http: true, stdio: true } },
        },
        mcpServers: [stdioEccode, stdioMarketplace],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode, stdioMarketplace]);
  });
});
