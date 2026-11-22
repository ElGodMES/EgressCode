import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  type OrchestrationV2Subagent,
  type OrchestratorMcpTaskRole,
  ProjectId,
  ProviderInstanceId,
  ReviewVerificationError,
  type ReviewVerifyDiffInput,
  ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ReviewVerificationService from "../../../review/ReviewVerificationService.ts";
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

const scopeFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mockThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
  getThreadShell: (threadId) => Effect.succeed(shellFor(threadId)),
  getThreadRecords: (threadId, _fields, filter) =>
    Effect.succeed({
      ...idleThreadProjection(shellFor(threadId)),
      subagents:
        threadId === orchestratorThreadId
          ? delegatedRoles.flatMap(({ childThreadId, role }, index) =>
              filter?.subagentChildThreadIds?.includes(childThreadId)
                ? [
                    {
                      id: NodeId.make(`task-${index}`),
                      threadId: orchestratorThreadId,
                      childThreadId,
                      origin: "app_owned",
                      prompt: taskPrompt({ role, task: "Verify changes." }),
                    } as OrchestrationV2Subagent,
                  ]
                : [],
            )
          : [],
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
      }),
      mockProject,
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
