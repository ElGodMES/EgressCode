import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@egresscode/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ReviewVerificationService from "../../../review/ReviewVerificationService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { acpCallerInlineCapBytes } from "../../acpCallers.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, loadCaller } from "../../threadAccess.ts";
import {
  resolvePathWithinAllowedRoots,
  resolveWorkspaceRootsContext,
} from "../workspace/handlers.ts";
import { ReviewToolkit } from "./tools.ts";

const resolveWorkspaceBoundCwd = Effect.fn("ReviewHandlers.resolveWorkspaceBoundCwd")(function* (
  requestedCwd: string | undefined,
) {
  const context = yield* resolveWorkspaceRootsContext();
  if (requestedCwd === undefined) return context.defaultRoot;
  const resolved = yield* resolvePathWithinAllowedRoots(context, requestedCwd, {
    writableOnly: context.isWorktreeIsolated,
  });
  if (resolved !== undefined) {
    return resolved;
  }
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Requested cwd must be within the calling thread's workspace.",
  });
});

const resolveCallerInlineCapBytes = Effect.fn("ReviewHandlers.resolveCallerInlineCapBytes")(
  function* () {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const providerInstanceId = invocation.thread?.providerInstanceId;
    if (providerInstanceId === undefined) return undefined;
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const providers = Option.isSome(registry) ? yield* registry.value.getProviders : undefined;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    return acpCallerInlineCapBytes({
      providerInstanceId,
      providers,
      providerInstances: settings?.providerInstances,
    });
  },
);

const handlers = {
  ec_verify_diff: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "ec_verify_diff");
      const caller = yield* loadCaller();
      yield* assertFullAccess(
        caller,
        "ec_verify_diff runs workspace build and test commands and requires a live full-access/default thread.",
      );
      const resolvedCwd = yield* resolveWorkspaceBoundCwd(input.cwd);
      const random = yield* SecureRandom.SecureRandom;
      const runId = TrimmedNonEmptyString.make(yield* random.uuidV4());
      const reviewVerification = yield* ReviewVerificationService.ReviewVerificationService;
      return yield* reviewVerification
        .verifyDiff({
          runId,
          cwd: TrimmedNonEmptyString.make(resolvedCwd),
          threadId: thread.threadId,
          ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
          ...(input.paths !== undefined ? { paths: input.paths } : {}),
          ...(input.scopedOnly !== undefined ? { scopedOnly: input.scopedOnly } : {}),
          ...(input.verifyCmd !== undefined ? { verifyCmd: input.verifyCmd } : {}),
          ...(input.checklistItemId !== undefined
            ? { checklistItemId: input.checklistItemId }
            : {}),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.detail,
              }),
          ),
        );
    }),
  ),
  ec_verify: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* McpInvocationContext.requireThreadScope(scope, "ec_verify");
      const caller = yield* loadCaller();
      yield* assertFullAccess(
        caller,
        "ec_verify runs workspace build and test commands and requires a live full-access/default thread.",
      );
      const resolvedCwd = yield* resolveWorkspaceBoundCwd(input.cwd);
      const maxBytes = yield* resolveCallerInlineCapBytes();
      const reviewVerification = yield* ReviewVerificationService.ReviewVerificationService;
      return yield* reviewVerification
        .verify({
          mode: input.mode,
          cwd: TrimmedNonEmptyString.make(resolvedCwd),
          ...(input.files !== undefined ? { files: input.files } : {}),
          ...(input.testName !== undefined ? { testName: input.testName } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code:
                  error.operation === "ReviewVerificationService.verify.invalidInput"
                    ? "invalid_request"
                    : "orchestration_error",
                message: error.detail,
              }),
          ),
        );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ReviewToolkit.tools>;

export const layer = McpToolAccess.toLayer(ReviewToolkit, handlers);
