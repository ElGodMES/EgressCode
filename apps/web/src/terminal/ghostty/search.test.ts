import { describe, expect, it, vi } from "vite-plus/test";
import { GHOSTTY_CELL_WIDE, GhosttyTerminalCore, type GhosttyScreenRow } from "./core";
import {
  projectMatchesToViewport,
  resolveUpdatedActiveIndex,
  searchScreenRows,
  stepSearchIndex,
  targetOffsetForScreenRow,
} from "./search";

vi.mock("./vendor/ghostty-vt.wasm?url", async () => ({
  default: (await import("./vendor/ghostty-vt.wasm?inline")).default,
}));
vi.mock("./vendor/ghostty-write-pty.wasm?url&no-inline", async () => ({
  default: (await import("./vendor/ghostty-write-pty.wasm?inline")).default,
}));

function makeRow(
  y: number,
  text: string,
  options?: {
    readonly cols?: number;
    readonly isWrapContinuation?: boolean;
    readonly wrapsToNext?: boolean;
    readonly wideIndices?: readonly number[];
  },
): GhosttyScreenRow {
  const cols = options?.cols ?? Math.max(text.length, 1);
  const wideSet = new Set(options?.wideIndices ?? []);
  const cells: Array<{ text: string; wide: number }> = [];
  for (let i = 0; i < text.length && cells.length < cols; i += 1) {
    const ch = text[i]!;
    if (wideSet.has(i)) {
      cells.push({ text: ch, wide: GHOSTTY_CELL_WIDE.wide });
      if (cells.length < cols) {
        cells.push({ text: "", wide: GHOSTTY_CELL_WIDE.spacerTail });
      }
    } else {
      cells.push({ text: ch, wide: GHOSTTY_CELL_WIDE.narrow });
    }
  }
  while (cells.length < cols) {
    cells.push({ text: "", wide: GHOSTTY_CELL_WIDE.narrow });
  }
  return {
    y,
    cols,
    isWrapContinuation: options?.isWrapContinuation ?? false,
    wrapsToNext: options?.wrapsToNext ?? false,
    cells,
  };
}

describe("searchScreenRows", () => {
  it("matches literal case-insensitive substrings including regex metacharacters", () => {
    const rows = [makeRow(0, "Error: [a+b].* found"), makeRow(1, "error: [A+B].* again")];
    const matches = searchScreenRows(rows, "[a+b].*");
    expect(matches).toEqual([
      { start: { x: 7, y: 0 }, end: { x: 13, y: 0 } },
      { start: { x: 7, y: 1 }, end: { x: 13, y: 1 } },
    ]);
  });

  it("matches across soft-wrapped rows without losing spaces at wrap boundaries", () => {
    const rows = [
      makeRow(0, "hello ", { cols: 6, wrapsToNext: true }),
      makeRow(1, "world", { cols: 6, isWrapContinuation: true }),
    ];
    expect(searchScreenRows(rows, "hello world")).toEqual([
      { start: { x: 0, y: 0 }, end: { x: 4, y: 1 } },
    ]);
  });

  it("extends highlight bounds across wide glyph spacer tails", () => {
    const rows = [makeRow(0, "中文ab", { cols: 6, wideIndices: [0, 1] })];
    expect(searchScreenRows(rows, "中文")).toEqual([
      { start: { x: 0, y: 0 }, end: { x: 3, y: 0 } },
    ]);
    expect(searchScreenRows(rows, "文a")).toEqual([{ start: { x: 2, y: 0 }, end: { x: 4, y: 0 } }]);
  });

  it("returns empty for empty query and finds non-overlapping matches", () => {
    const rows = [makeRow(0, "aaaa")];
    expect(searchScreenRows(rows, "")).toEqual([]);
    expect(searchScreenRows(rows, "aa")).toEqual([
      { start: { x: 0, y: 0 }, end: { x: 1, y: 0 } },
      { start: { x: 2, y: 0 }, end: { x: 3, y: 0 } },
    ]);
  });

  it("does not match trailing empty padding cells", () => {
    const rows = [makeRow(0, "hi", { cols: 6 })];
    expect(searchScreenRows(rows, "hi ")).toEqual([]);
  });

  it("folds Greek sigma consistently across identical text, final sigma, and medial sigma without shifting offsets", () => {
    const rows = [
      makeRow(0, "ΟΣ οσ ος"),
      makeRow(1, "中文ΟΣx", { cols: 7, wideIndices: [0, 1] }),
      makeRow(2, "\u0130ΟΣx"),
      makeRow(3, "Ο", { cols: 1, wrapsToNext: true }),
      makeRow(4, "Σ", { cols: 1, isWrapContinuation: true }),
    ];
    const expected = [
      { start: { x: 0, y: 0 }, end: { x: 1, y: 0 } },
      { start: { x: 3, y: 0 }, end: { x: 4, y: 0 } },
      { start: { x: 6, y: 0 }, end: { x: 7, y: 0 } },
      { start: { x: 4, y: 1 }, end: { x: 5, y: 1 } },
      { start: { x: 1, y: 2 }, end: { x: 2, y: 2 } },
      { start: { x: 0, y: 3 }, end: { x: 0, y: 4 } },
    ];
    expect(searchScreenRows(rows, "ΟΣ")).toEqual(expected);
    expect(searchScreenRows(rows, "ος")).toEqual(expected);
    expect(searchScreenRows(rows, "οσ")).toEqual(expected);
    expect(searchScreenRows([makeRow(0, "Σ σ ς")], "ς")).toEqual([
      { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } },
      { start: { x: 2, y: 0 }, end: { x: 2, y: 0 } },
      { start: { x: 4, y: 0 }, end: { x: 4, y: 0 } },
    ]);
  });
});

