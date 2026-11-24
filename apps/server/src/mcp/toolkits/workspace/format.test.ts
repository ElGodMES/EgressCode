import { describe, expect, it } from "@effect/vitest";

import {
  countReadBlockContentLines,
  countSearchResultLines,
  fitReadBlockToByteCap,
  formatCappedReadBlocks,
  formatCappedSearchResult,
  formatReadBlock,
  formatSearchResult,
  MAX_SEARCH_LINE_CHARS,
  type FormatReadBlockInput,
  type FormatSearchHit,
} from "./format.ts";

describe("read block formatting extensions", () => {
  it("preserves legacy format when optional fields are omitted", () => {
    const rendered = formatReadBlock({
      path: "src/app.ts",
      language: "typescript",
      sizeBytes: 120,
      startLine: 1,
      endLine: 2,
      totalLines: 10,
      truncated: true,
      nextStartLine: 3,
      lines: ["const a = 1;", "const b = 2;"],
    });
    expect(rendered).toBe(
      "src/app.ts L1-2/10 (typescript, 120B, truncated, next_start_line=3)\n1| const a = 1;\n2| const b = 2;",
    );
    expect(countReadBlockContentLines(rendered)).toBe(2);
  });

  it("renders symbolHeader, symbolTruncated, and batchLineCap tags", () => {
    const symbolBlock = formatReadBlock({
      path: "src/worker.ts",
      language: "typescript",
      sizeBytes: 4096,
      startLine: 118,
      endLine: 140,
      totalLines: 300,
      truncated: true,
      nextStartLine: 141,
      symbolHeader: "[fn process_batch L118-L175]",
      symbolTruncated: true,
      batchLineCap: true,
      lines: ["export function process_batch() {"],
    });
    expect(symbolBlock).toBe(
      "src/worker.ts [fn process_batch L118-L175] L118-140/300 (typescript, 4096B, truncated, symbol_truncated, batch_line_cap, next_start_line=141)\n118| export function process_batch() {",
    );
    expect(countReadBlockContentLines(symbolBlock)).toBe(1);
  });

  it("renders 0-line omitted batchLineCap blocks and 1-line dedup stubs with 0 content lines", () => {
    const omitted: FormatReadBlockInput = {
      path: "src/extra.ts",
      language: "typescript",
      sizeBytes: 512,
      startLine: 50,
      endLine: 49,
      totalLines: 120,
      truncated: true,
      nextStartLine: 50,
      batchLineCap: true,
      lines: [],
    };
    const dedup: FormatReadBlockInput = {
      path: "src/seen.ts",
      language: "typescript",
      sizeBytes: 512,
      startLine: 10,
      endLine: 40,
      totalLines: 120,
      truncated: false,
      lines: [],
      dedupStub:
        "src/seen.ts: already read earlier in this run at L10-L40; pass force: true to re-read",
    };

    const omittedOut = formatReadBlock(omitted);
    expect(omittedOut).toBe(
      "src/extra.ts [omitted: batch output cap reached; re-read with start_line=50] (typescript, 512B, 120 lines, batch_line_cap)",
    );
    expect(omittedOut).not.toContain("L50-49/120");
    expect(countReadBlockContentLines(omittedOut)).toBe(0);

    const dedupOut = formatReadBlock(dedup);
    expect(dedupOut).toBe(
      "src/seen.ts: already read earlier in this run at L10-L40; pass force: true to re-read",
    );
    expect(countReadBlockContentLines(dedupOut)).toBe(0);

    const batched = formatCappedReadBlocks(
      [
        dedup,
        {
          path: "src/live.ts",
          language: "typescript",
          sizeBytes: 100,
          startLine: 1,
          endLine: 2,
          totalLines: 2,
          truncated: false,
          lines: ["line 1", "line 2"],
        },
        omitted,
      ],
      4096,
    );
    expect(countReadBlockContentLines(batched)).toBe(2);
    expect(batched).toContain("already read earlier in this run");
    expect(batched).toContain("batch_line_cap");
    expect(batched).toContain(
      "src/extra.ts [omitted: batch output cap reached; re-read with start_line=50]",
    );
    expect(batched).not.toContain("L50-49/120");
  });

  it("emits deferred 0-line headers instead of inverted ranges under byte caps and preserves past_eof and empty files", () => {
    const first: FormatReadBlockInput = {
      path: "src/first.ts",
      language: "typescript",
      sizeBytes: 4000,
      startLine: 1,
      endLine: 40,
      totalLines: 100,
      truncated: true,
      lines: Array.from({ length: 40 }, (_, i) => `const first_${i} = "${"a".repeat(60)}";`),
    };
    const deferredWithStart: FormatReadBlockInput = {
      path: "src/deferred.ts",
      language: "typescript",
      sizeBytes: 146011,
      startLine: 1181,
      endLine: 1220,
      totalLines: 3829,
      truncated: true,
      lines: Array.from({ length: 40 }, (_, i) => `const deferred_${i} = "${"b".repeat(60)}";`),
    };
    const deferredAfterBatchClamp: FormatReadBlockInput = {
      path: "src/clamped.ts",
      language: "typescript",
      sizeBytes: 22616,
      startLine: 1,
      endLine: 82,
      totalLines: 670,
      truncated: true,
      batchLineCap: true,
      nextStartLine: 83,
      lines: Array.from({ length: 82 }, (_, i) => `const clamped_${i} = "${"c".repeat(120)}";`),
    };

    const acpCapped = formatCappedReadBlocks(
      [first, deferredWithStart, deferredAfterBatchClamp],
      900,
    );
    expect(Buffer.byteLength(acpCapped, "utf8")).toBeLessThanOrEqual(900);
    expect(acpCapped).toContain(
      "src/deferred.ts [omitted: batch output cap reached; re-read with start_line=1181] (typescript, 146011B, 3829 lines)",
    );
    expect(acpCapped).toContain(
      "src/clamped.ts [omitted: batch output cap reached; re-read with start_line=1] (typescript, 22616B, 670 lines, batch_line_cap)",
    );
    expect(acpCapped).not.toMatch(/L1181-1180\/3829|L1-0\/670/);

    // MAX_BATCH_READ_OUTPUT_BYTES (64 KiB) cap omits trailing non-empty slices without inverted ranges.
    const hugeFirst: FormatReadBlockInput = {
      path: "src/huge.ts",
      language: "typescript",
      sizeBytes: 70000,
      startLine: 1,
      endLine: 100,
      totalLines: 200,
      truncated: true,
      lines: Array.from({ length: 100 }, (_, i) => `const huge_${i} = "${"h".repeat(700)}";`),
    };
    const wideDeferred: FormatReadBlockInput = {
      ...deferredWithStart,
      lines: Array.from({ length: 10 }, (_, i) => `const deferred_${i} = "${"b".repeat(500)}";`),
    };
    const maxBatchCapped = formatCappedReadBlocks([hugeFirst, wideDeferred], 64 * 1024);
    expect(Buffer.byteLength(maxBatchCapped, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(maxBatchCapped).toContain(
      "src/deferred.ts [omitted: batch output cap reached; re-read with start_line=1181] (typescript, 146011B, 3829 lines)",
    );
    expect(maxBatchCapped).not.toContain("L1181-1180/3829");

    // fitReadBlockToByteCap allowZeroLines fallback emits deferred symbol header.
    const zeroFallback = fitReadBlockToByteCap(
      {
        path: "src/worker.ts",
        language: "typescript",
        sizeBytes: 4096,
        startLine: 118,
        endLine: 140,
        totalLines: 300,
        truncated: false,
        symbolHeader: "[fn process_batch L118-L175]",
        lines: [`export function process_batch() { return "${"x".repeat(200)}"; }`],
      },
      180,
      true,
    );
    expect(zeroFallback).toBe(
      "src/worker.ts [fn process_batch L118-L175] [omitted: batch output cap reached; re-read with start_line=118] (typescript, 4096B, 300 lines, symbol_truncated)",
    );
    expect(zeroFallback).not.toContain("L118-117/300");

    // past_eof preserves past_eof without inverted start > end and without suggesting re-read.
    const pastEof = formatReadBlock({
      path: "src/small.ts",
      language: "typescript",
      sizeBytes: 92,
      startLine: 4,
      endLine: 3,
      totalLines: 3,
      truncated: true,
      lines: [],
    });
    expect(pastEof).toBe("src/small.ts [past_eof] (typescript, 92B, 3 lines)");
    expect(pastEof).not.toContain("L4-3/3");
    expect(pastEof).not.toContain("re-read with start_line=");

    // Genuinely empty 0-line file remains unchanged.
    const empty = formatReadBlock({
      path: "empty.txt",
      language: "text",
      sizeBytes: 0,
      startLine: 1,
      endLine: 0,
      totalLines: 0,
      truncated: false,
      lines: [],
    });
    expect(empty).toBe("empty.txt L1-0/0 (text, 0B)");
  });

  it("marks symbol_truncated when fitReadBlockToByteCap truncates a symbol block", () => {
    const input: FormatReadBlockInput = {
      path: "src/worker.ts",
      language: "typescript",
      sizeBytes: 2048,
      startLine: 10,
      endLine: 15,
      totalLines: 100,
      truncated: false,
      symbolHeader: "[fn run L10-L15]",
      lines: Array.from({ length: 6 }, (_, i) => `const line${i} = "${"x".repeat(40)}";`),
    };
    const capped = fitReadBlockToByteCap(input, 220);
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(220);
    expect(capped).toContain("[fn run L10-L15]");
    expect(capped).toContain("symbol_truncated");
    expect(capped).toContain("next_start_line=");
    expect(countReadBlockContentLines(capped)).toBeLessThan(6);
  });
});

describe("compact grouped search formatting", () => {
  it("groups hits by file without language noise, clusters enclosing symbols, and deduplicates context", () => {
    const hits: ReadonlyArray<FormatSearchHit> = [
      {
        file: "src/worker.ts",
        language: "typescript",
        line: 15,
        column: 5,
        context: "  const a = runTask();",
        before: ["  // start"],
        after: ["  const mid = 1;"],
        enclosingSymbol: { kind: "fn", name: "process_batch", startLine: 10, endLine: 30 },
      },
      {
        file: "src/worker.ts",
        language: "typescript",
        line: 17,
        column: 5,
        context: "  const b = runTask();",
        before: ["  const mid = 1;"],
        after: ["  return a + b;"],
        enclosingSymbol: { kind: "fn", name: "process_batch", startLine: 10, endLine: 30 },
      },
      {
        file: "src/worker.ts",
        language: "typescript",
        line: 42,
        column: 3,
        context: "  runTask();",
        enclosingSymbol: { kind: "method", name: "Worker.flush", startLine: 40, endLine: 48 },
      },
      {
        file: "src/plain.txt",
        language: "text",
        line: 3,
        column: 1,
        context: "runTask",
      },
    ];

    const out = formatSearchResult({
      totalHits: 4,
      truncated: false,
      countComplete: true,
      hits,
    });

    expect(out).not.toContain("(typescript)");
    expect(out).not.toContain("(text)");
    expect(out).toBe(
      [
        "4/4 hits",
        "src/worker.ts",
        "  [fn process_batch L10-L30]",
        "  14-   // start",
        "  15:5|   const a = runTask();",
        "  16-   const mid = 1;",
        "  17:5|   const b = runTask();",
        "  18-   return a + b;",
        "  [method Worker.flush L40-L48]",
        "  42:3|   runTask();",
        "src/plain.txt",
        "  3:1| runTask",
      ].join("\n"),
    );
    expect(countSearchResultLines(out)).toBe(7);
  });

  it("clips long lines at MAX_SEARCH_LINE_CHARS and keeps 20-hit searches below 9000 bytes", () => {
    expect(MAX_SEARCH_LINE_CHARS).toBe(240);
    const longText = "a".repeat(300);
    const hits: FormatSearchHit[] = Array.from({ length: 20 }, (_, i) => ({
      file: `src/mod${Math.floor(i / 5)}.ts`,
      language: "typescript",
      line: (i + 1) * 10,
      column: 3,
      context: longText,
      before: [longText],
      after: [longText],
      enclosingSymbol: {
        kind: "fn",
        name: `fn_${Math.floor(i / 2)}`,
        startLine: (i + 1) * 10 - 5,
        endLine: (i + 1) * 10 + 5,
      },
    }));

    const uncapped = formatSearchResult({
      totalHits: 20,
      truncated: false,
      countComplete: true,
      hits: [hits[0]!],
    });
    const hitRow = uncapped.split("\n").find((l) => l.includes(":3| "))!;
    const renderedContent = hitRow.slice(hitRow.indexOf("| ") + 2);
    expect(renderedContent.length).toBeLessThanOrEqual(MAX_SEARCH_LINE_CHARS);
    expect(renderedContent.endsWith("…")).toBe(true);

    const capped = formatCappedSearchResult(
      {
        totalHits: 20,
        truncated: false,
        countComplete: true,
        hits,
      },
      9_000,
    );
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(9_000);
    expect(capped).toContain("truncated");
    expect(capped).toContain("next_cursor=");
    expect(countSearchResultLines(capped)).toBeGreaterThan(0);
    expect(countSearchResultLines("0/0 hits")).toBe(0);
  });

  it("avoids emitting a subsequent cluster's hit line as context in an earlier cluster", () => {
    const hits: ReadonlyArray<FormatSearchHit> = [
      {
        file: "src/adjacent.ts",
        language: "typescript",
        line: 20,
        column: 1,
        context: "}",
        after: ["function bar() {"],
        enclosingSymbol: { kind: "fn", name: "foo", startLine: 10, endLine: 20 },
      },
      {
        file: "src/adjacent.ts",
        language: "typescript",
        line: 21,
        column: 1,
        context: "function bar() {",
        before: ["}"],
        enclosingSymbol: { kind: "fn", name: "bar", startLine: 21, endLine: 30 },
      },
    ];
    const out = formatSearchResult({
      totalHits: 2,
      truncated: false,
      countComplete: true,
      hits,
    });
    expect(out).toBe(
      [
        "2/2 hits",
        "src/adjacent.ts",
        "  [fn foo L10-L20]",
        "  20:1| }",
        "  [fn bar L21-L30]",
        "  21:1| function bar() {",
      ].join("\n"),
    );
    expect(countSearchResultLines(out)).toBe(2);
  });

  it("falls back to bare hit and clipped context under a tight byte cap", () => {
    const capped = formatCappedSearchResult(
      {
        totalHits: 2,
        truncated: false,
        countComplete: true,
        hits: [
          {
            file: "src/long.ts",
            language: "typescript",
            line: 10,
            column: 1,
            context: "x".repeat(200),
            before: ["y".repeat(200)],
            after: ["z".repeat(200)],
            enclosingSymbol: { kind: "fn", name: "big", startLine: 1, endLine: 50 },
          },
          {
            file: "src/long.ts",
            language: "typescript",
            line: 20,
            column: 1,
            context: "second",
          },
        ],
      },
      120,
    );
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(120);
    expect(capped).toContain("truncated");
    expect(capped).toContain("next_cursor=1");
    expect(capped).toContain("…");
    expect(countSearchResultLines(capped)).toBe(1);
  });
});
