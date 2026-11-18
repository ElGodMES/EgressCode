import { createHash } from "node:crypto";

import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { isAbsolutePath } from "@t3tools/shared/path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { Tool } from "effect/ai";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import {
  resolveInsideWorkspace,
  resolveSelectedWorkspaceRoot,
} from "../workspace/handlers.ts";
import { LessonToolkit } from "./tools.ts";

const LESSONS_RELATIVE = ".agents/lessons.md";
const MAX_SEARCH_HITS = 20;
const DEFAULT_READ_LIMIT = 30;
const AGENTS_FILE = "AGENTS.md";

export interface LessonEntry {
  readonly id: string;
  readonly date: string;
  readonly text: string;
}

export const normalizeLessonText = (text: string): string => text.trim().replace(/\s+/g, " ");

export const lessonIdForText = (normalized: string): string =>
  createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 8);

export const utcDateFromMillis = (millis: number): string => {
  const date = new Date(millis);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const BULLET_RE = /^- ([0-9a-f]{8}) (.+)$/;
const HEADING_RE = /^## (\d{4}-\d{2}-\d{2})$/;

export const parseLessonsFile = (content: string): Array<LessonEntry> => {
  const lessons: Array<LessonEntry> = [];
  let currentDate: string | null = null;
  for (const line of content.split("\n")) {
    const heading = line.match(HEADING_RE);
    if (heading) {
      currentDate = heading[1] ?? null;
      continue;
    }
    if (currentDate === null) continue;
    const bullet = line.match(BULLET_RE);
    if (bullet) {
      lessons.push({
        id: bullet[1]!,
        date: currentDate,
        text: bullet[2]!,
      });
    }
  }
  return lessons;
};

export const serializeLessonsFile = (lessons: ReadonlyArray<LessonEntry>): string => {
  const byDate = new Map<string, Array<LessonEntry>>();
  for (const lesson of lessons) {
    const bucket = byDate.get(lesson.date);
    if (bucket === undefined) byDate.set(lesson.date, [lesson]);
    else bucket.push(lesson);
  }
  const lines: string[] = [];
  for (const date of byDate.keys()) {
    lines.push(`## ${date}`, "");
    for (const lesson of byDate.get(date) ?? []) {
      lines.push(`- ${lesson.id} ${lesson.text}`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd();
};

const isFilesystemPathLesson = (text: string): boolean => {
  if (isAbsolutePath(text) || text.startsWith("~/") || text.startsWith("~\\")) return true;
  if (/^[.]?[\\/]/.test(text)) return true;
  if (/^[a-zA-Z0-9_.-]+[\\/]/.test(text)) return true;
  return false;
};

const readLessonsAtRoot = Effect.fn("LessonHandlers.readLessonsAtRoot")(function* (
  rootAbsolute: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolved = yield* resolveInsideWorkspace(rootAbsolute, LESSONS_RELATIVE);
  const exists = yield* fileSystem.exists(resolved.target);
  if (!exists) {
    return { root: rootAbsolute, raw: "", lessons: [] as Array<LessonEntry> };
  }
  const raw = yield* fileSystem
    .readFileString(resolved.target)
    .pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `Failed to read ${LESSONS_RELATIVE}.`,
          }),
      ),
    );
  return { root: rootAbsolute, raw, lessons: parseLessonsFile(raw), path: resolved.target };
});

const writeLessonsFile = Effect.fn("LessonHandlers.writeLessonsFile")(function* (
  rootAbsolute: string,
  lessons: ReadonlyArray<LessonEntry>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = yield* resolveInsideWorkspace(rootAbsolute, LESSONS_RELATIVE);
  const content = serializeLessonsFile(lessons);
  if (content.length === 0) {
    yield* fileSystem.remove(resolved.target, { force: true }).pipe(Effect.ignore);
    return;
  }
  yield* fileSystem
    .makeDirectory(path.dirname(resolved.target), { recursive: true })
    .pipe(
      Effect.andThen(fileSystem.writeFileString(resolved.target, `${content}\n`)),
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
  const exists = yield* fileSystem.exists(resolved.target);
  if (!exists) return false;
  const agents = yield* fileSystem
    .readFileString(resolved.target)
    .pipe(Effect.orElseSucceed(() => ""));
  return agents.toLowerCase().includes(normalized.toLowerCase());
});

const pageLessons = (lessons: ReadonlyArray<LessonEntry>, limit: number): Array<LessonEntry> => {
  if (lessons.length <= limit) return [...lessons];
  return lessons.slice(lessons.length - limit);
};

const requireActiveCaller = loadCaller().pipe(Effect.tap(assertLiveCaller), Effect.asVoid);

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
        const { lessons } = yield* readLessonsAtRoot(root);
        return { root, lessons: pageLessons(lessons, limit) };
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
        const { lessons } = yield* readLessonsAtRoot(root);
        const needle = query.toLowerCase();
        const hits: Array<LessonEntry> = [];
        for (const lesson of lessons) {
          if (!lesson.text.toLowerCase().includes(needle)) continue;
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
        if (yield* agentsContainsLesson(root, normalized)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "This lesson text already appears in AGENTS.md for this workspace root. Keep AGENTS.md as the source of standing rules.",
          });
        }

        const snapshot = yield* readLessonsAtRoot(root);
        const id = lessonIdForText(normalized);
        const existing = snapshot.lessons.find((lesson) => lesson.id === id);
        if (existing !== undefined) {
          return { root, lesson: existing };
        }

        yield* requireActiveCaller;
        const now = yield* Clock.currentTimeMillis;
        const date = utcDateFromMillis(now);
        const lesson: LessonEntry = { id, date, text: normalized };
        yield* writeLessonsFile(root, [...snapshot.lessons, lesson]);
        return { root, lesson };
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof LessonToolkit.tools>;

export const layer = McpToolAccess.toLayer(LessonToolkit, handlers);