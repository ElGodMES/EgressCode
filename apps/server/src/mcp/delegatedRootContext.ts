import * as NodeUtil from "node:util";

import {
  AdaptiveExecutionDecision,
  type CompletionReceiptSummary,
  OrchestratorMcpDelegateTaskInput,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadScratchpadItem,
  type ProjectId,
  type ProviderInstanceId,
  parseSimMemoryMode,
  SIM_DEFAULT_DOMAIN,
  SIM_MEMORY_DEFAULT_MODE,
  SIM_MEMORY_MODE_ENV,
  SimInjectionPolicy,
  type SimMemoryDomain,
  type SimMemoryMode,
  type SimMemoryRecord,
  simLegacyRecordKey,
  type UsageSaverSettings,
} from "@egresscode/contracts";
import { resolveAdaptiveContextByteBudget } from "@egresscode/provider-core/adaptiveRouter";
import { normalizeDelegatedRole } from "@egresscode/shared/delegatedPrompt";
import {
  isAbsolutePath,
  isNetworkPath,
  isWindowsAbsolutePath,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
  stripSlashPrefixedWindowsDrive,
  workspaceRelativeFilePath,
} from "@egresscode/shared/path";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { Tool } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as ExecutionTelemetryMonitor from "../orchestration-v2/ExecutionTelemetryMonitor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { SimMemoryInjectedRef } from "../persistence/SimMemoryRepository.ts";
import * as SimMemoryService from "../simMemory/SimMemoryService.ts";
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
  PREINJECTED_TEAM_GUIDANCE,
} from "./delegatedTaskModes.ts";
import {
  isLessonRole,
  lessonMatchesPaths,
  lessonMatchesRole,
  lessonSeverityRank,
  type LessonRole,
  type LessonTags,
} from "./toolkits/lesson/tools.ts";
import {
  type LessonEntry,
  type LessonMetadataRecord,
  exactLessonRootPath,
  LESSON_SEED_PATH,
  mergeProjectLessons,
  normalizeLessonPath,
  normalizeLessonText,
  parseLessonsDocument,
  resolveRegisteredProjectLessonPath,
} from "./projectLessonStorage.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { readProjectLessonsSnapshot } from "./projectLessonOverlay.ts";
import { BuildHintToolkit } from "./toolkits/buildHint/tools.ts";
import { ReviewToolkit } from "./toolkits/review/tools.ts";
import { ScratchpadToolkit } from "./toolkits/scratchpad/tools.ts";
import { WorkspaceToolkit } from "./toolkits/workspace/tools.ts";

export const DELEGATED_ROOT_AGENTS_MAX_BYTES = 6_144;
export const DELEGATED_ROOT_SKILL_EXCERPT_MAX_BYTES = 2_048;
export const DELEGATED_ROOT_LESSONS_MAX_BYTES = 3_072;
export const DELEGATED_ROOT_LESSONS_MAX_ENTRIES = 15;
export const DELEGATED_ROOT_CONTEXT_MAX_BYTES = 10_240;
const DELEGATED_ROOT_DEFAULT_INLINE_MAX_BYTES = DELEGATED_ROOT_CONTEXT_MAX_BYTES;
export const DELEGATED_TEAM_STATE_DEFAULT_INLINE_MAX_BYTES = 16_384;
export const DELEGATED_ROOT_SKILL_DESCRIPTION_MAX_BYTES = 320;
const DELEGATED_ROOT_SCRATCHPAD_QUERY_MAX_BYTES = 500;
export const DELEGATED_ROOT_TRUNCATION_MARKER =
  "[...truncated; read remaining lines via ec_ws_read if needed]";

export type ContextPreinjectionStatus = "complete" | "partial" | "missing" | "failed";

export interface DelegatedRootContextCaps {
  readonly inlineMaxBytes: number;
  readonly agentsMaxBytes: number;
  readonly skillsMaxBytes: number;
  readonly skillExcerptMaxBytes: number;
  readonly lessonsMaxBytes: number;
  readonly teamStateMaxBytes?: number | undefined;
}

export interface MarkdownOmittedSection {
  readonly title: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface MarkdownHeadingSliceOptions {
  readonly marker?: string | undefined;
  readonly label?: string | undefined;
  readonly sourcePath?: string | undefined;
  readonly lineOffset?: number | undefined;
  readonly outlineReserveBytes?: number | undefined;
  readonly tocPosition?: "header" | "footer" | undefined;
}

export interface MarkdownHeadingSliceResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly omittedSections: ReadonlyArray<MarkdownOmittedSection>;
}

