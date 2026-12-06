type ForbiddenDiffRule =
  | "// TODO"
  | "/* TODO"
  | "eslint-disable"
  | "oxlint-disable"
  | "@ts-ignore"
  | "@ts-expect-error"
  | "unimplemented!("
  | "todo!("
  | ".skip("
  | ".todo("
  | "#[allow("
  | "out_of_scope_file";

export interface ForbiddenDiffViolation {
  readonly file: string;
  readonly line?: number;
  readonly rule: ForbiddenDiffRule;
  readonly message: string;
}

interface ScanForbiddenDiffInput {
  readonly diffText: string;
  readonly changedFiles?: ReadonlyArray<string>;
  readonly allowedFiles?: ReadonlyArray<string>;
  readonly exemptFiles?: ReadonlyArray<string>;
  readonly root?: string;
  readonly platform?: NodeJS.Platform;
  readonly acceptanceCriteria?: string;
  readonly checklistItemId?: string;
}

interface CommentSpan {
  readonly kind: "line" | "block";
  readonly text: string;
}

interface SplitLineResult {
  readonly codeText: string;
  readonly comments: ReadonlyArray<CommentSpan>;
  readonly nextInBlockComment: boolean;
}

interface PatternSpec {
  readonly rule: Exclude<ForbiddenDiffRule, "out_of_scope_file">;
  readonly regex: RegExp;
  readonly description: string;
}

const COMMENT_PATTERNS: ReadonlyArray<PatternSpec> = [
  {
    rule: "// TODO",
    regex: /\/\/\s*TODO\b/i,
    description: "Unauthorized '// TODO' marker added in diff.",
  },
  {
    rule: "/* TODO",
    regex: /(?:^|\/\*\*?|\*)\s*TODO\b/im,
    description: "Unauthorized '/* TODO' marker added in diff.",
  },
  {
    rule: "eslint-disable",
    regex: /\beslint-disable(?:-next-line|-line)?\b/i,
    description: "Unauthorized 'eslint-disable' suppression added in diff.",
  },
  {
    rule: "oxlint-disable",
    regex: /\boxlint-disable(?:-next-line|-line)?\b/i,
    description: "Unauthorized 'oxlint-disable' suppression added in diff.",
  },
  {
    rule: "@ts-ignore",
    regex: /@ts-ignore\b/,
    description: "Unauthorized '@ts-ignore' suppression added in diff.",
  },
  {
    rule: "@ts-expect-error",
    regex: /@ts-expect-error\b/,
    description: "Unauthorized '@ts-expect-error' suppression added in diff.",
  },
];

const CODE_PATTERNS: ReadonlyArray<PatternSpec> = [
  {
    rule: "unimplemented!(",
    regex: /\bunimplemented!\s*\(/,
    description: "Unauthorized 'unimplemented!(' stub macro added in diff.",
  },
  {
    rule: "todo!(",
    regex: /\btodo!\s*\(/,
    description: "Unauthorized 'todo!(' stub macro added in diff.",
  },
  {
    rule: ".skip(",
    regex: /\.skip\s*\(/,
    description: "Unauthorized '.skip(' test skip marker added in diff.",
  },
  {
    rule: ".todo(",
    regex: /\.todo\s*\(/,
    description: "Unauthorized '.todo(' test placeholder added in diff.",
  },
  {
    rule: "#[allow(",
    regex: /#!?\[\s*allow\s*\(/,
    description: "Unauthorized '#[allow(' lint suppression attribute added in diff.",
  },
];

const REGEX_PRECEDING_TOKENS = new Set([
  "",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "else",
  "do",
]);

const HUNK_HEADER_RE = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;
const RUST_CHAR_LITERAL_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]{1,6}\}|.)|[^'\\])'/;
const RUST_RAW_STRING_OPEN_RE = /^(?:b)?r(#*)"/;
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/;

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .replace(/\\t/g, "\t")
      .replace(/\\n/g, "\n");
  }
  return trimmed;
}

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:\//;
const WINDOWS_UNC_PREFIX_RE = /^\/\/[^/]+\/[^/]+/;

function isWindowsPathStyle(normalized: string): boolean {
  return WINDOWS_DRIVE_PREFIX_RE.test(normalized) || WINDOWS_UNC_PREFIX_RE.test(normalized);
}

function collapsePosixSegments(normalized: string): string {
  let prefix = "";
  let prefixNeedsSlash = false;
  let rest = normalized;
  if (WINDOWS_DRIVE_PREFIX_RE.test(normalized)) {
    prefix = normalized.slice(0, 3);
    rest = normalized.slice(3);
  } else {
    const uncMatch = WINDOWS_UNC_PREFIX_RE.exec(normalized);
    if (uncMatch !== null) {
      prefix = uncMatch[0];
      prefixNeedsSlash = true;
      rest = normalized.slice(prefix.length);
    } else if (normalized.startsWith("//")) {
      prefix = "//";
      rest = normalized.slice(2);
    } else if (normalized.startsWith("/")) {
      prefix = "/";
      rest = normalized.slice(1);
    }
  }
  const parts: Array<string> = [];
  for (const segment of rest.split("/")) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (prefix.length === 0) {
        parts.push("..");
      }
      continue;
    }
    parts.push(segment);
  }
  if (prefix.length === 0) {
    return parts.length === 0 ? "." : parts.join("/");
  }
  if (parts.length === 0) return prefix;
  return prefixNeedsSlash ? `${prefix}/${parts.join("/")}` : `${prefix}${parts.join("/")}`;
}

