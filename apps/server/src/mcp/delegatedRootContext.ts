import { normalizeProjectPathForComparison } from "@egresscode/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { delegatedRoleFromPrompt } from "./delegatedTaskModes.ts";
import {
  isLessonRole,
  lessonMatchesPaths,
  lessonMatchesRole,
  lessonSeverityRank,
  type LessonRole,
  type LessonTags,
  parseLessonMetadata,
  parseLessonTags,
} from "./toolkits/lesson/tools.ts";

export const DELEGATED_ROOT_AGENTS_MAX_BYTES = 6_144;
export const DELEGATED_ROOT_SKILL_EXCERPT_MAX_BYTES = 2_048;
export const DELEGATED_ROOT_LESSONS_MAX_BYTES = 3_072;
export const DELEGATED_ROOT_LESSONS_MAX_ENTRIES = 15;
export const DELEGATED_ROOT_CONTEXT_MAX_BYTES = 10_240;
export const DELEGATED_ROOT_TRUNCATION_MARKER =
  "[...truncated; read remaining lines via ec_ws_read if needed]";

const SKILLS_SECTION_MAX_BYTES = 3_072;
const SKILL_EXCERPT_MIN_SCORE = 30;
const DEFAULT_MAX_CACHED_ROOTS = 16;
const SKILL_DESCRIPTION_MAX_CHARS = 320;
const SINGLE_LESSON_MAX_BYTES = 1_536;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function sliceUtf8Cleanly(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  const bytes = textEncoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return textDecoder.decode(bytes.subarray(0, end));
}

function truncateUtf8OnLineBoundary(
  raw: string,
  maxBytes: number,
  marker = DELEGATED_ROOT_TRUNCATION_MARKER,
): { readonly text: string; readonly truncated: boolean } {
  const normalized = raw.replace(/\r\n/g, "\n").trimEnd();
  if (utf8ByteLength(normalized) <= maxBytes) {
    return { text: normalized, truncated: false };
  }
  const markerBytes = utf8ByteLength(marker);
  if (maxBytes <= markerBytes) {
    return { text: sliceUtf8Cleanly(marker, maxBytes), truncated: true };
  }

  const lines = normalized.split("\n");
  const kept: Array<string> = [];
  let usedBytes = 0;
  for (const line of lines) {
    const lineBytes = utf8ByteLength(line);
    const nextUsed = kept.length === 0 ? lineBytes : usedBytes + 1 + lineBytes;
    if (nextUsed + 1 + markerBytes > maxBytes) {
      break;
    }
    kept.push(line);
    usedBytes = nextUsed;
  }

  if (kept.length === 0) {
    const headBudget = Math.max(0, maxBytes - 1 - markerBytes);
    const head = sliceUtf8Cleanly(lines[0] ?? "", headBudget).trimEnd();
    return {
      text: head.length > 0 ? `${head}\n${marker}` : marker,
      truncated: true,
    };
  }

  return {
    text: `${kept.join("\n")}\n${marker}`,
    truncated: true,
  };
}

interface FileStamp {
  readonly mtimeMs: number | null;
  readonly size: number;
}

function sameStamp(left: FileStamp | null, right: FileStamp | null): boolean {
  if (left === null || right === null) return left === right;
  return left.mtimeMs === right.mtimeMs && left.size === right.size;
}

export interface ParsedRootLesson extends LessonTags {
  readonly id: string | undefined;
  readonly date: string | null;
  readonly text: string;
  readonly updatedAtMs: number;
  readonly index: number;
  readonly signals: TextSignals;
}

interface CachedSkillDoc {
  readonly dirName: string;
  readonly relativePath: string;
  readonly stamp: FileStamp;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly domainTerms: ReadonlySet<string>;
}

interface CachedRootSnapshot {
  readonly agentsStamp: FileStamp | null;
  readonly agentsRaw: string | null;
  readonly lessonsStamp: FileStamp | null;
  readonly lessons: ReadonlyArray<ParsedRootLesson>;
  readonly skills: ReadonlyArray<CachedSkillDoc>;
}

interface TextSignals {
  readonly paths: ReadonlySet<string>;
  readonly directories: ReadonlySet<string>;
  readonly filenames: ReadonlySet<string>;
  readonly identifiers: ReadonlySet<string>;
  readonly keywords: ReadonlySet<string>;
}

