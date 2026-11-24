// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto digest is effectful; a sync SHA-256 hash keeps lessonIdForText a plain function.
import * as NodeCrypto from "node:crypto";

import { OrchestratorMcpFailure } from "@egresscode/contracts";
import { hasAgentTeamLeadPreamble } from "@egresscode/shared/agentTeamSend";
import { isWindowsRenameLock } from "@egresscode/shared/atomicWrite";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { isAbsolutePath, normalizeProjectPathForComparison } from "@egresscode/shared/path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type { Tool } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  findTeamDelegatedTaskContextByChildThread,
  mutateTeamChecklist,
  readTeamChecklist,
  resolveTeamThreadId,
  teamScratchpadScope,
  type TeamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import { resolveCallerDelegatedRole } from "../../delegatedRoleLineage.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { resolveInsideWorkspace, resolveSelectedWorkspaceRoot } from "../workspace/handlers.ts";
import {
  type LessonRole,
  type LessonSeverity,
  type LessonTags,
  lessonMatchesPaths,
  lessonMatchesRole,
  lessonSeverityRank,
  LessonToolkit,
  MAX_LESSON_PATHS,
  normalizeLessonPath,
  normalizeLessonRoles,
  parseLessonMetadata,
  parseLessonTags,
} from "./tools.ts";

const LESSONS_RELATIVE = ".agents/lessons.md";
const MAX_SEARCH_HITS = 20;
const DEFAULT_READ_LIMIT = 30;
const MIN_READ_MAX_BYTES = 2;
const DEFAULT_READ_MAX_BYTES = 8_192;
const MAX_READ_MAX_BYTES = 16_384;
const AGENTS_FILE = "AGENTS.md";
const MAX_DISTILLED_LESSON_SENTENCES = 2;
const LOCKED_RENAME_RETRIES = 20;
const LOCKED_RENAME_RETRY_DELAY = "100 millis";

export interface LessonEntry extends LessonTags {
  readonly id: string;
  readonly date: string;
  readonly text: string;
  readonly updatedAt: string;
  readonly occurrences: number;
}

interface ParsedLesson {
  readonly entry: LessonEntry;
  readonly bulletLineIndex: number;
  readonly metadataLineIndex: number | null;
}

interface ParsedLessonsDocument {
  readonly lines: Array<string>;
  readonly lessons: Array<ParsedLesson>;
}

interface RootLockState {
  readonly waiters: ReadonlyArray<Deferred.Deferred<void>>;
}

// Shared across all invocation layers in the owning server process, keyed by canonical root path.
const sharedRootLocks = Ref.makeUnsafe<ReadonlyMap<string, RootLockState>>(new Map());

// Test seams for deterministic concurrency verification; production uses default no-ops.
export const LessonMutationGate = Context.Reference<Effect.Effect<void>>(
  "ec/mcp/lesson/LessonMutationGate",
  { defaultValue: () => Effect.void },
);

export const LessonMutationQueue = Context.Reference<Effect.Effect<void>>(
  "ec/mcp/lesson/LessonMutationQueue",
  { defaultValue: () => Effect.void },
);

export const normalizeLessonText = (text: string): string => text.trim().replace(/\s+/g, " ");

export const lessonIdForText = (normalized: string): string =>
  NodeCrypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 8);

const utcDateFromUtc = (instant: DateTime.Utc): string => DateTime.formatIso(instant).slice(0, 10);

const BULLET_RE = /^- ([0-9a-f]{8}) (.+)$/;
const HEADING_RE = /^## (\d{4}-\d{2}-\d{2})$/;
const ANY_HEADING_RE = /^#{1,6}\s+/;

