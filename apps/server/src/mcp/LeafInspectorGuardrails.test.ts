import { assert, describe, it } from "@effect/vitest";

import {
  buildInspectorRunKey,
  isAntigravitySpillOutputRelativePath,
  LeafInspectorGuardrails,
} from "./LeafInspectorGuardrails.ts";
import { sanitizeToolArguments } from "./McpArgumentSanitizer.ts";
import { formatCappedReadBlocks } from "./toolkits/workspace/format.ts";
import {
  DEFAULT_READ_LINES,
  MAX_BATCH_READ_SLICES,
  MAX_READ_LINES,
} from "./toolkits/workspace/limits.ts";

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

    // 1st read: 60-line file with default DEFAULT_READ_LINES=500.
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

  it("preserves index alignment with a conversation dedup stub in a mixed batch", () => {
    const guardrails = new LeafInspectorGuardrails();
    const runKey = buildInspectorRunKey("thread-mixed-dedup", "run-1");
    const batch = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "src/seen.ts", start_line: 1, end_line: 1 },
          { path: "src/alias.ts", start_line: 1, end_line: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(batch.action, "proceed");
    if (batch.action !== "proceed") return;
    assert.equal(batch.plan.forwardedCount, 2);
    guardrails.afterCall(
      batch.plan,
      [
        "src/seen.ts: already read earlier in this conversation at L1-L1; pass force: true to re-read",
        makeReadBlock("src/target.ts", 1, 1, 5),
      ].join("\n\n"),
    );

    assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "src/seen.ts"), []);
    assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "src/alias.ts"), [
      { start: 1, end: 1 },
    ]);
  });

  it("aligns default/max read windows, explicit 1501 passthrough, batch cap, actual intervals, and symbol headers", () => {
    const guardrails = new LeafInspectorGuardrails();
    const runKey = buildInspectorRunKey("thread-limits", "run-1");

    guardrails.recordReadInterval(runKey, "/repo", "src/med.ts", 1, 100, 1_000);
    const defaultAfterPartial = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/med.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(defaultAfterPartial.action, "proceed");
    if (defaultAfterPartial.action === "proceed") {
      assert.deepEqual(defaultAfterPartial.args, {
        path: "src/med.ts",
        start_line: 101,
        end_line: DEFAULT_READ_LINES,
        max_lines: DEFAULT_READ_LINES - 100,
      });
      guardrails.afterCall(
        defaultAfterPartial.plan,
        makeReadBlock("src/med.ts", 101, 150, 1_000, "truncated, next_start_line=151"),
      );
      assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "src/med.ts"), [
        { start: 1, end: 150 },
      ]);
    }

    // Explicit max_lines=1500 and alias maxLines=1500 trim against recorded actual intervals,
    // while explicit 1501 passes through untouched for schema rejection.
    const explicit1500 = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/med.ts", start_line: 100, maxLines: MAX_READ_LINES },
      canonicalRoot: "/repo",
    });
    assert.equal(explicit1500.action, "proceed");
    if (explicit1500.action === "proceed") {
      assert.deepEqual(explicit1500.args, {
        path: "src/med.ts",
        start_line: 151,
        end_line: 1_000,
        max_lines: 850,
      });
    }

    const explicit1501 = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/med.ts", start_line: 1, max_lines: MAX_READ_LINES + 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(explicit1501.action, "proceed");
    if (explicit1501.action === "proceed") {
      assert.deepEqual(explicit1501.args, {
        path: "src/med.ts",
        start_line: 1,
        max_lines: MAX_READ_LINES + 1,
      });
      assert.equal(explicit1501.telemetry.dedupedSliceCount, 0);
    }

    // Batches up to MAX_BATCH_READ_SLICES (12) dedup; 13 slices pass through untouched for validation.
    guardrails.recordReadInterval(runKey, "/repo", "src/batch.ts", 1, 10, 200);
    const maxBatch = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: {
        reads: Array.from({ length: MAX_BATCH_READ_SLICES }, () => ({
          path: "src/batch.ts",
          start_line: 1,
          end_line: 10,
        })),
      },
      canonicalRoot: "/repo",
    });
    assert.equal(maxBatch.action, "short_circuit");
    if (maxBatch.action === "short_circuit") {
      assert.equal(maxBatch.telemetry.dedupedSliceCount, MAX_BATCH_READ_SLICES);
    }

    const overBatchArgs = {
      reads: Array.from({ length: MAX_BATCH_READ_SLICES + 1 }, () => ({
        path: "src/batch.ts",
        start_line: 1,
        end_line: 10,
      })),
    };
    const overBatch = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: overBatchArgs,
      canonicalRoot: "/repo",
    });
    assert.equal(overBatch.action, "proceed");
    if (overBatch.action === "proceed") {
      assert.deepEqual(overBatch.args, overBatchArgs);
      assert.equal(overBatch.telemetry.dedupedSliceCount, 0);
    }

    // Symbol reads with explicit max_lines must not falsely dedup against unrelated L1..N reads,
    // real `[kind name Lstart-Lend]` symbol headers parse cleanly, and symbol_truncated/line_truncated
    // responses do not poison symbol or interval caches.
    const symWithMax = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/med.ts", symbol: "laterFn", max_lines: 100 },
      canonicalRoot: "/repo",
    });
    assert.equal(symWithMax.action, "proceed");
    if (symWithMax.action === "proceed") {
      assert.deepEqual(symWithMax.args, {
        path: "src/med.ts",
        symbol: "laterFn",
        max_lines: 100,
      });
      guardrails.afterCall(
        symWithMax.plan,
        "src/med.ts [fn laterFn L700-L850] L700-799/1000 (typescript, 2000B, truncated, symbol_truncated, next_start_line=800)\n700| export function laterFn() {",
      );
      assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "src/med.ts"), [
        { start: 1, end: 150 },
        { start: 700, end: 799 },
      ]);
    }

    // Follow-up plain symbol read executes because the prior read was max_lines/symbol_truncated.
    const symFull = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/med.ts", symbol: "laterFn" },
      canonicalRoot: "/repo",
    });
    assert.equal(symFull.action, "proceed");
    if (symFull.action === "proceed") {
      guardrails.afterCall(
        symFull.plan,
        "src/med.ts [fn laterFn L700-L850] L700-850/1000 (typescript, 3200B, truncated)\n700| export function laterFn() {",
      );
    }
    const symRepeat = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/med.ts", symbol: "laterFn" },
      canonicalRoot: "/repo",
    });
    assert.equal(symRepeat.action, "short_circuit");

    const plainSymTrunc = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/plain-sym.ts", symbol: "bigFn" },
      canonicalRoot: "/repo",
    });
    assert.equal(plainSymTrunc.action, "proceed");
    if (plainSymTrunc.action === "proceed") {
      guardrails.afterCall(
        plainSymTrunc.plan,
        "src/plain-sym.ts [fn bigFn L10-L1600] L10-1509/2000 (typescript, 32000B, truncated, symbol_truncated, next_start_line=1510)\n10| export function bigFn() {",
      );
      assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "src/plain-sym.ts"), [
        { start: 10, end: 1509 },
      ]);
    }
    const plainSymRetry = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/plain-sym.ts", symbol: "bigFn" },
      canonicalRoot: "/repo",
    });
    assert.equal(plainSymRetry.action, "proceed");
    if (plainSymRetry.action === "proceed") {
      guardrails.afterCall(
        plainSymRetry.plan,
        "src/plain-sym.ts [fn bigFn L10-L1600] L10-1600/2000 (typescript, 35000B, truncated)\n10| export function bigFn() {",
      );
    }
    const plainSymCached = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/plain-sym.ts", symbol: "bigFn" },
      canonicalRoot: "/repo",
    });
    assert.equal(plainSymCached.action, "short_circuit");

    guardrails.recordReadOutput(
      runKey,
      [
        "src/plain.ts L40-60/100 (typescript, 400B, truncated)\n40| export function helper() {}",
        "src/clipped.ts L1-1/10 (text, 20000B, truncated, line_truncated, next_start_line=2)\n1| xxxx…",
        "guide [fn helper L1-L2] L1-2/10 (text, 20B)\n1| a\n2| b",
      ].join("\n\n"),
      "/repo",
    );
    assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "src/plain.ts"), [
      { start: 40, end: 60 },
    ]);
    assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "src/clipped.ts"), []);
    assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "guide"), []);
    assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "guide [fn helper L1-L2]"), []);
    const guideReadAfterRawRecord = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "guide", start_line: 1, end_line: 2 },
      canonicalRoot: "/repo",
    });
    assert.equal(guideReadAfterRawRecord.action, "proceed");
    const literalGuideReadAfterRawRecord = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "guide [fn helper L1-L2]", start_line: 1, end_line: 2 },
      canonicalRoot: "/repo",
    });
    assert.equal(literalGuideReadAfterRawRecord.action, "proceed");
  });

  it("disambiguates partial-batch fallback headers against forwarded slice paths", () => {
    const guardrails = new LeafInspectorGuardrails();

    const literalRun = buildInspectorRunKey("t-partial-literal", "r1");
    const literalBatch = guardrails.beforeCall({
      runKey: literalRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide [fn helper L1-L2]", start_line: 1, end_line: 2 },
          { path: "other.ts", start_line: 1, end_line: 2 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(literalBatch.action, "proceed");
    if (literalBatch.action === "proceed") {
      guardrails.afterCall(
        literalBatch.plan,
        "guide [fn helper L1-L2] L1-2/10 (text, 20B)\n1| a\n2| b",
      );
    }
    assert.deepEqual(guardrails.getReadIntervals(literalRun, "/repo", "guide [fn helper L1-L2]"), [
      { start: 1, end: 2 },
    ]);
    assert.deepEqual(guardrails.getReadIntervals(literalRun, "/repo", "guide"), []);
    const firstGuideRead = guardrails.beforeCall({
      runKey: literalRun,
      toolName: "ec_ws_read",
      args: { path: "guide", start_line: 1, end_line: 2 },
      canonicalRoot: "/repo",
    });
    assert.equal(firstGuideRead.action, "proceed");

    const ambiguousRun = buildInspectorRunKey("t-partial-ambiguous", "r1");
    const ambiguousBatch = guardrails.beforeCall({
      runKey: ambiguousRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide [fn helper L1-L2]", start_line: 1, end_line: 2 },
          { path: "guide", symbol: "helper" },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(ambiguousBatch.action, "proceed");
    if (ambiguousBatch.action === "proceed") {
      guardrails.afterCall(
        ambiguousBatch.plan,
        "guide [fn helper L1-L2] L1-2/10 (text, 20B)\n1| a\n2| b",
      );
    }
    assert.deepEqual(
      guardrails.getReadIntervals(ambiguousRun, "/repo", "guide [fn helper L1-L2]"),
      [],
    );
    assert.deepEqual(guardrails.getReadIntervals(ambiguousRun, "/repo", "guide"), []);
    const literalFirstRead = guardrails.beforeCall({
      runKey: ambiguousRun,
      toolName: "ec_ws_read",
      args: { path: "guide [fn helper L1-L2]", start_line: 1, end_line: 2 },
      canonicalRoot: "/repo",
    });
    assert.equal(literalFirstRead.action, "proceed");
    const guideFirstRead = guardrails.beforeCall({
      runKey: ambiguousRun,
      toolName: "ec_ws_read",
      args: { path: "guide", start_line: 1, end_line: 2 },
      canonicalRoot: "/repo",
    });
    assert.equal(guideFirstRead.action, "proceed");
    const guideSymRead = guardrails.beforeCall({
      runKey: ambiguousRun,
      toolName: "ec_ws_read",
      args: { path: "guide", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(guideSymRead.action, "proceed");

    const symPartialRun = buildInspectorRunKey("t-partial-symbol", "r1");
    const symBatch = guardrails.beforeCall({
      runKey: symPartialRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "src/sym.ts", symbol: "helper" },
          { path: "src/missing.ts", start_line: 1, end_line: 5 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(symBatch.action, "proceed");
    if (symBatch.action === "proceed") {
      guardrails.afterCall(
        symBatch.plan,
        "src/sym.ts [fn helper L40-L60] L40-60/100 (typescript, 400B)\n40| export function helper() {}",
      );
    }
    assert.deepEqual(guardrails.getReadIntervals(symPartialRun, "/repo", "src/sym.ts"), [
      { start: 40, end: 60 },
    ]);

    const unmatchedRun = buildInspectorRunKey("t-partial-unmatched", "r1");
    const unmatchedBatch = guardrails.beforeCall({
      runKey: unmatchedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "src/a.ts", start_line: 1, end_line: 5 },
          { path: "src/b.ts", start_line: 1, end_line: 5 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(unmatchedBatch.action, "proceed");
    if (unmatchedBatch.action === "proceed") {
      guardrails.afterCall(
        unmatchedBatch.plan,
        "src/a.ts [fn helper L1-L5] L1-5/20 (typescript, 100B)\n1| export function helper() {}",
      );
    }
    assert.deepEqual(guardrails.getReadIntervals(unmatchedRun, "/repo", "src/a.ts"), []);
  });

  it("honors batch-inherited context_lines/contextLines and slice overrides on cached symbol reads", () => {
    const guardrails = new LeafInspectorGuardrails();
    const runKey = buildInspectorRunKey("t-batch-symbol-context", "r1");

    const initial = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/f.ts", symbol: "f" },
      canonicalRoot: "/repo",
    });
    assert.equal(initial.action, "proceed");
    if (initial.action === "proceed") {
      guardrails.afterCall(
        initial.plan,
        "src/f.ts [fn f L40-L40] L40-40/80 (typescript, 40B, truncated)\n40| export const f = 1;",
      );
    }

    const batchSnake = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { context_lines: 3, reads: [{ path: "src/f.ts", symbol: "f" }] },
      canonicalRoot: "/repo",
    });
    assert.equal(batchSnake.action, "proceed");
    if (batchSnake.action === "proceed") {
      assert.equal(batchSnake.plan.readEntries?.[0]?.kind, "forwarded");
      if (batchSnake.plan.readEntries?.[0]?.kind === "forwarded") {
        assert.equal(batchSnake.plan.readEntries[0].symbolTarget, undefined);
      }
      guardrails.afterCall(
        batchSnake.plan,
        "src/f.ts [fn f L40-L40] L37-43/80 (typescript, 180B, truncated)\n37| // before\n40| export const f = 1;\n43| // after",
      );
    }

    const bareAfterExpanded = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "src/f.ts", symbol: "f" },
      canonicalRoot: "/repo",
    });
    assert.equal(bareAfterExpanded.action, "short_circuit");
    if (bareAfterExpanded.action === "short_circuit") {
      assert.match(bareAfterExpanded.output, /L40-40/);
      assert.notMatch(bareAfterExpanded.output, /L37-43/);
    }

    const batchCamel = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { contextLines: 3, reads: [{ path: "src/f.ts", symbol: "f" }] },
      canonicalRoot: "/repo",
    });
    assert.equal(batchCamel.action, "proceed");
    if (batchCamel.action === "proceed" && batchCamel.plan.readEntries?.[0]?.kind === "forwarded") {
      assert.equal(batchCamel.plan.readEntries[0].symbolTarget, undefined);
    }

    const sliceZeroSnakeOverridesBatch = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { context_lines: 3, reads: [{ path: "src/f.ts", symbol: "f", context_lines: 0 }] },
      canonicalRoot: "/repo",
    });
    assert.equal(sliceZeroSnakeOverridesBatch.action, "short_circuit");

    const sliceZeroCamelOverridesBatch = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { contextLines: 3, reads: [{ path: "src/f.ts", symbol: "f", contextLines: 0 }] },
      canonicalRoot: "/repo",
    });
    assert.equal(sliceZeroCamelOverridesBatch.action, "short_circuit");

    const sliceNonZeroOverridesBatchZero = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { context_lines: 0, reads: [{ path: "src/f.ts", symbol: "f", context_lines: 3 }] },
      canonicalRoot: "/repo",
    });
    assert.equal(sliceNonZeroOverridesBatchZero.action, "proceed");

    const invalidNegativeArgs = {
      context_lines: -1,
      reads: [{ path: "src/f.ts", symbol: "f" }],
    };
    const invalidNegative = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: invalidNegativeArgs,
      canonicalRoot: "/repo",
    });
    assert.equal(invalidNegative.action, "proceed");
    if (invalidNegative.action === "proceed") {
      assert.equal(invalidNegative.args, invalidNegativeArgs);
      assert.equal(invalidNegative.plan.forwardedCount, 0);
    }

    const invalidMixedArgs = {
      context_lines: 0,
      contextLines: 25,
      reads: [{ path: "src/f.ts", symbol: "f" }],
    };
    const invalidMixed = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: invalidMixedArgs,
      canonicalRoot: "/repo",
    });
    assert.equal(invalidMixed.action, "proceed");
    if (invalidMixed.action === "proceed") {
      assert.equal(invalidMixed.args, invalidMixedArgs);
      assert.equal(invalidMixed.plan.forwardedCount, 0);
    }
  });

  it("leaves invalid read aliases, mixed batch args, and invalid top-level/slice fields untouched even when cached", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });
    const runKey = buildInspectorRunKey("t-invalid-read-passthrough", "r1");

    const initial = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", max_lines: 1500 },
      canonicalRoot: "/repo",
    });
    assert.equal(initial.action, "proceed");
    if (initial.action === "proceed") {
      guardrails.afterCall(
        initial.plan,
        "a.ts L1-1500/2000 (typescript, 15000B, truncated)\n1| line1\n1500| line1500",
      );
    }

    const cached = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", max_lines: 1500 },
      canonicalRoot: "/repo",
    });
    assert.equal(cached.action, "short_circuit");

    const equalMaxLinesCached = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", max_lines: 1500, maxLines: 1500 },
      canonicalRoot: "/repo",
    });
    assert.equal(equalMaxLinesCached.action, "short_circuit");

    const initialSymbol = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", symbol: "f" },
      canonicalRoot: "/repo",
    });
    assert.equal(initialSymbol.action, "proceed");
    if (initialSymbol.action === "proceed") {
      guardrails.afterCall(
        initialSymbol.plan,
        "a.ts [fn f L40-L40] L40-40/2000 (typescript, 20B)\n40| export function f() {}",
      );
    }

    const cachedSymbol = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", symbol: "f" },
      canonicalRoot: "/repo",
    });
    assert.equal(cachedSymbol.action, "short_circuit");

    const equalContextCached = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { context_lines: 0, contextLines: 0, reads: [{ path: "a.ts", symbol: "f" }] },
      canonicalRoot: "/repo",
    });
    assert.equal(equalContextCached.action, "short_circuit");

    const passthroughCases: ReadonlyArray<Record<string, unknown>> = [
      { path: "a.ts", max_lines: 1500, maxLines: 1501 },
      { path: "a.ts", max_lines: 1500, MaxLines: 0 },
      { path: "a.ts", max_lines: 1, maxLines: 2 },
      { path: "a.ts", start_line: 1, startLine: 0 },
      { path: "a.ts", start_line: 1, startLine: 1e20 },
      { reads: [{ path: "a.ts", start_line: 1, startLine: 1e20 }] },
      { reads: [{ path: "a.ts", start_line: 1, startLine: 2 }] },
      { context_lines: 0, contextLines: 3, reads: [{ path: "a.ts", symbol: "f" }] },
      { reads: [{ path: "a.ts", symbol: "f", context_lines: 0, contextLines: 3 }] },
      { path: "a.ts", end_line: 10, endLine: 1e20 },
      { path: "a.ts", symbol: "f", start_line: 1 },
      { reads: [{ path: "a.ts", max_lines: 1500, maxLines: 1501 }] },
      { max_lines: 1501, reads: [{ path: "a.ts", max_lines: 1500 }] },
      { start_line: 1, reads: [{ path: "a.ts", max_lines: 1500 }] },
      { symbol: "f", reads: [{ path: "a.ts", max_lines: 1500 }] },
      { path: "", reads: [{ path: "a.ts", max_lines: 1500 }] },
      { path: "a.ts", symbol: "" },
      { path: "a.ts", force: "yes" },
      { path: "a.ts", reads: "bad" },
      { reads: [{ path: "a.ts", symbol: "" }] },
      { reads: [{ path: "a.ts", force: "yes" }] },
    ];

    for (const args of passthroughCases) {
      const decision = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args,
        canonicalRoot: "/repo",
      });
      assert.equal(decision.action, "proceed", `expected proceed for ${JSON.stringify(args)}`);
      if (decision.action === "proceed") {
        assert.equal(decision.args, args, `expected untouched args for ${JSON.stringify(args)}`);
        assert.equal(
          decision.plan.forwardedCount,
          0,
          `expected forwardedCount 0 for ${JSON.stringify(args)}`,
        );
      }
    }
  });

  it("preserves guardrail passthrough and cache short-circuit after sanitizeToolArguments in HTTP pipeline order", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });
    const runKey = buildInspectorRunKey("t-http-pipeline", "r1");

    const initial = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", start_line: 1, max_lines: MAX_READ_LINES },
      canonicalRoot: "/repo",
    });
    assert.equal(initial.action, "proceed");
    if (initial.action === "proceed") {
      guardrails.afterCall(initial.plan, makeReadBlock("a.ts", 1, MAX_READ_LINES, 2000));
    }

    const equalAliasCases: ReadonlyArray<{
      readonly rawArgs: Record<string, unknown>;
      readonly expectedSanitized: Record<string, unknown>;
    }> = [
      {
        rawArgs: { path: "a.ts", end_line: 2000, endLine: 2000 },
        expectedSanitized: {
          path: "a.ts",
          end_line: MAX_READ_LINES,
          endLine: MAX_READ_LINES,
          max_lines: MAX_READ_LINES,
        },
      },
      {
        rawArgs: { reads: [{ path: "a.ts", end_line: 2000, endLine: 2000 }] },
        expectedSanitized: {
          reads: [
            {
              path: "a.ts",
              end_line: MAX_READ_LINES,
              endLine: MAX_READ_LINES,
              max_lines: MAX_READ_LINES,
            },
          ],
        },
      },
    ];

    for (const { rawArgs, expectedSanitized } of equalAliasCases) {
      const sanitized = sanitizeToolArguments("ec_ws_read", rawArgs);
      assert.deepEqual(sanitized.args, expectedSanitized);
      const decision = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: sanitized.args,
        canonicalRoot: "/repo",
      });
      assert.equal(
        decision.action,
        "short_circuit",
        `expected short_circuit for ${JSON.stringify(rawArgs)}`,
      );
    }

    const passthroughPipelineCases: ReadonlyArray<Record<string, unknown>> = [
      { path: "a.ts", end_line: 2000, endLine: 1500 },
      { reads: [{ path: "a.ts", end_line: 2000, endLine: 1500 }] },
      { path: "a.ts", end_line: 1500, max_lines: null },
      { path: "a.ts", end_line: 1500, maxLines: null },
      { path: "a.ts", end_line: 1500, start_line: null },
      { reads: [{ path: "a.ts", end_line: 1500, max_lines: null }] },
      { path: "a.ts", end_line: 2000, force: null },
      { context_lines: 2, contextLines: 3, reads: [{ path: "a.ts", end_line: 2000 }] },
      { force: null, reads: [{ path: "a.ts", end_line: 2000 }] },
      {
        reads: [
          { path: "a.ts", end_line: 2000 },
          { path: "b.ts", force: null },
        ],
      },
    ];

    for (const rawArgs of passthroughPipelineCases) {
      const sanitized = sanitizeToolArguments("ec_ws_read", rawArgs);
      assert.deepEqual(
        sanitized.args,
        rawArgs,
        `expected sanitizer to leave ${JSON.stringify(rawArgs)} untouched`,
      );
      assert.deepEqual(
        sanitized.coercions,
        [],
        `expected no coercions for ${JSON.stringify(rawArgs)}`,
      );
      const decision = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: sanitized.args,
        canonicalRoot: "/repo",
      });
      assert.equal(decision.action, "proceed", `expected proceed for ${JSON.stringify(rawArgs)}`);
      if (decision.action === "proceed") {
        assert.deepEqual(
          decision.args,
          rawArgs,
          `expected untouched args for ${JSON.stringify(rawArgs)}`,
        );
        assert.equal(
          decision.plan.forwardedCount,
          0,
          `expected forwardedCount 0 for ${JSON.stringify(rawArgs)}`,
        );
      }
    }
  });

  it("bypasses read deduplication and trimming when force is true while enforcing call budget", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });
    const runKey = buildInspectorRunKey("t-force-reread", "r1");

    const seedRange = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", max_lines: MAX_READ_LINES },
      canonicalRoot: "/repo",
    });
    assert.equal(seedRange.action, "proceed");
    if (seedRange.action === "proceed") {
      guardrails.afterCall(seedRange.plan, makeReadBlock("a.ts", 1, MAX_READ_LINES, 2000));
    }

    const seedSymbol = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", symbol: "f" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedSymbol.action, "proceed");
    if (seedSymbol.action === "proceed") {
      guardrails.afterCall(
        seedSymbol.plan,
        "a.ts [fn f L40-L40] L40-40/2000 (typescript, 20B)\n40| export function f() {}",
      );
    }

    const seedEmpty = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "empty.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedEmpty.action, "proceed");
    if (seedEmpty.action === "proceed") {
      guardrails.afterCall(seedEmpty.plan, "empty.ts L1-0/0 (typescript, 0B)");
    }

    // 1. Single read with force: true forwards untrimmed.
    const singleForceArgs = { path: "a.ts", max_lines: MAX_READ_LINES, force: true };
    const singleForce = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: singleForceArgs,
      canonicalRoot: "/repo",
    });
    assert.equal(singleForce.action, "proceed");
    if (singleForce.action === "proceed") {
      assert.equal(singleForce.telemetry.dedupedSliceCount, 0);
      assert.equal(singleForce.plan.dedupedSliceCount, 0);
      assert.equal(singleForce.plan.forwardedCount, 1);
      assert.deepEqual(singleForce.args, singleForceArgs);
    }

    // 2. Partial overlap with force: true forwards untrimmed with no omittedNote.
    const overlapForceArgs = { path: "a.ts", start_line: 1000, max_lines: 1000, force: true };
    const overlapForce = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: overlapForceArgs,
      canonicalRoot: "/repo",
    });
    assert.equal(overlapForce.action, "proceed");
    if (overlapForce.action === "proceed") {
      assert.equal(overlapForce.telemetry.dedupedSliceCount, 0);
      assert.equal(overlapForce.plan.dedupedSliceCount, 0);
      assert.equal(overlapForce.plan.forwardedCount, 1);
      assert.deepEqual(overlapForce.args, overlapForceArgs);
      const firstEntry = overlapForce.plan.readEntries?.[0];
      assert.equal(firstEntry?.kind, "forwarded");
      if (firstEntry?.kind === "forwarded") {
        assert.equal(firstEntry.omittedNote, undefined);
      }
    }

    // 3. Batch-level force: true forwards cached slice undeduped.
    const batchForceArgs = { force: true, reads: [{ path: "a.ts", max_lines: MAX_READ_LINES }] };
    const batchForce = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: batchForceArgs,
      canonicalRoot: "/repo",
    });
    assert.equal(batchForce.action, "proceed");
    if (batchForce.action === "proceed") {
      assert.equal(batchForce.telemetry.dedupedSliceCount, 0);
      assert.equal(batchForce.plan.dedupedSliceCount, 0);
      assert.equal(batchForce.plan.forwardedCount, 1);
    }

    // 4. Per-slice force: true forwards cached slice undeduped.
    const sliceForce = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { reads: [{ path: "a.ts", max_lines: MAX_READ_LINES, force: true }] },
      canonicalRoot: "/repo",
    });
    assert.equal(sliceForce.action, "proceed");
    if (sliceForce.action === "proceed") {
      assert.equal(sliceForce.telemetry.dedupedSliceCount, 0);
      assert.equal(sliceForce.plan.dedupedSliceCount, 0);
      assert.equal(sliceForce.plan.forwardedCount, 1);
    }

    // 5. Slice-over-batch force precedence.
    const sliceFalseOverridesBatchTrue = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { force: true, reads: [{ path: "a.ts", max_lines: MAX_READ_LINES, force: false }] },
      canonicalRoot: "/repo",
    });
    assert.equal(sliceFalseOverridesBatchTrue.action, "short_circuit");

    const sliceTrueOverridesBatchFalse = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { force: false, reads: [{ path: "a.ts", max_lines: MAX_READ_LINES, force: true }] },
      canonicalRoot: "/repo",
    });
    assert.equal(sliceTrueOverridesBatchFalse.action, "proceed");
    if (sliceTrueOverridesBatchFalse.action === "proceed") {
      assert.equal(sliceTrueOverridesBatchFalse.telemetry.dedupedSliceCount, 0);
      assert.equal(sliceTrueOverridesBatchFalse.plan.dedupedSliceCount, 0);
      assert.equal(sliceTrueOverridesBatchFalse.plan.forwardedCount, 1);
    }

    // 6. Forced cached symbol and forced cached empty file proceed; non-empty read clears emptyFileSeen.
    const forcedSymbol = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", symbol: "f", force: true },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedSymbol.action, "proceed");
    if (forcedSymbol.action === "proceed") {
      assert.equal(forcedSymbol.telemetry.dedupedSliceCount, 0);
      assert.equal(forcedSymbol.plan.forwardedCount, 1);
      guardrails.afterCall(
        forcedSymbol.plan,
        "a.ts [fn f L42-L42] L42-42/2000 (typescript, 20B)\n42| export function f() {}",
      );
    }
    const symbolRecached = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", symbol: "f" },
      canonicalRoot: "/repo",
    });
    assert.equal(symbolRecached.action, "short_circuit");
    if (symbolRecached.action === "short_circuit") {
      assert.include(symbolRecached.output, "L42-42");
    }

    const cachedEmpty = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "empty.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(cachedEmpty.action, "short_circuit");

    const forcedEmpty = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "empty.ts", force: true },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedEmpty.action, "proceed");
    if (forcedEmpty.action === "proceed") {
      assert.equal(forcedEmpty.telemetry.dedupedSliceCount, 0);
      assert.equal(forcedEmpty.plan.forwardedCount, 1);
      guardrails.afterCall(forcedEmpty.plan, makeReadBlock("empty.ts", 1, 10, 20));
    }

    const afterEmptyFilled = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "empty.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(afterEmptyFilled.action, "proceed");
    if (afterEmptyFilled.action === "proceed") {
      assert.deepEqual(afterEmptyFilled.args, {
        path: "empty.ts",
        start_line: 11,
        end_line: 20,
        max_lines: 10,
      });
    }

    // 7. Call-count budget cap still blocks when force: true.
    const budgetedGuardrails = new LeafInspectorGuardrails({ warnAtCall: 1, maxCalls: 2 });
    const budgetRunKey = buildInspectorRunKey("t-force-budget", "r1");
    assert.equal(
      budgetedGuardrails.beforeCall({
        runKey: budgetRunKey,
        toolName: "ec_ws_read",
        args: { path: "a.ts", force: true },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
    assert.equal(
      budgetedGuardrails.beforeCall({
        runKey: budgetRunKey,
        toolName: "ec_ws_read",
        args: { path: "a.ts", force: true },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
    const overBudgetForce = budgetedGuardrails.beforeCall({
      runKey: budgetRunKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", force: true },
      canonicalRoot: "/repo",
    });
    assert.equal(overBudgetForce.action, "block");
  });

  it("clears empty-file cache when a forced read returns line_truncated in aligned or partial-batch responses", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });
    const runKey = buildInspectorRunKey("t-empty-line-truncated", "r1");

    // Aligned single-read path: empty file grows to one long line that returns line_truncated.
    const emptyRead = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "grows.txt" },
      canonicalRoot: "/repo",
    });
    assert.equal(emptyRead.action, "proceed");
    if (emptyRead.action === "proceed") {
      guardrails.afterCall(emptyRead.plan, "grows.txt L1-0/0 (text, 0B)\n(empty file)");
    }
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "grows.txt" },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const forcedSingle = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "grows.txt", force: true },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedSingle.action, "proceed");
    if (forcedSingle.action === "proceed") {
      guardrails.afterCall(
        forcedSingle.plan,
        "grows.txt L1-1/1 (text, 20000B, truncated, line_truncated, next_start_line=2)\n1| long-line-prefix",
      );
    }

    const afterSingleForced = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "grows.txt" },
      canonicalRoot: "/repo",
    });
    assert.equal(afterSingleForced.action, "proceed");

    // Partial-batch path: 2 forwarded reads, only 1 block returns with line_truncated.
    const emptyBatchRead = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "grows-batch.txt" },
      canonicalRoot: "/repo",
    });
    assert.equal(emptyBatchRead.action, "proceed");
    if (emptyBatchRead.action === "proceed") {
      guardrails.afterCall(emptyBatchRead.plan, "grows-batch.txt L1-0/0 (text, 0B)\n(empty file)");
    }
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "grows-batch.txt" },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const forcedBatch = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { force: true, reads: [{ path: "grows-batch.txt" }, { path: "other.txt" }] },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedBatch.action, "proceed");
    if (forcedBatch.action === "proceed") {
      assert.equal(forcedBatch.plan.forwardedCount, 2);
      guardrails.afterCall(
        forcedBatch.plan,
        "grows-batch.txt L1-1/1 (text, 20000B, truncated, line_truncated, next_start_line=2)\n1| long-line-prefix",
      );
    }

    const afterBatchForced = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "grows-batch.txt" },
      canonicalRoot: "/repo",
    });
    assert.equal(afterBatchForced.action, "proceed");
  });

  it("invalidates stale seenSymbols when a forced symbol refresh is truncated or partial-batch", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });
    const runKey = buildInspectorRunKey("t-symbol-truncated-refresh", "r1");

    // Aligned forced symbol refresh returning symbol_truncated.
    const initialSymbol = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", symbol: "f" },
      canonicalRoot: "/repo",
    });
    assert.equal(initialSymbol.action, "proceed");
    if (initialSymbol.action === "proceed") {
      guardrails.afterCall(
        initialSymbol.plan,
        "a.ts [fn f L1-L1] L1-1/10 (typescript, 20B)\n1| export function f() {}",
      );
    }
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "a.ts", symbol: "f" },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const forcedSymbol = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", symbol: "f", force: true },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedSymbol.action, "proceed");
    if (forcedSymbol.action === "proceed") {
      guardrails.afterCall(
        forcedSymbol.plan,
        "a.ts [fn f L1-L1600] L1-500/1600 (typescript, 5000B, truncated, symbol_truncated)\n1| export function f() {",
      );
    }

    const afterTruncatedRefresh = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", symbol: "f" },
      canonicalRoot: "/repo",
    });
    assert.equal(afterTruncatedRefresh.action, "proceed");

    // Partial-batch forced symbol refresh invalidates stale seenSymbols.
    const initialBatchSymbol = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "b.ts", symbol: "g" },
      canonicalRoot: "/repo",
    });
    assert.equal(initialBatchSymbol.action, "proceed");
    if (initialBatchSymbol.action === "proceed") {
      guardrails.afterCall(
        initialBatchSymbol.plan,
        "b.ts [fn g L1-L1] L1-1/10 (typescript, 20B)\n1| export function g() {}",
      );
    }
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "b.ts", symbol: "g" },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const forcedBatchSymbol = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { force: true, reads: [{ path: "b.ts", symbol: "g" }, { path: "missing.ts" }] },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedBatchSymbol.action, "proceed");
    if (forcedBatchSymbol.action === "proceed") {
      assert.equal(forcedBatchSymbol.plan.forwardedCount, 2);
      guardrails.afterCall(
        forcedBatchSymbol.plan,
        "b.ts [fn g L1-L1600] L1-500/1600 (typescript, 5000B, truncated, symbol_truncated)\n1| export function g() {",
      );
    }

    const afterPartialBatchSymbol = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "b.ts", symbol: "g" },
      canonicalRoot: "/repo",
    });
    assert.equal(afterPartialBatchSymbol.action, "proceed");
  });

  it("clips or clears cached intervals and out-of-bounds symbols when a file empties or shrinks", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });
    const runKey = buildInspectorRunKey("t-shrink-eof-clip", "r1");

    const seed = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.txt", start_line: 1, max_lines: 10 },
      canonicalRoot: "/repo",
    });
    assert.equal(seed.action, "proceed");
    if (seed.action === "proceed") {
      guardrails.afterCall(seed.plan, "a.txt L1-10/10 (text, 100B)\n1| line1\n10| line10");
    }
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "a.txt", start_line: 2, max_lines: 9 },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const forcedEmpty = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.txt", force: true },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedEmpty.action, "proceed");
    if (forcedEmpty.action === "proceed") {
      guardrails.afterCall(forcedEmpty.plan, "a.txt L1-0/0 (text, 0B)\n(empty file)");
    }
    assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "a.txt"), []);

    const forcedRegrownLine1 = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.txt", start_line: 1, max_lines: 1, force: true },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedRegrownLine1.action, "proceed");
    if (forcedRegrownLine1.action === "proceed") {
      guardrails.afterCall(forcedRegrownLine1.plan, "a.txt L1-1/10 (text, 10B)\n1| line1");
    }

    const afterRegrow = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.txt", start_line: 2, max_lines: 9 },
      canonicalRoot: "/repo",
    });
    assert.equal(afterRegrow.action, "proceed");

    const seedShrink = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "shrink.ts", start_line: 2, max_lines: 9 },
      canonicalRoot: "/repo",
    });
    assert.equal(seedShrink.action, "proceed");
    if (seedShrink.action === "proceed") {
      guardrails.afterCall(seedShrink.plan, "shrink.ts L2-10/10 (typescript, 90B)\n2| a\n10| b");
    }
    const seedSymbol = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "shrink.ts", symbol: "tailFn" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedSymbol.action, "proceed");
    if (seedSymbol.action === "proceed") {
      guardrails.afterCall(
        seedSymbol.plan,
        "shrink.ts [fn tailFn L8-L10] L8-10/10 (typescript, 30B)\n8| export function tailFn() {\n9|   return 1;\n10| }",
      );
    }
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "shrink.ts", symbol: "tailFn" },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const nonForcedShrink = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "shrink.ts", start_line: 1, max_lines: 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(nonForcedShrink.action, "proceed");
    if (nonForcedShrink.action === "proceed") {
      guardrails.afterCall(
        nonForcedShrink.plan,
        "shrink.ts L1-1/5 (typescript, 10B)\n1| const x = 1;",
      );
    }
    assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "shrink.ts"), [
      { start: 1, end: 5 },
    ]);
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "shrink.ts", symbol: "tailFn" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
  });

  it("evicts stale seenSymbols on forced symbol reads with context_lines or max_lines", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });
    const runKey = buildInspectorRunKey("t-forced-symbol-context-max", "r1");

    const seedA = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", symbol: "f" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedA.action, "proceed");
    if (seedA.action === "proceed") {
      guardrails.afterCall(
        seedA.plan,
        "a.ts [fn f L1-L1] L1-1/80 (typescript, 20B)\n1| export function f() {}",
      );
    }
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "a.ts", symbol: "f" },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const forcedWithContext = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "a.ts", symbol: "f", context_lines: 1, force: true },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedWithContext.action, "proceed");
    if (forcedWithContext.action === "proceed") {
      guardrails.afterCall(
        forcedWithContext.plan,
        "a.ts [fn f L40-L40] L39-41/80 (typescript, 40B)\n39| // before\n40| export function f() {}\n41| // after",
      );
    }
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "a.ts", symbol: "f" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );

    const seedB = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "b.ts", symbol: "f" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedB.action, "proceed");
    if (seedB.action === "proceed") {
      guardrails.afterCall(
        seedB.plan,
        "b.ts [fn f L1-L1] L1-1/80 (typescript, 20B)\n1| export function f() {}",
      );
    }
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "b.ts", symbol: "f" },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const forcedWithMaxLines = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "b.ts", symbol: "f", max_lines: 5, force: true },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedWithMaxLines.action, "proceed");
    if (forcedWithMaxLines.action === "proceed") {
      guardrails.afterCall(
        forcedWithMaxLines.plan,
        "b.ts [fn f L40-L40] L40-40/80 (typescript, 20B)\n40| export function f() {}",
      );
    }
    assert.equal(
      guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "b.ts", symbol: "f" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
  });

  it("subtracts ambiguous line_truncated blocks across plausible candidates without recording positive coverage", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });

    const forcedRun = buildInspectorRunKey("t-ambiguous-truncated-forced", "r1");
    const seedLiteralForced = guardrails.beforeCall({
      runKey: forcedRun,
      toolName: "ec_ws_read",
      args: { path: "guide [fn helper L1-L2]", start_line: 1, max_lines: 2 },
      canonicalRoot: "/repo",
    });
    assert.equal(seedLiteralForced.action, "proceed");
    if (seedLiteralForced.action === "proceed") {
      guardrails.afterCall(
        seedLiteralForced.plan,
        "guide [fn helper L1-L2] L1-2/2 (text, 20B)\n1| a\n2| b",
      );
    }
    const seedGuideForced = guardrails.beforeCall({
      runKey: forcedRun,
      toolName: "ec_ws_read",
      args: { path: "guide", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedGuideForced.action, "proceed");
    if (seedGuideForced.action === "proceed") {
      guardrails.afterCall(
        seedGuideForced.plan,
        "guide [fn helper L1-L2] L1-2/2 (text, 20B)\n1| a\n2| b",
      );
    }

    const forcedPartialBatch = guardrails.beforeCall({
      runKey: forcedRun,
      toolName: "ec_ws_read",
      args: {
        force: true,
        reads: [
          { path: "guide [fn helper L1-L2]", start_line: 1, max_lines: 1 },
          { path: "guide", symbol: "helper" },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(forcedPartialBatch.action, "proceed");
    if (forcedPartialBatch.action === "proceed") {
      assert.equal(forcedPartialBatch.plan.forwardedCount, 2);
      guardrails.afterCall(
        forcedPartialBatch.plan,
        "guide [fn helper L1-L2] L1-1/2 (text, 20000B, truncated, line_truncated, next_start_line=2)\n1| long-prefix",
      );
    }
    assert.equal(
      guardrails.beforeCall({
        runKey: forcedRun,
        toolName: "ec_ws_read",
        args: { path: "guide [fn helper L1-L2]", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );

    const nonForcedRun = buildInspectorRunKey("t-ambiguous-truncated-nonforced", "r1");
    const seedLiteral = guardrails.beforeCall({
      runKey: nonForcedRun,
      toolName: "ec_ws_read",
      args: { path: "guide [fn helper L1-L2]", start_line: 1, max_lines: 2 },
      canonicalRoot: "/repo",
    });
    assert.equal(seedLiteral.action, "proceed");
    if (seedLiteral.action === "proceed") {
      guardrails.afterCall(
        seedLiteral.plan,
        "guide [fn helper L1-L2] L1-2/4 (text, 20B)\n1| a\n2| b",
      );
    }
    const seedGuide = guardrails.beforeCall({
      runKey: nonForcedRun,
      toolName: "ec_ws_read",
      args: { path: "guide", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedGuide.action, "proceed");
    if (seedGuide.action === "proceed") {
      guardrails.afterCall(
        seedGuide.plan,
        "guide [fn helper L1-L2] L1-2/4 (text, 20B)\n1| a\n2| b",
      );
    }

    const nonForcedPartialBatch = guardrails.beforeCall({
      runKey: nonForcedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide [fn helper L1-L2]", start_line: 1, max_lines: 3 },
          { path: "guide", symbol: "helper", context_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(nonForcedPartialBatch.action, "proceed");
    if (nonForcedPartialBatch.action === "proceed") {
      assert.equal(nonForcedPartialBatch.plan.forwardedCount, 2);
      guardrails.afterCall(
        nonForcedPartialBatch.plan,
        "guide [fn helper L1-L2] L1-1/4 (text, 20000B, truncated, line_truncated, next_start_line=2)\n1| long-prefix",
      );
    }
    assert.deepEqual(
      guardrails.getReadIntervals(nonForcedRun, "/repo", "guide [fn helper L1-L2]"),
      [{ start: 2, end: 2 }],
    );
    assert.deepEqual(guardrails.getReadIntervals(nonForcedRun, "/repo", "guide"), [
      { start: 2, end: 2 },
    ]);
    assert.equal(
      guardrails.beforeCall({
        runKey: nonForcedRun,
        toolName: "ec_ws_read",
        args: { path: "guide [fn helper L1-L2]", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
    assert.equal(
      guardrails.beforeCall({
        runKey: nonForcedRun,
        toolName: "ec_ws_read",
        args: { path: "guide", symbol: "helper" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );

    const nonTruncatedPartialBatch = guardrails.beforeCall({
      runKey: nonForcedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide [fn helper L1-L2]", start_line: 3, max_lines: 1 },
          { path: "guide", symbol: "helper", context_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(nonTruncatedPartialBatch.action, "proceed");
    if (nonTruncatedPartialBatch.action === "proceed") {
      assert.equal(nonTruncatedPartialBatch.plan.forwardedCount, 2);
      guardrails.afterCall(
        nonTruncatedPartialBatch.plan,
        "guide [fn helper L1-L2] L3-3/4 (text, 10B)\n3| c",
      );
    }
    assert.deepEqual(
      guardrails.getReadIntervals(nonForcedRun, "/repo", "guide [fn helper L1-L2]"),
      [{ start: 2, end: 2 }],
    );
    assert.deepEqual(guardrails.getReadIntervals(nonForcedRun, "/repo", "guide"), [
      { start: 2, end: 2 },
    ]);

    const directRun = buildInspectorRunKey("t-ambiguous-record-read-output", "r1");
    guardrails.recordReadInterval(directRun, "/repo", "guide [fn helper L1-L2]", 1, 2, 4);
    guardrails.recordReadInterval(directRun, "/repo", "guide", 1, 2, 4);
    guardrails.recordReadOutput(
      directRun,
      "guide [fn helper L1-L2] L1-1/4 (text, 20000B, truncated, line_truncated, next_start_line=2)\n1| long-prefix",
      "/repo",
    );
    assert.deepEqual(guardrails.getReadIntervals(directRun, "/repo", "guide [fn helper L1-L2]"), [
      { start: 2, end: 2 },
    ]);
    assert.deepEqual(guardrails.getReadIntervals(directRun, "/repo", "guide"), [
      { start: 2, end: 2 },
    ]);
    guardrails.recordReadOutput(
      directRun,
      "guide [fn helper L1-L2] L3-4/4 (text, 20B)\n3| c\n4| d",
      "/repo",
    );
    assert.deepEqual(guardrails.getReadIntervals(directRun, "/repo", "guide [fn helper L1-L2]"), [
      { start: 2, end: 2 },
    ]);
    assert.deepEqual(guardrails.getReadIntervals(directRun, "/repo", "guide"), [
      { start: 2, end: 2 },
    ]);
  });

  it("clears stale empty-file cache when an ambiguous partial batch reports non-empty totalLines", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });

    const truncatedRun = buildInspectorRunKey("t-ambiguous-eof-truncated", "r1");
    const seedEmptyTruncated = guardrails.beforeCall({
      runKey: truncatedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedEmptyTruncated.action, "proceed");
    if (seedEmptyTruncated.action === "proceed") {
      guardrails.afterCall(seedEmptyTruncated.plan, "guide.ts L1-0/0 (text, 0B)");
    }

    const ambiguousTruncatedBatch = guardrails.beforeCall({
      runKey: truncatedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "guide.ts", symbol: "helper" }, { path: "guide.ts [fn helper L1-L2]" }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(ambiguousTruncatedBatch.action, "proceed");
    if (ambiguousTruncatedBatch.action === "proceed") {
      assert.equal(ambiguousTruncatedBatch.plan.forwardedCount, 2);
      guardrails.afterCall(
        ambiguousTruncatedBatch.plan,
        "guide.ts [fn helper L1-L2] L1-1/4 (text, 20000B, truncated, line_truncated, next_start_line=2)\n1| long-prefix",
      );
    }

    const retryTruncated = guardrails.beforeCall({
      runKey: truncatedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(retryTruncated.action, "proceed");
    assert.deepEqual(guardrails.getReadIntervals(truncatedRun, "/repo", "guide.ts"), []);

    const nonTruncatedRun = buildInspectorRunKey("t-ambiguous-eof-nontruncated", "r1");
    const seedEmptyNonTruncated = guardrails.beforeCall({
      runKey: nonTruncatedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedEmptyNonTruncated.action, "proceed");
    if (seedEmptyNonTruncated.action === "proceed") {
      guardrails.afterCall(seedEmptyNonTruncated.plan, "guide.ts L1-0/0 (text, 0B)");
    }

    const ambiguousNonTruncatedBatch = guardrails.beforeCall({
      runKey: nonTruncatedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "guide.ts", symbol: "helper" }, { path: "guide.ts [fn helper L1-L2]" }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(ambiguousNonTruncatedBatch.action, "proceed");
    if (ambiguousNonTruncatedBatch.action === "proceed") {
      assert.equal(ambiguousNonTruncatedBatch.plan.forwardedCount, 2);
      guardrails.afterCall(
        ambiguousNonTruncatedBatch.plan,
        "guide.ts [fn helper L1-L2] L1-2/4 (text, 20B)\n1| a\n2| b",
      );
    }

    const retryNonTruncated = guardrails.beforeCall({
      runKey: nonTruncatedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(retryNonTruncated.action, "proceed");
    assert.deepEqual(guardrails.getReadIntervals(nonTruncatedRun, "/repo", "guide.ts"), []);
    assert.deepEqual(
      guardrails.getReadIntervals(nonTruncatedRun, "/repo", "guide.ts [fn helper L1-L2]"),
      [],
    );
  });

  it("clips cached intervals and out-of-bounds symbols on a second ambiguous EOF after knownTotalLines was cleared", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });
    const runKey = buildInspectorRunKey("t-second-ambiguous-eof", "r1");

    const seed = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seed.action, "proceed");
    if (seed.action === "proceed") {
      guardrails.afterCall(
        seed.plan,
        "guide.ts [fn helper L8-L9] L8-9/10 (typescript, 40B)\n8| function helper() {\n9| }",
      );
    }

    const firstAmbiguous = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "guide.ts", symbol: "other" }, { path: "guide.ts [fn other L1-L2]" }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(firstAmbiguous.action, "proceed");
    if (firstAmbiguous.action === "proceed") {
      assert.equal(firstAmbiguous.plan.forwardedCount, 2);
      guardrails.afterCall(
        firstAmbiguous.plan,
        "guide.ts [fn other L1-L2] L1-2/12 (typescript, 20B)\n1| a\n2| b",
      );
    }

    const secondAmbiguous = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "guide.ts", symbol: "another" }, { path: "guide.ts [fn another L1-L2]" }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(secondAmbiguous.action, "proceed");
    if (secondAmbiguous.action === "proceed") {
      assert.equal(secondAmbiguous.plan.forwardedCount, 2);
      guardrails.afterCall(
        secondAmbiguous.plan,
        "guide.ts [fn another L1-L2] L1-2/4 (typescript, 20B)\n1| a\n2| b",
      );
    }

    assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "guide.ts"), []);
    const retryHelper = guardrails.beforeCall({
      runKey,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(retryHelper.action, "proceed");
  });

  it("evicts stale cached symbol locations on truncated or moved symbol refreshes", () => {
    const guardrails = new LeafInspectorGuardrails({ warnAtCall: 50, maxCalls: 60 });

    const partialTruncatedRun = buildInspectorRunKey("t-moved-symbol-partial-truncated", "r1");
    const seedPartialTruncated = guardrails.beforeCall({
      runKey: partialTruncatedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedPartialTruncated.action, "proceed");
    if (seedPartialTruncated.action === "proceed") {
      guardrails.afterCall(
        seedPartialTruncated.plan,
        "guide.ts [fn helper L8-L9] L8-9/10 (typescript, 40B)\n8| function helper() {\n9| }",
      );
    }

    const truncatedPartialBatch = guardrails.beforeCall({
      runKey: partialTruncatedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "guide.ts", symbol: "helper", max_lines: 1 }, { path: "other.ts" }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(truncatedPartialBatch.action, "proceed");
    if (truncatedPartialBatch.action === "proceed") {
      assert.equal(truncatedPartialBatch.plan.forwardedCount, 2);
      guardrails.afterCall(
        truncatedPartialBatch.plan,
        "guide.ts [fn helper L1-L2] L1-1/10 (typescript, 50B, truncated, symbol_truncated)\n1| function helper() {",
      );
    }

    const retryAfterPartialTruncated = guardrails.beforeCall({
      runKey: partialTruncatedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(retryAfterPartialTruncated.action, "proceed");

    const alignedMovedRun = buildInspectorRunKey("t-moved-symbol-aligned-context", "r1");
    const seedAlignedMoved = guardrails.beforeCall({
      runKey: alignedMovedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedAlignedMoved.action, "proceed");
    if (seedAlignedMoved.action === "proceed") {
      guardrails.afterCall(
        seedAlignedMoved.plan,
        "guide.ts [fn helper L8-L9] L8-9/10 (typescript, 40B)\n8| function helper() {\n9| }",
      );
    }

    const alignedMovedContext = guardrails.beforeCall({
      runKey: alignedMovedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper", context_lines: 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(alignedMovedContext.action, "proceed");
    if (alignedMovedContext.action === "proceed") {
      guardrails.afterCall(
        alignedMovedContext.plan,
        "guide.ts [fn helper L1-L2] L1-3/10 (typescript, 60B)\n1| function helper() {\n2| }\n3| const after = 1;",
      );
    }

    const retryAfterAlignedMoved = guardrails.beforeCall({
      runKey: alignedMovedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(retryAfterAlignedMoved.action, "proceed");

    const partialMovedRun = buildInspectorRunKey("t-moved-symbol-partial-context", "r1");
    const seedPartialMoved = guardrails.beforeCall({
      runKey: partialMovedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedPartialMoved.action, "proceed");
    if (seedPartialMoved.action === "proceed") {
      guardrails.afterCall(
        seedPartialMoved.plan,
        "guide.ts [fn helper L8-L9] L8-9/10 (typescript, 40B)\n8| function helper() {\n9| }",
      );
    }

    const partialMovedContext = guardrails.beforeCall({
      runKey: partialMovedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "guide.ts", symbol: "helper", context_lines: 1 }, { path: "other.ts" }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(partialMovedContext.action, "proceed");
    if (partialMovedContext.action === "proceed") {
      assert.equal(partialMovedContext.plan.forwardedCount, 2);
      guardrails.afterCall(
        partialMovedContext.plan,
        "guide.ts [fn helper L1-L2] L1-3/10 (typescript, 60B)\n1| function helper() {\n2| }\n3| const after = 1;",
      );
    }

    const retryAfterPartialMoved = guardrails.beforeCall({
      runKey: partialMovedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(retryAfterPartialMoved.action, "proceed");
  });

  it("invalidates stale seenSymbols on omitted byte-capped read blocks without altering intervals", () => {
    const guardrails = new LeafInspectorGuardrails();
    const otherInput = {
      path: "other.ts",
      language: "typescript",
      sizeBytes: 512,
      startLine: 1,
      endLine: 2,
      totalLines: 10,
      truncated: false,
      lines: [`const first = "${"a".repeat(80)}";`, "const second = 2;"],
    };
    const guideHelperInput = {
      path: "guide.ts",
      symbolHeader: "[fn helper L1-L2]",
      language: "typescript",
      sizeBytes: 512,
      startLine: 1,
      endLine: 3,
      totalLines: 10,
      truncated: false,
      lines: ["function helper() {", "}", "const after = 1;"],
    };
    const omittedOutput = formatCappedReadBlocks([otherInput, guideHelperInput], 170);
    assert.equal(
      omittedOutput,
      [
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "guide.ts [fn helper L1-L2] [omitted: batch output cap reached; re-read with start_line=1]",
      ].join("\n\n"),
    );

    const alignedRun = buildInspectorRunKey("t-omitted-symbol-aligned", "r1");
    const seedAligned = guardrails.beforeCall({
      runKey: alignedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedAligned.action, "proceed");
    if (seedAligned.action === "proceed") {
      guardrails.afterCall(
        seedAligned.plan,
        "guide.ts [fn helper L8-L9] L8-9/10 (typescript, 40B)\n8| function helper() {\n9| }",
      );
    }
    assert.deepEqual(guardrails.getReadIntervals(alignedRun, "/repo", "guide.ts"), [
      { start: 8, end: 9 },
    ]);

    const alignedCapped = guardrails.beforeCall({
      runKey: alignedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "other.ts" }, { path: "guide.ts", symbol: "helper", context_lines: 1 }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(alignedCapped.action, "proceed");
    if (alignedCapped.action === "proceed") {
      assert.equal(alignedCapped.plan.forwardedCount, 2);
      guardrails.afterCall(alignedCapped.plan, omittedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(alignedRun, "/repo", "guide.ts"), [
      { start: 8, end: 9 },
    ]);
    assert.deepEqual(guardrails.getReadIntervals(alignedRun, "/repo", "other.ts"), []);
    const retryAligned = guardrails.beforeCall({
      runKey: alignedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(retryAligned.action, "proceed");

    const partialRun = buildInspectorRunKey("t-omitted-symbol-partial", "r1");
    const seedPartial = guardrails.beforeCall({
      runKey: partialRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedPartial.action, "proceed");
    if (seedPartial.action === "proceed") {
      guardrails.afterCall(
        seedPartial.plan,
        "guide.ts [fn helper L8-L9] L8-9/10 (typescript, 40B)\n8| function helper() {\n9| }",
      );
    }
    assert.deepEqual(guardrails.getReadIntervals(partialRun, "/repo", "guide.ts"), [
      { start: 8, end: 9 },
    ]);

    const partialCapped = guardrails.beforeCall({
      runKey: partialRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "other.ts" },
          { path: "guide.ts", symbol: "helper", context_lines: 1 },
          { path: "third.ts" },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(partialCapped.action, "proceed");
    if (partialCapped.action === "proceed") {
      assert.equal(partialCapped.plan.forwardedCount, 3);
      guardrails.afterCall(partialCapped.plan, omittedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(partialRun, "/repo", "guide.ts"), [
      { start: 8, end: 9 },
    ]);
    assert.deepEqual(guardrails.getReadIntervals(partialRun, "/repo", "other.ts"), []);
    const retryPartial = guardrails.beforeCall({
      runKey: partialRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(retryPartial.action, "proceed");

    const ambiguousRun = buildInspectorRunKey("t-omitted-symbol-ambiguous", "r1");
    const seedAmbiguousSymbol = guardrails.beforeCall({
      runKey: ambiguousRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedAmbiguousSymbol.action, "proceed");
    if (seedAmbiguousSymbol.action === "proceed") {
      guardrails.afterCall(
        seedAmbiguousSymbol.plan,
        "guide.ts [fn helper L8-L9] L8-9/10 (typescript, 40B)\n8| function helper() {\n9| }",
      );
    }
    const seedAmbiguousLiteral = guardrails.beforeCall({
      runKey: ambiguousRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts [fn helper L1-L2]", symbol: "literalHelper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedAmbiguousLiteral.action, "proceed");
    if (seedAmbiguousLiteral.action === "proceed") {
      guardrails.afterCall(
        seedAmbiguousLiteral.plan,
        makeReadBlock("guide.ts [fn helper L1-L2]", 4, 5, 10),
      );
    }
    assert.deepEqual(guardrails.getReadIntervals(ambiguousRun, "/repo", "guide.ts"), [
      { start: 8, end: 9 },
    ]);
    assert.deepEqual(
      guardrails.getReadIntervals(ambiguousRun, "/repo", "guide.ts [fn helper L1-L2]"),
      [{ start: 4, end: 5 }],
    );

    const ambiguousCapped = guardrails.beforeCall({
      runKey: ambiguousRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "other.ts" },
          { path: "guide.ts", symbol: "helper", context_lines: 1 },
          { path: "guide.ts [fn helper L1-L2]", symbol: "literalHelper", context_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(ambiguousCapped.action, "proceed");
    if (ambiguousCapped.action === "proceed") {
      assert.equal(ambiguousCapped.plan.forwardedCount, 3);
      guardrails.afterCall(ambiguousCapped.plan, omittedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(ambiguousRun, "/repo", "guide.ts"), [
      { start: 8, end: 9 },
    ]);
    assert.deepEqual(
      guardrails.getReadIntervals(ambiguousRun, "/repo", "guide.ts [fn helper L1-L2]"),
      [{ start: 4, end: 5 }],
    );
    const retryAmbiguousGuide = guardrails.beforeCall({
      runKey: ambiguousRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(retryAmbiguousGuide.action, "proceed");
    const retryAmbiguousLiteral = guardrails.beforeCall({
      runKey: ambiguousRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts [fn helper L1-L2]", symbol: "literalHelper" },
      canonicalRoot: "/repo",
    });
    assert.equal(retryAmbiguousLiteral.action, "proceed");

    guardrails.recordReadOutput(ambiguousRun, omittedOutput, "/repo");
    assert.deepEqual(guardrails.getReadIntervals(ambiguousRun, "/repo", "guide.ts"), [
      { start: 8, end: 9 },
    ]);
    assert.deepEqual(
      guardrails.getReadIntervals(ambiguousRun, "/repo", "guide.ts [fn helper L1-L2]"),
      [{ start: 4, end: 5 }],
    );
  });

  it("clears stale empty-file and lower EOF state on omitted blocks across aligned, partial-batch, and recordReadOutput paths", () => {
    const guardrails = new LeafInspectorGuardrails();
    const bigLine = "x".repeat(100_000);
    const bigOtherInput = {
      path: "other.ts",
      language: "typescript",
      sizeBytes: 100_000,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
      lines: [bigLine],
    };
    const bigGuideHelperInput = {
      path: "guide.ts",
      symbolHeader: "[fn helper L1-L1]",
      language: "typescript",
      sizeBytes: 100_000,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
      lines: [bigLine],
    };
    const alignedOmittedOutput = formatCappedReadBlocks(
      [bigOtherInput, bigGuideHelperInput],
      8_192,
    );
    assert.equal(
      alignedOmittedOutput,
      [
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "guide.ts [fn helper L1-L1] [omitted: batch output cap reached; re-read with start_line=1]",
      ].join("\n\n"),
    );

    // 1. Aligned omitted block after cached empty file
    const alignedEmptyRun = buildInspectorRunKey("t-omitted-empty-aligned", "r1");
    const seedAlignedEmpty = guardrails.beforeCall({
      runKey: alignedEmptyRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedAlignedEmpty.action, "proceed");
    if (seedAlignedEmpty.action === "proceed") {
      guardrails.afterCall(seedAlignedEmpty.plan, "guide.ts L1-0/0 (typescript, 0B)");
    }
    const alignedBatch = guardrails.beforeCall({
      runKey: alignedEmptyRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "other.ts" }, { path: "guide.ts", symbol: "helper" }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(alignedBatch.action, "proceed");
    if (alignedBatch.action === "proceed") {
      assert.equal(alignedBatch.plan.forwardedCount, 2);
      guardrails.afterCall(alignedBatch.plan, alignedOmittedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(alignedEmptyRun, "/repo", "guide.ts"), []);
    const afterAlignedEmpty = guardrails.beforeCall({
      runKey: alignedEmptyRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(afterAlignedEmpty.action, "proceed");

    // 2. Partial-batch omitted block after cached empty file + ambiguous literal-filename sibling
    const partialOmittedOutput = formatCappedReadBlocks(
      [
        bigOtherInput,
        bigGuideHelperInput,
        {
          path: "third.ts",
          language: "typescript",
          sizeBytes: 32,
          startLine: 1,
          endLine: 1,
          totalLines: 1,
          truncated: false,
          lines: [],
          dedupStub:
            "third.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
        },
      ],
      8_192,
    );
    assert.equal(
      partialOmittedOutput,
      [
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "guide.ts [fn helper L1-L1] [omitted: batch output cap reached; re-read with start_line=1]",
        "third.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
      ].join("\n\n"),
    );

    const partialEmptyRun = buildInspectorRunKey("t-omitted-empty-partial", "r1");
    const seedPartialEmpty = guardrails.beforeCall({
      runKey: partialEmptyRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedPartialEmpty.action, "proceed");
    if (seedPartialEmpty.action === "proceed") {
      guardrails.afterCall(seedPartialEmpty.plan, "guide.ts L1-0/0 (typescript, 0B)");
    }
    const partialBatch = guardrails.beforeCall({
      runKey: partialEmptyRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "other.ts" }, { path: "guide.ts", symbol: "helper" }, { path: "third.ts" }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(partialBatch.action, "proceed");
    if (partialBatch.action === "proceed") {
      assert.equal(partialBatch.plan.forwardedCount, 3);
      guardrails.afterCall(partialBatch.plan, partialOmittedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(partialEmptyRun, "/repo", "guide.ts"), []);
    const afterPartialEmpty = guardrails.beforeCall({
      runKey: partialEmptyRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(afterPartialEmpty.action, "proceed");

    const ambiguousEmptyRun = buildInspectorRunKey("t-omitted-empty-ambiguous", "r1");
    const seedAmbiguousGuideEmpty = guardrails.beforeCall({
      runKey: ambiguousEmptyRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedAmbiguousGuideEmpty.action, "proceed");
    if (seedAmbiguousGuideEmpty.action === "proceed") {
      guardrails.afterCall(seedAmbiguousGuideEmpty.plan, "guide.ts L1-0/0 (typescript, 0B)");
    }
    const seedAmbiguousLiteralEmpty = guardrails.beforeCall({
      runKey: ambiguousEmptyRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts [fn helper L1-L1]" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedAmbiguousLiteralEmpty.action, "proceed");
    if (seedAmbiguousLiteralEmpty.action === "proceed") {
      guardrails.afterCall(
        seedAmbiguousLiteralEmpty.plan,
        "guide.ts [fn helper L1-L1] L1-0/0 (typescript, 0B)",
      );
    }
    const ambiguousEmptyBatch = guardrails.beforeCall({
      runKey: ambiguousEmptyRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "other.ts" },
          { path: "guide.ts", symbol: "helper" },
          { path: "guide.ts [fn helper L1-L1]", start_line: 2 },
          { path: "third.ts" },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(ambiguousEmptyBatch.action, "proceed");
    if (ambiguousEmptyBatch.action === "proceed") {
      assert.equal(ambiguousEmptyBatch.plan.forwardedCount, 4);
      guardrails.afterCall(ambiguousEmptyBatch.plan, partialOmittedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(ambiguousEmptyRun, "/repo", "guide.ts"), []);
    assert.deepEqual(
      guardrails.getReadIntervals(ambiguousEmptyRun, "/repo", "guide.ts [fn helper L1-L1]"),
      [],
    );
    const afterAmbiguousGuideEmpty = guardrails.beforeCall({
      runKey: ambiguousEmptyRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(afterAmbiguousGuideEmpty.action, "proceed");
    const afterAmbiguousLiteralEmpty = guardrails.beforeCall({
      runKey: ambiguousEmptyRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts [fn helper L1-L1]", start_line: 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(afterAmbiguousLiteralEmpty.action, "proceed");

    // 3. Grown file omitted block clears stale lower knownTotalLines while preserving intervals
    const grownResumeRun = buildInspectorRunKey("t-omitted-grown-resume", "r1");
    const seedGrownResume = guardrails.beforeCall({
      runKey: grownResumeRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1, max_lines: 5 },
      canonicalRoot: "/repo",
    });
    assert.equal(seedGrownResume.action, "proceed");
    if (seedGrownResume.action === "proceed") {
      guardrails.afterCall(seedGrownResume.plan, makeReadBlock("guide.ts", 1, 5, 5));
    }
    const beforeGrownResume = guardrails.beforeCall({
      runKey: grownResumeRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1, max_lines: 10 },
      canonicalRoot: "/repo",
    });
    assert.equal(beforeGrownResume.action, "short_circuit");

    const grownResumeOutput = formatCappedReadBlocks(
      [
        bigOtherInput,
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 100_000,
          startLine: 6,
          endLine: 6,
          totalLines: 10,
          truncated: false,
          lines: [bigLine],
        },
      ],
      8_192,
    );
    assert.equal(
      grownResumeOutput,
      [
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "guide.ts [omitted: batch output cap reached; re-read with start_line=6]",
      ].join("\n\n"),
    );
    const grownResumeBatch = guardrails.beforeCall({
      runKey: grownResumeRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "other.ts" }, { path: "guide.ts", start_line: 6 }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(grownResumeBatch.action, "proceed");
    if (grownResumeBatch.action === "proceed") {
      assert.equal(grownResumeBatch.plan.forwardedCount, 2);
      guardrails.afterCall(grownResumeBatch.plan, grownResumeOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(grownResumeRun, "/repo", "guide.ts"), [
      { start: 1, end: 5 },
    ]);
    const afterGrownResume = guardrails.beforeCall({
      runKey: grownResumeRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1, max_lines: 10 },
      canonicalRoot: "/repo",
    });
    assert.equal(afterGrownResume.action, "proceed");
    if (afterGrownResume.action === "proceed") {
      assert.deepEqual(afterGrownResume.args, {
        path: "guide.ts",
        start_line: 6,
        end_line: 10,
        max_lines: 5,
      });
      const entry = afterGrownResume.plan.readEntries?.[0];
      assert.equal(entry?.kind, "forwarded");
      if (entry?.kind === "forwarded") {
        assert.include(entry.omittedNote ?? "", "L1-5");
      }
    }

    const grownSpanRun = buildInspectorRunKey("t-omitted-grown-span", "r1");
    const seedGrownSpan = guardrails.beforeCall({
      runKey: grownSpanRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1, max_lines: 5 },
      canonicalRoot: "/repo",
    });
    assert.equal(seedGrownSpan.action, "proceed");
    if (seedGrownSpan.action === "proceed") {
      guardrails.afterCall(seedGrownSpan.plan, makeReadBlock("guide.ts", 1, 5, 5));
    }
    const grownSpanOutput = formatCappedReadBlocks(
      [
        bigOtherInput,
        {
          path: "guide.ts",
          symbolHeader: "[fn tail L6-L8]",
          language: "typescript",
          sizeBytes: 100_000,
          startLine: 1,
          endLine: 1,
          totalLines: 8,
          truncated: false,
          lines: [bigLine],
        },
      ],
      8_192,
    );
    assert.equal(
      grownSpanOutput,
      [
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "guide.ts [fn tail L6-L8] [omitted: batch output cap reached; re-read with start_line=1]",
      ].join("\n\n"),
    );
    const grownSpanBatch = guardrails.beforeCall({
      runKey: grownSpanRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "other.ts" }, { path: "guide.ts", symbol: "tail" }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(grownSpanBatch.action, "proceed");
    if (grownSpanBatch.action === "proceed") {
      assert.equal(grownSpanBatch.plan.forwardedCount, 2);
      guardrails.afterCall(grownSpanBatch.plan, grownSpanOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(grownSpanRun, "/repo", "guide.ts"), [
      { start: 1, end: 5 },
    ]);
    const afterGrownSpan = guardrails.beforeCall({
      runKey: grownSpanRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1, max_lines: 10 },
      canonicalRoot: "/repo",
    });
    assert.equal(afterGrownSpan.action, "proceed");
    if (afterGrownSpan.action === "proceed") {
      assert.deepEqual(afterGrownSpan.args, {
        path: "guide.ts",
        start_line: 6,
        end_line: 10,
        max_lines: 5,
      });
    }

    // 4. recordReadOutput omitted block after cached empty file
    const recordPlainRun = buildInspectorRunKey("t-omitted-record-plain", "r1");
    const seedRecordPlain = guardrails.beforeCall({
      runKey: recordPlainRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedRecordPlain.action, "proceed");
    if (seedRecordPlain.action === "proceed") {
      guardrails.afterCall(seedRecordPlain.plan, "guide.ts L1-0/0 (typescript, 0B)");
    }
    const plainOmittedOutput = formatCappedReadBlocks(
      [
        bigOtherInput,
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 100_000,
          startLine: 1,
          endLine: 1,
          totalLines: 1,
          truncated: false,
          lines: [bigLine],
        },
      ],
      8_192,
    );
    guardrails.recordReadOutput(recordPlainRun, plainOmittedOutput, "/repo");
    assert.deepEqual(guardrails.getReadIntervals(recordPlainRun, "/repo", "guide.ts"), []);
    const afterRecordPlain = guardrails.beforeCall({
      runKey: recordPlainRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(afterRecordPlain.action, "proceed");

    const recordSymbolRun = buildInspectorRunKey("t-omitted-record-symbol", "r1");
    const seedRecordSymbol = guardrails.beforeCall({
      runKey: recordSymbolRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedRecordSymbol.action, "proceed");
    if (seedRecordSymbol.action === "proceed") {
      guardrails.afterCall(seedRecordSymbol.plan, "guide.ts L1-0/0 (typescript, 0B)");
    }
    guardrails.recordReadOutput(recordSymbolRun, alignedOmittedOutput, "/repo");
    assert.deepEqual(guardrails.getReadIntervals(recordSymbolRun, "/repo", "guide.ts"), []);
    const afterRecordSymbol = guardrails.beforeCall({
      runKey: recordSymbolRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(afterRecordSymbol.action, "proceed");
  });

  it("preserves cached intervals when a forced read is omitted by formatCappedReadBlocks", () => {
    const guardrails = new LeafInspectorGuardrails();
    const bigLine = "x".repeat(100_000);
    const bigOtherInput = {
      path: "other.ts",
      language: "typescript",
      sizeBytes: 100_000,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
      lines: [bigLine],
    };
    const bigGuideLine10Input = {
      path: "guide.ts",
      language: "typescript",
      sizeBytes: 100_000,
      startLine: 10,
      endLine: 11,
      totalLines: 20,
      truncated: false,
      lines: [bigLine, bigLine],
    };

    const alignedOmittedOutput = formatCappedReadBlocks(
      [bigOtherInput, bigGuideLine10Input],
      8_192,
    );
    assert.equal(
      alignedOmittedOutput,
      [
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "guide.ts [omitted: batch output cap reached; re-read with start_line=10]",
      ].join("\n\n"),
    );

    const partialOmittedOutput = formatCappedReadBlocks(
      [
        bigOtherInput,
        bigGuideLine10Input,
        {
          path: "third.ts",
          language: "typescript",
          sizeBytes: 32,
          startLine: 1,
          endLine: 1,
          totalLines: 1,
          truncated: false,
          lines: [],
          dedupStub:
            "third.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
        },
      ],
      8_192,
    );

    const runForcedOmittedCase = (runKey: string, partial: boolean): void => {
      const seed = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "helper" },
        canonicalRoot: "/repo",
      });
      assert.equal(seed.action, "proceed");
      if (seed.action === "proceed") {
        guardrails.afterCall(
          seed.plan,
          "guide.ts [fn helper L1-L2] L1-2/2 (typescript, 40B)\n1| export function helper() {\n2| }",
        );
      }

      const reads = partial
        ? [
            { path: "other.ts" },
            { path: "guide.ts", start_line: 10, force: true },
            { path: "third.ts" },
          ]
        : [{ path: "other.ts" }, { path: "guide.ts", start_line: 10, force: true }];
      const batch = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { reads },
        canonicalRoot: "/repo",
      });
      assert.equal(batch.action, "proceed");
      if (batch.action === "proceed") {
        assert.equal(batch.plan.forwardedCount, reads.length);
        guardrails.afterCall(batch.plan, partial ? partialOmittedOutput : alignedOmittedOutput);
      }

      assert.deepEqual(guardrails.getReadIntervals(runKey, "/repo", "guide.ts"), [
        { start: 1, end: 2 },
      ]);
      assert.equal(
        guardrails.beforeCall({
          runKey,
          toolName: "ec_ws_read",
          args: { path: "guide.ts", start_line: 1, end_line: 2 },
          canonicalRoot: "/repo",
        }).action,
        "short_circuit",
      );
      assert.equal(
        guardrails.beforeCall({
          runKey,
          toolName: "ec_ws_read",
          args: { path: "guide.ts", start_line: 10, end_line: 12 },
          canonicalRoot: "/repo",
        }).action,
        "proceed",
      );
      assert.equal(
        guardrails.beforeCall({
          runKey,
          toolName: "ec_ws_read",
          args: { path: "guide.ts", symbol: "helper" },
          canonicalRoot: "/repo",
        }).action,
        "proceed",
      );
    };

    runForcedOmittedCase(buildInspectorRunKey("t-forced-omitted-aligned", "r1"), false);
    runForcedOmittedCase(buildInspectorRunKey("t-forced-omitted-partial", "r1"), true);

    const emptyForcedRun = buildInspectorRunKey("t-forced-omitted-empty", "r1");
    const seedEmpty = guardrails.beforeCall({
      runKey: emptyForcedRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedEmpty.action, "proceed");
    if (seedEmpty.action === "proceed") {
      guardrails.afterCall(seedEmpty.plan, "guide.ts L1-0/0 (typescript, 0B)");
    }
    const emptyOmittedOutput = formatCappedReadBlocks(
      [
        bigOtherInput,
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 100_000,
          startLine: 1,
          endLine: 1,
          totalLines: 1,
          truncated: false,
          lines: [bigLine],
        },
      ],
      8_192,
    );
    const emptyForcedBatch = guardrails.beforeCall({
      runKey: emptyForcedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "other.ts" }, { path: "guide.ts", start_line: 1, force: true }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(emptyForcedBatch.action, "proceed");
    if (emptyForcedBatch.action === "proceed") {
      guardrails.afterCall(emptyForcedBatch.plan, emptyOmittedOutput);
    }
    assert.equal(
      guardrails.beforeCall({
        runKey: emptyForcedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1 },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
  });

  it("invalidates disjoint moved symbols via header identity on omitted blocks while preserving intervals", () => {
    const guardrails = new LeafInspectorGuardrails();
    const bigLine = "x".repeat(100_000);
    const bigOtherInput = {
      path: "other.ts",
      language: "typescript",
      sizeBytes: 100_000,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
      lines: [bigLine],
    };

    const seedSymbolAndRange = (runKey: string, symbolName: string, headerLabel: string): void => {
      const seedSym = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: symbolName },
        canonicalRoot: "/repo",
      });
      assert.equal(seedSym.action, "proceed");
      if (seedSym.action === "proceed") {
        guardrails.afterCall(
          seedSym.plan,
          `guide.ts [${headerLabel} L1-L2] L1-2/25 (typescript, 40B)\n1| export function run() {\n2| }`,
        );
      }
      const seedRange = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 20, end_line: 25 },
        canonicalRoot: "/repo",
      });
      assert.equal(seedRange.action, "proceed");
      if (seedRange.action === "proceed") {
        guardrails.afterCall(
          seedRange.plan,
          "guide.ts L20-25/25 (typescript, 60B)\n20| a\n21| b\n22| c\n23| d\n24| e\n25| f",
        );
      }
    };

    const makeOmittedSymbolOutput = (symbolHeader: string): string =>
      formatCappedReadBlocks(
        [
          bigOtherInput,
          {
            path: "guide.ts",
            symbolHeader,
            language: "typescript",
            sizeBytes: 100_000,
            startLine: 10,
            endLine: 11,
            totalLines: 25,
            truncated: false,
            lines: [bigLine, bigLine],
          },
        ],
        8_192,
      );

    const movedRun = buildInspectorRunKey("t-record-omitted-moved-symbol", "r1");
    seedSymbolAndRange(movedRun, "helper", "fn helper");
    const omittedMovedOutput = makeOmittedSymbolOutput("[fn helper L10-L11]");
    assert.equal(
      omittedMovedOutput,
      [
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "guide.ts [fn helper L10-L11] [omitted: batch output cap reached; re-read with start_line=10]",
      ].join("\n\n"),
    );
    guardrails.recordReadOutput(movedRun, omittedMovedOutput, "/repo");
    assert.equal(
      guardrails.beforeCall({
        runKey: movedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "helper" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
    assert.equal(
      guardrails.beforeCall({
        runKey: movedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 20, end_line: 25 },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const aliasRun = buildInspectorRunKey("t-record-omitted-alias-symbol", "r1");
    seedSymbolAndRange(aliasRun, "Outer::Inner::run", "method Outer.Inner.run");
    const omittedAliasOutput = makeOmittedSymbolOutput("[method Outer.Inner.run L10-L11]");
    guardrails.recordReadOutput(aliasRun, omittedAliasOutput, "/repo");
    assert.equal(
      guardrails.beforeCall({
        runKey: aliasRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "Outer::Inner::run" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
    assert.equal(
      guardrails.beforeCall({
        runKey: aliasRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 20, end_line: 25 },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const fallbackRun = buildInspectorRunKey("t-record-omitted-unparseable-symbol", "r1");
    seedSymbolAndRange(fallbackRun, "helper", "fn helper");
    guardrails.recordReadOutput(
      fallbackRun,
      makeOmittedSymbolOutput("[unparseable L10-L11]"),
      "/repo",
    );
    assert.equal(
      guardrails.beforeCall({
        runKey: fallbackRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "helper" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
    assert.equal(
      guardrails.beforeCall({
        runKey: fallbackRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 20, end_line: 25 },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );

    const alignedAliasRun = buildInspectorRunKey("t-aftercall-omitted-alias-symbol", "r1");
    seedSymbolAndRange(alignedAliasRun, "Outer::Inner::run", "method Outer.Inner.run");
    const alignedAliasBatch = guardrails.beforeCall({
      runKey: alignedAliasRun,
      toolName: "ec_ws_read",
      args: {
        reads: [{ path: "other.ts" }, { path: "guide.ts", symbol: "run" }],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(alignedAliasBatch.action, "proceed");
    if (alignedAliasBatch.action === "proceed") {
      guardrails.afterCall(alignedAliasBatch.plan, omittedAliasOutput);
    }
    assert.equal(
      guardrails.beforeCall({
        runKey: alignedAliasRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "Outer::Inner::run" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
    assert.equal(
      guardrails.beforeCall({
        runKey: alignedAliasRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 20, end_line: 25 },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );
  });

  it("evicts disjoint moved symbols on non-omitted symbol blocks in recordReadOutput while preserving intervals", () => {
    const guardrails = new LeafInspectorGuardrails();
    const runMovedNonOmittedCase = (
      runKey: string,
      symbolName: string,
      headerLabel: string,
    ): void => {
      const seedSym = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: symbolName },
        canonicalRoot: "/repo",
      });
      assert.equal(seedSym.action, "proceed");
      if (seedSym.action === "proceed") {
        guardrails.afterCall(
          seedSym.plan,
          `guide.ts [${headerLabel} L1-L2] L1-2/25 (typescript, 40B)\n1| export function run() {\n2| }`,
        );
      }
      const seedRange = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 20, end_line: 25 },
        canonicalRoot: "/repo",
      });
      assert.equal(seedRange.action, "proceed");
      if (seedRange.action === "proceed") {
        guardrails.afterCall(
          seedRange.plan,
          "guide.ts L20-25/25 (typescript, 60B)\n20| a\n21| b\n22| c\n23| d\n24| e\n25| f",
        );
      }

      guardrails.recordReadOutput(
        runKey,
        `guide.ts [${headerLabel} L10-L11] L10-11/25 (typescript, 40B)\n10| export function run() {\n11| }`,
        "/repo",
      );

      assert.equal(
        guardrails.beforeCall({
          runKey,
          toolName: "ec_ws_read",
          args: { path: "guide.ts", symbol: symbolName },
          canonicalRoot: "/repo",
        }).action,
        "proceed",
      );
      assert.equal(
        guardrails.beforeCall({
          runKey,
          toolName: "ec_ws_read",
          args: { path: "guide.ts", start_line: 20, end_line: 25 },
          canonicalRoot: "/repo",
        }).action,
        "short_circuit",
      );
    };

    runMovedNonOmittedCase(
      buildInspectorRunKey("t-record-non-omitted-moved-symbol", "r1"),
      "helper",
      "fn helper",
    );
    runMovedNonOmittedCase(
      buildInspectorRunKey("t-record-non-omitted-moved-alias", "r1"),
      "Outer::Inner::run",
      "method Outer.Inner.run",
    );
  });

  it("attributes forced refresh per slice rather than per file when same-file ordinary and forced slices mix", () => {
    const guardrails = new LeafInspectorGuardrails();
    const bigLine = "x".repeat(150_000);
    const guideLine5ShortInput = {
      path: "guide.ts",
      language: "typescript",
      sizeBytes: 40,
      startLine: 5,
      endLine: 5,
      totalLines: 20,
      truncated: false,
      lines: ["const five = 5;"],
    };
    const guideLine5BigInput = {
      path: "guide.ts",
      language: "typescript",
      sizeBytes: 150_000,
      startLine: 5,
      endLine: 5,
      totalLines: 20,
      truncated: false,
      lines: [bigLine],
    };
    const guideLine10ShortInput = {
      path: "guide.ts",
      language: "typescript",
      sizeBytes: 40,
      startLine: 10,
      endLine: 10,
      totalLines: 20,
      truncated: false,
      lines: ["const ten = 10;"],
    };
    const guideLine10BigInput = {
      path: "guide.ts",
      language: "typescript",
      sizeBytes: 150_000,
      startLine: 10,
      endLine: 10,
      totalLines: 20,
      truncated: false,
      lines: [bigLine],
    };
    const otherBigInput = {
      path: "other.ts",
      language: "typescript",
      sizeBytes: 150_000,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
      lines: [bigLine],
    };
    const otherDedupInput = {
      path: "other.ts",
      language: "typescript",
      sizeBytes: 32,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
      lines: [],
      dedupStub: "other.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
    };

    const seedGuideLine1AndHelper = (runKey: string): void => {
      const seed = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "helper" },
        canonicalRoot: "/repo",
      });
      assert.equal(seed.action, "proceed");
      if (seed.action === "proceed") {
        guardrails.afterCall(
          seed.plan,
          "guide.ts [fn helper L1-L1] L1-1/20 (typescript, 40B)\n1| export const helper = 1;",
        );
      }
    };

    // 1. Aligned same-file ordinary returned + forced omitted
    const alignedOrdinaryReturnedOutput = formatCappedReadBlocks(
      [guideLine5ShortInput, guideLine10BigInput, otherBigInput],
      8_192,
    );
    assert.equal(
      alignedOrdinaryReturnedOutput,
      [
        "guide.ts L5-5/20 (typescript, 40B)\n5| const five = 5;",
        "guide.ts [omitted: batch output cap reached; re-read with start_line=10]",
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
      ].join("\n\n"),
    );

    const alignedPreservedRun = buildInspectorRunKey("t-same-file-forced-omitted-aligned", "r1");
    seedGuideLine1AndHelper(alignedPreservedRun);
    const alignedPreservedBatch = guardrails.beforeCall({
      runKey: alignedPreservedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 5, max_lines: 1 },
          { path: "guide.ts", start_line: 10, max_lines: 1, force: true },
          { path: "other.ts", start_line: 1, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(alignedPreservedBatch.action, "proceed");
    if (alignedPreservedBatch.action === "proceed") {
      assert.equal(alignedPreservedBatch.plan.forwardedCount, 3);
      guardrails.afterCall(alignedPreservedBatch.plan, alignedOrdinaryReturnedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(alignedPreservedRun, "/repo", "guide.ts"), [
      { start: 1, end: 1 },
      { start: 5, end: 5 },
    ]);
    assert.equal(
      guardrails.beforeCall({
        runKey: alignedPreservedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );
    assert.equal(
      guardrails.beforeCall({
        runKey: alignedPreservedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "helper" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );

    // 2. Partial-batch same-file ordinary returned + forced omitted
    const partialOrdinaryReturnedOutput = formatCappedReadBlocks(
      [guideLine5ShortInput, guideLine10BigInput, otherBigInput, otherDedupInput],
      8_192,
    );
    assert.equal(
      partialOrdinaryReturnedOutput,
      [
        "guide.ts L5-5/20 (typescript, 40B)\n5| const five = 5;",
        "guide.ts [omitted: batch output cap reached; re-read with start_line=10]",
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "other.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
      ].join("\n\n"),
    );

    const partialPreservedRun = buildInspectorRunKey("t-same-file-forced-omitted-partial", "r1");
    seedGuideLine1AndHelper(partialPreservedRun);
    const partialPreservedBatch = guardrails.beforeCall({
      runKey: partialPreservedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 5, max_lines: 1 },
          { path: "guide.ts", start_line: 10, max_lines: 1, force: true },
          { path: "other.ts", start_line: 1, max_lines: 1 },
          { path: "other.ts", start_line: 1, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(partialPreservedBatch.action, "proceed");
    if (partialPreservedBatch.action === "proceed") {
      assert.equal(partialPreservedBatch.plan.forwardedCount, 4);
      guardrails.afterCall(partialPreservedBatch.plan, partialOrdinaryReturnedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(partialPreservedRun, "/repo", "guide.ts"), [
      { start: 1, end: 1 },
      { start: 5, end: 5 },
    ]);
    assert.equal(
      guardrails.beforeCall({
        runKey: partialPreservedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );
    assert.equal(
      guardrails.beforeCall({
        runKey: partialPreservedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "helper" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );

    // 3. Aligned ordinary omitted + forced returned on same file
    const alignedForcedReturnedOutput = formatCappedReadBlocks(
      [guideLine5BigInput, guideLine10ShortInput, otherBigInput],
      8_192,
    );
    assert.equal(
      alignedForcedReturnedOutput,
      [
        "guide.ts [omitted: batch output cap reached; re-read with start_line=5]",
        "guide.ts L10-10/20 (typescript, 40B)\n10| const ten = 10;",
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
      ].join("\n\n"),
    );

    const alignedWipedRun = buildInspectorRunKey("t-same-file-forced-returned-aligned", "r1");
    seedGuideLine1AndHelper(alignedWipedRun);
    const alignedWipedBatch = guardrails.beforeCall({
      runKey: alignedWipedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 5, max_lines: 1 },
          { path: "guide.ts", start_line: 10, max_lines: 1, force: true },
          { path: "other.ts", start_line: 1, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(alignedWipedBatch.action, "proceed");
    if (alignedWipedBatch.action === "proceed") {
      assert.equal(alignedWipedBatch.plan.forwardedCount, 3);
      guardrails.afterCall(alignedWipedBatch.plan, alignedForcedReturnedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(alignedWipedRun, "/repo", "guide.ts"), [
      { start: 10, end: 10 },
    ]);

    // 4. Partial-batch pigeonhole forced confirmed on same file
    const partialPigeonholeOutput = formatCappedReadBlocks(
      [guideLine5ShortInput, guideLine10ShortInput, otherDedupInput],
      8_192,
    );
    assert.equal(
      partialPigeonholeOutput,
      [
        "guide.ts L5-5/20 (typescript, 40B)\n5| const five = 5;",
        "guide.ts L10-10/20 (typescript, 40B)\n10| const ten = 10;",
        "other.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
      ].join("\n\n"),
    );

    const partialWipedRun = buildInspectorRunKey("t-same-file-forced-pigeonhole-partial", "r1");
    seedGuideLine1AndHelper(partialWipedRun);
    const partialWipedBatch = guardrails.beforeCall({
      runKey: partialWipedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 5, max_lines: 1 },
          { path: "guide.ts", start_line: 10, max_lines: 1, force: true },
          { path: "other.ts", start_line: 1, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(partialWipedBatch.action, "proceed");
    if (partialWipedBatch.action === "proceed") {
      assert.equal(partialWipedBatch.plan.forwardedCount, 3);
      guardrails.afterCall(partialWipedBatch.plan, partialPigeonholeOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(partialWipedRun, "/repo", "guide.ts"), [
      { start: 5, end: 5 },
      { start: 10, end: 10 },
    ]);
  });

  it("attributes disjoint partial-batch plain, symbol, and past-EOF forced reads accurately", () => {
    const guardrails = new LeafInspectorGuardrails();
    const bigLine = "x".repeat(150_000);
    const otherShortInput = {
      path: "other.ts",
      language: "typescript",
      sizeBytes: 32,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
      lines: ["const other = 1;"],
    };
    const otherDedupInput = {
      path: "other.ts",
      language: "typescript",
      sizeBytes: 32,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
      lines: [],
      dedupStub: "other.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
    };

    const seedGuideLine1 = (runKey: string, totalLines = 20): void => {
      const seed = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      });
      assert.equal(seed.action, "proceed");
      if (seed.action === "proceed") {
        guardrails.afterCall(
          seed.plan,
          `guide.ts L1-1/${totalLines} (typescript, 40B)\n1| export const one = 1;`,
        );
      }
    };

    // 1. Round-17 reproduction: partial-batch ordinary omitted + forced returned on disjoint plain ranges
    const partialDisjointPlainOutput = formatCappedReadBlocks(
      [
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 150_000,
          startLine: 5,
          endLine: 5,
          totalLines: 20,
          truncated: false,
          lines: [bigLine],
        },
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 40,
          startLine: 10,
          endLine: 10,
          totalLines: 20,
          truncated: false,
          lines: ["const ten = 10;"],
        },
        {
          path: "big.ts",
          language: "typescript",
          sizeBytes: 150_000,
          startLine: 1,
          endLine: 1,
          totalLines: 1,
          truncated: false,
          lines: [bigLine],
        },
        otherShortInput,
        otherDedupInput,
      ],
      131_072,
    );
    assert.equal(
      partialDisjointPlainOutput,
      [
        "guide.ts [omitted: batch output cap reached; re-read with start_line=5]",
        "guide.ts L10-10/20 (typescript, 40B)\n10| const ten = 10;",
        "big.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "other.ts L1-1/1 (typescript, 32B)\n1| const other = 1;",
        "other.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
      ].join("\n\n"),
    );

    const disjointPlainRun = buildInspectorRunKey("t-partial-disjoint-plain-forced", "r1");
    seedGuideLine1(disjointPlainRun);
    const disjointPlainBatch = guardrails.beforeCall({
      runKey: disjointPlainRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 5, max_lines: 1 },
          { path: "guide.ts", start_line: 10, max_lines: 1, force: true },
          { path: "big.ts", start_line: 1, max_lines: 1 },
          { path: "other.ts", start_line: 1, max_lines: 1 },
          { path: "other.ts", start_line: 1, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(disjointPlainBatch.action, "proceed");
    if (disjointPlainBatch.action === "proceed") {
      assert.equal(disjointPlainBatch.plan.forwardedCount, 5);
      guardrails.afterCall(disjointPlainBatch.plan, partialDisjointPlainOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(disjointPlainRun, "/repo", "guide.ts"), [
      { start: 10, end: 10 },
    ]);
    assert.equal(
      guardrails.beforeCall({
        runKey: disjointPlainRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );

    // 2. Partial-batch disjoint same-file symbol slices (alpha omitted + forced beta returned, and reverse)
    const seedGuideLine1AlphaBeta = (runKey: string): void => {
      seedGuideLine1(runKey);
      const seedAlpha = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "alpha" },
        canonicalRoot: "/repo",
      });
      assert.equal(seedAlpha.action, "proceed");
      if (seedAlpha.action === "proceed") {
        guardrails.afterCall(
          seedAlpha.plan,
          "guide.ts [fn alpha L5-L5] L5-5/20 (typescript, 40B)\n5| export const alpha = 1;",
        );
      }
      const seedBeta = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "beta" },
        canonicalRoot: "/repo",
      });
      assert.equal(seedBeta.action, "proceed");
      if (seedBeta.action === "proceed") {
        guardrails.afterCall(
          seedBeta.plan,
          "guide.ts [fn beta L10-L10] L10-10/20 (typescript, 40B)\n10| export const beta = 2;",
        );
      }
    };

    const bigInput = {
      path: "big.ts",
      language: "typescript",
      sizeBytes: 150_000,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
      lines: [bigLine],
    };

    const alphaOmittedBetaReturnedOutput = formatCappedReadBlocks(
      [
        {
          path: "guide.ts",
          symbolHeader: "[fn alpha L5-L5]",
          language: "typescript",
          sizeBytes: 150_000,
          startLine: 5,
          endLine: 5,
          totalLines: 20,
          truncated: false,
          lines: [bigLine],
        },
        {
          path: "guide.ts",
          symbolHeader: "[fn beta L10-L10]",
          language: "typescript",
          sizeBytes: 40,
          startLine: 10,
          endLine: 10,
          totalLines: 20,
          truncated: false,
          lines: ["export const beta = 2;"],
        },
        bigInput,
        otherShortInput,
        otherDedupInput,
      ],
      131_072,
    );
    assert.equal(
      alphaOmittedBetaReturnedOutput,
      [
        "guide.ts [fn alpha L5-L5] [omitted: batch output cap reached; re-read with start_line=5]",
        "guide.ts [fn beta L10-L10] L10-10/20 (typescript, 40B)\n10| export const beta = 2;",
        "big.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "other.ts L1-1/1 (typescript, 32B)\n1| const other = 1;",
        "other.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
      ].join("\n\n"),
    );

    const symbolForcedReturnedRun = buildInspectorRunKey("t-partial-disjoint-symbol-forced", "r1");
    seedGuideLine1AlphaBeta(symbolForcedReturnedRun);
    const symbolForcedReturnedBatch = guardrails.beforeCall({
      runKey: symbolForcedReturnedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", symbol: "alpha", max_lines: 5 },
          { path: "guide.ts", symbol: "beta", force: true },
          { path: "big.ts", start_line: 1, max_lines: 1 },
          { path: "other.ts", start_line: 1, max_lines: 1 },
          { path: "other.ts", start_line: 1, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(symbolForcedReturnedBatch.action, "proceed");
    if (symbolForcedReturnedBatch.action === "proceed") {
      assert.equal(symbolForcedReturnedBatch.plan.forwardedCount, 5);
      guardrails.afterCall(symbolForcedReturnedBatch.plan, alphaOmittedBetaReturnedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(symbolForcedReturnedRun, "/repo", "guide.ts"), [
      { start: 10, end: 10 },
    ]);
    assert.equal(
      guardrails.beforeCall({
        runKey: symbolForcedReturnedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );

    const alphaReturnedBetaOmittedOutput = formatCappedReadBlocks(
      [
        {
          path: "guide.ts",
          symbolHeader: "[fn alpha L5-L5]",
          language: "typescript",
          sizeBytes: 40,
          startLine: 5,
          endLine: 5,
          totalLines: 20,
          truncated: false,
          lines: ["export const alpha = 1;"],
        },
        {
          path: "guide.ts",
          symbolHeader: "[fn beta L10-L10]",
          language: "typescript",
          sizeBytes: 150_000,
          startLine: 10,
          endLine: 10,
          totalLines: 20,
          truncated: false,
          lines: [bigLine],
        },
        bigInput,
        otherShortInput,
        otherDedupInput,
      ],
      131_072,
    );
    assert.equal(
      alphaReturnedBetaOmittedOutput,
      [
        "guide.ts [fn alpha L5-L5] L5-5/20 (typescript, 40B)\n5| export const alpha = 1;",
        "guide.ts [fn beta L10-L10] [omitted: batch output cap reached; re-read with start_line=10]",
        "big.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "other.ts L1-1/1 (typescript, 32B)\n1| const other = 1;",
        "other.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
      ].join("\n\n"),
    );

    const symbolForcedOmittedRun = buildInspectorRunKey("t-partial-disjoint-symbol-omitted", "r1");
    seedGuideLine1AlphaBeta(symbolForcedOmittedRun);
    const symbolForcedOmittedBatch = guardrails.beforeCall({
      runKey: symbolForcedOmittedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", symbol: "alpha", max_lines: 5 },
          { path: "guide.ts", symbol: "beta", force: true },
          { path: "big.ts", start_line: 1, max_lines: 1 },
          { path: "other.ts", start_line: 1, max_lines: 1 },
          { path: "other.ts", start_line: 1, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(symbolForcedOmittedBatch.action, "proceed");
    if (symbolForcedOmittedBatch.action === "proceed") {
      assert.equal(symbolForcedOmittedBatch.plan.forwardedCount, 5);
      guardrails.afterCall(symbolForcedOmittedBatch.plan, alphaReturnedBetaOmittedOutput);
    }
    assert.equal(
      guardrails.beforeCall({
        runKey: symbolForcedOmittedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );
    assert.equal(
      guardrails.beforeCall({
        runKey: symbolForcedOmittedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", symbol: "beta" },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );

    // 3. Partial-batch past-EOF disjoint forced confirmation
    const pastEofForcedOutput = formatCappedReadBlocks(
      [
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 150_000,
          startLine: 5,
          endLine: 5,
          totalLines: 7,
          truncated: false,
          lines: [bigLine],
        },
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 40,
          startLine: 8,
          endLine: 7,
          totalLines: 7,
          truncated: false,
          lines: [],
        },
        bigInput,
        otherShortInput,
        otherDedupInput,
      ],
      131_072,
    );
    assert.equal(
      pastEofForcedOutput,
      [
        "guide.ts [omitted: batch output cap reached; re-read with start_line=5]",
        "guide.ts L8-7/7 (typescript, 40B)",
        "big.ts [omitted: batch output cap reached; re-read with start_line=1]",
        "other.ts L1-1/1 (typescript, 32B)\n1| const other = 1;",
        "other.ts: already read earlier in this run at L1-L1; pass force: true to re-read",
      ].join("\n\n"),
    );

    const pastEofForcedRun = buildInspectorRunKey("t-partial-disjoint-past-eof-forced", "r1");
    seedGuideLine1(pastEofForcedRun, 7);
    const pastEofForcedBatch = guardrails.beforeCall({
      runKey: pastEofForcedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 5, max_lines: 1 },
          { path: "guide.ts", start_line: 10, max_lines: 1, force: true },
          { path: "big.ts", start_line: 1, max_lines: 1 },
          { path: "other.ts", start_line: 1, max_lines: 1 },
          { path: "other.ts", start_line: 1, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(pastEofForcedBatch.action, "proceed");
    if (pastEofForcedBatch.action === "proceed") {
      assert.equal(pastEofForcedBatch.plan.forwardedCount, 5);
      guardrails.afterCall(pastEofForcedBatch.plan, pastEofForcedOutput);
    }
    assert.equal(
      guardrails.beforeCall({
        runKey: pastEofForcedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
  });

  it("parses workspace dedup stubs and attributes forced refreshes in aligned and partial batches", () => {
    const guardrails = new LeafInspectorGuardrails();
    const seedGuideLine1 = (runKey: string): void => {
      const seed = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      });
      assert.equal(seed.action, "proceed");
      if (seed.action === "proceed") {
        guardrails.afterCall(
          seed.plan,
          "guide.ts L1-1/5 (typescript, 40B)\n1| export const one = 1;",
        );
      }
    };

    const forcedAndDedupOutput = formatCappedReadBlocks(
      [
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 40,
          startLine: 5,
          endLine: 5,
          totalLines: 5,
          truncated: false,
          lines: ["export const five = 5;"],
        },
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 40,
          startLine: 5,
          endLine: 5,
          totalLines: 5,
          truncated: false,
          lines: [],
          dedupStub:
            "guide.ts: already read earlier in this run at L5-L5; pass force: true to re-read",
        },
      ],
      131_072,
    );
    assert.equal(
      forcedAndDedupOutput,
      [
        "guide.ts L5-5/5 (typescript, 40B)\n5| export const five = 5;",
        "guide.ts: already read earlier in this run at L5-L5; pass force: true to re-read",
      ].join("\n\n"),
    );

    const alignedRun = buildInspectorRunKey("t-workspace-dedup-stub-aligned", "r1");
    seedGuideLine1(alignedRun);
    const alignedBatch = guardrails.beforeCall({
      runKey: alignedRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 5, max_lines: 1, force: true },
          { path: "guide.ts", start_line: 5, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(alignedBatch.action, "proceed");
    if (alignedBatch.action === "proceed") {
      assert.equal(alignedBatch.plan.forwardedCount, 2);
      guardrails.afterCall(alignedBatch.plan, forcedAndDedupOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(alignedRun, "/repo", "guide.ts"), [
      { start: 5, end: 5 },
    ]);
    assert.equal(
      guardrails.beforeCall({
        runKey: alignedRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );

    const partialRun = buildInspectorRunKey("t-workspace-dedup-stub-partial", "r1");
    seedGuideLine1(partialRun);
    const partialBatch = guardrails.beforeCall({
      runKey: partialRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 5, max_lines: 1, force: true },
          { path: "guide.ts", start_line: 5, max_lines: 1 },
          { path: "missing.ts", start_line: 1, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(partialBatch.action, "proceed");
    if (partialBatch.action === "proceed") {
      assert.equal(partialBatch.plan.forwardedCount, 3);
      guardrails.afterCall(partialBatch.plan, forcedAndDedupOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(partialRun, "/repo", "guide.ts"), [
      { start: 5, end: 5 },
    ]);
    assert.equal(
      guardrails.beforeCall({
        runKey: partialRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "proceed",
    );
  });

  it("bypasses same-file dedup in batches with a forced slice without marking ordinary slices forced", () => {
    const guardrails = new LeafInspectorGuardrails();
    const seedGuideLine5 = (runKey: string): void => {
      const seed = guardrails.beforeCall({
        runKey,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 5, max_lines: 1 },
        canonicalRoot: "/repo",
      });
      assert.equal(seed.action, "proceed");
      if (seed.action === "proceed") {
        guardrails.afterCall(
          seed.plan,
          "guide.ts L5-5/5 (typescript, 40B)\n5| export const five = 5;",
        );
      }
    };

    const shrunkForwardRun = buildInspectorRunKey("t-same-file-force-bypass-forward", "r1");
    seedGuideLine5(shrunkForwardRun);
    const shrunkForwardBatch = guardrails.beforeCall({
      runKey: shrunkForwardRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 1, max_lines: 1, force: true },
          { path: "guide.ts", start_line: 5, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(shrunkForwardBatch.action, "proceed");
    if (shrunkForwardBatch.action === "proceed") {
      assert.equal(shrunkForwardBatch.plan.forwardedCount, 2);
      assert.equal(shrunkForwardBatch.plan.dedupedSliceCount, 0);
      const shrunkOutput = formatCappedReadBlocks(
        [
          {
            path: "guide.ts",
            language: "typescript",
            sizeBytes: 20,
            startLine: 1,
            endLine: 1,
            totalLines: 1,
            truncated: false,
            lines: ["const one = 1;"],
          },
          {
            path: "guide.ts",
            language: "typescript",
            sizeBytes: 20,
            startLine: 2,
            endLine: 1,
            totalLines: 1,
            truncated: false,
            lines: [],
          },
        ],
        131_072,
      );
      const after = guardrails.afterCall(shrunkForwardBatch.plan, shrunkOutput);
      assert.include(after.output, "guide.ts L1-1/1");
      assert.include(after.output, "guide.ts L2-1/1");
      assert.notInclude(after.output, "already read earlier");
    }
    assert.deepEqual(guardrails.getReadIntervals(shrunkForwardRun, "/repo", "guide.ts"), [
      { start: 1, end: 1 },
    ]);

    const shrunkReverseRun = buildInspectorRunKey("t-same-file-force-bypass-reverse", "r1");
    seedGuideLine5(shrunkReverseRun);
    const shrunkReverseBatch = guardrails.beforeCall({
      runKey: shrunkReverseRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 5, max_lines: 1 },
          { path: "guide.ts", start_line: 1, max_lines: 1, force: true },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(shrunkReverseBatch.action, "proceed");
    if (shrunkReverseBatch.action === "proceed") {
      assert.equal(shrunkReverseBatch.plan.forwardedCount, 2);
      assert.equal(shrunkReverseBatch.plan.dedupedSliceCount, 0);
      const reversedShrunkOutput = formatCappedReadBlocks(
        [
          {
            path: "guide.ts",
            language: "typescript",
            sizeBytes: 20,
            startLine: 2,
            endLine: 1,
            totalLines: 1,
            truncated: false,
            lines: [],
          },
          {
            path: "guide.ts",
            language: "typescript",
            sizeBytes: 20,
            startLine: 1,
            endLine: 1,
            totalLines: 1,
            truncated: false,
            lines: ["const one = 1;"],
          },
        ],
        131_072,
      );
      const after = guardrails.afterCall(shrunkReverseBatch.plan, reversedShrunkOutput);
      assert.include(after.output, "guide.ts L2-1/1");
      assert.include(after.output, "guide.ts L1-1/1");
      assert.notInclude(after.output, "already read earlier");
    }
    assert.deepEqual(guardrails.getReadIntervals(shrunkReverseRun, "/repo", "guide.ts"), [
      { start: 1, end: 1 },
    ]);

    const symbolBypassRun = buildInspectorRunKey("t-same-file-force-bypass-symbol", "r1");
    const seedSymbol = guardrails.beforeCall({
      runKey: symbolBypassRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", symbol: "helper" },
      canonicalRoot: "/repo",
    });
    assert.equal(seedSymbol.action, "proceed");
    if (seedSymbol.action === "proceed") {
      guardrails.afterCall(
        seedSymbol.plan,
        "guide.ts [fn helper L5-L5] L5-5/10 (typescript, 40B)\n5| export const helper = 5;",
      );
    }
    const symbolBypassBatch = guardrails.beforeCall({
      runKey: symbolBypassRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 1, max_lines: 1, force: true },
          { path: "guide.ts", symbol: "helper" },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(symbolBypassBatch.action, "proceed");
    if (symbolBypassBatch.action === "proceed") {
      assert.equal(symbolBypassBatch.plan.forwardedCount, 2);
      assert.equal(symbolBypassBatch.plan.dedupedSliceCount, 0);
    }

    const preserveRun = buildInspectorRunKey("t-same-file-force-bypass-not-forced", "r1");
    const seedLine1 = guardrails.beforeCall({
      runKey: preserveRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 1, max_lines: 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(seedLine1.action, "proceed");
    if (seedLine1.action === "proceed") {
      guardrails.afterCall(
        seedLine1.plan,
        "guide.ts L1-1/50 (typescript, 40B)\n1| export const one = 1;",
      );
    }
    const seedLine5 = guardrails.beforeCall({
      runKey: preserveRun,
      toolName: "ec_ws_read",
      args: { path: "guide.ts", start_line: 5, max_lines: 1 },
      canonicalRoot: "/repo",
    });
    assert.equal(seedLine5.action, "proceed");
    if (seedLine5.action === "proceed") {
      guardrails.afterCall(
        seedLine5.plan,
        "guide.ts L5-5/50 (typescript, 40B)\n5| export const five = 5;",
      );
    }

    const bigLine = "x".repeat(150_000);
    const omittedForcedOutput = formatCappedReadBlocks(
      [
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 40,
          startLine: 5,
          endLine: 5,
          totalLines: 50,
          truncated: false,
          lines: ["export const five = 5;"],
        },
        {
          path: "guide.ts",
          language: "typescript",
          sizeBytes: 150_000,
          startLine: 10,
          endLine: 10,
          totalLines: 50,
          truncated: false,
          lines: [bigLine],
        },
        {
          path: "other.ts",
          language: "typescript",
          sizeBytes: 150_000,
          startLine: 1,
          endLine: 1,
          totalLines: 1,
          truncated: false,
          lines: [bigLine],
        },
      ],
      8_192,
    );
    assert.equal(
      omittedForcedOutput,
      [
        "guide.ts L5-5/50 (typescript, 40B)\n5| export const five = 5;",
        "guide.ts [omitted: batch output cap reached; re-read with start_line=10]",
        "other.ts [omitted: batch output cap reached; re-read with start_line=1]",
      ].join("\n\n"),
    );

    const preserveBatch = guardrails.beforeCall({
      runKey: preserveRun,
      toolName: "ec_ws_read",
      args: {
        reads: [
          { path: "guide.ts", start_line: 5, max_lines: 1 },
          { path: "guide.ts", start_line: 10, max_lines: 1, force: true },
          { path: "other.ts", start_line: 1, max_lines: 1 },
        ],
      },
      canonicalRoot: "/repo",
    });
    assert.equal(preserveBatch.action, "proceed");
    if (preserveBatch.action === "proceed") {
      assert.equal(preserveBatch.plan.forwardedCount, 3);
      assert.equal(preserveBatch.plan.dedupedSliceCount, 0);
      guardrails.afterCall(preserveBatch.plan, omittedForcedOutput);
    }
    assert.deepEqual(guardrails.getReadIntervals(preserveRun, "/repo", "guide.ts"), [
      { start: 1, end: 1 },
      { start: 5, end: 5 },
    ]);
    assert.equal(
      guardrails.beforeCall({
        runKey: preserveRun,
        toolName: "ec_ws_read",
        args: { path: "guide.ts", start_line: 1, max_lines: 1 },
        canonicalRoot: "/repo",
      }).action,
      "short_circuit",
    );
  });
});
