// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto digest is effectful; a sync SHA-256 hash keeps lessonIdForText a plain function.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@egresscode/contracts";
import {
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
} from "@egresscode/shared/path";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Hex from "effect/encoding/Hex";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { type LessonTags, parseLessonMetadata, parseLessonTags } from "./toolkits/lesson/tools.ts";

export const LESSON_SEED_PATH = ".agents/lessons.md";
const LESSON_DATE_HEADING = /^##\s+(\d{4}-\d{2}-\d{2})\s*$/;
const LESSON_ANY_HEADING = /^#{1,6}\s+/;

const TOP_BULLET = /^[-*]\s+(.+)$/;
const EXPLICIT_ID_BULLET = /^(?:\[([^\]\s]+)\]|([0-9a-f]{8}))\s+(.+)$/i;
const PROJECT_LESSON_HEX_ID = /^[0-9a-f]{8}$/i;

const normalizeProjectLessonId = (id: string): string =>
  PROJECT_LESSON_HEX_ID.test(id) ? id.toLowerCase() : id;
const HTML_COMMENT = /^\s*<!--.*-->\s*$/;

export const normalizeLessonText = (text: string): string => text.trim().replace(/\s+/g, " ");

export const lessonIdForText = (normalized: string): string =>
  NodeCrypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 8);

function parseProjectLessonBullet(lines: ReadonlyArray<string>, start: number) {
  const bullet = TOP_BULLET.exec(lines[start]!);
  if (bullet === null) return undefined;
  const body = bullet[1]!.trim();
  const explicit = EXPLICIT_ID_BULLET.exec(body);
  const id = explicit?.[1] ?? explicit?.[2];
  const parts = [explicit?.[3] ?? body];
  const metadata: Array<Record<string, unknown>> = [];
  let end = start;
  while (end + 1 < lines.length) {
    const line = lines[end + 1]!;
    if (line.trim() === "" || LESSON_ANY_HEADING.test(line) || TOP_BULLET.test(line)) break;
    const record = parseLessonMetadata(line);
    if (record !== undefined) {
      metadata.push(record);
    } else if (!HTML_COMMENT.test(line)) {
      if (!/^\s+\S/.test(line)) break;
      parts.push(line);
    }
    end += 1;
  }
  const text = normalizeLessonText(parts.join(" "));
  return text === ""
    ? undefined
    : {
        id: id === undefined ? undefined : normalizeProjectLessonId(id),
        text,
        metadata:
          metadata.length === 0 ? undefined : Object.fromEntries(metadata.flatMap(Object.entries)),
        end,
      };
}

export interface LessonEntry extends LessonTags {
  readonly id: string;
  readonly date: string;
  readonly text: string;
  readonly updatedAt: string;
  readonly occurrences: number;
}

export interface ParsedLesson {
  readonly entry: LessonEntry;
  readonly bulletLineIndex: number;
  readonly metadataLineIndex: number | null;
}

interface ParsedLessonsDocument {
  readonly lines: Array<string>;
  readonly lessons: Array<ParsedLesson>;
}

const BULLET_RE = /^- (?:\[([^\]\s]+)\]|([0-9a-f]{8})) (.+)$/i;

