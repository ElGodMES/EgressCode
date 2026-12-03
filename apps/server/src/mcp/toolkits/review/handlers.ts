import {
  FullGitCommitOid,
  OrchestratorMcpFailure,
  type ReviewVerificationError,
  type ReviewVerifyDiffResult,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../../config.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { candidatePolicyHash } from "../../../review/candidateReceiptStore.ts";
import * as ReviewVerificationService from "../../../review/ReviewVerificationService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { resolveThreadSimRun } from "../../../simMemory/simRunOutcomeHelpers.ts";
import {
  findTeamDelegatedTaskContextByChildThread,
  readChecklistSourceDirectory,
  readTeamChecklist,
  resolveTeamThreadId,
  teamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import {
  ACP_REGISTRY_INLINE_CAP_BYTES,
  acpCallerInlineCapBytes,
  callerInlineCapBytes,
} from "../../acpCallers.ts";
import { isIndependentReviewerRole } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertVerificationAccess, loadCaller, type Caller } from "../../threadAccess.ts";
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
  readonly caller: Caller;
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

  const verifiedRun = isIndependentReviewer
    ? undefined
    : yield* resolveThreadSimRun(
        params.caller.threads,
        params.callerThreadId,
        params.caller.caller?.activeRunId,
      );
  const options: ReviewVerificationService.VerificationProtocolOptions = {
    ...(verifiedRun !== undefined ? { verifiedRun } : {}),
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

const candidateBindingDenied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "Candidate mode requires the original team checklist item, pinned base, command, and source root. Only the team lead can select a new candidate.",
  });

const candidateFailure = (error: ReviewVerificationError) =>
  new OrchestratorMcpFailure({
    code:
      error.operation === "CandidateVerification.denied"
        ? "capability_denied"
        : "orchestration_error",
    message: error.detail,
  });

const decodeFullGitCommitOid = Schema.decodeUnknownOption(FullGitCommitOid);

const resolveCandidateBinding = Effect.fn("ReviewHandlers.resolveCandidateBinding")(function* (
  caller: Caller,
  checklistItemId: ReviewVerificationService.CandidateBinding["checklistItemId"] | undefined,
  requestedCwd?: string,
) {
  const shell = caller.caller;
  if (shell === undefined || checklistItemId === undefined) return yield* candidateBindingDenied();
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (Option.isNone(config)) return yield* candidateBindingDenied();

  const teamThreadId = yield* resolveTeamThreadId(shell.id, { strict: true });
  if (teamThreadId === null) return yield* candidateBindingDenied();
  const teamScope = yield* teamScratchpadScope(teamThreadId).pipe(
    Effect.provideService(ServerConfig.ServerConfig, config.value),
  );
  const isDelegated =
    shell.lineage.relationshipToParent === "subagent" || shell.delegatedFrom != null;
  if (isDelegated) {
    if (teamThreadId === shell.id) return yield* candidateBindingDenied();
    const task = yield* findTeamDelegatedTaskContextByChildThread(teamScope, shell.id);
    if (
      task === undefined ||
      task.checklistItemId !== checklistItemId ||
      task.registrationState === "intent" ||
      !isIndependentReviewerRole(task.ownerRole)
    ) {
      return yield* candidateBindingDenied();
    }
  }

  const checklist = yield* readTeamChecklist(teamScope, {
    strict: true,
    candidateItemId: checklistItemId,
  });
  const item = checklist.items.find(({ id }) => id === checklistItemId);
  const pinnedSource = checklist.candidateSource;
  const base = decodeFullGitCommitOid(item?.baseSha);
  const path = yield* Path.Path;
  if (
    item?.root === undefined ||
    !path.isAbsolute(item.root) ||
    pinnedSource === undefined ||
    pinnedSource.itemRoot !== item.root ||
    item.verifyCmd === undefined ||
    item.verifyCmd.trim().length === 0 ||
    Option.isNone(base)
  ) {
    return yield* candidateBindingDenied();
  }

  const roots = yield* resolveWorkspaceRootsContext();
  const configuredRoot = yield* resolvePathWithinAllowedRoots(roots, item.root);
  if (configuredRoot === undefined || !roots.allowedRoots.includes(configuredRoot)) {
    return yield* candidateBindingDenied();
  }
  if (requestedCwd !== undefined) {
    const cwd = yield* resolvePathWithinAllowedRoots(roots, requestedCwd);
    if (cwd !== configuredRoot) return yield* candidateBindingDenied();
  }

  const source = yield* readChecklistSourceDirectory(configuredRoot);
  if (
    source === undefined ||
    source.root !== roots.realPathByAllowedRoot.get(configuredRoot) ||
    source.root !== pinnedSource.root ||
    source.directoryId !== pinnedSource.directoryId
  ) {
    return yield* candidateBindingDenied();
  }

  const policyHash = candidatePolicyHash({
    teamThreadId,
    checklistItemId,
    configuredRoot: item.root,
    root: pinnedSource.root,
    sourceDirectoryId: pinnedSource.directoryId,
    baseCommit: base.value,
    command: item.verifyCmd,
    text: item.text,
    acceptanceCriteria: item.acceptanceCriteria,
    files: item.files,
  });
  return {
    teamScope,
    checklistItemId,
    callerThreadId: shell.id,
    authority: isDelegated ? "replay" : "select-and-replay",
    root: pinnedSource.root,
    sourceDirectoryId: pinnedSource.directoryId,
    baseCommit: base.value,
    command: item.verifyCmd,
    policyHash,
  } satisfies ReviewVerificationService.CandidateBinding;
});

