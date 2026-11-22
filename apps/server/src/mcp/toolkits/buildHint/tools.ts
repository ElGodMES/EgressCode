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
    description:
      "Before building or editing shared files, check whether another live thread or team reservation overlaps `files` (`action: 'check'`, default), or opt in to `reserve` / `release` team file reservations (`warn` or `block`). Wait on builds only when `clear` is false.",
    parameters: Schema.Struct({
      action: Schema.optionalKey(
        Schema.Literals(["check", "reserve", "release"]).annotate({
          description: "Default 'check'; 'reserve' or 'release' manages team file reservations.",
        }),
      ),
      path: Schema.optionalKey(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)).annotate({
          description: "Absolute folder path; relative `files` resolve against it.",
        }),
      ),
      files: Schema.optionalKey(
        Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)))
          .check(Schema.isMinLength(1), Schema.isMaxLength(200))
          .annotate({
            description:
              "Files or folders read, written, or reserved; a folder covers all files under it.",
          }),
      ),
      mode: Schema.optionalKey(
        OrchestrationV2FileReservationMode.annotate({
          description: "Lease mode for 'reserve': 'warn' (default) or 'block'.",
        }),
      ),
      ttlMinutes: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_440 })).annotate({
          description: "Optional reservation TTL in minutes (1..1440).",
        }),
      ),
      checklistItemId: Schema.optionalKey(
        TrimmedNonEmptyString.check(Schema.isMaxLength(128)).annotate({
          description: "Optional checklist item id for 'reserve'.",
        }),
      ),
      reservationId: Schema.optionalKey(
        TrimmedNonEmptyString.check(Schema.isMaxLength(128)).annotate({
          description: "Reservation id to update or release.",
        }),
      ),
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
