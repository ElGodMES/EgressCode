import * as ServerConfig from "../../../config.ts";
import {
  LESSON_CREATION_ID,
  LessonCreationReceiptSink,
  issueLessonCreationReceipt,
} from "../../lessonCreationReceipt.ts";

import {
  OrchestratorMcpFailure,
  SimMemoryFields,
  SimMemoryRecordObservationInput,
  SimMemoryReviseInput,
  simLegacyRecordKey,
  type ProjectId,
  type SimMemoryError,
  type SimMemoryRecord,
} from "@egresscode/contracts";
import { hasAgentTeamLeadPreamble } from "@egresscode/shared/agentTeamSend";
import { isAbsolutePath } from "@egresscode/shared/path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { Tool } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SimMemoryService from "../../../simMemory/SimMemoryService.ts";
import {
  findTeamDelegatedTaskContextByChildThread,
  mutateTeamChecklist,
  readTeamChecklist,
  resolveTeamThreadId,
  teamScratchpadScope,
  type TeamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import { acpCallerInlineCapBytes, callerInlineCapBytes } from "../../acpCallers.ts";
import { resolveCallerDelegatedRole } from "../../delegatedRoleLineage.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, loadCaller, resolveProjectId } from "../../threadAccess.ts";
import {
  LessonMutationGate,
  LessonMutationQueue,
  mutateProjectLessonOverlay,
  readProjectLessonsSnapshot,
} from "../../projectLessonOverlay.ts";
import {
  applyLessonInsert,
  applyLessonUpdate,
  exactLessonRootPath,
  lessonIdForText,
  normalizeLessonText,
  parseLessonsDocument,
  parseLessonSimMetadata,
  sha256Hex,
  resolveRegisteredProjectLessonPath,
  type LessonEntry,
  type LessonSimMetadata,
  type ParsedLesson,
} from "../../projectLessonStorage.ts";
import {
  resolveWorkspaceCallerIdentity,
  resolveWorkspaceRunState,
} from "../../WorkspaceRunState.ts";
import { resolveLessonFile, resolveWorkspaceRootsContext } from "../workspace/handlers.ts";
import {
  type LessonRole,
  type LessonSeverity,
  type LessonTags,
  lessonMatchesPaths,
  lessonMatchesRole,
  lessonSeverityRank,
  LessonToolkit,
  MAX_LESSON_PATHS,
  MAX_READ_LIMIT,
  MAX_READ_MAX_BYTES,
  MAX_SEARCH_HITS,
  MIN_READ_MAX_BYTES,
  normalizeLessonPath,
  normalizeLessonRoles,
} from "./tools.ts";

const LESSONS_RELATIVE = ".agents/lessons.md";
const DEFAULT_READ_LIMIT = 60;
const DEFAULT_READ_MAX_BYTES = 32_768;
const AGENTS_FILE = "AGENTS.md";
const MAX_DISTILLED_LESSON_SENTENCES = 10;

export {
  LessonMutationGate,
  LessonMutationQueue,
  lessonIdForText,
  normalizeLessonText,
  parseLessonsDocument,
  type LessonEntry,
};

const utcDateFromUtc = (instant: DateTime.Utc): string => DateTime.formatIso(instant).slice(0, 10);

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

const invalidLessonRoot = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Select a configured workspace root for lessons.",
  });

