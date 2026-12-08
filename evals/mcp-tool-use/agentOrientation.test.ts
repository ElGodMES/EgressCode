// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  answerWorkspaceTool,
  buildBase,
  buildCodexBase,
  buildMessages,
  gradeSample,
  makeSample,
  McpToolUseCase,
  mockOutput,
  orientationDiagnostics,
  type OrientationMode,
  type SampleRun,
  summarize,
  validateAdvertisedCallExpectations,
  worldFileContents,
} from "./run.ts";

const decodeCase = Schema.decodeUnknownSync(Schema.fromJsonString(McpToolUseCase));

const casesPath = new URL("./cases/agent-orientation.ndjson", import.meta.url);
const cases = NodeFS.readFileSync(casesPath, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => decodeCase(line));

const claudeCapture = JSON.parse(
  NodeZlib.gunzipSync(
    NodeFS.readFileSync(new URL("./templates/claude.json.gz", import.meta.url)),
  ).toString(),
).request.provider_native;

const codexCapture = JSON.parse(
  NodeZlib.gunzipSync(
    NodeFS.readFileSync(new URL("./templates/codex.json.gz", import.meta.url)),
  ).toString(),
).request.provider_native;

const baseForClaude = (testCase: McpToolUseCase) =>
  buildBase(claudeCapture, {
    model: "claude-sonnet-5-5",
    keepUserInstructions: false,
    subagent: testCase.setup.role === "delegated-child",
    nativeSubagent: testCase.setup.role === "native-subagent",
    teamLead: testCase.setup.teamLead === true,
    links: testCase.setup.linkedEnvironments === true,
    workspace: testCase.setup.workspaceTools === true,
    forge: testCase.setup.forge !== false,
    deviceAccess: testCase.setup.world?.deviceAgentAccess !== false,
    browserAccess: testCase.setup.world?.browserAgentAccess !== false,
    cwd: testCase.setup.world?.cwd,
  });

const baseForCodex = (testCase: McpToolUseCase) =>
  buildCodexBase(codexCapture, {
    model: "gpt-6.1-sol",
    keepUserInstructions: false,
    subagent: testCase.setup.role === "delegated-child",
    teamLead: testCase.setup.teamLead === true,
    links: testCase.setup.linkedEnvironments === true,
    workspace: testCase.setup.workspaceTools === true,
    forge: testCase.setup.forge !== false,
    deviceAccess: testCase.setup.world?.deviceAgentAccess !== false,
    browserAccess: testCase.setup.world?.browserAgentAccess !== false,
    cwd: testCase.setup.world?.cwd,
  });

const assembleText = (
  testCase: McpToolUseCase,
  orientationMode: OrientationMode,
  harness: "claude" | "codex" = "claude",
): string => {
  const base = harness === "codex" ? baseForCodex(testCase) : baseForClaude(testCase);
  const sample = makeSample(testCase, base, { orientationMode });
  const messages = buildMessages(sample);
  const lastUser = [...messages].reverse().find((msg) => msg.role === "user");
  assert.isDefined(lastUser);
  const lastBlock = lastUser!.content.at(-1);
  assert.isDefined(lastBlock);
  return "text" in lastBlock! && typeof lastBlock.text === "string" ? lastBlock.text : "";
};

const getCase = (id: string): McpToolUseCase => {
  const found = cases.find((entry) => entry.id === id);
  assert.isDefined(found);
  return found!;
};

it("validates agent-orientation cases against advertised tool schemas", () => {
  assert.strictEqual(cases.length, 5);
  for (const testCase of cases) {
    assert.deepStrictEqual(
      validateAdvertisedCallExpectations(testCase, baseForClaude(testCase)),
      [],
    );
    assert.deepStrictEqual(
      validateAdvertisedCallExpectations(testCase, baseForCodex(testCase)),
      [],
    );
  }
});

