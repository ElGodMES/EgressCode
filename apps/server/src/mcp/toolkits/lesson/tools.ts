import { OrchestratorMcpFailure } from "@egresscode/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import { UnadvertisedAliases } from "../../advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
  ServerSettings.ServerSettingsService,
  FileSystem.FileSystem,
  Path.Path,
  VcsProcess.VcsProcess,
];

const WorkspaceRoot = Schema.optional(
  Schema.String.check(Schema.isMaxLength(1_000)).annotate({
    description: "Optional allowed absolute workspace folder; defaults to the active root.",
  }),
);

const LessonRole = Schema.Literals([
  "orchestrator",
  "planner",
  "coder",
  "reviewer",
  "designer",
  "inspector",
]);
const LessonSeverity = Schema.Literals(["high", "medium", "low"]);
export type LessonRole = typeof LessonRole.Type;
export type LessonSeverity = typeof LessonSeverity.Type;

export const MAX_LESSON_PATHS = 20;
const MAX_LESSON_PATH_LENGTH = 240;

const LessonPaths = Schema.Array(
  Schema.String.check(Schema.isMaxLength(MAX_LESSON_PATH_LENGTH)),
).check(Schema.isMaxLength(MAX_LESSON_PATHS));
const LessonTagsSchema = Schema.Struct({
  roles: Schema.optional(Schema.Array(LessonRole)),
  paths: Schema.optional(LessonPaths),
  severity: Schema.optional(LessonSeverity),
});

export type LessonTags = typeof LessonTagsSchema.Type;

export const isLessonRole = Schema.is(LessonRole);
const isLessonSeverity = Schema.is(LessonSeverity);

export function normalizeLessonRoles(roles: ReadonlyArray<LessonRole>) {
  return LessonRole.literals.filter((role) => roles.includes(role));
}

export function normalizeLessonPath(path: string): string | undefined {
  const cleaned = path.trim().replaceAll("\\", "/");
  if (/^(?:\/|[a-z]:)/i.test(cleaned) || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(cleaned)) {
    return undefined;
  }
  const segments = cleaned.split("/").filter((segment) => segment !== "" && segment !== ".");
  const normalized = segments.join("/");
  return normalized.length > 0 &&
    normalized.length <= MAX_LESSON_PATH_LENGTH &&
    !segments.includes("..")
    ? normalized
    : undefined;
}

export function parseLessonTags(record: Record<string, unknown>): LessonTags {
  const roles = Array.isArray(record.roles)
    ? normalizeLessonRoles(record.roles.filter(isLessonRole))
    : [];
  const paths = Array.isArray(record.paths)
    ? [
        ...new Set(
          record.paths.flatMap((value: unknown) => {
            const path = typeof value === "string" ? normalizeLessonPath(value) : undefined;
            return path === undefined ? [] : [path];
          }),
        ),
      ].slice(0, MAX_LESSON_PATHS)
    : [];
  return {
    ...(roles.length > 0 ? { roles } : {}),
    ...(paths.length > 0 ? { paths } : {}),
    ...(isLessonSeverity(record.severity) ? { severity: record.severity } : {}),
  };
}

