import {
  OrchestratorMcpFailure,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../../../config.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ReviewVerificationService from "../../../review/ReviewVerificationService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  findTeamDelegatedTaskContextByChildThread,
  readTeamChecklist,
  resolveTeamThreadId,
  teamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import { acpCallerInlineCapBytes } from "../../acpCallers.ts";
import { isIndependentReviewerRole } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertVerificationAccess, loadCaller } from "../../threadAccess.ts";
import {
  resolvePathWithinAllowedRoots,
  resolveWorkspaceRootsContext,
} from "../workspace/handlers.ts";
import { ReviewToolkit } from "./tools.ts";

const resolveWorkspaceBoundTarget = Effect.fn("ReviewHandlers.resolveWorkspaceBoundTarget")(
  function* (requestedCwd: string | undefined) {
    const context = yield* resolveWorkspaceRootsContext();
    if (requestedCwd === undefined) {
      return { cwd: context.defaultRoot, isWorktreeIsolated: context.isWorktreeIsolated };
    }
    const resolved = yield* resolvePathWithinAllowedRoots(context, requestedCwd, {
      writableOnly: context.isWorktreeIsolated,
    });
    if (resolved !== undefined) {
      return { cwd: resolved, isWorktreeIsolated: context.isWorktreeIsolated };
    }
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Requested cwd must be within the calling thread's workspace.",
    });
  },
);

const resolveCallerVerificationProtocol = Effect.fn(
  "ReviewHandlers.resolveCallerVerificationProtocol",
)(function* (params: {
  readonly callerThreadId: ThreadId;
  readonly isIndependentReviewer: boolean;
  readonly isWorktreeIsolated: boolean;
  readonly explicitChecklistItemId?: string;
}) {
  const teamThreadId = yield* resolveTeamThreadId(params.callerThreadId).pipe(
    Effect.orElseSucceed(() => null),
  );
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const teamScope =
    teamThreadId !== null && Option.isSome(serverConfigOpt)
      ? yield* teamScratchpadScope(teamThreadId).pipe(
          Effect.provideService(ServerConfig.ServerConfig, serverConfigOpt.value),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;

  const delegatedTask =
    teamScope !== undefined
      ? yield* findTeamDelegatedTaskContextByChildThread(teamScope, params.callerThreadId).pipe(
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;

  const isIndependentReviewer =
    params.isIndependentReviewer || isIndependentReviewerRole(delegatedTask?.ownerRole);
  const effectiveChecklistItemId = params.explicitChecklistItemId ?? delegatedTask?.checklistItemId;

  const linkedChecklistItem =
    teamScope !== undefined && effectiveChecklistItemId !== undefined
      ? yield* readTeamChecklist(teamScope).pipe(
          Effect.map((result) =>
            result.items.find((entry) => entry.id === effectiveChecklistItemId),
          ),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;

  const options: ReviewVerificationService.VerificationProtocolOptions = {
    ...(teamThreadId !== null ? { teamThreadId } : {}),
    ...(teamScope !== undefined ? { teamScope } : {}),
    ...(effectiveChecklistItemId !== undefined
      ? { checklistItemId: effectiveChecklistItemId }
      : {}),
    callerThreadId: params.callerThreadId,
    isIndependentReviewer,
    isolation: params.isWorktreeIsolated ? "worktree" : "shared",
  };

  return {
    isIndependentReviewer,
    linkedChecklistItem,
    options,
  };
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
      const access = yield* assertVerificationAccess(
        caller,
        "ec_verify_diff runs workspace build and test commands and requires a live full-access/default thread or live independentReviewer thread.",
      );
      const target = yield* resolveWorkspaceBoundTarget(input.cwd);
      const protocol = yield* resolveCallerVerificationProtocol({
        callerThreadId: thread.threadId,
        isIndependentReviewer: access.isIndependentReviewer,
        isWorktreeIsolated: target.isWorktreeIsolated,
        ...(input.checklistItemId !== undefined
          ? { explicitChecklistItemId: input.checklistItemId }
          : {}),
      });
      const pinnedVerifyCmd = protocol.linkedChecklistItem?.verifyCmd?.trim();
      if (input.verifyCmd !== undefined) {
        const requestedVerifyCmd = input.verifyCmd.trim();
        if (protocol.isIndependentReviewer) {
          if (pinnedVerifyCmd === undefined || requestedVerifyCmd !== pinnedVerifyCmd) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message:
                "Independent Reviewer threads cannot run a custom verifyCmd override unless it matches the linked checklist item's verifyCmd.",
            });
          }
        } else if (pinnedVerifyCmd !== undefined && requestedVerifyCmd !== pinnedVerifyCmd) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Custom verifyCmd override must match the linked checklist item's verifyCmd.",
          });
        }
      }
      const effectiveVerifyCmd =
        input.verifyCmd ??
        (pinnedVerifyCmd !== undefined && pinnedVerifyCmd.length > 0
          ? TrimmedNonEmptyString.make(pinnedVerifyCmd)
          : undefined);
      const random = yield* SecureRandom.SecureRandom;
      const runId = TrimmedNonEmptyString.make(yield* random.uuidV4());
      const reviewVerification = yield* ReviewVerificationService.ReviewVerificationService;
      return yield* reviewVerification
        .verifyDiff(
          {
            runId,
            cwd: TrimmedNonEmptyString.make(target.cwd),
            threadId: thread.threadId,
            ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
            ...(input.paths !== undefined ? { paths: input.paths } : {}),
            ...(input.scopedOnly !== undefined ? { scopedOnly: input.scopedOnly } : {}),
            ...(effectiveVerifyCmd !== undefined ? { verifyCmd: effectiveVerifyCmd } : {}),
            ...(input.checklistItemId !== undefined
              ? { checklistItemId: input.checklistItemId }
              : {}),
          },
          protocol.options,
        )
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
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "ec_verify");
      const caller = yield* loadCaller();
      const access = yield* assertVerificationAccess(
        caller,
        "ec_verify runs workspace build and test commands and requires a live full-access/default thread or live independentReviewer thread.",
      );
      const target = yield* resolveWorkspaceBoundTarget(input.cwd);
      const protocol = yield* resolveCallerVerificationProtocol({
        callerThreadId: thread.threadId,
        isIndependentReviewer: access.isIndependentReviewer,
        isWorktreeIsolated: target.isWorktreeIsolated,
      });
      const maxBytes = yield* resolveCallerInlineCapBytes();
      const reviewVerification = yield* ReviewVerificationService.ReviewVerificationService;
      return yield* reviewVerification
        .verify(
          {
            mode: input.mode,
            cwd: TrimmedNonEmptyString.make(target.cwd),
            ...(input.files !== undefined ? { files: input.files } : {}),
            ...(input.testName !== undefined ? { testName: input.testName } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(maxBytes !== undefined ? { maxBytes } : {}),
          },
          protocol.options,
        )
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