const COMMON_STOPWORDS = new Set([
  "about",
  "above",
  "across",
  "added",
  "adding",
  "after",
  "again",
  "against",
  "agent",
  "agents",
  "allow",
  "allowed",
  "allows",
  "already",
  "always",
  "another",
  "apply",
  "around",
  "avoid",
  "based",
  "because",
  "before",
  "being",
  "below",
  "between",
  "bounded",
  "build",
  "builds",
  "built",
  "called",
  "caller",
  "callers",
  "calling",
  "calls",
  "cannot",
  "cases",
  "catch",
  "change",
  "changed",
  "changes",
  "check",
  "checks",
  "child",
  "clean",
  "cleanly",
  "clear",
  "client",
  "command",
  "commands",
  "common",
  "config",
  "configured",
  "context",
  "could",
  "create",
  "created",
  "current",
  "default",
  "defaults",
  "different",
  "direct",
  "directly",
  "directory",
  "doing",
  "during",
  "edits",
  "egress",
  "egresscode",
  "empty",
  "enable",
  "enabled",
  "ensure",
  "entries",
  "entry",
  "error",
  "errors",
  "every",
  "exact",
  "exists",
  "existing",
  "explicit",
  "explicitly",
  "extra",
  "failed",
  "fails",
  "false",
  "field",
  "fields",
  "files",
  "final",
  "first",
  "fixed",
  "fixes",
  "folder",
  "follow",
  "format",
  "found",
  "given",
  "handle",
  "handles",
  "handling",
  "having",
  "helper",
  "helpers",
  "implement",
  "include",
  "includes",
  "index",
  "input",
  "inputs",
  "inspect",
  "instead",
  "isolated",
  "issue",
  "issues",
  "items",
  "keeps",
  "known",
  "large",
  "later",
  "layer",
  "leave",
  "level",
  "limit",
  "limits",
  "lines",
  "local",
  "logic",
  "makes",
  "making",
  "match",
  "matched",
  "matches",
  "matching",
  "missing",
  "model",
  "models",
  "modes",
  "module",
  "modules",
  "multiple",
  "named",
  "names",
  "native",
  "needed",
  "needs",
  "never",
  "newer",
  "newest",
  "notes",
  "number",
  "object",
  "older",
  "optional",
  "order",
  "other",
  "output",
  "outputs",
  "package",
  "packages",
  "panel",
  "parent",
  "parse",
  "parsed",
  "pass",
  "passed",
  "passes",
  "passing",
  "paths",
  "plain",
  "prefer",
  "present",
  "preserve",
  "previous",
  "project",
  "projects",
  "prompt",
  "prompts",
  "provide",
  "provider",
  "providers",
  "query",
  "range",
  "reads",
  "reading",
  "record",
  "records",
  "relative",
  "remove",
  "removed",
  "replace",
  "report",
  "request",
  "require",
  "required",
  "resolve",
  "resolved",
  "result",
  "results",
  "return",
  "returned",
  "returns",
  "review",
  "right",
  "roots",
  "route",
  "rules",
  "running",
  "saved",
  "scope",
  "scoped",
  "search",
  "second",
  "section",
  "select",
  "server",
  "service",
  "services",
  "session",
  "settings",
  "shared",
  "shell",
  "short",
  "should",
  "shown",
  "shows",
  "single",
  "skill",
  "skills",
  "slice",
  "slices",
  "small",
  "source",
  "space",
  "start",
  "started",
  "starts",
  "state",
  "states",
  "status",
  "still",
  "store",
  "stored",
  "string",
  "strings",
  "style",
  "suite",
  "suites",
  "support",
  "supported",
  "supports",
  "system",
  "table",
  "target",
  "targets",
  "tasks",
  "tests",
  "testing",
  "their",
  "there",
  "these",
  "thing",
  "things",
  "think",
  "third",
  "those",
  "thread",
  "threads",
  "three",
  "through",
  "throw",
  "throws",
  "times",
  "title",
  "token",
  "tokens",
  "tools",
  "total",
  "touch",
  "touched",
  "trace",
  "treat",
  "turns",
  "types",
  "under",
  "until",
  "update",
  "updated",
  "updates",
  "usage",
  "users",
  "using",
  "valid",
  "validate",
  "value",
  "values",
  "verify",
  "version",
  "where",
  "which",
  "while",
  "whole",
  "within",
  "without",
  "works",
  "workspace",
  "would",
  "write",
  "writes",
  "writing",
  "wrong",
]);

