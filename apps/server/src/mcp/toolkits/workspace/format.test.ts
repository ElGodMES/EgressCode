import { describe, expect, it } from "@effect/vitest";

import {
  countReadBlockContentLines,
  countSearchResultLines,
  fitReadBlockToByteCap,
  formatCappedReadBlocks,
  formatCappedSearchResult,
  formatMapPage,
  formatMapResult,
  formatReadBlock,
  formatSearchFiles,
  formatSearchResult,
  MAX_SEARCH_LINE_CHARS,
  serializedStringBytes,
  type FormatMapInput,
  type FormatReadBlockInput,
  type FormatSearchHit,
} from "./format.ts";

it("paginates file summaries by UTF-8 bytes and advances past an overlong path", () => {
  const files = [
    { path: `src/${"é".repeat(42)}.ts`, match: { count: 3, firstLine: 7 } },
    { path: `src/${"😀".repeat(150)}.ts`, match: { count: 2, firstLine: 1 } },
    { path: "src/last.ts", match: { count: 1, firstLine: 4 } },
  ];
  const args = { limit: 20, maxBytes: 200, countComplete: true, totalMatches: 6 };
  const first = formatSearchFiles(files, { ...args, offset: 0 });
  expect(first.count).toBe(1);
  expect(first.text).toBe(
    `1/3 files, 6 hits (count, first line, path), truncated, next_cursor=1\n3 L7 ${files[0]!.path}`,
  );
  const second = formatSearchFiles(files, { ...args, offset: 1 });
  expect(second.count).toBe(1);
  expect(second.text).toContain("next_cursor=2");
  expect(second.text.split("\n")[1]).toMatch(/^2 L1 .+\[path clipped\]$/);
  expect(second.text).not.toMatch(/[\uD800-\uDFFF]/u);
  expect(Buffer.byteLength(second.text)).toBeLessThanOrEqual(args.maxBytes);
  const last = formatSearchFiles(files, { ...args, offset: 2 });
  expect(last.text).toBe("1/3 files, 6 hits (count, first line, path), offset=2\n1 L4 src/last.ts");
});