export function parseLessonMetadata(line: string): Record<string, unknown> | undefined {
  const match = /^\s*<!--\s*ec_lesson:\s*(\{.*\})\s*-->\s*$/.exec(line);
  if (match === null) return undefined;
  try {
    const record: unknown = JSON.parse(match[1]!);
    return typeof record === "object" && record !== null ? (record as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function lessonMatchesRole(lesson: LessonTags, role: LessonRole | undefined) {
  return role === undefined || !lesson.roles?.length || lesson.roles.includes(role);
}

export function lessonSeverityRank(severity: LessonSeverity | undefined) {
  return severity === "high" ? 3 : severity === "low" ? 1 : 2;
}

function matchesPathSegment(pattern: string, value: string) {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === value;
  const start = parts[0]!;
  const end = parts.at(-1)!;
  if (!value.startsWith(start) || !value.endsWith(end)) return false;
  let offset = start.length;
  const endOffset = value.length - end.length;
  for (const part of parts.slice(1, -1)) {
    const found = value.indexOf(part, offset);
    if (found === -1) return false;
    offset = found + part.length;
  }
  return offset <= endOffset;
}

function matchesPathPrefix(pattern: ReadonlyArray<string>, path: ReadonlyArray<string>) {
  const firstWildcard = pattern.findIndex((segment) => segment.includes("*"));
  if (firstWildcard === -1) {
    const length = Math.min(pattern.length, path.length);
    return pattern.slice(0, length).every((segment, index) => segment === path[index]);
  }
  // A directory above the glob is relevant, but consuming the path with ** cannot bypass its suffix.
  if (path.length <= firstWildcard && path.every((segment, index) => segment === pattern[index])) {
    return true;
  }
  let positions = new Set([0]);
  for (const segment of pattern) {
    if (segment === "**") {
      const first = positions.values().next().value!;
      positions = new Set(
        Array.from({ length: path.length - first + 1 }, (_, index) => first + index),
      );
    } else {
      positions = new Set(
        [...positions].flatMap((index) =>
          index < path.length && matchesPathSegment(segment, path[index]!) ? [index + 1] : [],
        ),
      );
    }
    if (positions.size === 0) return false;
  }
  return true;
}

export function lessonMatchesPaths(lesson: LessonTags, paths: Iterable<string>) {
  if (!lesson.paths?.length) return false;
  const candidates = [...paths].map((path) => path.toLowerCase().split("/"));
  return lesson.paths.some((path) => {
    const pattern = path.toLowerCase().split("/");
    return candidates.some(
      (candidate) =>
        matchesPathPrefix(pattern, candidate) ||
        (candidate.some((segment) => segment.includes("*")) &&
          matchesPathPrefix(candidate, pattern)),
    );
  });
}

const LessonReadSchema = Schema.Struct({
  id: Schema.String,
  date: Schema.String,
  text: Schema.String,
  ...LessonTagsSchema.fields,
});

const LessonSchema = Schema.Struct({
  ...LessonReadSchema.fields,
  updatedAt: Schema.String,
  occurrences: Schema.Int,
});

export const LessonToolkit = Toolkit.make(
  Tool.make("ec_lesson_read", {
    description: "Read workspace lessons, prioritizing applicable paths and severity.",
    parameters: Schema.Struct({
      root: WorkspaceRoot,
      role: Schema.optional(LessonRole),
      paths: Schema.optional(LessonPaths),
      includeAll: Schema.optional(Schema.Boolean),
      all: Schema.optional(Schema.Boolean),
      limit: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)).annotate(
          {
            description: "Max lessons (default 30, max 50).",
          },
        ),
      ),
      maxBytes: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(2),
          Schema.isLessThanOrEqualTo(16_384),
        ).annotate({
          description: "Max UTF-8 JSON bytes for `lessons` (default 8192, max 16384).",
        }),
      ),
    }),
    success: Schema.Struct({
      lessons: Schema.Array(LessonReadSchema),
      truncated: Schema.Boolean,
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(UnadvertisedAliases, new Set(["all"]))
    .annotate(Tool.Title, "Read workspace lessons")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_lesson_search", {
    description:
      "Search lesson text, IDs, and paths by case-insensitive substring (up to 20 hits).",
    parameters: Schema.Struct({
      query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
      root: WorkspaceRoot,
      role: Schema.optional(LessonRole),
      paths: Schema.optional(LessonPaths),
      severity: Schema.optional(LessonSeverity),
    }),
    success: Schema.Struct({
      root: Schema.String,
      lessons: Schema.Array(LessonSchema),
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Search workspace lessons")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_lesson_add", {
    description:
      "Record a lesson in `.agents/lessons.md`, merging duplicates. Rejects single-word, path-only, or AGENTS.md duplicates.",
    parameters: Schema.Struct({
      text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
      root: WorkspaceRoot,
      ...LessonTagsSchema.fields,
    }),
    success: Schema.Struct({
      root: Schema.String,
      lesson: LessonSchema,
      deduplicated: Schema.Boolean,
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Add workspace lesson")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