const BENIGN_ARTICLES = new Set(["a", "an", "the"]);
const PLAIN_PROSE_WORD_RE = /^[a-zA-Z]+(?:'[a-zA-Z]+)?$/;
const HYPHENATED_PROSE_WORD_RE = /^[a-zA-Z]+(?:-[a-z]+)+$/;
const SENTENCE_INITIAL_WORD_RE = /^[A-Z][a-z]*(?:'[a-z]+)?$/;
const SENTENCE_INITIAL_HYPHENATED_RE = /^[A-Z][a-z]*(?:-[a-z]+)+$/;
const SENTENCE_END_PUNCT_RE = /[.!?;:]+$/;
const TRAILING_BENIGN_PUNCT_RE = /[.,;:!?]+$/;
const TRAILING_DOT_PATH_RE = /(?:^|[/\\])\.{1,2}$/;
const SENTENCE_ABBREVIATIONS = new Set([
  "e.g",
  "i.e",
  "vs",
  "cf",
  "fig",
  "approx",
  "dept",
  "est",
  "inc",
  "ltd",
  "corp",
  "ref",
  "refs",
  "sec",
  "vol",
  "no",
  "nos",
  "dr",
  "mr",
  "mrs",
  "ms",
  "jr",
  "sr",
  "st",
]);

const isOrdinaryProse = (word: string, isSentenceStart: boolean): boolean => {
  if (!PLAIN_PROSE_WORD_RE.test(word) && !HYPHENATED_PROSE_WORD_RE.test(word)) {
    return false;
  }
  if (/[a-z][A-Z]/.test(word) || /[A-Z]{2,}/.test(word)) {
    return false;
  }
  if (word === word.toLowerCase()) return true;
  return (
    isSentenceStart &&
    (SENTENCE_INITIAL_WORD_RE.test(word) || SENTENCE_INITIAL_HYPHENATED_RE.test(word))
  );
};

type RawSegment =
  | { readonly kind: "span"; readonly text: string; readonly endsSentence: boolean }
  | { readonly kind: "prose"; readonly text: string };

const findClosingQuote = (text: string, openIndex: number, quote: string): number => {
  for (let i = openIndex + 1; i < text.length; i += 1) {
    if (text[i] === "\\" && quote !== "`") {
      i += 1;
      continue;
    }
    if (text[i] !== quote) continue;
    if (quote === "`") return i;
    const next = text[i + 1];
    if (next === undefined || /[\s)\],.:;!?]/.test(next)) return i;
  }
  return -1;
};

const maskBacktickSpans = (text: string): string => {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      const close = findClosingQuote(text, i, "`");
      if (close > i) {
        out += "CODE";
        i = close + 1;
        continue;
      }
    }
    out += text[i]!;
    i += 1;
  }
  return out;
};