const SKILLS_SECTION_MAX_BYTES = 3_072;
const SKILL_EXCERPT_MIN_SCORE = 30;
const DEFAULT_MAX_CACHED_ROOTS = 16;
const SINGLE_LESSON_MAX_BYTES = 1_536;
// Keep room for the source pointer without displacing the operational guidance.
const AGENTS_OUTLINE_RESERVE_BYTES = 256;
const SKILL_OUTLINE_RESERVE_BYTES = 192;
const OPERATIONAL_HEADING_RE =
  /\b(?:command|quick ref|script|build|test|verif|check|lint|rule|safety|guardrail|hurt yourself|convention|invariant|surface|architect|how it works|where code lives|monorepo|repo|package|layout|map|structure|setup|workflow|eval)/i;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const catchNonInterruptCause =
  <B, R2 = never>(fallback: (cause: Cause.Cause<unknown>) => Effect.Effect<B, never, R2>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R | R2> =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : fallback(cause),
      ),
    );

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function sliceUtf8Cleanly(text: string, maxBytes: number): string {
  if (text.length === 0) return "";
  if (maxBytes === Infinity) return text;
  const limit = Math.floor(maxBytes);
  if (!Number.isFinite(limit) || limit <= 0) return "";
  const bytes = textEncoder.encode(text);
  if (bytes.byteLength <= limit) return text;
  let end = limit;
  while (end > 0 && (bytes[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return textDecoder.decode(bytes.subarray(0, end));
}

function sliceUtf8WithEllipsis(
  text: string,
  maxBytes: number,
  ellipsis = "...",
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes === Infinity || utf8ByteLength(text) <= maxBytes) {
    return { text, truncated: false };
  }
  const limit = Math.floor(maxBytes);
  if (!Number.isFinite(limit) || limit <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  const ellipsisBytes = utf8ByteLength(ellipsis);
  if (limit <= ellipsisBytes) {
    return { text: sliceUtf8Cleanly(ellipsis, limit), truncated: true };
  }
  const head = sliceUtf8Cleanly(text, limit - ellipsisBytes).trimEnd();
  return { text: `${head}${ellipsis}`, truncated: true };
}

function truncateUtf8OnLineBoundary(
  raw: string,
  maxBytes: number,
  marker = DELEGATED_ROOT_TRUNCATION_MARKER,
): { readonly text: string; readonly truncated: boolean } {
  const normalized = raw.replace(/\r\n/g, "\n").trimEnd();
  if (maxBytes === Infinity || utf8ByteLength(normalized) <= maxBytes) {
    return { text: normalized, truncated: false };
  }
  const limit = Math.floor(maxBytes);
  if (!Number.isFinite(limit) || limit <= 0) {
    return { text: "", truncated: normalized.length > 0 };
  }
  const markerBytes = utf8ByteLength(marker);
  if (limit <= markerBytes) {
    return { text: sliceUtf8Cleanly(marker, limit), truncated: true };
  }

  const lines = normalized.split("\n");
  const kept: Array<string> = [];
  let usedBytes = 0;
  for (const line of lines) {
    const lineBytes = utf8ByteLength(line);
    const nextUsed = kept.length === 0 ? lineBytes : usedBytes + 1 + lineBytes;
    if (nextUsed + 1 + markerBytes > limit) {
      break;
    }
    kept.push(line);
    usedBytes = nextUsed;
  }

  if (kept.length === 0) {
    const headBudget = Math.max(0, limit - 1 - markerBytes);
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
  readonly extraMetadata?: LessonMetadataRecord | undefined;
  readonly id: string | undefined;
  readonly date: string | null;
  readonly text: string;
  readonly updatedAt: string;
  readonly occurrences: number;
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
  readonly descriptionTruncated: boolean;
  readonly body: string;
  readonly bodyDocument: MarkdownDocument;
  readonly domainTerms: ReadonlySet<string>;
}

interface CachedRootSnapshot<A = ReadonlyArray<LessonEntry> | null> {
  readonly agentsStamp: FileStamp | null;
  readonly agents: MarkdownDocument | null;
  readonly lessonsStamp: FileStamp | null;
  readonly lessons: A;
  readonly skills: ReadonlyArray<CachedSkillDoc>;
  readonly readFailed?: boolean | undefined;
}

interface MarkdownHeading {
  readonly start: number;
  readonly title: string;
}

interface MarkdownRange extends MarkdownHeading {
  readonly end: number;
}

interface MarkdownSection extends MarkdownRange {
  readonly tier: 0 | 1 | 2;
  readonly subsections: ReadonlyArray<MarkdownHeading>;
}

interface MarkdownDocument {
  readonly text: string;
  readonly lines: ReadonlyArray<string>;
  readonly sections: ReadonlyArray<MarkdownSection>;
  readonly byteOffsets: ReadonlyArray<number>;
  readonly openFenceEnds: ReadonlySet<number>;
  readonly lineOffset: number;
}

function parseMarkdownDocument(raw: string, lineOffset = 0): MarkdownDocument {
  const text = raw.replace(/\r\n/g, "\n");
  const lines = text.replace(/\n$/, "").split("\n");
  const byteOffsets = [0];
  const openFenceEnds = new Set<number>();
  const sections: Array<MarkdownSection> = [];
  let current: { start: number; title: string; tier: 0 | 1 | 2; subsections: MarkdownHeading[] } = {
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
  return { text, lines, sections, byteOffsets, openFenceEnds, lineOffset };
}

function renderOmittedMarkdownOutline(
  omitted: ReadonlyArray<MarkdownRange>,
  maxBytes: number,
  options: {
    readonly marker: string;
    readonly label: string;
    readonly sourcePath: string;
    readonly lineOffset: number;
  },
): string {
  const limit = Math.floor(maxBytes);
  if (!Number.isFinite(limit) || limit <= 0) return "";
  const markerBytes = utf8ByteLength(options.marker);
  if (limit <= markerBytes) return sliceUtf8Cleanly(options.marker, limit);

  const header = `${options.marker}\n\n#### Omitted ${options.label} sections`;
  const entries = omitted.map(
    ({ title, start, end }) =>
      `\n- ${title} (L${start + options.lineOffset + 1}-${end + options.lineOffset})`,
  );
  const full = header + entries.join("");
  if (utf8ByteLength(full) <= limit) return full;
  const overflow = `\n- Read ${options.sourcePath} for additional omitted headings.`;
  let outline = header;
  for (const entry of entries) {
    if (utf8ByteLength(outline + entry + overflow) > limit) break;
    outline += entry;
  }
  return utf8ByteLength(outline + overflow) <= limit ? outline + overflow : options.marker;
}

function renderMarkdownDocument(
  document: MarkdownDocument,
  maxBytes: number,
  options?: {
    readonly marker?: string | undefined;
    readonly label?: string | undefined;
    readonly sourcePath?: string | undefined;
    readonly outlineReserveBytes?: number | undefined;
    readonly tocPosition?: "header" | "footer" | undefined;
  },
): MarkdownHeadingSliceResult {
  const marker = options?.marker ?? DELEGATED_ROOT_TRUNCATION_MARKER;
  const label = options?.label ?? "AGENTS.md";
  const sourcePath = options?.sourcePath ?? label;
  const outlineReserveBytes = options?.outlineReserveBytes ?? AGENTS_OUTLINE_RESERVE_BYTES;
  const tocPosition = options?.tocPosition ?? "footer";
  const limit = maxBytes === Infinity ? Infinity : Math.floor(maxBytes);

  if (limit === Infinity || utf8ByteLength(document.text) <= limit) {
    return { text: document.text, truncated: false, omittedSections: [] };
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    return {
      text: "",
      truncated: document.text.length > 0,
      omittedSections: document.sections.map(({ title, start, end }) => ({
        title,
        startLine: start + document.lineOffset + 1,
        endLine: end + document.lineOffset,
      })),
    };
  }
  if (document.sections.length === 0) {
    const truncated = truncateUtf8OnLineBoundary(document.text, limit, marker);
    return { text: truncated.text, truncated: truncated.truncated, omittedSections: [] };
  }
  const markerBytes = utf8ByteLength(marker);
  if (limit <= markerBytes) {
    return {
      text: sliceUtf8Cleanly(marker, limit),
      truncated: true,
      omittedSections: document.sections.map(({ title, start, end }) => ({
        title,
        startLine: start + document.lineOffset + 1,
        endLine: end + document.lineOffset,
      })),
    };
  }

  const outlineOptions = {
    marker,
    label,
    sourcePath,
    lineOffset: document.lineOffset,
  };
  const cappedOutlineReserve = Math.min(outlineReserveBytes, Math.floor(limit / 2));
  const outlineBudget = Math.min(
    cappedOutlineReserve,
    utf8ByteLength(
      renderOmittedMarkdownOutline(document.sections, cappedOutlineReserve, outlineOptions),
    ),
  );
  let remaining = Math.max(0, limit - outlineBudget - 2);
  const selected: Array<MarkdownRange> = [];
  const omitted: Array<MarkdownRange> = [];
  const oversizedOperational: Array<MarkdownRange> = [];
  const rangeBytes = (start: number, end: number) =>
    document.byteOffsets[end]! - document.byteOffsets[start]!;
  const select = (range: MarkdownRange) => {
    const bytes = rangeBytes(range.start, range.end);
    if (bytes > remaining || document.openFenceEnds.has(range.end)) return false;
    selected.push(range);
    remaining -= bytes;
    return true;
  };
  const selectPartialFrom = (candidates: ReadonlyArray<MarkdownRange>) => {
    for (const range of candidates) {
      let end = range.start;
      for (let cursor = range.start + 1; cursor <= range.end; cursor += 1) {
        if (rangeBytes(range.start, cursor) > remaining) break;
        if (!document.openFenceEnds.has(cursor)) end = cursor;
      }
      if (end === range.start || !select({ ...range, end })) continue;
      const omittedIndex = omitted.indexOf(range);
      if (omittedIndex !== -1) {
        if (end < range.end) {
          omitted[omittedIndex] = { ...range, start: end };
        } else {
          omitted.splice(omittedIndex, 1);
        }
      }
      return true;
    }
    return false;
  };

  const selectSection = (section: MarkdownSection) => {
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
    selectPartialFrom(oversizedOperational);
  }
  for (const section of document.sections) {
    if (section.tier === 2) selectSection(section);
  }
  const hasNonEmptySelected = selected.some(({ start, end }) =>
    document.lines.slice(start, end).some((line) => line.trim().length > 0),
  );
  if (!hasNonEmptySelected && remaining > 0 && omitted.length > 0) {
    selectPartialFrom([...omitted]);
  }

  const body = selected
    .sort((left, right) => left.start - right.start)
    .map(({ start, end }) => document.lines.slice(start, end).join("\n"))
    .join("\n")
    .trimEnd();
  const normalizedOmitted = omitted
    .filter(({ start, end }) => start < end)
    .sort((left, right) => left.start - right.start);
  const omittedSections = normalizedOmitted.map(({ title, start, end }) => ({
    title,
    startLine: start + document.lineOffset + 1,
    endLine: end + document.lineOffset,
  }));

  if (normalizedOmitted.length === 0) {
    const safeBody =
      utf8ByteLength(body) <= limit ? body : truncateUtf8OnLineBoundary(body, limit, marker).text;
    return { text: safeBody, truncated: safeBody !== document.text, omittedSections: [] };
  }

  let rendered: string;
  if (tocPosition === "header") {
    const tocBudget =
      body.length > 0 ? Math.max(markerBytes, limit - utf8ByteLength(body) - 2) : limit;
    const outline = renderOmittedMarkdownOutline(normalizedOmitted, tocBudget, outlineOptions);
    if (body.length === 0) {
      rendered = outline;
    } else {
      const bodyBudget = limit - utf8ByteLength(outline) - 2;
      const fittedBody =
        bodyBudget <= 0
          ? ""
          : utf8ByteLength(body) <= bodyBudget
            ? body
            : truncateUtf8OnLineBoundary(body, bodyBudget, marker).text;
      rendered = fittedBody.length > 0 ? `${outline}\n\n${fittedBody}` : outline;
    }
  } else {
    const prefix = body.length > 0 ? `${body}\n\n` : "";
    const outline = renderOmittedMarkdownOutline(
      normalizedOmitted,
      limit - utf8ByteLength(prefix),
      outlineOptions,
    );
    rendered = outline.length > 0 ? prefix + outline : body;
  }

  if (utf8ByteLength(rendered) > limit) {
    rendered = truncateUtf8OnLineBoundary(rendered, limit, marker).text;
  }
  return { text: rendered, truncated: true, omittedSections };
}

export function sliceMarkdownByHeadings(
  raw: string,
  maxBytes: number,
  options?: MarkdownHeadingSliceOptions,
): MarkdownHeadingSliceResult {
  const document = parseMarkdownDocument(raw, options?.lineOffset ?? 0);
  return renderMarkdownDocument(document, maxBytes, options);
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
  readonly descriptionTruncated: boolean;
  readonly body: string;
  readonly bodyDocument: MarkdownDocument;
  readonly domainTerms: ReadonlySet<string>;
} {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const allLines = normalized.split("\n");
  let name = dirName;
  let description = "";
  let bodyStartIndex = 0;

  if (normalized.startsWith("---\n") || normalized === "---") {
    let endIndex = -1;
    for (let i = 1; i < allLines.length; i += 1) {
      const trimmed = allLines[i]!.trim();
      if (trimmed === "---" || trimmed === "...") {
        endIndex = i;
        break;
      }
    }
    if (endIndex !== -1) {
      const frontmatterLines = allLines.slice(1, endIndex);
      bodyStartIndex = endIndex + 1;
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

  while (bodyStartIndex < allLines.length && allLines[bodyStartIndex]!.trim().length === 0) {
    bodyStartIndex += 1;
  }
  const body = allLines.slice(bodyStartIndex).join("\n").trimEnd();

  if (description.length === 0) {
    const firstProse = body
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("#"));
    description = firstProse ?? "Workspace skill";
  }

  const compact = sliceUtf8WithEllipsis(description, DELEGATED_ROOT_SKILL_DESCRIPTION_MAX_BYTES);

  return {
    name,
    description: compact.text,
    descriptionTruncated: compact.truncated,
    body,
    bodyDocument: parseMarkdownDocument(body, bodyStartIndex),
    domainTerms: extractSkillDomainTerms(name, compact.text),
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

export function earliestRootRun<
  A extends Pick<OrchestrationV2Run, "ordinal" | "workspacePreparation">,
>(runs: ReadonlyArray<A>) {
  let earliest: A | undefined;
  for (const run of runs) {
    if (run.workspacePreparation?.type === "root" && (!earliest || run.ordinal < earliest.ordinal))
      earliest = run;
  }
  return earliest;
}

export function earliestWorkspacePreparedRun<
  A extends Pick<OrchestrationV2Run, "ordinal" | "workspacePreparation">,
>(runs: ReadonlyArray<A>) {
  let earliest: A | undefined;
  for (const run of runs) {
    const type = run.workspacePreparation?.type;
    if ((type === "root" || type === "worktree") && (!earliest || run.ordinal < earliest.ordinal))
      earliest = run;
  }
  return earliest;
}

/** An unusable root on the earliest bound run stops the lineage walk. */
export function boundRunWorkspaceRoot(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "ordinal" | "workspacePreparation">>,
): string | null | undefined {
  const run = earliestRootRun(runs);
  if (run?.workspacePreparation?.type !== "root") return undefined;
  const root = run.workspacePreparation.root?.trim();
  return root && isAbsolutePath(root) ? root : null;
}

export function selectWorkspaceRoot(input: {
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
  const pinned = input.pinnedRoot;
  if (pinned && isAbsolutePath(pinned.trim())) {
    return pinned;
  }

  const trimmedHome = input.homeRoot?.trim();
  const validHomeRoot =
    trimmedHome !== undefined && trimmedHome.length > 0 && isAbsolutePath(trimmedHome)
      ? trimmedHome
      : undefined;
  const normalizedHomeKey =
    validHomeRoot !== undefined ? normalizeProjectPathForComparison(validHomeRoot) : undefined;
  const attachedDefault = [input.worktreeRoot, input.boundRoot, input.projectRoot].find(
    (candidate) => candidate?.trim(),
  );
  const defaultRoot =
    attachedDefault ??
    (input.allowHomeFallback !== false && validHomeRoot ? input.homeRoot : undefined);
  if (!defaultRoot) return undefined;

  const blockHomeOverride =
    normalizedHomeKey !== undefined &&
    normalizeProjectPathForComparison(defaultRoot.trim()) !== normalizedHomeKey;

  const seen = new Set<string>();
  let bestRoot = defaultRoot;
  let bestIndex = Number.POSITIVE_INFINITY;
  let bestLength = 0;
  for (const candidate of [defaultRoot, input.projectRoot, ...(input.additionalRoots ?? [])]) {
    const root = candidate?.trim();
    if (!candidate || !root || !isAbsolutePath(root)) continue;
    const key = normalizeProjectPathForComparison(root);
    if (blockHomeOverride && key === normalizedHomeKey) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    const index = findAllowedRootMentionIndex(input.task, root);
    if (
      index !== undefined &&
      (index < bestIndex || (index === bestIndex && root.length > bestLength))
    ) {
      bestRoot = candidate;
      bestIndex = index;
      bestLength = root.length;
    }
  }
  return bestRoot;
}

export function resolveWorkspaceTargetRoot(input: Parameters<typeof selectWorkspaceRoot>[0]) {
  return selectWorkspaceRoot(input)?.trim();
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
  return matchedTerms >= 2 ? Math.min(70, matchedTerms * 10) : 0;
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

function isLosslessLessonBullet(lesson: Pick<ParsedRootLesson, "id" | "text">): boolean {
  const prefix = lesson.id !== undefined ? `- [${lesson.id}] ` : "- ";
  return utf8ByteLength(`${prefix}${lesson.text}`) <= SINGLE_LESSON_MAX_BYTES;
}

function formatLessonBullet(lesson: Pick<ParsedRootLesson, "id" | "text">): string {
  const prefix = lesson.id !== undefined ? `- [${lesson.id}] ` : "- ";
  const full = `${prefix}${lesson.text}`;
  if (utf8ByteLength(full) <= SINGLE_LESSON_MAX_BYTES) return full;
  const suffix = "...";
  const bodyBudget = SINGLE_LESSON_MAX_BYTES - utf8ByteLength(prefix) - utf8ByteLength(suffix);
  if (bodyBudget < 0) {
    return sliceUtf8WithEllipsis(full, SINGLE_LESSON_MAX_BYTES, suffix).text;
  }
  return `${prefix}${sliceUtf8Cleanly(lesson.text, bodyBudget).trimEnd()}${suffix}`;
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function isInactiveLesson(lesson: LessonEntry): boolean {
  if (lesson.extraMetadata?.suppressed === true) return true;
  const status = metadataString(lesson.extraMetadata?.status);
  return status === "superseded" || status === "retired";
}

function metadataString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function metadataNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function simTransferScore(value: unknown): number {
  return value === "confirmed" ? 24 : value === "adapted" ? 14 : value === "regressed" ? -40 : 0;
}

export interface SimMemoryContextSelectionInput {
  readonly lessons: ReadonlyArray<ParsedRootLesson>;
  readonly taskSignals: TextSignals;
  readonly taskPaths: ReadonlySet<string>;
  readonly strictTaskPaths?: ReadonlySet<string> | undefined;
  readonly role: LessonRole | undefined;
  readonly maxBytes: number;
  readonly maxEntries?: number | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly model?: string | undefined;
  readonly domain?: string | undefined;
  readonly mode?: SimMemoryMode | undefined;
}

export type SimStrictFilterReason =
  | "suppressed"
  | "inactive_lifecycle"
  | "role_mismatch"
  | "invalid_policy"
  | "candidate_policy"
  | "inactive_policy"
  | "stale_verified_revision"
  | "provider_missing"
  | "provider_mismatch"
  | "domain_conflict"
  | "path_missing"
  | "path_mismatch"
  | "domain_missing_or_mismatch";

export interface SimMemoryShadowReport {
  readonly event: "sim_memory.shadow_selection";
  readonly mode: "shadow";
  readonly totalCount: number;
  readonly legacyEligibleCount: number;
  readonly legacyKeptCount: number;
  readonly strictEligibleCount: number;
  readonly strictKeptCount: number;
  readonly filteredCount: number;
  readonly filteredByReason: Readonly<Partial<Record<SimStrictFilterReason, number>>>;
  readonly overlapCount: number;
  readonly legacyOnlyCount: number;
  readonly strictOnlyCount: number;
  readonly exactOrderMatch: boolean;
  readonly exactSetMatch: boolean;
  readonly hasProviderInstanceId: boolean;
  readonly hasDomain: boolean;
  readonly taskPathCount: number;
  readonly hasRole: boolean;
}

const decodeSimInjectionPolicy = Schema.decodeUnknownOption(SimInjectionPolicy);
const SIM_MEMORY_MODE_CONFIG = Config.option(Config.String(SIM_MEMORY_MODE_ENV));

export const resolveSimMemoryMode = Effect.fn("DelegatedRootContext.resolveSimMemoryMode")(
  function* () {
    const configured = yield* SIM_MEMORY_MODE_CONFIG.pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    return parseSimMemoryMode(Option.getOrUndefined(configured));
  },
);

export interface SimMemoryContextSelection {
  readonly text: string;
  readonly selected: ReadonlyArray<{ readonly id: string; readonly revision: number }>;
}

type SimMemorySpan = SimMemoryInjectedRef & {
  readonly startOffset: number;
  readonly endOffset: number;
};

interface LessonSectionSelection extends SimMemoryContextSelection {
  readonly spans: ReadonlyArray<SimMemorySpan>;
  readonly truncatedBullet: boolean;
  readonly truncated: boolean;
}

export interface PreinjectedLessons {
  readonly canonicalRoot: string;
  readonly signature: string;
  readonly role: LessonRole | undefined;
  readonly lessonCount: number;
  readonly truncated: boolean;
  readonly block: string;
}

const MAX_PENDING_PREINJECTED_LESSON_SEEDS = 256;
const pendingPreinjectedLessonSeeds = new Map<string, PreinjectedLessons>();
const pendingPreinjectedLessonSeedStateDir = Effect.fn(
  "DelegatedRootContext.pendingPreinjectedLessonSeedStateDir",
)(function* () {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (Option.isNone(config) || !config.value.stateDir) return undefined;
  const { stateDir } = config.value;
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  return Option.isSome(fs)
    ? yield* fs.value.realPath(stateDir).pipe(Effect.orElseSucceed(() => stateDir))
    : stateDir;
});

const pendingPreinjectedLessonSeedKey = (stateDir: string, threadId: string, runId: string) =>
  JSON.stringify([stateDir, threadId, runId]);
const pendingPreinjectedLessonSeedLocks = new Map<
  string,
  { semaphore: Semaphore.Semaphore; users: number }
>();
const pendingPreinjectedLessonSeedGenerations = new WeakMap<
  PreinjectedLessons,
  Map<string, string>
>();

const withPendingPreinjectedLessonSeedLock = <A, E, R>(
  key: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const entry = pendingPreinjectedLessonSeedLocks.get(key) ?? {
      semaphore: Semaphore.makeUnsafe(1),
      users: 0,
    };
    pendingPreinjectedLessonSeedLocks.set(key, entry);
    entry.users += 1;
    return entry.semaphore.withPermit(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          entry.users -= 1;
          if (entry.users === 0) pendingPreinjectedLessonSeedLocks.delete(key);
        }),
      ),
    );
  });

function recordPendingPreinjectedLessonSeedGeneration(
  key: string,
  lessons: PreinjectedLessons,
  generation: string,
): void {
  let byKey = pendingPreinjectedLessonSeedGenerations.get(lessons);
  if (byKey === undefined) {
    byKey = new Map();
    pendingPreinjectedLessonSeedGenerations.set(lessons, byKey);
  }
  byKey.set(key, generation);
}

function rememberPendingPreinjectedLessonSeedAtKey(key: string, lessons: PreinjectedLessons): void {
  pendingPreinjectedLessonSeeds.delete(key);
  pendingPreinjectedLessonSeeds.set(key, lessons);
  if (pendingPreinjectedLessonSeeds.size > MAX_PENDING_PREINJECTED_LESSON_SEEDS) {
    const oldest = pendingPreinjectedLessonSeeds.keys().next();
    if (!oldest.done) pendingPreinjectedLessonSeeds.delete(oldest.value);
  }
}

export const rememberPendingPreinjectedLessonSeed = Effect.fn(
  "DelegatedRootContext.rememberPendingPreinjectedLessonSeed",
)(function* (threadId: string, runId: string, lessons: PreinjectedLessons) {
  const stateDir = yield* pendingPreinjectedLessonSeedStateDir();
  if (stateDir === undefined) return;
  const key = pendingPreinjectedLessonSeedKey(stateDir, threadId, runId);
  yield* withPendingPreinjectedLessonSeedLock(
    key,
    Effect.sync(() => rememberPendingPreinjectedLessonSeedAtKey(key, lessons)),
  );
});

export const takePendingPreinjectedLessonSeed = Effect.fn(
  "DelegatedRootContext.takePendingPreinjectedLessonSeed",
)(function* (threadId: string, runId: string) {
  const stateDir = yield* pendingPreinjectedLessonSeedStateDir();
  if (stateDir === undefined) return undefined;
  const key = pendingPreinjectedLessonSeedKey(stateDir, threadId, runId);
  return yield* withPendingPreinjectedLessonSeedLock(
    key,
    Effect.sync(() => {
      const lessons = pendingPreinjectedLessonSeeds.get(key);
      pendingPreinjectedLessonSeeds.delete(key);
      return lessons;
    }),
  );
});

export const peekPendingPreinjectedLessonSeed = Effect.fn(
  "DelegatedRootContext.peekPendingPreinjectedLessonSeed",
)(function* (threadId: string, runId: string) {
  const stateDir = yield* pendingPreinjectedLessonSeedStateDir();
  if (stateDir === undefined) return undefined;
  return pendingPreinjectedLessonSeeds.get(
    pendingPreinjectedLessonSeedKey(stateDir, threadId, runId),
  );
});

function consumePendingPreinjectedLessonSeedAtKey(key: string, expected: PreinjectedLessons): void {
  if (pendingPreinjectedLessonSeeds.get(key) === expected) {
    pendingPreinjectedLessonSeeds.delete(key);
  }
}

export const consumePendingPreinjectedLessonSeed = Effect.fn(
  "DelegatedRootContext.consumePendingPreinjectedLessonSeed",
)(function* (threadId: string, runId: string, expected: PreinjectedLessons) {
  const stateDir = yield* pendingPreinjectedLessonSeedStateDir();
  if (stateDir === undefined) return;
  const key = pendingPreinjectedLessonSeedKey(stateDir, threadId, runId);
  yield* withPendingPreinjectedLessonSeedLock(
    key,
    Effect.sync(() => consumePendingPreinjectedLessonSeedAtKey(key, expected)),
  );
});

const PendingPreinjectedLessonSeedRecord = Schema.Struct({
  threadId: Schema.String,
  runId: Schema.String,
  generation: Schema.optionalKey(Schema.String),
  canonicalRoot: Schema.String,
  signature: Schema.String,
  role: Schema.optionalKey(
    Schema.Literals(["orchestrator", "planner", "coder", "reviewer", "designer", "inspector"]),
  ),
  lessonCount: Schema.Number,
  truncated: Schema.Boolean,
  block: Schema.String,
});
const pendingPreinjectedLessonSeedJson = Schema.fromJsonString(PendingPreinjectedLessonSeedRecord);
const decodePendingPreinjectedLessonSeed = Schema.decodeUnknownEffect(
  pendingPreinjectedLessonSeedJson,
);
const encodePendingPreinjectedLessonSeed = Schema.encodeEffect(pendingPreinjectedLessonSeedJson);

const locatePendingPreinjectedLessonSeed = Effect.fn(
  "DelegatedRootContext.locatePendingPreinjectedLessonSeed",
)(function* (stateDir: string, threadId: string, runId: string) {
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(fileSystem) || Option.isNone(path)) return undefined;
  const directory = path.value.join(stateDir, "preinjected-lesson-seeds");
  const hash = yield* Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, textEncoder.encode(JSON.stringify([threadId, runId]))),
  ).pipe(Effect.provide(Digest.layerWebCrypto));
  return {
    fs: fileSystem.value,
    path: path.value,
    directory,
    file: path.value.join(directory, `${hash}.json`),
  };
});

const writePendingPreinjectedLessonSeed = Effect.fn(
  "DelegatedRootContext.writePendingPreinjectedLessonSeed",
)(
  function* (
    stateDir: string,
    threadId: string,
    runId: string,
    lessons: PreinjectedLessons,
    transfer?: { readonly sourceGeneration: string | undefined },
  ) {
    const key = pendingPreinjectedLessonSeedKey(stateDir, threadId, runId);
    return yield* withPendingPreinjectedLessonSeedLock(
      key,
      Effect.gen(function* () {
        const location = yield* locatePendingPreinjectedLessonSeed(stateDir, threadId, runId);
        if (location === undefined) return undefined;
        const { fs, directory, file } = location;
        if (transfer !== undefined && (yield* fs.exists(file))) {
          const decoded = yield* decodePendingPreinjectedLessonSeed(yield* fs.readFileString(file));
          if (decoded.threadId !== threadId || decoded.runId !== runId) return undefined;
          return {
            seed: undefined,
            ownsSource:
              transfer.sourceGeneration !== undefined &&
              decoded.generation === transfer.sourceGeneration,
          };
        }
        if (transfer !== undefined && pendingPreinjectedLessonSeeds.has(key)) return undefined;
        // Keep the source generation so replay can retry cleanup without touching a replacement.
        const generation =
          transfer?.sourceGeneration ??
          (yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
            Effect.provide(SecureRandom.layerWebCrypto),
          ));
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const temporaryDirectory = yield* fs.makeTempDirectoryScoped({
              directory,
              prefix: ".lesson-seed-",
            });
            const temporary = location.path.join(temporaryDirectory, "seed.json");
            const encoded = yield* encodePendingPreinjectedLessonSeed({
              threadId,
              runId,
              generation,
              canonicalRoot: lessons.canonicalRoot,
              signature: lessons.signature,
              ...(lessons.role === undefined ? {} : { role: lessons.role }),
              lessonCount: lessons.lessonCount,
              truncated: lessons.truncated,
              block: lessons.block,
            });
            yield* fs.writeFileString(temporary, encoded);
            yield* fs.rename(temporary, file);
          }),
        );
        const cached: PreinjectedLessons = { ...lessons };
        recordPendingPreinjectedLessonSeedGeneration(key, cached, generation);
        rememberPendingPreinjectedLessonSeedAtKey(key, cached);
        return { seed: cached, ownsSource: true };
      }),
    );
  },
  catchNonInterruptCause(() => Effect.undefined),
);

export const persistPendingPreinjectedLessonSeedHandle = Effect.fn(
  "DelegatedRootContext.persistPendingPreinjectedLessonSeedHandle",
)(function* (threadId: string, runId: string, lessons: PreinjectedLessons) {
  const stateDir = yield* pendingPreinjectedLessonSeedStateDir();
  if (stateDir === undefined) return undefined;
  return (yield* writePendingPreinjectedLessonSeed(stateDir, threadId, runId, lessons))?.seed;
});

export const persistPendingPreinjectedLessonSeed = Effect.fn(
  "DelegatedRootContext.persistPendingPreinjectedLessonSeed",
)(function* (threadId: string, runId: string, lessons: PreinjectedLessons) {
  return (yield* persistPendingPreinjectedLessonSeedHandle(threadId, runId, lessons)) !== undefined;
});

