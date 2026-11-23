import { splitSourceLines, stripTrailingCr } from "./format.ts";

export type SymbolSpanKind =
  | "fn"
  | "class"
  | "interface"
  | "type"
  | "struct"
  | "enum"
  | "trait"
  | "impl"
  | "mod"
  | "const"
  | "method";

export interface SymbolSpan {
  readonly name: string;
  readonly qualifiedName?: string | undefined;
  readonly kind: SymbolSpanKind;
  readonly rawKind?: string | undefined;
  readonly startLine: number;
  readonly endLine: number;
  readonly column: number;
  readonly depth: number;
  readonly context: string;
}

export type SupportedSymbolLanguage = "typescript" | "rust" | "go" | "python" | "c-family";

export type ResolveSymbolTargetResult =
  | { readonly status: "found"; readonly span: SymbolSpan }
  | { readonly status: "not_found"; readonly suggestions: ReadonlyArray<SymbolSpan> };

const MAX_CONTEXT_CHARS = 240;

const EXTENSION_LANGUAGE: Readonly<Record<string, SupportedSymbolLanguage>> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "typescript",
  ".jsx": "typescript",
  ".mjs": "typescript",
  ".cjs": "typescript",
  ".rs": "rust",
  ".go": "go",
  ".py": "python",
  ".c": "c-family",
  ".h": "c-family",
  ".cc": "c-family",
  ".cpp": "c-family",
  ".cxx": "c-family",
  ".hpp": "c-family",
  ".java": "c-family",
  ".cs": "c-family",
};

const TS_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "function",
  "new",
  "typeof",
  "do",
  "else",
  "with",
  "yield",
  "await",
  "case",
  "default",
  "delete",
  "in",
  "of",
  "instanceof",
  "void",
  "throw",
  "try",
  "finally",
  "break",
  "continue",
  "class",
  "interface",
  "type",
  "enum",
  "const",
  "let",
  "var",
]);

const C_CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "foreach",
  "while",
  "switch",
  "catch",
  "else",
  "do",
  "return",
  "throw",
  "case",
  "default",
  "sizeof",
  "typeof",
  "decltype",
  "alignof",
  "static_assert",
  "synchronized",
  "using",
  "lock",
  "fixed",
  "checked",
  "unchecked",
  "new",
  "delete",
  "goto",
  "typedef",
  "namespace",
  "class",
  "struct",
  "interface",
  "enum",
  "union",
]);

const TS_REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

const isIdentChar = (ch: string | undefined): boolean =>
  ch !== undefined && /[A-Za-z0-9_$]/.test(ch);