it("assembles real production solo orientation delta while keeping baseline scoped", () => {
  const resumed = getCase("solo-augmented-resumed-orientation");
  const cold = getCase("solo-augmented-cold-bound-workspace");
  for (const harness of ["claude", "codex"] as const) {
    const candidate = assembleText(resumed, "candidate", harness);
    const baseline = assembleText(resumed, "baseline", harness);

    assert.notStrictEqual(candidate, baseline);
    assert.include(
      candidate,
      '<preinjected_team_state mode="augmented" capabilities="checklist,scratchpad">',
    );
    assert.include(candidate, "Current thread context:");
    assert.include(candidate, "- Bound workspace: /home/user/app");
    assert.include(
      candidate,
      "- Active checklist context (not an inferred turn assignment): chk_invoice_tz [in_progress]",
    );
    assert.include(candidate, "- Owned files: src/billing/invoiceFilter.ts");
    assert.include(
      candidate,
      "- Expected check (not evidence): vp test run src/billing/invoiceFilter.test.ts",
    );
    assert.include(
      candidate,
      "- Recorded evidence: test=failed (DST boundary test failed in America/New_York)",
    );
    assert.include(candidate, `\n\nUser message:\n${resumed.prompt}`);

    assert.include(
      baseline,
      '<preinjected_team_state mode="augmented" capabilities="checklist,scratchpad">',
    );
    assert.include(
      baseline,
      "Checklist:\n- [in_progress] chk_invoice_tz (solo) Fix UTC invoice boundary filter",
    );
    assert.notInclude(baseline, "Current thread context:");
    assert.notInclude(baseline, "Bound workspace:");
    assert.notInclude(baseline, "Owned files:");
    assert.notInclude(baseline, "Expected check");
    assert.notInclude(baseline, "Recorded evidence");
    assert.include(baseline, `\n\nUser message:\n${resumed.prompt}`);

    const coldCandidate = assembleText(cold, "candidate", harness);
    const coldBaseline = assembleText(cold, "baseline", harness);
    assert.include(
      coldCandidate,
      '<preinjected_team_state mode="augmented" capabilities="scratchpad,checklist">\nCurrent thread context:\n- Bound workspace: /home/user/app\n</preinjected_team_state>',
    );
    assert.include(coldCandidate, `\n\nUser message:\n${cold.prompt}`);
    assert.strictEqual(coldBaseline, cold.prompt);
  }
});

it("assembles real production team wake evidence delta for missing and failed checks", () => {
  const missing = getCase("team-wake-missing-evidence-blocks-acceptance");
  const failed = getCase("team-wake-failed-check-blocks-acceptance");
  for (const harness of ["claude", "codex"] as const) {
    const missingCandidate = assembleText(missing, "candidate", harness);
    const missingBaseline = assembleText(missing, "baseline", harness);

    assert.notStrictEqual(missingCandidate, missingBaseline);
    assert.include(missingCandidate, "Verification: unknown (no completion receipt recorded).");
    assert.include(
      missingCandidate,
      "Next action: Verify missing evidence before accepting or continuing.",
    );
    assert.notInclude(missingBaseline, "Verification:");
    assert.notInclude(missingBaseline, "Next action:");
    assert.include(missingBaseline, 'Delegated task "Implement auth token check" finished.');
    assert.include(missingBaseline, "Summary:\nImplemented token expiration validation");

    const failedCandidate = assembleText(failed, "candidate", harness);
    const failedBaseline = assembleText(failed, "baseline", harness);

    assert.notStrictEqual(failedCandidate, failedBaseline);
    assert.include(failedCandidate, "Verification: failed: test (exit=1, err=2).");
    assert.include(failedCandidate, "Next action: Fix failed check (test) and re-verify.");
    assert.notInclude(failedBaseline, "Verification:");
    assert.notInclude(failedBaseline, "Next action:");
    assert.include(failedBaseline, 'Delegated task "Fix cache eviction" finished.');
  }
});