const countLessonSentences = (normalized: string): number => {
  const masked = maskBacktickSpans(normalized);
  let sentences = 0;
  let hasContent = false;
  let hasAlpha = false;
  let i = 0;
  while (i < masked.length) {
    const ch = masked[i]!;
    if (/[a-zA-Z]/.test(ch)) {
      hasContent = true;
      hasAlpha = true;
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      hasContent = true;
      i += 1;
      continue;
    }
    if (ch !== "." && ch !== "!" && ch !== "?") {
      i += 1;
      continue;
    }

    let j = i + 1;
    while (j < masked.length && (masked[j] === "." || masked[j] === "!" || masked[j] === "?")) {
      j += 1;
    }
    const prev = i > 0 ? masked[i - 1]! : "";
    let after = j;
    while (after < masked.length && /["')\]}]/.test(masked[after]!)) {
      after += 1;
    }

    let isBoundary =
      hasContent &&
      /[a-zA-Z0-9)"'\]}>]/.test(prev) &&
      (after === masked.length || /\s/.test(masked[after]!));

    if (isBoundary && j - i === 1 && ch === ".") {
      let tokenStart = i;
      while (tokenStart > 0 && /[a-zA-Z0-9.]/.test(masked[tokenStart - 1]!)) {
        tokenStart -= 1;
      }
      const rawToken = masked.slice(tokenStart, i).replace(/^\.+/, "");
      const lowerToken = rawToken.toLowerCase();
      if (SENTENCE_ABBREVIATIONS.has(lowerToken)) {
        isBoundary = false;
      } else if (lowerToken === "etc") {
        let nextWord = after;
        while (nextWord < masked.length && /\s/.test(masked[nextWord]!)) {
          nextWord += 1;
        }
        if (nextWord < masked.length && /[a-z]/.test(masked[nextWord]!)) {
          isBoundary = false;
        }
      } else if (!hasAlpha && /^\d+$/.test(rawToken)) {
        isBoundary = false;
      }
    }

    if (isBoundary) {
      sentences += 1;
      hasContent = false;
      hasAlpha = false;
      i = after;
    } else {
      i = j;
    }
  }
  if (hasContent) {
    sentences += 1;
  }
  return sentences;
};

const segmentLessonText = (normalized: string): Array<RawSegment> => {
  const segments: Array<RawSegment> = [];
  let proseStart = 0;
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    const isCodeQuote = ch === "`";
    const isStringQuote =
      (ch === '"' || ch === "'") && (i === 0 || /[\s([,:;]/.test(normalized[i - 1]!));
    if (isCodeQuote || isStringQuote) {
      const close = findClosingQuote(normalized, i, ch);
      if (close > i) {
        if (i > proseStart) {
          segments.push({ kind: "prose", text: normalized.slice(proseStart, i) });
        }
        let end = close + 1;
        let endsSentence = false;
        const tailMatch = normalized.slice(end).match(/^([.,;:!?]+)(?=\s|$)/);
        if (tailMatch !== null) {
          endsSentence = SENTENCE_END_PUNCT_RE.test(tailMatch[1]!);
          end += tailMatch[1]!.length;
        }
        segments.push({ kind: "span", text: normalized.slice(i, close + 1), endsSentence });
        i = end;
        proseStart = i;
        continue;
      }
    }
    i += 1;
  }
  if (proseStart < normalized.length) {
    segments.push({ kind: "prose", text: normalized.slice(proseStart) });
  }
  return segments;
};

const nearDuplicateKey = (normalized: string): string | null => {
  const tokens: Array<string> = [];
  let isSentenceStart = true;

  for (const segment of segmentLessonText(normalized)) {
    if (segment.kind === "span") {
      tokens.push(`span:${segment.text}`);
      isSentenceStart = segment.endsSentence;
      continue;
    }

    for (const rawWord of segment.text.trim().split(/\s+/)) {
      if (rawWord.length === 0) continue;
      let cleaned = rawWord;
      let endsSentence = false;
      if (!TRAILING_DOT_PATH_RE.test(rawWord)) {
        const punctMatch = rawWord.match(TRAILING_BENIGN_PUNCT_RE);
        if (punctMatch !== null) {
          cleaned = rawWord.slice(0, -punctMatch[0].length);
          endsSentence = SENTENCE_END_PUNCT_RE.test(punctMatch[0]);
        }
      }
      if (cleaned.length === 0) {
        if (endsSentence) isSentenceStart = true;
        continue;
      }
      if (isOrdinaryProse(cleaned, isSentenceStart)) {
        const lowered = cleaned.toLowerCase();
        if (!BENIGN_ARTICLES.has(lowered)) {
          tokens.push(`prose:${lowered}`);
        }
      } else {
        tokens.push(`raw:${cleaned}`);
      }
      isSentenceStart = endsSentence;
    }
  }

  return tokens.length >= 2 ? tokens.join("\0") : null;
};

const formatMetadataLine = ({ updatedAt, occurrences, roles, paths, severity }: LessonEntry) => {
  const json = JSON.stringify({ updatedAt, occurrences, roles, paths, severity })
    .replaceAll("--", "\\u002d\\u002d")
    .replaceAll(">", "\\u003e")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return `  <!-- ec_lesson: ${json} -->`;
};

const splitDocumentLines = (raw: string): Array<string> => {
  if (raw.length === 0) return [];
  const normalized = raw.replace(/\r\n/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.split("\n");
};

const parseMetadataComment = (
  line: string,
  defaultUpdatedAt: string,
): (LessonTags & Pick<LessonEntry, "updatedAt" | "occurrences">) | null => {
  const record = parseLessonMetadata(line);
  if (record === undefined) return null;
  const updatedAt =
    typeof record.updatedAt === "string" && !Number.isNaN(Date.parse(record.updatedAt))
      ? record.updatedAt
      : defaultUpdatedAt;
  const occurrences =
    typeof record.occurrences === "number" &&
    Number.isSafeInteger(record.occurrences) &&
    record.occurrences >= 1
      ? record.occurrences
      : 1;
  return { updatedAt, occurrences, ...parseLessonTags(record) };
};

export const parseLessonsDocument = (raw: string): ParsedLessonsDocument => {
  const lines = splitDocumentLines(raw);
  const lessons: Array<ParsedLesson> = [];
  let currentDate: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const heading = line.match(HEADING_RE);
    if (heading !== null) {
      currentDate = heading[1] ?? null;
      continue;
    }
    if (ANY_HEADING_RE.test(line)) {
      currentDate = null;
      continue;
    }
    if (currentDate === null) continue;
    const bullet = line.match(BULLET_RE);
    if (bullet === null) continue;

    const defaultUpdatedAt = `${currentDate}T00:00:00.000Z`;
    const nextLine = lines[i + 1];
    const parsedMeta =
      nextLine !== undefined ? parseMetadataComment(nextLine, defaultUpdatedAt) : null;
    const metadataLineIndex = parsedMeta !== null ? i + 1 : null;
    if (metadataLineIndex !== null) {
      i += 1;
    }

    lessons.push({
      entry: {
        id: bullet[1]!,
        date: currentDate,
        text: bullet[2]!,
        ...(parsedMeta ?? { updatedAt: defaultUpdatedAt, occurrences: 1 }),
      },
      bulletLineIndex: metadataLineIndex !== null ? i - 1 : i,
      metadataLineIndex,
    });
  }

  return { lines, lessons };
};

const applyLessonUpdate = (
  lines: ReadonlyArray<string>,
  target: ParsedLesson,
  updated: LessonEntry,
): string => {
  const next = [...lines];
  const metadataLine = formatMetadataLine(updated);
  if (target.metadataLineIndex !== null) {
    next[target.metadataLineIndex] = metadataLine;
  } else {
    next.splice(target.bulletLineIndex + 1, 0, metadataLine);
  }
  return next.join("\n");
};

const applyLessonInsert = (lines: ReadonlyArray<string>, lesson: LessonEntry): string => {
  const next = [...lines];
  const wantedHeading = `## ${lesson.date}`;
  const entryLines = [`- ${lesson.id} ${lesson.text}`, formatMetadataLine(lesson)];

  let headingIndex = -1;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (next[i] === wantedHeading) {
      headingIndex = i;
      break;
    }
  }

  if (headingIndex !== -1) {
    let sectionEnd = next.length;
    for (let i = headingIndex + 1; i < next.length; i += 1) {
      if (ANY_HEADING_RE.test(next[i]!)) {
        sectionEnd = i;
        break;
      }
    }
    let insertAt = sectionEnd;
    while (insertAt > headingIndex + 1 && next[insertAt - 1]!.trim() === "") {
      insertAt -= 1;
    }
    if (insertAt === headingIndex + 1) {
      const needsTrailingBlank = insertAt < next.length && next[insertAt] !== "";
      next.splice(insertAt, 0, "", ...entryLines, ...(needsTrailingBlank ? [""] : []));
    } else {
      next.splice(insertAt, 0, ...entryLines);
    }
    return next.join("\n");
  }

  while (next.length > 0 && next[next.length - 1]!.trim() === "") {
    next.pop();
  }
  if (next.length > 0) next.push("");
  next.push(wantedHeading, "", ...entryLines);
  return next.join("\n");
};

const findDuplicateLesson = (
  lessons: ReadonlyArray<ParsedLesson>,
  normalized: string,
): ParsedLesson | null => {
  const exactMatches = lessons.filter(
    (item) => normalizeLessonText(item.entry.text) === normalized,
  );
  if (exactMatches.length === 1) return exactMatches[0]!;
  if (exactMatches.length > 1) return null;

  const targetKey = nearDuplicateKey(normalized);
  if (targetKey === null) return null;

  const nearMatches = lessons.filter(
    (item) => nearDuplicateKey(normalizeLessonText(item.entry.text)) === targetKey,
  );
  return nearMatches.length === 1 ? nearMatches[0]! : null;
};

const allocateLessonId = (normalized: string, lessons: ReadonlyArray<ParsedLesson>): string => {
  const usedIds = new Set(lessons.map((item) => item.entry.id));
  const baseId = lessonIdForText(normalized);
  if (!usedIds.has(baseId)) return baseId;
  for (let suffix = 1; ; suffix += 1) {
    const candidate = lessonIdForText(`${normalized}\0${suffix}`);
    if (!usedIds.has(candidate)) return candidate;
  }
};

const isFilesystemPathLesson = (text: string): boolean => {
  if (isAbsolutePath(text) || text.startsWith("~/") || text.startsWith("~\\")) return true;
  if (/^[.]?[\\/]/.test(text)) return true;
  if (/^[a-zA-Z0-9_.-]+[\\/]/.test(text)) return true;
  return false;
};

const canonicalRootKey = Effect.fn("LessonHandlers.canonicalRootKey")(function* (
  rootAbsolute: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const realRoot = yield* fileSystem
    .realPath(rootAbsolute)
    .pipe(Effect.orElseSucceed(() => rootAbsolute));
  return normalizeProjectPathForComparison(realRoot);
});

const readLessonsAtRoot = Effect.fn("LessonHandlers.readLessonsAtRoot")(function* (
  rootAbsolute: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolved = yield* resolveInsideWorkspace(rootAbsolute, LESSONS_RELATIVE);
  const exists = yield* fileSystem.exists(resolved.target).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Failed to access ${LESSONS_RELATIVE}.`,
        }),
    ),
  );
  if (!exists) {
    return {
      root: rootAbsolute,
      raw: "",
      document: { lines: [], lessons: [] } satisfies ParsedLessonsDocument,
      lessons: [] as Array<LessonEntry>,
    };
  }
  const raw = yield* fileSystem.readFileString(resolved.target).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Failed to read ${LESSONS_RELATIVE}.`,
        }),
    ),
  );
  const document = parseLessonsDocument(raw);
  return {
    root: rootAbsolute,
    raw,
    document,
    lessons: document.lessons.map((item) => item.entry),
    path: resolved.target,
  };
});

