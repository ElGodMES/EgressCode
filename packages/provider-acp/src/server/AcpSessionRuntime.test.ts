import { describe, expect, it } from "vite-plus/test";

import { summarizeAcpInvalidParams } from "./AcpSessionRuntime.ts";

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