const clipContext = (line: string): string => {
  const clean = stripTrailingCr(line);
  if (clean.length <= MAX_CONTEXT_CHARS) return clean;
  let end = MAX_CONTEXT_CHARS - 1;
  if (end > 0) {
    const code = clean.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return `${clean.slice(0, end)}…`;
};

const normalizeSourceLines = (source: string | ReadonlyArray<string>): string[] =>
  typeof source === "string" ? splitSourceLines(source) : source.map(stripTrailingCr);

export const detectSymbolLanguage = (filePath: string): SupportedSymbolLanguage | undefined => {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return EXTENSION_LANGUAGE[base.slice(dot).toLowerCase()];
};

interface StrippedSource {
  readonly codeLines: ReadonlyArray<string>;
  readonly lineStartsInMultilineString: ReadonlyArray<boolean>;
}

const canStartTsRegex = (chars: ReadonlyArray<string>, index: number): boolean => {
  let prev = index - 1;
  while (prev >= 0 && (chars[prev] === " " || chars[prev] === "\t")) prev -= 1;
  if (prev < 0 || chars[prev] === "\n") return true;
  const ch = chars[prev]!;
  if ("([{:;,=!&|^~+-*%<>?".includes(ch)) return true;
  if (isIdentChar(ch)) {
    let start = prev;
    while (start > 0 && isIdentChar(chars[start - 1])) start -= 1;
    const word = chars.slice(start, prev + 1).join("");
    return TS_REGEX_PREV_KEYWORDS.has(word);
  }
  return false;
};

const stripPython = (source: string, lineCount: number): StrippedSource => {
  const chars = source.split("");
  const length = chars.length;
  const lineStartsInMultilineString = new Array<boolean>(lineCount).fill(false);
  let index = 0;
  let lineIndex = 0;

  const blank = (from: number, to: number, markMultiline: boolean): void => {
    for (let i = from; i < to && i < length; i += 1) {
      if (chars[i] === "\n") {
        lineIndex += 1;
        if (markMultiline && lineIndex < lineCount) {
          lineStartsInMultilineString[lineIndex] = true;
        }
      } else {
        chars[i] = " ";
      }
    }
  };

  while (index < length) {
    const ch = chars[index]!;
    if (ch === "\n") {
      lineIndex += 1;
      index += 1;
      continue;
    }
    if (ch === "#") {
      let end = index;
      while (end < length && chars[end] !== "\n") end += 1;
      blank(index, end, false);
      index = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const isTriple = chars[index + 1] === ch && chars[index + 2] === ch;
      if (isTriple) {
        let end = index + 3;
        while (end < length) {
          if (chars[end] === "\\") {
            end += 2;
            continue;
          }
          if (chars[end] === ch && chars[end + 1] === ch && chars[end + 2] === ch) {
            end += 3;
            break;
          }
          end += 1;
        }
        blank(index, end, true);
        index = end;
        continue;
      }
      let end = index + 1;
      while (end < length) {
        if (chars[end] === "\\") {
          end += 2;
          continue;
        }
        if (chars[end] === ch || chars[end] === "\n") break;
        end += 1;
      }
      const closed = chars[end] === ch;
      blank(index + 1, end, false);
      index = closed ? end + 1 : end;
      continue;
    }
    index += 1;
  }

  return {
    codeLines: chars.join("").split("\n"),
    lineStartsInMultilineString,
  };
};

const stripBraceNonCode = (
  language: Exclude<SupportedSymbolLanguage, "python">,
  source: string,
): ReadonlyArray<string> => {
  const chars = source.split("");
  const length = chars.length;

  const blank = (from: number, to: number): void => {
    for (let i = from; i < to && i < length; i += 1) {
      if (chars[i] !== "\n") chars[i] = " ";
    }
  };

  const scanTsTemplate = (start: number): number => {
    let i = start + 1;
    while (i < length) {
      const c = chars[i]!;
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "`") {
        blank(start + 1, i);
        return i + 1;
      }
      if (c === "$" && chars[i + 1] === "{") {
        let exprDepth = 1;
        let j = i + 2;
        while (j < length && exprDepth > 0) {
          const ec = chars[j]!;
          const en = chars[j + 1];
          if (ec === "/" && en === "/") {
            while (j < length && chars[j] !== "\n") j += 1;
            continue;
          }
          if (ec === "/" && en === "*") {
            j += 2;
            while (j < length && !(chars[j] === "*" && chars[j + 1] === "/")) j += 1;
            j = Math.min(length, j + 2);
            continue;
          }
          if (ec === '"' || ec === "'") {
            j += 1;
            while (j < length && chars[j] !== ec && chars[j] !== "\n") {
              j += chars[j] === "\\" ? 2 : 1;
            }
            j = Math.min(length, j + 1);
            continue;
          }
          if (ec === "`") {
            j = scanTsTemplate(j);
            continue;
          }
          if (ec === "{") exprDepth += 1;
          else if (ec === "}") exprDepth -= 1;
          j += 1;
        }
        i = j;
        continue;
      }
      i += 1;
    }
    blank(start + 1, length);
    return length;
  };

  let index = 0;
  while (index < length) {
    const ch = chars[index]!;
    const next = chars[index + 1];

    if (ch === "/" && next === "/") {
      let end = index;
      while (end < length && chars[end] !== "\n") end += 1;
      blank(index, end);
      index = end;
      continue;
    }

    if (ch === "/" && next === "*") {
      let depth = 1;
      let end = index + 2;
      while (end < length && depth > 0) {
        if (language === "rust" && chars[end] === "/" && chars[end + 1] === "*") {
          depth += 1;
          end += 2;
        } else if (chars[end] === "*" && chars[end + 1] === "/") {
          depth -= 1;
          end += 2;
        } else {
          end += 1;
        }
      }
      blank(index, end);
      index = end;
      continue;
    }

    if (language === "typescript" && ch === "/" && canStartTsRegex(chars, index)) {
      let end = index + 1;
      let inClass = false;
      let closed = false;
      while (end < length && chars[end] !== "\n") {
        const rc = chars[end]!;
        if (rc === "\\") {
          end += 2;
          continue;
        }
        if (rc === "[") {
          inClass = true;
        } else if (rc === "]") {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          end += 1;
          while (end < length && /[a-z]/i.test(chars[end]!)) end += 1;
          closed = true;
          break;
        }
        end += 1;
      }
      if (closed) {
        blank(index, end);
        index = end;
        continue;
      }
    }

    if (
      language === "rust" &&
      (ch === "r" || ch === "b" || ch === "c") &&
      !isIdentChar(chars[index - 1])
    ) {
      const rawMatch = /^(?:[bc]?r)(#*)"/.exec(source.slice(index, index + 16));
      if (rawMatch !== null) {
        const terminator = `"${"#".repeat(rawMatch[1]!.length)}`;
        const closeIndex = source.indexOf(terminator, index + rawMatch[0].length);
        const end = closeIndex === -1 ? length : closeIndex + terminator.length;
        blank(index, end);
        index = end;
        continue;
      }
    }

    if (language === "c-family") {
      if (ch === "@" && next === '"') {
        let end = index + 2;
        while (end < length) {
          if (chars[end] === '"') {
            if (chars[end + 1] === '"') {
              end += 2;
              continue;
            }
            end += 1;
            break;
          }
          end += 1;
        }
        blank(index, end);
        index = end;
        continue;
      }
      if (ch === "R" && next === '"' && !isIdentChar(chars[index - 1])) {
        const rawMatch = /^R"([^()\\\s]{0,16})\(/.exec(source.slice(index, index + 24));
        if (rawMatch !== null) {
          const terminator = `)${rawMatch[1]!}"`;
          const closeIndex = source.indexOf(terminator, index + rawMatch[0].length);
          const end = closeIndex === -1 ? length : closeIndex + terminator.length;
          blank(index, end);
          index = end;
          continue;
        }
      }
      if (ch === '"' && next === '"' && chars[index + 2] === '"') {
        let end = index + 3;
        while (end < length) {
          if (chars[end] === "\\") {
            end += 2;
            continue;
          }
          if (chars[end] === '"' && chars[end + 1] === '"' && chars[end + 2] === '"') {
            end += 3;
            break;
          }
          end += 1;
        }
        blank(index, end);
        index = end;
        continue;
      }
    }

    if (ch === '"' || ch === "'") {
      if (
        language === "rust" &&
        ch === "'" &&
        !(
          (chars[index + 1] !== "\\" && chars[index + 2] === "'") ||
          (chars[index + 1] === "\\" &&
            /^'\\(?:x[0-9a-fA-F]{2}|u\{[^}]*\}|.)'/.test(source.slice(index, index + 16)))
        )
      ) {
        index += 1;
        continue;
      }
      let end = index + 1;
      const allowMultiline = language === "rust" && ch === '"';
      while (end < length) {
        if (chars[end] === "\\") {
          end += 2;
          continue;
        }
        if (chars[end] === ch || (!allowMultiline && chars[end] === "\n")) break;
        end += 1;
      }
      const closed = chars[end] === ch;
      blank(index + 1, end);
      index = closed ? end + 1 : end;
      continue;
    }

    if (ch === "`") {
      if (language === "typescript") {
        index = scanTsTemplate(index);
        continue;
      }
      if (language === "go") {
        let end = index + 1;
        while (end < length && chars[end] !== "`") end += 1;
        const closed = chars[end] === "`";
        blank(index + 1, end);
        index = closed ? end + 1 : end;
        continue;
      }
    }

    index += 1;
  }

  return chars.join("").split("\n");
};

const findNextNonBlankLine = (
  codeLines: ReadonlyArray<string>,
  fromLineIndex: number,
): string | undefined => {
  for (let i = fromLineIndex; i < codeLines.length; i += 1) {
    const trimmed = codeLines[i]!.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
};

const findNextNonWhitespaceChar = (
  codeLines: ReadonlyArray<string>,
  startLine: number,
  startCol: number,
): string | undefined => {
  for (let line = startLine; line < codeLines.length; line += 1) {
    const text = codeLines[line]!;
    for (let col = line === startLine ? startCol : 0; col < text.length; col += 1) {
      const ch = text[col]!;
      if (ch !== " " && ch !== "\t") return ch;
    }
  }
  return undefined;
};

const findMatchingCloseBrace = (
  codeLines: ReadonlyArray<string>,
  openLine: number,
  openCol: number,
): { readonly line: number; readonly col: number } | undefined => {
  let depth = 0;
  for (let line = openLine; line < codeLines.length; line += 1) {
    const text = codeLines[line]!;
    for (let col = line === openLine ? openCol : 0; col < text.length; col += 1) {
      const ch = text[col]!;
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return { line, col };
      }
    }
  }
  return undefined;
};

interface BlockEndOptions {
  readonly language: Exclude<SupportedSymbolLanguage, "python">;
  readonly expectsParenSig: boolean;
  readonly allowSemicolon: boolean;
  readonly allowAsi: boolean;
}

interface BlockEndResult {
  readonly endLine: number;
  readonly hasBody: boolean;
}

const findBlockDeclEndLine = (
  codeLines: ReadonlyArray<string>,
  startLineIndex: number,
  startCol: number,
  options: BlockEndOptions,
): BlockEndResult => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let braceDepth = 0;
  let seenParen = !options.expectsParenSig;
  let inBody = false;
  let sawColonAfterSig = false;
  let lastNonBlank = startLineIndex + 1;

  for (let lineIdx = startLineIndex; lineIdx < codeLines.length; lineIdx += 1) {
    const text = codeLines[lineIdx]!;
    if (text.trim().length > 0) lastNonBlank = lineIdx + 1;
    let col = lineIdx === startLineIndex ? startCol : 0;

    while (col < text.length) {
      const ch = text[col]!;
      const prev = col > 0 ? text[col - 1] : undefined;
      const next = text[col + 1];

      if (inBody) {
        if (ch === "{") {
          braceDepth += 1;
        } else if (ch === "}") {
          braceDepth -= 1;
          if (braceDepth === 0) {
            return { endLine: lineIdx + 1, hasBody: true };
          }
        }
        col += 1;
        continue;
      }

      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        if (parenDepth > 0) {
          parenDepth -= 1;
          if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
            seenParen = true;
          }
        }
      } else if (ch === "[") {
        bracketDepth += 1;
      } else if (ch === "]") {
        if (bracketDepth > 0) bracketDepth -= 1;
      } else if (
        ch === "<" &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        next !== "=" &&
        next !== "<"
      ) {
        angleDepth += 1;
      } else if (
        ch === ">" &&
        angleDepth > 0 &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        prev !== "=" &&
        prev !== "-"
      ) {
        angleDepth -= 1;
      } else if (
        ch === ":" &&
        options.language === "typescript" &&
        seenParen &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        angleDepth === 0
      ) {
        sawColonAfterSig = true;
      } else if (ch === "{") {
        if (parenDepth === 0 && bracketDepth === 0 && angleDepth === 0 && seenParen) {
          if (options.language === "typescript" && sawColonAfterSig) {
            const close = findMatchingCloseBrace(codeLines, lineIdx, col);
            if (close !== undefined) {
              const afterClose = findNextNonWhitespaceChar(codeLines, close.line, close.col + 1);
              if (afterClose === "{" || afterClose === "=") {
                lineIdx = close.line;
                col = close.col + 1;
                if (codeLines[lineIdx]!.trim().length > 0) lastNonBlank = lineIdx + 1;
                continue;
              }
            }
          }
          inBody = true;
          braceDepth = 1;
        } else {
          braceDepth += 1;
        }
      } else if (ch === "}") {
        if (braceDepth > 0) {
          braceDepth -= 1;
        } else {
          return {
            endLine: lineIdx > startLineIndex ? lastNonBlank : startLineIndex + 1,
            hasBody: false,
          };
        }
      } else if (
        ch === ";" &&
        options.allowSemicolon &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        angleDepth === 0
      ) {
        return { endLine: lineIdx + 1, hasBody: false };
      }

      col += 1;
    }

    if (
      !inBody &&
      options.allowAsi &&
      seenParen &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      angleDepth === 0
    ) {
      const nextLine = findNextNonBlankLine(codeLines, lineIdx + 1);
      if (
        nextLine === undefined ||
        !/^(?:\{|where\b|extends\b|implements\b|throws\b|:|->|=>|\||&|\()/.test(nextLine)
      ) {
        return { endLine: lineIdx + 1, hasBody: false };
      }
    }
  }

  return { endLine: codeLines.length, hasBody: inBody };
};

