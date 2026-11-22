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
  readonly lines: ReadonlyArray<string>;
}

export interface FormatReplaceInput {
  readonly path: string;
  readonly line: number;
  readonly before: string;
  readonly after: string;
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
  const truncatedFlag = input.truncated ? ", truncated" : "";
  const header = `${formatPathLabel(input.path)} L${input.startLine}-${input.endLine}/${input.totalLines} (${input.language}, ${input.sizeBytes}B${truncatedFlag})`;
  if (input.lines.length === 0) return header;
  const rows = [header];
  for (let index = 0; index < input.lines.length; index += 1) {
    rows.push(`${input.startLine + index}| ${input.lines[index]!}`);
  }
  return rows.join("\n");
};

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

  const groups = new Map<string, { readonly language: string; readonly hits: FormatSearchHit[] }>();
  for (const hit of input.hits) {
    const existing = groups.get(hit.file);
    if (existing === undefined) {
      groups.set(hit.file, { language: hit.language, hits: [hit] });
    } else {
      existing.hits.push(hit);
    }
  }

  for (const [file, group] of groups) {
    lines.push(`${formatPathLabel(file)} (${group.language})`);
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
    for (const hit of group.hits) {
      if (hit.before !== undefined) {
        const firstBeforeLine = hit.line - hit.before.length;
        for (let index = 0; index < hit.before.length; index += 1) {
          const lineNumber = firstBeforeLine + index;
          if (!rowsByLine.has(lineNumber)) {
            rowsByLine.set(lineNumber, {
              kind: "context",
              line: lineNumber,
              text: stripTrailingCr(hit.before[index]!),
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
          text: stripTrailingCr(hit.context),
        });
      }
      if (hit.after !== undefined) {
        for (let index = 0; index < hit.after.length; index += 1) {
          const lineNumber = hit.line + 1 + index;
          if (!rowsByLine.has(lineNumber)) {
            rowsByLine.set(lineNumber, {
              kind: "context",
              line: lineNumber,
              text: stripTrailingCr(hit.after[index]!),
            });
          }
        }
      }
    }
    const ordered = Array.from(rowsByLine.values()).sort((left, right) => left.line - right.line);
    for (const row of ordered) {
      if (row.kind === "hit") {
        lines.push(`${row.line}:${row.column}| ${row.text}`);
      } else {
        lines.push(`${row.line}- ${row.text}`);
      }
    }
  }

  return lines.join("\n");
};

const appendTreeLines = (
  nodes: ReadonlyArray<FormatMapNode>,
  indentLevel: number,
  out: string[],
): void => {
  const indent = "  ".repeat(indentLevel);
  for (const node of nodes) {
    const label = formatPathLabel(node.name);
    if (node.kind === "directory") {
      out.push(`${indent}${label}/`);
      if (node.children !== undefined && node.children.length > 0) {
        appendTreeLines(node.children, indentLevel + 1, out);
      }
      continue;
    }
    out.push(node.size === undefined ? `${indent}${label}` : `${indent}${label} (${node.size}B)`);
  }
};

export const formatMapResult = (input: FormatMapInput): string => {
  const truncatedFlag = input.truncated ? ", truncated" : "";
  const lines = [
    `${formatPathLabel(input.headerPath)} (${input.fileCount} files, ${input.dirCount} dirs, depth ${input.depth}${truncatedFlag})`,
  ];
  appendTreeLines(input.tree, 0, lines);
  if (input.roots !== undefined && input.roots.length > 1) {
    lines.push("", "roots");
    for (const root of input.roots) {
      const marker = root.selected ? "*" : "-";
      lines.push(`${marker} ${formatPathLabel(root.label)}  ${formatPathLabel(root.path)}`);
    }
  }
  return lines.join("\n");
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
  if (!input.changed) {
    return `OK ${pathLabel} (0 replacements, L${input.line}-${input.line}, +0 -0, unchanged)`;
  }
  return [
    `OK ${pathLabel} (1 replacement, L${input.line}-${input.line}, +1 -1)`,
    `- ${stripTrailingCr(input.before)}`,
    `+ ${stripTrailingCr(input.after)}`,
  ].join("\n");
};
