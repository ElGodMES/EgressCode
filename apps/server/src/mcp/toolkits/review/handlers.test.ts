import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  type OrchestrationV2Subagent,
  type OrchestratorMcpTaskRole,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ReviewVerificationError,
  type ReviewVerifyDiffInput,
  type ScopedVerifyInput,
  ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ReviewVerificationService from "../../../review/ReviewVerificationService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { ACP_INLINE_CAP_BYTES, ACP_REGISTRY_INLINE_CAP_BYTES } from "../../acpCallers.ts";
import { taskPrompt } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ReviewHandlers from "./handlers.ts";
import { ReviewToolkit } from "./tools.ts";

const orchestratorThreadId = ThreadId.make("thread:orchestrator");
const coderThreadId = ThreadId.make("thread:coder");
const designerThreadId = ThreadId.make("thread:designer");
const reviewerThreadId = ThreadId.make("thread:reviewer");
const plannerThreadId = ThreadId.make("thread:planner");
const inspectorThreadId = ThreadId.make("thread:inspector");
const deletedWorkerThreadId = ThreadId.make("thread:deleted-worker");
const projectId = ProjectId.make("project-verify");

const delegatedRoles: ReadonlyArray<{
  readonly childThreadId: ThreadId;
  readonly role: OrchestratorMcpTaskRole;
}> = [
  { childThreadId: coderThreadId, role: "implementation" },
  { childThreadId: designerThreadId, role: "design" },
  { childThreadId: reviewerThreadId, role: "review" },
  { childThreadId: plannerThreadId, role: "planner" },
  { childThreadId: inspectorThreadId, role: "inspector" },
];

const shellFor = (threadId: ThreadId) => {
  const base = liveThreadShell(threadId);
  if (threadId === orchestratorThreadId) return { ...base, projectId };
  return {
    ...base,
    projectId,
    lineage: {
      rootThreadId: orchestratorThreadId,
      parentThreadId: orchestratorThreadId,
      relationshipToParent: "subagent" as const,
    },
  };
};

const scopeFor = (
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId = ProviderInstanceId.make("codex"),
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mockSettings = ServerSettings.ServerSettingsService.layerTest({
  providerInstances: {
    [ProviderInstanceId.make("devin")]: {
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Devin",
      enabled: true,
    },
  },
});

const delegatedSubagentRecords = delegatedRoles.map(
  ({ childThreadId, role }, index) =>
    ({
      id: NodeId.make(`task-${index}`),
      threadId: orchestratorThreadId,
      childThreadId,
      origin: "app_owned",
      prompt: taskPrompt({ role, task: "Verify changes." }),
    }) as OrchestrationV2Subagent,
);

const mockThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
  getThreadShell: (threadId) => Effect.succeed(shellFor(threadId)),
  getThreadRecords: (threadId, _fields, filter) =>
    Effect.succeed({
      ...idleThreadProjection(shellFor(threadId)),
      subagents:
        threadId === orchestratorThreadId
          ? delegatedSubagentRecords.filter(
              (task) =>
                task.childThreadId !== null &&
                filter?.subagentChildThreadIds?.includes(task.childThreadId) === true,
            )
          : [],
    }),
  getProjectThreadRecords: (input) =>
    Effect.succeed({
      ...idleThreadProjection(shellFor(input.threadId)),
      subagents: input.threadId === orchestratorThreadId ? delegatedSubagentRecords : [],
    }),
});

const mockProject = Layer.mock(ProjectService.ProjectService)({
  getById: (id) =>
    id === projectId
      ? Effect.succeedSome({
          id: projectId,
          title: "Verify Project",
          workspaceRoot: "/workspace/verify-repo",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-23T00:00:00.000Z",
          updatedAt: "2026-10-23T00:00:00.000Z",
          deletedAt: null,
        })
      : Effect.succeedNone,
});