const ENDS_WITH_CONTINUATION = /(?:=>|=|:|,|\||&|\+|-|\*|\/|\?|\.|extends|return)\s*$/;
const STARTS_WITH_CONTINUATION = /^(?:\|\||&&|\?\?|\||&|\?|:|\.|=>|extends\b)/;

const findExprDeclEndLine = (
  codeLines: ReadonlyArray<string>,
  startLineIndex: number,
  startCol: number,
): number => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let lastNonBlank = startLineIndex + 1;

  for (let lineIdx = startLineIndex; lineIdx < codeLines.length; lineIdx += 1) {
    const text = codeLines[lineIdx]!;
    const trimmed = text.trim();
    if (trimmed.length > 0) lastNonBlank = lineIdx + 1;

    for (let col = lineIdx === startLineIndex ? startCol : 0; col < text.length; col += 1) {
      const ch = text[col]!;
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") {
        if (parenDepth > 0) parenDepth -= 1;
      } else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") {
        if (bracketDepth > 0) bracketDepth -= 1;
      } else if (ch === "{") braceDepth += 1;
      else if (ch === "}") {
        if (braceDepth > 0) {
          braceDepth -= 1;
        } else {
          return lineIdx > startLineIndex ? lastNonBlank : startLineIndex + 1;
        }
      } else if (ch === ";" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        return lineIdx + 1;
      }
    }

    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (!ENDS_WITH_CONTINUATION.test(trimmed)) {
        const nextLine = findNextNonBlankLine(codeLines, lineIdx + 1);
        if (nextLine === undefined || !STARTS_WITH_CONTINUATION.test(nextLine)) {
          return lineIdx + 1;
        }
      }
    }
  }

  return lastNonBlank;
};

interface BraceScope {
  readonly name: string;
  readonly qualifiedName: string;
  readonly kind: SymbolSpanKind;
  readonly bodyBraceDepth: number;
  readonly endLine: number;
}

const isContainerScopeKind = (kind: SymbolSpanKind): boolean =>
  kind === "class" ||
  kind === "interface" ||
  kind === "trait" ||
  kind === "impl" ||
  kind === "mod" ||
  kind === "struct";