const SKILL_GENERIC_WORDS = new Set([
  ...COMMON_STOPWORDS,
  "authorized",
  "code",
  "dev",
  "development",
  "dry",
  "file",
  "for",
  "from",
  "full",
  "into",
  "not",
  "only",
  "run",
  "runs",
  "t3",
  "task",
  "test",
  "that",
  "this",
  "tool",
  "use",
  "used",
  "web",
  "when",
  "with",
  "work",
]);

const FILE_EXTENSION_RE =
  /^[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|json|jsonc|md|yml|yaml|toml|sql|sh|ps1|cmd|bat|css|scss|html|po|sqlite|db)$/i;

function normalizeStem(word: string): string {
  if (word.length > 5 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function cleanTokenPunctuation(raw: string): string {
  return raw.replace(/^[`"'([{<]+/, "").replace(/[ `"'.,;:!?)\]}>]+$/, "");
}

function normalizeCandidatePath(raw: string): string | null {
  let cleaned = cleanTokenPunctuation(raw).replaceAll("\\", "/");
  cleaned = cleaned.replace(/^[A-Za-z]:\//, "");
  cleaned = cleaned.replace(/^\.\//, "").replace(/\/+$/, "");
  // Strip trailing `:line` or `:line:col` suffixes.
  cleaned = cleaned.replace(/:\d+(?::\d+)?$/, "");
  if (!cleaned.includes("/")) return null;
  if (/^https?:\/\//i.test(raw)) return null;
  const segments = cleaned.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length < 2) return null;
  if (segments.some((segment) => !/^[A-Za-z0-9_.*@{}-]+$/.test(segment))) return null;
  return segments.join("/").toLowerCase();
}

function extractTextSignals(text: string): TextSignals {
  const paths = new Set<string>();
  const directories = new Set<string>();
  const filenames = new Set<string>();
  const identifiers = new Set<string>();
  const keywords = new Set<string>();

  for (const rawToken of text.split(/\s+/)) {
    if (rawToken.length === 0) continue;
    const cleaned = cleanTokenPunctuation(rawToken).replace(/:\d+(?::\d+)?$/, "");
    if (cleaned.length === 0) continue;

    if (cleaned.includes("/") || cleaned.includes("\\")) {
      const normalizedPath = normalizeCandidatePath(cleaned);
      if (normalizedPath !== null) {
        paths.add(normalizedPath);
        const parts = normalizedPath.split("/");
        const last = parts.at(-1)!;
        if (FILE_EXTENSION_RE.test(last)) {
          filenames.add(last);
          const dotIndex = last.lastIndexOf(".");
          const stem = last.slice(0, dotIndex);
          if (stem.length >= 4 && !COMMON_STOPWORDS.has(stem)) {
            identifiers.add(stem);
          }
          if (parts.length >= 3) {
            directories.add(parts.slice(0, -1).join("/"));
          }
        } else {
          directories.add(normalizedPath);
        }
      }
    } else if (FILE_EXTENSION_RE.test(cleaned)) {
      const lowerFile = cleaned.toLowerCase();
      filenames.add(lowerFile);
      const dotIndex = lowerFile.lastIndexOf(".");
      const stem = lowerFile.slice(0, dotIndex);
      if (stem.length >= 4 && !COMMON_STOPWORDS.has(stem)) {
        identifiers.add(stem);
      }
    }

    if (/^@[a-z0-9-]+\/[a-z0-9._-]+$/i.test(cleaned)) {
      identifiers.add(cleaned.toLowerCase());
    }
  }

  for (const match of text.matchAll(
    /\b(?:[A-Za-z][A-Za-z0-9]*[a-z][A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z][A-Za-z0-9]*|[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+|[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+)\b/g,
  )) {
    const token = match[0];
    if (token.length >= 3 && !FILE_EXTENSION_RE.test(token)) {
      identifiers.add(token.toLowerCase());
    }
  }

  for (const match of text.matchAll(/`([^`\r\n]{2,80})`/g)) {
    const span = match[1]!.trim();
    if (!/\s/.test(span) && span.length >= 3) {
      const lower = span.replace(/:\d+(?::\d+)?$/, "").toLowerCase();
      if (!COMMON_STOPWORDS.has(lower)) {
        identifiers.add(lower);
      }
    }
  }

  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9-]{3,}/g)) {
    const word = match[0].toLowerCase();
    const stem = normalizeStem(word);
    if (stem.length >= 4 && !COMMON_STOPWORDS.has(word) && !COMMON_STOPWORDS.has(stem)) {
      keywords.add(stem);
    }
  }

  return { paths, directories, filenames, identifiers, keywords };
}

function scoreLessonAgainstTask(lesson: TextSignals, task: TextSignals): number {
  let structuralScore = 0;

  for (const lessonPath of lesson.paths) {
    for (const taskPath of task.paths) {
      if (
        lessonPath === taskPath ||
        lessonPath.endsWith(`/${taskPath}`) ||
        taskPath.endsWith(`/${lessonPath}`)
      ) {
        structuralScore += 12;
        break;
      }
    }
  }

  for (const filename of lesson.filenames) {
    if (task.filenames.has(filename)) {
      structuralScore += 8;
    }
  }

  for (const dir of lesson.directories) {
    if (task.directories.has(dir)) {
      structuralScore += 4;
    }
  }

  for (const id of lesson.identifiers) {
    if (task.identifiers.has(id)) {
      structuralScore += 5;
    }
  }

  let keywordOverlap = 0;
  for (const keyword of lesson.keywords) {
    if (task.keywords.has(keyword)) {
      keywordOverlap += 1;
    }
  }

  if (structuralScore > 0) {
    return structuralScore + Math.min(4, keywordOverlap);
  }
  return keywordOverlap >= 2 ? keywordOverlap * 2 : 0;
}

const DATE_HEADING_RE = /^##\s+(\d{4}-\d{2}-\d{2})\s*$/;
const ANY_HEADING_RE = /^#{1,6}\s+/;
const HTML_COMMENT_RE = /^\s*<!--.*-->\s*$/;
const TOP_BULLET_RE = /^[-*]\s+(.+)$/;
const BRACKET_ID_BULLET_RE = /^\[([^\]\s]+)\]\s+(.+)$/;
const HEX_ID_BULLET_RE = /^([0-9a-f]{8})\s+(.+)$/i;

function parseRootLessons(raw: string): ReadonlyArray<ParsedRootLesson> {
  if (raw.trim().length === 0) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const lessons: Array<ParsedRootLesson> = [];
  let currentDate: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const dateHeading = DATE_HEADING_RE.exec(line);
    if (dateHeading !== null) {
      currentDate = dateHeading[1]!;
      continue;
    }
    if (ANY_HEADING_RE.test(line)) {
      currentDate = null;
      continue;
    }
    const bulletMatch = TOP_BULLET_RE.exec(line);
    if (bulletMatch === null) continue;

    const rawBody = bulletMatch[1]!.trim();
    let id: string | undefined;
    let textParts: Array<string>;
    const bracketMatch = BRACKET_ID_BULLET_RE.exec(rawBody);
    const hexMatch = bracketMatch === null ? HEX_ID_BULLET_RE.exec(rawBody) : null;
    if (bracketMatch !== null) {
      id = bracketMatch[1]!;
      textParts = [bracketMatch[2]!.trim()];
    } else if (hexMatch !== null) {
      id = hexMatch[1]!;
      textParts = [hexMatch[2]!.trim()];
    } else {
      textParts = [rawBody];
    }

    let metadataTimestampMs: number | null = null;
    const tags: LessonTags = {};
    while (i + 1 < lines.length) {
      const nextLine = lines[i + 1]!;
      if (nextLine.trim().length === 0) break;
      if (ANY_HEADING_RE.test(nextLine) || TOP_BULLET_RE.test(nextLine)) break;
      const metadata = parseLessonMetadata(nextLine);
      if (metadata !== undefined) {
        Object.assign(tags, parseLessonTags(metadata));
        const ms = typeof metadata.updatedAt === "string" ? Date.parse(metadata.updatedAt) : NaN;
        if (!Number.isNaN(ms)) metadataTimestampMs = ms;
        i += 1;
        continue;
      }
      if (HTML_COMMENT_RE.test(nextLine)) {
        i += 1;
        continue;
      }
      if (/^\s+\S/.test(nextLine)) {
        textParts.push(nextLine.trim());
        i += 1;
        continue;
      }
      break;
    }

    const normalizedText = textParts.join(" ").replace(/\s+/g, " ").trim();
    if (normalizedText.length === 0) continue;

    const fallbackDateMs = currentDate !== null ? Date.parse(`${currentDate}T00:00:00.000Z`) : 0;
    const updatedAtMs = metadataTimestampMs ?? (Number.isNaN(fallbackDateMs) ? 0 : fallbackDateMs);

    lessons.push({
      id,
      date: currentDate,
      text: normalizedText,
      updatedAtMs,
      index: lessons.length,
      signals: extractTextSignals(normalizedText),
      ...tags,
    });
  }

  return lessons;
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractSkillDomainTerms(name: string, description: string): ReadonlySet<string> {
  // Strip redirect/negated clauses ("Use other-skill for ...", "not ...") so one skill's
  // cross-reference does not trigger body injection on tasks belonging to another skill.
  const positiveText = `${name} ${description}`
    .replace(/\buse\s+[a-z0-9_-]+\s+for\b[^.;]*/gi, " ")
    .replace(/(?:^|[.;,]\s*)not\b[^.;]*/gi, " ");

  const terms = new Set<string>();
  for (const match of positiveText.matchAll(/[A-Za-z][A-Za-z0-9]{2,}/g)) {
    const lower = match[0].toLowerCase();
    const stem = normalizeStem(lower);
    if (SKILL_GENERIC_WORDS.has(lower) || SKILL_GENERIC_WORDS.has(stem)) continue;
    if (stem.length >= 3) {
      terms.add(stem);
    }
  }
  return terms;
}

function parseSkillDocument(
  raw: string,
  dirName: string,
): {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly domainTerms: ReadonlySet<string>;
} {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  let name = dirName;
  let description = "";
  let body = normalized.trim();

  if (normalized.startsWith("---\n") || normalized === "---") {
    const lines = normalized.split("\n");
    let endIndex = -1;
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (trimmed === "---" || trimmed === "...") {
        endIndex = i;
        break;
      }
    }
    if (endIndex !== -1) {
      const frontmatterLines = lines.slice(1, endIndex);
      body = lines
        .slice(endIndex + 1)
        .join("\n")
        .trim();
      const fields = new Map<string, string>();
      for (let i = 0; i < frontmatterLines.length; i += 1) {
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(frontmatterLines[i]!);
        if (kv === null) continue;
        const key = kv[1]!.toLowerCase();
        const inlineValue = kv[2]!.trim();
        const isBlockScalar = /^[|>][-+]?$/.test(inlineValue);
        const parts: Array<string> =
          inlineValue.length > 0 && !isBlockScalar ? [unquoteYamlScalar(inlineValue)] : [];
        while (i + 1 < frontmatterLines.length && /^\s+\S/.test(frontmatterLines[i + 1]!)) {
          parts.push(frontmatterLines[i + 1]!.trim());
          i += 1;
        }
        fields.set(key, parts.join(" ").replace(/\s+/g, " ").trim());
      }
      const parsedName = fields.get("name");
      if (parsedName !== undefined && parsedName.length > 0) {
        name = unquoteYamlScalar(parsedName);
      }
      const parsedDesc = fields.get("description");
      if (parsedDesc !== undefined && parsedDesc.length > 0) {
        description = unquoteYamlScalar(parsedDesc);
      }
    }
  }

  if (description.length === 0) {
    const firstProse = body
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("#"));
    description = firstProse ?? "Workspace skill";
  }

  const compactDescription =
    description.length > SKILL_DESCRIPTION_MAX_CHARS
      ? `${description.slice(0, SKILL_DESCRIPTION_MAX_CHARS - 3).trimEnd()}...`
      : description;

  return {
    name,
    description: compactDescription,
    body,
    domainTerms: extractSkillDomainTerms(name, compactDescription),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsTokenBoundary(haystackLower: string, needleLower: string): boolean {
  if (needleLower.length === 0) return false;
  const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(needleLower)}(?:$|[^a-z0-9_-])`, "i");
  return re.test(haystackLower);
}

function scoreSkillAgainstTask(
  skill: CachedSkillDoc,
  task: string,
  taskStemSet: ReadonlySet<string>,
): number {
  const taskLower = task.toLowerCase().replaceAll("\\", "/");
  const nameLower = skill.name.toLowerCase();
  const dirLower = skill.dirName.toLowerCase();

  if (
    containsTokenBoundary(taskLower, nameLower) ||
    containsTokenBoundary(taskLower, dirLower) ||
    taskLower.includes(`.agents/skills/${dirLower}`)
  ) {
    return 100;
  }

  const nameTokens = nameLower.split(/[-_\s]+/).filter((part) => part.length > 0);
  if (nameTokens.length >= 2) {
    const phrase = nameTokens.join(" ");
    if (
      !nameTokens.every((part) => SKILL_GENERIC_WORDS.has(part)) &&
      containsTokenBoundary(taskLower, phrase)
    ) {
      return 80;
    }
  }

  let matchedTerms = 0;
  for (const term of skill.domainTerms) {
    if (taskStemSet.has(term)) {
      matchedTerms += 1;
    }
  }
  return matchedTerms >= 2 ? matchedTerms * 10 : 0;
}

function extractTaskWordStems(task: string): ReadonlySet<string> {
  const stems = new Set<string>();
  for (const match of task.matchAll(/[A-Za-z][A-Za-z0-9]{2,}/g)) {
    const lower = match[0].toLowerCase();
    stems.add(lower);
    stems.add(normalizeStem(lower));
  }
  return stems;
}

function formatLessonBullet(lesson: ParsedRootLesson): string {
  const prefix = lesson.id !== undefined ? `- [${lesson.id}] ` : "- ";
  const full = `${prefix}${lesson.text}`;
  if (utf8ByteLength(full) <= SINGLE_LESSON_MAX_BYTES) return full;
  const suffix = "...";
  const bodyBudget = Math.max(32, SINGLE_LESSON_MAX_BYTES - utf8ByteLength(prefix) - suffix.length);
  return `${prefix}${sliceUtf8Cleanly(lesson.text, bodyBudget).trimEnd()}${suffix}`;
}

function buildLessonsSection(
  lessons: ReadonlyArray<ParsedRootLesson>,
  taskSignals: TextSignals,
  taskPaths: ReadonlySet<string>,
  role: LessonRole | undefined,
  maxBytes: number,
): string | null {
  const eligible = lessons.filter((lesson) => lessonMatchesRole(lesson, role));
  if (eligible.length === 0) return null;

  const scored = eligible.map((lesson) => {
    const pathMatch = lessonMatchesPaths(lesson, taskPaths);
    return {
      lesson,
      score: scoreLessonAgainstTask(lesson.signals, taskSignals) + (pathMatch ? 12 : 0),
      applicable: taskPaths.size === 0 || !lesson.paths?.length || pathMatch,
      severity: lessonSeverityRank(lesson.severity),
    };
  });
  const positiveMatches = scored.filter(
    (item) => item.score > 0 || (item.applicable && item.lesson.severity === "high"),
  );
  const pool = positiveMatches.length > 0 ? positiveMatches : scored;

  const ranked = pool.toSorted((left, right) => {
    return (
      Number(right.applicable) - Number(left.applicable) ||
      right.severity - left.severity ||
      right.score - left.score ||
      right.lesson.updatedAtMs - left.lesson.updatedAtMs ||
      right.lesson.index - left.lesson.index
    );
  });

  const totalCount = lessons.length;
  const headerFor = (shownCount: number) =>
    `### Lessons (.agents/lessons.md, showing ${shownCount} top-ranked of ${totalCount} total)`;

  const keptLines: Array<string> = [];
  for (const candidate of ranked) {
    if (keptLines.length >= DELEGATED_ROOT_LESSONS_MAX_ENTRIES) break;
    const line = formatLessonBullet(candidate.lesson);
    const nextHeader = headerFor(keptLines.length + 1);
    const candidateBlock = `${nextHeader}\n${[...keptLines, line].join("\n")}`;
    if (utf8ByteLength(candidateBlock) > maxBytes) {
      if (candidate.applicable && candidate.lesson.severity === "high") {
        continue;
      }
      break;
    }
    keptLines.push(line);
  }

  const finalHeader = headerFor(keptLines.length);
  if (keptLines.length === 0) {
    return utf8ByteLength(finalHeader) <= maxBytes ? finalHeader : null;
  }
  return `${finalHeader}\n${keptLines.join("\n")}`;
}

function buildSkillsSection(
  skills: ReadonlyArray<CachedSkillDoc>,
  task: string,
  maxBytes: number,
): string | null {
  if (skills.length === 0) return null;

  const header = "### Skills (.agents/skills)";
  const indexLines: Array<string> = [];
  let currentBlock = header;
  for (const skill of skills) {
    const entry = `- ${skill.name} (${skill.relativePath}): ${skill.description}`;
    const candidate = `${currentBlock}\n${entry}`;
    if (utf8ByteLength(candidate) > maxBytes) break;
    indexLines.push(entry);
    currentBlock = candidate;
  }
  if (indexLines.length === 0) return null;

  const taskStems = extractTaskWordStems(task);
  const matchedSkills = skills
    .map((skill) => ({
      skill,
      score: scoreSkillAgainstTask(skill, task, taskStems),
    }))
    .filter((entry) => entry.score >= SKILL_EXCERPT_MIN_SCORE && entry.skill.body.length > 0)
    .toSorted((left, right) => right.score - left.score);

  for (const { skill } of matchedSkills) {
    const excerptHeading = `\n\n#### Skill Excerpt: ${skill.name} (${skill.relativePath})\n`;
    const remainingBudget =
      maxBytes - utf8ByteLength(currentBlock) - utf8ByteLength(excerptHeading);
    const excerptCap = Math.min(DELEGATED_ROOT_SKILL_EXCERPT_MAX_BYTES, remainingBudget);
    if (excerptCap < 96) break;
    const marker = `[...truncated; read ${skill.relativePath} via ec_ws_read if needed]`;
    const truncatedBody = truncateUtf8OnLineBoundary(skill.body, excerptCap, marker).text;
    const nextCandidate = `${currentBlock}${excerptHeading}${truncatedBody}`;
    if (utf8ByteLength(nextCandidate) > maxBytes) break;
    currentBlock = nextCandidate;
  }

  return currentBlock;
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderPreinjectedContext(
  root: string,
  snapshot: CachedRootSnapshot,
  task: string,
): string | undefined {
  const openTag = `<preinjected_workspace_context root="${escapeXmlAttribute(root)}">\n`;
  const closeTag = "\n</preinjected_workspace_context>";
  const wrapperBytes = utf8ByteLength(openTag) + utf8ByteLength(closeTag);
  const innerBudget = DELEGATED_ROOT_CONTEXT_MAX_BYTES - wrapperBytes;
  if (innerBudget <= 0) return undefined;

  const taskSignals = extractTextSignals(task);
  const normalizedRoot = normalizeCandidatePath(root);
  const taskPaths = new Set(taskSignals.filenames);
  for (const path of taskSignals.paths) {
    if (path === normalizedRoot) continue;
    taskPaths.add(
      normalizedRoot !== null && path.startsWith(`${normalizedRoot}/`)
        ? path.slice(normalizedRoot.length + 1)
        : path,
    );
  }
  const delegatedRole = delegatedRoleFromPrompt(task);
  const role =
    delegatedRole === "implementation"
      ? "coder"
      : delegatedRole === "review"
        ? "reviewer"
        : delegatedRole === "design"
          ? "designer"
          : isLessonRole(delegatedRole)
            ? delegatedRole
            : undefined;
  const skillsSection = buildSkillsSection(snapshot.skills, task, SKILLS_SECTION_MAX_BYTES);
  const lessonsSection = buildLessonsSection(
    snapshot.lessons,
    taskSignals,
    taskPaths,
    role,
    DELEGATED_ROOT_LESSONS_MAX_BYTES,
  );

  const tailSections = [skillsSection, lessonsSection].filter(
    (section): section is string => section !== null && section.length > 0,
  );
  const tailText = tailSections.join("\n\n");
  const tailBytes = tailText.length > 0 ? utf8ByteLength(tailText) : 0;

  let agentsSection: string | null = null;
  if (snapshot.agentsRaw !== null && snapshot.agentsRaw.trim().length > 0) {
    const agentsHeader = "### AGENTS.md\n";
    const joinerBytes = tailBytes > 0 ? 2 : 0;
    const availableForAgentsBody = Math.min(
      DELEGATED_ROOT_AGENTS_MAX_BYTES,
      innerBudget - tailBytes - joinerBytes - utf8ByteLength(agentsHeader),
    );
    if (availableForAgentsBody > utf8ByteLength(DELEGATED_ROOT_TRUNCATION_MARKER)) {
      const sliced = truncateUtf8OnLineBoundary(snapshot.agentsRaw, availableForAgentsBody);
      agentsSection = `${agentsHeader}${sliced.text}`;
    }
  }

  const allSections = [agentsSection, ...tailSections].filter(
    (section): section is string => section !== null && section.length > 0,
  );
  if (allSections.length === 0) return undefined;

  let inner = allSections.join("\n\n");
  if (utf8ByteLength(inner) > innerBudget) {
    inner = truncateUtf8OnLineBoundary(inner, innerBudget).text;
  }
  return `${openTag}${inner}${closeTag}`;
}

const statRegularFile = (fileSystem: FileSystem.FileSystem, targetPath: string) =>
  fileSystem.stat(targetPath).pipe(
    Effect.map((info): FileStamp | null =>
      info.type === "File"
        ? {
            mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? null,
            size: Number(info.size),
          }
        : null,
    ),
    Effect.catchCause(() => Effect.succeed(null)),
  );

const readOptionalFileString = (fileSystem: FileSystem.FileSystem, targetPath: string) =>
  fileSystem.readFileString(targetPath).pipe(Effect.catchCause(() => Effect.succeed(null)));

export interface DelegatedRootContextLoader {
  readonly load: (input: {
    readonly root: string;
    readonly task: string;
  }) => Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path>;
}

export function createDelegatedRootContextLoader(options?: {
  readonly maxCachedRoots?: number | undefined;
}): DelegatedRootContextLoader {
  const maxCachedRoots = Math.max(1, options?.maxCachedRoots ?? DEFAULT_MAX_CACHED_ROOTS);
  const cache = new Map<string, CachedRootSnapshot>();

  const loadSnapshot = Effect.fn("DelegatedRootContext.loadSnapshot")(function* (root: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const rootKey = normalizeProjectPathForComparison(root);
    const previous = cache.get(rootKey);

    const agentsPath = path.join(root, "AGENTS.md");
    const lessonsPath = path.join(root, ".agents", "lessons.md");
    const skillsDir = path.join(root, ".agents", "skills");

    const agentsStamp = yield* statRegularFile(fileSystem, agentsPath);
    const agentsRaw =
      previous !== undefined && sameStamp(previous.agentsStamp, agentsStamp)
        ? previous.agentsRaw
        : agentsStamp !== null
          ? yield* readOptionalFileString(fileSystem, agentsPath)
          : null;

    const lessonsStamp = yield* statRegularFile(fileSystem, lessonsPath);
    let lessons: ReadonlyArray<ParsedRootLesson>;
    if (previous !== undefined && sameStamp(previous.lessonsStamp, lessonsStamp)) {
      lessons = previous.lessons;
    } else if (lessonsStamp !== null) {
      const rawLessons = yield* readOptionalFileString(fileSystem, lessonsPath);
      lessons = rawLessons !== null ? parseRootLessons(rawLessons) : [];
    } else {
      lessons = [];
    }

    const skillDirNames = yield* fileSystem.readDirectory(skillsDir).pipe(
      Effect.map((entries) => entries.toSorted((left, right) => left.localeCompare(right))),
      Effect.catchCause(() => Effect.succeed([] as Array<string>)),
    );
    const previousSkillsByDir = new Map(
      (previous?.skills ?? []).map((skill) => [skill.dirName, skill] as const),
    );
    const skills: Array<CachedSkillDoc> = [];
    for (const dirName of skillDirNames) {
      if (dirName.startsWith(".")) continue;
      const skillFilePath = path.join(skillsDir, dirName, "SKILL.md");
      const skillStamp = yield* statRegularFile(fileSystem, skillFilePath);
      if (skillStamp === null) continue;
      const cachedSkill = previousSkillsByDir.get(dirName);
      if (cachedSkill !== undefined && sameStamp(cachedSkill.stamp, skillStamp)) {
        skills.push(cachedSkill);
        continue;
      }
      const rawSkill = yield* readOptionalFileString(fileSystem, skillFilePath);
      if (rawSkill === null) continue;
      const parsed = parseSkillDocument(rawSkill, dirName);
      skills.push({
        dirName,
        relativePath: `.agents/skills/${dirName}/SKILL.md`,
        stamp: skillStamp,
        name: parsed.name,
        description: parsed.description,
        body: parsed.body,
        domainTerms: parsed.domainTerms,
      });
    }

    const snapshot: CachedRootSnapshot = {
      agentsStamp: agentsRaw === null ? null : agentsStamp,
      agentsRaw,
      lessonsStamp,
      lessons,
      skills,
    };

    cache.delete(rootKey);
    cache.set(rootKey, snapshot);
    while (cache.size > maxCachedRoots) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }

    return snapshot;
  });

  const load = Effect.fn("DelegatedRootContext.load")(function* (input: {
    readonly root: string;
    readonly task: string;
  }) {
    const trimmedRoot = input.root.trim();
    if (trimmedRoot.length === 0) return undefined;
    return yield* loadSnapshot(trimmedRoot).pipe(
      Effect.map((snapshot) => renderPreinjectedContext(trimmedRoot, snapshot, input.task)),
      Effect.catchCause(() => Effect.undefined),
    );
  });

  return { load };
}