export const readPendingPreinjectedLessonSeed = Effect.fn(
  "DelegatedRootContext.readPendingPreinjectedLessonSeed",
)(
  function* (threadId: string, runId: string) {
    const stateDir = yield* pendingPreinjectedLessonSeedStateDir();
    if (stateDir === undefined) return undefined;
    const key = pendingPreinjectedLessonSeedKey(stateDir, threadId, runId);
    return yield* withPendingPreinjectedLessonSeedLock(
      key,
      Effect.gen(function* () {
        const cached = pendingPreinjectedLessonSeeds.get(key);
        if (cached !== undefined) return cached;
        const location = yield* locatePendingPreinjectedLessonSeed(stateDir, threadId, runId);
        if (location === undefined) return undefined;
        const raw = yield* location.fs.readFileString(location.file);
        const decoded = yield* decodePendingPreinjectedLessonSeed(raw);
        if (
          decoded.threadId !== threadId ||
          decoded.runId !== runId ||
          decoded.generation === undefined
        )
          return undefined;
        const restored: PreinjectedLessons = {
          canonicalRoot: decoded.canonicalRoot,
          signature: decoded.signature,
          role: decoded.role,
          lessonCount: decoded.lessonCount,
          truncated: decoded.truncated,
          block: decoded.block,
        };
        recordPendingPreinjectedLessonSeedGeneration(key, restored, decoded.generation);
        return restored;
      }),
    );
  },
  catchNonInterruptCause(() => Effect.undefined),
);

const consumePendingPreinjectedLessonSeedGeneration = Effect.fn(
  "DelegatedRootContext.consumePendingPreinjectedLessonSeedGeneration",
)(
  function* (
    stateDir: string,
    threadId: string,
    runId: string,
    generation: string | undefined,
    expected?: PreinjectedLessons,
  ) {
    const key = pendingPreinjectedLessonSeedKey(stateDir, threadId, runId);
    yield* withPendingPreinjectedLessonSeedLock(
      key,
      Effect.gen(function* () {
        if (expected !== undefined) consumePendingPreinjectedLessonSeedAtKey(key, expected);
        if (generation === undefined) return;
        const location = yield* locatePendingPreinjectedLessonSeed(stateDir, threadId, runId);
        if (location === undefined) return;
        const decoded = yield* decodePendingPreinjectedLessonSeed(
          yield* location.fs.readFileString(location.file),
        );
        if (
          decoded.threadId !== threadId ||
          decoded.runId !== runId ||
          decoded.generation !== generation
        )
          return;
        yield* location.fs.remove(location.file, { force: true });
        const cached = pendingPreinjectedLessonSeeds.get(key);
        if (
          cached !== undefined &&
          pendingPreinjectedLessonSeedGenerations.get(cached)?.get(key) === generation
        ) {
          consumePendingPreinjectedLessonSeedAtKey(key, cached);
        }
      }),
    );
  },
  catchNonInterruptCause(() => Effect.void),
);

export const rekeyPendingPreinjectedLessonSeed = Effect.fn(
  "DelegatedRootContext.rekeyPendingPreinjectedLessonSeed",
)(
  function* (
    input: {
      readonly fromThreadId: string;
      readonly fromRunId: string;
      readonly toThreadId: string;
      readonly toRunId: string;
    } & (
      | {
          readonly mode: "fresh";
          readonly lessons: PreinjectedLessons;
          readonly expectedFrom?: PreinjectedLessons | undefined;
        }
      | { readonly mode: "replay" }
    ),
  ) {
    if (input.fromThreadId === input.toThreadId && input.fromRunId === input.toRunId) {
      return true;
    }
    const stateDir = yield* pendingPreinjectedLessonSeedStateDir();
    if (stateDir === undefined) return false;
    const fromKey = pendingPreinjectedLessonSeedKey(stateDir, input.fromThreadId, input.fromRunId);
    if (input.mode === "replay") {
      // An absent committed seed could have been consumed already. Never recreate it on replay.
      const toKey = pendingPreinjectedLessonSeedKey(stateDir, input.toThreadId, input.toRunId);
      const generation = yield* withPendingPreinjectedLessonSeedLock(
        toKey,
        Effect.gen(function* () {
          const location = yield* locatePendingPreinjectedLessonSeed(
            stateDir,
            input.toThreadId,
            input.toRunId,
          );
          if (location === undefined) return undefined;
          const decoded = yield* decodePendingPreinjectedLessonSeed(
            yield* location.fs.readFileString(location.file),
          );
          return decoded.threadId === input.toThreadId && decoded.runId === input.toRunId
            ? decoded.generation
            : undefined;
        }),
      );
      if (generation === undefined) return false;
      yield* consumePendingPreinjectedLessonSeedGeneration(
        stateDir,
        input.fromThreadId,
        input.fromRunId,
        generation,
      );
      return true;
    }
    const { expectedFrom } = input;
    const sourceGeneration =
      expectedFrom === undefined
        ? undefined
        : pendingPreinjectedLessonSeedGenerations.get(expectedFrom)?.get(fromKey);
    const transfer = yield* writePendingPreinjectedLessonSeed(
      stateDir,
      input.toThreadId,
      input.toRunId,
      input.lessons,
      { sourceGeneration },
    );
    if (transfer === undefined) return false;
    if (transfer.ownsSource && sourceGeneration !== undefined) {
      yield* consumePendingPreinjectedLessonSeedGeneration(
        stateDir,
        input.fromThreadId,
        input.fromRunId,
        sourceGeneration,
        expectedFrom,
      );
    }
    return transfer.seed !== undefined || transfer.ownsSource;
  },
  catchNonInterruptCause(() => Effect.succeed(false)),
);

export const consumePersistedPendingPreinjectedLessonSeed = Effect.fn(
  "DelegatedRootContext.consumePersistedPendingPreinjectedLessonSeed",
)(function* (threadId: string, runId: string, expected: PreinjectedLessons) {
  const stateDir = yield* pendingPreinjectedLessonSeedStateDir();
  if (stateDir === undefined) return;
  const key = pendingPreinjectedLessonSeedKey(stateDir, threadId, runId);
  yield* consumePendingPreinjectedLessonSeedGeneration(
    stateDir,
    threadId,
    runId,
    pendingPreinjectedLessonSeedGenerations.get(expected)?.get(key),
    expected,
  );
});

export interface PreinjectedRootContextSelection {
  readonly preinjectedLessons?: PreinjectedLessons;
  readonly text: string | undefined;
  readonly selectedSimMemory: ReadonlyArray<SimMemoryInjectedRef>;
  readonly selectedSimMemorySpans?: ReadonlyArray<SimMemorySpan>;
  readonly contextPreinjectionStatus?: ContextPreinjectionStatus | undefined;
  readonly inlineMaxBytes?: number | undefined;
  readonly caps?: DelegatedRootContextCaps | undefined;
  readonly bytes?: number | undefined;
}

const emptyRootContext: PreinjectedRootContextSelection = {
  text: undefined,
  selectedSimMemory: [],
  contextPreinjectionStatus: "missing",
  inlineMaxBytes: DELEGATED_ROOT_DEFAULT_INLINE_MAX_BYTES,
  bytes: 0,
};

function simRef({ recordId, revision }: SimMemorySpan): SimMemoryInjectedRef {
  return { recordId, revision };
}

export function filterSelectedSimMemoryForBoundedContext(
  originalBlock: string,
  boundedBlock: string | undefined,
  spans: PreinjectedRootContextSelection["selectedSimMemorySpans"],
): ReadonlyArray<SimMemoryInjectedRef> {
  return filterSimMemorySpans(originalBlock, boundedBlock, spans ?? []).map(simRef);
}

function filterSimMemorySpans(
  originalBlock: string,
  boundedBlock: string | undefined,
  spans: ReadonlyArray<SimMemorySpan>,
): ReadonlyArray<SimMemorySpan> {
  if (boundedBlock === undefined || spans.length === 0) return [];
  if (boundedBlock === originalBlock) return spans;

  const closeTag = "\n</preinjected_workspace_context>";
  const workspaceEnd = boundedBlock.indexOf(closeTag);
  if (workspaceEnd === -1) return [];
  // The bounder may replace the suffix with a marker or cut within the first line.
  let keptEnd = 0;
  while (keptEnd < workspaceEnd && originalBlock[keptEnd] === boundedBlock[keptEnd]) {
    keptEnd += 1;
  }
  return spans.filter((span) => span.endOffset <= keptEnd);
}

export function inferSimMemoryDomain(input: {
  readonly role?: string | undefined;
  readonly task: string;
  readonly taskPaths?: ReadonlySet<string> | undefined;
}): SimMemoryDomain | undefined {
  const role = input.role?.trim().toLowerCase();
  switch (role) {
    case "reviewer":
    case "review":
    case "security-reviewer":
    case "audit":
      return "review";
    case "planner":
      return "planning";
    case "designer":
    case "design":
      return "ui";
    case "test":
    case "test-engineer":
      return "testing";
  }

  const paths = [...(input.taskPaths ?? extractTextSignals(input.task).paths)];
  const qualifiedPaths = paths.filter((path) => path.includes("/"));
  const targets = paths.filter(
    (path) =>
      path.includes("/") || !qualifiedPaths.some((qualified) => qualified.endsWith(`/${path}`)),
  );
  const pathDomain = (path: string) => {
    if (/(?:\.(?:test|spec)\.|(?:^|\/)tests?\/)/i.test(path)) return "testing";
    if (/(?:^|\/)(?:\.github|ci|deploy(?:ment)?|infra(?:structure)?|scripts?)(?:\/|\.)/i.test(path))
      return "ops";
    if (/(?:^|\/)(?:ui|web|mobile|styles?)(?:\/|\.)|\.(?:css|scss|less|sass)$/i.test(path))
      return "ui";
    return undefined;
  };
  const domains = targets.map(pathDomain);
  const codingRole =
    role === "coder" ||
    role === "implementation" ||
    role === "implementer" ||
    role === "debugger" ||
    role === "integration-specialist";
  if (domains.length > 0) {
    if (domains.every((domain) => domain === "testing")) return "testing";
    const nonTesting = domains.filter((domain) => domain !== "testing");
    if (nonTesting.every((domain) => domain === "ui")) return "ui";
    if (nonTesting.every((domain) => domain === "ops")) return "ops";
    if (!codingRole && domains.some((domain) => domain !== undefined)) return undefined;
  }
  if (codingRole) return "coding";

  const taskDomains: ReadonlyArray<readonly [SimMemoryDomain, RegExp]> = [
    [
      "review",
      /\b(?:review|audit)\s+(?:the\s+)?(?:diff|patch|changes?|code|pull request|security)\b/i,
    ],
    [
      "planning",
      /\b(?:draft|write|create)\s+(?:an?\s+)?(?:implementation|migration|project)?\s*plan\b/i,
    ],
    ["ui", /\b(?:user interface|layout|styling|visual design)\b/i],
    [
      "testing",
      /\b(?:add|write|run|fix)\s+(?:the\s+)?(?:(?:unit|integration|browser|regression)\s+)?tests?\b/i,
    ],
    ["ops", /\b(?:deployment pipeline|deploy to|CI workflow|infrastructure)\b/i],
  ];
  const matchedDomains = taskDomains.filter(([, pattern]) => pattern.test(input.task));
  return matchedDomains.length === 1 ? matchedDomains[0]?.[0] : undefined;
}

export function selectSimMemoryContext(
  input: SimMemoryContextSelectionInput,
): SimMemoryContextSelection {
  const { text, selected } = selectSimMemoryContextWithSpans(input).selection;
  return { text, selected };
}

function isEligibleLessonForRole(
  lesson: Pick<ParsedRootLesson, "extraMetadata" | "roles">,
  role: LessonRole | undefined,
): boolean {
  const meta = lesson.extraMetadata;
  if (meta?.suppressed === true) return false;
  const status = metadataString(meta?.status);
  if (status === "superseded" || status === "retired") return false;
  if (status !== undefined && status !== "active" && status !== "revised") return false;
  return lessonMatchesRole(lesson, role);
}

function isSpecificDomain(domain: string | undefined): domain is string {
  return domain !== undefined && domain !== SIM_DEFAULT_DOMAIN;
}

function strictEligibilityReason(
  lesson: Pick<ParsedRootLesson, "extraMetadata" | "roles" | "paths">,
  input: Pick<
    SimMemoryContextSelectionInput,
    "role" | "taskPaths" | "domain" | "providerInstanceId"
  >,
): SimStrictFilterReason | undefined {
  const meta = lesson.extraMetadata;
  if (meta?.suppressed === true) return "suppressed";
  const status = metadataString(meta?.status);
  if (status === "superseded" || status === "retired") return "inactive_lifecycle";
  if (status !== undefined && status !== "active" && status !== "revised") {
    return "inactive_lifecycle";
  }
  if (
    lesson.roles !== undefined &&
    lesson.roles.length > 0 &&
    (input.role === undefined || !lesson.roles.includes(input.role))
  ) {
    return "role_mismatch";
  }

  // Keep ledger lifecycle/source providerInstanceId distinct from injectionPolicy rules.
  if (meta?.injectionPolicyInvalid === true) return "invalid_policy";
  if (
    meta !== undefined &&
    Object.hasOwn(meta, "injectionPolicy") &&
    meta.injectionPolicy !== undefined
  ) {
    const decoded = decodeSimInjectionPolicy(meta.injectionPolicy);
    if (Option.isNone(decoded)) return "invalid_policy";
    const policy = decoded.value;
    if (policy.status === "candidate") return "candidate_policy";
    if (policy.status !== "active") return "inactive_policy";
    if (policy.verifiedRevision !== undefined) {
      const rawRevision = metadataNumber(meta.revision);
      const effectiveRevision =
        rawRevision !== undefined && Number.isSafeInteger(rawRevision) && rawRevision >= 1
          ? rawRevision
          : 1;
      if (policy.verifiedRevision !== effectiveRevision) return "stale_verified_revision";
    }
    if (policy.providers !== undefined && policy.providers.length > 0) {
      const currentProvider = metadataString(input.providerInstanceId);
      if (currentProvider === undefined) return "provider_missing";
      if (!policy.providers.includes(currentProvider)) return "provider_mismatch";
    }
  }

  const lessonDomain = metadataString(meta?.domain)?.toLowerCase();
  const currentDomain = metadataString(input.domain)?.toLowerCase();
  if (
    isSpecificDomain(lessonDomain) &&
    isSpecificDomain(currentDomain) &&
    lessonDomain !== currentDomain
  ) {
    return "domain_conflict";
  }

  if ((lesson.paths?.length ?? 0) > 0) {
    if (input.taskPaths.size === 0) return "path_missing";
    if (!lessonMatchesPaths(lesson, input.taskPaths)) return "path_mismatch";
    return undefined;
  }

  if (
    isSpecificDomain(lessonDomain) &&
    isSpecificDomain(currentDomain) &&
    lessonDomain === currentDomain
  ) {
    return undefined;
  }
  return "domain_missing_or_mismatch";
}

function lessonSelectionKey(lesson: ParsedRootLesson): string {
  const recordId = metadataString(lesson.extraMetadata?.simId);
  if (recordId !== undefined) return recordId;
  if (lesson.id !== undefined && lesson.id.length > 0) return `lesson:${lesson.id}`;
  return `idx:${lesson.index}`;
}

interface SimSelectionEvaluation {
  readonly selection: LessonSectionSelection;
  readonly eligibleCount: number;
  readonly filteredByReason: Readonly<Partial<Record<SimStrictFilterReason, number>>>;
  readonly selectedKeys: ReadonlyArray<string>;
}