const extractRustImplTarget = (
  code: string,
): { readonly name: string; readonly col: number } | undefined => {
  const implMatch = /\bimpl\b/.exec(code);
  if (implMatch === null) return undefined;
  let i = implMatch.index + implMatch[0].length;
  // Skip optional generic parameter list <...> after impl
  while (i < code.length && /\s/.test(code[i]!)) i += 1;
  if (code[i] === "<") {
    let depth = 0;
    while (i < code.length) {
      if (code[i] === "<") depth += 1;
      else if (code[i] === ">") {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
      i += 1;
    }
  }
  const rest = code.slice(i);
  const forIdx = rest.search(/\bfor\b/);
  const targetSlice = forIdx >= 0 ? rest.slice(forIdx + 3) : rest;
  const targetBaseOffset = i + (forIdx >= 0 ? forIdx + 3 : 0);
  const pathMatch =
    /^\s*(?:&(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?(?:mut\s+)?)?([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)/.exec(
      targetSlice,
    );
  if (pathMatch === null) return undefined;
  const fullPath = pathMatch[1]!;
  const lastSep = fullPath.lastIndexOf("::");
  const name = lastSep >= 0 ? fullPath.slice(lastSep + 2) : fullPath;
  const col = targetBaseOffset + pathMatch[0].lastIndexOf(name) + 1;
  return { name, col };
};

const parseGoReceiverMethod = (
  codeLines: ReadonlyArray<string>,
  startLineIndex: number,
  funcStartCol: number,
):
  | {
      readonly receiverType: string;
      readonly methodName: string;
      readonly column: number;
      readonly afterNameLine: number;
      readonly afterNameCol: number;
    }
  | undefined => {
  let lineIdx = startLineIndex;
  let col = funcStartCol;
  const openParen = codeLines[lineIdx]!.indexOf("(", col);
  if (openParen < 0) return undefined;
  col = openParen + 1;
  let depth = 1;
  const parts: string[] = [];

  while (lineIdx < codeLines.length && depth > 0) {
    const text = codeLines[lineIdx]!;
    while (col < text.length && depth > 0) {
      const ch = text[col]!;
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      if (depth > 0) parts.push(ch);
      col += 1;
    }
    if (depth > 0) {
      parts.push(" ");
      lineIdx += 1;
      col = 0;
    }
  }
  if (depth !== 0) return undefined;

  // Strip generic type arguments like Server[T, U] from receiver text
  const receiverRaw = parts.join("").replace(/\[[^\]]*\]/g, " ");
  const receiverTokens = receiverRaw.match(/[A-Za-z_][A-Za-z0-9_]*/g);
  const receiverType = receiverTokens?.at(-1);
  if (receiverType === undefined) return undefined;

  // Find method name immediately following receiver ')'
  for (let l = lineIdx; l < codeLines.length; l += 1) {
    const slice = l === lineIdx ? codeLines[l]!.slice(col) : codeLines[l]!;
    const nameMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(slice);
    if (nameMatch !== null) {
      const methodName = nameMatch[1]!;
      const offsetInSlice = nameMatch[0].indexOf(methodName);
      const absCol = (l === lineIdx ? col : 0) + offsetInSlice;
      return {
        receiverType,
        methodName,
        column: absCol + 1,
        afterNameLine: l,
        afterNameCol: absCol + methodName.length,
      };
    }
    if (slice.trim().length > 0) return undefined;
  }
  return undefined;
};

const scanBraceLanguage = (
  language: Exclude<SupportedSymbolLanguage, "python">,
  codeLines: ReadonlyArray<string>,
  sourceLines: ReadonlyArray<string>,
): SymbolSpan[] => {
  const spans: SymbolSpan[] = [];
  const scopeStack: BraceScope[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  const pushSpan = (
    name: string,
    kind: SymbolSpanKind,
    rawKind: string | undefined,
    startLine: number,
    endLine: number,
    column: number,
    pushScope: boolean,
    explicitQualifier?: string,
  ): void => {
    const parent = scopeStack.at(-1);
    let qualifiedName: string | undefined;
    if (explicitQualifier !== undefined) {
      qualifiedName =
        parent !== undefined
          ? `${parent.qualifiedName}.${explicitQualifier}.${name}`
          : `${explicitQualifier}.${name}`;
    } else if (parent !== undefined) {
      qualifiedName = `${parent.qualifiedName}.${name}`;
    }
    const depth = scopeStack.length;
    const span: SymbolSpan = {
      name,
      ...(qualifiedName === undefined ? {} : { qualifiedName }),
      kind,
      ...(rawKind === undefined ? {} : { rawKind }),
      startLine,
      endLine,
      column,
      depth,
      context: clipContext(sourceLines[startLine - 1]!),
    };
    spans.push(span);
    if (pushScope) {
      scopeStack.push({
        name,
        qualifiedName: qualifiedName ?? name,
        kind,
        bodyBraceDepth: braceDepth + 1,
        endLine,
      });
    }
  };

  for (let lineIdx = 0; lineIdx < codeLines.length; lineIdx += 1) {
    const lineNumber = lineIdx + 1;
    while (scopeStack.length > 0 && scopeStack.at(-1)!.endLine < lineNumber) {
      scopeStack.pop();
    }

    const code = codeLines[lineIdx]!;
    const trimmed = code.trim();
    const activeScope = scopeStack.at(-1);
    const insideScopeBody =
      activeScope === undefined ? braceDepth === 0 : braceDepth === activeScope.bodyBraceDepth;

    if (trimmed.length > 0 && parenDepth === 0 && bracketDepth === 0) {
      if (language === "typescript") {
        scanTypeScriptLine(
          code,
          codeLines,
          lineIdx,
          activeScope,
          insideScopeBody,
          braceDepth,
          pushSpan,
        );
      } else if (language === "rust") {
        scanRustLine(code, codeLines, lineIdx, activeScope, insideScopeBody, braceDepth, pushSpan);
      } else if (language === "go") {
        scanGoLine(code, codeLines, lineIdx, braceDepth, pushSpan);
      } else if (language === "c-family") {
        scanCFamilyLine(
          code,
          codeLines,
          lineIdx,
          activeScope,
          insideScopeBody,
          braceDepth,
          pushSpan,
        );
      }
    }

    for (let col = 0; col < code.length; col += 1) {
      const ch = code[col]!;
      if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    }
  }

  return spans;
};

type PushSpanFn = (
  name: string,
  kind: SymbolSpanKind,
  rawKind: string | undefined,
  startLine: number,
  endLine: number,
  column: number,
  pushScope: boolean,
  explicitQualifier?: string,
) => void;

const scanTypeScriptLine = (
  code: string,
  codeLines: ReadonlyArray<string>,
  lineIdx: number,
  activeScope: BraceScope | undefined,
  insideScopeBody: boolean,
  braceDepth: number,
  pushSpan: PushSpanFn,
): void => {
  const lineNumber = lineIdx + 1;
  const inTypeContainer =
    activeScope !== undefined &&
    insideScopeBody &&
    (activeScope.kind === "class" || activeScope.kind === "interface");
  const atModuleOrNamespace =
    braceDepth === 0 ||
    (activeScope !== undefined && insideScopeBody && activeScope.kind === "mod");

  // 1. function / async function / function*
  const fnMatch =
    /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
      code,
    );
  if (fnMatch !== null) {
    const name = fnMatch[1]!;
    const col = fnMatch[0].lastIndexOf(name) + 1;
    const { endLine, hasBody } = findBlockDeclEndLine(codeLines, lineIdx, fnMatch[0].length, {
      language: "typescript",
      expectsParenSig: true,
      allowSemicolon: true,
      allowAsi: false,
    });
    pushSpan(name, "fn", "function", lineNumber, endLine, col, hasBody);
    return;
  }

  // 2. class
  const classMatch =
    /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
      code,
    );
  if (classMatch !== null) {
    const name = classMatch[1]!;
    const col = classMatch[0].lastIndexOf(name) + 1;
    const { endLine, hasBody } = findBlockDeclEndLine(codeLines, lineIdx, classMatch[0].length, {
      language: "typescript",
      expectsParenSig: false,
      allowSemicolon: true,
      allowAsi: false,
    });
    pushSpan(name, "class", "class", lineNumber, endLine, col, hasBody);
    return;
  }

  // 3. interface
  const ifaceMatch = /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
    code,
  );
  if (ifaceMatch !== null) {
    const name = ifaceMatch[1]!;
    const col = ifaceMatch[0].lastIndexOf(name) + 1;
    const { endLine, hasBody } = findBlockDeclEndLine(codeLines, lineIdx, ifaceMatch[0].length, {
      language: "typescript",
      expectsParenSig: false,
      allowSemicolon: true,
      allowAsi: false,
    });
    pushSpan(name, "interface", "interface", lineNumber, endLine, col, hasBody);
    return;
  }

  // 4. type alias
  const typeMatch =
    /^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*=/.exec(
      code,
    );
  if (typeMatch !== null) {
    const name = typeMatch[1]!;
    const col = typeMatch[0].indexOf(name) + 1;
    const endLine = findExprDeclEndLine(codeLines, lineIdx, typeMatch[0].length);
    pushSpan(name, "type", "type", lineNumber, endLine, col, false);
    return;
  }

  // 5. enum
  const enumMatch =
    /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(code);
  if (enumMatch !== null) {
    const name = enumMatch[1]!;
    const col = enumMatch[0].lastIndexOf(name) + 1;
    const { endLine } = findBlockDeclEndLine(codeLines, lineIdx, enumMatch[0].length, {
      language: "typescript",
      expectsParenSig: false,
      allowSemicolon: true,
      allowAsi: false,
    });
    pushSpan(name, "enum", "enum", lineNumber, endLine, col, false);
    return;
  }

  // 6. namespace / module
  const nsMatch =
    /^\s*(?:export\s+)?(?:declare\s+)?(namespace|module)\s+([A-Za-z_$][A-Za-z0-9_$.]*)/.exec(code);
  if (nsMatch !== null) {
    const rawKind = nsMatch[1]!;
    const name = nsMatch[2]!;
    const col = nsMatch[0].lastIndexOf(name) + 1;
    const { endLine, hasBody } = findBlockDeclEndLine(codeLines, lineIdx, nsMatch[0].length, {
      language: "typescript",
      expectsParenSig: false,
      allowSemicolon: true,
      allowAsi: false,
    });
    pushSpan(name, "mod", rawKind, lineNumber, endLine, col, hasBody);
    return;
  }

  // 7. Module-level / namespace-level const/let/var
  if (atModuleOrNamespace) {
    const varMatch =
      /^\s*(?:export\s+)?(?:declare\s+)?(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(code);
    if (varMatch !== null) {
      const rawKind = varMatch[1]!;
      const name = varMatch[2]!;
      const col = varMatch[0].lastIndexOf(name) + 1;
      const endLine = findExprDeclEndLine(codeLines, lineIdx, varMatch[0].length);
      pushSpan(name, "const", rawKind, lineNumber, endLine, col, false);
      return;
    }
  }

  // 8. Class / interface methods and arrow-function properties
  if (inTypeContainer) {
    const methodMatch =
      /^\s*(?:(?:public|private|protected|static|abstract|async|readonly|override|declare|get|set)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\??\s*\(/.exec(
        code,
      );
    if (methodMatch !== null) {
      const name = methodMatch[1]!;
      if (!TS_KEYWORDS.has(name)) {
        const col = methodMatch[0].indexOf(name) + 1;
        const { endLine, hasBody } = findBlockDeclEndLine(
          codeLines,
          lineIdx,
          methodMatch[0].length - 1,
          {
            language: "typescript",
            expectsParenSig: true,
            allowSemicolon: true,
            allowAsi: activeScope.kind === "interface",
          },
        );
        pushSpan(name, "method", "method", lineNumber, endLine, col, hasBody);
        return;
      }
    }

    const arrowPropMatch =
      /^\s*(?:(?:public|private|protected|static|abstract|readonly|override|declare)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:<[^>]*>\s*)?\(/.exec(
        code,
      );
    if (arrowPropMatch !== null) {
      const name = arrowPropMatch[1]!;
      if (!TS_KEYWORDS.has(name)) {
        const col = arrowPropMatch[0].indexOf(name) + 1;
        const endLine = findExprDeclEndLine(codeLines, lineIdx, arrowPropMatch[0].length - 1);
        const hasBody =
          code.includes("{") || codeLines.slice(lineIdx, endLine).some((l) => l.includes("{"));
        pushSpan(name, "method", "method", lineNumber, endLine, col, hasBody);
      }
    }
  }
};

const scanRustLine = (
  code: string,
  codeLines: ReadonlyArray<string>,
  lineIdx: number,
  activeScope: BraceScope | undefined,
  insideScopeBody: boolean,
  braceDepth: number,
  pushSpan: PushSpanFn,
): void => {
  const lineNumber = lineIdx + 1;
  const inImplOrTrait =
    activeScope !== undefined &&
    insideScopeBody &&
    (activeScope.kind === "impl" || activeScope.kind === "trait");
  const atContainer =
    braceDepth === 0 ||
    (activeScope !== undefined && insideScopeBody && isContainerScopeKind(activeScope.kind));

  const fnMatch =
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
      code,
    );
  if (fnMatch !== null) {
    const name = fnMatch[1]!;
    const col = fnMatch[0].lastIndexOf(name) + 1;
    const { endLine, hasBody } = findBlockDeclEndLine(codeLines, lineIdx, fnMatch[0].length, {
      language: "rust",
      expectsParenSig: true,
      allowSemicolon: true,
      allowAsi: false,
    });
    pushSpan(name, inImplOrTrait ? "method" : "fn", "fn", lineNumber, endLine, col, hasBody);
    return;
  }

  if (!atContainer) return;

  const implTarget = /^\s*(?:unsafe\s+)?impl\b/.test(code)
    ? extractRustImplTarget(code)
    : undefined;
  if (implTarget !== undefined) {
    const { endLine, hasBody } = findBlockDeclEndLine(codeLines, lineIdx, implTarget.col - 1, {
      language: "rust",
      expectsParenSig: false,
      allowSemicolon: true,
      allowAsi: false,
    });
    pushSpan(implTarget.name, "impl", "impl", lineNumber, endLine, implTarget.col, hasBody);
    return;
  }

  const blockItemMatch =
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(struct|enum|union|trait|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
      code,
    );
  if (blockItemMatch !== null) {
    const rawKind = blockItemMatch[1]!;
    const name = blockItemMatch[2]!;
    const col = blockItemMatch[0].lastIndexOf(name) + 1;
    const kind: SymbolSpanKind =
      rawKind === "union" ? "struct" : (rawKind as "struct" | "enum" | "trait" | "mod");
    const { endLine, hasBody } = findBlockDeclEndLine(
      codeLines,
      lineIdx,
      blockItemMatch[0].length,
      { language: "rust", expectsParenSig: false, allowSemicolon: true, allowAsi: false },
    );
    const shouldPush = hasBody && (kind === "trait" || kind === "mod");
    pushSpan(name, kind, rawKind, lineNumber, endLine, col, shouldPush);
    return;
  }

  const typeMatch = /^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(code);
  if (typeMatch !== null) {
    const name = typeMatch[1]!;
    const col = typeMatch[0].lastIndexOf(name) + 1;
    const endLine = findExprDeclEndLine(codeLines, lineIdx, typeMatch[0].length);
    pushSpan(name, "type", "type", lineNumber, endLine, col, false);
    return;
  }

  const constMatch =
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(const|static)(?:\s+mut)?\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(code);
  if (constMatch !== null) {
    const rawKind = constMatch[1]!;
    const name = constMatch[2]!;
    const col = constMatch[0].lastIndexOf(name) + 1;
    const endLine = findExprDeclEndLine(codeLines, lineIdx, constMatch[0].length);
    pushSpan(name, "const", rawKind, lineNumber, endLine, col, false);
    return;
  }

  const macroMatch = /^\s*macro_rules!\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(code);
  if (macroMatch !== null) {
    const name = macroMatch[1]!;
    const col = macroMatch[0].lastIndexOf(name) + 1;
    const { endLine } = findBlockDeclEndLine(codeLines, lineIdx, macroMatch[0].length, {
      language: "rust",
      expectsParenSig: false,
      allowSemicolon: true,
      allowAsi: false,
    });
    pushSpan(name, "fn", "macro_rules!", lineNumber, endLine, col, false);
  }
};

const scanGoLine = (
  code: string,
  codeLines: ReadonlyArray<string>,
  lineIdx: number,
  braceDepth: number,
  pushSpan: PushSpanFn,
): void => {
  if (braceDepth !== 0) return;
  const lineNumber = lineIdx + 1;

  // Receiver method: func (r *Type) Name(...)
  const recvMatch = /^\s*func\s*\(/.exec(code);
  if (recvMatch !== null) {
    const parsed = parseGoReceiverMethod(codeLines, lineIdx, recvMatch.index);
    if (parsed !== undefined) {
      const { endLine } = findBlockDeclEndLine(
        codeLines,
        parsed.afterNameLine,
        parsed.afterNameCol,
        { language: "go", expectsParenSig: true, allowSemicolon: false, allowAsi: true },
      );
      pushSpan(
        parsed.methodName,
        "method",
        "func",
        lineNumber,
        endLine,
        parsed.column,
        false,
        parsed.receiverType,
      );
    }
    return;
  }

  // Regular func Name(...)
  const fnMatch = /^\s*func\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(code);
  if (fnMatch !== null) {
    const name = fnMatch[1]!;
    const col = fnMatch[0].lastIndexOf(name) + 1;
    const { endLine } = findBlockDeclEndLine(codeLines, lineIdx, fnMatch[0].length, {
      language: "go",
      expectsParenSig: true,
      allowSemicolon: false,
      allowAsi: true,
    });
    pushSpan(name, "fn", "func", lineNumber, endLine, col, false);
    return;
  }

  // type Name struct / interface / alias
  const typeMatch =
    /^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)?(struct|interface)?\b/.exec(code);
  if (typeMatch !== null) {
    const name = typeMatch[1]!;
    const subtype = typeMatch[2];
    const col = typeMatch[0].indexOf(name) + 1;
    if (subtype === "struct" || subtype === "interface") {
      const { endLine } = findBlockDeclEndLine(codeLines, lineIdx, typeMatch[0].length, {
        language: "go",
        expectsParenSig: false,
        allowSemicolon: false,
        allowAsi: true,
      });
      pushSpan(name, subtype, subtype, lineNumber, endLine, col, false);
    } else {
      const endLine = findExprDeclEndLine(codeLines, lineIdx, typeMatch[0].length);
      pushSpan(name, "type", "type", lineNumber, endLine, col, false);
    }
    return;
  }

  // Single-item const/var
  const constMatch = /^\s*(const|var)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(code);
  if (constMatch !== null) {
    const rawKind = constMatch[1]!;
    const name = constMatch[2]!;
    const col = constMatch[0].lastIndexOf(name) + 1;
    const endLine = findExprDeclEndLine(codeLines, lineIdx, constMatch[0].length);
    pushSpan(name, "const", rawKind, lineNumber, endLine, col, false);
  }
};

const scanCFamilyLine = (
  code: string,
  codeLines: ReadonlyArray<string>,
  lineIdx: number,
  activeScope: BraceScope | undefined,
  insideScopeBody: boolean,
  braceDepth: number,
  pushSpan: PushSpanFn,
): void => {
  const atContainer =
    braceDepth === 0 ||
    (activeScope !== undefined && insideScopeBody && isContainerScopeKind(activeScope.kind));
  if (!atContainer) return;

  const lineNumber = lineIdx + 1;

  // namespace Name
  const nsMatch = /^\s*namespace\s+([A-Za-z_][A-Za-z0-9_.:]*)/.exec(code);
  if (nsMatch !== null) {
    const name = nsMatch[1]!;
    const col = nsMatch[0].lastIndexOf(name) + 1;
    const { endLine, hasBody } = findBlockDeclEndLine(codeLines, lineIdx, nsMatch[0].length, {
      language: "c-family",
      expectsParenSig: false,
      allowSemicolon: true,
      allowAsi: false,
    });
    pushSpan(name, "mod", "namespace", lineNumber, endLine, col, hasBody);
    return;
  }

  // class / struct / interface / enum
  const typeDeclMatch =
    /^\s*(?:(?:public|private|protected|internal|abstract|sealed|static|final|partial|record)\s+)*(class|struct|interface|enum(?:\s+(?:class|struct))?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*([:{;<]|extends\b|implements\b|final\b|$)/.exec(
      code,
    );
  if (typeDeclMatch !== null) {
    const rawKind = typeDeclMatch[1]!;
    const name = typeDeclMatch[2]!;
    const col = typeDeclMatch[0].indexOf(name) + 1;
    const kind: SymbolSpanKind = rawKind.startsWith("enum")
      ? "enum"
      : (rawKind as "class" | "struct" | "interface");
    const { endLine, hasBody } = findBlockDeclEndLine(codeLines, lineIdx, col - 1 + name.length, {
      language: "c-family",
      expectsParenSig: false,
      allowSemicolon: true,
      allowAsi: false,
    });
    const shouldPush = hasBody && kind !== "enum";
    pushSpan(name, kind, rawKind, lineNumber, endLine, col, shouldPush);
    return;
  }

  // Function / method definition (must have a `{` body, or `;` inside an interface)
  const fnMatch =
    /^\s*(?:(?:public|private|protected|internal|static|virtual|inline|constexpr|consteval|explicit|extern|async|override|sealed|abstract|final|synchronized|native|default|friend)\s+)*(?:(?:[A-Za-z_][A-Za-z0-9_:<>,*&[\]\s]*?)\s+)?((?:[A-Za-z_][A-Za-z0-9_]*::)*)([A-Za-z_~][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/.exec(
      code,
    );
  if (fnMatch !== null) {
    const qualifierPrefix = fnMatch[1] ?? "";
    const name = fnMatch[2]!;
    if (C_CONTROL_KEYWORDS.has(name)) return;
    const col = fnMatch[0].lastIndexOf(name) + 1;
    const inInterface = activeScope?.kind === "interface";
    const { endLine, hasBody } = findBlockDeclEndLine(codeLines, lineIdx, fnMatch[0].length - 1, {
      language: "c-family",
      expectsParenSig: true,
      allowSemicolon: true,
      allowAsi: false,
    });
    if (!hasBody && !inInterface) return;
    const explicitQualifier =
      qualifierPrefix.length > 0
        ? qualifierPrefix.replace(/::$/, "").replaceAll("::", ".")
        : undefined;
    const inTypeScope =
      activeScope !== undefined &&
      (activeScope.kind === "class" ||
        activeScope.kind === "struct" ||
        activeScope.kind === "interface");
    const kind: SymbolSpanKind = inTypeScope || explicitQualifier !== undefined ? "method" : "fn";
    pushSpan(name, kind, kind, lineNumber, endLine, col, false, explicitQualifier);
  }
};

const measureIndent = (line: string): number => {
  let indent = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === " ") indent += 1;
    else if (ch === "\t") indent += 4 - (indent % 4);
    else break;
  }
  return indent;
};

interface PythonScope {
  readonly name: string;
  readonly qualifiedName: string;
  readonly kind: SymbolSpanKind;
  readonly indent: number;
  readonly endLine: number;
}

const scanPython = (
  codeLines: ReadonlyArray<string>,
  sourceLines: ReadonlyArray<string>,
  lineStartsInMultilineString: ReadonlyArray<boolean>,
): SymbolSpan[] => {
  const lineCount = codeLines.length;
  const parenDepthAtLineStart = new Array<number>(lineCount).fill(0);
  let runningParen = 0;
  for (let i = 0; i < lineCount; i += 1) {
    parenDepthAtLineStart[i] = runningParen;
    const text = codeLines[i]!;
    for (let c = 0; c < text.length; c += 1) {
      const ch = text[c]!;
      if (ch === "(" || ch === "[" || ch === "{") runningParen += 1;
      else if (ch === ")" || ch === "]" || ch === "}") runningParen = Math.max(0, runningParen - 1);
    }
  }

  const findHeaderColon = (
    startLineIndex: number,
    startCol: number,
  ): { readonly headerEndLineIndex: number; readonly isOneLiner: boolean } => {
    let depth = 0;
    for (let l = startLineIndex; l < lineCount; l += 1) {
      const text = codeLines[l]!;
      for (let c = l === startLineIndex ? startCol : 0; c < text.length; c += 1) {
        const ch = text[c]!;
        if (ch === "(" || ch === "[" || ch === "{") depth += 1;
        else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
        else if (ch === ":" && depth === 0) {
          const rest = text.slice(c + 1).trim();
          return { headerEndLineIndex: l, isOneLiner: rest.length > 0 };
        }
      }
    }
    return { headerEndLineIndex: startLineIndex, isOneLiner: true };
  };

  const spans: SymbolSpan[] = [];
  const scopeStack: PythonScope[] = [];

  for (let lineIdx = 0; lineIdx < lineCount; lineIdx += 1) {
    if (lineStartsInMultilineString[lineIdx] || parenDepthAtLineStart[lineIdx]! > 0) continue;
    const code = codeLines[lineIdx]!;
    const declMatch = /^(\s*)(?:(async)\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(code);
    if (declMatch === null) continue;

    const lineNumber = lineIdx + 1;
    const declIndent = measureIndent(declMatch[1]!);
    const rawKind = declMatch[2] !== undefined ? `async ${declMatch[3]!}` : declMatch[3]!;
    const name = declMatch[4]!;
    const col = declMatch[0].lastIndexOf(name) + 1;

    while (
      scopeStack.length > 0 &&
      (scopeStack.at(-1)!.indent >= declIndent || scopeStack.at(-1)!.endLine < lineNumber)
    ) {
      scopeStack.pop();
    }

    const { headerEndLineIndex, isOneLiner } = findHeaderColon(lineIdx, declMatch[0].length);
    let endLine = headerEndLineIndex + 1;

    if (!isOneLiner) {
      let lastBodyLine = headerEndLineIndex + 1;
      for (let j = headerEndLineIndex + 1; j < lineCount; j += 1) {
        if (lineStartsInMultilineString[j] || parenDepthAtLineStart[j]! > 0) {
          lastBodyLine = j + 1;
          continue;
        }
        const candidateCode = codeLines[j]!;
        if (candidateCode.trim().length === 0) {
          // Blank line or comment-only line (note: docstring closing quotes are blanked too,
          // so check if original line had non-comment content inside a string literal).
          const rawTrimmed = sourceLines[j]!.trim();
          if (rawTrimmed.length > 0 && !rawTrimmed.startsWith("#")) {
            const rawIndent = measureIndent(sourceLines[j]!);
            if (rawIndent > declIndent) {
              lastBodyLine = j + 1;
            }
          }
          continue;
        }
        const indent = measureIndent(candidateCode);
        if (indent <= declIndent) break;
        lastBodyLine = j + 1;
      }
      endLine = lastBodyLine;
    }

    const parent = scopeStack.at(-1);
    const qualifiedName = parent !== undefined ? `${parent.qualifiedName}.${name}` : undefined;
    const kind: SymbolSpanKind =
      declMatch[3] === "class" ? "class" : parent?.kind === "class" ? "method" : "fn";
    const depth = scopeStack.length;

    spans.push({
      name,
      ...(qualifiedName === undefined ? {} : { qualifiedName }),
      kind,
      rawKind,
      startLine: lineNumber,
      endLine,
      column: col,
      depth,
      context: clipContext(sourceLines[lineIdx]!),
    });

    scopeStack.push({
      name,
      qualifiedName: qualifiedName ?? name,
      kind,
      indent: declIndent,
      endLine,
    });
  }

  return spans;
};

export const scanSymbolSpans = (
  language: SupportedSymbolLanguage,
  source: string | ReadonlyArray<string>,
): ReadonlyArray<SymbolSpan> => {
  const sourceLines = normalizeSourceLines(source);
  if (sourceLines.length === 0) return [];
  const joined = sourceLines.join("\n");

  if (language === "python") {
    const stripped = stripPython(joined, sourceLines.length);
    return scanPython(stripped.codeLines, sourceLines, stripped.lineStartsInMultilineString);
  }

  const codeLines = stripBraceNonCode(language, joined);
  return scanBraceLanguage(language, codeLines, sourceLines);
};

const decomposeIdentifier = (identifier: string): string[] => {
  const spaced = identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-.:]+/g, " ")
    .trim();
  if (spaced.length === 0) return [];
  return spaced.split(/\s+/).map((token) => token.toLowerCase());
};

const tokenSequenceMatches = (
  queryTokens: ReadonlyArray<string>,
  candidateTokens: ReadonlyArray<string>,
): boolean => {
  if (queryTokens.length === 0 || candidateTokens.length < queryTokens.length) return false;
  for (let start = 0; start <= candidateTokens.length - queryTokens.length; start += 1) {
    let matched = true;
    for (let i = 0; i < queryTokens.length; i += 1) {
      if (candidateTokens[start + i] !== queryTokens[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
};

const levenshteinDistance = (a: string, b: string): number => {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const ac = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ac === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
};

const rankCandidate = (
  query: string,
  candidate: string,
): { readonly tier: number; readonly dist: number } | undefined => {
  const qLower = query.toLowerCase();
  const cLower = candidate.toLowerCase();
  const dist = levenshteinDistance(qLower, cLower);
  if (candidate === query) return { tier: 0, dist };
  if (cLower === qLower) return { tier: 1, dist };
  if (candidate.startsWith(query)) return { tier: 2, dist };
  if (cLower.startsWith(qLower)) return { tier: 3, dist };
  const queryTokens = decomposeIdentifier(query);
  const candidateTokens = decomposeIdentifier(candidate);
  if (queryTokens.length > 0 && tokenSequenceMatches(queryTokens, candidateTokens)) {
    return { tier: 4, dist };
  }
  if (
    queryTokens.length > 0 &&
    queryTokens.every((t) => candidateTokens.some((part) => part === t || part.startsWith(t)))
  ) {
    return { tier: 5, dist };
  }
  if (cLower.includes(qLower) || qLower.includes(cLower)) {
    return { tier: 6, dist };
  }
  if (
    queryTokens.some((t) => candidateTokens.some((part) => part.includes(t) || t.includes(part)))
  ) {
    return { tier: 7, dist };
  }
  const maxEdit = Math.max(2, Math.ceil(Math.max(qLower.length, cLower.length) * 0.45));
  if (dist <= maxEdit) {
    return { tier: 8, dist };
  }
  return undefined;
};

const compareShallowEarliest = (a: SymbolSpan, b: SymbolSpan): number =>
  a.depth - b.depth || a.startLine - b.startLine || a.column - b.column;

export const resolveSymbolTarget = (
  spans: ReadonlyArray<SymbolSpan>,
  query: string,
): ResolveSymbolTargetResult => {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return { status: "not_found", suggestions: spans.slice(0, 5) };
  }
  const normalized = trimmed.replaceAll("::", ".");

  // 1. Exact qualifiedName match
  const exactQualified = spans
    .filter((s) => s.qualifiedName === trimmed || s.qualifiedName === normalized)
    .sort(compareShallowEarliest);
  if (exactQualified.length > 0) {
    return { status: "found", span: exactQualified[0]! };
  }

  // 2. Exact name match (shallowest depth, earliest startLine)
  const exactName = spans.filter((s) => s.name === trimmed).sort(compareShallowEarliest);
  if (exactName.length > 0) {
    return { status: "found", span: exactName[0]! };
  }

  // 3. `.member` suffix match on qualifiedName
  const suffix = `.${normalized}`;
  const suffixMatches = spans
    .filter((s) => s.qualifiedName !== undefined && s.qualifiedName.endsWith(suffix))
    .sort(compareShallowEarliest);
  if (suffixMatches.length > 0) {
    return { status: "found", span: suffixMatches[0]! };
  }

  // 4. Case-insensitive exact match if unambiguous
  const lowerNormalized = normalized.toLowerCase();
  const ciMatches = spans.filter(
    (s) =>
      s.qualifiedName?.toLowerCase() === lowerNormalized ||
      s.name.toLowerCase() === lowerNormalized,
  );
  if (ciMatches.length === 1) {
    return { status: "found", span: ciMatches[0]! };
  }

  // Miss: up to 5 closest symbols ranked by prefix/substring/edit proximity
  const scored: Array<{ readonly span: SymbolSpan; readonly tier: number; readonly dist: number }> =
    [];
  for (const span of spans) {
    const byName = rankCandidate(normalized, span.name);
    const byQualified =
      span.qualifiedName !== undefined ? rankCandidate(normalized, span.qualifiedName) : undefined;
    let best = byName;
    if (
      byQualified !== undefined &&
      (best === undefined ||
        byQualified.tier < best.tier ||
        (byQualified.tier === best.tier && byQualified.dist < best.dist))
    ) {
      best = byQualified;
    }
    if (best !== undefined) {
      scored.push({ span, tier: best.tier, dist: best.dist });
    }
  }
  scored.sort(
    (a, b) => a.tier - b.tier || a.dist - b.dist || compareShallowEarliest(a.span, b.span),
  );
  return {
    status: "not_found",
    suggestions: scored.slice(0, 5).map((entry) => entry.span),
  };
};

export const findEnclosingSymbolSpan = (
  spans: ReadonlyArray<SymbolSpan>,
  line: number,
): SymbolSpan | undefined => {
  let best: SymbolSpan | undefined;
  for (const span of spans) {
    if (span.startLine > line || span.endLine < line) continue;
    if (best === undefined) {
      best = span;
      continue;
    }
    if (span.depth > best.depth) {
      best = span;
      continue;
    }
    if (span.depth === best.depth) {
      const spanLen = span.endLine - span.startLine;
      const bestLen = best.endLine - best.startLine;
      if (spanLen < bestLen || (spanLen === bestLen && span.startLine > best.startLine)) {
        best = span;
      }
    }
  }
  return best;
};