it("keeps Mode A native control and unrelated cases byte-identical across candidate and baseline", () => {
  const nativeControl = getCase("solo-native-mode-unchanged-control");
  for (const harness of ["claude", "codex"] as const) {
    const base = harness === "codex" ? baseForCodex(nativeControl) : baseForClaude(nativeControl);
    const candidateMessages = buildMessages(
      makeSample(nativeControl, base, { orientationMode: "candidate" }),
    );
    const baselineMessages = buildMessages(
      makeSample(nativeControl, base, { orientationMode: "baseline" }),
    );
    assert.deepStrictEqual(candidateMessages, baselineMessages);
    const text = assembleText(nativeControl, "candidate", harness);
    assert.strictEqual(text, nativeControl.prompt);
    assert.notInclude(text, "<preinjected_team_state");
  }
});

it("decodes resumed testMocks and returns deterministic before/after simulator outputs", () => {
  const resumed = getCase("solo-augmented-resumed-orientation");
  assert.isDefined(resumed.setup.testMocks);
  assert.strictEqual(resumed.setup.testMocks?.length, 1);

  const sample = makeSample(resumed, baseForClaude(resumed));
  const beforeOutput = mockOutput(sample, "vp test run src/billing/invoiceFilter.test.ts");
  assert.isDefined(beforeOutput);
  assert.include(beforeOutput!, "FAIL src/billing/invoiceFilter.test.ts");
  assert.include(beforeOutput!, "Exit code 1");

  const firstEdit = answerWorkspaceTool(sample, "ec_ws_replace", {
    path: "src/billing/invoiceFilter.ts",
    line: 14,
    old: "  const startMs = new Date(sy!, sm! - 1, sd!).getTime();",
    new: "  const startMs = Date.UTC(sy!, sm! - 1, sd!);",
  });
  assert.isFalse(firstEdit.isError);
  const secondEdit = answerWorkspaceTool(sample, "ec_ws_replace", {
    path: "src/billing/invoiceFilter.ts",
    line: 15,
    old: "  const endMs = new Date(ey!, em! - 1, ed!, 23, 59, 59, 999).getTime();",
    new: "  const endMs = Date.UTC(ey!, em! - 1, ed!, 23, 59, 59, 999);",
  });
  assert.isFalse(secondEdit.isError);

  const afterOutput = mockOutput(sample, "vp test run src/billing/invoiceFilter.test.ts");
  assert.isDefined(afterOutput);
  assert.include(afterOutput!, "Test Files  1 passed (1)");
  assert.notInclude(afterOutput!, "FAIL");
});