function runSimMemorySelection(
  input: SimMemoryContextSelectionInput,
  mode: "legacy" | "strict",
): SimSelectionEvaluation {
  const maxEntries = Math.max(1, input.maxEntries ?? DELEGATED_ROOT_LESSONS_MAX_ENTRIES);
  const filteredByReason: Partial<Record<SimStrictFilterReason, number>> = {};
  const eligible =
    mode === "strict"
      ? input.lessons.filter((lesson) => {
          const reason = strictEligibilityReason(lesson, input);
          if (reason === undefined) return true;
          filteredByReason[reason] = (filteredByReason[reason] ?? 0) + 1;
          return false;
        })
      : input.lessons.filter((lesson) => isEligibleLessonForRole(lesson, input.role));
  if (eligible.length === 0 || input.maxBytes <= 0) {
    return {
      selection: {
        text: "",
        selected: [],
        spans: [],
        truncatedBullet: false,
        truncated: eligible.length > 0 && input.maxBytes <= 0,
      },
      eligibleCount: eligible.length,
      filteredByReason,
      selectedKeys: [],
    };
  }

  const scored = eligible.map((lesson) => {
    const meta = lesson.extraMetadata;
    const pathMatch = lessonMatchesPaths(lesson, input.taskPaths);
    const applicable = input.taskPaths.size === 0 || !lesson.paths?.length || pathMatch;
    const model = metadataString(meta?.model);
    const domain = metadataString(meta?.domain);
    const useContextTags = meta?.simId !== undefined || model !== undefined || domain !== undefined;
    const stats = (Array.isArray(meta?.modelStats) ? meta.modelStats : []).filter(
      (stat): stat is { model?: unknown; transferStatus?: unknown } =>
        stat !== null && typeof stat === "object",
    );
    const matching =
      input.model === undefined ? [] : stats.filter((stat) => stat.model === input.model);
    const transferBest =
      matching.length === 0
        ? stats.reduce(
            (best, stat) => Math.max(best, simTransferScore(stat.transferStatus)),
            simTransferScore(meta?.transferStatus),
          )
        : matching.some((stat) => stat.transferStatus === "regressed")
          ? -40
          : Math.max(...matching.map((stat) => simTransferScore(stat.transferStatus)));
    const score =
      scoreLessonAgainstTask(lesson.signals, input.taskSignals) +
      (pathMatch ? 24 : 0) +
      (metadataString(meta?.scope) === "project"
        ? 12
        : metadataString(meta?.scope) === "global"
          ? 8
          : 0) +
      (!useContextTags || input.model === undefined
        ? 0
        : model === input.model
          ? 16
          : model === undefined
            ? 2
            : -8) +
      (!useContextTags || input.domain === undefined
        ? 0
        : domain === input.domain
          ? 14
          : domain === "general" || domain === undefined
            ? 3
            : -5) +
      transferBest;
    return { lesson, score, applicable, severity: lessonSeverityRank(lesson.severity) };
  });
  const positive = scored.filter(
    (item) => item.score > 0 || (item.applicable && item.lesson.severity === "high"),
  );
  const ranked = (mode === "strict" ? positive : positive.length > 0 ? positive : scored).toSorted(
    (left, right) =>
      Number(right.applicable) - Number(left.applicable) ||
      right.severity - left.severity ||
      right.score - left.score ||
      right.lesson.updatedAtMs - left.lesson.updatedAtMs ||
      right.lesson.index - left.lesson.index,
  );
  if (mode === "strict" && ranked.length === 0) {
    return {
      selection: {
        text: "",
        selected: [],
        spans: [],
        truncatedBullet: false,
        truncated: false,
      },
      eligibleCount: eligible.length,
      filteredByReason,
      selectedKeys: [],
    };
  }

  const totalCount = input.lessons.length;
  const headerFor = (shownCount: number) =>
    `### Lessons (.agents/lessons.md, showing ${shownCount} top-ranked of ${totalCount} total)`;
  const keptLines: Array<string> = [];
  const selected: Array<{ readonly id: string; readonly revision: number }> = [];
  const selectedKeys: Array<string> = [];
  const refs: Array<SimMemoryInjectedRef | undefined> = [];
  let truncatedBullet = false;
  for (const candidate of ranked) {
    if (keptLines.length >= maxEntries) break;
    const line = escapeXmlText(formatLessonBullet(candidate.lesson))
      .replace(/\r\n/g, "\n")
      .trimEnd();
    const candidateBlock = `${headerFor(keptLines.length + 1)}\n${[...keptLines, line].join("\n")}`;
    if (utf8ByteLength(candidateBlock) > input.maxBytes) {
      if (candidate.applicable && candidate.lesson.severity === "high") continue;
      break;
    }
    keptLines.push(line);
    selectedKeys.push(lessonSelectionKey(candidate.lesson));
    if (!isLosslessLessonBullet(candidate.lesson)) {
      truncatedBullet = true;
    }
    const recordId = metadataString(candidate.lesson.extraMetadata?.simId);
    const revision = metadataNumber(candidate.lesson.extraMetadata?.revision);
    selected.push({ id: recordId ?? candidate.lesson.id ?? "", revision: revision ?? 1 });
    refs.push(
      recordId !== undefined &&
        /^(?:sim|legacy):.+/.test(recordId) &&
        revision !== undefined &&
        Number.isSafeInteger(revision) &&
        revision >= 1
        ? { recordId, revision }
        : undefined,
    );
  }
  const header = headerFor(keptLines.length);
  const lessonsTruncated = keptLines.length < ranked.length || truncatedBullet;
  if (keptLines.length === 0) {
    return {
      selection: {
        text: utf8ByteLength(header) <= input.maxBytes ? header : "",
        selected,
        spans: [],
        truncatedBullet: false,
        truncated: lessonsTruncated,
      },
      eligibleCount: eligible.length,
      filteredByReason,
      selectedKeys,
    };
  }
  let offset = header.length + 1;
  const spans: Array<SimMemorySpan> = [];
  for (const [index, line] of keptLines.entries()) {
    const ref = refs[index];
    if (ref !== undefined) {
      spans.push({ ...ref, startOffset: offset, endOffset: offset + line.length });
    }
    offset += line.length + 1;
  }
  return {
    selection: {
      text: `${header}\n${keptLines.join("\n")}`,
      selected,
      spans,
      truncatedBullet,
      truncated: lessonsTruncated,
    },
    eligibleCount: eligible.length,
    filteredByReason,
    selectedKeys,
  };
}

function buildShadowReport(
  input: SimMemoryContextSelectionInput,
  legacy: SimSelectionEvaluation,
  strict: SimSelectionEvaluation,
): SimMemoryShadowReport {
  const legacySet = new Set(legacy.selectedKeys);
  const strictSet = new Set(strict.selectedKeys);
  const overlapCount = strict.selectedKeys.filter((key) => legacySet.has(key)).length;
  const legacyOnlyCount = legacy.selectedKeys.filter((key) => !strictSet.has(key)).length;
  const strictOnlyCount = strict.selectedKeys.filter((key) => !legacySet.has(key)).length;
  const exactOrderMatch =
    legacy.selectedKeys.length === strict.selectedKeys.length &&
    legacy.selectedKeys.every((key, index) => key === strict.selectedKeys[index]);
  return {
    event: "sim_memory.shadow_selection",
    mode: "shadow",
    totalCount: input.lessons.length,
    legacyEligibleCount: legacy.eligibleCount,
    legacyKeptCount: legacy.selection.selected.length,
    strictEligibleCount: strict.eligibleCount,
    strictKeptCount: strict.selection.selected.length,
    filteredCount: input.lessons.length - strict.eligibleCount,
    filteredByReason: strict.filteredByReason,
    overlapCount,
    legacyOnlyCount,
    strictOnlyCount,
    exactOrderMatch,
    exactSetMatch: legacyOnlyCount === 0 && strictOnlyCount === 0,
    hasProviderInstanceId: metadataString(input.providerInstanceId) !== undefined,
    hasDomain: metadataString(input.domain) !== undefined,
    taskPathCount: input.taskPaths.size,
    hasRole: input.role !== undefined,
  };
}

function selectSimMemoryContextWithSpans(input: SimMemoryContextSelectionInput): {
  readonly selection: LessonSectionSelection;
  readonly shadowReport?: SimMemoryShadowReport;
} {
  const mode = input.mode ?? SIM_MEMORY_DEFAULT_MODE;
  const strictInput =
    input.strictTaskPaths === undefined ? input : { ...input, taskPaths: input.strictTaskPaths };
  if (mode === "strict") {
    return { selection: runSimMemorySelection(strictInput, "strict").selection };
  }
  const legacy = runSimMemorySelection(input, "legacy");
  if (mode === "legacy") {
    return { selection: legacy.selection };
  }
  const strict = runSimMemorySelection(strictInput, "strict");
  return {
    selection: legacy.selection,
    shadowReport: buildShadowReport(strictInput, legacy, strict),
  };
}

function buildSkillsSection(
  skills: ReadonlyArray<CachedSkillDoc>,
  task: string,
  maxBytes: number,
): { readonly text: string | null; readonly truncated: boolean } {
  const header = "### Skills (.agents/skills)";
  if (skills.length === 0) return { text: null, truncated: false };
  if (maxBytes <= utf8ByteLength(header)) return { text: null, truncated: true };
  const taskStems = extractTaskWordStems(task);
  const ranked = skills
    .map((skill) => ({
      skill,
      score: scoreSkillAgainstTask(skill, task, taskStems),
    }))
    .toSorted((left, right) => right.score - left.score);

  // A long alphabetical catalog must not crowd out the requested skill or workspace rules.
  const indexBudget = Math.min(maxBytes, 1_024);
  let currentBlock = header;
  let shown = 0;
  let truncated = false;
  for (const [index, { skill }] of ranked.entries()) {
    const line = `\n- ${skill.name} (${skill.relativePath}): ${skill.description}`;
    const remainingAfter = skills.length - (index + 1);
    const omittedLine = remainingAfter > 0 ? `\n[+${remainingAfter} skills omitted]` : "";
    if (utf8ByteLength(currentBlock + line + omittedLine) > indexBudget) break;
    currentBlock += line;
    shown++;
    if (skill.descriptionTruncated) truncated = true;
  }
  if (shown < skills.length) {
    truncated = true;
    const omittedLine = `\n[+${skills.length - shown} skills omitted]`;
    if (utf8ByteLength(currentBlock + omittedLine) <= maxBytes) {
      currentBlock += omittedLine;
    }
  }

  for (const { skill, score } of ranked) {
    if (score < SKILL_EXCERPT_MIN_SCORE) break;
    if (skill.body.length === 0) continue;
    const excerptHeading = `\n\n#### Skill Excerpt: ${skill.name} (${skill.relativePath})\n`;
    const remainingBudget =
      maxBytes - utf8ByteLength(currentBlock) - utf8ByteLength(excerptHeading);
    const excerptCap = Math.min(DELEGATED_ROOT_SKILL_EXCERPT_MAX_BYTES, remainingBudget);
    if (excerptCap < 96) {
      truncated = true;
      break;
    }
    const marker = `[...truncated; read ${skill.relativePath} via ec_ws_read if needed]`;
    const renderedExcerpt = renderMarkdownDocument(skill.bodyDocument, excerptCap, {
      marker,
      label: "SKILL.md",
      sourcePath: skill.relativePath,
      outlineReserveBytes: Math.min(SKILL_OUTLINE_RESERVE_BYTES, Math.floor(excerptCap * 0.35)),
    });
    const nextCandidate = `${currentBlock}${excerptHeading}${renderedExcerpt.text}`;
    if (utf8ByteLength(nextCandidate) > maxBytes) {
      truncated = true;
      break;
    }
    if (renderedExcerpt.truncated) truncated = true;
    currentBlock = nextCandidate;
  }

  return { text: currentBlock, truncated };
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function unescapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

const loadProjectLessonSnapshotResult = Effect.fn("DelegatedRootContext.loadProjectLessonSnapshot")(
  function* (
    root: string,
    projectId: NonNullable<OrchestrationV2Run["lessonRootBinding"]>["projectId"],
  ) {
    const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const store = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    if (Option.isNone(config) || Option.isNone(store)) {
      return { snapshot: undefined, failed: false } as const;
    }
    const canonicalRoot = yield* (yield* FileSystem.FileSystem).realPath(root);
    const overlayPath = yield* resolveRegisteredProjectLessonPath(
      root,
      config.value.stateDir,
      projectId,
    ).pipe(Effect.provideService(ProjectStore.ProjectStoreV2, store.value));
    const lessons = yield* readProjectLessonsSnapshot({
      workspaceRoot: canonicalRoot,
      overlayPath,
      stateDir: config.value.stateDir,
      authorizedProjectId: projectId,
    });
    return {
      snapshot: {
        ...lessons,
        lessonCanonicalRoot: canonicalRoot,
        lessonSignature: `${lessons.seed.contentHash}:${lessons.overlay.contentHash}`,
        isRegisteredProjectRoot: overlayPath !== undefined,
      },
      failed: false,
    } as const;
  },
  catchNonInterruptCause((cause) => {
    const squashed = Cause.squash(cause);
    const isNotFound =
      Predicate.isObject(squashed) &&
      "reason" in squashed &&
      Predicate.isObject(squashed.reason) &&
      (squashed.reason as { readonly _tag?: unknown })._tag === "NotFound";
    return Effect.succeed({ snapshot: undefined, failed: !isNotFound } as const);
  }),
);

const loadProjectLessonSnapshot = (
  root: string,
  projectId: NonNullable<OrchestrationV2Run["lessonRootBinding"]>["projectId"],
) => loadProjectLessonSnapshotResult(root, projectId).pipe(Effect.map((result) => result.snapshot));

function snapshotMatchesLiveSimEntries(
  before: Effect.Success<ReturnType<typeof loadProjectLessonSnapshot>>,
  after: Effect.Success<ReturnType<typeof loadProjectLessonSnapshot>>,
  entries: ReadonlyArray<LessonEntry>,
): before is NonNullable<Effect.Success<ReturnType<typeof loadProjectLessonSnapshot>>> {
  if (before === undefined || !before.isRegisteredProjectRoot || entries.length === 0) {
    return false;
  }
  const renderedById = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (isInactiveLesson(entry)) continue;
    const text = normalizeLessonText(entry.text);
    const texts = renderedById.get(entry.id);
    if (texts === undefined) renderedById.set(entry.id, new Set([text]));
    else texts.add(text);
  }
  const coversSnapshot = before.lessons.every(
    (lesson) =>
      isInactiveLesson(lesson) ||
      renderedById.get(lesson.id)?.has(normalizeLessonText(lesson.text)) === true,
  );
  return before.lessonSignature === after?.lessonSignature && coversSnapshot;
}

function sameRenderedBulletMultiset(
  deliveredBullets: ReadonlyArray<string>,
  expectedBullets: ReadonlyArray<string>,
): boolean {
  if (deliveredBullets.length !== expectedBullets.length) return false;
  const remaining = new Map<string, number>();
  for (const bullet of expectedBullets) {
    remaining.set(bullet, (remaining.get(bullet) ?? 0) + 1);
  }
  for (const bullet of deliveredBullets) {
    const count = remaining.get(bullet);
    if (count === undefined || count <= 0) return false;
    remaining.set(bullet, count - 1);
  }
  return true;
}

const PREINJECTED_WORKSPACE_CONTEXT_RE =
  /<preinjected_workspace_context root="([^"]+)">\r?\n([\s\S]*?)\r?\n<\/preinjected_workspace_context>/g;
const PREINJECTED_LESSONS_HEADER_RE =
  /(?:^|\n)### Lessons \(\.agents\/lessons\.md, showing (\d+) top-ranked of (\d+) total\)\n/;

export const reconstructPreinjectedLessonsFromPrompt = Effect.fn(
  "DelegatedRootContext.reconstructPreinjectedLessonsFromPrompt",
)(
  function* (input: {
    readonly deliveredPrompt: string;
    readonly lessonRootBinding: NonNullable<OrchestrationV2Run["lessonRootBinding"]> | undefined;
    readonly role: LessonRole | undefined;
  }): Effect.fn.Return<PreinjectedLessons | undefined, never, FileSystem.FileSystem | Path.Path> {
    if (input.lessonRootBinding === undefined) return undefined;
    const path = yield* Path.Path;
    const binding = input.lessonRootBinding;
    const expectedRoot = exactLessonRootPath(binding.root, path.sep);

    for (const match of input.deliveredPrompt.matchAll(PREINJECTED_WORKSPACE_CONTEXT_RE)) {
      const extractedRoot = unescapeXmlAttribute(match[1]!);
      if (exactLessonRootPath(extractedRoot, path.sep) !== expectedRoot) continue;
      const inner = match[2]!.replace(/\r\n/g, "\n");
      const headerMatch = PREINJECTED_LESSONS_HEADER_RE.exec(inner);
      if (headerMatch === null) continue;
      const headerStart = headerMatch.index + (headerMatch[0].startsWith("\n") ? 1 : 0);
      const bodyStart = headerMatch.index + headerMatch[0].length;
      const nextSectionOffset = inner.indexOf("\n\n### ", bodyStart);
      const sectionEnd = nextSectionOffset === -1 ? inner.length : nextSectionOffset;
      const shownCount = Number(headerMatch[1]);
      const totalCount = Number(headerMatch[2]);
      const block = inner.slice(headerStart, sectionEnd).trimEnd();
      const body = inner.slice(bodyStart, sectionEnd).trimEnd();
      if (
        !Number.isSafeInteger(shownCount) ||
        shownCount <= 0 ||
        !Number.isSafeInteger(totalCount) ||
        shownCount > totalCount ||
        body.includes(DELEGATED_ROOT_TRUNCATION_MARKER)
      ) {
        continue;
      }
      const deliveredBullets = body.split(/\n(?=- )/).map((line) => line.trimEnd());
      if (
        deliveredBullets.length !== shownCount ||
        deliveredBullets.some((bullet) => !bullet.startsWith("- "))
      ) {
        continue;
      }

      const before = yield* loadProjectLessonSnapshot(extractedRoot, binding.projectId);
      if (before === undefined) continue;
      const simMemoryOption = yield* Effect.serviceOption(SimMemoryService.SimMemoryService);
      let entries: ReadonlyArray<LessonEntry>;
      if (Option.isSome(simMemoryOption)) {
        const projectIds = [binding.projectId];
        const caller = { canRead: true, canOperate: false, canManageGlobal: false, projectIds };
        const result = yield* simMemoryOption.value
          .list(caller, { projectIds })
          .pipe(Effect.option);
        if (Option.isNone(result)) continue;
        entries = result.value.records.map(simRecordToLesson);
        const after = yield* loadProjectLessonSnapshot(extractedRoot, binding.projectId);
        if (!snapshotMatchesLiveSimEntries(before, after, entries)) continue;
      } else {
        entries = before.lessons;
      }

      if (totalCount !== entries.length) continue;
      const eligible = entries.filter((entry) => isEligibleLessonForRole(entry, input.role));
      if (shownCount !== eligible.length) continue;
      if (eligible.some((entry) => !isLosslessLessonBullet(entry))) continue;
      const expectedBullets = eligible.map((entry) =>
        escapeXmlText(formatLessonBullet(entry)).replace(/\r\n/g, "\n").trimEnd(),
      );
      if (!sameRenderedBulletMultiset(deliveredBullets, expectedBullets)) continue;

      return {
        canonicalRoot: before.lessonCanonicalRoot,
        signature: before.lessonSignature,
        role: input.role,
        lessonCount: shownCount,
        truncated: shownCount < totalCount,
        block,
      };
    }

    return undefined;
  },
  catchNonInterruptCause(() => Effect.undefined),
);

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

const SIGNATURE_TOOLS: Readonly<Record<string, Tool.Any>> = {
  delegate_task: DELEGATE_TASK_SIGNATURE_TOOL,
  ec_build_hint: BuildHintToolkit.tools.ec_build_hint,
  ec_checklist: ScratchpadToolkit.tools.ec_checklist,
  ec_scratchpad: ScratchpadToolkit.tools.ec_scratchpad,
  ec_ws_map: WorkspaceToolkit.tools.ec_ws_map,
  ec_ws_search: WorkspaceToolkit.tools.ec_ws_search,
  ec_ws_symbols: WorkspaceToolkit.tools.ec_ws_symbols,
  ec_ws_read: WorkspaceToolkit.tools.ec_ws_read,
  ec_ws_replace: WorkspaceToolkit.tools.ec_ws_replace,
  ec_ws_recent: WorkspaceToolkit.tools.ec_ws_recent,
  ec_diff: WorkspaceToolkit.tools.ec_diff,
  ec_verify: ReviewToolkit.tools.ec_verify,
  ec_verify_diff: ReviewToolkit.tools.ec_verify_diff,
};

