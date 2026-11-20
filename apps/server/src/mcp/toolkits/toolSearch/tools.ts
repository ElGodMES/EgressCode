import { OrchestratorMcpFailure } from "@egresscode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";

const ToolSearchTool = Tool.make(McpToolExposure.TOOL_SEARCH, {
  description:
    "Load Egress Code tools you do not have yet, then call them by name. Search by name or purpose: threads (ec_thread_*), projects (ec_project_*), scratchpad and checklist (ec_scratchpad, ec_checklist), per-workspace lesson log (ec_lesson_read, ec_lesson_search, ec_lesson_add), build-path hints before release (ec_build_hint), workspace index (ec_ws_map, ec_ws_search, ec_ws_symbols, ec_ws_read, ec_ws_recent), line-replace edits in workspace files (ec_ws_replace), worktrees, preview_* browser, device_*, computer_screenshot/computer_click/computer_type/computer_key/computer_scroll, html_preview/html_render, schedule_task, pull requests and guides, attachments, request_secret, environment links. Exact names work too.",
  parameters: Schema.Struct({ query: Schema.String.check(Schema.isMaxLength(500)) }),
  success: Schema.Struct({
    tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, McpToolExposure.McpToolExposure],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ToolSearchToolkit = Toolkit.make(ToolSearchTool);
