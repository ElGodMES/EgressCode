import {
  AdaptiveExecutionDecision,
  type CompletionReceiptSummary,
  OrchestratorMcpDelegateTaskInput,
  type OrchestrationV2Run,
  type OrchestrationV2ScratchpadEntry,
  type OrchestrationV2ThreadScratchpadItem,
  type ScratchpadEntryKind,
  type UsageSaverSettings,
} from "@egresscode/contracts";
import { resolveAdaptiveContextByteBudget } from "@egresscode/provider-core/adaptiveRouter";
import {
  isAbsolutePath,
  isWindowsAbsolutePath,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
} from "@egresscode/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as ExecutionTelemetryMonitor from "../orchestration-v2/ExecutionTelemetryMonitor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  listTeamCompletionReceipts,
  queryScratchpadRelevant,
  readTeamChecklist,
  readTeamScratchpad,
  type TeamScratchpadScope,
} from "../teamScratchpadStore.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import {
  delegatedRoleFromPrompt,
  isIndependentReviewerRole,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
} from "./delegatedTaskModes.ts";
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
import { ReviewToolkit } from "./toolkits/review/tools.ts";
import { ScratchpadToolkit } from "./toolkits/scratchpad/tools.ts";
import { WorkspaceToolkit } from "./toolkits/workspace/tools.ts";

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
const AGENTS_OUTLINE_RESERVE_BYTES = 600;
const OPERATIONAL_HEADING_RE =
  /\b(?:command|quick ref|script|build|test|verif|check|lint|rule|safety|guardrail|hurt yourself|convention|invariant|surface|architect|how it works|where code lives|monorepo|repo|package|layout|map|structure|setup|workflow|eval)/i;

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
  readonly agents: AgentsDocument | null;
  readonly lessonsStamp: FileStamp | null;
  readonly lessons: ReadonlyArray<ParsedRootLesson>;
  readonly skills: ReadonlyArray<CachedSkillDoc>;
}

interface AgentsHeading {
  readonly start: number;
  readonly title: string;
}

interface AgentsRange extends AgentsHeading {
  readonly end: number;
}

interface AgentsSection extends AgentsRange {
  readonly tier: 0 | 1 | 2;
  readonly subsections: ReadonlyArray<AgentsHeading>;
}

interface AgentsDocument {
  readonly text: string;
  readonly lines: ReadonlyArray<string>;
  readonly sections: ReadonlyArray<AgentsSection>;
  readonly byteOffsets: ReadonlyArray<number>;
  readonly openFenceEnds: ReadonlySet<number>;
}

function parseAgentsDocument(raw: string): AgentsDocument {
  const text = raw.replace(/\r\n/g, "\n");
  const lines = text.replace(/\n$/, "").split("\n");
  const byteOffsets = [0];
  const openFenceEnds = new Set<number>();
  const sections: Array<AgentsSection> = [];
  let current: { start: number; title: string; tier: 0 | 1 | 2; subsections: AgentsHeading[] } = {
    start: 0,
    title: "Preamble",
    tier: 0,
    subsections: [],
  };
  let fence: string | undefined;
  let hasSections = false;
  for (const [index, line] of lines.entries()) {
    byteOffsets.push(byteOffsets[index]! + utf8ByteLength(line) + 1);
    const delimiter = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== undefined) {
      if (
        delimiter !== null &&
        delimiter[1]!.startsWith(fence) &&
        delimiter[2]!.trim().length === 0
      ) {
        fence = undefined;
      } else {
        openFenceEnds.add(index + 1);
      }
      continue;
    }
    if (delimiter !== null) {
      fence = delimiter[1]!;
      openFenceEnds.add(index + 1);
      continue;
    }
    const heading = /^ {0,3}(#{2,3})[ \t]+(.+?)\s*$/.exec(line);
    if (heading === null) continue;
    const title = `${heading[1]} ${heading[2]!.replace(/[ \t]+#+$/, "")}`;
    if (heading[1] === "###") {
      current.subsections.push({ start: index, title });
      continue;
    }
    hasSections = true;
    if (current.start < index) sections.push({ ...current, end: index });
    current = {
      start: index,
      title,
      tier: OPERATIONAL_HEADING_RE.test(heading[2]!) ? 1 : 2,
      subsections: [],
    };
  }
  if (hasSections) sections.push({ ...current, end: lines.length });
  return { text, lines, sections, byteOffsets, openFenceEnds };
}

function renderOmittedAgentsOutline(omitted: ReadonlyArray<AgentsRange>, maxBytes: number): string {
  const header = `${DELEGATED_ROOT_TRUNCATION_MARKER}\n\n#### Omitted AGENTS.md sections`;
  const entries = omitted.map(({ title, start, end }) => `\n- ${title} (L${start + 1}-${end})`);
  const full = header + entries.join("");
  if (utf8ByteLength(full) <= maxBytes) return full;
  const overflow = "\n- Read AGENTS.md for additional omitted headings.";
  let outline = header;
  for (const entry of entries) {
    if (utf8ByteLength(outline + entry + overflow) > maxBytes) break;
    outline += entry;
  }
  return utf8ByteLength(outline + overflow) <= maxBytes
    ? outline + overflow
    : DELEGATED_ROOT_TRUNCATION_MARKER;
}

