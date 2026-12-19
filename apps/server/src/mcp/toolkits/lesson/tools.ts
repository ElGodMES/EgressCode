import {
  OrchestratorMcpFailure,
  SIM_MEMORY_MAX_DETAIL_LENGTH,
  SIM_MEMORY_MAX_DOMAIN_LENGTH,
  SIM_MEMORY_MAX_GROUP_LENGTH,
  SIM_MEMORY_MAX_IDENTIFIER_LENGTH,
  SIM_MEMORY_MAX_REQUEST_ID_LENGTH,
  SIM_MEMORY_STATUSES,
} from "@egresscode/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import { UnadvertisedAliases } from "../../advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  isLessonRole,
  lessonMatchesPaths,
  lessonMatchesRole,
  lessonSeverityRank,
  MAX_LESSON_PATH_LENGTH,
  MAX_LESSON_PATHS,
  normalizeLessonPath,
  normalizeLessonRoles,
  type LessonRole,
  type LessonSeverity,
  type LessonTags,
} from "../../projectLessonStorage.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectStore.ProjectStoreV2,
  ProjectService.ProjectService,
  ServerSettings.ServerSettingsService,
  ServerConfig.ServerConfig,
  FileSystem.FileSystem,
  Path.Path,
  VcsProcess.VcsProcess,
];

const WorkspaceRoot = Schema.optional(Schema.String.check(Schema.isMaxLength(1_000)));

const LessonRoleSchema = Schema.Literals([
  "orchestrator",
  "planner",
  "coder",
  "reviewer",
  "designer",
  "inspector",
]);
const LessonSeveritySchema = Schema.Literals(["high", "medium", "low"]);

export const MAX_READ_LIMIT = 100;
export const MAX_SEARCH_HITS = 40;
export const MIN_READ_MAX_BYTES = 2;
export const MAX_READ_MAX_BYTES = 65_536;

const SimMemoryScopeSchema = Schema.Literals(["project", "global"]);
const SimMemoryStatusSchema = Schema.Literals(SIM_MEMORY_STATUSES);
const SimMemoryObservationResultSchema = Schema.Literals(["pass", "fail", "retry", "note"]);
const boundedString = (maxLength: number) =>
  Schema.String.check(
    Schema.makeFilter((value) => value.length >= 1 && value.length <= maxLength, {
      expected: `a string of length 1..${maxLength}`,
    }),
  );
const SimMemoryMetadataInputSchema = Schema.Struct({
  rootCause: Schema.optional(boundedString(SIM_MEMORY_MAX_DETAIL_LENGTH)),
  rationale: Schema.optional(boundedString(SIM_MEMORY_MAX_DETAIL_LENGTH)),
  predicted: Schema.optional(boundedString(SIM_MEMORY_MAX_DETAIL_LENGTH)),
  observed: Schema.optional(boundedString(SIM_MEMORY_MAX_DETAIL_LENGTH)),
  model: Schema.optional(boundedString(SIM_MEMORY_MAX_IDENTIFIER_LENGTH)),
  providerInstanceId: Schema.optional(boundedString(SIM_MEMORY_MAX_IDENTIFIER_LENGTH)),
  domain: Schema.optional(boundedString(SIM_MEMORY_MAX_DOMAIN_LENGTH)),
  problemGroup: Schema.optional(boundedString(SIM_MEMORY_MAX_GROUP_LENGTH)),
});
const SimMemoryReadFiltersSchema = Schema.Struct({
  status: Schema.optional(SimMemoryStatusSchema),
  domain: Schema.optional(boundedString(SIM_MEMORY_MAX_DOMAIN_LENGTH)),
  problemGroup: Schema.optional(boundedString(SIM_MEMORY_MAX_GROUP_LENGTH)),
  model: Schema.optional(boundedString(SIM_MEMORY_MAX_IDENTIFIER_LENGTH)),
});

const LessonPaths = Schema.Array(
  Schema.String.check(Schema.isMaxLength(MAX_LESSON_PATH_LENGTH)),
).check(Schema.isMaxLength(MAX_LESSON_PATHS));
const LessonTagsSchema = Schema.Struct({
  roles: Schema.optional(Schema.Array(LessonRoleSchema)),
  paths: Schema.optional(LessonPaths),
  severity: Schema.optional(LessonSeveritySchema),
});

export {
  isLessonRole,
  lessonMatchesPaths,
  lessonMatchesRole,
  lessonSeverityRank,
  MAX_LESSON_PATHS,
  normalizeLessonPath,
  normalizeLessonRoles,
  type LessonRole,
  type LessonSeverity,
  type LessonTags,
};

