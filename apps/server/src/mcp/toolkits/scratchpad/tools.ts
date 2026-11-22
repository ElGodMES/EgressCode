import { OrchestrationV2ThreadScratchpadItem, OrchestratorMcpFailure } from "@egresscode/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ServerConfig.ServerConfig,
  FileSystem.FileSystem,
  Path.Path,
];

const ChecklistStatus = Schema.Literals(["pending", "in_progress", "completed"]);

const ChecklistMetadataText = Schema.String.check(Schema.isMaxLength(1_000));
const ChecklistMetadataParams = {
  root: Schema.optional(ChecklistMetadataText),
  files: Schema.optional(Schema.Array(ChecklistMetadataText).check(Schema.isMaxLength(100))),
  dependsOn: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(100)),
  ),
  verifyCmd: Schema.optional(ChecklistMetadataText),
  acceptanceCriteria: Schema.optional(ChecklistMetadataText),
  baseSha: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
};

const ChecklistItemInputSchema = Schema.Struct({
  ...ChecklistMetadataParams,
  id: Schema.optional(Schema.String),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  status: Schema.optional(ChecklistStatus),
  owner: Schema.optional(
    Schema.String.check(Schema.isMaxLength(48)).annotate({
      description: "Optional role owner.",
    }),
  ),
});

const ExpectedRevisionParam = Schema.optional(
  Schema.String.check(Schema.isMaxLength(64)).annotate({
    description:
      "Required for full overwrite/clear on populated files; optional CAS check otherwise.",
  }),
);

export const ScratchpadToolkit = Toolkit.make(
  Tool.make("ec_scratchpad", {
    description:
      "Read or update shared team scratchpad notes. Use 'append' for timestamped notes; 'read' returns bounded tail notes.",
    parameters: Schema.Struct({
      action: Schema.Literals(["read", "append", "write", "clear"]),
      note: Schema.optional(
        Schema.String.check(Schema.isMaxLength(1_048_576)).annotate({
          description: "Markdown note to append or write.",
        }),
      ),
      author: Schema.optional(
        Schema.String.check(Schema.isMaxLength(64)).annotate({
          description: "Author name for 'append' or exact filter for 'read'.",
        }),
      ),
      heading: Schema.optional(
        Schema.String.check(Schema.isMaxLength(160)).annotate({
          description: "Heading for an appended note.",
        }),
      ),
      expectedRevision: ExpectedRevisionParam,
      limit: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(100),
        ).annotate({ description: "Tail entry cap for 'read' (default 20, max 100)." }),
      ),
      tail: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(100),
        ).annotate({ description: "Alias for 'limit' on 'read'." }),
      ),
      since: Schema.optional(
        Schema.String.check(Schema.isMaxLength(64)).annotate({
          description: "Exclusive UTC ISO timestamp filter for 'read'.",
        }),
      ),
      maxBytes: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(32_768),
        ).annotate({ description: "UTF-8 notes cap for 'read' (default 8192, max 32768)." }),
      ),
    }),
    success: Schema.Struct({
      byteLength: Schema.Int,
      revision: Schema.String,
      exists: Schema.optional(Schema.Boolean),
      notes: Schema.optional(Schema.String),
      truncated: Schema.optional(Schema.Boolean),
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Manage workspace scratchpad")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_checklist", {
    description:
      "Read or update the shared team checklist. Prefer atomic 'add_item', 'update_item', and 'remove_item'. Multiple items may be 'in_progress'. Use empty strings or arrays to clear metadata on update.",
    parameters: Schema.Struct({
      ...ChecklistMetadataParams,
      action: Schema.Literals([
        "read",
        "add_item",
        "update_item",
        "remove_item",
        "set",
        "add",
        "update",
        "clear",
      ]),
      items: Schema.optional(
        Schema.Array(ChecklistItemInputSchema)
          .check(Schema.isMaxLength(100))
          .annotate({ description: "Items for 'set' or 'add'." }),
      ),
      id: Schema.optional(
        Schema.String.check(Schema.isMaxLength(64)).annotate({
          description: "Exact item id for 'update_item'/'remove_item', or selector for 'update'.",
        }),
      ),
      text: Schema.optional(
        Schema.String.check(Schema.isMaxLength(500)).annotate({
          description: "Item text for 'add_item'/'add' or replacement text for updates.",
        }),
      ),
      status: Schema.optional(ChecklistStatus),
      owner: Schema.optional(
        Schema.String.check(Schema.isMaxLength(48)).annotate({
          description: "Role owner; empty string clears owner on update.",
        }),
      ),
      onlyCompleted: Schema.optional(
        Schema.Boolean.annotate({
          description: "With 'clear', removes only completed items.",
        }),
      ),
      expectedRevision: ExpectedRevisionParam,
    }),
    success: Schema.Struct({
      revision: Schema.String,
      items: Schema.Array(OrchestrationV2ThreadScratchpadItem),
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Manage workspace checklist")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