it.effect.each([
  [orchestratorThreadId, true],
  [coderThreadId, true],
  [designerThreadId, true],
  [reviewerThreadId, true],
  [plannerThreadId, false],
  [inspectorThreadId, false],
] as const)(
  "ec_verify_diff role gate for %s allows=%s and defaults cwd to thread workspaceRoot",
  ([callerThreadId, allowed]) =>
    Effect.gen(function* () {
      const seen: Array<ReviewVerifyDiffInput> = [];
      const layer = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
        mockThreadManagement,
        mockProject,
        mockSettings,
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ReviewVerificationService.ReviewVerificationService)({
          verifyDiff: (input) =>
            Effect.sync(() => {
              seen.push(input);
              return {
                runId: input.runId,
                cwd: input.cwd,
                status: "passed" as const,
                startedAt: "2026-11-22T00:00:00.000Z",
                completedAt: "2026-11-22T00:00:01.000Z",
                checks: [],
                diagnostics: [],
                truncated: false,
              };
            }),
        }),
      );

      const outcome = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", {
            paths: [TrimmedNonEmptyString.make("apps/server/src/ws.ts")],
            scopedOnly: true,
          })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(callerThreadId)),
      );

      if (!allowed) {
        expect(Result.isFailure(outcome)).toBe(true);
        if (Result.isFailure(outcome)) {
          expect(outcome.failure).toMatchObject({ code: "capability_denied" });
        }
        expect(seen).toHaveLength(0);
      } else {
        expect(Result.isSuccess(outcome)).toBe(true);
        if (Result.isSuccess(outcome)) {
          expect(seen).toHaveLength(1);
          expect(seen[0]).toMatchObject({
            cwd: "/workspace/verify-repo",
            threadId: callerThreadId,
            paths: ["apps/server/src/ws.ts"],
            scopedOnly: true,
          });
          expect(outcome.success.result).toMatchObject({
            cwd: "/workspace/verify-repo",
            status: "passed",
          });
        }
      }
    }),
);

it.effect("ec_verify_diff maps ReviewVerificationError into OrchestratorMcpFailure", () =>
  Effect.gen(function* () {
    const layer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      mockThreadManagement,
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({
        verifyDiff: () =>
          Effect.fail(
            new ReviewVerificationError({
              operation: "ReviewVerificationService.verifyDiff",
              detail: "Workspace root is not registered.",
            }),
          ),
      }),
    );

    const outcome = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify_diff", { cwd: TrimmedNonEmptyString.make("/workspace/verify-repo") })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(reviewerThreadId)),
    );

    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toMatchObject({
        code: "orchestration_error",
        message: "Workspace root is not registered.",
      });
    }
  }),
);

it.effect.each([
  [
    "approval-required thread",
    { runtimeMode: "approval-required" as const, interactionMode: "default" as const },
    "capability_denied",
  ],
  [
    "auto-accept-edits thread",
    { runtimeMode: "auto-accept-edits" as const, interactionMode: "default" as const },
    "capability_denied",
  ],
  [
    "plan interactionMode thread",
    { runtimeMode: "full-access" as const, interactionMode: "plan" as const },
    "capability_denied",
  ],
  [
    "settled thread without active run",
    {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      activeRunId: null,
    },
    "parent_not_active",
  ],
] as const)("ec_verify_diff refuses %s", ([_label, shellOverrides, expectedCode]) =>
  Effect.gen(function* () {
    const seen: Array<ReviewVerifyDiffInput> = [];
    const layer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) => Effect.succeed({ ...shellFor(threadId), ...shellOverrides }),
        getThreadRecords: (threadId) =>
          Effect.succeed(idleThreadProjection({ ...shellFor(threadId), ...shellOverrides })),
        getProjectThreadRecords: (input) =>
          Effect.succeed(idleThreadProjection({ ...shellFor(input.threadId), ...shellOverrides })),
      }),
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({
        verifyDiff: (input) =>
          Effect.sync(() => {
            seen.push(input);
            return {
              runId: input.runId,
              cwd: input.cwd,
              status: "passed" as const,
              startedAt: "2026-11-22T00:00:00.000Z",
              completedAt: "2026-11-22T00:00:01.000Z",
              checks: [],
              diagnostics: [],
              truncated: false,
            };
          }),
      }),
    );

    const outcome = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify_diff", {})
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        scopeFor(orchestratorThreadId),
      ),
    );

    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toMatchObject({ code: expectedCode });
    }
    expect(seen).toHaveLength(0);
  }),
);

