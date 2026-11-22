import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import * as ReviewVerificationService from "../../../review/ReviewVerificationService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, loadCaller } from "../../threadAccess.ts";
import { ReviewToolkit } from "./tools.ts";

const normalizePathForComparison = (platform: NodeJS.Platform, value: string) =>
  platform === "win32" ? value.toLowerCase() : value;

const isWithinWorkspaceRoot = (
  pathService: Path.Path,
  platform: NodeJS.Platform,
  root: string,
  candidate: string,
) => {
  const rel = pathService.relative(
    normalizePathForComparison(platform, root),
    normalizePathForComparison(platform, candidate),
  );
  return rel === "" || (!rel.startsWith("..") && !pathService.isAbsolute(rel));
};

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
      const boundRoot = yield* threadWorkspaceRoot(thread.threadId);
      if (boundRoot === undefined || boundRoot.trim().length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "ec_verify_diff requires a thread bound to a workspace.",
        });
      }
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      let resolvedCwd: string = boundRoot;
      if (input.cwd !== undefined) {
        const canonicalRoot = yield* fs
          .realPath(boundRoot)
          .pipe(Effect.orElseSucceed(() => pathService.resolve(boundRoot)));
        const candidatePath = pathService.resolve(boundRoot, input.cwd);
        const canonicalCandidate = yield* fs
          .realPath(candidatePath)
          .pipe(Effect.orElseSucceed(() => candidatePath));
        if (!isWithinWorkspaceRoot(pathService, platform, canonicalRoot, canonicalCandidate)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Requested cwd must be within the calling thread's workspace.",
          });
        }
        resolvedCwd = candidatePath;
      }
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
} satisfies McpToolAccess.Handlers<typeof ReviewToolkit.tools>;

export const layer = McpToolAccess.toLayer(ReviewToolkit, handlers);