export type RoleToolSignatureLane =
  | "orchestrator"
  | "solo"
  | "planner"
  | "coder"
  | "reviewer"
  | "inspector";

const ROLE_PREINJECTED_TOOL_NAMES: Readonly<
  Record<RoleToolSignatureLane, ReadonlyArray<keyof typeof SIGNATURE_TOOLS>>
> = {
  orchestrator: ORCHESTRATOR_PREINJECTED_TOOL_NAMES,
  solo: ["ec_ws_read", "ec_ws_replace", "ec_diff", "ec_verify", "ec_verify_diff"],
  planner: ["ec_ws_map", "ec_ws_read", "ec_checklist", "ec_scratchpad", "delegate_task"],
  coder: ["ec_ws_read", "ec_ws_replace", "ec_diff", "ec_verify", "ec_scratchpad"],
  reviewer: ["ec_ws_read", "ec_diff", "ec_verify", "ec_verify_diff"],
  inspector: ["ec_ws_map", "ec_ws_search", "ec_ws_read", "ec_ws_recent"],
};

function resolveRoleToolSignatureLane(
  role?: string,
  options?: { readonly solo?: boolean | undefined },
): RoleToolSignatureLane | undefined {
  const normalized = role?.trim().toLowerCase();
  if (options?.solo === true) {
    return normalized === undefined ||
      normalized.length === 0 ||
      normalized === "orchestrator" ||
      normalized === "solo"
      ? "solo"
      : undefined;
  }
  switch (normalized) {
    case "orchestrator":
      return "orchestrator";
    case "solo":
      return "solo";
    case "planner":
      return "planner";
    case "inspector":
    case "research":
    case "researcher":
    case "architect":
    case "performance-specialist":
      return "inspector";
    case "coder":
    case "implementation":
    case "implementer":
    case "debugger":
    case "integration-specialist":
      return "coder";
    case "reviewer":
    case "review":
    case "security-reviewer":
    case "test":
    case "test-engineer":
      return "reviewer";
    default:
      return undefined;
  }
}

const COMPACT_ROLE_TOOL_SIGNATURES: Readonly<
  Partial<
    Record<RoleToolSignatureLane, Readonly<Partial<Record<keyof typeof SIGNATURE_TOOLS, string>>>>
  >
> = {
  planner: {
    ec_scratchpad: "ec_scratchpad(action:'append',note,checklistItemId)",
  },
  coder: {
    ec_scratchpad: "ec_scratchpad(action:'append',note,checklistItemId)",
  },
};

const cachedRoleToolSignaturesSections = new Map<RoleToolSignatureLane, string>();

export function buildRoleToolSignaturesSection(
  role: RoleToolSignatureLane | string,
  options?: { readonly solo?: boolean | undefined },
): string {
  const lane = resolveRoleToolSignatureLane(role, options) ?? "orchestrator";
  const cached = cachedRoleToolSignaturesSections.get(lane);
  if (cached !== undefined) return cached;
  const toolNames = ROLE_PREINJECTED_TOOL_NAMES[lane];
  const compactOverrides = COMPACT_ROLE_TOOL_SIGNATURES[lane];
  const lines = toolNames.map((name) => {
    const signature =
      compactOverrides?.[name] ??
      formatCompactToolSignature(name, advertisedJsonSchema(SIGNATURE_TOOLS[name]!));
    return `- \`${signature}\``;
  });
  const rendered = [
    "### eccode Tool Signatures",
    "Required params omit `?`; optional params end with `?`.",
    ...lines,
  ].join("\n");
  cachedRoleToolSignaturesSections.set(lane, rendered);
  return rendered;
}

export function buildOrchestratorToolSignaturesSection(): string {
  return buildRoleToolSignaturesSection("orchestrator");
}

function resolveWorkspaceInlineMaxBytes(
  maxBytes: number | undefined,
  inlineMaxBytes: number | undefined,
): number {
  let effective = DELEGATED_ROOT_DEFAULT_INLINE_MAX_BYTES;
  if (maxBytes !== undefined) {
    effective = Math.min(effective, Math.max(0, Math.floor(maxBytes)));
  }
  if (inlineMaxBytes !== undefined) {
    effective = Math.min(effective, Math.max(0, Math.floor(inlineMaxBytes)));
  }
  return Number.isFinite(effective) ? effective : 0;
}

function buildContextPreinjectionSpanAttributes(
  selection: PreinjectedRootContextSelection,
  hasTeamState: boolean,
): Record<string, string | number | boolean> {
  return {
    contextPreinjectionStatus:
      selection.contextPreinjectionStatus ??
      (selection.text === undefined ? "missing" : "complete"),
    contextPreinjectionBytes:
      selection.bytes ?? (selection.text === undefined ? 0 : utf8ByteLength(selection.text)),
    contextPreinjectionInlineMaxBytes:
      selection.inlineMaxBytes ?? DELEGATED_ROOT_DEFAULT_INLINE_MAX_BYTES,
    contextPreinjectionSimMemoryCount: selection.selectedSimMemory.length,
    contextPreinjectionHasTeamState: hasTeamState,
  };
}

const SIM_STRICT_FILTER_REASON_ALLOWLIST: Readonly<Record<SimStrictFilterReason, true>> = {
  suppressed: true,
  inactive_lifecycle: true,
  role_mismatch: true,
  invalid_policy: true,
  candidate_policy: true,
  inactive_policy: true,
  stale_verified_revision: true,
  provider_missing: true,
  provider_mismatch: true,
  domain_conflict: true,
  path_missing: true,
  path_mismatch: true,
  domain_missing_or_mismatch: true,
};

const SIM_STRICT_FILTER_REASONS = Object.keys(
  SIM_STRICT_FILTER_REASON_ALLOWLIST,
) as ReadonlyArray<SimStrictFilterReason>;

class SimMemoryShadowReportSink extends Context.Service<
  SimMemoryShadowReportSink,
  (report: SimMemoryShadowReport) => void
>()("ec/mcp/delegatedRootContext/SimMemoryShadowReportSink") {}

function sanitizeShadowFilteredByReason(
  filteredByReason: Readonly<Partial<Record<SimStrictFilterReason, number>>>,
  totalCount: number,
): string {
  const maxCount = Number.isFinite(totalCount) && totalCount > 0 ? Math.trunc(totalCount) : 0;
  const safe: Partial<Record<SimStrictFilterReason, number>> = {};
  for (const reason of SIM_STRICT_FILTER_REASONS) {
    const raw = filteredByReason[reason];
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      const bounded = Math.min(Math.trunc(raw), maxCount);
      if (bounded > 0) {
        safe[reason] = bounded;
      }
    }
  }
  return JSON.stringify(safe);
}

function buildSimMemoryShadowSpanAttributes(
  shadowReport: SimMemoryShadowReport,
): Record<string, string | number | boolean> {
  return {
    simMemoryMode: shadowReport.mode,
    simMemoryTotalCount: shadowReport.totalCount,
    simMemoryLegacyKeptCount: shadowReport.legacyKeptCount,
    simMemoryStrictKeptCount: shadowReport.strictKeptCount,
    simMemoryFilteredCount: shadowReport.filteredCount,
    simMemoryFilteredByReason: sanitizeShadowFilteredByReason(
      shadowReport.filteredByReason,
      shadowReport.totalCount,
    ),
    simMemoryExactSetMatch: shadowReport.exactSetMatch,
    simMemoryHasRole: shadowReport.hasRole,
    simMemoryHasDomain: shadowReport.hasDomain,
    simMemoryHasProviderInstanceId: shadowReport.hasProviderInstanceId,
    simMemoryTaskPathCount: shadowReport.taskPathCount,
  };
}

function renderPreinjectedContext(
  root: string,
  snapshot: CachedRootSnapshot<ReadonlyArray<ParsedRootLesson>> & {
    readonly lessonSignature?: string | undefined;
    readonly lessonCanonicalRoot?: string | undefined;
  },
  {
    task,
    role,
    fallbackRoot,
    providerInstanceId,
    model,
    domain,
    simMemoryMode,
    delegatedRole: roleHint,
    solo,
    maxBytes,
    inlineMaxBytes,
    taskFiles,
  }: DelegatedRootContextLoadInput,
): {
  readonly selection: PreinjectedRootContextSelection;
  readonly shadowReport?: SimMemoryShadowReport;
} {
  const readFailed = snapshot.readFailed === true;
  const openTag = `<preinjected_workspace_context root="${escapeXmlAttribute(root)}">\n`;
  const closeTag = "\n</preinjected_workspace_context>";
  const wrapperBytes = utf8ByteLength(openTag) + utf8ByteLength(closeTag);
  const effectiveMaxBytes = resolveWorkspaceInlineMaxBytes(maxBytes, inlineMaxBytes);
  const innerBudget = effectiveMaxBytes - wrapperBytes;
  const hasAgents = snapshot.agents !== null && snapshot.agents.text.trim().length > 0;
  const signatureLane =
    solo === true
      ? resolveRoleToolSignatureLane(role, { solo: true })
      : resolveRoleToolSignatureLane(role ?? roleHint);
  const candidateSignatures =
    signatureLane === undefined ? null : buildRoleToolSignaturesSection(signatureLane);
  const hasAnySource =
    hasAgents ||
    snapshot.skills.length > 0 ||
    snapshot.lessons.length > 0 ||
    candidateSignatures !== null;
  const baseCaps: DelegatedRootContextCaps = {
    inlineMaxBytes: effectiveMaxBytes,
    agentsMaxBytes: Math.min(DELEGATED_ROOT_AGENTS_MAX_BYTES, Math.max(0, innerBudget)),
    skillsMaxBytes: Math.min(SKILLS_SECTION_MAX_BYTES, Math.max(0, innerBudget)),
    skillExcerptMaxBytes: Math.min(
      DELEGATED_ROOT_SKILL_EXCERPT_MAX_BYTES,
      Math.max(0, innerBudget),
    ),
    lessonsMaxBytes: Math.min(DELEGATED_ROOT_LESSONS_MAX_BYTES, Math.max(0, innerBudget)),
  };
  if (
    innerBudget <= 0 ||
    (effectiveMaxBytes < DELEGATED_ROOT_CONTEXT_MAX_BYTES &&
      innerBudget <= utf8ByteLength(DELEGATED_ROOT_TRUNCATION_MARKER))
  ) {
    return {
      selection: {
        text: undefined,
        selectedSimMemory: [],
        contextPreinjectionStatus: readFailed ? "failed" : hasAnySource ? "partial" : "missing",
        inlineMaxBytes: effectiveMaxBytes,
        caps: baseCaps,
        bytes: 0,
      },
    };
  }

  const taskSignals = extractTextSignals(task);
  const normalizedRoot = normalizeCandidatePath(root);
  const normalizedFallbackRoot =
    solo !== true && fallbackRoot !== undefined && fallbackRoot.trim().length > 0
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
  const inferredRole =
    solo === true ? undefined : normalizeDelegatedRole(delegatedRoleFromPrompt(task));
  const normalizedRole = solo === true ? undefined : normalizeDelegatedRole(role);
  const effectiveRole = isLessonRole(normalizedRole)
    ? normalizedRole
    : isLessonRole(inferredRole)
      ? inferredRole
      : undefined;

  let skillsMaxBytes = SKILLS_SECTION_MAX_BYTES;
  let lessonsMaxBytes = DELEGATED_ROOT_LESSONS_MAX_BYTES;
  if (effectiveMaxBytes < DELEGATED_ROOT_CONTEXT_MAX_BYTES) {
    const minAgentsReserve = utf8ByteLength(DELEGATED_ROOT_TRUNCATION_MARKER) + 32;
    const agentsReserve = hasAgents
      ? Math.min(utf8ByteLength(snapshot.agents!.text) + 16, Math.floor(innerBudget * 0.5))
      : 0;
    const tailBudget = Math.max(
      0,
      innerBudget - (agentsReserve >= minAgentsReserve ? agentsReserve + 2 : 0),
    );
    if (snapshot.skills.length > 0 && snapshot.lessons.length > 0) {
      skillsMaxBytes = Math.min(SKILLS_SECTION_MAX_BYTES, Math.floor(tailBudget * 0.45));
      lessonsMaxBytes = Math.min(DELEGATED_ROOT_LESSONS_MAX_BYTES, tailBudget);
    } else {
      skillsMaxBytes = Math.min(SKILLS_SECTION_MAX_BYTES, tailBudget);
      lessonsMaxBytes = Math.min(DELEGATED_ROOT_LESSONS_MAX_BYTES, tailBudget);
    }
  }
  const skillsResult = buildSkillsSection(snapshot.skills, task, skillsMaxBytes);
  const skillsSection = skillsResult.text;
  if (effectiveMaxBytes < DELEGATED_ROOT_CONTEXT_MAX_BYTES && skillsSection !== null) {
    lessonsMaxBytes = Math.min(
      lessonsMaxBytes,
      Math.max(0, lessonsMaxBytes - utf8ByteLength(skillsSection) - 2),
    );
  }
  const trustedRoots =
    solo !== true && fallbackRoot !== undefined && fallbackRoot.trim().length > 0
      ? [root, fallbackRoot.trim()]
      : [root];
  const strictExtraPaths = extractStrictTaskFilePaths(taskFiles, trustedRoots);
  const strictTaskPaths = strictExtraPaths.length === 0 ? undefined : new Set(taskPaths);
  if (strictTaskPaths !== undefined) {
    for (const filePath of strictExtraPaths) {
      strictTaskPaths.add(filePath);
      const last = filePath.slice(filePath.lastIndexOf("/") + 1);
      if (FILE_EXTENSION_RE.test(last)) {
        strictTaskPaths.add(last);
      }
    }
  }
  const { selection: lessons, shadowReport } = selectSimMemoryContextWithSpans({
    lessons: snapshot.lessons,
    taskSignals,
    taskPaths,
    ...(strictTaskPaths === undefined ? {} : { strictTaskPaths }),
    role: effectiveRole,
    maxBytes: lessonsMaxBytes,
    providerInstanceId,
    model,
    domain:
      domain ??
      inferSimMemoryDomain({
        role: solo === true ? undefined : (roleHint ?? role ?? inferredRole),
        task,
        taskPaths,
      }),
    mode: simMemoryMode,
  });
  const baseTailSections = [skillsSection, lessons.text].filter(
    (section): section is string => section !== null && section.length > 0,
  );
  const baseTailText = baseTailSections.join("\n\n");
  const baseTailBytes = baseTailText.length > 0 ? utf8ByteLength(baseTailText) : 0;
  const agentsHeaderBytes = utf8ByteLength("### AGENTS.md\n");
  const minAgentsSectionBytes = hasAgents
    ? Math.min(
        agentsHeaderBytes + utf8ByteLength(snapshot.agents!.text.trim()),
        agentsHeaderBytes + utf8ByteLength(DELEGATED_ROOT_TRUNCATION_MARKER) + 32,
      )
    : 0;
  let toolSignaturesSection: string | null = null;
  let toolSignaturesOmitted = false;
  if (candidateSignatures !== null) {
    const sigBytes = utf8ByteLength(candidateSignatures);
    const sigJoiner = baseTailBytes > 0 ? 2 : 0;
    const neededWithSignatures = baseTailBytes + sigJoiner + sigBytes;
    const agentsFitsWithoutSignatures =
      hasAgents &&
      baseTailBytes + (baseTailBytes > 0 ? 2 : 0) + minAgentsSectionBytes <= innerBudget;
    const reservedForAgents = agentsFitsWithoutSignatures ? minAgentsSectionBytes + 2 : 0;
    if (neededWithSignatures + reservedForAgents <= innerBudget) {
      toolSignaturesSection = candidateSignatures;
    } else {
      toolSignaturesOmitted = true;
    }
  }

  const tailSections = [skillsSection, lessons.text, toolSignaturesSection].filter(
    (section): section is string => section !== null && section.length > 0,
  );
  const tailText = tailSections.join("\n\n");
  const tailBytes = tailText.length > 0 ? utf8ByteLength(tailText) : 0;

  let agentsSection: string | null = null;
  let agentsTruncated = false;
  let resolvedAgentsMaxBytes = Math.min(DELEGATED_ROOT_AGENTS_MAX_BYTES, Math.max(0, innerBudget));
  if (hasAgents) {
    const agentsHeader = "### AGENTS.md\n";
    const joinerBytes = tailBytes > 0 ? 2 : 0;
    const availableForAgentsBody = Math.min(
      DELEGATED_ROOT_AGENTS_MAX_BYTES,
      innerBudget - tailBytes - joinerBytes - utf8ByteLength(agentsHeader),
    );
    resolvedAgentsMaxBytes = Math.max(0, availableForAgentsBody);
    if (availableForAgentsBody > utf8ByteLength(DELEGATED_ROOT_TRUNCATION_MARKER)) {
      const renderedAgents = renderMarkdownDocument(snapshot.agents!, availableForAgentsBody, {
        marker: DELEGATED_ROOT_TRUNCATION_MARKER,
        label: "AGENTS.md",
        sourcePath: "AGENTS.md",
        outlineReserveBytes: AGENTS_OUTLINE_RESERVE_BYTES,
      });
      agentsSection = agentsHeader + renderedAgents.text;
      agentsTruncated = renderedAgents.truncated;
    } else {
      agentsTruncated = true;
    }
  }

  const resolvedCaps: DelegatedRootContextCaps = {
    inlineMaxBytes: effectiveMaxBytes,
    agentsMaxBytes: resolvedAgentsMaxBytes,
    skillsMaxBytes,
    skillExcerptMaxBytes: Math.min(DELEGATED_ROOT_SKILL_EXCERPT_MAX_BYTES, skillsMaxBytes),
    lessonsMaxBytes,
  };

  const allSections = [agentsSection, ...tailSections].filter(
    (section): section is string => section !== null && section.length > 0,
  );
  if (allSections.length === 0) {
    return {
      selection: {
        text: undefined,
        selectedSimMemory: [],
        contextPreinjectionStatus: readFailed
          ? "failed"
          : hasAnySource ||
              agentsTruncated ||
              skillsResult.truncated ||
              lessons.truncated ||
              toolSignaturesOmitted
            ? "partial"
            : "missing",
        inlineMaxBytes: effectiveMaxBytes,
        caps: resolvedCaps,
        bytes: 0,
      },
      ...(shadowReport === undefined ? {} : { shadowReport }),
    };
  }

  const originalInner = allSections.join("\n\n").replace(/\r\n/g, "\n");
  const prefix = [agentsSection, skillsSection].filter(Boolean).join("\n\n").replace(/\r\n/g, "\n");
  const lessonOffset = prefix.length === 0 ? 0 : prefix.length + 2;
  const outerTruncated = utf8ByteLength(originalInner) > innerBudget;
  const inner = outerTruncated
    ? truncateUtf8OnLineBoundary(originalInner, innerBudget).text
    : originalInner;
  const text = `${openTag}${inner}${closeTag}`;
  const offset = openTag.length + lessonOffset;
  const spans = lessons.spans.map((span) => ({
    ...span,
    startOffset: span.startOffset + offset,
    endOffset: span.endOffset + offset,
  }));
  const original = `${openTag}${originalInner}${closeTag}`;
  const selectedSimMemorySpans = filterSimMemorySpans(original, text, spans);
  const lessonBlock = lessons.text;
  const truncated =
    agentsTruncated ||
    skillsResult.truncated ||
    lessons.truncated ||
    toolSignaturesOmitted ||
    outerTruncated;
  const contextPreinjectionStatus: ContextPreinjectionStatus =
    readFailed || truncated ? "partial" : "complete";
  return {
    selection: {
      text,
      selectedSimMemory: selectedSimMemorySpans.map(simRef),
      selectedSimMemorySpans,
      contextPreinjectionStatus,
      inlineMaxBytes: effectiveMaxBytes,
      caps: resolvedCaps,
      bytes: utf8ByteLength(text),
      ...(snapshot.lessonSignature !== undefined &&
      lessons.selected.length > 0 &&
      inner.includes(lessonBlock)
        ? {
            preinjectedLessons: {
              canonicalRoot: snapshot.lessonCanonicalRoot ?? root,
              signature: snapshot.lessonSignature,
              role: effectiveRole,
              lessonCount: lessons.selected.length,
              truncated:
                lessons.selected.length < snapshot.lessons.length || lessons.truncatedBullet,
              block: lessonBlock,
            },
          }
        : {}),
    },
    ...(shadowReport === undefined ? {} : { shadowReport }),
  };
}

