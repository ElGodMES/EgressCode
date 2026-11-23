import {
  OrchestrationV2FileReservation,
  OrchestrationV2FileReservationMode,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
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
    description: "Check live-thread/reservation overlap; `reserve`/`release`.",
    parameters: Schema.Struct({
      action: Schema.optionalKey(Schema.Literals(["check", "reserve", "release"])),
      path: Schema.optionalKey(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
      ),
      files: Schema.optionalKey(
        Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(200),
        ),
      ),
      mode: Schema.optionalKey(OrchestrationV2FileReservationMode),
      ttlMinutes: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_440 })),
      ),
      checklistItemId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
      reservationId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
    }),
    success: Schema.Struct({
      clear: Schema.Boolean,
      hints: Schema.Array(BuildHintSchema),
      reservation: Schema.optionalKey(Schema.NullOr(OrchestrationV2FileReservation)),
      released: Schema.optionalKey(Schema.Boolean),
      reservations: Schema.optionalKey(Schema.Array(OrchestrationV2FileReservation)),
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