const resolveCallerProvider = Effect.fn("ReviewHandlers.resolveCallerInlineCapBytes")(function* () {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const providerInstanceId = invocation.thread?.providerInstanceId;
  if (providerInstanceId === undefined) return { providerInstanceId };
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const providers = Option.isSome(registry) ? yield* registry.value.getProviders : undefined;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined));
  return { providerInstanceId, providers, providerInstances: settings?.providerInstances };
});

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

const fitVerifyDiffResult = Effect.fn("ReviewHandlers.fitVerifyDiffResult")(function* (
  result: ReviewVerifyDiffResult,
  capBytes: number,
) {
  if (jsonBytes(result) <= capBytes) return result;

  const checks = result.checks.map(({ logTail: _, ...summary }) => summary);
  const diagnostics: Array<ReviewVerifyDiffResult["diagnostics"][number]> = [];
  const minimum = { ...result, checks, diagnostics, truncated: true };
  let remaining = capBytes - jsonBytes(minimum);
  if (remaining < 0) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Required verification metadata exceeds the inline response limit.",
    });
  }

  const summaryBytes = jsonBytes(checks);
  const logBytes = jsonBytes(result.checks) - summaryBytes;
  // Reserve up to half the optional space for logs. Each additional diagnostic needs a JSON comma.
  const reservedForLogs = Math.min(logBytes, Math.floor(remaining / 2));
  for (const diagnostic of result.diagnostics) {
    const bytes = jsonBytes(diagnostic) + Number(diagnostics.length > 0);
    if (bytes <= remaining - reservedForLogs) {
      diagnostics.push(diagnostic);
      remaining -= bytes;
    }
  }
  if (logBytes <= remaining) return { ...minimum, checks: result.checks };

  // Fit a suffix of each log on code-point boundaries, measuring its escaped form on the wire.
  const tails = result.checks.map((check) => Array.from(check.logTail ?? ""));
  let best: ReviewVerifyDiffResult["checks"] = checks;
  let low = 1;
  let high = capBytes;
  while (low <= high) {
    const length = Math.floor((low + high) / 2);
    const candidate = result.checks.map((check, index) =>
      check.logTail === undefined
        ? check
        : { ...check, logTail: tails[index]!.slice(-length).join("") },
    );
    if (jsonBytes(candidate) <= summaryBytes + remaining) {
      best = candidate;
      low = length + 1;
    } else {
      high = length - 1;
    }
  }
  return { ...minimum, checks: best };
});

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
      if (input.candidate !== undefined) {
        if (
          input.baseRef !== undefined ||
          input.paths !== undefined ||
          input.scopedOnly !== undefined ||
          input.verifyCmd !== undefined
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Candidate mode does not accept baseRef, paths, scopedOnly, or verifyCmd.",
          });
        }
        const binding = yield* resolveCandidateBinding(caller, input.checklistItemId, input.cwd);
        if ("commit" in input.candidate && !access.hasFullAccess) {
          return yield* candidateBindingDenied();
        }
        const random = yield* SecureRandom.SecureRandom;
        const candidateVerification = yield* ReviewVerificationService.ReviewVerificationService;
        return yield* candidateVerification
          .verifyDiff(
            {
              runId: TrimmedNonEmptyString.make(yield* random.uuidV4()),
              cwd: TrimmedNonEmptyString.make(binding.root),
              threadId: thread.threadId,
              checklistItemId: binding.checklistItemId,
              candidate: input.candidate,
            },
            { candidateBinding: binding },
          )
          .pipe(Effect.mapError(candidateFailure));
      }

      const target = yield* resolveWorkspaceBoundTarget(input.cwd);
      const protocol = yield* resolveCallerVerificationProtocol({
        callerThreadId: thread.threadId,
        caller,
        isIndependentReviewer: access.isIndependentReviewer,
        isWorktreeIsolated: target.isWorktreeIsolated,
        ...(input.checklistItemId !== undefined
          ? { explicitChecklistItemId: input.checklistItemId }
          : {}),
      });
      const pinnedVerifyCmd = protocol.linkedChecklistItem?.verifyCmd?.trim() || undefined;
      if (
        input.verifyCmd !== undefined &&
        !protocol.isIndependentReviewer &&
        pinnedVerifyCmd !== undefined &&
        input.verifyCmd.trim() !== pinnedVerifyCmd
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Custom verifyCmd override must match the linked checklist item's verifyCmd.",
        });
      }
      const effectiveVerifyCmd =
        input.verifyCmd ??
        (pinnedVerifyCmd !== undefined ? TrimmedNonEmptyString.make(pinnedVerifyCmd) : undefined);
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
    }).pipe(
      Effect.flatMap((result) =>
        resolveCallerProvider().pipe(
          Effect.flatMap((provider) => fitVerifyDiffResult(result, callerInlineCapBytes(provider))),
        ),
      ),
      Effect.catch((failure) => {
        const bytes = jsonBytes(failure);
        if (bytes <= ACP_REGISTRY_INLINE_CAP_BYTES) return Effect.fail(failure);
        return Effect.gen(function* () {
          const provider = yield* resolveCallerProvider();
          if (bytes <= callerInlineCapBytes(provider)) return yield* failure;
          return yield* new OrchestratorMcpFailure({
            code: failure.code,
            message: "Verification failed. Error details exceed the inline response limit.",
          });
        });
      }),
    ),
  ),
  ec_candidate_evidence: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* McpInvocationContext.requireThreadScope(scope, "ec_candidate_evidence");
      const caller = yield* loadCaller();
      yield* assertVerificationAccess(
        caller,
        "Candidate evidence requires a live authorized team thread.",
      );
      const binding = yield* resolveCandidateBinding(caller, input.checklistItemId);
      const candidateVerification = yield* ReviewVerificationService.ReviewVerificationService;
      return yield* candidateVerification
        .readCandidateEvidence(input, binding)
        .pipe(Effect.mapError(candidateFailure));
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
        caller,
        isIndependentReviewer: access.isIndependentReviewer,
        isWorktreeIsolated: target.isWorktreeIsolated,
      });
      const maxBytes = acpCallerInlineCapBytes(yield* resolveCallerProvider());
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