const splitDocumentLines = (raw: string): Array<string> => {
  if (raw.length === 0) return [];
  const normalized = raw.replace(/\r\n/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.split("\n");
};

const parseMetadata = (
  record: ReturnType<typeof parseLessonMetadata>,
  defaultUpdatedAt: string,
): (LessonTags & Pick<LessonEntry, "updatedAt" | "occurrences">) | null => {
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

export const parseLessonsDocument = (raw: string, seed = false): ParsedLessonsDocument => {
  const lines = splitDocumentLines(raw);
  const lessons: Array<ParsedLesson> = [];
  let currentDate: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const heading = line.match(LESSON_DATE_HEADING);
    if (heading !== null) {
      currentDate = heading[1] ?? null;
      continue;
    }
    if (LESSON_ANY_HEADING.test(line)) {
      currentDate = null;
      continue;
    }
    if (currentDate === null) continue;
    const defaultUpdatedAt = `${currentDate}T00:00:00.000Z`;
    if (seed) {
      const bullet = parseProjectLessonBullet(lines, i);
      if (bullet === undefined) continue;
      const { id, text, metadata, end } = bullet;
      lessons.push({
        entry: {
          id: id ?? lessonIdForText(text),
          date: currentDate,
          text,
          ...(parseMetadata(metadata, defaultUpdatedAt) ?? {
            updatedAt: defaultUpdatedAt,
            occurrences: 1,
          }),
        },
        bulletLineIndex: i,
        metadataLineIndex: null,
      });
      i = end;
      continue;
    }
    const bullet = line.match(BULLET_RE);
    if (bullet === null) continue;

    const nextLine = lines[i + 1];
    const parsedMeta =
      nextLine === undefined
        ? null
        : parseMetadata(parseLessonMetadata(nextLine), defaultUpdatedAt);
    const metadataLineIndex = parsedMeta !== null ? i + 1 : null;
    if (metadataLineIndex !== null) {
      i += 1;
    }

    lessons.push({
      entry: {
        id: normalizeProjectLessonId(bullet[1] ?? bullet[2]!),
        date: currentDate,
        text: bullet[3]!,
        ...(parsedMeta ?? { updatedAt: defaultUpdatedAt, occurrences: 1 }),
      },
      bulletLineIndex: metadataLineIndex !== null ? i - 1 : i,
      metadataLineIndex,
    });
  }

  return { lines, lessons };
};

export const exactLessonRootPath = (value: string, separator: string) => {
  if (separator === "/") return value;
  const normalized = normalizeProjectPathForDispatch(value);
  return normalized.replaceAll("/", "\\").replace(/^[a-z]:/, (drive) => drive.toUpperCase());
};

export const resolveRegisteredProjectLessonPath = Effect.fn(
  "ProjectLessonStorage.resolveRegisteredPath",
)(function* (selectedRoot: string, stateDir: string, authorizedProjectId: ProjectId) {
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const registrationKey = (root: string) => {
    const normalized = path.resolve(exactLessonRootPath(root, path.sep));
    return path.sep === "/" ? normalized : normalizeProjectPathForComparison(normalized);
  };
  const rootKey = registrationKey(selectedRoot);
  const registrations = (yield* projects.list()).filter(
    (project) => registrationKey(project.workspaceRoot) === rootKey,
  );
  const project = registrations[0];
  if (
    registrations.length !== 1 ||
    project?.projectId !== authorizedProjectId ||
    exactLessonRootPath(project.workspaceRoot, path.sep) !==
      exactLessonRootPath(selectedRoot, path.sep)
  ) {
    return undefined;
  }
  const digest = yield* Effect.promise(() =>
    globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(authorizedProjectId)),
  );
  return path.join(
    stateDir,
    "project-lessons",
    "registered-v1",
    Hex.encode(new Uint8Array(digest)),
    "lessons.md",
  );
});

export function mergeProjectLessons<A>(
  seed: ReadonlyArray<A>,
  stored: ReadonlyArray<A>,
  idOf: (lesson: A) => string | undefined,
  textOf: (lesson: A) => string,
): Array<A> {
  const storedById = new Map(
    stored.flatMap((lesson) => {
      const id = idOf(lesson);
      return id === undefined ? [] : [[id, lesson] as const];
    }),
  );
  const canonicalStored = (lesson: A) => {
    const id = idOf(lesson);
    return (id === undefined ? undefined : storedById.get(id)) ?? lesson;
  };
  const currentStored = stored.map(canonicalStored);
  const storedByText = new Map(
    currentStored.map((lesson) => [normalizeLessonText(textOf(lesson)), lesson]),
  );
  const preferStoredText = (lesson: A) =>
    storedByText.get(normalizeLessonText(textOf(lesson))) ?? lesson;
  const seenTexts = new Set<string>();
  const seenIds = new Set<string>();
  const merged: Array<A> = [];
  for (const lesson of [
    ...seed.map((item) => preferStoredText(canonicalStored(preferStoredText(item)))),
    ...currentStored.map(preferStoredText),
  ]) {
    const id = idOf(lesson);
    const text = normalizeLessonText(textOf(lesson));
    if (seenTexts.has(text) || (id !== undefined && seenIds.has(id))) continue;
    seenTexts.add(text);
    if (id !== undefined) seenIds.add(id);
    merged.push(lesson);
  }
  return merged;
}
