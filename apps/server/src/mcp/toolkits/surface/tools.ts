import { OrchestratorMcpFailure, SurfaceStatus, TerminalOpenInput } from "@egresscode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { SurfaceViewService } from "../../../surface/SurfaceViewService.ts";
import { TerminalManager } from "../../../terminal/Manager.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService,
  SurfaceViewService,
];

const terminalId = TerminalOpenInput.fields.terminalId;

const SurfaceStatusTool = Tool.make("surface_status", {
  description:
    "Get the active side panel shared with this thread. Returns its kind and available target details.",
  parameters: Schema.Record(Schema.String, Schema.Never),
  success: SurfaceStatus,
  failure: OrchestratorMcpFailure,
  dependencies,
})
  .annotate(Tool.Title, "Get shared side panel status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TerminalReadTool = Tool.make("terminal_read", {
  description:
    "Read recent output from this thread's shared terminal pane. Pass its terminalId to guard against a pane switch. Defaults to 40 lines.",
  parameters: Schema.Struct({
    terminalId: Schema.optionalKey(terminalId),
    lines: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  success: Schema.Union([
    Schema.Struct({ state: Schema.Literal("unavailable") }),
    Schema.Struct({
      state: Schema.Literal("ok"),
      terminalId,
      text: Schema.String,
      truncated: Schema.Boolean,
    }),
  ]),
  failure: OrchestratorMcpFailure,
  dependencies: [...dependencies, TerminalManager],
})
  .annotate(Tool.Title, "Read shared terminal output")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SurfaceToolkit = Toolkit.make(SurfaceStatusTool, TerminalReadTool);
