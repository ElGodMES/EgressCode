import { describe, expect, it } from "vite-plus/test";
import type { ReviewVerifyDiffResult } from "@egresscode/contracts";

import { toolCallLines } from "./itemDetail.ts";
import { isEcVerifyDiffToolCall, isEcVerifyDiffWorkEntry } from "./toolDiff.ts";
import { isToolWorkspaceCardWorkEntry } from "./toolWorkspace.ts";
import {
  parseToolVerifyDiffOutput,
  parseToolVerifyDiffResult,
  verifyDiffBaseRefLabel,
  withUniqueKeys,
} from "./toolVerifyDiff.ts";

const ACP_MARKER = "[Earlier output truncated]\n\n";
const acpTail = (text: string, chars = 8_000) => ACP_MARKER + text.slice(-chars);
const textEnvelope = (result: unknown) =>
  JSON.stringify([{ type: "text", text: JSON.stringify(result) }]);
const logLines = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix} line ${index} "quoted" \\ ok`).join("\n");

const identity = { toolName: "mcp__eccode__ec_verify_diff" } as const;

function result(overrides: Partial<ReviewVerifyDiffResult> = {}): ReviewVerifyDiffResult {
  return {
    runId: "run-1",
    cwd: "/repo",
    status: "failed",
    startedAt: "2026-12-06T10:00:00.000Z",
    completedAt: "2026-12-06T10:00:04.250Z",
    checks: [
      {
        source: "typecheck",
        status: "passed",
        exitCode: 0,
        durationMs: 2100,
        errorCount: 0,
        warningCount: 0,
        logTail: logLines("tsc", 140),
      },
      {
        source: "lint",
        status: "failed",
        exitCode: 1,
        durationMs: 900,
        errorCount: 1,
        warningCount: 2,
        outOfScopeErrorCount: 3,
        // A log line that looks like a check record must never count as one.
        logTail:
          '{"source":"test","status":"passed","exitCode":0,"durationMs":1,"errorCount":0,"warningCount":0}\n' +
          logLines("oxlint", 20),
      },
      {
        source: "test",
        status: "passed",
        exitCode: 0,
        durationMs: 1250,
        errorCount: 0,
        warningCount: 0,
        logTail: "Test Files  4 passed (4)",
      },
    ],
    diagnostics: Array.from({ length: 12 }, (_, index) => ({
      id: `lint-${index}`,
      source: "lint" as const,
      severity: index === 0 ? ("error" as const) : ("warning" as const),
      file: `src/feature/module-${index}.ts`,
      line: 3 + index,
      column: 7,
      code: "no-unused-vars",
      message: `Variable "value${index}" is declared but never read.`,
    })),
    truncated: false,
    ...overrides,
  };
}

describe("ec_verify_diff identity", () => {
  it.each([
    { toolName: "ec_verify_diff" },
    { toolName: "eccode.ec_verify_diff" },
    { toolName: "mcp__eccode__ec_verify_diff" },
    { toolName: "mcp_eccode_ec_verify_diff" },
    { toolName: "Tool", title: "Verified the diff" },
    {
      toolName: "call_mcp_tool",
      args: { ServerName: "eccode", ToolName: "ec_verify_diff", Arguments: {} },
    },
  ])("recognizes %j", (input) => {
    expect(isEcVerifyDiffToolCall(input)).toBe(true);
  });

  it.each([{ toolName: "mcp__github__ec_verify_diff" }, { toolName: "ec_verify" }])(
    "rejects %j",
    (input) => {
      expect(isEcVerifyDiffToolCall(input)).toBe(false);
    },
  );

  it("keeps verification rows out of the plain read-path shortcut", () => {
    const entry = { label: "Verified the diff", itemType: "dynamic_tool" } as const;
    expect(isEcVerifyDiffWorkEntry(entry)).toBe(true);
    expect(isToolWorkspaceCardWorkEntry(entry)).toBe(true);
  });
});

describe("parseToolVerifyDiffOutput", () => {
  it("reads an intact result with its status, checks, and run duration", () => {
    const parsed = parseToolVerifyDiffOutput(JSON.stringify(result(), null, 2), {
      ...identity,
      args: { baseRef: "abc1234", scopedOnly: true, paths: ["src/a.ts"] },
    });
    expect(parsed).toMatchObject({
      status: "failed",
      statusKnown: true,
      durationMs: 4250,
      truncated: false,
      earlierOutputTruncated: false,
      partialLog: null,
      baseRef: "abc1234",
      scopedOnly: true,
    });
    expect(parsed?.checks.map((check) => [check.source, check.status])).toEqual([
      ["typecheck", "passed"],
      ["lint", "failed"],
      ["test", "passed"],
    ]);
    expect(parsed?.checks[1]?.logTail).toContain('"quoted"');
    expect(parsed?.diagnostics).toHaveLength(12);
  });

  it.each([
    ["an MCP result", { content: [{ type: "text", text: JSON.stringify(result()) }] }],
    ["structured content", { structuredContent: result(), content: [] }],
    ["a double-encoded ACP envelope", textEnvelope(result())],
  ])("unwraps %s", (_name, output) => {
    const text = typeof output === "string" ? output : JSON.stringify(output);
    expect(parseToolVerifyDiffOutput(text, identity)?.checks).toHaveLength(3);
  });

  it("recovers the pictured ACP tail without claiming the hidden overall status", () => {
    const output = acpTail(textEnvelope(result({ status: "passed" })));
    expect(output).not.toContain('\\"source\\":\\"typecheck\\"');
    expect(output).toContain('\\"source\\":\\"lint\\"');
    const parsed = parseToolVerifyDiffOutput(output, identity);
    expect(parsed).toMatchObject({
      status: "failed",
      statusKnown: false,
      earlierOutputTruncated: true,
      durationMs: null,
    });
    expect(parsed?.checks.map((check) => check.source)).toEqual(["lint", "test"]);
    expect(parsed?.checks[0]?.logTail?.startsWith('{"source":"test"')).toBe(true);
    expect(parsed?.diagnostics).toHaveLength(12);
    expect(parsed?.partialLog).toMatch(/tsc line 139 "quoted" \\ ok$/);
    expect(parsed?.partialLog).not.toContain("tsc line 0 ");
  });

  it("recovers a raw JSON tail", () => {
    const parsed = parseToolVerifyDiffOutput(acpTail(JSON.stringify(result()), 6_000), identity);
    expect(parsed?.checks.map((check) => check.source)).toEqual(["lint", "test"]);
    expect(parsed?.partialLog).toContain("tsc line 139");
  });

  it("reports an incomplete run when only passing checks survive", () => {
    const passing = result({
      status: "failed",
      checks: result().checks.map((check) => ({ ...check, status: "passed", errorCount: 0 })),
      diagnostics: [],
    });
    const parsed = parseToolVerifyDiffOutput(acpTail(textEnvelope(passing), 6_000), identity);
    expect(parsed?.checks.map((check) => check.source)).toEqual(["lint", "test"]);
    expect(parsed).toMatchObject({ status: "incomplete", statusKnown: false });
  });

  it("keeps the overall status when it survives the cut", () => {
    const small = result({
      checks: result().checks.map(({ logTail: _, ...check }) => check),
    });
    const text = JSON.stringify(small);
    const parsed = parseToolVerifyDiffOutput(acpTail(text, text.length - 20), identity);
    expect(parsed).toMatchObject({ status: "failed", statusKnown: true });
    expect(parsed?.checks).toHaveLength(3);
  });

  it("keeps status and truncated from pretty-printed truncated JSON", () => {
    const small = result({
      status: "passed",
      checks: result().checks.map(({ logTail: _, ...check }) => check),
      diagnostics: [],
      truncated: true,
    });
    const pretty = JSON.stringify(small, null, 2);
    const cutAtStatus = pretty.slice(pretty.indexOf('"status"'));
    const cutBeforeStatus = pretty.slice(pretty.indexOf('"cwd"'));
    for (const tail of [cutBeforeStatus, cutAtStatus]) {
      const parsed = parseToolVerifyDiffOutput(ACP_MARKER + tail, identity);
      expect(parsed).toMatchObject({
        status: "passed",
        statusKnown: true,
        truncated: true,
      });
      expect(parsed?.checks).toHaveLength(3);
    }
  });

  it("recovers an empty verification result only when its structure survived", () => {
    const empty = result({ status: "passed", checks: [], diagnostics: [], truncated: false });
    const text = JSON.stringify(empty);
    const parsed = parseToolVerifyDiffOutput(acpTail(text, text.length - 20), identity);
    expect(parsed).toMatchObject({
      status: "passed",
      statusKnown: true,
      checks: [],
      diagnostics: [],
      truncated: false,
    });
  });

  it("rejects status-only truncated payloads and preceding non-JSON prose", () => {
    for (const bad of [
      ACP_MARKER + '{"status":"passed"}',
      ACP_MARKER + '{"status":"failed"}',
      ACP_MARKER + '{"status": "passed", "checks": []}',
      ACP_MARKER + 'Command crashed: {"status":"passed"}',
      ACP_MARKER + 'Command crashed: {"status":"failed","error":"boom"}',
      ACP_MARKER + 'Crash: {"status":"passed","checks":[],"diagnostics":[],"truncated":false}',
    ]) {
      expect(parseToolVerifyDiffOutput(bad, identity)).toBeNull();
    }
  });

  it("never takes a status from a non-result object that holds surviving checks", () => {
    const check = result().checks[2]!;
    const parsed = parseToolVerifyDiffOutput(
      ACP_MARKER + `"x","status":"passed","checks":[${JSON.stringify(check)}]}`,
      identity,
    );
    expect(parsed).toMatchObject({ status: "incomplete", statusKnown: false });
  });

  it("ignores malformed candidateReceipt values when recovering tails", () => {
    const withBadReceipt = {
      ...result({ checks: [], diagnostics: [] }),
      candidateReceipt: { id: "   " },
    };
    const text = JSON.stringify(withBadReceipt);
    const parsed = parseToolVerifyDiffOutput(acpTail(text, text.length - 20), identity);
    expect(parsed?.receiptId).toBeNull();
  });

  it("never reads a cut-off log as a verification result", () => {
    const fake = JSON.stringify(result({ status: "passed", diagnostics: [] }));
    const real = result({
      checks: [{ ...result().checks[0]!, logTail: fake }],
      diagnostics: [],
    });
    // Cut inside the logged copy, so only the fake records and the real tail survive.
    const raw = JSON.stringify(real);
    const rawCut = raw.length - raw.indexOf('\\"checks\\"');
    expect(parseToolVerifyDiffOutput(acpTail(raw, rawCut), identity)).toBeNull();
    const envelope = textEnvelope(real);
    const envelopeCut = envelope.length - envelope.indexOf('\\\\\\"checks\\\\\\"');
    expect(envelopeCut).toBeLessThan(envelope.length);
    expect(parseToolVerifyDiffOutput(acpTail(envelope, envelopeCut), identity)).toBeNull();
  });

  it("leaves malformed output and other tools to the raw view", () => {
    expect(parseToolVerifyDiffOutput("Verification failed to start", identity)).toBeNull();
    expect(parseToolVerifyDiffOutput(ACP_MARKER + "no json here", identity)).toBeNull();
    expect(parseToolVerifyDiffOutput(JSON.stringify(result()), { toolName: "ec_verify" })).toBe(
      null,
    );
  });

  it("parses only settled, successful calls", () => {
    const output = JSON.stringify(result());
    expect(parseToolVerifyDiffResult({ ...identity, output, status: "completed" })).not.toBeNull();
    expect(parseToolVerifyDiffResult({ ...identity, output, status: "running" })).toBeNull();
    expect(parseToolVerifyDiffResult({ ...identity, output, failed: true })).toBeNull();
  });
});

describe("verifyDiffBaseRefLabel", () => {
  it("shortens only full commit SHAs", () => {
    const sha1 = "2fef0f42c448c27887feea36793e4d3c1347bd5a";
    expect(verifyDiffBaseRefLabel(sha1)).toBe("2fef0f42c448");
    expect(verifyDiffBaseRefLabel("a".repeat(64))).toBe("a".repeat(12));
    for (const ref of ["origin/release-2026", "abc1234", "HEAD~3", "g".repeat(40)]) {
      expect(verifyDiffBaseRefLabel(ref)).toBe(ref);
    }
  });
});

describe("withUniqueKeys", () => {
  it("numbers repeated keys from untrusted output", () => {
    expect(withUniqueKeys(["lint", "test", "lint", "lint"], (value) => value)).toEqual([
      { key: "lint", item: "lint" },
      { key: "test", item: "test" },
      { key: "lint#2", item: "lint" },
      { key: "lint#3", item: "lint" },
    ]);
  });
});

describe("ec_verify_diff toolCallLines", () => {
  const args = { baseRef: "abc1234", scopedOnly: true, paths: ["src/a.ts"], verifyCmd: "vp test" };
  const output = JSON.stringify(result());

  it("drops arguments the card shows and keeps the rest", () => {
    const lines = toolCallLines({ ...identity, args, output, status: "completed" });
    expect(lines.args?.map(([key]) => key)).toEqual(["paths", "verifyCmd"]);
  });

  it("preserves scopedOnly: false and empty or null baseRef values not shown by the card", () => {
    expect(
      toolCallLines({
        ...identity,
        args: { scopedOnly: false, paths: ["src/a.ts"] },
        output,
        status: "completed",
      }).args?.map(([key]) => key),
    ).toEqual(["scopedOnly", "paths"]);

    for (const baseRef of ["", "   ", null] as const) {
      expect(
        toolCallLines({
          ...identity,
          args: { baseRef, scopedOnly: true },
          output,
          status: "completed",
        }).args?.map(([key]) => key),
      ).toEqual(["baseRef"]);
    }
  });

  it("drops a branch baseRef the card shows in full", () => {
    const lines = toolCallLines({
      ...identity,
      args: { baseRef: "origin/release-2026", paths: ["src/a.ts"] },
      output,
      status: "completed",
    });
    expect(lines.args?.map(([key]) => key)).toEqual(["paths"]);
  });

  it("keeps every argument when the call failed or the output is unreadable", () => {
    for (const input of [
      { ...identity, args, output, status: "completed", failed: true },
      { ...identity, args, output: "boom", status: "completed" },
      { ...identity, args, output, status: "running" },
    ] as const) {
      expect(toolCallLines(input).args?.map(([key]) => key)).toEqual(Object.keys(args));
    }
  });
});