const LessonReadSchema = Schema.Struct({
  id: Schema.String,
  date: Schema.String,
  text: Schema.String,
  ...LessonTagsSchema.fields,
  simId: Schema.optional(Schema.String),
  scope: Schema.optional(SimMemoryScopeSchema),
  status: Schema.optional(SimMemoryStatusSchema),
  revision: Schema.optional(Schema.Int),
  supersedesId: Schema.optional(Schema.String),
  ...SimMemoryMetadataInputSchema.fields,
});

const LessonSchema = Schema.Struct({
  ...LessonReadSchema.fields,
  updatedAt: Schema.String,
  occurrences: Schema.Int,
});

export const LessonToolkit = Toolkit.make(
  Tool.make("ec_lesson_read", {
    description: "Read lessons.",
    parameters: Schema.Struct({
      root: WorkspaceRoot,
      role: Schema.optional(LessonRoleSchema),
      paths: Schema.optional(LessonPaths),
      includeAll: Schema.optional(Schema.Boolean),
      all: Schema.optional(Schema.Boolean),
      force: Schema.optional(Schema.Boolean),
      limit: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(MAX_READ_LIMIT),
        ),
      ),
      maxBytes: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(MIN_READ_MAX_BYTES),
          Schema.isLessThanOrEqualTo(MAX_READ_MAX_BYTES),
        ),
      ),
      ...SimMemoryReadFiltersSchema.fields,
    }),
    success: Schema.Struct({
      lessons: Schema.Array(LessonReadSchema),
      truncated: Schema.Boolean,
      deduplicated: Schema.optional(Schema.Boolean),
      note: Schema.optional(Schema.String),
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(UnadvertisedAliases, new Set(["all", "force"]))
    .annotate(Tool.Title, "Read workspace lessons")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_lesson_search", {
    description: "Search lessons.",
    parameters: Schema.Struct({
      query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
      root: WorkspaceRoot,
      role: Schema.optional(LessonRoleSchema),
      paths: Schema.optional(LessonPaths),
      severity: Schema.optional(LessonSeveritySchema),
      limit: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(MAX_SEARCH_HITS),
        ),
      ),
      ...SimMemoryReadFiltersSchema.fields,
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
      "Record lesson. model: exact provider-reported executed model (omit if unknown; never requested/UI model).",
    parameters: Schema.Struct({
      text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
      root: WorkspaceRoot,
      checklistItemId: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
      ...LessonTagsSchema.fields,
      ...SimMemoryMetadataInputSchema.fields,
    }),
    success: Schema.Struct({
      root: Schema.String,
      lesson: LessonSchema,
      deduplicated: Schema.Boolean,
      checklistItemId: Schema.optional(Schema.String),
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
  Tool.make("ec_lesson_revise", {
    description:
      "Revise a SIM memory lesson in the caller's current project scope. promoteWith promotes unchanged update_in_place from distinct manual fail->pass observations on the same revision, model, and provider; start both summaries with [case=<id> exit|failures=<n>] (same case ID and metric; baseline >0, probe 0; optional details).",
    parameters: Schema.Struct({
      id: boundedString(1_024),
      expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      mode: Schema.Literals(["update_in_place", "supersede"]),
      requestId: Schema.optional(boundedString(SIM_MEMORY_MAX_REQUEST_ID_LENGTH)),
      root: WorkspaceRoot,
      text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
      ...LessonTagsSchema.fields,
      ...SimMemoryMetadataInputSchema.fields,
      promoteWith: Schema.optional(
        Schema.Struct({
          baselineRequestId: boundedString(SIM_MEMORY_MAX_REQUEST_ID_LENGTH),
          probeRequestId: boundedString(SIM_MEMORY_MAX_REQUEST_ID_LENGTH),
        }),
      ),
    }),
    success: Schema.Struct({
      root: Schema.String,
      lesson: LessonSchema,
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Revise SIM memory lesson")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_lesson_record_observation", {
    description: "Record bounded model evidence for a SIM memory lesson.",
    parameters: Schema.Struct({
      id: boundedString(1_024),
      requestId: Schema.optional(boundedString(SIM_MEMORY_MAX_REQUEST_ID_LENGTH)),
      root: WorkspaceRoot,
      model: boundedString(SIM_MEMORY_MAX_IDENTIFIER_LENGTH),
      providerInstanceId: Schema.optional(boundedString(SIM_MEMORY_MAX_IDENTIFIER_LENGTH)),
      result: SimMemoryObservationResultSchema,
      summary: boundedString(SIM_MEMORY_MAX_DETAIL_LENGTH),
    }),
    success: Schema.Struct({
      root: Schema.String,
      lesson: LessonSchema,
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Record SIM memory observation")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