const readFileStamp = (fileSystem: FileSystem.FileSystem, targetPath: string) =>
  fileSystem.stat(targetPath).pipe(
    Effect.map((info): FileStamp | null =>
      info.type === "File"
        ? {
            mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? null,
            size: Number(info.size),
          }
        : null,
    ),
  );

interface OptionalFileReadResult<A> {
  readonly value: A | null;
  readonly failed: boolean;
}

const statRegularFileResult = (
  fileSystem: FileSystem.FileSystem,
  targetPath: string,
): Effect.Effect<OptionalFileReadResult<FileStamp>, never> =>
  readFileStamp(fileSystem, targetPath).pipe(
    Effect.map((stamp): OptionalFileReadResult<FileStamp> => ({ value: stamp, failed: false })),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed({ value: null, failed: false }),
    ),
    catchNonInterruptCause(() => Effect.succeed({ value: null, failed: true })),
  );

const readOptionalFileStringResult = (
  fileSystem: FileSystem.FileSystem,
  targetPath: string,
): Effect.Effect<OptionalFileReadResult<string>, never> =>
  fileSystem.readFileString(targetPath).pipe(
    Effect.map((content): OptionalFileReadResult<string> => ({ value: content, failed: false })),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed({ value: null, failed: false }),
    ),
    catchNonInterruptCause(() => Effect.succeed({ value: null, failed: true })),
  );

interface DelegatedRootContextLoadInput {
  readonly lessonRootBinding?: NonNullable<OrchestrationV2Run["lessonRootBinding"]> | undefined;
  readonly root: string;
  readonly fallbackRoot?: string | undefined;
  readonly task: string;
  readonly role?: string | undefined;
  readonly delegatedRole?: string | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly model?: string | undefined;
  readonly domain?: SimMemoryDomain | undefined;
  readonly simMemoryMode?: SimMemoryMode | undefined;
  readonly solo?: boolean | undefined;
  readonly maxBytes?: number | undefined;
  readonly inlineMaxBytes?: number | undefined;
  readonly taskFiles?: ReadonlyArray<string> | undefined;
}

export interface DelegatedRootContextLoader {
  readonly loadWithSelection: (
    input: DelegatedRootContextLoadInput,
  ) => Effect.Effect<PreinjectedRootContextSelection, never, FileSystem.FileSystem | Path.Path>;
  readonly load: (
    input: DelegatedRootContextLoadInput,
  ) => Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path>;
}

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

const STRICT_ROOT_FILE_SUFFIX_RE =
  /^[.\s]*[^\s.].*\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|json|jsonc|md|yml|yaml|toml|sql|sh|ps1|cmd|bat|css|scss|html|po|sqlite|db)$/i;

function normalizeStrictTaskFilePath(
  raw: string,
  trustedRoots: ReadonlyArray<string>,
): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) return null;
  // Reject drive-relative Windows paths like `C:foo.ts` before stripping `:line[:col]`.
  if (/^[A-Za-z]:(?![/\\])/.test(trimmed)) return null;
  // `isAbsolutePath` ignores single leading `\`, which Windows treats as drive-rooted.
  if (/^\\(?![\\/])/.test(trimmed)) return null;
  const withoutLineSuffix = trimmed.replace(/:\d+(?::\d+)?$/, "");
  let relative = withoutLineSuffix;
  const isAbsoluteCandidate =
    isAbsolutePath(withoutLineSuffix) ||
    isNetworkPath(withoutLineSuffix) ||
    /^\/[A-Za-z]:[\\/]/.test(withoutLineSuffix);
  if (isAbsoluteCandidate) {
    let matched: string | null = null;
    for (const root of trustedRoots) {
      const trimmedRoot = root.trim();
      if (trimmedRoot.length === 0) continue;
      const rootIsWinOrNetwork =
        isWindowsAbsolutePath(stripSlashPrefixedWindowsDrive(trimmedRoot)) ||
        isNetworkPath(trimmedRoot);
      if (!rootIsWinOrNetwork && !trimmedRoot.startsWith("/")) continue;
      if (isNetworkPath(withoutLineSuffix) && !isNetworkPath(trimmedRoot)) continue;
      const candidateForRoot = rootIsWinOrNetwork
        ? withoutLineSuffix
        : withoutLineSuffix.replaceAll("\\", "/");
      const rel = workspaceRelativeFilePath(candidateForRoot, trimmedRoot);
      if (rel !== null && rel !== ".") {
        matched = rel;
        break;
      }
    }
    if (matched === null) return null;
    relative = matched;
  }
  const normalized = normalizeLessonPath(relative);
  if (normalized === undefined) return null;
  if (!normalized.includes("/") && !STRICT_ROOT_FILE_SUFFIX_RE.test(normalized)) return null;
  return normalized.toLowerCase();
}

function extractStrictTaskFilePaths(
  rawFiles: ReadonlyArray<string> | undefined,
  trustedRoots: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (rawFiles === undefined || rawFiles.length === 0) return [];
  const seen = new Set<string>();
  const collected: Array<string> = [];
  for (const file of rawFiles) {
    const normalized = normalizeStrictTaskFilePath(file, trustedRoots);
    if (normalized === null || seen.has(normalized)) continue;
    seen.add(normalized);
    collected.push(normalized);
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

interface TeamAdaptiveDecisionReadResult {
  readonly decision: AdaptiveExecutionDecision | undefined;
  readonly failed: boolean;
}

const readTeamAdaptiveDecision = Effect.fn("DelegatedRootContext.readTeamAdaptiveDecision")(
  function* (
    teamScope: TeamScratchpadScope,
  ): Effect.fn.Return<TeamAdaptiveDecisionReadResult, never, FileSystem.FileSystem | Path.Path> {
    let storeReadFailed = false;
    const configOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const threadsOption = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    if (Option.isSome(configOption) && Option.isSome(threadsOption)) {
      const fromStore = yield* readTeamScratchpad(teamScope.teamThreadId, { limit: 1 }).pipe(
        Effect.provideService(ServerConfig.ServerConfig, configOption.value),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threadsOption.value),
        Effect.map((page) => page.adaptiveDecision),
        catchNonInterruptCause(() => {
          storeReadFailed = true;
          return Effect.undefined;
        }),
      );
      if (fromStore !== undefined) return { decision: fromStore, failed: false };
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let indexReadFailed = false;
    const raw = yield* fileSystem
      .readFileString(path.join(teamScope.dir, "scratchpad-index.json"))
      .pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
        catchNonInterruptCause(() => {
          indexReadFailed = true;
          return Effect.succeed(null);
        }),
      );
    if (indexReadFailed) return { decision: undefined, failed: true };
    if (raw === null || raw.trim().length === 0) {
      return { decision: undefined, failed: storeReadFailed };
    }
    const decoded = decodeScratchpadIndexAdaptiveDecision(raw);
    if (Option.isNone(decoded)) {
      return { decision: undefined, failed: true };
    }
    return { decision: decoded.value.adaptiveDecision, failed: storeReadFailed };
  },
);

function formatChecklistItemLine(
  item: OrchestrationV2ThreadScratchpadItem,
  independentReviewer: boolean,
  active: boolean,
  maxBytes = Infinity,
): { readonly text: string; readonly truncated: boolean } {
  const ownerPart = !independentReviewer && item.owner ? ` (${item.owner})` : "";
  const summary = `- [${item.status}] ${item.id}${ownerPart} ${item.text}`;
  if (!active) {
    if (utf8ByteLength(summary) <= maxBytes) return { text: summary, truncated: false };
    return truncateUtf8OnLineBoundary(summary, maxBytes, "[...more item details via ec_checklist]");
  }
  const details: Array<string> = [];
  if (item.verifyCmd !== undefined && item.verifyCmd.trim().length > 0) {
    details.push(`verifyCmd=${item.verifyCmd.trim()}`);
  }
  if (item.acceptanceCriteria !== undefined && item.acceptanceCriteria.trim().length > 0) {
    details.push(`acceptanceCriteria=${item.acceptanceCriteria.trim()}`);
  }
  if (independentReviewer && item.baseSha !== undefined && item.baseSha.trim().length > 0) {
    details.push(`baseSha=${item.baseSha.trim()}`);
  }
  if (
    independentReviewer &&
    item.verificationEvidence !== undefined &&
    item.verificationEvidence.length > 0
  ) {
    const evidenceSummary = item.verificationEvidence
      .slice(-3)
      .map((ev) => {
        const command = ev.command ? ` (${ev.command})` : "";
        const summary = ev.summary ? ` ${ev.summary.slice(0, 120)}` : "";
        return `${ev.kind}:${ev.passed ? "pass" : "fail"}${command}${summary}`;
      })
      .join(", ");
    details.push(`evidence=[${evidenceSummary}]`);
    if (item.verificationEvidence.some((ev) => ev.passed)) {
      details.push("skip identical passing ec_verify unless diff changed or gap remains");
    }
  }
  const detailText = details.join("; ");
  const files = item.files ?? [];
  const prefix = files.length ? `${summary} | files=[` : summary;
  const close = files.length ? "]" : "";
  const separator = files.length ? "; " : " | ";
  const suffix = detailText ? separator + detailText : "";
  const allFilesLine = prefix + files.join(", ") + close;
  const full = allFilesLine + suffix;
  if (utf8ByteLength(full) <= maxBytes) return { text: full, truncated: false };

  const marker = "; [...more item details via ec_checklist]";
  const prefixBudget = maxBytes - utf8ByteLength(marker);
  let line = allFilesLine;
  if (utf8ByteLength(allFilesLine) > prefixBudget) {
    const available = prefixBudget - utf8ByteLength(prefix + close);
    const omitted = (count: number) => `... (+${files.length - count} more)`;
    const kept: string[] = [];
    let used = 0;
    for (const file of files) {
      const count = kept.length + 1;
      const nextUsed = used + utf8ByteLength(file) + (count > 1 ? 2 : 0);
      const reserve = count < files.length ? 2 + utf8ByteLength(omitted(count)) : 0;
      if (nextUsed + reserve > available) break;
      kept.push(file);
      used = nextUsed;
    }
    if (kept.length < files.length) kept.push(omitted(kept.length));
    line = prefix + kept.join(", ") + close;
  }
  if (utf8ByteLength(line) > prefixBudget) {
    return {
      text: truncateUtf8OnLineBoundary(summary, maxBytes, marker.trimStart()).text,
      truncated: true,
    };
  }
  if (detailText && utf8ByteLength(line + suffix) <= maxBytes) {
    return { text: line + suffix, truncated: true };
  }
  const remaining = Math.max(0, maxBytes - utf8ByteLength(line + marker));
  const suffixHead = sliceUtf8Cleanly(suffix, remaining);
  return { text: (line + suffixHead).trimEnd() + marker, truncated: true };
}

function formatAssignedChecklistSection(
  item: OrchestrationV2ThreadScratchpadItem,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: true };
  const marker = "[...more item details via ec_checklist]";
  const headerLines = [
    "Assigned checklist item (sole assigned scope):",
    `- Item: ${item.id} [${item.status}] ${item.text.trim()}`,
  ];
  const files = (item.files ?? []).map((file) => file.trim()).filter(Boolean);
  const acceptance = item.acceptanceCriteria?.trim() ?? "";
  const verifyCmd = item.verifyCmd?.trim() ?? "";
  const lines = [...headerLines];
  let truncated = false;
  if (item.dependsOn?.length) {
    const ids = item.dependsOn.slice(0, 5).join(", ");
    if (item.dependsOn.length > 5) truncated = true;
    lines.push(
      `- Depends on: ${ids}${item.dependsOn.length > 5 ? " (+more via ec_checklist)" : ""}`,
    );
  }
  const pathsLabel = "- Owned paths: ";
  const acceptanceLabel = "- Acceptance criteria: ";
  const commandLabel = "- Expected check: ";
  const all = [
    ...lines,
    ...(files.length ? [pathsLabel + files.join(", ")] : []),
    ...(acceptance ? [acceptanceLabel + acceptance] : []),
    ...(verifyCmd ? [commandLabel + verifyCmd] : []),
  ].join("\n");
  if (utf8ByteLength(all) <= maxBytes) return { text: all, truncated };

  const available = () => maxBytes - utf8ByteLength(lines.join("\n")) - utf8ByteLength(marker) - 2;
  const reserved = (files.length ? 128 : 0) + (acceptance ? 160 : 0);
  // A partial command or path can redirect the worker to the wrong scope.
  const command = !verifyCmd
    ? ""
    : commandLabel +
      (utf8ByteLength(commandLabel + verifyCmd) + reserved <= available()
        ? verifyCmd
        : "read the full command via ec_checklist");
  const commandBytes = command ? utf8ByteLength(command) + 1 : 0;
  if (files.length) {
    const budget = available() - commandBytes - (acceptance ? 160 : 0) - utf8ByteLength(pathsLabel);
    const kept: string[] = [];
    const omitted = (count: number) => `... (+${files.length - count} more)`;
    let used = 0;
    for (const file of files) {
      const count = kept.length + 1;
      const next = used + utf8ByteLength(file) + (count > 1 ? 2 : 0);
      const reserve = count < files.length ? 2 + utf8ByteLength(omitted(count)) : 0;
      if (next + reserve > budget) break;
      kept.push(file);
      used = next;
    }
    if (kept.length < files.length) kept.push(omitted(kept.length));
    lines.push(pathsLabel + kept.join(", "));
  }
  if (acceptance) {
    const budget = available() - commandBytes - utf8ByteLength(acceptanceLabel);
    if (budget > 3) {
      lines.push(
        acceptanceLabel +
          (utf8ByteLength(acceptance) <= budget
            ? acceptance
            : sliceUtf8WithEllipsis(acceptance, budget).text),
      );
    }
  }
  if (command) lines.push(command);
  const candidate = [...lines, marker].join("\n");
  if (utf8ByteLength(candidate) <= maxBytes) {
    return { text: candidate, truncated: true };
  }
  return {
    text: truncateUtf8OnLineBoundary(lines.join("\n"), maxBytes, marker).text,
    truncated: true,
  };
}

function formatVerificationReceiptsSection(
  receipts: ReadonlyArray<CompletionReceiptSummary>,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (receipts.length === 0) return { text: "", truncated: false };
  if (maxBytes <= 0) return { text: "", truncated: true };
  const header = "Verification Receipts:\n";
  const bodyBudget = maxBytes - utf8ByteLength(header);
  if (bodyBudget <= 0) return { text: "", truncated: true };
  let truncated = receipts.length > 8;
  const lines = receipts.slice(-8).map((receipt) => {
    const checks =
      receipt.checks.length === 0
        ? ""
        : ` checks=[${receipt.checks.map((c) => `${c.source}:exit=${c.exitCode},err=${c.errorCount}`).join("; ")}]`;
    const shaRange =
      receipt.baseSha || receipt.headSha
        ? ` sha=${sliceUtf8Cleanly(receipt.baseSha ?? "?", 8)}..${sliceUtf8Cleanly(receipt.headSha ?? "?", 8)}`
        : "";
    if (receipt.files.length > 10) truncated = true;
    const files =
      receipt.files.length === 0 ? "" : ` files=[${receipt.files.slice(0, 10).join(", ")}]`;
    const itemTag = receipt.checklistItemId ? ` (${receipt.checklistItemId})` : "";
    return `- ${receipt.taskId}${itemTag} status=${receipt.status}${shaRange}${files} (+${receipt.additions}/-${receipt.deletions})${checks}`;
  });
  const body = truncateUtf8OnLineBoundary(
    lines.join("\n"),
    bodyBudget,
    "[...more verification receipts]",
  );
  if (body.text.length === 0) return { text: "", truncated: true };
  return {
    text: `${header}${body.text}`,
    truncated: truncated || body.truncated,
  };
}

