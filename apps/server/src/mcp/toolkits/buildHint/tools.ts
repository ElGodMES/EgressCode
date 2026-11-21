import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@egresscode/contracts";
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
      "Before building or releasing, pass the files this build reads or writes and check whether another live Egress Code thread is already using one of them in its current run: a file it read or wrote, or a build it is running that declared the same files. Wait only when clear is false because those files overlap. Advisory only: does not lock, stop builds, or write to other threads.",
    parameters: Schema.Struct({
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)).annotate({
        description:
          "Absolute path of the folder the build runs in; relative `files` entries resolve against it. Relative paths are rejected.",
      }),
      files: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)))
        .check(Schema.isMinLength(1), Schema.isMaxLength(200))
        .annotate({
          description:
            "The files and folders this build will read or write: source folders, manifests, and build outputs such as the exe a package build produces. A folder entry covers every file under it.",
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
