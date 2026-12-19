import { WORKSPACE_REPLACE_MAX_HUNK_LINES } from "../../../workspace/WorkspaceFileSystem.ts";
import type { WorkspaceDiagnostics } from "./symbolsAndDiagnostics.ts";

export type SymbolRelationKind = "declaration" | "import" | "export" | "reexport";

export interface FormatMapNode {
  readonly name: string;
  readonly kind: "file" | "directory";
  readonly size?: number | undefined;
  readonly children?: ReadonlyArray<FormatMapNode> | undefined;
}

export interface FormatMapRoot {
  readonly path: string;
  readonly label: string;
  readonly selected: boolean;
}

export interface FormatMapInput {
  readonly headerPath: string;
  readonly fileCount: number;
  readonly dirCount: number;
  readonly depth: number;
  readonly truncated: boolean;
  readonly tree: ReadonlyArray<FormatMapNode>;
  readonly roots?: ReadonlyArray<FormatMapRoot> | undefined;
}

export interface FormatSearchHit {
  readonly file: string;
  readonly language: string;
  readonly line: number;
  readonly column: number;
  readonly context: string;
  readonly before?: ReadonlyArray<string> | undefined;
  readonly after?: ReadonlyArray<string> | undefined;
  readonly enclosingSymbol?:
    | {
        readonly kind: string;
        readonly name: string;
        readonly startLine: number;
        readonly endLine: number;
      }
    | undefined;
}

export interface FormatSearchInput {
  readonly totalHits: number;
  readonly totalMatches?: number | undefined;
  readonly offset?: number | undefined;
  readonly nextCursor?: string | undefined;
  readonly truncated: boolean;
  readonly countComplete: boolean;
  readonly hits: ReadonlyArray<FormatSearchHit>;
}

export interface FormatSymbolHit {
  readonly file: string;
  readonly line: number;
  readonly kind: "definition" | "reference" | "match";
  readonly relationKind?: SymbolRelationKind | undefined;
  readonly sourceModule?: string | undefined;
  readonly name?: string | undefined;
  readonly context: string;
}

export interface FormatSymbolsInput {
  readonly hits: ReadonlyArray<FormatSymbolHit>;
  readonly perFileTotals: ReadonlyMap<string, number>;
  readonly totalObserved: number;
  readonly countComplete: boolean;
  readonly diagnostics?: WorkspaceDiagnostics;
}

export interface FormatReadBlockInput {
  readonly path: string;
  readonly language: string;
  readonly sizeBytes: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly nextStartLine?: number | undefined;
  readonly lineClipped?: boolean | undefined;
  readonly lines: ReadonlyArray<string>;
  readonly symbolHeader?: string | undefined;
  readonly symbolTruncated?: boolean | undefined;
  readonly batchLineCap?: boolean | undefined;
  readonly byteTruncated?: boolean | undefined;
  readonly dedupStub?: string | undefined;
}

export interface FormatReplaceInput {
  readonly path: string;
  readonly line: number;
  readonly endLine?: number | undefined;
  readonly removedLines?: number | undefined;
  readonly addedLines?: number | undefined;
  readonly before: string;
  readonly after: string;
  readonly contextBefore?: ReadonlyArray<string> | undefined;
  readonly contextAfter?: ReadonlyArray<string> | undefined;
  readonly changed: boolean;
}

export interface FormatRecentEntry {
  readonly timestamp: string;
  readonly path: string;
}

export interface FormatRecentInput {
  readonly entries: ReadonlyArray<FormatRecentEntry>;
  readonly observedTotal: number;
  readonly truncated: boolean;
  readonly exactTotal: boolean;
  readonly notGitRepository?: boolean | undefined;
}

export interface FormatDiffInput {
  readonly scope: string;
  readonly statOnly: boolean;
  readonly lines: ReadonlyArray<string>;
  readonly offset: number;
  readonly column?: number | undefined;
  readonly totalLines: number;
  readonly processTruncated: boolean;
  readonly invalidUtf8: boolean;
  readonly notGitRepository?: boolean | undefined;
}

const utf8ByteLength = (value: string): number => Buffer.byteLength(value, "utf8");
export const serializedStringBytes = (value: string): number =>
  utf8ByteLength(JSON.stringify(value));

const escapedStringBytes = (value: string): number => serializedStringBytes(value) - 2;

/** Slices a string to at most `maxBytes` UTF-8 bytes without splitting surrogate pairs. */
const sliceUtf8Prefix = (value: string, maxBytes: number): string => {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  let low = 0;
  let high = Math.min(value.length, maxBytes);
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (utf8ByteLength(value.slice(0, mid)) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low > 0) {
    const code = value.charCodeAt(low - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      low -= 1;
    }
  }
  return value.slice(0, low);
};