it.effect("ec_verify_diff enforces thread-bound workspace containment for explicit cwd", () =>
  Effect.gen(function* () {
    const seen: Array<ReviewVerifyDiffInput> = [];
    const layer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      mockThreadManagement,
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({
        verifyDiff: (input) =>
          Effect.sync(() => {
            seen.push(input);
            return {
              runId: input.runId,
              cwd: input.cwd,
              status: "passed" as const,
              startedAt: "2026-11-22T00:00:00.000Z",
              completedAt: "2026-11-22T00:00:01.000Z",
              checks: [],
              diagnostics: [],
              truncated: false,
            };
          }),
      }),
    );

    const run = (cwd: string) =>
      Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", { cwd: TrimmedNonEmptyString.make(cwd) })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(coderThreadId)),
      );

    for (const escaped of ["/untrusted/path", "../other-repo"]) {
      const denied = yield* run(escaped);
      expect(Result.isFailure(denied)).toBe(true);
      if (Result.isFailure(denied)) {
        expect(denied.failure).toMatchObject({ code: "capability_denied" });
      }
    }
    expect(seen).toHaveLength(0);

    const allowed = yield* run("apps/server");
    expect(Result.isSuccess(allowed)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.cwd).toMatch(/verify-repo[\\/]apps[\\/]server$/);
  }),
);

it.effect.each([
  [orchestratorThreadId, true],
  [coderThreadId, true],
  [designerThreadId, true],
  [reviewerThreadId, true],
  [plannerThreadId, false],
  [inspectorThreadId, false],
] as const)(
  "ec_verify role gate for %s allows=%s and defaults cwd to thread workspaceRoot",
  ([callerThreadId, allowed]) =>
    Effect.gen(function* () {
      const seen: Array<ScopedVerifyInput> = [];
      const layer = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
        mockThreadManagement,
        mockProject,
        mockSettings,
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ReviewVerificationService.ReviewVerificationService)({
          verify: (input) =>
            Effect.sync(() => {
              seen.push(input);
              return {
                passed: true,
                exitCode: 0,
                durationMs: 12,
                command: "vp test run apps/server/src/ws.test.ts",
                counts: { total: 1, passed: 1, failed: 0, skipped: 0, errors: 0, warnings: 0 },
                failures: [],
                truncated: false,
              };
            }),
        }),
      );

      const outcome = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify", {
            mode: "test",
            files: [TrimmedNonEmptyString.make("apps/server/src/ws.test.ts")],
            testName: TrimmedNonEmptyString.make("handles ping"),
          })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(callerThreadId)),
      );

      if (!allowed) {
        expect(Result.isFailure(outcome)).toBe(true);
        if (Result.isFailure(outcome)) {
          expect(outcome.failure).toMatchObject({ code: "capability_denied" });
        }
        expect(seen).toHaveLength(0);
      } else {
        expect(Result.isSuccess(outcome)).toBe(true);
        if (Result.isSuccess(outcome)) {
          expect(seen).toHaveLength(1);
          expect(seen[0]).toMatchObject({
            mode: "test",
            cwd: "/workspace/verify-repo",
            files: ["apps/server/src/ws.test.ts"],
            testName: "handles ping",
          });
          expect(seen[0]?.maxBytes).toBeUndefined();
          expect(outcome.success.result).toMatchObject({ passed: true, exitCode: 0 });
        }
      }
    }),
);