const resolveLessonRoot = Effect.fn("LessonHandlers.resolveLessonRoot")(function* (
  requested?: string,
) {
  const roots = yield* resolveWorkspaceRootsContext({ requested });
  const path = yield* Path.Path;
  const selected = requested ?? roots.defaultLessonRootBinding?.root;
  if (selected === undefined) return yield* invalidLessonRoot();
  if (
    !isAbsolutePath(selected) ||
    /[\r\n\0]/.test(selected) ||
    selected.split(path.sep === "/" ? "/" : /[\\/]/).includes("..")
  ) {
    return yield* invalidLessonRoot();
  }
  const root = roots.configuredRootByExactKey.get(exactLessonRootPath(selected, path.sep));
  if (root === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Select a configured workspace root for lessons. Allowed roots: ${roots.allowedRoots.join(", ")}.`,
    });
  const { caller } = yield* loadCaller();
  if (caller === undefined) return yield* invalidLessonRoot();
  const config = yield* ServerConfig.ServerConfig;
  const overlay = yield* resolveRegisteredProjectLessonPath(
    selected,
    config.stateDir,
    caller.projectId,
  ).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Could not read project registration.",
        }),
    ),
  );
  return { root, selected, overlay, stateDir: config.stateDir, projectId: caller.projectId };
});

const readLessonsAtRoot = Effect.fn("LessonHandlers.readLessonsAtRoot")(function* ({
  root,
  overlay,
  stateDir,
  projectId,
}: Effect.Success<ReturnType<typeof resolveLessonRoot>>) {
  return yield* readProjectLessonsSnapshot({
    workspaceRoot: root,
    overlayPath: overlay,
    stateDir,
    authorizedProjectId: projectId,
  }).pipe(
    Effect.catchTags({
      ProjectLessonOverlayAccessError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: error.message,
          }),
        ),
      ProjectLessonOverlayIoError: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Failed to read lessons.",
          }),
        ),
    }),
  );
});

const agentsContainsLesson = Effect.fn("LessonHandlers.agentsContainsLesson")(function* (
  rootAbsolute: string,
  normalized: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolved = yield* resolveLessonFile(rootAbsolute, AGENTS_FILE);
  const exists = yield* fileSystem.exists(resolved.target).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return false;
  const agents = yield* fileSystem
    .readFileString(resolved.target)
    .pipe(Effect.orElseSucceed(() => ""));
  return agents.toLowerCase().includes(normalized.toLowerCase());
});

interface LessonReadEntry extends LessonTags, LessonSimMetadata {
  readonly id: string;
  readonly date: string;
  readonly text: string;
  readonly scope?: "project" | "global" | undefined;
}

const visibleSimMetadata = (entry: LessonEntry): LessonSimMetadata => {
  const {
    suppressed: _suppressed,
    injectionPolicy: _injectionPolicy,
    ...visible
  } = parseLessonSimMetadata(entry.extraMetadata);
  return visible;
};

const lessonReadEntry = (entry: LessonEntry): LessonReadEntry => ({
  id: entry.id,
  date: entry.date,
  text: entry.text,
  ...(entry.roles !== undefined ? { roles: entry.roles } : {}),
  ...(entry.paths !== undefined ? { paths: entry.paths } : {}),
  ...(entry.severity !== undefined ? { severity: entry.severity } : {}),
  ...visibleSimMetadata(entry),
});

const lessonSchemaEntry = (entry: LessonEntry) => ({
  ...lessonReadEntry(entry),
  updatedAt: entry.updatedAt,
  occurrences: entry.occurrences,
});

interface SimMemoryReadFilters {
  readonly status?: LessonSimMetadata["status"] | undefined;
  readonly domain?: string | undefined;
  readonly problemGroup?: string | undefined;
  readonly model?: string | undefined;
}

const isInactiveLessonStatus = (status: LessonSimMetadata["status"] | undefined): boolean =>
  status === "superseded" || status === "retired";

const requireWritableLessonOverlay = Effect.fn("LessonHandlers.requireWritableLessonOverlay")(
  function* (overlay: string | undefined) {
    if (overlay === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Lesson writes require the calling project's exact, uniquely registered workspace root.",
      });
    }
    return overlay;
  },
);

const matchesSimMemoryReadFilters = (entry: LessonEntry, input: SimMemoryReadFilters): boolean => {
  const metadata = parseLessonSimMetadata(entry.extraMetadata);
  const status = metadata.status ?? "active";
  if (input.status === undefined) {
    if (isInactiveLessonStatus(status)) return false;
  } else if (status !== input.status) {
    return false;
  }
  if (input.domain !== undefined && metadata.domain !== input.domain) return false;
  if (input.problemGroup !== undefined && metadata.problemGroup !== input.problemGroup) {
    return false;
  }
  if (input.model !== undefined && metadata.model !== input.model) return false;
  return true;
};

const simMemoryFailure = (error: SimMemoryError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "unauthorized"
        ? "capability_denied"
        : error.reason === "invalid_input" ||
            error.reason === "not_found" ||
            error.reason === "revision_conflict"
          ? "invalid_request"
          : "orchestration_error",
    message: error.message,
  });

const requireSimMemoryService = Effect.fn("LessonHandlers.requireSimMemoryService")(function* () {
  const service = yield* Effect.serviceOption(SimMemoryService.SimMemoryService);
  if (Option.isNone(service)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "SIM memory is unavailable on this server.",
    });
  }
  return service.value;
});

const lessonSimMemoryCaller = Effect.fn("LessonHandlers.lessonSimMemoryCaller")(function* () {
  const context = yield* loadCaller();
  const projectId = yield* resolveProjectId(context, undefined);
  return {
    projectId,
    caller: {
      canRead: true,
      canOperate: true,
      canManageGlobal: false,
      projectIds: [projectId],
    } satisfies SimMemoryService.SimMemoryCaller,
  };
});

const simMetadataInputKeys = [
  "rootCause",
  "rationale",
  "predicted",
  "observed",
  "model",
  "providerInstanceId",
  "domain",
  "problemGroup",
] as const;

const simMetadataFromFields = (fields: SimMemoryFields) =>
  Object.fromEntries(
    simMetadataInputKeys.flatMap((key) => {
      const value = fields[key];
      return value === undefined ? [] : [[key, value]];
    }),
  );

const decodeSimMemoryFieldsSchema = Schema.decodeUnknownEffect(SimMemoryFields);
const decodeSimMemoryReviseInput = Schema.decodeEffect(SimMemoryReviseInput);
const decodeSimMemoryRecordObservationInput = Schema.decodeEffect(SimMemoryRecordObservationInput);

const decodeSimMemoryFields = Effect.fn("LessonHandlers.decodeSimMemoryFields")(function* (
  raw: unknown,
) {
  return yield* decodeSimMemoryFieldsSchema(raw).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "SIM memory fields must be non-empty bounded text with valid tags.",
        }),
    ),
  );
});

const lessonFromSimRecord = (record: SimMemoryRecord): LessonEntry => ({
  id: record.lessonId,
  date: record.date,
  text: record.text,
  updatedAt: record.updatedAt,
  occurrences: record.occurrences,
  ...(record.roles !== undefined ? { roles: record.roles } : {}),
  ...(record.paths !== undefined ? { paths: record.paths } : {}),
  ...(record.severity !== undefined ? { severity: record.severity } : {}),
  extraMetadata: {
    simId: record.id,
    revision: record.revision,
    status: record.status,
    ...(record.supersedesId !== undefined ? { supersedesId: record.supersedesId } : {}),
    ...simMetadataFromFields(record),
  },
});

const lessonFromSimMemoryRecord = (record: SimMemoryRecord) => ({
  ...lessonSchemaEntry(lessonFromSimRecord(record)),
  scope: record.scope,
});

const stableRequestId = (operation: string, input: unknown) =>
  `mcp:${operation}:${sha256Hex(JSON.stringify(input)).slice(0, 48)}`;

const simMemoryTargetId = (id: string, projectId: ProjectId) =>
  id.startsWith("sim:") || id.startsWith("legacy:") ? id : simLegacyRecordKey(projectId, id);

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
    const readEntry = lessonReadEntry(item.entry);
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

const resolveCallerCapLookup = Effect.fn("LessonHandlers.resolveCallerCapLookup")(function* () {
  const invocation = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const providerInstanceId = Option.isSome(invocation)
    ? invocation.value.thread?.providerInstanceId
    : undefined;
  if (providerInstanceId === undefined) return { providerInstanceId };
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const providers = Option.isSome(registry) ? yield* registry.value.getProviders : undefined;
  const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const settings = Option.isSome(settingsService)
    ? yield* settingsService.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
  return { providerInstanceId, providers, providerInstances: settings?.providerInstances };
});

const jsonByteLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

// selectLessonsPage budgets only the lessons array, so ACP caps reserve the envelope bytes.
const READ_ENVELOPE_BYTES = jsonByteLength({ lessons: [], truncated: false }) - 2;

const handlers = {
  ec_lesson_read: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof LessonToolkit.tools.ec_lesson_read>) =>
      Effect.gen(function* () {
        const location = yield* resolveLessonRoot(input.root);
        const limit = input.limit ?? DEFAULT_READ_LIMIT;
        if (limit < 1 || limit > MAX_READ_LIMIT) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Lesson read limit must be between 1 and ${MAX_READ_LIMIT}.`,
          });
        }
        const maxBytes = input.maxBytes ?? DEFAULT_READ_MAX_BYTES;
        if (maxBytes < MIN_READ_MAX_BYTES || maxBytes > MAX_READ_MAX_BYTES) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Lesson read maxBytes must be between ${MIN_READ_MAX_BYTES} and ${MAX_READ_MAX_BYTES}.`,
          });
        }
        const acpCapBytes = acpCallerInlineCapBytes(yield* resolveCallerCapLookup());
        const pageMaxBytes =
          acpCapBytes === undefined
            ? maxBytes
            : Math.max(MIN_READ_MAX_BYTES, Math.min(maxBytes, acpCapBytes - READ_ENVELOPE_BYTES));
        const paths = yield* normalizeInputPaths(input.paths);
        const role: LessonRole | undefined =
          input.includeAll || input.all ? undefined : (input.role ?? (yield* callerLessonRole()));
        const snapshot = yield* readLessonsAtRoot(location);
        const runState = yield* resolveWorkspaceRunState();
        const caller = yield* resolveWorkspaceCallerIdentity(runState);
        const query = {
          runKey: caller.runKey,
          sessionKey: caller.sessionKey,
          threadId: caller.threadId,
          canonicalRoot: location.root,
          signature: `${snapshot.seed.contentHash}:${snapshot.overlay.contentHash}`,
          role,
          paths,
          status: input.status ?? "active",
          includeRevised: input.status === undefined,
          domain: input.domain,
          problemGroup: input.problemGroup,
          model: input.model,
          limit,
          maxBytes,
        };
        // Check and record without yielding so concurrent calls cannot both miss.
        const dedup = runState.checkLessonRead({
          ...query,
          displayRoot: location.root,
          force: input.force === true,
        });
        if (dedup.deduplicated) {
          return { lessons: [], truncated: false, deduplicated: true, note: dedup.note };
        }
        const page = selectLessonsPage(
          snapshot.lessons.filter(
            (lesson) =>
              lessonMatchesRole(lesson, role) && matchesSimMemoryReadFilters(lesson, input),
          ),
          limit,
          pageMaxBytes,
          paths,
        );
        runState.recordLessonRead({
          ...query,
          truncated: page.truncated,
          lessonCount: page.lessons.length,
        });
        return { lessons: page.lessons, truncated: page.truncated };
      }),
  ),
  ec_lesson_search: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof LessonToolkit.tools.ec_lesson_search>) =>
      Effect.gen(function* () {
        const location = yield* resolveLessonRoot(input.root);
        const query = input.query.trim();
        if (query.length === 0) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass a non-empty 'query' to ec_lesson_search.",
          });
        }
        const paths = yield* normalizeInputPaths(input.paths);
        const limit = input.limit ?? MAX_SEARCH_HITS;
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_HITS) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Lesson search limit must be an integer between 1 and ${MAX_SEARCH_HITS}.`,
          });
        }
        const { lessons } = yield* readLessonsAtRoot(location);
        const capBytes = callerInlineCapBytes(yield* resolveCallerCapLookup());
        const needle = query.toLowerCase();
        const hits: Array<ReturnType<typeof lessonSchemaEntry>> = [];
        let usedBytes = jsonByteLength({ root: location.root, lessons: [] });
        for (const lesson of lessons) {
          if (!lessonMatchesRole(lesson, input.role)) continue;
          if (paths.length > 0 && !lessonMatchesPaths(lesson, paths)) continue;
          if (input.severity !== undefined && (lesson.severity ?? "medium") !== input.severity) {
            continue;
          }
          if (!matchesSimMemoryReadFilters(lesson, input)) continue;
          if (
            ![lesson.id, lesson.text, ...(lesson.paths ?? [])].some((value) =>
              value.toLowerCase().includes(needle),
            )
          )
            continue;
          const entry = lessonSchemaEntry(lesson);
          const nextBytes = usedBytes + (hits.length > 0 ? 1 : 0) + jsonByteLength(entry);
          if (nextBytes > capBytes) continue;
          hits.push(entry);
          usedBytes = nextBytes;
          if (hits.length >= limit) break;
        }
        return { root: location.root, lessons: hits };
      }),
  ),
  ec_lesson_add: McpToolAccess.actsAsCaller(
    (input: Tool.Parameters<typeof LessonToolkit.tools.ec_lesson_add>) =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        const { root, selected, overlay, stateDir, projectId } = yield* resolveLessonRoot(
          input.root,
        );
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
        const rawSimMetadataInput = {
          rootCause: input.rootCause,
          rationale: input.rationale,
          predicted: input.predicted,
          observed: input.observed,
          model: input.model,
          providerInstanceId: input.providerInstanceId,
          domain: input.domain,
          problemGroup: input.problemGroup,
        };
        const hasSimMetadataInput = Object.values(rawSimMetadataInput).some(
          (value) => value !== undefined,
        );
        const simFields = hasSimMetadataInput
          ? yield* decodeSimMemoryFields({
              text: normalized,
              ...rawSimMetadataInput,
              ...(roles.length > 0 ? { roles } : {}),
              ...(paths.length > 0 ? { paths } : {}),
              ...(input.severity !== undefined ? { severity: input.severity } : {}),
            })
          : undefined;
        const lessonText = simFields?.text ?? normalized;
        const lessonRoles = simFields?.roles !== undefined ? [...simFields.roles] : roles;
        const lessonPaths = simFields?.paths !== undefined ? [...simFields.paths] : paths;
        const lessonSeverity = simFields?.severity ?? input.severity;
        const simMetadata = simFields === undefined ? undefined : simMetadataFromFields(simFields);

        const verifiedOverlay = yield* requireWritableLessonOverlay(overlay);
        const receiptSink = yield* LessonCreationReceiptSink;
        const creationId =
          thread === undefined || receiptSink === undefined
            ? undefined
            : yield* Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4()).pipe(
                Effect.provide(SecureRandom.layerWebCrypto),
              );
        let checklistLink: ResolvedChecklistLink | undefined;
        const mutation = yield* mutateProjectLessonOverlay({
          selectedRoot: selected,
          seedWorkspaceRoot: root,
          stateDir,
          authorizedProjectId: projectId,
          beforeRead: Effect.fn("LessonHandlers.ec_lesson_add.beforeRead")(function* () {
            yield* requireActiveCaller;
            const current = yield* resolveLessonRoot(input.root);
            if (current.overlay !== verifiedOverlay || current.root !== root) {
              return yield* invalidLessonRoot();
            }
            checklistLink = yield* resolveLessonChecklistLink(input.checklistItemId);
            if (checklistLink !== undefined) {
              const sentenceCount = countLessonSentences(normalized);
              if (sentenceCount < 1 || sentenceCount > MAX_DISTILLED_LESSON_SENTENCES) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `Checklist-linked lessons must be concise 1-${MAX_DISTILLED_LESSON_SENTENCES} sentence rules (got ${sentenceCount} sentences).`,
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
          }),
          mutate: Effect.fn("LessonHandlers.ec_lesson_add.mutate")(function* ({ snapshot }) {
            const now = yield* DateTime.now;
            const updatedAt = DateTime.formatIso(now);
            const activeLessons = snapshot.merged.filter(
              (item) => !isInactiveLessonStatus(parseLessonSimMetadata(item.extraMetadata).status),
            );
            const existing = findDuplicateLesson(activeLessons, lessonText);

            if (existing !== null) {
              const mergedPaths = yield* normalizeInputPaths([
                ...(existing.entry.paths ?? []),
                ...lessonPaths,
              ]);
              const mergedRoles = normalizeLessonRoles([
                ...(existing.entry.roles ?? []),
                ...lessonRoles,
              ]);
              const severity: LessonSeverity | undefined =
                lessonSeverity !== undefined &&
                lessonSeverityRank(lessonSeverity) >= lessonSeverityRank(existing.entry.severity)
                  ? lessonSeverity
                  : existing.entry.severity;
              // A duplicate adds evidence, not a new author.
              const {
                model: _model,
                providerInstanceId: _providerInstanceId,
                ...evidence
              } = simMetadata ?? {};
              const existingPolicy = parseLessonSimMetadata(existing.extraMetadata).injectionPolicy;
              const existingPaths = new Set(existing.entry.paths ?? []);
              const existingRoles = existing.entry.roles ?? [];
              const metadataChanged =
                mergedPaths.length !== existingPaths.size ||
                mergedPaths.some((item) => !existingPaths.has(item)) ||
                mergedRoles.length !== existingRoles.length ||
                mergedRoles.some((item, index) => item !== existingRoles[index]) ||
                severity !== existing.entry.severity ||
                Object.entries(evidence).some(
                  ([key, value]) => existing.extraMetadata?.[key] !== value,
                );
              const hasRawInjectionPolicy =
                existing.extraMetadata !== undefined &&
                Object.hasOwn(existing.extraMetadata, "injectionPolicy") &&
                existing.extraMetadata.injectionPolicy !== undefined;
              const demotedPolicy =
                metadataChanged &&
                (existingPolicy?.status === "active" ||
                  (existingPolicy === undefined && !hasRawInjectionPolicy))
                  ? {
                      injectionPolicy: {
                        status: "candidate" as const,
                        ...(existingPolicy?.providers !== undefined &&
                        existingPolicy.providers.length > 0
                          ? { providers: existingPolicy.providers }
                          : {}),
                      },
                    }
                  : {};
              const mergedExtraMetadata =
                Object.keys(evidence).length === 0 && Object.keys(demotedPolicy).length === 0
                  ? existing.extraMetadata
                  : { ...existing.extraMetadata, ...evidence, ...demotedPolicy };
              const updated: LessonEntry = {
                ...existing.entry,
                updatedAt,
                occurrences: existing.entry.occurrences + 1,
                ...(mergedRoles.length > 0 ? { roles: mergedRoles } : {}),
                ...(mergedPaths.length > 0 ? { paths: mergedPaths } : {}),
                ...(severity !== undefined ? { severity } : {}),
                extraMetadata: mergedExtraMetadata,
              };
              const nextContent = snapshot.stored.lessons.includes(existing)
                ? applyLessonUpdate(snapshot.stored, existing, updated, {
                    extraMetadata: mergedExtraMetadata,
                    includeUpdatedAt: true,
                    includeOccurrences: true,
                  })
                : applyLessonInsert(snapshot.stored, updated, {
                    extraMetadata: mergedExtraMetadata,
                    includeUpdatedAt: true,
                    includeOccurrences: true,
                  });
              const content =
                !snapshot.overlay.exists && nextContent.length > 0 && !nextContent.endsWith("\n")
                  ? `${nextContent}\n`
                  : nextContent;
              return {
                content,
                result: { lesson: updated, deduplicated: true },
              };
            }

            // Thread credentials identify the provider, but are shared across model turns.
            const sourceProvider = thread?.providerInstanceId;
            const providerMetadata =
              input.providerInstanceId !== undefined || sourceProvider === undefined
                ? simMetadata
                : { ...simMetadata, providerInstanceId: sourceProvider };
            const creationMetadata = {
              ...providerMetadata,
              ...(creationId === undefined ? {} : { [LESSON_CREATION_ID]: creationId }),
              injectionPolicy: { status: "candidate" as const },
            };
            const id = allocateLessonId(lessonText, snapshot.merged);
            const lesson: LessonEntry = {
              id,
              date: utcDateFromUtc(now),
              text: lessonText,
              updatedAt,
              occurrences: 1,
              ...(lessonRoles.length > 0 ? { roles: lessonRoles } : {}),
              ...(lessonPaths.length > 0 ? { paths: lessonPaths } : {}),
              ...(lessonSeverity !== undefined ? { severity: lessonSeverity } : {}),
              extraMetadata: creationMetadata,
            };
            const nextContent = applyLessonInsert(snapshot.stored, lesson, {
              extraMetadata: creationMetadata,
            });
            const content =
              !snapshot.overlay.exists && nextContent.length > 0 && !nextContent.endsWith("\n")
                ? `${nextContent}\n`
                : nextContent;
            return {
              content,
              result: { lesson, deduplicated: false },
            };
          }),
        }).pipe(
          Effect.catchTags({
            ProjectLessonOverlayAccessError: (error) =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: error.message,
                }),
              ),
            ProjectLessonOverlayConflictError: (error) =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
              ),
            ProjectLessonOverlayIoError: () =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Failed to write ${LESSONS_RELATIVE}.`,
                }),
              ),
          }),
        );

        const runState = yield* resolveWorkspaceRunState();
        runState.invalidateLessonReads(root);
        const linkedChecklistItemId =
          checklistLink !== undefined
            ? yield* linkLessonToChecklistItem(checklistLink, mutation.result.lesson.id)
            : undefined;
        if (
          thread !== undefined &&
          receiptSink !== undefined &&
          creationId !== undefined &&
          !mutation.result.deduplicated
        ) {
          const lessonId = mutation.result.lesson.id;
          const persist = (model: string, kind: "model" | "requestedModel") =>
            mutateProjectLessonOverlay({
              selectedRoot: selected,
              seedWorkspaceRoot: root,
              stateDir,
              authorizedProjectId: projectId,
              mutate: ({ snapshot }) =>
                Effect.sync(() => {
                  const lesson = snapshot.stored.lessons.find(
                    ({ entry, extraMetadata }) =>
                      entry.id === lessonId && extraMetadata?.[LESSON_CREATION_ID] === creationId,
                  );
                  if (lesson === undefined) return { content: null, result: false };
                  const { [LESSON_CREATION_ID]: _creationId, ...metadata } =
                    lesson.extraMetadata ?? {};
                  return {
                    content: applyLessonUpdate(snapshot.stored, lesson, lesson.entry, {
                      extraMetadata:
                        kind === "model"
                          ? { ...metadata, model, providerInstanceId: thread.providerInstanceId }
                          : { ...metadata, requestedModel: model },
                    }),
                    result: true,
                  };
                }),
            }).pipe(
              Effect.tap(({ result }) =>
                Effect.sync(() => {
                  if (result) runState.invalidateLessonReads(root);
                }),
              ),
              Effect.catch((error) =>
                Effect.logWarning("Could not record Memory model provenance", {
                  error: error._tag,
                }),
              ),
              Effect.asVoid,
            );
          const services = yield* Effect.context<Effect.Services<ReturnType<typeof persist>>>();
          receiptSink(
            issueLessonCreationReceipt(thread, (model, kind) =>
              Effect.provideContext(persist(model, kind), services),
            ),
          );
        }
        return {
          root,
          lesson: lessonSchemaEntry(mutation.result.lesson),
          deduplicated: mutation.result.deduplicated,
          ...(linkedChecklistItemId !== undefined
            ? { checklistItemId: linkedChecklistItemId }
            : {}),
        };
      }),
  ),
  ec_lesson_revise: McpToolAccess.actsAsCaller(
    (input: Tool.Parameters<typeof LessonToolkit.tools.ec_lesson_revise>) =>
      Effect.gen(function* () {
        const location = yield* resolveLessonRoot(input.root);
        yield* requireWritableLessonOverlay(location.overlay);
        const service = yield* requireSimMemoryService();
        const { projectId, caller } = yield* lessonSimMemoryCaller();
        const paths = yield* normalizeInputPaths(input.paths);
        const roles = normalizeLessonRoles(input.roles ?? []);
        const isPromotion = input.promoteWith !== undefined;
        const fields = yield* decodeSimMemoryFields({
          text: input.text,
          rootCause: input.rootCause,
          rationale: input.rationale,
          predicted: input.predicted,
          observed: input.observed,
          model: input.model,
          providerInstanceId: input.providerInstanceId,
          domain: input.domain,
          problemGroup: input.problemGroup,
          ...(isPromotion
            ? {
                ...(input.roles !== undefined ? { roles } : {}),
                ...(input.paths !== undefined ? { paths } : {}),
              }
            : {
                ...(roles.length > 0 ? { roles } : {}),
                ...(paths.length > 0 ? { paths } : {}),
              }),
          ...(input.severity !== undefined ? { severity: input.severity } : {}),
        });
        const revisionInput = yield* decodeSimMemoryReviseInput({
          requestId:
            input.requestId ??
            stableRequestId("revise", {
              projectId,
              id: input.id,
              expectedRevision: input.expectedRevision,
              mode: input.mode,
              fields,
              ...(isPromotion ? { promoteWith: input.promoteWith } : {}),
            }),
          id: simMemoryTargetId(input.id, projectId),
          expectedRevision: input.expectedRevision,
          mode: input.mode,
          fields,
          ...(isPromotion ? { promoteWith: input.promoteWith } : {}),
        }).pipe(
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Pass a valid SIM memory revision request.",
              }),
          ),
        );
        const record = yield* service
          .revise(caller, revisionInput)
          .pipe(Effect.mapError(simMemoryFailure));
        const runState = yield* resolveWorkspaceRunState();
        runState.invalidateLessonReads(location.root);
        return { root: location.root, lesson: lessonFromSimMemoryRecord(record) };
      }),
  ),
  ec_lesson_record_observation: McpToolAccess.actsAsCaller(
    (input: Tool.Parameters<typeof LessonToolkit.tools.ec_lesson_record_observation>) =>
      Effect.gen(function* () {
        const location = yield* resolveLessonRoot(input.root);
        yield* requireWritableLessonOverlay(location.overlay);
        const service = yield* requireSimMemoryService();
        const { projectId, caller } = yield* lessonSimMemoryCaller();
        const observationInput = yield* decodeSimMemoryRecordObservationInput({
          requestId:
            input.requestId ??
            stableRequestId("observation", {
              projectId,
              id: input.id,
              model: input.model,
              providerInstanceId: input.providerInstanceId,
              result: input.result,
              summary: input.summary,
            }),
          id: simMemoryTargetId(input.id, projectId),
          model: input.model,
          providerInstanceId: input.providerInstanceId,
          result: input.result,
          summary: input.summary,
        }).pipe(
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Pass a valid SIM memory observation request.",
              }),
          ),
        );
        const record = yield* service
          .recordObservation(caller, observationInput)
          .pipe(Effect.mapError(simMemoryFailure));
        const runState = yield* resolveWorkspaceRunState();
        runState.invalidateLessonReads(location.root);
        return { root: location.root, lesson: lessonFromSimMemoryRecord(record) };
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof LessonToolkit.tools>;

export const layer = McpToolAccess.toLayer(LessonToolkit, handlers);