function boundXmlWrappedBlock(
  openTag: string,
  inner: string,
  closeTag: string,
  maxBytes: number,
  marker: string,
): string | undefined {
  const wrapperBytes = utf8ByteLength(openTag) + utf8ByteLength(closeTag);
  const innerBudget = maxBytes - wrapperBytes;
  if (innerBudget <= 0) return undefined;
  const boundedInner =
    utf8ByteLength(inner) <= innerBudget
      ? inner
      : truncateUtf8OnLineBoundary(inner, innerBudget, marker).text;
  if (boundedInner.length === 0) return undefined;
  const block = `${openTag}${boundedInner}${closeTag}`;
  return utf8ByteLength(block) <= maxBytes ? block : undefined;
}

function fitCombinedTeamContext(input: {
  readonly workspace: string | undefined;
  readonly teamStateInner: string | undefined;
  readonly emptyTeamStateTag: string;
  readonly teamStateGuidance: string;
  readonly maxBytes: number;
}): { readonly text: string | undefined; readonly truncated: boolean } {
  const joinBlocks = (blocks: ReadonlyArray<string | undefined>): string | undefined => {
    const kept = blocks.filter((block): block is string => block !== undefined && block.length > 0);
    return kept.length === 0 ? undefined : kept.join("\n\n");
  };
  const fullState =
    input.teamStateInner === undefined
      ? input.emptyTeamStateTag
      : `<preinjected_team_state>\n${input.teamStateInner}\n</preinjected_team_state>`;
  const full = joinBlocks([
    input.workspace === undefined ? undefined : PREINJECTED_ROOT_CONTEXT_GUIDANCE,
    input.workspace,
    input.teamStateGuidance,
    fullState,
  ]);
  if (full !== undefined && utf8ByteLength(full) <= input.maxBytes) {
    return { text: full, truncated: false };
  }
  if (input.maxBytes <= 0) return { text: undefined, truncated: true };

  const teamOpen = "<preinjected_team_state>\n";
  const teamClose = "\n</preinjected_team_state>";
  const teamMarker = "[...truncated; read ec_checklist / ec_scratchpad if needed]";

  const fitWorkspaceToBudget = (budget: number): string | undefined => {
    if (input.workspace === undefined || budget <= 0) return undefined;
    if (utf8ByteLength(input.workspace) <= budget) return input.workspace;
    const closeTag = "\n</preinjected_workspace_context>";
    const nl = input.workspace.indexOf("\n");
    const closeIdx = input.workspace.lastIndexOf(closeTag);
    if (nl === -1 || closeIdx <= nl) return undefined;
    const openTag = input.workspace.slice(0, nl + 1);
    const inner = input.workspace.slice(nl + 1, closeIdx);
    return boundXmlWrappedBlock(openTag, inner, closeTag, budget, DELEGATED_ROOT_TRUNCATION_MARKER);
  };

  const fitTeamToBudget = (budget: number): string | undefined => {
    if (budget <= 0) return undefined;
    if (input.teamStateInner === undefined) {
      return utf8ByteLength(input.emptyTeamStateTag) <= budget
        ? input.emptyTeamStateTag
        : undefined;
    }
    return boundXmlWrappedBlock(teamOpen, input.teamStateInner, teamClose, budget, teamMarker);
  };

  // Prefer keeping both workspace and team state wrapped cleanly under the inline cap.
  if (input.workspace !== undefined) {
    const minTeamReserve =
      input.teamStateInner === undefined
        ? utf8ByteLength(input.emptyTeamStateTag)
        : utf8ByteLength(teamOpen) + utf8ByteLength(teamClose) + utf8ByteLength(teamMarker);
    const wsBudget = Math.max(
      0,
      input.maxBytes - (input.maxBytes >= minTeamReserve * 2 ? minTeamReserve + 2 : 0),
    );
    const fittedWorkspace = fitWorkspaceToBudget(wsBudget);
    if (fittedWorkspace !== undefined) {
      const remainingAfterWs = input.maxBytes - utf8ByteLength(fittedWorkspace) - 2;
      const fittedTeam = fitTeamToBudget(remainingAfterWs);
      const withBoth = joinBlocks([fittedWorkspace, fittedTeam]);
      if (withBoth !== undefined && utf8ByteLength(withBoth) <= input.maxBytes) {
        const withTeamGuidance = joinBlocks([
          fittedWorkspace,
          fittedTeam !== undefined ? input.teamStateGuidance : undefined,
          fittedTeam,
        ]);
        if (withTeamGuidance !== undefined && utf8ByteLength(withTeamGuidance) <= input.maxBytes) {
          const withAllGuidance = joinBlocks([
            PREINJECTED_ROOT_CONTEXT_GUIDANCE,
            fittedWorkspace,
            input.teamStateGuidance,
            fittedTeam,
          ]);
          if (withAllGuidance !== undefined && utf8ByteLength(withAllGuidance) <= input.maxBytes) {
            return { text: withAllGuidance, truncated: true };
          }
          return { text: withTeamGuidance, truncated: true };
        }
        return { text: withBoth, truncated: true };
      }
    }
  }

  const teamOnly = fitTeamToBudget(input.maxBytes);
  if (teamOnly !== undefined) {
    const withGuidance = joinBlocks([input.teamStateGuidance, teamOnly]);
    if (withGuidance !== undefined && utf8ByteLength(withGuidance) <= input.maxBytes) {
      return { text: withGuidance, truncated: true };
    }
    return { text: teamOnly, truncated: true };
  }

  const wsOnly = fitWorkspaceToBudget(input.maxBytes);
  return { text: wsOnly, truncated: true };
}

export const loadPreinjectedRootContextWithSelection = Effect.fn(
  "DelegatedRootContext.loadPreinjectedRootContextWithSelection",
)(function* (
  loader: DelegatedRootContextLoader,
  input: Omit<DelegatedRootContextLoadInput, "root"> & {
    readonly root: string | undefined;
    readonly teamScope?: TeamScratchpadScope;
    readonly activeChecklistItemId?: string | undefined;
    readonly adaptiveDecision?: AdaptiveExecutionDecision | undefined;
    readonly usageSaver?: UsageSaverSettings | undefined;
    readonly contextWindowTokens?: number | null | undefined;
    readonly taskFiles?: ReadonlyArray<string> | undefined;
    readonly omitEmptyTeamState?: boolean | undefined;
    readonly omitPeerNotes?: boolean | undefined;
    readonly skipTelemetry?: boolean | undefined;
  },
) {
  const explicitInlineMaxBytes =
    input.inlineMaxBytes === undefined ? undefined : Math.max(0, Math.floor(input.inlineMaxBytes));
  const workspaceInlineCap = resolveWorkspaceInlineMaxBytes(input.maxBytes, input.inlineMaxBytes);
  const hasTeamScope = input.teamScope !== undefined && input.solo !== true;
  let teamStateReadFailed = false;
  const independentReviewer = hasTeamScope
    ? isIndependentReviewerRole(input.delegatedRole ?? input.role, input.task)
    : false;
  const omitPeerNotes = independentReviewer || input.omitPeerNotes === true;
  const canonicalRoot =
    input.root !== undefined ? normalizeProjectPathForDispatch(input.root) : undefined;
  const rawActiveId = input.activeChecklistItemId?.trim();
  const activeId = rawActiveId !== undefined && rawActiveId.length > 0 ? rawActiveId : undefined;
  const explicitRole = (input.delegatedRole?.trim() || input.role?.trim() || "").toLowerCase();
  const isExplicitCoderRole =
    hasTeamScope &&
    !omitPeerNotes &&
    (explicitRole === "coder" ||
      explicitRole === "implementer" ||
      explicitRole === "implementation");
  const trustedItemRoots = new Set<string>();
  if (canonicalRoot !== undefined && canonicalRoot.length > 0) {
    trustedItemRoots.add(normalizeProjectPathForComparison(canonicalRoot));
  }
  const trimmedFallbackRoot = input.fallbackRoot?.trim();
  if (trimmedFallbackRoot !== undefined && trimmedFallbackRoot.length > 0) {
    trustedItemRoots.add(normalizeProjectPathForComparison(trimmedFallbackRoot));
  }
  const isItemInTrustedRoot = (item: OrchestrationV2ThreadScratchpadItem): boolean => {
    if (item.root === undefined) return true;
    const trimmed = item.root.trim();
    if (trimmed.length === 0) return false;
    return trustedItemRoots.has(normalizeProjectPathForComparison(trimmed));
  };
  const checklist = hasTeamScope
    ? yield* readTeamChecklist(input.teamScope!).pipe(
        catchNonInterruptCause(() => {
          teamStateReadFailed = true;
          return Effect.succeed({
            items: [] as ReadonlyArray<OrchestrationV2ThreadScratchpadItem>,
          });
        }),
      )
    : { items: [] as ReadonlyArray<OrchestrationV2ThreadScratchpadItem> };
  const assignedItem =
    isExplicitCoderRole && activeId !== undefined
      ? checklist.items.find((item) => item.id === activeId && isItemInTrustedRoot(item))
      : undefined;
  const effectiveTaskFiles = input.taskFiles ?? assignedItem?.files;

  let shadowReport: SimMemoryShadowReport | undefined;
  const selection: PreinjectedRootContextSelection =
    input.root === undefined
      ? {
          ...emptyRootContext,
          inlineMaxBytes: workspaceInlineCap,
        }
      : yield* loader
          .loadWithSelection({ ...input, root: input.root, taskFiles: effectiveTaskFiles })
          .pipe(
            Effect.provideService(SimMemoryShadowReportSink, (report) => {
              shadowReport = report;
            }),
          );
  const shadowSpanAttributes =
    shadowReport === undefined ? {} : buildSimMemoryShadowSpanAttributes(shadowReport);
  const workspaceContext = selection.text;
  if (input.teamScope === undefined || input.solo === true) {
    yield* Effect.annotateCurrentSpan({
      ...buildContextPreinjectionSpanAttributes(selection, false),
      ...shadowSpanAttributes,
    });
    return selection;
  }

  const teamScope = input.teamScope;
  // Keep the caller's span active so contextPreinjectionStatus annotates loadPreinjectedRootContextWithSelection.
  const finalizeResult = Effect.fnUntraced(function* (
    result: PreinjectedRootContextSelection,
    hasTeamState: boolean,
  ) {
    const bytes = result.text === undefined ? 0 : utf8ByteLength(result.text);
    const enriched: PreinjectedRootContextSelection = {
      ...result,
      bytes,
    };
    yield* Effect.annotateCurrentSpan({
      ...buildContextPreinjectionSpanAttributes(enriched, hasTeamState),
      ...shadowSpanAttributes,
    });
    if (input.skipTelemetry !== true && enriched.text !== undefined && enriched.text.length > 0) {
      const monitorOption = yield* Effect.serviceOption(
        ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
      );
      if (Option.isSome(monitorOption)) {
        yield* monitorOption.value
          .recordContextInjection({
            scopeKey: teamScope.teamThreadId,
            bytes,
          })
          .pipe(catchNonInterruptCause(() => Effect.void));
      }
    }
    return enriched;
  });

  let adaptiveDecision = input.adaptiveDecision;
  if (adaptiveDecision === undefined) {
    const adaptiveResult = yield* readTeamAdaptiveDecision(teamScope).pipe(
      catchNonInterruptCause(() => Effect.succeed({ decision: undefined, failed: true })),
    );
    adaptiveDecision = adaptiveResult.decision;
    if (adaptiveResult.failed) {
      teamStateReadFailed = true;
    }
  }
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

  const baseSectionBudget = Math.max(1_024, adaptiveBudgetBytes);
  const sectionBudget =
    explicitInlineMaxBytes === undefined
      ? baseSectionBudget
      : Math.min(baseSectionBudget, explicitInlineMaxBytes);
  const effectiveTotalInlineMaxBytes =
    explicitInlineMaxBytes === undefined
      ? Math.max(
          DELEGATED_TEAM_STATE_DEFAULT_INLINE_MAX_BYTES,
          workspaceInlineCap + baseSectionBudget * 4 + 1_024,
        )
      : explicitInlineMaxBytes;
  const teamCaps: DelegatedRootContextCaps = {
    inlineMaxBytes: effectiveTotalInlineMaxBytes,
    agentsMaxBytes: selection.caps?.agentsMaxBytes ?? DELEGATED_ROOT_AGENTS_MAX_BYTES,
    skillsMaxBytes: selection.caps?.skillsMaxBytes ?? SKILLS_SECTION_MAX_BYTES,
    skillExcerptMaxBytes:
      selection.caps?.skillExcerptMaxBytes ?? DELEGATED_ROOT_SKILL_EXCERPT_MAX_BYTES,
    lessonsMaxBytes: selection.caps?.lessonsMaxBytes ?? DELEGATED_ROOT_LESSONS_MAX_BYTES,
    teamStateMaxBytes: sectionBudget,
  };
  const workspaceStatus: ContextPreinjectionStatus =
    selection.contextPreinjectionStatus ?? (selection.text === undefined ? "missing" : "complete");
  const combineStatus = (
    renderedText: string | undefined,
    teamTruncated: boolean,
  ): ContextPreinjectionStatus => {
    const anyReadFailed = workspaceStatus === "failed" || teamStateReadFailed;
    const anyPartial = workspaceStatus === "partial" || teamTruncated;
    if (renderedText !== undefined) {
      return anyReadFailed || anyPartial ? "partial" : "complete";
    }
    return anyReadFailed ? "failed" : anyPartial ? "partial" : "missing";
  };

  const reviewItem =
    independentReviewer && activeId !== undefined
      ? checklist.items.find((item) => item.id === activeId)
      : undefined;
  const dependencies = new Set((assignedItem ?? reviewItem)?.dependsOn);
  const taskFiles = extractTaskFilePaths(input.task, effectiveTaskFiles);
  const scratchpadQuery =
    sliceUtf8Cleanly(input.task.trim(), DELEGATED_ROOT_SCRATCHPAD_QUERY_MAX_BYTES).trimEnd() ||
    undefined;
  const scratchpad = omitPeerNotes
    ? { exists: false, notes: "", truncated: false }
    : yield* queryScratchpadRelevant(teamScope, {
        root: canonicalRoot,
        focus: assignedItem,
        files: taskFiles.length > 0 ? taskFiles : undefined,
        query: scratchpadQuery,
        limit: assignedItem ? 5 : 10,
        maxBytes: assignedItem ? Math.min(sectionBudget, 2_048) : sectionBudget,
        includeStale: false,
      }).pipe(
        catchNonInterruptCause(() => {
          teamStateReadFailed = true;
          return Effect.succeed({ exists: false, notes: "", truncated: false });
        }),
      );
  const receipts = independentReviewer
    ? yield* listTeamCompletionReceipts(teamScope).pipe(
        catchNonInterruptCause(() => {
          teamStateReadFailed = true;
          return Effect.succeed([] as ReadonlyArray<CompletionReceiptSummary>);
        }),
      )
    : [];

  // Mode A (native with no activated coordination capabilities and empty state):
  // omit <preinjected_team_state> bloat completely.
  if (
    !teamStateReadFailed &&
    adaptiveDecision !== undefined &&
    adaptiveDecision.resolvedMode === "native" &&
    adaptiveDecision.activatedCapabilities.length === 0 &&
    checklist.items.length === 0 &&
    !scratchpad.exists
  ) {
    return yield* finalizeResult(
      {
        ...selection,
        contextPreinjectionStatus: combineStatus(selection.text, false),
        inlineMaxBytes: effectiveTotalInlineMaxBytes,
        caps: teamCaps,
      },
      false,
    );
  }

  const workspace =
    workspaceContext ??
    (input.root === undefined
      ? undefined
      : `<preinjected_workspace_context root="${escapeXmlAttribute(input.root)}" />`);

  const isActive = (item: OrchestrationV2ThreadScratchpadItem) =>
    independentReviewer &&
    (activeId === undefined ? item.status === "in_progress" : item.id === activeId);
  const assignedResult =
    assignedItem === undefined
      ? { text: "", truncated: false }
      : formatAssignedChecklistSection(assignedItem, sectionBudget);
  const assignedSection = assignedResult.text;
  // The assignment is already rendered in full. Only blockers and concurrent owners matter here.
  const ordered = checklist.items
    .filter((item) => {
      if (reviewItem) return item.id === reviewItem.id || dependencies.has(item.id);
      if (!assignedItem) return true;
      return (
        item.id !== assignedItem.id && (dependencies.has(item.id) || item.status === "in_progress")
      );
    })
    .toSorted(
      (a, b) =>
        Number(isActive(b)) - Number(isActive(a)) ||
        Number(dependencies.has(b.id)) - Number(dependencies.has(a.id)),
    );
  const checklistMarker = "[...more checklist items via ec_checklist]";
  const fullItems = ordered.map((item) =>
    formatChecklistItemLine(item, independentReviewer, isActive(item)),
  );
  let checklistText = fullItems.map((entry) => entry.text).join("\n");
  let checklistTruncated = fullItems.some((entry) => entry.truncated);
  if (utf8ByteLength(checklistText) > sectionBudget) {
    checklistTruncated = true;
    let remaining = sectionBudget;
    const items: string[] = [];
    for (const [index, item] of ordered.entries()) {
      const reserve = index < ordered.length - 1 ? 1 + utf8ByteLength(checklistMarker) : 0;
      const formatted = formatChecklistItemLine(
        item,
        independentReviewer,
        isActive(item),
        remaining - reserve,
      );
      const line = formatted.text;
      if (utf8ByteLength(line) > remaining - reserve) {
        if (index === 0) {
          items.push(truncateUtf8OnLineBoundary(line, remaining, checklistMarker).text);
        } else {
          items.push(checklistMarker);
        }
        break;
      }
      items.push(line);
      remaining -= utf8ByteLength(line) + 1;
    }
    checklistText = items.join("\n");
  }
  // Strict zero-chat-context isolation: never inject any ec_scratchpad entries into
  // independent reviewers or delegates whose role could not be established.
  const scratchpadNotes = omitPeerNotes ? "" : scratchpad.notes;
  const scratchpadTruncated = !omitPeerNotes && scratchpad.truncated === true;
  const receiptsResult = independentReviewer
    ? formatVerificationReceiptsSection(
        activeId === undefined
          ? receipts
          : receipts.filter((receipt) => receipt.checklistItemId === activeId),
        Math.min(2_048, sectionBudget),
      )
    : { text: "", truncated: false };
  const receiptsSection = receiptsResult.text;

  const sections = [
    assignedSection,
    checklistText.length === 0 ? "" : `Checklist:\n${checklistText}`,
    scratchpadNotes.trim().length === 0 ? "" : `Scratchpad:\n${scratchpadNotes}`,
    receiptsSection,
  ].filter(Boolean);
  let teamStateTruncated =
    assignedResult.truncated ||
    checklistTruncated ||
    scratchpadTruncated ||
    receiptsResult.truncated;
  if (sections.length === 0 && (input.omitEmptyTeamState === true || teamStateReadFailed)) {
    return yield* finalizeResult(
      {
        ...selection,
        contextPreinjectionStatus: combineStatus(selection.text, teamStateTruncated),
        inlineMaxBytes: effectiveTotalInlineMaxBytes,
        caps: teamCaps,
      },
      false,
    );
  }
  const teamStateInner = sections.length === 0 ? undefined : sections.join("\n\n");
  const emptyTeamStateTag = '<preinjected_team_state checklist="empty" scratchpad="empty" />';
  const teamStateGuidance = independentReviewer
    ? PREINJECTED_TEAM_GUIDANCE.reviewer
    : omitPeerNotes
      ? PREINJECTED_TEAM_GUIDANCE.unknown
      : PREINJECTED_TEAM_GUIDANCE.standard;

  const fitted = fitCombinedTeamContext({
    workspace,
    teamStateInner,
    emptyTeamStateTag,
    teamStateGuidance,
    maxBytes: effectiveTotalInlineMaxBytes,
  });
  if (fitted.truncated) teamStateTruncated = true;
  const rendered = fitted.text;

  let selectedSimMemory = selection.selectedSimMemory;
  let selectedSimMemorySpans = selection.selectedSimMemorySpans;
  let preinjectedLessons = selection.preinjectedLessons;

  if (rendered === undefined) {
    selectedSimMemory = [];
    selectedSimMemorySpans = undefined;
    preinjectedLessons = undefined;
  } else if (selection.selectedSimMemorySpans !== undefined && selection.text !== undefined) {
    const wsStart = rendered.indexOf("<preinjected_workspace_context");
    const wsCloseTag = "\n</preinjected_workspace_context>";
    const wsCloseIdx = wsStart === -1 ? -1 : rendered.indexOf(wsCloseTag, wsStart);
    if (wsStart === -1 || wsCloseIdx === -1) {
      selectedSimMemory = [];
      selectedSimMemorySpans = [];
      preinjectedLessons = undefined;
    } else {
      const survivingWorkspace = rendered.slice(wsStart, wsCloseIdx + wsCloseTag.length);
      const filteredSpans = filterSimMemorySpans(
        selection.text,
        survivingWorkspace,
        selection.selectedSimMemorySpans,
      );
      selectedSimMemorySpans = filteredSpans.map((span) => ({
        ...span,
        startOffset: span.startOffset + wsStart,
        endOffset: span.endOffset + wsStart,
      }));
      selectedSimMemory = filteredSpans.map(simRef);
      if (
        preinjectedLessons !== undefined &&
        !survivingWorkspace.includes(preinjectedLessons.block)
      ) {
        preinjectedLessons = undefined;
      }
    }
  }

  const finalResult: PreinjectedRootContextSelection = {
    text: rendered,
    selectedSimMemory,
    contextPreinjectionStatus: combineStatus(rendered, teamStateTruncated),
    inlineMaxBytes: effectiveTotalInlineMaxBytes,
    caps: teamCaps,
    ...(selectedSimMemorySpans === undefined ? {} : { selectedSimMemorySpans }),
    ...(preinjectedLessons === undefined ? {} : { preinjectedLessons }),
  };

  return yield* finalizeResult(finalResult, rendered !== undefined);
});