const renameWithWindowsRetry = Effect.fn("LessonHandlers.renameWithWindowsRetry")(function* (
  tempPath: string,
  targetPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32") {
    return yield* fileSystem.rename(tempPath, targetPath);
  }
  const firstAttempt = yield* Effect.result(fileSystem.rename(tempPath, targetPath));
  if (Result.isSuccess(firstAttempt)) return;
  let lastError = firstAttempt.failure;
  if (!isWindowsRenameLock(lastError)) {
    return yield* lastError;
  }
  for (let retry = 0; retry < LOCKED_RENAME_RETRIES; retry += 1) {
    yield* Effect.sleep(LOCKED_RENAME_RETRY_DELAY);
    const attempt = yield* Effect.result(fileSystem.rename(tempPath, targetPath));
    if (Result.isSuccess(attempt)) return;
    lastError = attempt.failure;
    if (!isWindowsRenameLock(lastError)) {
      return yield* lastError;
    }
  }
  return yield* lastError;
});

const writeLessonsDocument = Effect.fn("LessonHandlers.writeLessonsDocument")(function* (
  rootAbsolute: string,
  content: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = yield* resolveInsideWorkspace(rootAbsolute, LESSONS_RELATIVE);
  if (content.length === 0) {
    yield* fileSystem.remove(resolved.target, { force: true }).pipe(Effect.ignore);
    return;
  }
  const dir = path.dirname(resolved.target);
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* fileSystem.makeDirectory(dir, { recursive: true });
      const tempPath = yield* fileSystem.makeTempFileScoped({
        directory: dir,
        prefix: ".lessons.md.",
        suffix: ".tmp",
      });
      yield* fileSystem.writeFileString(tempPath, `${content}\n`);
      yield* renameWithWindowsRetry(tempPath, resolved.target);
    }),
  ).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Failed to write ${LESSONS_RELATIVE}.`,
        }),
    ),
  );
});

const agentsContainsLesson = Effect.fn("LessonHandlers.agentsContainsLesson")(function* (
  rootAbsolute: string,
  normalized: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolved = yield* resolveInsideWorkspace(rootAbsolute, AGENTS_FILE);
  const exists = yield* fileSystem.exists(resolved.target).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return false;
  const agents = yield* fileSystem
    .readFileString(resolved.target)
    .pipe(Effect.orElseSucceed(() => ""));
  return agents.toLowerCase().includes(normalized.toLowerCase());
});

interface LessonReadEntry extends LessonTags {
  readonly id: string;
  readonly date: string;
  readonly text: string;
}

const normalizeInputPaths = Effect.fn("LessonHandlers.normalizeInputPaths")(function* (
  paths: ReadonlyArray<string> | undefined,
) {
  const normalized = new Set<string>();
  for (const path of paths ?? []) {
    const cleaned = normalizeLessonPath(path);
    if (cleaned === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Lesson paths must be non-empty workspace-relative paths or globs.",
      });
    }
    normalized.add(cleaned);
  }
  if (normalized.size > MAX_LESSON_PATHS) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `A lesson can have at most ${MAX_LESSON_PATHS} distinct paths.`,
    });
  }
  return [...normalized];
});

const callerLessonRole = Effect.fn("LessonHandlers.callerLessonRole")(function* () {
  const invocation = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  if (Option.isNone(invocation) || Option.isNone(threads)) return undefined;
  const scope = invocation.value;
  if (scope.thread === undefined) return undefined;
  const service = threads.value;
  const caller = yield* service
    .getThreadRecords(scope.thread.threadId, [])
    .pipe(Effect.orElseSucceed(() => undefined));
  if (caller === undefined) return undefined;
  const role = yield* resolveCallerDelegatedRole(scope, service, caller.thread).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (role !== undefined) return role;
  if (caller.thread.lineage.parentThreadId !== null || caller.thread.delegatedFrom != null) {
    return undefined;
  }
  const opening = yield* service
    .getThreadRecords(scope.thread.threadId, ["messages"], { messageRoles: ["user"] })
    .pipe(Effect.orElseSucceed(() => undefined));
  return hasAgentTeamLeadPreamble(opening?.messages[0]?.text ?? "") ? "orchestrator" : undefined;
});

const selectLessonsPage = (
  lessons: ReadonlyArray<LessonEntry>,
  limit: number,
  maxBytes: number,
  paths: ReadonlyArray<string>,
): { readonly lessons: Array<LessonReadEntry>; readonly truncated: boolean } => {
  const ranked = lessons
    .map((entry, index) => {
      const pathMatch = paths.length > 0 && lessonMatchesPaths(entry, paths);
      return {
        entry,
        index,
        updatedAtMs: Date.parse(entry.updatedAt) || 0,
        applicable: paths.length === 0 || !entry.paths?.length || pathMatch,
        severity: lessonSeverityRank(entry.severity),
        pathMatch,
      };
    })
    .sort((a, b) => {
      return (
        Number(b.applicable) - Number(a.applicable) ||
        b.severity - a.severity ||
        Number(b.pathMatch) - Number(a.pathMatch) ||
        b.updatedAtMs - a.updatedAtMs ||
        b.index - a.index
      );
    });

  const selected: Array<LessonReadEntry> = [];
  let usedBytes = 2;
  for (const item of ranked) {
    if (selected.length >= limit) break;
    const { id, date, text, roles, paths, severity } = item.entry;
    const readEntry: LessonReadEntry = {
      id,
      date,
      text,
      ...(roles !== undefined ? { roles } : {}),
      ...(paths !== undefined ? { paths } : {}),
      ...(severity !== undefined ? { severity } : {}),
    };
    const entryBytes = Buffer.byteLength(JSON.stringify(readEntry), "utf8");
    const nextBytes = selected.length === 0 ? 2 + entryBytes : usedBytes + 1 + entryBytes;
    if (nextBytes > maxBytes) {
      if (item.applicable && item.entry.severity === "high") continue;
      break;
    }
    selected.push(readEntry);
    usedBytes = nextBytes;
  }

  return {
    lessons: selected.reverse(),
    truncated: selected.length < lessons.length,
  };
};

interface ResolvedChecklistLink {
  readonly scope: TeamScratchpadScope;
  readonly checklistItemId: string;
  readonly explicit: boolean;
}

const resolveLessonChecklistLink = Effect.fn("LessonHandlers.resolveLessonChecklistLink")(
  function* (rawChecklistItemId: string | undefined) {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const callerThreadId = invocation.thread?.threadId;

    if (rawChecklistItemId !== undefined) {
      const explicitId = rawChecklistItemId.trim();
      if (explicitId.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Pass a non-empty 'checklistItemId' or omit it.",
        });
      }
      if (callerThreadId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A thread-scoped caller is required to link a lesson to a checklist item.",
        });
      }
      const teamThreadId = yield* resolveTeamThreadId(callerThreadId);
      if (teamThreadId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: "The calling thread was not found.",
        });
      }
      const scope = yield* teamScratchpadScope(teamThreadId);
      const checklist = yield* readTeamChecklist(scope);
      if (!checklist.items.some((item) => item.id === explicitId)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No checklist item matched '${explicitId}'. Call ec_checklist with action 'read' to inspect item ids.`,
        });
      }
      return { scope, checklistItemId: explicitId, explicit: true } satisfies ResolvedChecklistLink;
    }

    if (callerThreadId === undefined) return undefined;
    const teamThreadId = yield* resolveTeamThreadId(callerThreadId).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (teamThreadId === null) return undefined;
    const scope = yield* teamScratchpadScope(teamThreadId);
    const delegated = yield* findTeamDelegatedTaskContextByChildThread(scope, callerThreadId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (delegated === undefined || delegated.checklistSettledKey !== undefined) {
      return undefined;
    }
    const inferredId = delegated.checklistItemId?.trim();
    if (inferredId === undefined || inferredId.length === 0) return undefined;
    const checklist = yield* readTeamChecklist(scope).pipe(Effect.orElseSucceed(() => undefined));
    if (checklist === undefined || !checklist.items.some((item) => item.id === inferredId)) {
      return undefined;
    }
    return { scope, checklistItemId: inferredId, explicit: false } satisfies ResolvedChecklistLink;
  },
);

