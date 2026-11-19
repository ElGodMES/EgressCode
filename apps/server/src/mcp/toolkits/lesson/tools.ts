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
    description:
      "Optional absolute workspace folder from the allow-list. When omitted, the default workspace root is used.",
  }),
);

const LessonSchema = Schema.Struct({
  id: Schema.String,
  date: Schema.String,
  text: Schema.String,
});

export const LessonToolkit = Toolkit.make(
  Tool.make("ec_lesson_read", {
    description:
      "Read the newest lessons from this workspace root's `.agents/lessons.md` log. Lessons are dated notes agents add over time; missing files read as empty.",
    parameters: Schema.Struct({
      root: WorkspaceRoot,
      limit: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)).annotate(
          {
            description:
              "Maximum lessons to return (default 30, max 50). Newest page, oldest-first within the page.",
          },
        ),
      ),
    }),
    success: Schema.Struct({
      root: Schema.String,
      lessons: Schema.Array(LessonSchema),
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
      "Search lessons in this workspace root's `.agents/lessons.md` by case-insensitive substring match (up to 20 hits, in file order).",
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
      "Append one lesson to this workspace root's `.agents/lessons.md`. Rejects duplicates, single-word notes, path-only notes, and text already present in AGENTS.md.",
    parameters: Schema.Struct({
      text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
      root: WorkspaceRoot,
    }),
    success: Schema.Struct({
      root: Schema.String,
      lesson: LessonSchema,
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
