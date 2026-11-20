import { OrchestratorMcpFailure } from "@egresscode/contracts";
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

const ChecklistItemSchema = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  status: ChecklistStatus,
  owner: Schema.optional(Schema.String),
});

const ChecklistItemInputSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  status: Schema.optional(ChecklistStatus),
  owner: Schema.optional(
    Schema.String.check(Schema.isMaxLength(48)).annotate({
      description: "Optional role owner (e.g. Planner, Coder, Designer, Reviewer).",
    }),
  ),
});

export const ScratchpadToolkit = Toolkit.make(
  Tool.make("ec_scratchpad", {
    description:
      "Read or update the scratchpad notes (decisions, findings, blockers, failed attempts, handoff notes) shared by this top-level thread and its delegated subagents. Use action 'append' to add task or role notes without overwriting existing notes.",
    parameters: Schema.Struct({
      action: Schema.Literals(["read", "append", "write", "clear"]),
      note: Schema.optional(
        Schema.String.check(Schema.isMaxLength(1_048_576)).annotate({
          description: "Markdown note to append or write.",
        }),
      ),
      author: Schema.optional(
        Schema.String.check(Schema.isMaxLength(64)).annotate({
          description:
            "Role or agent name (e.g. Orchestrator, Planner, Coder, Designer, Reviewer).",
        }),
      ),
      heading: Schema.optional(
        Schema.String.check(Schema.isMaxLength(160)).annotate({
          description: "Short section heading for an appended note.",
        }),
      ),
    }),
    success: Schema.Struct({
      path: Schema.String,
      byteLength: Schema.Int,
      revision: Schema.String,
      exists: Schema.optional(Schema.Boolean),
      notes: Schema.optional(Schema.String),
      checklist: Schema.optional(Schema.Array(ChecklistItemSchema)),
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
      "Read or update the checklist for this thread's agent team: the top-level thread and its delegated subagents share one checklist kept beside their scratchpad notes in environment state, while independent threads (including forks) keep separate checklists. Keep at most one item 'in_progress' at a time.",
    parameters: Schema.Struct({
      action: Schema.Literals(["read", "set", "add", "update", "clear"]),
      items: Schema.optional(
        Schema.Array(ChecklistItemInputSchema)
          .check(Schema.isMaxLength(100))
          .annotate({ description: "Checklist items for 'set' or 'add'." }),
      ),
      id: Schema.optional(
        Schema.String.check(Schema.isMaxLength(64)).annotate({
          description: "1-based item id ('1', '2', ...) or item text match for 'update'.",
        }),
      ),
      text: Schema.optional(
        Schema.String.check(Schema.isMaxLength(500)).annotate({
          description: "Item text for 'add' (single item) or updated text for 'update'.",
        }),
      ),
      status: Schema.optional(ChecklistStatus),
      owner: Schema.optional(
        Schema.String.check(Schema.isMaxLength(48)).annotate({
          description: "Role owner (e.g. Planner, Coder, Designer, Reviewer).",
        }),
      ),
      onlyCompleted: Schema.optional(
        Schema.Boolean.annotate({
          description: "When true with action 'clear', removes only completed items.",
        }),
      ),
    }),
    success: Schema.Struct({
      path: Schema.String,
      items: Schema.Array(ChecklistItemSchema),
      inProgressId: Schema.NullOr(Schema.String),
      completedCount: Schema.Int,
      totalCount: Schema.Int,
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
