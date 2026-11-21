import { OrchestratorMcpFailure } from "@egresscode/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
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

const LessonReadSchema = Schema.Struct({
  id: Schema.String,
  date: Schema.String,
  text: Schema.String,
});

const LessonSchema = Schema.Struct({
  id: Schema.String,
  date: Schema.String,
  text: Schema.String,
  updatedAt: Schema.String,
  occurrences: Schema.Int,
});

export const LessonToolkit = Toolkit.make(
  Tool.make("ec_lesson_read", {
    description: "Read newest lessons from `.agents/lessons.md`; missing files read as empty.",
    parameters: Schema.Struct({
      root: WorkspaceRoot,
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
    .annotate(Tool.Title, "Read workspace lessons")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_lesson_search", {
    description:
      "Search `.agents/lessons.md` by case-insensitive substring (up to 20 hits, file order).",
    parameters: Schema.Struct({
      query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
      root: WorkspaceRoot,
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