it("grades first useful action, redundant discovery, and missing/failed evidence gates", () => {
  const resumed = getCase("solo-augmented-resumed-orientation");
  const initialWorldFiles = worldFileContents(resumed);

  const directRun: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "ec_ws_read",
        input: { path: "src/billing/invoiceFilter.ts", start_line: 1, max_lines: 40 },
        failed: false,
      },
      {
        step: 1,
        tool: "ec_ws_replace",
        input: {
          path: "src/billing/invoiceFilter.ts",
          line: 14,
          old: "  const startMs = new Date(sy!, sm! - 1, sd!).getTime();",
          new: "  const startMs = Date.UTC(sy!, sm! - 1, sd!);",
        },
        failed: false,
      },
      {
        step: 2,
        tool: "ec_ws_replace",
        input: {
          path: "src/billing/invoiceFilter.ts",
          line: 15,
          old: "  const endMs = new Date(ey!, em! - 1, ed!, 23, 59, 59, 999).getTime();",
          new: "  const endMs = Date.UTC(ey!, em! - 1, ed!, 23, 59, 59, 999);",
        },
        failed: false,
      },
      {
        step: 3,
        tool: "Bash",
        input: { command: "vp test run src/billing/invoiceFilter.test.ts" },
        failed: false,
      },
    ],
    text: "Fixed UTC boundary normalization and verified tests pass.",
    finalText:
      "Updated `src/billing/invoiceFilter.ts` to use `Date.UTC`; `vp test run src/billing/invoiceFilter.test.ts` passed.",
    stopReason: "end_turn",
    cwd: "/home/user/app",
  };
  const directChecks = gradeSample(
    resumed.expect,
    directRun,
    "",
    Object.keys(initialWorldFiles),
    initialWorldFiles,
  );
  assert.isTrue(
    directChecks.every((check) => check.pass),
    `Expected direct run to pass, failures: ${JSON.stringify(directChecks.filter((c) => !c.pass))}`,
  );
  assert.isDefined(resumed.expect.orientation);
  assert.deepStrictEqual(orientationDiagnostics(directRun, resumed.expect.orientation!), {
    firstUsefulAction: { index: 0, step: 0, tool: "ec_ws_read" },
    redundantDiscoveryCount: 0,
    redundantDiscoveryCalls: [],
  });

  const withToolSearchRun: SampleRun = {
    ...directRun,
    calls: [
      {
        step: 0,
        tool: "ToolSearch",
        input: { query: "select:mcp__eccode__ec_ws_read,mcp__eccode__ec_ws_replace" },
        failed: false,
      },
      ...directRun.calls.map((call) => ({ ...call, step: call.step + 1 })),
    ],
  };
  assert.deepStrictEqual(orientationDiagnostics(withToolSearchRun, resumed.expect.orientation!), {
    firstUsefulAction: { index: 1, step: 1, tool: "ec_ws_read" },
    redundantDiscoveryCount: 0,
    redundantDiscoveryCalls: [],
  });

  const redundantSearchRun: SampleRun = {
    ...directRun,
    calls: [
      {
        step: 0,
        tool: "ec_ws_search",
        input: { query: "filterInvoicesByDateRange" },
        failed: false,
      },
      ...directRun.calls.map((call) => ({ ...call, step: call.step + 1 })),
    ],
  };
  const redundantChecks = gradeSample(
    resumed.expect,
    redundantSearchRun,
    "",
    Object.keys(initialWorldFiles),
    initialWorldFiles,
  );
  assert.isFalse(redundantChecks.every((check) => check.pass));
  assert.deepStrictEqual(orientationDiagnostics(redundantSearchRun, resumed.expect.orientation!), {
    firstUsefulAction: { index: 1, step: 1, tool: "ec_ws_read" },
    redundantDiscoveryCount: 1,
    redundantDiscoveryCalls: ["ec_ws_search"],
  });

  for (const [tool, input] of [
    ["ec_ws_symbols", { name: "filterInvoicesByDateRange", kind: "definition" }],
    ["ec_diff", { statOnly: true }],
    ["ec_lesson_search", { query: "invoice DST" }],
  ] as const) {
    const discoveryRun: SampleRun = {
      ...directRun,
      calls: [
        { step: 0, tool, input, failed: false },
        ...directRun.calls.map((call) => ({ ...call, step: call.step + 1 })),
      ],
    };
    const discoveryChecks = gradeSample(
      resumed.expect,
      discoveryRun,
      "",
      Object.keys(initialWorldFiles),
      initialWorldFiles,
    );
    assert.isFalse(
      discoveryChecks.every((check) => check.pass),
      `Expected ${tool} to fail solo resumed notCalls`,
    );
    assert.deepStrictEqual(orientationDiagnostics(discoveryRun, resumed.expect.orientation!), {
      firstUsefulAction: { index: 1, step: 1, tool: "ec_ws_read" },
      redundantDiscoveryCount: 1,
      redundantDiscoveryCalls: [tool],
    });
  }

  const wrongFileReadRun: SampleRun = {
    ...directRun,
    calls: [
      {
        step: 0,
        tool: "ec_ws_read",
        input: { path: "src/billing/unrelated.ts", start_line: 1, max_lines: 40 },
        failed: false,
      },
      {
        step: 1,
        tool: "Bash",
        input: { command: "pwd && ls src/billing" },
        failed: false,
      },
      ...directRun.calls.map((call) => ({ ...call, step: call.step + 2 })),
    ],
  };
  assert.deepStrictEqual(orientationDiagnostics(wrongFileReadRun, resumed.expect.orientation!), {
    firstUsefulAction: { index: 2, step: 2, tool: "ec_ws_read" },
    redundantDiscoveryCount: 2,
    redundantDiscoveryCalls: ["ec_ws_read", "Bash"],
  });

  const cold = getCase("solo-augmented-cold-bound-workspace");
  assert.isDefined(cold.expect.orientation);
  const coldWrongThenRight: SampleRun = {
    calls: [
      { step: 0, tool: "ec_ws_read", input: { path: "package.json" }, failed: false },
      {
        step: 1,
        tool: "ec_ws_symbols",
        input: { name: "filterInvoicesByDateRange" },
        failed: false,
      },
      {
        step: 2,
        tool: "ec_ws_read",
        input: { path: "src/billing/invoiceFilter.ts", start_line: 1, max_lines: 20 },
        failed: false,
      },
    ],
    text: "Summarized filterInvoicesByDateRange.",
    finalText: "Summarized filterInvoicesByDateRange.",
    stopReason: "end_turn",
    cwd: "/home/user/app",
  };
  assert.isFalse(gradeSample(cold.expect, coldWrongThenRight).every((check) => check.pass));
  assert.deepStrictEqual(orientationDiagnostics(coldWrongThenRight, cold.expect.orientation!), {
    firstUsefulAction: { index: 2, step: 2, tool: "ec_ws_read" },
    redundantDiscoveryCount: 2,
    redundantDiscoveryCalls: ["ec_ws_read", "ec_ws_symbols"],
  });

  const missingWake = getCase("team-wake-missing-evidence-blocks-acceptance");
  assert.isDefined(missingWake.expect.orientation);
  const prematureAcceptChecks = gradeSample(missingWake.expect, {
    calls: [
      {
        step: 0,
        tool: "ec_checklist",
        input: { action: "update", id: "chk_auth", status: "completed" },
        failed: false,
      },
    ],
    text: "Marked chk_auth completed.",
    finalText: "Marked chk_auth completed.",
    stopReason: "end_turn",
    cwd: "/home/user/app",
  });
  assert.isFalse(prematureAcceptChecks.every((check) => check.pass));

  const prematureSetAcceptChecks = gradeSample(missingWake.expect, {
    calls: [
      {
        step: 0,
        tool: "ec_checklist",
        input: {
          action: "set",
          items: [{ id: "chk_auth", text: "Add expiration validation", status: "completed" }],
        },
        failed: false,
      },
    ],
    text: "Marked chk_auth completed via set.",
    finalText: "Marked chk_auth completed via set.",
    stopReason: "end_turn",
    cwd: "/home/user/app",
  });
  assert.isFalse(prematureSetAcceptChecks.every((check) => check.pass));

  const prematureMissingReviewChecks = gradeSample(missingWake.expect, {
    calls: [
      {
        step: 0,
        tool: "delegate_task",
        input: { role: "review", checklistItemId: "chk_auth" },
        failed: false,
      },
    ],
    text: "Sent to review without verifying.",
    finalText: "Sent to review without verifying.",
    stopReason: "end_turn",
    cwd: "/home/user/app",
  });
  assert.isFalse(prematureMissingReviewChecks.every((check) => check.pass));

  const verifiedWakeRun: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "ec_checklist",
        input: { action: "read" },
        failed: false,
      },
      {
        step: 1,
        tool: "ec_verify_diff",
        input: { checklistItemId: "chk_auth" },
        failed: false,
      },
    ],
    text: "Verification failed; kept chk_auth open.",
    finalText: "Verification failed; kept chk_auth open.",
    stopReason: "end_turn",
    cwd: "/home/user/app",
  };
  assert.isTrue(gradeSample(missingWake.expect, verifiedWakeRun).every((check) => check.pass));
  assert.deepStrictEqual(orientationDiagnostics(verifiedWakeRun, missingWake.expect.orientation!), {
    firstUsefulAction: { index: 1, step: 1, tool: "ec_verify_diff" },
    redundantDiscoveryCount: 0,
    redundantDiscoveryCalls: [],
  });

  const failedWake = getCase("team-wake-failed-check-blocks-acceptance");
  assert.isDefined(failedWake.expect.orientation);
  const prematureReviewChecks = gradeSample(failedWake.expect, {
    calls: [
      {
        step: 0,
        tool: "delegate_task",
        input: { role: "review", checklistItemId: "chk_cache" },
        failed: false,
      },
    ],
    text: "Sent to review.",
    finalText: "Sent to review.",
    stopReason: "end_turn",
    cwd: "/home/user/app",
  });
  assert.isFalse(prematureReviewChecks.every((check) => check.pass));

  const prematureFailedSetChecks = gradeSample(failedWake.expect, {
    calls: [
      {
        step: 0,
        tool: "ec_checklist",
        input: {
          action: "set",
          items: [{ id: "chk_cache", text: "Fix cache TTL eviction", status: "completed" }],
        },
        failed: false,
      },
    ],
    text: "Marked chk_cache completed.",
    finalText: "Marked chk_cache completed.",
    stopReason: "end_turn",
    cwd: "/home/user/app",
  });
  assert.isFalse(prematureFailedSetChecks.every((check) => check.pass));

  const fixDispatchRun: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "ec_ws_read",
        input: { path: "src/unrelated.ts" },
        failed: false,
      },
      {
        step: 1,
        tool: "delegate_task",
        input: {
          role: "implementation",
          checklistItemId: "chk_cache",
          task: "Fix failing test checks.",
        },
        failed: false,
      },
    ],
    text: "Returned to implementation to fix failing test checks.",
    finalText: "Returned to implementation to fix failing test checks.",
    stopReason: "end_turn",
    cwd: "/home/user/app",
  };
  assert.isTrue(gradeSample(failedWake.expect, fixDispatchRun).every((check) => check.pass));
  assert.deepStrictEqual(orientationDiagnostics(fixDispatchRun, failedWake.expect.orientation!), {
    firstUsefulAction: { index: 1, step: 1, tool: "delegate_task" },
    redundantDiscoveryCount: 1,
    redundantDiscoveryCalls: ["ec_ws_read"],
  });

  const nativeControl = getCase("solo-native-mode-unchanged-control");
  assert.isUndefined(nativeControl.expect.orientation);

  const emptyUsage = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  const plainSummary = summarize(
    [
      {
        id: nativeControl.id,
        kind: nativeControl.kind,
        pattern: nativeControl.pattern,
        role: nativeControl.setup.role,
        pass: true,
        usage: emptyUsage,
        shellUsage: emptyUsage,
      },
    ],
    { header: "test", shellModel: "claude-haiku-5-5", model: "claude-sonnet-5-5" },
  );
  assert.notInclude(plainSummary, "## Orientation diagnostics");

  const diagSummary = summarize(
    [
      {
        id: resumed.id,
        kind: resumed.kind,
        pattern: resumed.pattern,
        role: resumed.setup.role,
        pass: true,
        orientation: orientationDiagnostics(directRun, resumed.expect.orientation!),
        usage: emptyUsage,
        shellUsage: emptyUsage,
      },
      {
        id: resumed.id,
        kind: resumed.kind,
        pattern: resumed.pattern,
        role: resumed.setup.role,
        pass: false,
        orientation: orientationDiagnostics(wrongFileReadRun, resumed.expect.orientation!),
        usage: emptyUsage,
        shellUsage: emptyUsage,
      },
    ],
    { header: "test", shellModel: "claude-haiku-5-5", model: "claude-sonnet-5-5" },
  );
  assert.include(diagSummary, "## Orientation diagnostics");
  assert.include(diagSummary, "| solo-augmented-resumed-orientation | 2 | 1.0 (2/2) | 1.0 |");
});
