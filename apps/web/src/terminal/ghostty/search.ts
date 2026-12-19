import { GHOSTTY_CELL_WIDE, type GhosttyScreenPoint, type GhosttyScreenRow } from "./core";
import type { GhosttyCellRange } from "./renderer";

export interface TerminalSearchMatch {
  readonly start: GhosttyScreenPoint;
  readonly end: GhosttyScreenPoint;
}

export interface TerminalSearchSnapshot {
  readonly query: string;
  readonly matchCount: number;
  readonly activeIndex: number;
}

interface MappedCharacter {
  readonly x: number;
  readonly y: number;
  readonly wideEndX: number;
}

function rowLogicalLineGroups(rows: readonly GhosttyScreenRow[]): GhosttyScreenRow[][] {
  const groups: GhosttyScreenRow[][] = [];
  let current: GhosttyScreenRow[] | null = null;
  for (const row of rows) {
    if (!current || (!row.isWrapContinuation && !current.at(-1)?.wrapsToNext)) {
      current = [row];
      groups.push(current);
    } else {
      current.push(row);
    }
  }
  return groups;
}

function foldForSearch(text: string): string {
  // Normalize contextual Greek final sigma (ς) to medial sigma (σ) so whole-query and per-cell folding agree.
  return text.toLowerCase().replaceAll("\u03c2", "\u03c3");
}

export function searchScreenRows(
  rows: readonly GhosttyScreenRow[],
  query: string,
): TerminalSearchMatch[] {
  if (query.length === 0 || rows.length === 0) return [];
  const needle = foldForSearch(query);
  if (needle.length === 0) return [];

  const matches: TerminalSearchMatch[] = [];
  for (const group of rowLogicalLineGroups(rows)) {
    const rawCells: Array<{
      readonly x: number;
      readonly y: number;
      readonly text: string;
      readonly isEmpty: boolean;
      readonly wideEndX: number;
    }> = [];

    for (const row of group) {
      for (let x = 0; x < row.cells.length; x += 1) {
        const cell = row.cells[x];
        if (!cell) continue;
        if (
          cell.wide === GHOSTTY_CELL_WIDE.spacerTail ||
          cell.wide === GHOSTTY_CELL_WIDE.spacerHead
        ) {
          continue;
        }
        const isEmpty = cell.text.length === 0;
        const wideEndX = row.cells[x + 1]?.wide === GHOSTTY_CELL_WIDE.spacerTail ? x + 1 : x;
        rawCells.push({
          x,
          y: row.y,
          text: isEmpty ? " " : cell.text,
          isEmpty,
          wideEndX,
        });
      }
    }

    // Trim trailing padding cells only at the end of a logical line so spaces across soft wraps stay searchable.
    while (rawCells.length > 0 && rawCells.at(-1)?.isEmpty) {
      rawCells.pop();
    }
    if (rawCells.length === 0) continue;

    let lowered = "";
    const map: MappedCharacter[] = [];
    for (const cell of rawCells) {
      const fragment = foldForSearch(cell.text);
      lowered += fragment;
      for (let index = 0; index < fragment.length; index += 1) {
        map.push({ x: cell.x, y: cell.y, wideEndX: cell.wideEndX });
      }
    }

    let searchFrom = 0;
    while (searchFrom <= lowered.length - needle.length) {
      const hitIndex = lowered.indexOf(needle, searchFrom);
      if (hitIndex === -1) break;
      const startMap = map[hitIndex];
      const endMap = map[hitIndex + needle.length - 1];
      if (startMap && endMap) {
        matches.push({
          start: { x: startMap.x, y: startMap.y },
          end: { x: endMap.wideEndX, y: endMap.y },
        });
      }
      searchFrom = hitIndex + needle.length;
    }
  }

  return matches;
}

export function stepSearchIndex(
  currentIndex: number,
  matchCount: number,
  direction: 1 | -1,
): number {
  if (matchCount <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= matchCount) {
    return direction === 1 ? 0 : matchCount - 1;
  }
  return (currentIndex + direction + matchCount) % matchCount;
}

function sameMatch(left: TerminalSearchMatch, right: TerminalSearchMatch): boolean {
  return (
    left.start.x === right.start.x &&
    left.start.y === right.start.y &&
    left.end.x === right.end.x &&
    left.end.y === right.end.y
  );
}

export function resolveUpdatedActiveIndex(
  previousMatches: readonly TerminalSearchMatch[],
  nextMatches: readonly TerminalSearchMatch[],
  previousActiveIndex: number,
): number {
  if (nextMatches.length === 0) return -1;
  const previousActive =
    previousActiveIndex >= 0 && previousActiveIndex < previousMatches.length
      ? previousMatches[previousActiveIndex]
      : undefined;
  if (previousActive) {
    const exactIndex = nextMatches.findIndex((match) => sameMatch(match, previousActive));
    if (exactIndex !== -1) return exactIndex;
  }
  if (previousActiveIndex < 0) return 0;
  return Math.min(previousActiveIndex, nextMatches.length - 1);
}

function clipMatchToViewport(
  match: TerminalSearchMatch,
  viewportOffset: number,
  viewportRows: number,
  viewportCols: number,
): GhosttyCellRange | null {
  const viewportEnd = viewportOffset + viewportRows - 1;
  if (viewportRows <= 0 || match.end.y < viewportOffset || match.start.y > viewportEnd) {
    return null;
  }
  const startY = match.start.y < viewportOffset ? 0 : match.start.y - viewportOffset;
  const startX = match.start.y < viewportOffset ? 0 : match.start.x;
  const endY = match.end.y > viewportEnd ? viewportRows - 1 : match.end.y - viewportOffset;
  const endX = match.end.y > viewportEnd ? Math.max(0, viewportCols - 1) : match.end.x;
  return {
    start: { x: startX, y: startY },
    end: { x: endX, y: endY },
  };
}

export function projectMatchesToViewport(
  matches: readonly TerminalSearchMatch[],
  activeIndex: number,
  viewportOffset: number,
  viewportRows: number,
  viewportCols: number,
): {
  readonly ranges: GhosttyCellRange[];
  readonly activeRange: GhosttyCellRange | null;
} {
  const ranges: GhosttyCellRange[] = [];
  let activeRange: GhosttyCellRange | null = null;
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    if (!match) continue;
    const clipped = clipMatchToViewport(match, viewportOffset, viewportRows, viewportCols);
    if (!clipped) continue;
    if (index === activeIndex) {
      activeRange = clipped;
    } else {
      ranges.push(clipped);
    }
  }
  return { ranges, activeRange };
}

export function targetOffsetForScreenRow(
  screenRow: number,
  viewportOffset: number,
  viewportRows: number,
  totalRows: number,
): number {
  const maxOffset = Math.max(0, totalRows - viewportRows);
  if (screenRow >= viewportOffset && screenRow < viewportOffset + viewportRows) {
    return Math.max(0, Math.min(viewportOffset, maxOffset));
  }
  const centered = screenRow - Math.floor(viewportRows / 2);
  return Math.max(0, Math.min(centered, maxOffset));
}