it("paginates tree and root rows losslessly, independently of walk truncation", () => {
  const input: FormatMapInput = {
    headerPath: "/active",
    fileCount: 1,
    dirCount: 1,
    depth: 2,
    truncated: true,
    tree: [
      {
        name: "sub",
        kind: "directory",
        children: [{ name: `file\n${"😀".repeat(24)}.ts`, kind: "file", size: 10 }],
      },
    ],
    roots: [
      { path: "/active", label: "active", selected: true },
      { path: "/other", label: "other", selected: false },
    ],
  };
  const rows: string[] = [];
  let offset = 0;
  const maxBytes = 200;
  while (true) {
    const page = formatMapPage(input, offset, maxBytes, false)!;
    expect(serializedStringBytes(page)).toBeLessThanOrEqual(maxBytes);
    const [header, ...body] = page.split("\n");
    expect(header).toContain("walk truncated");
    rows.push(...body);
    const next = header?.match(/next_cursor=(\d+)/)?.[1];
    if (next === undefined) break;
    expect(Number(next)).toBeGreaterThan(offset);
    offset = Number(next);
  }
  expect(rows).toEqual(formatMapResult(input).split("\n").slice(1));
  expect(rows).toContain("* active  /active");
  expect(formatMapPage(input, 1, maxBytes, false)).toContain("parent=sub");
  expect(formatMapPage(input, rows.length + 1, maxBytes, false)).toBeUndefined();
});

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

  it("renders 0-line omitted batchLineCap blocks cleanly without inverted ranges and keeps 0-byte empty files as L1-0/0", () => {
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
    const omittedSymbol: FormatReadBlockInput = {
      path: "src/worker.ts",
      language: "typescript",
      sizeBytes: 1024,
      startLine: 118,
      endLine: 117,
      totalLines: 300,
      truncated: true,
      nextStartLine: 118,
      symbolHeader: "[fn process_batch L118-L175]",
      symbolTruncated: true,
      batchLineCap: true,
      lines: [],
    };
    const emptyFile: FormatReadBlockInput = {
      path: "empty.txt",
      language: "text",
      sizeBytes: 0,
      startLine: 1,
      endLine: 0,
      totalLines: 0,
      truncated: false,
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
      "src/extra.ts [omitted: batch output cap reached; re-read with start_line=50]",
    );
    expect(omittedOut).not.toMatch(/L50-49/);
    expect(countReadBlockContentLines(omittedOut)).toBe(0);

    const omittedSymbolOut = formatReadBlock(omittedSymbol);
    expect(omittedSymbolOut).toBe(
      "src/worker.ts [fn process_batch L118-L175] [omitted: batch output cap reached; re-read with start_line=118]",
    );
    expect(countReadBlockContentLines(omittedSymbolOut)).toBe(0);

    const emptyOut = formatReadBlock(emptyFile);
    expect(emptyOut).toBe("empty.txt L1-0/0 (text, 0B)");
    expect(countReadBlockContentLines(emptyOut)).toBe(0);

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
    expect(batched).toContain(
      "src/extra.ts [omitted: batch output cap reached; re-read with start_line=50]",
    );
  });

  it("water-fills formatCappedReadBlocks across 6 oversized slices so all 6 receive non-empty prefixes in order", () => {
    const makeBlock = (index: number): FormatReadBlockInput => ({
      path: `src/file${index}.ts`,
      language: "typescript",
      sizeBytes: 6000,
      startLine: 1,
      endLine: 60,
      totalLines: 60,
      truncated: false,
      lines: Array.from(
        { length: 60 },
        (_, lineIdx) => `export const F${index}_${lineIdx + 1} = "${"x".repeat(80)}";`,
      ),
    });
    const inputs = Array.from({ length: 6 }, (_, i) => makeBlock(i + 1));

    for (const capBytes of [10_240, 7_680]) {
      const rendered = formatCappedReadBlocks(inputs, capBytes);
      expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(capBytes);
      const blocks = rendered.split("\n\n");
      expect(blocks).toHaveLength(6);
      for (let i = 0; i < 6; i += 1) {
        const block = blocks[i]!;
        const rows = block.split("\n");
        expect(rows[0]).toMatch(
          new RegExp(
            `^src/file${i + 1}\\.ts L1-\\d+/60 \\(typescript, 6000B, truncated, next_start_line=\\d+\\)$`,
          ),
        );
        expect(rows.length).toBeGreaterThan(2);
        expect(block).not.toContain("[omitted:");
      }
    }
  });

  it("donates unused bytes from dedup stubs, empty files, and small slices to large unread slices", () => {
    const dedup: FormatReadBlockInput = {
      path: "src/dedup.ts",
      language: "typescript",
      sizeBytes: 4000,
      startLine: 1,
      endLine: 40,
      totalLines: 40,
      truncated: false,
      lines: [],
      dedupStub:
        "src/dedup.ts: already read earlier in this run at L1-L40; pass force: true to re-read",
    };
    const empty: FormatReadBlockInput = {
      path: "src/empty.txt",
      language: "text",
      sizeBytes: 0,
      startLine: 1,
      endLine: 0,
      totalLines: 0,
      truncated: false,
      lines: [],
    };
    const small: FormatReadBlockInput = {
      path: "src/small.ts",
      language: "typescript",
      sizeBytes: 80,
      startLine: 1,
      endLine: 3,
      totalLines: 3,
      truncated: false,
      lines: ["export const a = 1;", "export const b = 2;", "export const c = 3;"],
    };
    const makeLarge = (name: string): FormatReadBlockInput => ({
      path: name,
      language: "typescript",
      sizeBytes: 5000,
      startLine: 1,
      endLine: 50,
      totalLines: 50,
      truncated: false,
      lines: Array.from(
        { length: 50 },
        (_, i) => `export const ROW_${i + 1} = "${"z".repeat(80)}";`,
      ),
    });

    const rendered = formatCappedReadBlocks(
      [dedup, empty, small, makeLarge("src/big1.ts"), makeLarge("src/big2.ts")],
      4000,
    );
    expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(4000);
    const blocks = rendered.split("\n\n");
    expect(blocks).toHaveLength(5);
    expect(blocks[0]).toContain("already read earlier in this run");
    expect(blocks[1]).toBe("src/empty.txt L1-0/0 (text, 0B)");
    expect(blocks[2]).toContain("src/small.ts L1-3/3 (typescript, 80B)\n1| export const a = 1;");
    // Both large blocks split ~3,700B (~1,850B each) instead of 4000/5 = 800B each.
    const big1Lines = countReadBlockContentLines(blocks[3]!);
    const big2Lines = countReadBlockContentLines(blocks[4]!);
    expect(big1Lines).toBeGreaterThanOrEqual(15);
    expect(big2Lines).toBeGreaterThanOrEqual(15);
  });

  it("emits clean deferred notices with symbol headers under micro byte caps without inverted ranges", () => {
    const inputs: ReadonlyArray<FormatReadBlockInput> = [
      {
        path: "src/a.ts",
        language: "typescript",
        sizeBytes: 1000,
        startLine: 10,
        endLine: 15,
        totalLines: 100,
        truncated: false,
        symbolHeader: "[fn alpha L10-L15]",
        lines: Array.from({ length: 6 }, (_, i) => `export const A_${i} = "${"a".repeat(120)}";`),
      },
      {
        path: "src/b.ts",
        language: "typescript",
        sizeBytes: 1000,
        startLine: 20,
        endLine: 25,
        totalLines: 100,
        truncated: false,
        symbolHeader: "[fn beta L20-L25]",
        lines: Array.from({ length: 6 }, (_, i) => `export const B_${i} = "${"b".repeat(120)}";`),
      },
      {
        path: "src/c.ts",
        language: "typescript",
        sizeBytes: 1000,
        startLine: 30,
        endLine: 35,
        totalLines: 100,
        truncated: false,
        lines: Array.from({ length: 6 }, (_, i) => `export const C_${i} = "${"c".repeat(120)}";`),
      },
    ];

    const deferrable = inputs.map((input) => ({ ...input, nextStartLine: input.endLine + 1 }));
    expect(formatCappedReadBlocks(deferrable, 420)).toContain("re-read with start_line=10]");

    const notices = [
      "src/a.ts [fn alpha L10-L15] [omitted: batch output cap reached; re-read with start_line=10]",
      "src/b.ts [fn beta L20-L25] [omitted: batch output cap reached; re-read with start_line=20]",
    ];
    const delivered = [
      ...notices,
      `src/c.ts L30-30/100 (typescript, 1000B, truncated, next_start_line=31)\n30| ${inputs[2]!.lines[0]}`,
    ].join("\n\n");
    const exactCap = Buffer.byteLength(JSON.stringify(delivered), "utf8");
    expect(formatCappedReadBlocks(inputs, 420)).toBe(delivered);
    expect(formatCappedReadBlocks(inputs, exactCap)).toBe(delivered);

    const underflowCap = exactCap - 1;
    const underflow = formatCappedReadBlocks(inputs, underflowCap);
    expect(Buffer.byteLength(JSON.stringify(underflow), "utf8")).toBeLessThanOrEqual(underflowCap);
    expect(underflow.split("\n\n")).toEqual([
      ...notices,
      "src/c.ts [omitted: batch output cap reached; re-read with start_line=30]",
    ]);

    const separatorCap = 9;
    const belowSeparators = formatCappedReadBlocks(inputs, separatorCap);
    expect(Buffer.byteLength(JSON.stringify(belowSeparators), "utf8")).toBeLessThanOrEqual(
      separatorCap,
    );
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
