import {
  OrchestratorMcpFailure,
  ReviewVerifyDiffResult,
  ScopedVerifyMode,
  ScopedVerifyResult,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ReviewVerificationService from "../../../review/ReviewVerificationService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const ReviewToolkit = Toolkit.make(
  Tool.make("ec_verify_diff", {
    description:
      "Run diff-scoped typecheck, lint, test, cargo, and optional verifyCmd checks, returning structured diagnostics.",
    parameters: Schema.Struct({
      cwd: Schema.optionalKey(TrimmedNonEmptyString),
      baseRef: Schema.optionalKey(TrimmedNonEmptyString),
      paths: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(200))),
      scopedOnly: Schema.optionalKey(Schema.Boolean),
      verifyCmd: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
      checklistItemId: Schema.optionalKey(TrimmedNonEmptyString),
    }),
    success: ReviewVerifyDiffResult,
    failure: OrchestratorMcpFailure,
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
      ProjectService.ProjectService,
      ReviewVerificationService.ReviewVerificationService,
      ServerSettings.ServerSettingsService,
      FileSystem.FileSystem,
      Path.Path,
      SecureRandom.SecureRandom,
    ],
  })
    .annotate(Tool.Title, "Verify diff")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_verify", {
    description:
      "Run scoped test, typecheck, lint, or check_changed; returns counts and verbatim failures.",
    parameters: Schema.Struct({
      mode: ScopedVerifyMode,
      cwd: Schema.optionalKey(TrimmedNonEmptyString),
      files: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(100))),
      testName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
      cursor: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
    }),
    success: ScopedVerifyResult,
    failure: OrchestratorMcpFailure,
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
      ProjectService.ProjectService,
      ReviewVerificationService.ReviewVerificationService,
      ServerSettings.ServerSettingsService,
      FileSystem.FileSystem,
      Path.Path,
    ],
  })
    .annotate(Tool.Title, "Verify workspace")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
