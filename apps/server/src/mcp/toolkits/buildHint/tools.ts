import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
  ServerSettings.ServerSettingsService,
];

const BuildHintSchema = Schema.Struct({
  link: Schema.String,
  title: Schema.String,
  status: Schema.String,
  root: Schema.String,
});

export const BuildHintToolkit = Toolkit.make(
  Tool.make("ec_build_hint", {
    description:
      "Before building or releasing in a folder, check whether another live T3 thread is already working in that path or a parent/child folder. Advisory only: does not lock, stop builds, or write to other threads.",
    parameters: Schema.Struct({
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)).annotate({
        description:
          "Absolute path of the folder about to be built or released. Relative paths are rejected.",
      }),
    }),
    success: Schema.Struct({
      clear: Schema.Boolean,
      hints: Schema.Array(BuildHintSchema),
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Build path conflict hint")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);