const sliceSerializedUtf8Prefix = (value: string, maxBytes: number): string => {
  if (maxBytes < 2) return "";
  if (serializedStringBytes(value) <= maxBytes) return value;
  let low = 0;
  let high = Math.min(utf8ByteLength(value), maxBytes);
  let best = "";
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate = sliceUtf8Prefix(value, mid);
    if (serializedStringBytes(candidate) <= maxBytes) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
};

export const stripTrailingCr = (line: string): string =>
  line.endsWith("\r") ? line.slice(0, -1) : line;

export const splitSourceLines = (text: string): string[] => {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (let index = 0; index < lines.length; index += 1) {
    lines[index] = stripTrailingCr(lines[index]!);
  }
  return lines;
};

/** Escapes literal line breaks in a displayed path label without altering normal paths. */
export const formatPathLabel = (value: string): string =>
  value.includes("\r") || value.includes("\n")
    ? value.replaceAll("\\", "\\\\").replaceAll("\r", "\\r").replaceAll("\n", "\\n")
    : value;

export const formatReadBlock = (input: FormatReadBlockInput): string => {
  if (input.dedupStub !== undefined) {
    return stripTrailingCr(input.dedupStub);
  }
  const symbolPart =
    input.symbolHeader !== undefined && input.symbolHeader.length > 0
      ? ` ${input.symbolHeader}`
      : "";
  const isDeferredOmittedBlock =
    input.lines.length === 0 &&
    input.totalLines > 0 &&
    input.startLine <= input.totalLines &&
    input.lineClipped !== true &&
    (input.truncated || input.batchLineCap === true || input.byteTruncated === true);
  if (isDeferredOmittedBlock) {
    const resumeLine = input.nextStartLine ?? input.startLine;
    return `${formatPathLabel(input.path)}${symbolPart} [omitted: batch output cap reached; re-read with start_line=${resumeLine}]`;
  }
  const flags: string[] = [];
  if (input.truncated) flags.push("truncated");
  if (input.symbolTruncated === true) flags.push("symbol_truncated");
  if (input.batchLineCap === true) flags.push("batch_line_cap");
  if (input.lineClipped === true) flags.push("line_truncated");
  if (input.nextStartLine !== undefined) flags.push(`next_start_line=${input.nextStartLine}`);
  const flagSuffix = flags.length > 0 ? `, ${flags.join(", ")}` : "";
  const header = `${formatPathLabel(input.path)}${symbolPart} L${input.startLine}-${input.endLine}/${input.totalLines} (${input.language}, ${input.sizeBytes}B${flagSuffix})`;
  if (input.lines.length === 0) return header;
  const rows = [header];
  for (let index = 0; index < input.lines.length; index += 1) {
    rows.push(`${input.startLine + index}| ${input.lines[index]!}`);
  }
  return rows.join("\n");
};

const formatTruncatedReadCandidate = (input: FormatReadBlockInput, count: number): string => {
  const endLine = input.startLine + count - 1;
  return formatReadBlock({
    ...input,
    endLine,
    truncated: true,
    ...(input.symbolHeader !== undefined ? { symbolTruncated: true } : {}),
    nextStartLine: endLine < input.totalLines ? endLine + 1 : undefined,
    lines: input.lines.slice(0, count),
  });
};

const formatOmittedReadStub = (input: FormatReadBlockInput): string => {
  if (input.dedupStub !== undefined) return formatReadBlock(input);
  return formatReadBlock({
    ...input,
    endLine: input.startLine - 1,
    truncated: true,
    byteTruncated: true,
    ...(input.symbolHeader !== undefined ? { symbolTruncated: true } : {}),
    nextStartLine: input.startLine <= input.totalLines ? input.startLine : undefined,
    lines: [],
  });
};