function renderAgentsDocument(document: AgentsDocument, maxBytes: number): string {
  if (utf8ByteLength(document.text) <= maxBytes) return document.text;
  if (document.sections.length === 0) {
    return truncateUtf8OnLineBoundary(document.text, maxBytes).text;
  }

  const outlineBudget = Math.min(
    AGENTS_OUTLINE_RESERVE_BYTES,
    utf8ByteLength(renderOmittedAgentsOutline(document.sections, AGENTS_OUTLINE_RESERVE_BYTES)),
  );
  let remaining = Math.max(0, maxBytes - outlineBudget - 2);
  const selected: Array<AgentsRange> = [];
  const omitted: Array<AgentsRange> = [];
  const oversizedOperational: Array<AgentsRange> = [];
  const rangeBytes = (start: number, end: number) =>
    document.byteOffsets[end]! - document.byteOffsets[start]!;
  const select = (range: AgentsRange) => {
    const bytes = rangeBytes(range.start, range.end);
    if (bytes > remaining || document.openFenceEnds.has(range.end)) return false;
    selected.push(range);
    remaining -= bytes;
    return true;
  };

  const selectSection = (section: AgentsSection) => {
    if (select(section)) return true;
    if (section.subsections.length === 0) {
      if (section.tier < 2) oversizedOperational.push(section);
      omitted.push(section);
      return false;
    }
    const parts = [section, ...section.subsections]
      .map(({ start, title }, index) => ({
        start,
        title,
        end: section.subsections[index]?.start ?? section.end,
      }))
      .filter(({ start, end }) => start < end);
    const skipped = parts.filter((part) => !select(part));
    const omittedParts = skipped.length === parts.length ? [section] : skipped;
    omitted.push(...omittedParts);
    if (section.tier < 2) oversizedOperational.push(...omittedParts);
    return parts.some(
      (part) =>
        !skipped.includes(part) &&
        document.lines.slice(part.start + 1, part.end).some((line) => line.trim().length > 0),
    );
  };

  let keptOperational = false;
  for (const section of document.sections) {
    if (section.tier === 2) continue;
    if (selectSection(section) && section.tier === 1) keptOperational = true;
  }
  if (!keptOperational) {
    for (const range of oversizedOperational) {
      let end = range.start;
      for (let cursor = range.start + 1; cursor <= range.end; cursor += 1) {
        if (rangeBytes(range.start, cursor) > remaining) break;
        if (!document.openFenceEnds.has(cursor)) end = cursor;
      }
      if (end === range.start || !select({ ...range, end })) continue;
      omitted[omitted.indexOf(range)] = { ...range, start: end };
      break;
    }
  }
  for (const section of document.sections) {
    if (section.tier === 2) selectSection(section);
  }

  const body = selected
    .sort((left, right) => left.start - right.start)
    .map(({ start, end }) => document.lines.slice(start, end).join("\n"))
    .join("\n")
    .trimEnd();
  const prefix = body.length > 0 ? `${body}\n\n` : "";
  omitted.sort((left, right) => left.start - right.start);
  return prefix + renderOmittedAgentsOutline(omitted, maxBytes - utf8ByteLength(prefix));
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
  "ec",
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
  for (const match of positiveText.matchAll(/[A-Za-z][A-Za-z0-9_]{2,}/g)) {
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

function findAllowedRootMentionIndex(task: string, root: string): number | undefined {
  const normalized = normalizeProjectPathForDispatch(root);
  const windows = isWindowsAbsolutePath(normalized);
  const pattern = windows
    ? normalized
        .replace(/[/\\]+$/, "")
        .split(/[/\\]+/)
        .map(escapeRegExp)
        .join("[/\\\\]+")
    : escapeRegExp(normalized);
  const separators = windows ? "/\\\\" : "/";
  const boundary = new RegExp(
    `(?:^|[\\s=\`"'(,[{<;:])(${pattern})(?=$|[\\s\`"'.,;:!?)\\]}>${separators}])`,
    windows ? "i" : "",
  );
  const match = boundary.exec(task);
  return match === null ? undefined : match.index + match[0].length - match[1]!.length;
}

/**
 * The workspace root a thread bound at launch (`workspacePreparation.type: "root"`). The
 * earliest bound run wins; `undefined` means no run carries a root binding, and `null` means
 * the earliest bound run's root is unusable (relative or missing), which stops lineage walks.
 */
export function boundRunWorkspaceRoot(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "ordinal" | "workspacePreparation">>,
): string | null | undefined {
  let bound: { ordinal: number; root: string | null } | null = null;
  for (const run of runs) {
    const prep = run.workspacePreparation;
    if (prep === undefined || prep.type !== "root") continue;
    if (bound === null || run.ordinal < bound.ordinal) {
      const root = prep.root?.trim();
      bound = {
        ordinal: run.ordinal,
        root: root !== undefined && root.length > 0 && isAbsolutePath(root) ? root : null,
      };
    }
  }
  return bound === null ? undefined : bound.root;
}

export function resolveWorkspaceTargetRoot(input: {
  readonly task: string;
  readonly worktreeRoot?: string | null | undefined;
  readonly boundRoot?: string | null | undefined;
  readonly pinnedRoot?: string | null | undefined;
  readonly projectRoot?: string | null | undefined;
  readonly additionalRoots?: ReadonlyArray<string> | undefined;
  readonly homeRoot?: string | null | undefined;
  readonly allowHomeFallback?: boolean | undefined;
}): string | undefined {
  // A pinned active worktree checkout is authoritative; task text cannot retarget it.
  const pinned = input.pinnedRoot?.trim();
  if (pinned !== undefined && pinned.length > 0 && isAbsolutePath(pinned)) {
    return pinned;
  }

  const worktreeRoot = input.worktreeRoot?.trim();
  const boundRoot = input.boundRoot?.trim();
  const projectRoot = input.projectRoot?.trim();
  const trimmedHome = input.homeRoot?.trim();
  const validHomeRoot =
    trimmedHome !== undefined && trimmedHome.length > 0 && isAbsolutePath(trimmedHome)
      ? trimmedHome
      : undefined;
  const normalizedHomeKey =
    validHomeRoot !== undefined ? normalizeProjectPathForComparison(validHomeRoot) : undefined;
  const attachedDefault = worktreeRoot || boundRoot || projectRoot;
  const defaultRoot =
    attachedDefault || (input.allowHomeFallback !== false ? validHomeRoot : undefined);
  if (!defaultRoot) return undefined;

  const blockHomeOverride =
    normalizedHomeKey !== undefined &&
    normalizeProjectPathForComparison(defaultRoot) !== normalizedHomeKey;

  const seen = new Set<string>();
  let bestRoot = defaultRoot;
  let bestIndex = Number.POSITIVE_INFINITY;
  let bestLength = 0;
  for (const candidate of [defaultRoot, projectRoot, ...(input.additionalRoots ?? [])]) {
    const root = candidate?.trim();
    if (!root || !isAbsolutePath(root)) continue;
    const key = normalizeProjectPathForComparison(root);
    if (blockHomeOverride && key === normalizedHomeKey) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    const index = findAllowedRootMentionIndex(input.task, root);
    if (
      index !== undefined &&
      (index < bestIndex || (index === bestIndex && root.length > bestLength))
    ) {
      bestRoot = root;
      bestIndex = index;
      bestLength = root.length;
    }
  }
  return bestRoot;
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
  for (const match of task.matchAll(/[A-Za-z][A-Za-z0-9_]{2,}/g)) {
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

export const ORCHESTRATOR_PREINJECTED_TOOL_NAMES = [
  "delegate_task",
  "ec_checklist",
  "ec_scratchpad",
  "ec_diff",
  "ec_verify",
] as const;

type CompactJsonSchema = Record<string, unknown>;

function resolveJsonSchemaRef(
  ref: string,
  defs: Readonly<Record<string, unknown>>,
): CompactJsonSchema | undefined {
  const prefix = ref.startsWith("#/$defs/")
    ? "#/$defs/"
    : ref.startsWith("#/definitions/")
      ? "#/definitions/"
      : undefined;
  if (prefix === undefined) return undefined;
  const target = defs[ref.slice(prefix.length)];
  return Predicate.isObject(target) ? (target as CompactJsonSchema) : undefined;
}

function formatCompactPrimitiveType(typeName: string): string {
  return typeName === "integer" ? "int" : typeName;
}

function hasTopLevelUnion(typeText: string): boolean {
  let depth = 0;
  for (const ch of typeText) {
    if (ch === "{" || ch === "(" || ch === "<") depth += 1;
    else if (ch === "}" || ch === ")" || ch === ">") depth = Math.max(0, depth - 1);
    else if (ch === "|" && depth === 0) return true;
  }
  return false;
}

function formatCompactSchemaType(
  schema: unknown,
  defs: Readonly<Record<string, unknown>>,
  seenRefs: ReadonlySet<string>,
  depth: number,
): string {
  if (!Predicate.isObject(schema)) return "unknown";
  const node = schema as CompactJsonSchema;
  if (typeof node.$ref === "string") {
    if (seenRefs.has(node.$ref)) return "object";
    const resolved = resolveJsonSchemaRef(node.$ref, defs);
    if (resolved !== undefined) {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(node.$ref);
      return formatCompactSchemaType(resolved, defs, nextSeen, depth);
    }
    return "object";
  }
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return node.enum.map((value) => JSON.stringify(value)).join("|");
  }
  if ("const" in node) {
    return JSON.stringify(node.const);
  }
  const unionBranches = Array.isArray(node.anyOf)
    ? node.anyOf
    : Array.isArray(node.oneOf)
      ? node.oneOf
      : undefined;
  if (unionBranches !== undefined && unionBranches.length > 0) {
    const formatted = [
      ...new Set(
        unionBranches.map((branch) => formatCompactSchemaType(branch, defs, seenRefs, depth)),
      ),
    ];
    return formatted.join("|");
  }
  if (node.type === "array") {
    const itemType = formatCompactSchemaType(node.items, defs, seenRefs, depth + 1);
    return hasTopLevelUnion(itemType) ? `(${itemType})[]` : `${itemType}[]`;
  }
  if (node.type === "object" || Predicate.isObject(node.properties)) {
    if (Predicate.isObject(node.properties)) {
      const entries = Object.entries(node.properties);
      if (entries.length === 0) return "{}";
      if (depth >= 3) return "object";
      const required = new Set(
        Array.isArray(node.required)
          ? node.required.filter((entry): entry is string => typeof entry === "string")
          : [],
      );
      const ordered = [
        ...entries.filter(([name]) => required.has(name)),
        ...entries.filter(([name]) => !required.has(name)),
      ];
      const fields = ordered.map(
        ([name, property]) =>
          `${name}${required.has(name) ? "" : "?"}:${formatCompactSchemaType(property, defs, seenRefs, depth + 1)}`,
      );
      return `{${fields.join(",")}}`;
    }
    if (Predicate.isObject(node.additionalProperties)) {
      const valueType = formatCompactSchemaType(
        node.additionalProperties,
        defs,
        seenRefs,
        depth + 1,
      );
      return `Record<string,${valueType}>`;
    }
    return "object";
  }
  if (typeof node.type === "string") {
    return formatCompactPrimitiveType(node.type);
  }
  if (Array.isArray(node.type) && node.type.length > 0) {
    return node.type
      .filter((entry): entry is string => typeof entry === "string")
      .map(formatCompactPrimitiveType)
      .join("|");
  }
  return "unknown";
}

export function formatCompactToolSignature(name: string, inputSchema: unknown): string {
  if (!Predicate.isObject(inputSchema)) return `${name}()`;
  const root = inputSchema as CompactJsonSchema;
  const defs = Predicate.isObject(root.$defs)
    ? (root.$defs as Readonly<Record<string, unknown>>)
    : Predicate.isObject(root.definitions)
      ? (root.definitions as Readonly<Record<string, unknown>>)
      : {};
  const properties = Predicate.isObject(root.properties) ? Object.entries(root.properties) : [];
  const required = new Set(
    Array.isArray(root.required)
      ? root.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const ordered = [
    ...properties.filter(([prop]) => required.has(prop)),
    ...properties.filter(([prop]) => !required.has(prop)),
  ];
  const params = ordered.map(
    ([prop, schema]) =>
      `${prop}${required.has(prop) ? "" : "?"}:${formatCompactSchemaType(schema, defs, new Set(), 0)}`,
  );
  return `${name}(${params.join(", ")})`;
}

// Avoids importing OrchestratorToolkit here, which pulls OrchestratorMcpService into a cycle.
const DELEGATE_TASK_SIGNATURE_TOOL = Tool.make("delegate_task", {
  parameters: OrchestratorMcpDelegateTaskInput,
});

const ORCHESTRATOR_SIGNATURE_TOOLS: Readonly<
  Record<(typeof ORCHESTRATOR_PREINJECTED_TOOL_NAMES)[number], Tool.Any>
> = {
  delegate_task: DELEGATE_TASK_SIGNATURE_TOOL,
  ec_checklist: ScratchpadToolkit.tools.ec_checklist,
  ec_scratchpad: ScratchpadToolkit.tools.ec_scratchpad,
  ec_diff: WorkspaceToolkit.tools.ec_diff,
  ec_verify: ReviewToolkit.tools.ec_verify,
};

let cachedOrchestratorToolSignaturesSection: string | undefined;

export function buildOrchestratorToolSignaturesSection(): string {
  if (cachedOrchestratorToolSignaturesSection === undefined) {
    const lines = ORCHESTRATOR_PREINJECTED_TOOL_NAMES.map(
      (name) =>
        `- \`${formatCompactToolSignature(name, advertisedJsonSchema(ORCHESTRATOR_SIGNATURE_TOOLS[name]))}\``,
    );
    cachedOrchestratorToolSignaturesSection = [
      "### eccode Tool Signatures",
      "Required params omit `?`; optional params end with `?`.",
      ...lines,
    ].join("\n");
  }
  return cachedOrchestratorToolSignaturesSection;
}

const ORCHESTRATOR_TOOL_MAP_SECTION = [
  "### Native -> eccode Tool Map",
  "- Delegate/track -> `eccode.delegate_task` (`title`), `eccode.task_status`, `eccode.task_cancel`.",
  '- Team state -> `eccode.ec_scratchpad` (`action: "append"`), `eccode.ec_checklist`, `eccode.ec_build_hint`.',
  "- Diff/verify -> `eccode.ec_diff`, `eccode.ec_verify`.",
].join("\n");

function renderPreinjectedContext(
  root: string,
  snapshot: CachedRootSnapshot,
  { task, role, fallbackRoot }: DelegatedRootContextLoadInput,
): string | undefined {
  const openTag = `<preinjected_workspace_context root="${escapeXmlAttribute(root)}">\n`;
  const closeTag = "\n</preinjected_workspace_context>";
  const wrapperBytes = utf8ByteLength(openTag) + utf8ByteLength(closeTag);
  const innerBudget = DELEGATED_ROOT_CONTEXT_MAX_BYTES - wrapperBytes;
  if (innerBudget <= 0) return undefined;

  const taskSignals = extractTextSignals(task);
  const normalizedRoot = normalizeCandidatePath(root);
  const normalizedFallbackRoot =
    fallbackRoot !== undefined && fallbackRoot.trim().length > 0
      ? normalizeCandidatePath(fallbackRoot.trim())
      : null;
  const taskPaths = new Set(taskSignals.filenames);
  for (const path of taskSignals.paths) {
    if (path === normalizedRoot || path === normalizedFallbackRoot) continue;
    if (normalizedRoot !== null && path.startsWith(`${normalizedRoot}/`)) {
      taskPaths.add(path.slice(normalizedRoot.length + 1));
    } else if (normalizedFallbackRoot !== null && path.startsWith(`${normalizedFallbackRoot}/`)) {
      taskPaths.add(path.slice(normalizedFallbackRoot.length + 1));
    } else {
      taskPaths.add(path);
    }
  }
  const delegatedRole = delegatedRoleFromPrompt(task);
  const inferredRole =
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
    role ?? inferredRole,
    DELEGATED_ROOT_LESSONS_MAX_BYTES,
  );
  const toolMapSection = role === "orchestrator" ? ORCHESTRATOR_TOOL_MAP_SECTION : null;
  const toolSignaturesSection =
    role === "orchestrator" ? buildOrchestratorToolSignaturesSection() : null;

  const tailSections = [
    skillsSection,
    lessonsSection,
    toolMapSection,
    toolSignaturesSection,
  ].filter((section): section is string => section !== null && section.length > 0);
  const tailText = tailSections.join("\n\n");
  const tailBytes = tailText.length > 0 ? utf8ByteLength(tailText) : 0;

  let agentsSection: string | null = null;
  if (snapshot.agents !== null && snapshot.agents.text.trim().length > 0) {
    const agentsHeader = "### AGENTS.md\n";
    const joinerBytes = tailBytes > 0 ? 2 : 0;
    const availableForAgentsBody = Math.min(
      DELEGATED_ROOT_AGENTS_MAX_BYTES,
      innerBudget - tailBytes - joinerBytes - utf8ByteLength(agentsHeader),
    );
    if (availableForAgentsBody > utf8ByteLength(DELEGATED_ROOT_TRUNCATION_MARKER)) {
      agentsSection = agentsHeader + renderAgentsDocument(snapshot.agents, availableForAgentsBody);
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

interface DelegatedRootContextLoadInput {
  readonly root: string;
  readonly fallbackRoot?: string | undefined;
  readonly task: string;
  readonly role?: LessonRole | undefined;
}

export interface DelegatedRootContextLoader {
  readonly load: (
    input: DelegatedRootContextLoadInput,
  ) => Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path>;
}

const REVIEWER_ALLOWED_SCRATCHPAD_KINDS: ReadonlySet<ScratchpadEntryKind> = new Set([
  "verified_fact",
  "constraint",
  "decision",
  "file_ref",
]);

const TASK_FILE_PATH_RE =
  /(?:^|[\s`"'([])((?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+\.[a-zA-Z0-9]{1,12})\b/g;

function extractTaskFilePaths(
  task: string,
  explicitFiles?: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const collected: Array<string> = [];
  const push = (candidate: string) => {
    const trimmed = candidate.trim();
    if (trimmed.length === 0) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(trimmed);
  };
  for (const file of explicitFiles ?? []) push(file);
  for (const match of task.matchAll(TASK_FILE_PATH_RE)) {
    const captured = match[1];
    if (captured !== undefined) push(captured);
    if (collected.length >= 24) break;
  }
  return collected;
}

const ScratchpadIndexAdaptiveDecisionJson = Schema.fromJsonString(
  Schema.Struct({
    adaptiveDecision: Schema.optionalKey(AdaptiveExecutionDecision),
  }),
);
const decodeScratchpadIndexAdaptiveDecision = Schema.decodeUnknownOption(
  ScratchpadIndexAdaptiveDecisionJson,
);

const readTeamAdaptiveDecision = Effect.fn("DelegatedRootContext.readTeamAdaptiveDecision")(
  function* (teamScope: TeamScratchpadScope) {
    const configOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const threadsOption = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    if (Option.isSome(configOption) && Option.isSome(threadsOption)) {
      const fromStore = yield* readTeamScratchpad(teamScope.teamThreadId, { limit: 1 }).pipe(
        Effect.provideService(ServerConfig.ServerConfig, configOption.value),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threadsOption.value),
        Effect.map((page) => page.adaptiveDecision),
        Effect.catchCause(() => Effect.undefined),
      );
      if (fromStore !== undefined) return fromStore;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const raw = yield* readOptionalFileString(
      fileSystem,
      path.join(teamScope.dir, "scratchpad-index.json"),
    );
    if (raw === null || raw.trim().length === 0) return undefined;
    return Option.getOrUndefined(decodeScratchpadIndexAdaptiveDecision(raw))?.adaptiveDecision;
  },
);

function filterReviewerScratchpadEntries(
  entries: ReadonlyArray<OrchestrationV2ScratchpadEntry>,
  maxBytes: number,
): string {
  const allowed = entries.filter(
    (entry) =>
      entry.metadata !== undefined && REVIEWER_ALLOWED_SCRATCHPAD_KINDS.has(entry.metadata.kind),
  );
  if (allowed.length === 0 || maxBytes <= 0) return "";
  const lines: Array<string> = [];
  let remaining = maxBytes;
  for (const entry of allowed) {
    const text = entry.text.trim();
    if (text.length === 0) continue;
    const sep = lines.length > 0 ? 2 : 0;
    const bytes = utf8ByteLength(text);
    if (bytes + sep > remaining) {
      if (lines.length === 0) {
        lines.push(truncateUtf8OnLineBoundary(text, remaining, "[...truncated]").text);
      }
      break;
    }
    lines.push(text);
    remaining -= bytes + sep;
  }
  return lines.join("\n\n");
}

function formatChecklistItemLine(
  item: OrchestrationV2ThreadScratchpadItem,
  independentReviewer: boolean,
): string {
  const ownerPart = !independentReviewer && item.owner ? ` (${item.owner})` : "";
  const details: Array<string> = [];
  if (item.files !== undefined && item.files.length > 0) {
    details.push(`files=[${item.files.slice(0, 8).join(", ")}]`);
  }
  if (item.verifyCmd !== undefined && item.verifyCmd.trim().length > 0) {
    details.push(`verifyCmd=${item.verifyCmd.trim()}`);
  }
  if (item.acceptanceCriteria !== undefined && item.acceptanceCriteria.trim().length > 0) {
    details.push(`acceptanceCriteria=${item.acceptanceCriteria.trim()}`);
  }
  if (independentReviewer && item.baseSha !== undefined && item.baseSha.trim().length > 0) {
    details.push(`baseSha=${item.baseSha.trim().slice(0, 12)}`);
  }
  if (
    independentReviewer &&
    item.verificationEvidence !== undefined &&
    item.verificationEvidence.length > 0
  ) {
    const evidenceSummary = item.verificationEvidence
      .slice(-3)
      .map((ev) => `${ev.kind}:${ev.passed ? "pass" : "fail"}`)
      .join(",");
    details.push(`evidence=[${evidenceSummary}]`);
  }
  const suffix = details.length === 0 ? "" : ` | ${details.join("; ")}`;
  return `- [${item.status}] ${item.id}${ownerPart} ${item.text}${suffix}`;
}

function formatVerificationReceiptsSection(
  receipts: ReadonlyArray<CompletionReceiptSummary>,
  maxBytes: number,
): string {
  if (receipts.length === 0 || maxBytes <= 0) return "";
  const lines = receipts.slice(-8).map((receipt) => {
    const checks =
      receipt.checks.length === 0
        ? ""
        : ` checks=[${receipt.checks.map((c) => `${c.source}:exit=${c.exitCode},err=${c.errorCount}`).join("; ")}]`;
    const shaRange =
      receipt.baseSha || receipt.headSha
        ? ` sha=${(receipt.baseSha ?? "?").slice(0, 8)}..${(receipt.headSha ?? "?").slice(0, 8)}`
        : "";
    const files =
      receipt.files.length === 0 ? "" : ` files=[${receipt.files.slice(0, 10).join(", ")}]`;
    const itemTag = receipt.checklistItemId ? ` (${receipt.checklistItemId})` : "";
    return `- ${receipt.taskId}${itemTag} status=${receipt.status}${shaRange}${files} (+${receipt.additions}/-${receipt.deletions})${checks}`;
  });
  return `Verification Receipts:\n${truncateUtf8OnLineBoundary(lines.join("\n"), maxBytes, "[...more verification receipts]").text}`;
}

export const loadPreinjectedRootContext = Effect.fn(
  "DelegatedRootContext.loadPreinjectedRootContext",
)(function* (
  loader: DelegatedRootContextLoader,
  input: Omit<DelegatedRootContextLoadInput, "root"> & {
    readonly root: string | undefined;
    readonly teamScope?: TeamScratchpadScope;
    readonly delegatedRole?: string | undefined;
    readonly adaptiveDecision?: AdaptiveExecutionDecision | undefined;
    readonly usageSaver?: UsageSaverSettings | undefined;
    readonly contextWindowTokens?: number | null | undefined;
    readonly taskFiles?: ReadonlyArray<string> | undefined;
    readonly omitEmptyTeamState?: boolean | undefined;
  },
) {
  const workspaceContext =
    input.root === undefined ? undefined : yield* loader.load({ ...input, root: input.root });
  if (input.teamScope === undefined) return workspaceContext;

  const teamScope = input.teamScope;
  const adaptiveDecision = input.adaptiveDecision ?? (yield* readTeamAdaptiveDecision(teamScope));
  const independentReviewer = isIndependentReviewerRole(
    input.delegatedRole ?? input.role,
    input.task,
  );
  const effectiveUsageSaver: UsageSaverSettings | undefined =
    input.usageSaver ??
    (adaptiveDecision !== undefined
      ? { mode: adaptiveDecision.usageSaverMode, preserveVerificationQuality: true }
      : undefined);
  const adaptiveBudgetBytes =
    adaptiveDecision !== undefined
      ? resolveAdaptiveContextByteBudget({
          resolvedMode: adaptiveDecision.resolvedMode,
          activatedCapabilities: adaptiveDecision.activatedCapabilities,
          ...(effectiveUsageSaver === undefined ? {} : { usageSaver: effectiveUsageSaver }),
          ...(input.contextWindowTokens === undefined
            ? {}
            : { contextWindowTokens: input.contextWindowTokens }),
          baseBudgetBytes: 4_096,
        })
      : 4_096;

  const canonicalRoot =
    input.root !== undefined ? normalizeProjectPathForDispatch(input.root) : undefined;
  const taskFiles = extractTaskFilePaths(input.task, input.taskFiles);
  const scratchpadQueryBudget = Math.max(
    1_024,
    independentReviewer ? Math.max(adaptiveBudgetBytes * 2, 4_096) : adaptiveBudgetBytes,
  );
  const [checklist, scratchpad, receipts] = yield* Effect.all(
    [
      readTeamChecklist(teamScope),
      queryScratchpadRelevant(teamScope, {
        root: canonicalRoot,
        files: taskFiles.length > 0 ? taskFiles : undefined,
        query: input.task.trim().slice(0, 500) || undefined,
        limit: independentReviewer ? 30 : 10,
        maxBytes: scratchpadQueryBudget,
        includeStale: false,
        excludeHypotheses: independentReviewer,
      }),
      independentReviewer
        ? listTeamCompletionReceipts(teamScope).pipe(Effect.catchCause(() => Effect.succeed([])))
        : Effect.succeed([] as ReadonlyArray<CompletionReceiptSummary>),
    ],
    { concurrency: 3 },
  );

  // Mode A (native with no activated coordination capabilities and empty state):
  // omit <preinjected_team_state> bloat completely.
  if (
    adaptiveDecision !== undefined &&
    adaptiveDecision.resolvedMode === "native" &&
    adaptiveDecision.activatedCapabilities.length === 0 &&
    checklist.items.length === 0 &&
    !scratchpad.exists
  ) {
    return workspaceContext;
  }

  const workspace =
    workspaceContext ??
    (input.root === undefined
      ? undefined
      : `<preinjected_workspace_context root="${escapeXmlAttribute(input.root)}" />`);

  const sectionBudget = Math.max(1_024, adaptiveBudgetBytes);
  const items = checklist.items.map((item) => formatChecklistItemLine(item, independentReviewer));
  const scratchpadNotes = independentReviewer
    ? filterReviewerScratchpadEntries(scratchpad.entries, sectionBudget)
    : scratchpad.notes;
  const receiptsSection = independentReviewer
    ? formatVerificationReceiptsSection(receipts, Math.min(2_048, sectionBudget))
    : "";

  const sections = [
    items.length === 0
      ? ""
      : `Checklist:\n${truncateUtf8OnLineBoundary(items.join("\n"), sectionBudget, "[...more checklist items via ec_checklist]").text}`,
    scratchpadNotes.trim().length === 0 ? "" : `Scratchpad:\n${scratchpadNotes}`,
    receiptsSection,
  ].filter(Boolean);
  if (sections.length === 0 && input.omitEmptyTeamState === true) {
    return workspaceContext;
  }
  const state =
    sections.length === 0
      ? '<preinjected_team_state checklist="empty" scratchpad="empty" />'
      : `<preinjected_team_state>\n${sections.join("\n\n")}\n</preinjected_team_state>`;
  const rendered = [
    workspace === undefined ? "" : PREINJECTED_ROOT_CONTEXT_GUIDANCE,
    workspace,
    independentReviewer
      ? "Objective team evidence is included below (peer hypotheses and unverified conclusions omitted for independent review). Verify diffs and commands directly via ec_diff and ec_verify."
      : "Team state is included below. Read ec_checklist or ec_scratchpad again when you need updated or omitted entries.",
    state,
  ]
    .filter(Boolean)
    .join("\n\n");

  const monitorOption = yield* Effect.serviceOption(
    ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
  );
  if (Option.isSome(monitorOption)) {
    yield* monitorOption.value
      .recordContextInjection({
        scopeKey: teamScope.teamThreadId,
        bytes: utf8ByteLength(rendered),
      })
      .pipe(Effect.ignoreCause);
  }

  return rendered;
});

function normalizeLessonDedupKey(lesson: ParsedRootLesson): {
  readonly idKey: string | undefined;
  readonly textKey: string;
} {
  const trimmedId = lesson.id?.trim().toLowerCase();
  return {
    idKey: trimmedId !== undefined && trimmedId.length > 0 ? trimmedId : undefined,
    textKey: lesson.text.trim().toLowerCase(),
  };
}

function mergeRootSnapshots(
  primary: CachedRootSnapshot,
  fallback: CachedRootSnapshot,
): CachedRootSnapshot {
  const hasPrimaryAgents = primary.agents !== null && primary.agents.text.trim().length > 0;
  const agents = hasPrimaryAgents ? primary.agents : fallback.agents;
  const agentsStamp = hasPrimaryAgents ? primary.agentsStamp : fallback.agentsStamp;

  const seenSkillDirs = new Set(primary.skills.map((skill) => skill.dirName.toLowerCase()));
  const skills: Array<CachedSkillDoc> = [...primary.skills];
  for (const skill of fallback.skills) {
    if (seenSkillDirs.has(skill.dirName.toLowerCase())) continue;
    seenSkillDirs.add(skill.dirName.toLowerCase());
    skills.push(skill);
  }
  skills.sort((left, right) => left.dirName.localeCompare(right.dirName));

  const seenLessonIds = new Set<string>();
  const seenLessonTexts = new Set<string>();
  const mergedLessons: Array<ParsedRootLesson> = [];
  const pushUniqueLesson = (lesson: ParsedRootLesson) => {
    const { idKey, textKey } = normalizeLessonDedupKey(lesson);
    if ((idKey !== undefined && seenLessonIds.has(idKey)) || seenLessonTexts.has(textKey)) {
      return;
    }
    if (idKey !== undefined) seenLessonIds.add(idKey);
    seenLessonTexts.add(textKey);
    mergedLessons.push({
      ...lesson,
      index: mergedLessons.length,
    });
  };
  for (const lesson of primary.lessons) {
    pushUniqueLesson(lesson);
  }
  for (const lesson of fallback.lessons) {
    pushUniqueLesson(lesson);
  }

  return {
    agentsStamp,
    agents,
    lessonsStamp: primary.lessonsStamp ?? fallback.lessonsStamp,
    lessons: mergedLessons,
    skills,
  };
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
    let agents: AgentsDocument | null = null;
    if (previous !== undefined && sameStamp(previous.agentsStamp, agentsStamp)) {
      agents = previous.agents;
    } else if (agentsStamp !== null) {
      const raw = yield* readOptionalFileString(fileSystem, agentsPath);
      if (raw !== null) agents = parseAgentsDocument(raw);
    }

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
      agentsStamp: agents === null ? null : agentsStamp,
      agents,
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

  const load = Effect.fn("DelegatedRootContext.load")(function* (
    input: DelegatedRootContextLoadInput,
  ) {
    const trimmedRoot = input.root.trim();
    if (trimmedRoot.length === 0) return undefined;
    const trimmedFallbackRoot = input.fallbackRoot?.trim();
    const shouldMergeFallback =
      trimmedFallbackRoot !== undefined &&
      trimmedFallbackRoot.length > 0 &&
      normalizeProjectPathForComparison(trimmedFallbackRoot) !==
        normalizeProjectPathForComparison(trimmedRoot);
    return yield* Effect.gen(function* () {
      const primary = yield* loadSnapshot(trimmedRoot);
      const snapshot = shouldMergeFallback
        ? mergeRootSnapshots(primary, yield* loadSnapshot(trimmedFallbackRoot))
        : primary;
      return renderPreinjectedContext(trimmedRoot, snapshot, input);
    }).pipe(Effect.catchCause(() => Effect.undefined));
  });

  return { load };
}