export const loadPreinjectedRootContext = Effect.fn(
  "DelegatedRootContext.loadPreinjectedRootContext",
)(function* (...args: Parameters<typeof loadPreinjectedRootContextWithSelection>) {
  const result = yield* loadPreinjectedRootContextWithSelection(...args);
  yield* Effect.annotateCurrentSpan(
    buildContextPreinjectionSpanAttributes(
      result,
      args[1].teamScope !== undefined && args[1].solo !== true,
    ),
  );
  return result.text;
});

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

  return {
    agentsStamp,
    agents,
    lessonsStamp: primary.lessonsStamp ?? fallback.lessonsStamp,
    lessons:
      primary.lessons === null || fallback.lessons === null
        ? null
        : [...primary.lessons, ...fallback.lessons],
    skills,
    readFailed: primary.readFailed === true || fallback.readFailed === true,
  };
}

function simRecordToLesson(record: SimMemoryRecord): LessonEntry {
  return {
    id: record.lessonId,
    date: record.date,
    text: record.text,
    ...(record.roles === undefined ? {} : { roles: record.roles }),
    ...(record.paths === undefined ? {} : { paths: record.paths }),
    ...(record.severity === undefined ? {} : { severity: record.severity }),
    updatedAt: record.updatedAt,
    occurrences: record.occurrences,
    extraMetadata: {
      simId: record.id,
      revision: record.revision,
      status: record.status,
      scope: record.scope,
      model: record.model,
      domain: record.domain,
      modelStats: record.modelStats,
      ...(record.providerInstanceId === undefined
        ? {}
        : { providerInstanceId: record.providerInstanceId }),
      ...(record.injectionPolicy === undefined ? {} : { injectionPolicy: record.injectionPolicy }),
      ...(record.injectionPolicyInvalid === true ? { injectionPolicyInvalid: true } : {}),
    },
  };
}

function unboundLesson(lesson: LessonEntry): LessonEntry {
  if (lesson.extraMetadata === undefined) return lesson;
  const { simId: _simId, scope: _scope, ...extraMetadata } = lesson.extraMetadata;
  return { ...lesson, extraMetadata };
}

export function createDelegatedRootContextLoader(options?: {
  readonly maxCachedRoots?: number | undefined;
}): DelegatedRootContextLoader {
  const maxCachedRoots = Math.max(1, options?.maxCachedRoots ?? DEFAULT_MAX_CACHED_ROOTS);
  const cache = new Map<string, CachedRootSnapshot>();

  const loadSnapshot = Effect.fn("DelegatedRootContext.loadSnapshot")(function* (root: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const rootKey = exactLessonRootPath(root, path.sep);
    const previous = cache.get(rootKey);

    const agentsPath = path.join(root, "AGENTS.md");
    const lessonsPath = path.join(root, LESSON_SEED_PATH);
    const skillsDir = path.join(root, ".agents", "skills");

    let readFailed = false;
    const agentsStat = yield* statRegularFileResult(fileSystem, agentsPath);
    if (agentsStat.failed) readFailed = true;
    const agentsStamp = agentsStat.value;
    let agents: MarkdownDocument | null = null;
    if (
      !agentsStat.failed &&
      previous !== undefined &&
      sameStamp(previous.agentsStamp, agentsStamp)
    ) {
      agents = previous.agents;
    } else if (agentsStamp !== null) {
      const rawAgents = yield* readOptionalFileStringResult(fileSystem, agentsPath);
      if (rawAgents.failed) readFailed = true;
      else if (rawAgents.value !== null) agents = parseMarkdownDocument(rawAgents.value);
    }

    const seed = yield* Effect.gen(function* () {
      const stamp = yield* readFileStamp(fileSystem, lessonsPath).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );
      if (stamp === null)
        return { stamp, lessons: [] as ReadonlyArray<LessonEntry>, failed: false };
      if (previous && previous.lessons !== null && sameStamp(previous.lessonsStamp, stamp)) {
        return { stamp, lessons: previous.lessons, failed: false };
      }
      const raw = yield* fileSystem.readFileString(lessonsPath);
      return {
        stamp,
        lessons: parseLessonsDocument(raw, true).lessons.map(({ entry }) => entry),
        failed: false,
      };
    }).pipe(
      catchNonInterruptCause(() =>
        Effect.succeed({
          stamp: null as FileStamp | null,
          lessons: null as ReadonlyArray<LessonEntry> | null,
          failed: true,
        }),
      ),
    );
    if (seed.failed) readFailed = true;

    const skillDirResult = yield* fileSystem.readDirectory(skillsDir).pipe(
      Effect.map((entries) => ({
        entries: entries.toSorted((left, right) => left.localeCompare(right)),
        failed: false,
      })),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed({ entries: [] as Array<string>, failed: false }),
      ),
      catchNonInterruptCause(() => Effect.succeed({ entries: [] as Array<string>, failed: true })),
    );
    if (skillDirResult.failed) readFailed = true;
    const previousSkillsByDir = new Map(
      (previous?.skills ?? []).map((skill) => [skill.dirName, skill] as const),
    );
    const skills: Array<CachedSkillDoc> = [];
    for (const dirName of skillDirResult.entries) {
      if (dirName.startsWith(".")) continue;
      const skillFilePath = path.join(skillsDir, dirName, "SKILL.md");
      const skillStat = yield* statRegularFileResult(fileSystem, skillFilePath);
      if (skillStat.failed) {
        readFailed = true;
        continue;
      }
      const skillStamp = skillStat.value;
      if (skillStamp === null) continue;
      const cachedSkill = previousSkillsByDir.get(dirName);
      if (cachedSkill !== undefined && sameStamp(cachedSkill.stamp, skillStamp)) {
        skills.push(cachedSkill);
        continue;
      }
      const rawSkillResult = yield* readOptionalFileStringResult(fileSystem, skillFilePath);
      if (rawSkillResult.failed) {
        readFailed = true;
        continue;
      }
      if (rawSkillResult.value === null) continue;
      const parsed = parseSkillDocument(rawSkillResult.value, dirName);
      skills.push({
        dirName,
        relativePath: `.agents/skills/${dirName}/SKILL.md`,
        stamp: skillStamp,
        name: parsed.name,
        description: parsed.description,
        descriptionTruncated: parsed.descriptionTruncated,
        body: parsed.body,
        bodyDocument: parsed.bodyDocument,
        domainTerms: parsed.domainTerms,
      });
    }

    const snapshot: CachedRootSnapshot = {
      agentsStamp: agents === null ? null : agentsStamp,
      agents,
      lessonsStamp: seed.stamp,
      lessons: seed.lessons,
      skills,
      readFailed,
    };

    if (!readFailed) {
      cache.delete(rootKey);
      cache.set(rootKey, snapshot);
      while (cache.size > maxCachedRoots) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cache.delete(oldestKey);
      }
    }

    return snapshot;
  });

  const loadWithSelection = Effect.fn("DelegatedRootContext.loadWithSelection")(function* (
    input: DelegatedRootContextLoadInput,
  ) {
    const path = yield* Path.Path;
    const root = input.root;
    const effectiveInlineMaxBytes = resolveWorkspaceInlineMaxBytes(
      input.maxBytes,
      input.inlineMaxBytes,
    );
    if (!root.length) {
      const missing: PreinjectedRootContextSelection = {
        ...emptyRootContext,
        inlineMaxBytes: effectiveInlineMaxBytes,
      };
      yield* Effect.annotateCurrentSpan(buildContextPreinjectionSpanAttributes(missing, false));
      return missing;
    }
    const mode = input.simMemoryMode ?? (yield* resolveSimMemoryMode());
    const fallback = input.solo === true ? undefined : input.fallbackRoot;
    const { selection: result, shadowReport } = yield* Effect.gen(function* () {
      const primary = yield* loadSnapshot(root);
      const fallbackSnapshot =
        fallback && exactLessonRootPath(fallback, path.sep) !== exactLessonRootPath(root, path.sep)
          ? yield* loadSnapshot(fallback)
          : undefined;
      const snapshot =
        fallbackSnapshot === undefined ? primary : mergeRootSnapshots(primary, fallbackSnapshot);
      const binding = input.lessonRootBinding;
      const authorizedProjectId =
        binding === undefined
          ? input.solo === true
            ? undefined
            : input.projectId
          : exactLessonRootPath(binding.root, path.sep) === exactLessonRootPath(root, path.sep)
            ? binding.projectId
            : undefined;

      const readProjectSnapshot =
        authorizedProjectId === undefined
          ? Effect.succeed({ snapshot: undefined, failed: false } as const)
          : loadProjectLessonSnapshotResult(root, authorizedProjectId);
      const beforeResult = yield* readProjectSnapshot;
      const before = beforeResult.snapshot;
      let readFailed = snapshot.readFailed === true || beforeResult.failed;
      const simMemoryOption = yield* Effect.serviceOption(SimMemoryService.SimMemoryService);
      let lessonSnapshot:
        | Pick<NonNullable<typeof before>, "lessonCanonicalRoot" | "lessonSignature">
        | undefined;
      let entries: ReadonlyArray<LessonEntry>;
      if (Option.isSome(simMemoryOption)) {
        const projectIds = authorizedProjectId === undefined ? [] : [authorizedProjectId];
        const caller = { canRead: true, canOperate: false, canManageGlobal: false, projectIds };
        const simResult = yield* simMemoryOption.value.list(caller, { projectIds }).pipe(
          Effect.map((page) => ({ page: Option.some(page), failed: false })),
          catchNonInterruptCause(() => Effect.succeed({ page: Option.none(), failed: true })),
        );
        if (simResult.failed) readFailed = true;
        entries = Option.isNone(simResult.page)
          ? []
          : [
              ...simResult.page.value.records.map(simRecordToLesson),
              ...(authorizedProjectId === undefined
                ? (snapshot.lessons ?? []).map(unboundLesson)
                : []),
            ];
        if (before !== undefined && before.isRegisteredProjectRoot && entries.length > 0) {
          const afterResult = yield* readProjectSnapshot;
          if (afterResult.failed) readFailed = true;
          if (snapshotMatchesLiveSimEntries(before, afterResult.snapshot, entries)) {
            lessonSnapshot = before;
          }
        }
      } else {
        const fallbackLessons = fallbackSnapshot === undefined ? [] : fallbackSnapshot.lessons;
        let selected: ReadonlyArray<LessonEntry> = [];
        if (authorizedProjectId === undefined) {
          selected = mergeProjectLessons(
            snapshot.lessons ?? [],
            [],
            (lesson) => lesson.id,
            (lesson) => lesson.text,
            isInactiveLesson,
          );
        } else if (before !== undefined && fallbackLessons !== null) {
          if (fallbackLessons.length === 0) {
            selected = before.lessons;
            lessonSnapshot = before;
          } else if (snapshot.lessons !== null) {
            // Fallback seeds are not part of the bound project's lesson signature.
            const suppressed = new Set(
              before.overlay.document.lessons
                .filter((lesson) => lesson.rawMetadata?.suppressed === true)
                .map(({ entry }) => entry.id),
            );
            selected = mergeProjectLessons(
              [
                ...before.seed.document.lessons.map(({ entry }) => entry),
                ...fallbackLessons,
              ].filter((lesson) => !suppressed.has(lesson.id)),
              before.visibleStored.map(({ entry }) => entry),
              (lesson) => lesson.id,
              (lesson) => lesson.text,
              isInactiveLesson,
            );
            const normalized = ({ id, text, updatedAt, extraMetadata }: LessonEntry) => ({
              id,
              text,
              updatedAt,
              extraMetadata,
            });
            if (
              NodeUtil.isDeepStrictEqual(selected.map(normalized), before.lessons.map(normalized))
            ) {
              lessonSnapshot = before;
            }
          }
        }
        entries = selected.map((lesson) => {
          if (authorizedProjectId === undefined) return unboundLesson(lesson);
          if (lesson.extraMetadata?.simId !== undefined || !lesson.id.trim()) return lesson;
          return {
            ...lesson,
            extraMetadata: {
              ...lesson.extraMetadata,
              simId: simLegacyRecordKey(authorizedProjectId, lesson.id),
              revision: metadataNumber(lesson.extraMetadata?.revision) ?? 1,
              scope: "project",
            },
          };
        });
      }
      const lessons = entries.map((lesson, index) => ({
        ...lesson,
        index,
        signals: extractTextSignals(lesson.text),
        updatedAtMs: Date.parse(lesson.updatedAt) || 0,
      }));
      return renderPreinjectedContext(
        root,
        {
          ...snapshot,
          readFailed,
          lessonCanonicalRoot: lessonSnapshot?.lessonCanonicalRoot,
          lessonSignature: lessonSnapshot?.lessonSignature,
          lessons,
        },
        { ...input, simMemoryMode: mode },
      );
    }).pipe(
      catchNonInterruptCause(() =>
        Effect.succeed<{
          readonly selection: PreinjectedRootContextSelection;
          readonly shadowReport?: SimMemoryShadowReport;
        }>({
          selection: {
            text: undefined,
            selectedSimMemory: [],
            contextPreinjectionStatus: "failed",
            inlineMaxBytes: effectiveInlineMaxBytes,
            bytes: 0,
          },
        }),
      ),
    );
    const shadowSpanAttributes =
      shadowReport === undefined ? {} : buildSimMemoryShadowSpanAttributes(shadowReport);
    if (shadowReport !== undefined) {
      const reportSink = yield* Effect.serviceOption(SimMemoryShadowReportSink);
      if (Option.isSome(reportSink)) {
        reportSink.value(shadowReport);
      }
    }
    if (shadowReport !== undefined && shadowReport.totalCount > 0) {
      yield* Effect.logInfo("sim_memory.shadow_selection", shadowReport);
    }
    yield* Effect.annotateCurrentSpan({
      ...buildContextPreinjectionSpanAttributes(result, false),
      ...shadowSpanAttributes,
    });
    return result;
  });

  const load = Effect.fn("DelegatedRootContext.load")(function* (
    input: DelegatedRootContextLoadInput,
  ) {
    return (yield* loadWithSelection(input)).text;
  });

  return { load, loadWithSelection };
}