export const fitReadBlockToByteCap = (
  input: FormatReadBlockInput,
  maxBytes: number,
  allowZeroLines = false,
): string => {
  const uncapped = formatReadBlock(input);
  if (serializedStringBytes(uncapped) <= maxBytes) return uncapped;
  if (input.dedupStub !== undefined || input.lines.length === 0) {
    return sliceSerializedUtf8Prefix(uncapped, maxBytes);
  }

  const candidateForCount = (count: number): string => formatTruncatedReadCandidate(input, count);

  if (serializedStringBytes(candidateForCount(1)) <= maxBytes) {
    let low = 1;
    let high = input.lines.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      if (serializedStringBytes(candidateForCount(mid)) <= maxBytes) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return candidateForCount(low);
  }

  if (allowZeroLines) {
    const stub = formatOmittedReadStub(input);
    return serializedStringBytes(stub) <= maxBytes
      ? stub
      : sliceSerializedUtf8Prefix(stub, maxBytes);
  }

  const clippedHeader = formatReadBlock({
    ...input,
    endLine: input.startLine,
    truncated: true,
    ...(input.symbolHeader !== undefined ? { symbolTruncated: true } : {}),
    lineClipped: true,
    nextStartLine: input.startLine < input.totalLines ? input.startLine + 1 : undefined,
    lines: [],
  });
  const linePrefix = `${clippedHeader}\n${input.startLine}| `;
  const textBudget = maxBytes - serializedStringBytes(linePrefix) - escapedStringBytes("…");
  if (textBudget <= 0) {
    return sliceSerializedUtf8Prefix(clippedHeader, maxBytes);
  }
  return `${linePrefix}${sliceSerializedUtf8Prefix(input.lines[0]!, textBudget + 2)}…`;
};

export const formatCappedReadBlocks = (
  inputs: ReadonlyArray<FormatReadBlockInput>,
  maxBytes: number,
): string => {
  if (inputs.length === 0) return "";
  const uncappedBlocks = inputs.map((item) => formatReadBlock(item));
  const uncappedJoined = uncappedBlocks.join("\n\n");
  if (serializedStringBytes(uncappedJoined) <= maxBytes) return uncappedJoined;

  const uncappedBytes = uncappedBlocks.map(escapedStringBytes);
  const sepTotalBytes = (inputs.length - 1) * escapedStringBytes("\n\n");
  if (sepTotalBytes + 2 > maxBytes) return "";
  const rendered = new Array<string>(inputs.length);
  let remainingBytes = maxBytes - sepTotalBytes - 2;
  const stubBytesTotal = inputs.reduce(
    (sum, item, index) =>
      item.dedupStub !== undefined || item.lines.length === 0 ? sum + uncappedBytes[index]! : sum,
    0,
  );
  const stubBudget =
    stubBytesTotal > remainingBytes
      ? Math.floor(Math.max(0, remainingBytes) / inputs.length)
      : undefined;
  let unlocked: number[] = [];

  for (let index = 0; index < inputs.length; index += 1) {
    const item = inputs[index]!;
    if (item.dedupStub !== undefined || item.lines.length === 0) {
      const block = uncappedBlocks[index]!;
      rendered[index] =
        stubBudget === undefined ? block : sliceSerializedUtf8Prefix(block, stubBudget + 2);
      remainingBytes -= escapedStringBytes(rendered[index]!);
    } else {
      unlocked.push(index);
    }
  }

  // Iterative water-filling: lock content blocks that fit in the current fair share and donate slack.
  while (unlocked.length > 0) {
    const fairShare = Math.floor(Math.max(0, remainingBytes) / unlocked.length);
    const nextUnlocked: number[] = [];
    let lockedAny = false;
    for (const index of unlocked) {
      if (uncappedBytes[index]! <= fairShare) {
        rendered[index] = uncappedBlocks[index]!;
        remainingBytes -= uncappedBytes[index]!;
        lockedAny = true;
      } else {
        nextUnlocked.push(index);
      }
    }
    if (!lockedAny) break;
    unlocked = nextUnlocked;
  }

  const oversizedCount = unlocked.length;
  if (oversizedCount > 0) {
    const positiveRemaining = Math.max(0, remainingBytes);
    const baseShare = Math.floor(positiveRemaining / oversizedCount);
    const remainder = positiveRemaining % oversizedCount;
    const shares = unlocked.map((_, pos) => baseShare + (pos < remainder ? 1 : 0));
    const stubBytes = unlocked.map((idx) =>
      escapedStringBytes(formatOmittedReadStub(inputs[idx]!)),
    );
    const minOneLineBytes = unlocked.map((idx) =>
      Math.min(
        uncappedBytes[idx]!,
        escapedStringBytes(formatTruncatedReadCandidate(inputs[idx]!, 1)),
      ),
    );
    const reserves = unlocked.map((_, pos) =>
      shares[pos]! >= minOneLineBytes[pos]! ? shares[pos]! : stubBytes[pos]!,
    );
    const trailingReserves = new Array<number>(oversizedCount).fill(0);
    for (let pos = oversizedCount - 2; pos >= 0; pos -= 1) {
      trailingReserves[pos] = trailingReserves[pos + 1]! + reserves[pos + 1]!;
    }

    let leftoverBytes = positiveRemaining;
    const allowZeroLines = oversizedCount > 1;
    for (let pos = 0; pos < oversizedCount; pos += 1) {
      const idx = unlocked[pos]!;
      const maxAvailable = Math.max(0, leftoverBytes - trailingReserves[pos]!);
      const budget =
        shares[pos]! < minOneLineBytes[pos]! &&
        pos < oversizedCount - 1 &&
        maxAvailable >= minOneLineBytes[pos]!
          ? minOneLineBytes[pos]!
          : maxAvailable;
      const block = fitReadBlockToByteCap(inputs[idx]!, budget + 2, allowZeroLines);
      rendered[idx] = block;
      leftoverBytes = Math.max(0, leftoverBytes - escapedStringBytes(block));
    }
  }

  return rendered.join("\n\n");
};