function shouldCompareCaseInsensitive(
  root?: string | undefined,
  rawPaths?: ReadonlyArray<string>,
  platform?: NodeJS.Platform,
): boolean {
  if (root !== undefined && root.trim().length > 0) {
    const normalizedRoot = collapsePosixSegments(unquoteGitPath(root).replace(/\\/g, "/").trim());
    if (isWindowsPathStyle(normalizedRoot)) return true;
    if (normalizedRoot.startsWith("/")) return false;
  }
  if (rawPaths !== undefined) {
    for (const entry of rawPaths) {
      const normalizedEntry = collapsePosixSegments(
        unquoteGitPath(entry).replace(/\\/g, "/").trim(),
      );
      if (isWindowsPathStyle(normalizedEntry)) return true;
    }
  }
  return platform === "win32";
}

function normalizeScopePath(raw: string, root?: string | undefined): string {
  const cleaned = unquoteGitPath(raw).replace(/\\/g, "/").trim();
  if (cleaned.length === 0) return "";
  let normalized = collapsePosixSegments(cleaned);
  if (root !== undefined && root.trim().length > 0) {
    const cleanedRoot = unquoteGitPath(root).replace(/\\/g, "/").trim();
    if (cleanedRoot.length > 0) {
      const normalizedRoot = collapsePosixSegments(cleanedRoot);
      const isWinRoot = isWindowsPathStyle(normalizedRoot);
      const cmpPath = isWinRoot ? normalized.toLowerCase() : normalized;
      const cmpRoot = isWinRoot ? normalizedRoot.toLowerCase() : normalizedRoot;
      if (cmpPath === cmpRoot) {
        return ".";
      }
      const cmpPrefix = cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
      if (cmpPath.startsWith(cmpPrefix)) {
        const prefixLength = normalizedRoot.endsWith("/")
          ? normalizedRoot.length
          : normalizedRoot.length + 1;
        normalized = normalized.slice(prefixLength);
      } else if (normalized.startsWith("/") || WINDOWS_DRIVE_PREFIX_RE.test(normalized)) {
        return normalized.length > 3 ? normalized.replace(/\/+$/, "") : normalized;
      }
    }
  }
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (root === undefined || root.trim().length === 0) {
    while (normalized.startsWith("/")) {
      normalized = normalized.slice(1);
    }
  }
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function normalizeRelativePosixPath(raw: string): string {
  return normalizeScopePath(raw);
}

function parseGitHeaderPath(rawPath: string): string | null {
  const cleaned = unquoteGitPath(rawPath);
  if (cleaned === "/dev/null" || cleaned.length === 0) return null;
  const withoutPrefix =
    cleaned.startsWith("a/") || cleaned.startsWith("b/") ? cleaned.slice(2) : cleaned;
  const normalized = normalizeRelativePosixPath(withoutPrefix);
  return normalized.length > 0 ? normalized : null;
}

function isRustFile(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(".rs");
}

const ACCEPTANCE_CLAUSE_SPLIT_RE = /[\r\n;]+|\.(?=\s|$)|\b(?:but|except|however)\b/i;
const NEGATION_WORD_RE =
  /\b(?:no|zero|without|forbid|forbids|forbidding|forbidden|unauthorized|never|not|reject|rejects|rejected|rejecting|disallow|disallows|disallowed|disallowing|prohibit|prohibits|prohibited|prohibiting)\b/i;
const POSITIVE_AUTH_RE =
  /\b(?:authoriz(?:e|ed|es|ing)|allow(?:ed|ing|s)?|permit(?:ted|ting|s)?)\b/i;
const TRAILING_NEGATION_RE =
  /^[^,.;(]*?(?:\b(?:not\s+(?:allowed|permitted|authorized|used|left)|is\s+not|are\s+not|must\s+not|should\s+not|cannot\s+be|can\s+not\s+be)\b|\b(?:forbidden|disallowed|prohibited|rejected|unauthorized)\b)/i;

function isRuleAllowlisted(
  rule: ForbiddenDiffRule,
  acceptanceCriteria: string | undefined,
): boolean {
  if (acceptanceCriteria === undefined || acceptanceCriteria.trim().length === 0) return false;
  if (rule === "out_of_scope_file") return false;
  const target = rule.toLowerCase();
  const clauses = acceptanceCriteria.split(ACCEPTANCE_CLAUSE_SPLIT_RE);
  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (clause.length === 0) continue;
    const lowerClause = clause.toLowerCase();
    let searchFrom = 0;
    while (searchFrom < lowerClause.length) {
      const pos = lowerClause.indexOf(target, searchFrom);
      if (pos < 0) break;
      searchFrom = pos + target.length;
      const before = clause.slice(0, pos);
      const after = clause.slice(pos + target.length);
      if (TRAILING_NEGATION_RE.test(after)) continue;
      if (!NEGATION_WORD_RE.test(before)) {
        return true;
      }
      const subSegments = before.split(/[,(]/);
      const latestSubSegment = subSegments[subSegments.length - 1] ?? "";
      if (
        subSegments.length > 1 &&
        !NEGATION_WORD_RE.test(latestSubSegment) &&
        POSITIVE_AUTH_RE.test(latestSubSegment)
      ) {
        return true;
      }
    }
  }
  return false;
}

function scanRegexLiteralEnd(line: string, slashIndex: number): number {
  let inCharClass = false;
  let index = slashIndex + 1;
  if (index >= line.length) return -1;
  while (index < line.length) {
    const ch = line[index]!;
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      index += 1;
      continue;
    }
    if (ch === "]") {
      inCharClass = false;
      index += 1;
      continue;
    }
    if (ch === "/" && !inCharClass) {
      let end = index + 1;
      while (end < line.length && /[a-z]/i.test(line[end]!)) {
        end += 1;
      }
      return end;
    }
    index += 1;
  }
  return -1;
}

function scanTemplateSegment(
  line: string,
  startIndex: number,
  templateBraceStack: Array<number>,
): number {
  let index = startIndex;
  while (index < line.length) {
    const ch = line[index]!;
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "`") {
      return index + 1;
    }
    if (ch === "$" && line[index + 1] === "{") {
      templateBraceStack.push(0);
      return index + 2;
    }
    index += 1;
  }
  return line.length;
}

