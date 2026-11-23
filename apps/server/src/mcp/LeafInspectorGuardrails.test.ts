import { assert, describe, it } from "@effect/vitest";

import {
  buildInspectorRunKey,
  isAntigravitySpillOutputRelativePath,
  LeafInspectorGuardrails,
} from "./LeafInspectorGuardrails.ts";

const makeReadBlock = (
  path: string,
  startLine: number,
  endLine: number,
  totalLines: number,
  extraFlags?: string,
): string => {
  const flagPart = extraFlags ? `, ${extraFlags}` : "";
  const header = `${path} L${startLine}-${endLine}/${totalLines} (typescript, 512B${flagPart})`;
  if (endLine < startLine) return header;
  const rows = [header];
  for (let line = startLine; line <= endLine; line += 1) {
    rows.push(`${line}| line ${line}`);
  }
  return rows.join("\n");
};

describe("isAntigravitySpillOutputRelativePath", () => {
  it("matches only strict <convId>/.system_generated/steps/<stepId>/output.txt paths", () => {
    assert.isTrue(
      isAntigravitySpillOutputRelativePath(
        "c38c5ec8-1dff-42d7-be3b-73d9d9cc5784/.system_generated/steps/42/output.txt",
      ),
    );
    assert.isTrue(
      isAntigravitySpillOutputRelativePath("conv_1/.system_generated/steps/step-9/output.txt"),
    );

    const rejected = [
      "",
      "/conv/.system_generated/steps/1/output.txt",
      "conv/.system_generated/steps/1/output.txt/",
      "../.system_generated/steps/1/output.txt",
      "./.system_generated/steps/1/output.txt",
      "conv/.system_generated/steps/../output.txt",
      "conv/.system_generated/steps/./output.txt",
      "conv/.system_generated/logs/transcript.jsonl",
      "conv/.system_generated/steps/1/other.txt",
      "conv/.system_generated/steps/1/nested/output.txt",
      "conv\\.system_generated\\steps\\1\\output.txt",
      "conv/.system_generated/steps/1/output.txt\0",
      "conv//steps/1/output.txt",
      "conv/.system_generated/steps//output.txt",
    ];
    for (const candidate of rejected) {
      assert.isFalse(
        isAntigravitySpillOutputRelativePath(candidate),
        `expected rejection for ${JSON.stringify(candidate)}`,
      );
    }
  });
});