describe("search helpers", () => {
  it("steps and wraps match indices", () => {
    expect(stepSearchIndex(-1, 0, 1)).toBe(-1);
    expect(stepSearchIndex(0, 3, -1)).toBe(2);
    expect(stepSearchIndex(2, 3, 1)).toBe(0);
    expect(stepSearchIndex(0, 3, 1)).toBe(1);
  });

  it("preserves active match identity across live updates", () => {
    const prev = [
      { start: { x: 0, y: 0 }, end: { x: 2, y: 0 } },
      { start: { x: 0, y: 2 }, end: { x: 2, y: 2 } },
    ];
    const next = [
      { start: { x: 0, y: 0 }, end: { x: 2, y: 0 } },
      { start: { x: 0, y: 1 }, end: { x: 2, y: 1 } },
      { start: { x: 0, y: 2 }, end: { x: 2, y: 2 } },
    ];
    expect(resolveUpdatedActiveIndex(prev, next, 1)).toBe(2);
    expect(resolveUpdatedActiveIndex(prev, [], 0)).toBe(-1);
  });

  it("projects and clips multi-row matches to the visible viewport", () => {
    const matches = [
      { start: { x: 2, y: 1 }, end: { x: 3, y: 5 } },
      { start: { x: 1, y: 3 }, end: { x: 4, y: 3 } },
      { start: { x: 0, y: 9 }, end: { x: 2, y: 9 } },
    ];
    const projected = projectMatchesToViewport(matches, 1, 2, 3, 8);
    expect(projected.ranges).toEqual([{ start: { x: 0, y: 0 }, end: { x: 7, y: 2 } }]);
    expect(projected.activeRange).toEqual({ start: { x: 1, y: 1 }, end: { x: 4, y: 1 } });
  });

  it("keeps visible rows stable and centers offscreen matches", () => {
    expect(targetOffsetForScreenRow(5, 4, 4, 20)).toBe(4);
    expect(targetOffsetForScreenRow(10, 0, 4, 20)).toBe(8);
    expect(targetOffsetForScreenRow(0, 10, 4, 20)).toBe(0);
    expect(targetOffsetForScreenRow(19, 0, 4, 20)).toBe(16);
  });
});

describe("GhosttyTerminalCore.readScreenRows", () => {
  it("reads retained scrollback, soft wraps, and wide glyphs without leaking PTY output or clearing selection", async () => {
    const ptyWrites: string[] = [];
    const core = await GhosttyTerminalCore.create(
      6,
      3,
      8,
      16,
      {
        foreground: { r: 255, g: 255, b: 255 },
        background: { r: 0, g: 0, b: 0 },
        cursor: { r: 255, g: 255, b: 255 },
      },
      (data) => ptyWrites.push(data),
    );
    try {
      core.write("hello world\r\n中文ab\r\nline3\r\nline4\r\n");
      core.setSelection({ x: 0, y: 0, tag: 2 }, { x: 4, y: 0, tag: 2 });
      const selectedBefore = core.selectionText();

      const rows = core.readScreenRows();
      expect(rows.length).toBeGreaterThanOrEqual(5);
      expect(searchScreenRows(rows, "HELLO WORLD")).toEqual([
        { start: { x: 0, y: 0 }, end: { x: 4, y: 1 } },
      ]);
      expect(searchScreenRows(rows, "中文")).toEqual([
        { start: { x: 0, y: 2 }, end: { x: 3, y: 2 } },
      ]);
      expect(core.selectionText()).toBe(selectedBefore);
      expect(ptyWrites).toEqual([]);
    } finally {
      core.dispose();
    }
  });
});