function splitLineCodeAndComments(
  line: string,
  startInBlockComment: boolean,
  rustMode: boolean,
): SplitLineResult {
  let inBlockComment = startInBlockComment;
  const codeChars: Array<string> = [];
  const comments: Array<CommentSpan> = [];
  const templateBraceStack: Array<number> = [];
  let lastSignificantToken = "";
  let index = 0;

  while (index < line.length) {
    if (inBlockComment) {
      const closeIndex = line.indexOf("*/", index);
      if (closeIndex >= 0) {
        comments.push({ kind: "block", text: line.slice(index, closeIndex + 2) });
        codeChars.push(" ");
        index = closeIndex + 2;
        inBlockComment = false;
      } else {
        comments.push({ kind: "block", text: line.slice(index) });
        break;
      }
      continue;
    }

    const ch = line[index]!;
    const next = line[index + 1];

    if (ch === "/" && next === "/") {
      comments.push({ kind: "line", text: line.slice(index) });
      break;
    }

    if (ch === "/" && next === "*") {
      const closeIndex = line.indexOf("*/", index + 2);
      if (closeIndex >= 0) {
        comments.push({ kind: "block", text: line.slice(index, closeIndex + 2) });
        codeChars.push(" ");
        index = closeIndex + 2;
      } else {
        comments.push({ kind: "block", text: line.slice(index) });
        inBlockComment = true;
        break;
      }
      continue;
    }

    if (rustMode && (ch === "r" || ch === "b")) {
      const prevChar = index > 0 ? line[index - 1]! : "";
      if (!IDENT_CHAR_RE.test(prevChar)) {
        const rawMatch = RUST_RAW_STRING_OPEN_RE.exec(line.slice(index));
        if (rawMatch !== null) {
          const closingDelim = `"${rawMatch[1]!}`;
          const closePos = line.indexOf(closingDelim, index + rawMatch[0].length);
          index = closePos >= 0 ? closePos + closingDelim.length : line.length;
          codeChars.push(" ");
          lastSignificantToken = "literal";
          continue;
        }
      }
    }

    if (ch === '"') {
      index += 1;
      while (index < line.length) {
        if (line[index] === "\\") {
          index += 2;
          continue;
        }
        if (line[index] === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      codeChars.push(" ");
      lastSignificantToken = "literal";
      continue;
    }

    if (ch === "'") {
      if (rustMode) {
        const charMatch = RUST_CHAR_LITERAL_RE.exec(line.slice(index));
        if (charMatch !== null) {
          index += charMatch[0].length;
          codeChars.push(" ");
          lastSignificantToken = "literal";
          continue;
        }
        codeChars.push(ch);
        lastSignificantToken = ch;
        index += 1;
        continue;
      }
      index += 1;
      while (index < line.length) {
        if (line[index] === "\\") {
          index += 2;
          continue;
        }
        if (line[index] === "'") {
          index += 1;
          break;
        }
        index += 1;
      }
      codeChars.push(" ");
      lastSignificantToken = "literal";
      continue;
    }

    if (!rustMode && ch === "`") {
      const beforeDepth = templateBraceStack.length;
      index = scanTemplateSegment(line, index + 1, templateBraceStack);
      codeChars.push(" ");
      lastSignificantToken = templateBraceStack.length > beforeDepth ? "{" : "literal";
      continue;
    }

    if (!rustMode && templateBraceStack.length > 0 && ch === "{") {
      templateBraceStack[templateBraceStack.length - 1] =
        templateBraceStack[templateBraceStack.length - 1]! + 1;
      codeChars.push(ch);
      lastSignificantToken = "{";
      index += 1;
      continue;
    }

    if (!rustMode && templateBraceStack.length > 0 && ch === "}") {
      const depth = templateBraceStack[templateBraceStack.length - 1]!;
      if (depth === 0) {
        templateBraceStack.pop();
        const beforeDepth = templateBraceStack.length;
        index = scanTemplateSegment(line, index + 1, templateBraceStack);
        codeChars.push(" ");
        lastSignificantToken = templateBraceStack.length > beforeDepth ? "{" : "literal";
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] = depth - 1;
      codeChars.push(ch);
      lastSignificantToken = "}";
      index += 1;
      continue;
    }

    if (!rustMode && ch === "/" && REGEX_PRECEDING_TOKENS.has(lastSignificantToken)) {
      const regexEnd = scanRegexLiteralEnd(line, index);
      if (regexEnd > index) {
        index = regexEnd;
        codeChars.push(" ");
        lastSignificantToken = "literal";
        continue;
      }
    }

    if (IDENT_CHAR_RE.test(ch)) {
      let end = index + 1;
      while (end < line.length && IDENT_CHAR_RE.test(line[end]!)) {
        end += 1;
      }
      const ident = line.slice(index, end);
      codeChars.push(ident);
      lastSignificantToken = ident;
      index = end;
      continue;
    }

    codeChars.push(ch);
    if (!/\s/.test(ch)) {
      lastSignificantToken = ch;
    }
    index += 1;
  }

  return {
    codeText: codeChars.join(""),
    comments,
    nextInBlockComment: inBlockComment,
  };
}

const CHECKLIST_GLOB_CHAR_RE = /[*?]/;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

function workspaceRelativeSegments(relativePath: string): ReadonlyArray<string> | undefined {
  if (
    relativePath.length === 0 ||
    relativePath.includes("\\") ||
    relativePath.startsWith("/") ||
    DRIVE_PREFIX_RE.test(relativePath)
  ) {
    return undefined;
  }
  const segments = relativePath.split("/");
  return segments.some((segment) => segment === "" || segment === "." || segment === "..")
    ? undefined
    : segments;
}

/**
 * True for a clean `/`-separated workspace-relative path: no backslash, drive prefix (with or
 * without a slash), leading `/`, or empty, `.`, or `..` segment.
 */
export function isSafeWorkspaceRelativePath(relativePath: string): boolean {
  return workspaceRelativeSegments(relativePath) !== undefined;
}

/** True when a checklist `files` entry needs glob matching rather than literal path or subtree matching. */
export function isChecklistScopeGlob(entry: string): boolean {
  const trimmed = entry.replace(/\/+$/, "");
  if (trimmed === "**" || trimmed === "/**") return false;
  const literalPrefix = trimmed.endsWith("/**") ? trimmed.slice(0, -3) : trimmed;
  return CHECKLIST_GLOB_CHAR_RE.test(literalPrefix);
}

function checklistGlobPatternSegments(pattern: string): ReadonlyArray<string> | undefined {
  if (
    pattern.length === 0 ||
    pattern.includes("\\") ||
    pattern.startsWith("/") ||
    DRIVE_PREFIX_RE.test(pattern)
  ) {
    return undefined;
  }
  const segments: Array<string> = [];
  for (const segment of pattern.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return undefined;
    if (segment === "**" && segments.at(-1) === "**") continue;
    segments.push(segment);
  }
  return segments.length === 0 ? undefined : segments;
}

// Greedy wildcard match with one backtrack point: O(name * segment) with no dynamic RegExp.
function matchesChecklistGlobSegment(name: ReadonlyArray<string>, segment: ReadonlyArray<string>) {
  let nameIndex = 0;
  let segmentIndex = 0;
  let starIndex = -1;
  let starNameIndex = 0;
  while (nameIndex < name.length) {
    const token = segment[segmentIndex];
    if (token === "*") {
      starIndex = segmentIndex;
      segmentIndex += 1;
      starNameIndex = nameIndex;
    } else if (token !== undefined && (token === "?" || token === name[nameIndex])) {
      segmentIndex += 1;
      nameIndex += 1;
    } else if (starIndex === -1) {
      return false;
    } else {
      segmentIndex = starIndex + 1;
      starNameIndex += 1;
      nameIndex = starNameIndex;
    }
  }
  while (segment[segmentIndex] === "*") segmentIndex += 1;
  return segmentIndex === segment.length;
}

/**
 * Matches a workspace-relative path against a checklist `files` glob anchored at both ends. `*`
 * and `?` stay inside one segment and a whole `**` segment spans zero or more segments, so a
 * subtree under a wildcard needs a trailing `/**`. Unsafe paths and patterns never match.
 */
export function matchesChecklistScopeGlob(relativePath: string, pattern: string): boolean {
  const pathSegments = workspaceRelativeSegments(relativePath);
  const patternSegments = checklistGlobPatternSegments(pattern);
  if (pathSegments === undefined || patternSegments === undefined) return false;
  const pathChars = pathSegments.map((segment) => Array.from(segment));
  const patternChars = patternSegments.map((segment) =>
    segment === "**" ? undefined : Array.from(segment),
  );
  // next[j] holds whether patternSegments[i + 1..] matches pathSegments[j..].
  let next = pathChars.map(() => false).concat(true);
  for (let i = patternChars.length - 1; i >= 0; i -= 1) {
    const segment = patternChars[i];
    const current = Array.from({ length: pathChars.length + 1 }, () => false);
    for (let j = pathChars.length; j >= 0; j -= 1) {
      current[j] =
        segment === undefined
          ? next[j]! || (j < pathChars.length && current[j + 1]!)
          : j < pathChars.length &&
            next[j + 1]! &&
            matchesChecklistGlobSegment(pathChars[j]!, segment);
    }
    next = current;
  }
  return next[0]!;
}

function isNormalizedFileInChecklistScope(
  filePath: string,
  allowedNormalized: ReadonlyArray<string>,
  caseInsensitive: boolean,
): boolean {
  if (filePath.length === 0) return false;
  const isOutsideAbsolute =
    filePath.startsWith("/") ||
    DRIVE_PREFIX_RE.test(filePath) ||
    filePath === ".." ||
    filePath.startsWith("../");
  const cmpFile = caseInsensitive ? filePath.toLowerCase() : filePath;
  for (const allowed of allowedNormalized) {
    const cmpAllowed = caseInsensitive ? allowed.toLowerCase() : allowed;
    if (cmpFile === cmpAllowed) return true;
    if (isChecklistScopeGlob(cmpAllowed)) {
      if (matchesChecklistScopeGlob(cmpFile, cmpAllowed)) return true;
      continue;
    }
    if (cmpAllowed === "." || cmpAllowed === "**" || cmpAllowed === "/**") {
      if (!isOutsideAbsolute) return true;
      continue;
    }
    if (cmpAllowed.endsWith("/**")) {
      const prefix = cmpAllowed.slice(0, -3);
      if (prefix.length === 0) {
        if (!isOutsideAbsolute) return true;
      } else if (cmpFile === prefix || cmpFile.startsWith(`${prefix}/`)) {
        return true;
      }
      continue;
    }
    if (cmpFile.startsWith(`${cmpAllowed}/`)) {
      return true;
    }
  }
  return false;
}

export function isChangedFileInChecklistScope(
  changedFile: string,
  allowedFiles: ReadonlyArray<string>,
  root?: string,
  platform?: NodeJS.Platform,
): boolean {
  const allowedNormalized = allowedFiles
    .map((entry) => normalizeScopePath(entry, root))
    .filter((entry) => entry.length > 0);
  if (allowedNormalized.length === 0) return true;
  const normalizedChanged = normalizeScopePath(changedFile, root);
  const caseInsensitive = shouldCompareCaseInsensitive(
    root,
    [...allowedFiles, changedFile],
    platform,
  );
  return isNormalizedFileInChecklistScope(normalizedChanged, allowedNormalized, caseInsensitive);
}

function isAlwaysExemptScopePath(normalizedPath: string, caseInsensitive: boolean): boolean {
  const cmp = caseInsensitive ? normalizedPath.toLowerCase() : normalizedPath;
  return cmp === ".agents" || cmp.startsWith(".agents/");
}

export function findOutOfScopeChangedFiles(
  changedFiles: ReadonlyArray<string>,
  allowedFiles: ReadonlyArray<string>,
  root?: string,
  platform?: NodeJS.Platform,
  exemptFiles?: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const allowedNormalized = allowedFiles
    .map((entry) => normalizeScopePath(entry, root))
    .filter((entry) => entry.length > 0);
  if (allowedNormalized.length === 0) return [];
  const exemptNormalized = (exemptFiles ?? [])
    .map((entry) => normalizeScopePath(entry, root))
    .filter((entry) => entry.length > 0);
  const caseInsensitive = shouldCompareCaseInsensitive(
    root,
    [...allowedFiles, ...(exemptFiles ?? []), ...changedFiles],
    platform,
  );
  const normalizedChanged = new Map<string, string>();
  for (const file of changedFiles) {
    const normalized = normalizeScopePath(file, root);
    if (normalized.length === 0) continue;
    const key = caseInsensitive ? normalized.toLowerCase() : normalized;
    if (!normalizedChanged.has(key)) {
      normalizedChanged.set(key, normalized);
    }
  }
  const outOfScope: Array<string> = [];
  for (const filePath of [...normalizedChanged.values()].sort()) {
    if (isAlwaysExemptScopePath(filePath, caseInsensitive)) continue;
    if (
      !isNormalizedFileInChecklistScope(filePath, allowedNormalized, caseInsensitive) &&
      (exemptNormalized.length === 0 ||
        !isNormalizedFileInChecklistScope(filePath, exemptNormalized, caseInsensitive))
    ) {
      outOfScope.push(filePath);
    }
  }
  return outOfScope;
}

export function scanForbiddenDiffPatterns(
  input: ScanForbiddenDiffInput,
): ReadonlyArray<ForbiddenDiffViolation> {
  const violations: Array<ForbiddenDiffViolation> = [];
  const touchedFiles = new Set<string>();

  let currentFile: string | null = null;
  let newLineNumber = 0;
  let inHunk = false;
  let inBlockComment = false;

  const lines = input.diffText.split(/\r?\n/);
  for (const rawLine of lines) {
    if (rawLine.startsWith("diff --git ")) {
      inHunk = false;
      inBlockComment = false;
      currentFile = null;
      continue;
    }
    if (!inHunk && rawLine.startsWith("rename from ")) {
      const fromPath = parseGitHeaderPath(rawLine.slice("rename from ".length));
      if (fromPath !== null) touchedFiles.add(fromPath);
      continue;
    }
    if (!inHunk && rawLine.startsWith("rename to ")) {
      const toPath = parseGitHeaderPath(rawLine.slice("rename to ".length));
      if (toPath !== null) touchedFiles.add(toPath);
      continue;
    }
    if (!inHunk && rawLine.startsWith("--- ")) {
      const oldPath = parseGitHeaderPath(rawLine.slice(4));
      if (oldPath !== null) touchedFiles.add(oldPath);
      continue;
    }
    if (!inHunk && rawLine.startsWith("+++ ")) {
      const nextPath = parseGitHeaderPath(rawLine.slice(4));
      currentFile = nextPath;
      if (nextPath !== null) touchedFiles.add(nextPath);
      inHunk = false;
      inBlockComment = false;
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const match = HUNK_HEADER_RE.exec(rawLine);
      if (match !== null) {
        newLineNumber = Number.parseInt(match[1]!, 10);
        inHunk = true;
        inBlockComment = false;
      }
      continue;
    }
    if (!inHunk || currentFile === null) continue;

    if (rawLine.startsWith("+")) {
      const content = rawLine.slice(1);
      const rustMode = isRustFile(currentFile);
      const split = splitLineCodeAndComments(content, inBlockComment, rustMode);
      inBlockComment = split.nextInBlockComment;

      const matchedRulesOnLine = new Set<ForbiddenDiffRule>();
      for (const span of split.comments) {
        for (const pattern of COMMENT_PATTERNS) {
          if (matchedRulesOnLine.has(pattern.rule)) continue;
          if (pattern.rule === "// TODO" && span.kind !== "line") continue;
          if (pattern.rule === "/* TODO" && span.kind !== "block") continue;
          if (isRuleAllowlisted(pattern.rule, input.acceptanceCriteria)) continue;
          if (pattern.regex.test(span.text)) {
            matchedRulesOnLine.add(pattern.rule);
            violations.push({
              file: currentFile,
              line: newLineNumber,
              rule: pattern.rule,
              message: `${pattern.description} Remove it or explicitly authorize "${pattern.rule}" in acceptanceCriteria.`,
            });
          }
        }
      }

      for (const pattern of CODE_PATTERNS) {
        if (rustMode && pattern.rule === ".skip(") continue;
        if (matchedRulesOnLine.has(pattern.rule)) continue;
        if (isRuleAllowlisted(pattern.rule, input.acceptanceCriteria)) continue;
        if (pattern.regex.test(split.codeText)) {
          matchedRulesOnLine.add(pattern.rule);
          violations.push({
            file: currentFile,
            line: newLineNumber,
            rule: pattern.rule,
            message: `${pattern.description} Remove it or explicitly authorize "${pattern.rule}" in acceptanceCriteria.`,
          });
        }
      }

      newLineNumber += 1;
      continue;
    }

    if (rawLine.startsWith(" ")) {
      const split = splitLineCodeAndComments(
        rawLine.slice(1),
        inBlockComment,
        isRustFile(currentFile),
      );
      inBlockComment = split.nextInBlockComment;
      newLineNumber += 1;
      continue;
    }
  }

  if (input.changedFiles !== undefined) {
    for (const changed of input.changedFiles) {
      const normalized = normalizeScopePath(changed, input.root);
      if (normalized.length > 0) touchedFiles.add(normalized);
    }
  }

  const allowedNormalized = (input.allowedFiles ?? [])
    .map((entry) => normalizeScopePath(entry, input.root))
    .filter((entry) => entry.length > 0);
  if (allowedNormalized.length > 0) {
    const scopeLabel =
      input.checklistItemId !== undefined
        ? `checklist item "${input.checklistItemId}"`
        : "checklist item";
    for (const filePath of findOutOfScopeChangedFiles(
      [...touchedFiles],
      allowedNormalized,
      input.root,
      input.platform,
      input.exemptFiles,
    )) {
      violations.push({
        file: filePath,
        rule: "out_of_scope_file",
        message: `Modified file "${filePath}" is outside ${scopeLabel} allowed files scope (${allowedNormalized.join(", ")}).`,
      });
    }
  }

  return violations;
}