describe("LeafInspectorGuardrails", () => {
  it("enforces 1..17 normal, 18..25 warning, and 26+ block on search/read while allowing scratchpad/checklist", () => {
    const guardrails = new LeafInspectorGuardrails();
    const runKey = buildInspectorRunKey("thread-1", "run-1");

    for (let call = 1; call <= 17; call += 1) {
      const decision = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_search",
        args: { query: `q${call}` },
      });
      assert.equal(decision.action, "proceed");
      if (decision.action !== "proceed") continue;
      assert.deepEqual(decision.telemetry, {
        callCount: call,
        budgetWarningAppended: false,
        budgetBlocked: false,
        dedupedSliceCount: 0,
      });
      const after = guardrails.afterCall(decision.plan, `hit ${call}`);
      assert.equal(after.output, `hit ${call}`);
      assert.isFalse(after.telemetry.budgetWarningAppended);
    }

    for (let call = 18; call <= 25; call += 1) {
      const decision = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_search",
        args: { query: `q${call}` },
      });
      assert.equal(decision.action, "proceed");
      if (decision.action !== "proceed") continue;
      assert.deepEqual(decision.telemetry, {
        callCount: call,
        budgetWarningAppended: true,
        budgetBlocked: false,
        dedupedSliceCount: 0,
      });
      const after = guardrails.afterCall(decision.plan, `hit ${call}`);
      assert.include(after.output, `Inspector budget warning: call ${call}/25`);
      assert.notInclude(after.output, "\u2014");
      assert.isTrue(after.telemetry.budgetWarningAppended);
    }

    const blockedSearch = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_search",
      args: { query: "too-late" },
    });
    assert.equal(blockedSearch.action, "block");
    if (blockedSearch.action === "block") {
      assert.include(blockedSearch.message, "26/25");
      assert.include(blockedSearch.message, "synthesize");
      assert.deepEqual(blockedSearch.telemetry, {
        callCount: 26,
        budgetWarningAppended: false,
        budgetBlocked: true,
        dedupedSliceCount: 0,
      });
    }

    const blockedRead = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/app.ts" },
    });
    assert.equal(blockedRead.action, "block");
    if (blockedRead.action === "block") {
      assert.equal(blockedRead.telemetry.callCount, 27);
      assert.isTrue(blockedRead.telemetry.budgetBlocked);
    }

    const scratchpadAllowed = guardrails.beforeCall({
      runKey,
      toolName: "ec_scratchpad",
      args: { action: "read" },
    });
    assert.equal(scratchpadAllowed.action, "proceed");
    if (scratchpadAllowed.action === "proceed") {
      assert.isFalse(scratchpadAllowed.telemetry.budgetBlocked);
    }

    const checklistAllowed = guardrails.beforeCall({
      runKey,
      toolName: "ec_checklist",
      args: { action: "list" },
    });
    assert.equal(checklistAllowed.action, "proceed");
    if (checklistAllowed.action === "proceed") {
      assert.isFalse(checklistAllowed.telemetry.budgetBlocked);
    }
  });

  it("isolates concurrent threads, resets on new activeRunId, supports clearRun/clearThread, and evicts LRU runs", () => {
    const guardrails = new LeafInspectorGuardrails({ maxRuns: 3 });
    const runA1 = buildInspectorRunKey("thread-a", "run-1");
    const runA2 = buildInspectorRunKey("thread-a", "run-2");
    const runB1 = buildInspectorRunKey("thread-b", "run-1");

    const d1 = guardrails.beforeCall({
      runKey: runA1,
      toolName: "ec_ws_read",
      args: { path: "src/a.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(d1.action, "proceed");
    if (d1.action === "proceed") {
      guardrails.afterCall(d1.plan, makeReadBlock("src/a.ts", 1, 20, 20));
    }

    // Same file in a new run on the same thread or on a concurrent thread is NOT deduped.
    const dA2 = guardrails.beforeCall({
      runKey: runA2,
      toolName: "ec_ws_read",
      args: { path: "src/a.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(dA2.action, "proceed");
    assert.equal(guardrails.getCallCount(runA2), 1);

    const dB1 = guardrails.beforeCall({
      runKey: runB1,
      toolName: "ec_ws_read",
      args: { path: "src/a.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(dB1.action, "proceed");
    assert.equal(guardrails.activeRunCount(), 3);

    // Touch runA1 so runA2 becomes least-recently-used; adding thread-c evicts runA2.
    const touchA1 = guardrails.beforeCall({
      runKey: runA1,
      toolName: "ec_ws_read",
      args: { path: "src/a.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(touchA1.action, "short_circuit");

    const runC1 = buildInspectorRunKey("thread-c", null, "req-ns-1");
    guardrails.beforeCall({ runKey: runC1, toolName: "ec_ws_search", args: { query: "x" } });
    assert.equal(guardrails.activeRunCount(), 3);
    assert.equal(guardrails.getCallCount(runA2), 0);
    assert.equal(guardrails.getCallCount(runA1), 2);

    guardrails.clearRun(runB1);
    assert.equal(guardrails.getCallCount(runB1), 0);
    assert.equal(guardrails.activeRunCount(), 2);

    guardrails.clearThread("thread-a");
    assert.equal(guardrails.getCallCount(runA1), 0);
    assert.equal(guardrails.getCallCount(runC1), 1);
  });

  it("normalizes Windows root/path casing and slashes, merges contiguous intervals, and uses knownTotalLines for short files", () => {
    const guardrails = new LeafInspectorGuardrails();
    const runKey = buildInspectorRunKey("thread-win", "run-1");

    // 1st read: 60-line file with default max_lines=200.
    const first = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src\\Short.ts" },
      canonicalRoot: "C:\\Github\\Repo",
    });
    assert.equal(first.action, "proceed");
    if (first.action === "proceed") {
      guardrails.afterCall(first.plan, makeReadBlock("src/Short.ts", 1, 60, 60));
    }

    // Repeat default read with different slash/root/path casing short-circuits via knownTotalLines=60.
    const repeatShort = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "./src/short.ts" },
      canonicalRoot: "c:/github/repo/",
    });
    assert.equal(repeatShort.action, "short_circuit");
    if (repeatShort.action === "short_circuit") {
      assert.include(repeatShort.output, "already read earlier in this run");
      assert.include(repeatShort.output, "L1-60");
      assert.equal(repeatShort.telemetry.dedupedSliceCount, 1);
    }

    // Contiguous intervals [1, 50] + [51, 100] merge into [1, 100] so [20, 80] short-circuits.
    guardrails.recordReadInterval(runKey, "C:\\Github\\Repo", "src/big.ts", 1, 50, 300);
    guardrails.recordReadInterval(runKey, "c:/github/repo", "src\\BIG.ts", 51, 100, 300);
    assert.deepEqual(guardrails.getReadIntervals(runKey, "C:\\Github\\Repo", "src/big.ts"), [
      { start: 1, end: 100 },
    ]);

    const mergedHit = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "C:\\Github\\Repo\\src\\big.ts", startLine: 20, endLine: 80 },
      canonicalRoot: "C:\\Github\\Repo",
    });
    assert.equal(mergedHit.action, "short_circuit");
    if (mergedHit.action === "short_circuit") {
      assert.include(mergedHit.output, "covered by L1-100");
    }

    // POSIX paths remain case-sensitive.
    guardrails.recordReadInterval(runKey, "/repo", "src/Case.ts", 1, 20, 20);
    const posixOtherCase = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/case.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(posixOtherCase.action, "proceed");
  });

  it("trims prefix, suffix, and dual partial overlaps without mutating input args and annotates omitted lines", () => {
    const guardrails = new LeafInspectorGuardrails();
    const runKey = buildInspectorRunKey("thread-trim", "run-1");

    // Prefix overlap: [1, 100] read, request [60, 160] -> trims to [101, 160].
    guardrails.recordReadInterval(runKey, "/repo", "src/a.ts", 1, 100, 300);
    const rawPrefixArgs = { path: "src/a.ts", startLine: 60, endLine: 160 };
    const prefixDecision = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: rawPrefixArgs,
      canonicalRoot: "/repo",
    });
    assert.equal(prefixDecision.action, "proceed");
    assert.deepEqual(rawPrefixArgs, { path: "src/a.ts", startLine: 60, endLine: 160 });
    if (prefixDecision.action === "proceed") {
      assert.deepEqual(prefixDecision.args, {
        path: "src/a.ts",
        start_line: 101,
        end_line: 160,
        max_lines: 60,
      });
      assert.equal(prefixDecision.telemetry.dedupedSliceCount, 1);
      const after = guardrails.afterCall(
        prefixDecision.plan,
        makeReadBlock("src/a.ts", 101, 160, 300, "truncated"),
      );
      assert.include(after.output, "[src/a.ts L60-100 already read earlier in this run]");
      assert.include(after.output, "src/a.ts L101-160/300");
      assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "src/a.ts"), [
        { start: 1, end: 160 },
      ]);
    }

    // Suffix overlap: [101, 200] read, request [60, 160] -> trims to [60, 100].
    guardrails.recordReadInterval(runKey, "/repo", "src/b.ts", 101, 200, 300);
    const suffixDecision = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/b.ts", start_line: 60, end_line: 160 },
      canonicalRoot: "/repo",
    });
    assert.equal(suffixDecision.action, "proceed");
    if (suffixDecision.action === "proceed") {
      assert.deepEqual(suffixDecision.args, {
        path: "src/b.ts",
        start_line: 60,
        end_line: 100,
        max_lines: 41,
      });
      const after = guardrails.afterCall(
        suffixDecision.plan,
        makeReadBlock("src/b.ts", 60, 100, 300, "truncated"),
      );
      assert.include(after.output, "[src/b.ts L101-160 already read earlier in this run]");
      assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "src/b.ts"), [
        { start: 60, end: 200 },
      ]);
    }

    // Both prefix and suffix overlap: [1, 50] and [150, 200] read, request [30, 170] -> [51, 149].
    guardrails.recordReadInterval(runKey, "/repo", "src/c.ts", 1, 50, 300);
    guardrails.recordReadInterval(runKey, "/repo", "src/c.ts", 150, 200, 300);
    const bothDecision = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/c.ts", start_line: 30, end_line: 170 },
      canonicalRoot: "/repo",
    });
    assert.equal(bothDecision.action, "proceed");
    if (bothDecision.action === "proceed") {
      assert.deepEqual(bothDecision.args, {
        path: "src/c.ts",
        start_line: 51,
        end_line: 149,
        max_lines: 99,
      });
      const after = guardrails.afterCall(
        bothDecision.plan,
        makeReadBlock("src/c.ts", 51, 149, 300, "truncated"),
      );
      assert.include(after.output, "[src/c.ts L30-50, L150-170 already read earlier in this run]");
    }
  });

  it("deduplicates mixed and fully-covered batched reads[] while preserving slice order", () => {
    const guardrails = new LeafInspectorGuardrails();
    const runKey = buildInspectorRunKey("thread-batch", "run-1");

    guardrails.recordReadInterval(runKey, "/repo", "src/a.ts", 1, 100, 100);
    guardrails.recordReadInterval(runKey, "/repo", "src/b.ts", 1, 50, 200);

    // Mixed batch: slice 0 covered, slice 1 trimmed, slice 2 unseen.
    const mixed = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "src/a.ts", start_line: 10, end_line: 40 },
          { path: "src/b.ts", start_line: 30, end_line: 80 },
          { path: "src/c.ts", start_line: 1, end_line: 25 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(mixed.action, "proceed");
    if (mixed.action === "proceed") {
      assert.equal(mixed.telemetry.dedupedSliceCount, 2);
      assert.deepEqual(mixed.args, {
        reads: [
          { path: "src/b.ts", start_line: 51, end_line: 80, max_lines: 30 },
          { path: "src/c.ts", start_line: 1, end_line: 25 },
        ],
      });
      const handlerOutput = [
        makeReadBlock("src/b.ts", 51, 80, 200, "truncated"),
        makeReadBlock("src/c.ts", 1, 25, 25),
      ].join("\n\n");
      const finalized = guardrails.afterCall(mixed.plan, handlerOutput);
      const idxA = finalized.output.indexOf("src/a.ts L10-40 [already read earlier in this run");
      const idxBNote = finalized.output.indexOf(
        "[src/b.ts L30-50 already read earlier in this run]",
      );
      const idxBBlock = finalized.output.indexOf("src/b.ts L51-80/200");
      const idxC = finalized.output.indexOf("src/c.ts L1-25/25");
      assert.isAbove(idxA, -1);
      assert.isAbove(idxBNote, idxA);
      assert.isAbove(idxBBlock, idxBNote);
      assert.isAbove(idxC, idxBBlock);
    }

    // All slices covered now -> complete short-circuit, zero disk I/O.
    const allCovered = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "src/a.ts" },
          { path: "src/b.ts", start_line: 1, end_line: 80 },
          { path: "src/c.ts" },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(allCovered.action, "short_circuit");
    if (allCovered.action === "short_circuit") {
      assert.equal(allCovered.telemetry.dedupedSliceCount, 3);
      assert.include(allCovered.output, "src/a.ts L1-100 [already read earlier in this run");
      assert.include(allCovered.output, "src/b.ts L1-80 [already read earlier in this run");
      assert.include(allCovered.output, "src/c.ts L1-25 [already read earlier in this run");
    }
  });

  it("handles symbol-targeted reads, empty files, omitted byte-cap stubs, and malformed args safely", () => {
    const guardrails = new LeafInspectorGuardrails();
    const runKey = buildInspectorRunKey("thread-sym", "run-1");

    // First symbol read executes and records both symbol and interval [40, 85].
    const sym1 = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/parser.ts", symbol: "parseConfig" },
      canonicalRoot: "/repo",
    });
    assert.equal(sym1.action, "proceed");
    if (sym1.action === "proceed") {
      guardrails.afterCall(sym1.plan, makeReadBlock("src/parser.ts", 40, 85, 200, "truncated"));
    }

    // Repeat identical symbol read short-circuits.
    const sym2 = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/parser.ts", symbol: "parseConfig" },
      canonicalRoot: "/repo",
    });
    assert.equal(sym2.action, "short_circuit");
    if (sym2.action === "short_circuit") {
      assert.include(sym2.output, "already read earlier in this run");
      assert.include(sym2.output, "parseConfig");
      assert.include(sym2.output, "L40-85");
    }

    // Subsequent range read covered by the symbol's interval also short-circuits.
    const coveredBySym = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/parser.ts", start_line: 45, end_line: 80 },
      canonicalRoot: "/repo",
    });
    assert.equal(coveredBySym.action, "short_circuit");

    // Empty file L1-0/0 dedups cleanly on repeat read.
    const empty1 = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "empty.txt" },
      canonicalRoot: "/repo",
    });
    assert.equal(empty1.action, "proceed");
    if (empty1.action === "proceed") {
      guardrails.afterCall(empty1.plan, "empty.txt L1-0/0 (text, 0B)");
    }
    const empty2 = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "empty.txt" },
      canonicalRoot: "/repo",
    });
    assert.equal(empty2.action, "short_circuit");
    if (empty2.action === "short_circuit") {
      assert.include(empty2.output, "already read earlier in this run");
    }

    // Omitted byte-cap stub (endLine < startLine with totalLines > 0) does NOT mark lines as read.
    guardrails.recordReadOutput(
      runKey,
      "src/capped.ts L10-9/100 (typescript, 9000B, truncated, next_start_line=10)",
      "/repo",
    );
    assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "src/capped.ts"), []);
    const cappedRetry = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/capped.ts", start_line: 10, end_line: 50 },
      canonicalRoot: "/repo",
    });
    assert.equal(cappedRetry.action, "proceed");

    // Invalid inputs pass through untouched for handler/schema validation.
    for (const invalidArgs of [{}, { reads: [] }, { path: "a.ts", reads: [{ path: "b.ts" }] }]) {
      const res = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: invalidArgs,
        canonicalRoot: "/repo",
      });
      assert.equal(res.action, "proceed");
      if (res.action === "proceed") {
        assert.deepEqual(res.args, invalidArgs);
      }
    }
  });
});