const linkLessonToChecklistItem = Effect.fn("LessonHandlers.linkLessonToChecklistItem")(function* (
  link: ResolvedChecklistLink,
  lessonId: string,
) {
  let linked = true;
  yield* mutateTeamChecklist(link.scope, {
    action: "update_item",
    id: link.checklistItemId,
    lessonDistillationStatus: "distilled",
    distilledLessonId: lessonId,
  }).pipe(
    Effect.catchTags({
      ScratchpadValidationError: (error) => {
        if (link.explicit) {
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.message,
            }),
          );
        }
        linked = false;
        return Effect.void;
      },
    }),
  );
  return linked ? link.checklistItemId : undefined;
});

const requireActiveCaller = loadCaller().pipe(Effect.tap(assertLiveCaller), Effect.asVoid);

const releaseRootLock = (rootKey: string) =>
  Ref.modify(sharedRootLocks, (map) => {
    const existing = map.get(rootKey);
    if (existing === undefined) return [undefined, map] as const;
    const [head, ...rest] = existing.waiters;
    const next = new Map(map);
    if (head === undefined) {
      next.delete(rootKey);
      return [undefined, next] as const;
    }
    next.set(rootKey, { waiters: rest });
    return [head, next] as const;
  }).pipe(
    Effect.flatMap((nextTicket) =>
      nextTicket === undefined
        ? Effect.void
        : Deferred.succeed(nextTicket, undefined).pipe(Effect.asVoid),
    ),
  );