it.effect("ec_verify applies ACP_INLINE_CAP_BYTES for ACP callers and maps errors", () =>
  Effect.gen(function* () {
    const seen: Array<ScopedVerifyInput> = [];

    const runWith = (
      providerInstanceId: ProviderInstanceId,
      params: { readonly mode: "lint"; readonly cursor?: typeof TrimmedNonEmptyString.Type },
    ) => {
      const layer = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.succeed({ ...shellFor(threadId), providerInstanceId }),
          getThreadRecords: (threadId, _fields, filter) =>
            Effect.succeed({
              ...idleThreadProjection({ ...shellFor(threadId), providerInstanceId }),
              subagents:
                threadId === orchestratorThreadId
                  ? delegatedSubagentRecords.filter(
                      (task) =>
                        task.childThreadId !== null &&
                        filter?.subagentChildThreadIds?.includes(task.childThreadId) === true,
                    )
                  : [],
            }),
          getProjectThreadRecords: (input) =>
            Effect.succeed({
              ...idleThreadProjection({ ...shellFor(input.threadId), providerInstanceId }),
              subagents: input.threadId === orchestratorThreadId ? delegatedSubagentRecords : [],
            }),
        }),
        mockProject,
        mockSettings,
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ReviewVerificationService.ReviewVerificationService)({
          verify: (input) =>
            input.cursor === "bad"
              ? Effect.fail(
                  new ReviewVerificationError({
                    operation: "ReviewVerificationService.verify.invalidInput",
                    detail: 'Invalid pagination cursor "bad".',
                  }),
                )
              : Effect.sync(() => {
                  seen.push(input);
                  return {
                    passed: true,
                    exitCode: 0,
                    durationMs: 5,
                    command: "vp lint --format json",
                    counts: { total: 0, passed: 0, failed: 0, skipped: 0, errors: 0, warnings: 0 },
                    failures: [],
                    truncated: false,
                  };
                }),
        }),
      );
      return Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify", params)
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(coderThreadId, providerInstanceId),
        ),
      );
    };

    const acpDirect = yield* runWith(ProviderInstanceId.make("antigravity"), { mode: "lint" });
    const acpConfigured = yield* runWith(ProviderInstanceId.make("devin"), { mode: "lint" });
    const invalid = yield* runWith(ProviderInstanceId.make("codex"), {
      mode: "lint",
      cursor: TrimmedNonEmptyString.make("bad"),
    });

    expect(Result.isSuccess(acpDirect)).toBe(true);
    expect(Result.isSuccess(acpConfigured)).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.maxBytes).toBe(ACP_INLINE_CAP_BYTES);
    expect(seen[1]?.maxBytes).toBe(ACP_REGISTRY_INLINE_CAP_BYTES);
    expect(Result.isFailure(invalid)).toBe(true);
    if (Result.isFailure(invalid)) {
      expect(invalid.failure).toMatchObject({
        code: "invalid_request",
        message: 'Invalid pagination cursor "bad".',
      });
    }
  }),
);

it.effect("ec_verify enforces full-access mode and workspace cwd containment", () =>
  Effect.gen(function* () {
    const seen: Array<ScopedVerifyInput> = [];
    const baseLayer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      mockThreadManagement,
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({
        verify: (input) =>
          Effect.sync(() => {
            seen.push(input);
            return {
              passed: true,
              exitCode: 0,
              durationMs: 1,
              command: "vp run typecheck",
              counts: { total: 0, passed: 0, failed: 0, skipped: 0, errors: 0, warnings: 0 },
              failures: [],
              truncated: false,
            };
          }),
      }),
    );

    const escaped = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify", {
          mode: "typecheck",
          cwd: TrimmedNonEmptyString.make("../outside"),
        })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(baseLayer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(coderThreadId)),
    );
    expect(Result.isFailure(escaped)).toBe(true);
    if (Result.isFailure(escaped)) {
      expect(escaped.failure).toMatchObject({ code: "capability_denied" });
    }

    const planLayer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed({ ...shellFor(threadId), interactionMode: "plan" as const }),
        getThreadRecords: (threadId) =>
          Effect.succeed(
            idleThreadProjection({ ...shellFor(threadId), interactionMode: "plan" as const }),
          ),
        getProjectThreadRecords: (input) =>
          Effect.succeed(
            idleThreadProjection({
              ...shellFor(input.threadId),
              interactionMode: "plan" as const,
            }),
          ),
      }),
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({}),
    );
    const planDenied = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify", { mode: "typecheck" })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(planLayer),
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        scopeFor(orchestratorThreadId),
      ),
    );
    expect(Result.isFailure(planDenied)).toBe(true);
    if (Result.isFailure(planDenied)) {
      expect(planDenied.failure).toMatchObject({ code: "capability_denied" });
    }
    expect(seen).toHaveLength(0);
  }),
);