export const countReadBlockContentLines = (text: string): number => {
  if (text.length === 0) return 0;
  let count = 0;
  for (const block of text.split("\n\n")) {
    if (block.length === 0) continue;
    const lines = block.split("\n");
    if (lines.length > 1) {
      count += lines.length - 1;
    }
  }
  return count;
};

export const MAX_SEARCH_LINE_CHARS = 240;

const clipSearchLine = (line: string): string => {
  const clean = stripTrailingCr(line);
  if (clean.length <= MAX_SEARCH_LINE_CHARS) return clean;
  let end = MAX_SEARCH_LINE_CHARS - 1;
  if (end > 0) {
    const code = clean.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return `${clean.slice(0, end)}…`;
};

const enclosingSymbolKey = (symbol: FormatSearchHit["enclosingSymbol"]): string | null =>
  symbol === undefined
    ? null
    : `${symbol.kind}|${symbol.name}|${symbol.startLine}|${symbol.endLine}`;

export const formatSearchResult = (input: FormatSearchInput): string => {
  const flags: string[] = [];
  if (input.offset !== undefined && input.offset > 0) flags.push(`offset=${input.offset}`);
  if (input.truncated) flags.push("truncated");
  if (!input.countComplete) flags.push("count incomplete");
  if (input.nextCursor !== undefined) flags.push(`next_cursor=${input.nextCursor}`);
  const suffix = flags.length > 0 ? `, ${flags.join(", ")}` : "";
  const denominator = input.totalMatches ?? input.totalHits;
  const lines = [`${input.hits.length}/${denominator} hits${suffix}`];
  if (input.hits.length === 0) return lines[0]!;

  const groups = new Map<string, FormatSearchHit[]>();
  for (const hit of input.hits) {
    const existing = groups.get(hit.file);
    if (existing === undefined) {
      groups.set(hit.file, [hit]);
    } else {
      existing.push(hit);
    }
  }

  for (const [file, fileHits] of groups) {
    lines.push(formatPathLabel(file));
    const fileHitLines = new Set<number>(fileHits.map((hit) => hit.line));
    const emittedLines = new Set<number>();

    const clusters: Array<{
      readonly key: string | null;
      readonly symbol: FormatSearchHit["enclosingSymbol"];
      readonly hits: FormatSearchHit[];
    }> = [];
    for (const hit of fileHits) {
      const key = enclosingSymbolKey(hit.enclosingSymbol);
      const last = clusters.at(-1);
      if (last !== undefined && last.key === key) {
        last.hits.push(hit);
      } else {
        clusters.push({ key, symbol: hit.enclosingSymbol, hits: [hit] });
      }
    }

    for (const cluster of clusters) {
      if (cluster.symbol !== undefined) {
        lines.push(
          `  [${cluster.symbol.kind} ${cluster.symbol.name} L${cluster.symbol.startLine}-L${cluster.symbol.endLine}]`,
        );
      }
      const clusterHitLines = new Set<number>(cluster.hits.map((hit) => hit.line));
      const rowsByLine = new Map<
        number,
        | {
            readonly kind: "hit";
            readonly line: number;
            readonly column: number;
            readonly text: string;
          }
        | { readonly kind: "context"; readonly line: number; readonly text: string }
      >();

      for (const hit of cluster.hits) {
        if (hit.before !== undefined) {
          const firstBeforeLine = hit.line - hit.before.length;
          for (let index = 0; index < hit.before.length; index += 1) {
            const lineNumber = firstBeforeLine + index;
            if (
              emittedLines.has(lineNumber) ||
              (fileHitLines.has(lineNumber) && !clusterHitLines.has(lineNumber))
            ) {
              continue;
            }
            if (!rowsByLine.has(lineNumber)) {
              rowsByLine.set(lineNumber, {
                kind: "context",
                line: lineNumber,
                text: clipSearchLine(hit.before[index]!),
              });
            }
          }
        }
        const existing = rowsByLine.get(hit.line);
        if (existing === undefined || existing.kind === "context") {
          rowsByLine.set(hit.line, {
            kind: "hit",
            line: hit.line,
            column: hit.column,
            text: clipSearchLine(hit.context),
          });
        }
        if (hit.after !== undefined) {
          for (let index = 0; index < hit.after.length; index += 1) {
            const lineNumber = hit.line + 1 + index;
            if (
              emittedLines.has(lineNumber) ||
              (fileHitLines.has(lineNumber) && !clusterHitLines.has(lineNumber))
            ) {
              continue;
            }
            if (!rowsByLine.has(lineNumber)) {
              rowsByLine.set(lineNumber, {
                kind: "context",
                line: lineNumber,
                text: clipSearchLine(hit.after[index]!),
              });
            }
          }
        }
      }

      const ordered = Array.from(rowsByLine.values()).sort((left, right) => left.line - right.line);
      for (const row of ordered) {
        emittedLines.add(row.line);
        if (row.kind === "hit") {
          lines.push(`  ${row.line}:${row.column}| ${row.text}`);
        } else {
          lines.push(`  ${row.line}- ${row.text}`);
        }
      }
    }
  }

  return lines.join("\n");
};

export const formatCappedSearchResult = (input: FormatSearchInput, maxBytes?: number): string => {
  if (maxBytes === undefined) return formatSearchResult(input);
  const uncapped = formatSearchResult(input);
  if (utf8ByteLength(uncapped) <= maxBytes) return uncapped;
  if (input.hits.length === 0) return sliceUtf8Prefix(uncapped, maxBytes);

  const baseOffset = input.offset ?? 0;
  const candidateForHits = (hits: ReadonlyArray<FormatSearchHit>, count: number): string => {
    const hasMore = count < input.hits.length || input.nextCursor !== undefined;
    return formatSearchResult({
      ...input,
      hits,
      truncated: true,
      nextCursor: hasMore ? String(baseOffset + count) : undefined,
    });
  };

  if (utf8ByteLength(candidateForHits(input.hits.slice(0, 1), 1)) <= maxBytes) {
    let low = 1;
    let high = input.hits.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      if (utf8ByteLength(candidateForHits(input.hits.slice(0, mid), mid)) <= maxBytes) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return candidateForHits(input.hits.slice(0, low), low);
  }

  const bareHit: FormatSearchHit = {
    ...input.hits[0]!,
    before: undefined,
    after: undefined,
  };
  const bareCandidate = candidateForHits([bareHit], 1);
  if (utf8ByteLength(bareCandidate) <= maxBytes) return bareCandidate;

  const ellipsisTemplate = candidateForHits([{ ...bareHit, context: "…" }], 1);
  const contextBudget = maxBytes - utf8ByteLength(ellipsisTemplate);
  if (contextBudget > 0) {
    const clipped = sliceUtf8Prefix(clipSearchLine(bareHit.context), contextBudget);
    return candidateForHits([{ ...bareHit, context: `${clipped}…` }], 1);
  }
  return sliceUtf8Prefix(ellipsisTemplate, maxBytes);
};

export interface SearchFileResult {
  readonly path: string;
  readonly match?: { readonly count: number; readonly firstLine: number };
}

export const formatSearchFiles = (
  files: ReadonlyArray<SearchFileResult>,
  input: {
    readonly offset: number;
    readonly limit: number;
    readonly maxBytes: number;
    readonly countComplete: boolean;
    readonly totalMatches?: number | undefined;
  },
): { readonly text: string; readonly count: number } => {
  const page = files.slice(input.offset, input.offset + input.limit);
  const header = (count: number) => {
    const next = input.offset + count;
    const hasMore = count > 0 && next < files.length;
    const truncated = hasMore || !input.countComplete;
    return (
      `${count}/${files.length} files` +
      (input.totalMatches === undefined
        ? ""
        : `, ${input.totalMatches} hits (count, first line, path)`) +
      (input.offset === 0 ? "" : `, offset=${input.offset}`) +
      (truncated ? ", truncated" : "") +
      (input.countComplete ? "" : ", count incomplete") +
      (hasMore ? `, next_cursor=${next}` : "")
    );
  };

  const rows: string[] = [];
  let rowBytes = 0;
  for (const file of page) {
    const label = formatPathLabel(file.path);
    const prefix = file.match === undefined ? "" : `${file.match.count} L${file.match.firstLine} `;
    const row = prefix + label;
    const candidateBytes =
      utf8ByteLength(header(rows.length + 1)) + rowBytes + 1 + utf8ByteLength(row);
    if (candidateBytes > input.maxBytes) {
      if (rows.length > 0) break;
      const suffix = "… [path clipped]";
      const budget = input.maxBytes - utf8ByteLength(header(1) + "\n" + prefix + suffix);
      rows.push(prefix + sliceUtf8Prefix(label, budget) + suffix);
      break;
    }
    rows.push(row);
    rowBytes += 1 + utf8ByteLength(row);
  }
  return { text: [header(rows.length), ...rows].join("\n"), count: rows.length };
};

export const countSearchResultLines = (text: string): number => {
  if (text.length === 0) return 0;
  let count = 0;
  for (const line of text.split("\n")) {
    if (/^  \d+(?::\d+\||-)/.test(line)) {
      count += 1;
    }
  }
  return count;
};

interface MapRow {
  readonly text: string;
  readonly parent?: string;
}

const appendTreeRows = (
  nodes: ReadonlyArray<FormatMapNode>,
  indentLevel: number,
  out: MapRow[],
  parent?: string,
): void => {
  const indent = "  ".repeat(indentLevel);
  for (const node of nodes) {
    const label = `${indent}${formatPathLabel(node.name)}`;
    const context = parent === undefined ? {} : { parent };
    if (node.kind === "directory") {
      out.push({ text: `${label}/`, ...context });
      if (node.children !== undefined) {
        appendTreeRows(
          node.children,
          indentLevel + 1,
          out,
          parent ? `${parent}/${node.name}` : node.name,
        );
      }
      continue;
    }
    out.push({
      text: node.size === undefined ? label : `${label} (${node.size}B)`,
      ...context,
    });
  }
};

const mapRows = (input: FormatMapInput): MapRow[] => {
  const rows: MapRow[] = [];
  appendTreeRows(input.tree, 0, rows);
  if (input.roots !== undefined && input.roots.length > 1) {
    rows.push({ text: "" }, { text: "roots" });
    for (const root of input.roots) {
      const marker = root.selected ? "*" : "-";
      rows.push({
        text: `${marker} ${formatPathLabel(root.label)}  ${formatPathLabel(root.path)}`,
      });
    }
  }
  return rows;
};

const mapHeader = (input: FormatMapInput, flags: string): string =>
  `${formatPathLabel(input.headerPath)} (${input.fileCount} files, ${input.dirCount} dirs, depth ${input.depth}${flags})`;

export const formatMapResult = (input: FormatMapInput): string =>
  [
    mapHeader(input, input.truncated ? ", truncated" : ""),
    ...mapRows(input).map((row) => row.text),
  ].join("\n");

export const formatMapPage = (
  input: FormatMapInput,
  offset: number,
  maxBytes: number,
  overview: boolean,
): string | undefined => {
  const rows = mapRows(input);
  if (offset > rows.length) return undefined;

  const parent = rows[offset]?.parent;
  const flags =
    (input.truncated ? ", walk truncated" : "") +
    (overview ? ", overview: narrow with path or set depth" : "") +
    (parent === undefined ? "" : `, parent=${formatPathLabel(parent)}`);
  const headerFor = (end: number) =>
    mapHeader(input, flags + (end < rows.length ? `, next_cursor=${end}` : ""));
  if (offset === rows.length) {
    const header = headerFor(offset);
    return serializedStringBytes(header) <= maxBytes ? header : undefined;
  }

  let end = offset;
  let bodyBytes = 0;
  for (const row of rows.slice(offset)) {
    bodyBytes += escapedStringBytes(row.text) + 2; // JSON escapes the row separator.
    if (serializedStringBytes(headerFor(end + 1)) + bodyBytes > maxBytes) break;
    end += 1;
  }
  if (end === offset) return undefined;
  return [headerFor(end), ...rows.slice(offset, end).map((row) => row.text)].join("\n");
};

const symbolKindLabel = (hit: FormatSymbolHit): string => {
  if (hit.kind === "reference") return "ref";
  if (hit.kind === "match") return "match";
  switch (hit.relationKind) {
    case "import":
    case "export":
    case "reexport":
      return hit.relationKind;
    default:
      return "def";
  }
};

const formatSymbolBody = (hit: FormatSymbolHit): string => {
  const signature = stripTrailingCr(hit.context).trim();
  let body: string;
  if (hit.kind === "match") {
    body = signature.length > 0 ? signature : (hit.name ?? "");
  } else if (signature.length === 0) {
    body = hit.name ?? "";
  } else if (hit.name === undefined || hit.name.length === 0 || signature === hit.name) {
    body = signature;
  } else {
    body = `${hit.name}: ${signature}`;
  }
  if (
    hit.sourceModule !== undefined &&
    hit.sourceModule.length > 0 &&
    !body.includes(hit.sourceModule)
  ) {
    body = `${body} from ${hit.sourceModule}`;
  }
  return body;
};

const formatSymbolRows = (input: FormatSymbolsInput): string => {
  const shown = input.hits.length;
  const globalTruncated = shown < input.totalObserved;
  const countIncomplete = !input.countComplete;
  if (shown === 0) {
    return countIncomplete ? "0 symbols, count incomplete" : "0 symbols";
  }

  const groups = new Map<string, FormatSymbolHit[]>();
  for (const hit of input.hits) {
    const existing = groups.get(hit.file);
    if (existing === undefined) {
      groups.set(hit.file, [hit]);
    } else {
      existing.push(hit);
    }
  }

  const lines: string[] = [];
  for (const [file, fileHits] of groups) {
    const fileShown = fileHits.length;
    const fileTotal = input.perFileTotals.get(file) ?? fileShown;
    const fileTruncated = fileShown < fileTotal;
    const countLabel = fileTruncated
      ? `${fileShown}/${fileTotal} symbols, truncated`
      : `${fileShown} symbols`;
    lines.push(`${formatPathLabel(file)} (${countLabel})`);
    for (const hit of fileHits) {
      lines.push(`${hit.line} ${symbolKindLabel(hit)} ${formatSymbolBody(hit)}`);
    }
  }

  if (globalTruncated || countIncomplete) {
    const flags: string[] = [];
    if (globalTruncated) flags.push("truncated");
    if (countIncomplete) flags.push("count incomplete");
    lines.push(`${shown}/${input.totalObserved} symbols, ${flags.join(", ")}`);
  }

  return lines.join("\n");
};

export const formatSymbolsResult = (input: FormatSymbolsInput): string => {
  const symbols = formatSymbolRows(input);
  const diagnostics = input.diagnostics;
  if (diagnostics === undefined) return symbols;
  return [
    symbols,
    `diagnostics (${diagnostics.entries.length}/${diagnostics.total}${diagnostics.truncated ? ", truncated" : ""})`,
    ...diagnostics.entries.map(
      (entry) =>
        `${formatPathLabel(entry.file)}:${entry.line}:${entry.column}| [${entry.code === undefined ? "" : `${entry.code}/`}${entry.severity}] ${entry.message.length <= 400 ? entry.message : `${entry.message.slice(0, 399)}…`}`,
    ),
    ...diagnostics.statuses,
  ].join("\n");
};

export const formatRecentResult = (input: FormatRecentInput): string => {
  if (input.notGitRepository === true) {
    return "0 recent files (not a git repository)";
  }
  const shown = input.entries.length;
  const showDenominator = input.exactTotal && shown < input.observedTotal;
  const countPart = showDenominator
    ? `${shown}/${input.observedTotal} recent files`
    : `${shown} recent files`;
  const header = input.truncated ? `${countPart}, truncated` : countPart;
  if (shown === 0) return header;
  const lines = [header];
  for (const entry of input.entries) {
    lines.push(`${entry.timestamp}  ${formatPathLabel(entry.path)}`);
  }
  return lines.join("\n");
};

export const formatReplaceResult = (input: FormatReplaceInput): string => {
  const pathLabel = formatPathLabel(input.path);
  const endLine = input.endLine ?? input.line;
  if (!input.changed) {
    return `OK ${pathLabel} (0 replacements, L${input.line}-${endLine}, +0 -0, unchanged)`;
  }
  const removedLines = input.removedLines ?? 1;
  const addedLines = input.addedLines ?? 1;
  const header = `OK ${pathLabel} (1 replacement, L${input.line}-${endLine}, +${addedLines} -${removedLines})`;
  const totalChangedLines = removedLines + addedLines;
  if (totalChangedLines > WORKSPACE_REPLACE_MAX_HUNK_LINES) {
    return [
      header,
      `Full hunk omitted (${totalChangedLines} changed lines > ${WORKSPACE_REPLACE_MAX_HUNK_LINES}); use ec_diff(paths: [${JSON.stringify(pathLabel)}]) if needed.`,
    ].join("\n");
  }
  const contextBefore = input.contextBefore ?? [];
  const contextAfter = input.contextAfter ?? [];
  const beforeLines = removedLines > 0 ? input.before.split("\n") : [];
  const afterLines = addedLines > 0 ? input.after.split("\n") : [];
  const maxFinalLine = Math.max(1, input.line - 1 + addedLines + contextAfter.length);
  const numWidth = String(maxFinalLine).length;
  const lines = [header];
  const contextBeforeStart = input.line - contextBefore.length;
  for (let i = 0; i < contextBefore.length; i += 1) {
    lines.push(
      `  ${String(contextBeforeStart + i).padStart(numWidth)}| ${stripTrailingCr(contextBefore[i]!)}`,
    );
  }
  const removedGutter = " ".repeat(numWidth);
  for (const line of beforeLines) {
    lines.push(`- ${removedGutter}| ${stripTrailingCr(line)}`);
  }
  for (let i = 0; i < afterLines.length; i += 1) {
    lines.push(
      `+ ${String(input.line + i).padStart(numWidth)}| ${stripTrailingCr(afterLines[i]!)}`,
    );
  }
  const contextAfterStart = input.line + addedLines;
  for (let i = 0; i < contextAfter.length; i += 1) {
    lines.push(
      `  ${String(contextAfterStart + i).padStart(numWidth)}| ${stripTrailingCr(contextAfter[i]!)}`,
    );
  }
  return lines.join("\n");
};

const formatDiff = (input: FormatDiffInput, fragmentCursor?: string): string => {
  if (input.notGitRepository === true) {
    return "0 diff lines (not a git repository)";
  }
  const baseFlags: string[] = [input.scope];
  if (input.statOnly) baseFlags.push("stat");
  if (input.totalLines === 0) {
    if (input.processTruncated) baseFlags.push("output_truncated");
    if (input.invalidUtf8) baseFlags.push("invalid_utf8");
    return `0 diff lines (${baseFlags.join(", ")})`;
  }
  if (input.lines.length === 0) {
    if (input.offset > 0) baseFlags.push(`offset=${input.offset}`);
    if (input.processTruncated) baseFlags.push("output_truncated");
    if (input.invalidUtf8) baseFlags.push("invalid_utf8");
    return `0/${input.totalLines} diff lines (${baseFlags.join(", ")})`;
  }
  const startLine = input.offset + 1;
  const endLine = input.offset + input.lines.length;
  const hasMoreLines = endLine < input.totalLines;
  const truncated = hasMoreLines || input.processTruncated || fragmentCursor !== undefined;
  const nextCursor = fragmentCursor ?? (hasMoreLines ? String(endLine) : undefined);
  const flags = [...baseFlags];
  if (input.offset > 0) flags.push(`offset=${input.offset}`);
  if (truncated) flags.push("truncated");
  if (input.processTruncated) flags.push("output_truncated");
  if (fragmentCursor !== undefined) flags.push("line_truncated");
  if (input.invalidUtf8) flags.push("invalid_utf8");
  if (nextCursor !== undefined) flags.push(`next_cursor=${nextCursor}`);
  const header = `diff L${startLine}-${endLine}/${input.totalLines} (${flags.join(", ")})`;
  const rows = [header, ...input.lines];
  if (input.processTruncated && !hasMoreLines && fragmentCursor === undefined) {
    rows.push("[truncated]");
  }
  return rows.join("\n");
};

export const formatCappedDiffResult = (input: FormatDiffInput, maxBytes?: number): string => {
  const uncapped = formatDiff(input);
  if (maxBytes === undefined || serializedStringBytes(uncapped) <= maxBytes) return uncapped;
  if (input.lines.length === 0) return sliceSerializedUtf8Prefix(uncapped, maxBytes);

  const candidateForCount = (count: number): string =>
    formatDiff({
      ...input,
      lines: input.lines.slice(0, count),
    });

  if (serializedStringBytes(candidateForCount(1)) <= maxBytes) {
    let low = 1;
    let high = input.lines.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      if (serializedStringBytes(candidateForCount(mid)) <= maxBytes) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return candidateForCount(low);
  }

  const firstLine = input.lines[0]!;
  const column = input.column ?? 0;
  let low = 1;
  let high = Math.min(utf8ByteLength(firstLine), maxBytes);
  let best: string | undefined;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const fragment = sliceUtf8Prefix(firstLine, mid);
    const cursor =
      fragment.length === firstLine.length
        ? String(input.offset + 1)
        : `${input.offset}:${column + fragment.length}`;
    const candidate = formatDiff({ ...input, lines: [fragment] }, cursor);
    if (serializedStringBytes(candidate) <= maxBytes) {
      if (fragment.length > 0) best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best ?? sliceSerializedUtf8Prefix(uncapped, maxBytes);
};