const withRootMutationLock = <A, E, R>(
  rootKey: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const queueHook = yield* LessonMutationQueue;
      const ticket = yield* Deferred.make<void>();
      const acquired = yield* Ref.modify(sharedRootLocks, (map) => {
        const existing = map.get(rootKey);
        const next = new Map(map);
        if (existing === undefined) {
          next.set(rootKey, { waiters: [] });
          return [true, next] as const;
        }
        next.set(rootKey, { waiters: [...existing.waiters, ticket] });
        return [false, next] as const;
      });

      if (!acquired) {
        yield* restore(queueHook.pipe(Effect.andThen(Deferred.await(ticket)))).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : Ref.modify(sharedRootLocks, (map) => {
                  const existing = map.get(rootKey);
                  if (existing === undefined) return [false, map] as const;
                  const index = existing.waiters.indexOf(ticket);
                  if (index === -1) return [false, map] as const;
                  const next = new Map(map);
                  next.set(rootKey, {
                    waiters: [
                      ...existing.waiters.slice(0, index),
                      ...existing.waiters.slice(index + 1),
                    ],
                  });
                  return [true, next] as const;
                }).pipe(
                  Effect.flatMap((removed) => (removed ? Effect.void : releaseRootLock(rootKey))),
                ),
          ),
        );
      }

      return yield* restore(effect).pipe(Effect.ensuring(releaseRootLock(rootKey)));
    }),
  );