it.effect("ec_verify and ec_verify_diff admit delegated worktree cwds only", () =>
  Effect.gen(function* () {
    const worktreeCwd = "/workspace/verify-worktree-coder";
    const deletedCwd = "/workspace/verify-worktree-deleted";
    const worktreeShellFor = (threadId: ThreadId) => {
      const base = shellFor(threadId);
      if (threadId === coderThreadId) return { ...base, worktreePath: worktreeCwd };
      if (threadId === deletedWorkerThreadId) {
        return {
          ...base,
          worktreePath: deletedCwd,
          deletedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        };
      }
      return base;
    };
    const worktreeSubagents: ReadonlyArray<OrchestrationV2Subagent> = [
      ...delegatedSubagentRecords,
      {
        id: NodeId.make("task-deleted"),
        threadId: orchestratorThreadId,
        childThreadId: deletedWorkerThreadId,
        origin: "app_owned",
        prompt: taskPrompt({ role: "implementation", task: "Verify changes." }),
      } as OrchestrationV2Subagent,
    ];

    const seenDiffs: Array<ReviewVerifyDiffInput> = [];
    const seenVerifies: Array<ScopedVerifyInput> = [];
    const layer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) => Effect.succeed(worktreeShellFor(threadId)),
        getThreadRecords: (threadId, _fields, filter) =>
          Effect.succeed({
            ...idleThreadProjection(worktreeShellFor(threadId)),
            subagents:
              threadId === orchestratorThreadId
                ? worktreeSubagents.filter(
                    (task) =>
                      task.childThreadId !== null &&
                      filter?.subagentChildThreadIds?.includes(task.childThreadId) === true,
                  )
                : [],
          }),
        getProjectThreadRecords: (input) =>
          Effect.succeed({
            ...idleThreadProjection(worktreeShellFor(input.threadId)),
            subagents: input.threadId === orchestratorThreadId ? worktreeSubagents : [],
          }),
      }),
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({
        verifyDiff: (input) =>
          Effect.sync(() => {
            seenDiffs.push(input);
            return {
              runId: input.runId,
              cwd: input.cwd,
              status: "passed" as const,
              startedAt: "2026-11-22T00:00:00.000Z",
              completedAt: "2026-11-22T00:00:01.000Z",
              checks: [],
              diagnostics: [],
              truncated: false,
            };
          }),
        verify: (input) =>
          Effect.sync(() => {
            seenVerifies.push(input);
            return {
              passed: true,
              exitCode: 0,
              durationMs: 1,
              command: "vp test run file.test.ts",
              counts: { total: 1, passed: 1, failed: 0, skipped: 0, errors: 0, warnings: 0 },
              failures: [],
              truncated: false,
            };
          }),
      }),
    );

    const runDiff = (cwd: string) =>
      Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", { cwd: TrimmedNonEmptyString.make(cwd) })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(reviewerThreadId),
        ),
      );

    // A reviewer reaches the coder's delegated worktree, but not deleted
    // worktrees or unrelated paths.
    const allowed = yield* runDiff(worktreeCwd);
    expect(Result.isSuccess(allowed)).toBe(true);
    expect(seenDiffs).toHaveLength(1);
    expect(seenDiffs[0]?.cwd).toMatch(/verify-worktree-coder$/);

    for (const deniedCwd of [deletedCwd, "/untrusted/path"]) {
      const denied = yield* runDiff(deniedCwd);
      expect(Result.isFailure(denied)).toBe(true);
      if (Result.isFailure(denied)) {
        expect(denied.failure).toMatchObject({ code: "capability_denied" });
      }
    }
    expect(seenDiffs).toHaveLength(1);

    const verified = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify", {
          mode: "test",
          cwd: TrimmedNonEmptyString.make(worktreeCwd),
        })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(reviewerThreadId)),
    );
    expect(Result.isSuccess(verified)).toBe(true);
    expect(seenVerifies).toHaveLength(1);
    expect(seenVerifies[0]?.cwd).toMatch(/verify-worktree-coder$/);

    const coderMainCheckoutDenied = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify", {
          mode: "test",
          cwd: TrimmedNonEmptyString.make("/workspace/verify-repo"),
        })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(coderThreadId)),
    );
    expect(Result.isFailure(coderMainCheckoutDenied)).toBe(true);
    if (Result.isFailure(coderMainCheckoutDenied)) {
      expect(coderMainCheckoutDenied.failure).toMatchObject({ code: "capability_denied" });
    }
    expect(seenVerifies).toHaveLength(1);
  }),
);