const handlers = {
  ec_lesson_read: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof LessonToolkit.tools.ec_lesson_read>) =>
      Effect.gen(function* () {
        const root = yield* resolveSelectedWorkspaceRoot(input.root);
        const limit = input.limit ?? DEFAULT_READ_LIMIT;
        if (limit < 1 || limit > 50) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Lesson read limit must be between 1 and 50.",
          });
        }
        const maxBytes = input.maxBytes ?? DEFAULT_READ_MAX_BYTES;
        if (maxBytes < MIN_READ_MAX_BYTES || maxBytes > MAX_READ_MAX_BYTES) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Lesson read maxBytes must be between ${MIN_READ_MAX_BYTES} and ${MAX_READ_MAX_BYTES}.`,
          });
        }
        const paths = yield* normalizeInputPaths(input.paths);
        const role: LessonRole | undefined =
          input.includeAll || input.all ? undefined : (input.role ?? (yield* callerLessonRole()));
        const { lessons } = yield* readLessonsAtRoot(root);
        const page = selectLessonsPage(
          lessons.filter((lesson) => lessonMatchesRole(lesson, role)),
          limit,
          maxBytes,
          paths,
        );
        return { lessons: page.lessons, truncated: page.truncated };
      }),
  ),
  ec_lesson_search: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof LessonToolkit.tools.ec_lesson_search>) =>
      Effect.gen(function* () {
        const root = yield* resolveSelectedWorkspaceRoot(input.root);
        const query = input.query.trim();
        if (query.length === 0) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass a non-empty 'query' to ec_lesson_search.",
          });
        }
        const paths = yield* normalizeInputPaths(input.paths);
        const { lessons } = yield* readLessonsAtRoot(root);
        const needle = query.toLowerCase();
        const hits: Array<LessonEntry> = [];
        for (const lesson of lessons) {
          if (!lessonMatchesRole(lesson, input.role)) continue;
          if (paths.length > 0 && !lessonMatchesPaths(lesson, paths)) continue;
          if (input.severity !== undefined && (lesson.severity ?? "medium") !== input.severity) {
            continue;
          }
          if (
            ![lesson.id, lesson.text, ...(lesson.paths ?? [])].some((value) =>
              value.toLowerCase().includes(needle),
            )
          )
            continue;
          hits.push(lesson);
          if (hits.length >= MAX_SEARCH_HITS) break;
        }
        return { root, lessons: hits };
      }),
  ),
  ec_lesson_add: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof LessonToolkit.tools.ec_lesson_add>) =>
      Effect.gen(function* () {
        const root = yield* resolveSelectedWorkspaceRoot(input.root);
        const trimmed = input.text.trim();
        if (trimmed.length === 0 || trimmed.length > 500) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Lesson text must be 1 to 500 characters after trimming.",
          });
        }
        const normalized = normalizeLessonText(trimmed);
        if (!/\s/.test(normalized)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Lessons must be more than a single word.",
          });
        }
        if (isFilesystemPathLesson(normalized)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Lessons cannot be only a filesystem path.",
          });
        }
        const paths = yield* normalizeInputPaths(input.paths);
        const roles = normalizeLessonRoles(input.roles ?? []);

        const rootKey = yield* canonicalRootKey(root);
        return yield* withRootMutationLock(
          rootKey,
          Effect.gen(function* () {
            yield* requireActiveCaller;
            const checklistLink = yield* resolveLessonChecklistLink(input.checklistItemId);
            if (checklistLink !== undefined) {
              const sentenceCount = countLessonSentences(normalized);
              if (sentenceCount < 1 || sentenceCount > MAX_DISTILLED_LESSON_SENTENCES) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `Checklist-linked lessons must be concise 1-2 sentence rules (got ${sentenceCount} sentences).`,
                });
              }
            }
            if (yield* agentsContainsLesson(root, normalized)) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "This lesson text already appears in AGENTS.md for this workspace root. Keep AGENTS.md as the source of standing rules.",
              });
            }

            const snapshot = yield* readLessonsAtRoot(root);
            yield* yield* LessonMutationGate;

            const now = yield* DateTime.now;
            const updatedAt = DateTime.formatIso(now);
            const existing = findDuplicateLesson(snapshot.document.lessons, normalized);

            if (existing !== null) {
              const mergedPaths = yield* normalizeInputPaths([
                ...(existing.entry.paths ?? []),
                ...paths,
              ]);
              const mergedRoles = normalizeLessonRoles([...(existing.entry.roles ?? []), ...roles]);
              const severity: LessonSeverity | undefined =
                input.severity !== undefined &&
                lessonSeverityRank(input.severity) >= lessonSeverityRank(existing.entry.severity)
                  ? input.severity
                  : existing.entry.severity;
              const updated: LessonEntry = {
                ...existing.entry,
                updatedAt,
                occurrences: existing.entry.occurrences + 1,
                ...(mergedRoles.length > 0 ? { roles: mergedRoles } : {}),
                ...(mergedPaths.length > 0 ? { paths: mergedPaths } : {}),
                ...(severity !== undefined ? { severity } : {}),
              };
              const nextContent = applyLessonUpdate(snapshot.document.lines, existing, updated);
              yield* writeLessonsDocument(root, nextContent);
              const linkedChecklistItemId =
                checklistLink !== undefined
                  ? yield* linkLessonToChecklistItem(checklistLink, updated.id)
                  : undefined;
              return {
                root,
                lesson: updated,
                deduplicated: true,
                ...(linkedChecklistItemId !== undefined
                  ? { checklistItemId: linkedChecklistItemId }
                  : {}),
              };
            }

            const id = allocateLessonId(normalized, snapshot.document.lessons);
            const lesson: LessonEntry = {
              id,
              date: utcDateFromUtc(now),
              text: normalized,
              updatedAt,
              occurrences: 1,
              ...(roles.length > 0 ? { roles } : {}),
              ...(paths.length > 0 ? { paths } : {}),
              ...(input.severity !== undefined ? { severity: input.severity } : {}),
            };
            const nextContent = applyLessonInsert(snapshot.document.lines, lesson);
            yield* writeLessonsDocument(root, nextContent);
            const linkedChecklistItemId =
              checklistLink !== undefined
                ? yield* linkLessonToChecklistItem(checklistLink, lesson.id)
                : undefined;
            return {
              root,
              lesson,
              deduplicated: false,
              ...(linkedChecklistItemId !== undefined
                ? { checklistItemId: linkedChecklistItemId }
                : {}),
            };
          }),
        );
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof LessonToolkit.tools>;

export const layer = McpToolAccess.toLayer(LessonToolkit, handlers);
