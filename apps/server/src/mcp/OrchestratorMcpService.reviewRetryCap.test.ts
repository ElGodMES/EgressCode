import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CompletionReceiptSummary,
  EnvironmentId,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";

import * as ServerConfig from "../config.ts";
import {
  mutateTeamChecklist,
  readTeamChecklist,
  readTeamDelegatedTaskContext,
  recordChecklistVerificationAttempt,
  recordTeamDelegatedTaskContext,
  recordTeamCompletionReceipt,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import type { Project } from "@egresscode/contracts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ScratchpadHandlers from "./toolkits/scratchpad/handlers.ts";
import { ScratchpadToolkit } from "./toolkits/scratchpad/tools.ts";

const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

const environmentId = EnvironmentId.make("environment:review-retry-cap");
const projectId = ProjectId.make("project:review-retry-cap");
const parentThreadId = ThreadId.make("thread:review-retry-cap-parent");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");
const baseTime = DateTime.makeUnsafe("2026-10-15T12:00:00.000Z");
const decodeCompletionReceipt = Schema.decodeSync(CompletionReceiptSummary);

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "provider-session:review-retry-cap",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:review-retry-cap",
    providerInstanceId: codexInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

function providerSnapshot(input: {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: codexDriver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-15T12:00:00.000Z",
    models: [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["approval-required", "auto", "full-access"],
  };
}

interface ChildMockState {
  status: "running" | "completed" | "failed" | "interrupted" | "cancelled";
  errorMessage?: string;
}

function makeHarness(options?: {
  readonly onDispatch?: (
    command: Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }>,
    attemptIndex: number,
  ) => Effect.Effect<void, { readonly _tag: string; readonly message: string }>;
}) {
  let activeParentRunId = RunId.make("run:parent-1");
  let activeParentRunOrdinal = 1;
  let parentActive = true;
  let dispatchCount = 0;
  const acceptedCommandIds = new Set<string>();
  const subagents: Array<OrchestrationV2Subagent> = [];
  const children = new Map<ThreadId, ChildMockState>();

  const makeChildProjection = (
    childThreadId: ThreadId,
    state: ChildMockState,
  ): OrchestrationV2ThreadProjection => {
    const childRunId = RunId.make(`run:child-${childThreadId}`);
    const turnItems: Array<OrchestrationV2TurnItem> =
      state.errorMessage !== undefined
        ? [
            {
              id: TurnItemId.make(`item:err-${childThreadId}`),
              runId: childRunId,
              providerTurnId: null,
              type: "error",
              status: "failed",
              failure: {
                class: "provider_error",
                message: state.errorMessage,
                retryable: false,
              },
              createdAt: baseTime,
              updatedAt: baseTime,
            } as unknown as OrchestrationV2TurnItem,
          ]
        : [];
    return {
      thread: {
        id: childThreadId,
        projectId,
        title: "Delegated child",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        lineage: {
          parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: parentThreadId,
        },
        archivedAt: null,
        deletedAt: null,
        providerInstanceId: codexInstanceId,
        createdAt: baseTime,
        updatedAt: baseTime,
      },
      runs: [
        {
          id: childRunId,
          ordinal: 1,
          status: state.status,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          providerInstanceId: codexInstanceId,
          requestedAt: baseTime,
          startedAt: baseTime,
          completedAt: state.status === "running" ? null : baseTime,
        },
      ],
      messages: [],
      turnItems,
      contextTransfers: [],
      subagents: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      nodes: [],
    } as unknown as OrchestrationV2ThreadProjection;
  };

  const makeParentProjection = (): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        title: "Orchestrator",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: parentThreadId,
        },
        archivedAt: null,
        deletedAt: null,
        providerInstanceId: codexInstanceId,
        createdAt: baseTime,
        updatedAt: baseTime,
      },
      runs: parentActive
        ? [
            {
              id: activeParentRunId,
              ordinal: activeParentRunOrdinal,
              status: "running",
              rootNodeId: NodeId.make(`node:root-${activeParentRunId}`),
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              providerInstanceId: codexInstanceId,
              requestedAt: baseTime,
              startedAt: baseTime,
              completedAt: null,
            },
          ]
        : [],
      subagents: [...subagents],
      messages: [],
      turnItems: [],
      contextTransfers: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      nodes: [],
    }) as unknown as OrchestrationV2ThreadProjection;

  const dependencies = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      hasReceipt: (commandId) => Effect.sync(() => acceptedCommandIds.has(commandId)),
      assertProviderInstanceEnabled: () => Effect.void,
      isProviderInstanceEnabledForProject: () => Effect.succeed(true),
      delegatedTaskResultPending: () => Effect.succeed(false),
      getThreadRecords: (threadId) =>
        Effect.sync(() => {
          if (threadId === parentThreadId) {
            return makeParentProjection();
          }
          const state = children.get(threadId) ?? { status: "running" };
          return makeChildProjection(threadId, state);
        }),
      getProjectThreadRecords: ({ threadId }) =>
        Effect.sync(() =>
          threadId === parentThreadId
            ? makeParentProjection()
            : makeChildProjection(threadId, children.get(threadId) ?? { status: "running" }),
        ),
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type !== "delegated_task.request") {
            return { sequence: subagents.length, storedEvents: [] } as never;
          }
          const req = command;
          const existing = subagents.find(
            (candidate) => candidate.id === NodeId.make(`node:task-${req.commandId}`),
          );
          if (existing !== undefined) {
            return {
              sequence: subagents.length,
              storedEvents: [{ event: { type: "subagent.updated", payload: existing } }],
            } as never;
          }
          const attemptNumber = dispatchCount + 1;
          if (options?.onDispatch !== undefined) {
            yield* options
              .onDispatch(req, attemptNumber)
              .pipe(Effect.mapError((error) => error as never));
          }
          dispatchCount += 1;
          acceptedCommandIds.add(req.commandId);
          const taskId = NodeId.make(`node:task-${req.commandId}`);
          const childThreadId = ThreadId.make(`thread:child-${dispatchCount}`);
          const timestamp = DateTime.makeUnsafe(
            DateTime.toEpochMillis(baseTime) + dispatchCount * 1_000,
          );
          const subagent: OrchestrationV2Subagent = {
            id: taskId,
            threadId: parentThreadId,
            runId: req.parentRunId,
            parentNodeId: req.parentNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver: codexDriver,
            providerInstanceId: req.modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: req.task,
            title: req.title ?? null,
            model: req.modelSelection.model,
            modelSelection: req.modelSelection,
            ...(req.resumedFromTaskId === undefined
              ? {}
              : { resumedFromTaskId: req.resumedFromTaskId }),
            status: "running",
            result: null,
            startedAt: timestamp,
            completedAt: null,
            updatedAt: timestamp,
          };
          subagents.push(subagent);
          children.set(childThreadId, { status: "running" });
          return {
            sequence: dispatchCount,
            storedEvents: [{ event: { type: "subagent.updated", payload: subagent } }],
          } as never;
        }),
    }),
    ServerSettings.layerTest(),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        providerSnapshot({ instanceId: codexInstanceId, model: "gpt-5.4" }),
      ]),
      refreshInstance: () =>
        Effect.succeed([providerSnapshot({ instanceId: codexInstanceId, model: "gpt-5.4" })]),
    }),
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed([codexInstanceId]),
        get: (instanceId) =>
          instanceId === codexInstanceId
            ? Effect.succeed({
                instanceId,
              } as never)
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    ),
    Layer.mock(ProjectService.ProjectService)({
      getById: () => Effect.succeedNone,
    }),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  );

  return {
    layer: layerOrchestratorService.pipe(Layer.provide(dependencies)),
    getDispatchCount: () => dispatchCount,
    setParentActive: (active: boolean) => {
      parentActive = active;
    },
    advanceParentTurn: (nextRunId: string) => {
      activeParentRunOrdinal += 1;
      activeParentRunId = RunId.make(nextRunId);
      parentActive = true;
    },
    settleTask: (
      taskId: NodeId,
      update: {
        readonly status: "completed" | "failed" | "interrupted" | "cancelled";
        readonly result?: string | null;
        readonly childErrorMessage?: string;
        readonly leaveSubagentRunning?: boolean;
        readonly cancelledRunId?: RunId;
      },
    ) => {
      const index = subagents.findIndex((candidate) => candidate.id === taskId);
      assert.isAtLeast(index, 0);
      const current = subagents[index]!;
      const completedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(current.updatedAt) + 500);
      if (current.childThreadId !== null) {
        children.set(current.childThreadId, {
          status: update.status,
          ...(update.childErrorMessage === undefined
            ? {}
            : { errorMessage: update.childErrorMessage }),
        });
      }
      subagents[index] = {
        ...current,
        status: update.leaveSubagentRunning === true ? "running" : update.status,
        result: update.result === undefined ? null : update.result,
        ...(update.cancelledRunId === undefined ? {} : { cancelledRunId: update.cancelledRunId }),
        completedAt: update.leaveSubagentRunning === true ? null : completedAt,
        updatedAt: completedAt,
      };
    },
  };
}

describe("OrchestratorMcpService review delegation retry cap", () => {
  it.effect(
    "permits 2 consecutive failed review delegations and fails fast on the 3rd with verbatim prior failure details",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          const first = yield* service.delegateTask(scope, {
            role: "review",
            title: "Reviewer pass 1",
            task: "Audit slice 3 changes.",
            mode: "async",
            clientRequestId: "rev-1",
          });
          harness.settleTask(first.taskId, {
            status: "failed",
            result: "Provider timeout: Codex session closed with ECONNRESET",
          });

          const second = yield* service.delegateTask(scope, {
            role: "review",
            title: "Reviewer pass 2",
            task: "Retry audit of slice 3 changes.",
            mode: "async",
            clientRequestId: "rev-2",
          });
          // Simulate child-run failure whose verbatim error lives on the child's error turnItem.
          harness.settleTask(second.taskId, {
            status: "failed",
            result: null,
            leaveSubagentRunning: true,
            childErrorMessage: "Fatal MCP transport error: broken pipe on stderr",
          });

          assert.equal(harness.getDispatchCount(), 2);

          const thirdExit = yield* service
            .delegateTask(scope, {
              role: "review",
              title: "Reviewer pass 3",
              task: "Third review attempt.",
              mode: "async",
              clientRequestId: "rev-3",
            })
            .pipe(Effect.flip);

          assert.equal(harness.getDispatchCount(), 2);
          assert.equal(thirdExit._tag, "OrchestratorMcpFailure");
          assert.equal(thirdExit.code, "invalid_request");
          assert.include(thirdExit.message, "2");
          assert.match(thirdExit.message, /stop retrying/i);
          assert.match(thirdExit.message, /escalate to the user/i);
          assert.include(
            thirdExit.message,
            "Provider timeout: Codex session closed with ECONNRESET",
          );
          assert.include(thirdExit.message, "Fatal MCP transport error: broken pipe on stderr");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "blocks a 3rd attempt via resumeFromTaskId targeting a failed review task even without role or review header",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          const first = yield* service.delegateTask(scope, {
            task: "Team Reviewer. Inspect the diff for regressions.",
            title: "Reviewer pass 1",
            mode: "async",
            clientRequestId: "resume-rev-1",
          });
          harness.settleTask(first.taskId, {
            status: "failed",
            result: "Review run 1 crashed: OOM killed",
          });

          const second = yield* service.delegateTask(scope, {
            resumeFromTaskId: first.taskId,
            task: "Continue where you left off.",
            mode: "async",
            clientRequestId: "resume-rev-2",
          });
          harness.settleTask(second.taskId, {
            status: "interrupted",
            result: "Review run 2 interrupted: upstream stream dropped",
          });

          assert.equal(harness.getDispatchCount(), 2);

          const thirdExit = yield* service
            .delegateTask(scope, {
              resumeFromTaskId: second.taskId,
              task: "Continue one more time.",
              mode: "async",
              clientRequestId: "resume-rev-3",
            })
            .pipe(Effect.flip);

          assert.equal(harness.getDispatchCount(), 2);
          assert.equal(thirdExit._tag, "OrchestratorMcpFailure");
          assert.equal(thirdExit.code, "invalid_request");
          assert.include(thirdExit.message, "Review run 1 crashed: OOM killed");
          assert.include(thirdExit.message, "Review run 2 interrupted: upstream stream dropped");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "resets consecutive count after a completed review and does not count explicit task_cancel as failure",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          const first = yield* service.delegateTask(scope, {
            role: "review",
            task: "Review pass 1.",
            mode: "async",
            clientRequestId: "reset-1",
          });
          harness.settleTask(first.taskId, {
            status: "failed",
            result: "Transient error 1",
          });

          const second = yield* service.delegateTask(scope, {
            role: "review",
            task: "Review pass 2.",
            mode: "async",
            clientRequestId: "reset-2",
          });
          harness.settleTask(second.taskId, {
            status: "completed",
            result: "LGTM",
          });

          const third = yield* service.delegateTask(scope, {
            role: "review",
            task: "Review pass 3.",
            mode: "async",
            clientRequestId: "reset-3",
          });
          harness.settleTask(third.taskId, {
            status: "failed",
            result: "Transient error 2",
          });

          const cancelled = yield* service.delegateTask(scope, {
            role: "review",
            task: "Review pass 4 (cancelled).",
            mode: "async",
            clientRequestId: "reset-4",
          });
          harness.settleTask(cancelled.taskId, {
            status: "cancelled",
            cancelledRunId: RunId.make("run:child-cancelled"),
          });

          // Streak is still 1 (third failed; cancelled does not increment), so 5th review succeeds.
          const fifth = yield* service.delegateTask(scope, {
            role: "review",
            task: "Review pass 5.",
            mode: "async",
            clientRequestId: "reset-5",
          });
          assert.isString(fifth.taskId);
          assert.equal(harness.getDispatchCount(), 5);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "does not treat unanchored prose mentioning Reviewer as a review delegation and resets counter on a new user turn",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          const first = yield* service.delegateTask(scope, {
            task: "[Audit] Check slice 3.",
            mode: "async",
            clientRequestId: "turn-rev-1",
          });
          harness.settleTask(first.taskId, {
            status: "failed",
            result: "Audit failure A",
          });

          const second = yield* service.delegateTask(scope, {
            title: "Review: slice 3",
            task: "Verify the patch.",
            mode: "async",
            clientRequestId: "turn-rev-2",
          });
          harness.settleTask(second.taskId, {
            status: "failed",
            result: "Audit failure B",
          });

          // Unanchored prose mentioning Reviewer / Review must NOT be blocked by the review retry cap.
          const coderFix = yield* service.delegateTask(scope, {
            task: "Fix what Reviewer reported in OrchestratorMcpService.ts",
            mode: "async",
            clientRequestId: "coder-fix-1",
          });
          assert.isString(coderFix.taskId);

          const planFollowup = yield* service.delegateTask(scope, {
            role: "implementation",
            title: "Reviewer feedback fix",
            task: "Implement Planner's plan after Review",
            mode: "async",
            clientRequestId: "coder-fix-2",
          });
          assert.isString(planFollowup.taskId);

          // Meanwhile a 3rd review in the same parentRun is still blocked.
          const blocked = yield* service
            .delegateTask(scope, {
              role: "review",
              task: "Still same turn.",
              mode: "async",
              clientRequestId: "turn-rev-3",
            })
            .pipe(Effect.flip);
          assert.equal(blocked.code, "invalid_request");

          // Starting a new user turn (new parentRun.id) resets the counter.
          harness.advanceParentTurn("run:parent-2");
          const nextTurnReview = yield* service.delegateTask(scope, {
            role: "review",
            task: "Fresh review in new user turn.",
            mode: "async",
            clientRequestId: "turn-2-rev-1",
          });
          assert.isString(nextTurnReview.taskId);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "ignores pre-dispatch rejections, parent_not_active, and accepted replays, and serializes concurrent review admissions",
    () =>
      Effect.gen(function* () {
        const firstGate = yield* Deferred.make<void>();
        const firstEntered = yield* Deferred.make<void>();
        const dispatchAttempts = yield* Ref.make(0);

        const harness = makeHarness({
          onDispatch: (command, attemptIndex) =>
            Effect.gen(function* () {
              if (!command.task.includes("CONCURRENT-FAIL")) return;
              yield* Ref.update(dispatchAttempts, (count) => count + 1);
              if (attemptIndex === 2) {
                yield* Deferred.succeed(firstEntered, undefined);
                yield* Deferred.await(firstGate);
              }
              return yield* Effect.fail({
                _tag: "MockDispatchError",
                message: `Dispatch rejected attempt ${attemptIndex}`,
              });
            }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          // 1. parent_not_active must NOT count toward the cap.
          harness.setParentActive(false);
          const inactiveFailure = yield* service
            .delegateTask(scope, {
              role: "review",
              task: "Attempt while parent inactive.",
              mode: "async",
              clientRequestId: "inactive-1",
            })
            .pipe(Effect.flip);
          assert.equal(inactiveFailure.code, "parent_not_active");
          harness.setParentActive(true);

          // 2. Accept one review task so we can verify idempotent replay later.
          const acceptedTask = yield* service.delegateTask(scope, {
            role: "review",
            task: "Accepted baseline review.",
            mode: "async",
            clientRequestId: "accepted-replay-key",
          });
          harness.settleTask(acceptedTask.taskId, {
            status: "completed",
            result: "Pass",
          });

          // 3. Fire 3 concurrent pre-dispatch-failing review delegations with distinct clientRequestIds.
          // Pre-spawn rejections add zero strikes so all 3 reach dispatch (serialized by the lock).
          const f1 = yield* Effect.forkChild(
            service
              .delegateTask(scope, {
                role: "review",
                task: "CONCURRENT-FAIL attempt 1",
                mode: "async",
                clientRequestId: "conc-1",
              })
              .pipe(Effect.flip),
          );
          yield* Deferred.await(firstEntered);

          const f2 = yield* Effect.forkChild(
            service
              .delegateTask(scope, {
                role: "review",
                task: "CONCURRENT-FAIL attempt 2",
                mode: "async",
                clientRequestId: "conc-2",
              })
              .pipe(Effect.flip),
          );
          const f3 = yield* Effect.forkChild(
            service
              .delegateTask(scope, {
                role: "review",
                task: "CONCURRENT-FAIL attempt 3",
                mode: "async",
                clientRequestId: "conc-3",
              })
              .pipe(Effect.flip),
          );
          yield* Deferred.succeed(firstGate, undefined);

          const [err1, err2, err3] = yield* Effect.all([
            Fiber.join(f1),
            Fiber.join(f2),
            Fiber.join(f3),
          ]);

          assert.equal(yield* Ref.get(dispatchAttempts), 3);
          const failures = [err1, err2, err3];
          const capRejections = failures.filter(
            (err) => err.code === "invalid_request" && /retry cap reached/i.test(err.message),
          );
          assert.lengthOf(capRejections, 0);

          // 4. Two spawned crashes DO trip the breaker on a 3rd new review, while idempotent replay still succeeds.
          const crash1 = yield* service.delegateTask(scope, {
            role: "review",
            task: "Spawned crash 1",
            mode: "async",
            clientRequestId: "spawn-crash-1",
          });
          harness.settleTask(crash1.taskId, { status: "failed", result: "Crash 1" });
          const crash2 = yield* service.delegateTask(scope, {
            role: "review",
            task: "Spawned crash 2",
            mode: "async",
            clientRequestId: "spawn-crash-2",
          });
          harness.settleTask(crash2.taskId, { status: "failed", result: "Crash 2" });

          const blockedAfterCrashes = yield* service
            .delegateTask(scope, {
              role: "review",
              task: "Blocked 3rd review after crashes",
              mode: "async",
              clientRequestId: "spawn-crash-3",
            })
            .pipe(Effect.flip);
          assert.equal(blockedAfterCrashes.code, "invalid_request");
          assert.match(blockedAfterCrashes.message, /retry cap reached/i);

          const replayed = yield* service.delegateTask(scope, {
            role: "review",
            task: "Accepted baseline review.",
            mode: "async",
            clientRequestId: "accepted-replay-key",
          });
          assert.equal(replayed.taskId, acceptedTask.taskId);

          // 5. New user turn resets the cap so review works again.
          harness.advanceParentTurn("run:parent-2");
          const freshAfterNewTurn = yield* service.delegateTask(scope, {
            role: "review",
            task: "Clean review after new user turn.",
            mode: "async",
            clientRequestId: "new-turn-clean",
          });
          assert.isString(freshAfterNewTurn.taskId);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});

describe("OrchestratorMcpService split review circuit breaker", () => {
  const makeSplitHarness = (options?: {
    readonly onDispatch?: (
      command: Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }>,
      attemptIndex: number,
    ) => Effect.Effect<void, { readonly _tag: string; readonly message: string }>;
    readonly parentWorktreePath?: string | null;
    readonly remoteDelegate?: RemoteDelegation.RemoteDelegation["Service"]["delegate"];
    readonly failChildRead?: (kind: "controls" | "report") => boolean;
    readonly failParentShellRead?: () => boolean;
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-split-rev-" });
      const parentWorktreePath =
        options?.parentWorktreePath === undefined ? workspaceRoot : options.parentWorktreePath;
      const configLayer = Layer.succeedContext(
        yield* Layer.build(
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-split-rev-state-" }),
        ),
      );
      let diffState = "diff-A";
      let dispatchCount = 0;
      let parentRunOrdinal = 1;
      const subagents: Array<OrchestrationV2Subagent> = [];
      const children = new Map<ThreadId, ChildMockState>();
      const childWorktrees = new Map<ThreadId, string | null>();
      const childTurnItems = new Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>();
      const diffByCwd = new Map<string, string>();
      const gitExecCalls: Array<{
        readonly operation: string;
        readonly cwd: string;
        readonly args: ReadonlyArray<string>;
      }> = [];

      const makeChildProjection = (
        childThreadId: ThreadId,
        state: ChildMockState,
      ): OrchestrationV2ThreadProjection => {
        const childRunId = RunId.make(`run:split-child-${childThreadId}`);
        return {
          thread: {
            id: childThreadId,
            projectId,
            title: "Split review child",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: childWorktrees.get(childThreadId) ?? workspaceRoot,
            lineage: {
              parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: parentThreadId,
            },
            archivedAt: null,
            deletedAt: null,
            providerInstanceId: codexInstanceId,
            createdAt: baseTime,
            updatedAt: baseTime,
          },
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status: state.status,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              providerInstanceId: codexInstanceId,
              requestedAt: baseTime,
              startedAt: baseTime,
              completedAt: state.status === "running" ? null : baseTime,
            },
          ],
          messages: [],
          turnItems: [...(childTurnItems.get(childThreadId) ?? [])],
          contextTransfers: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          nodes: [],
        } as unknown as OrchestrationV2ThreadProjection;
      };

      const makeParentProjection = (): OrchestrationV2ThreadProjection =>
        ({
          thread: {
            id: parentThreadId,
            projectId,
            title: "Orchestrator",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: parentWorktreePath,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: parentThreadId,
            },
            archivedAt: null,
            deletedAt: null,
            providerInstanceId: codexInstanceId,
            createdAt: baseTime,
            updatedAt: baseTime,
          },
          runs: [
            {
              id: RunId.make(`run:split-parent-${parentRunOrdinal}`),
              ordinal: parentRunOrdinal,
              status: "running",
              rootNodeId: NodeId.make(`node:split-root-${parentRunOrdinal}`),
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              providerInstanceId: codexInstanceId,
              requestedAt: baseTime,
              startedAt: baseTime,
              completedAt: null,
            },
          ],
          subagents: [...subagents],
          messages: [],
          turnItems: [],
          contextTransfers: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          nodes: [],
        }) as unknown as OrchestrationV2ThreadProjection;

      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        configLayer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: (commandId) =>
            Effect.sync(() =>
              subagents.some((task) => task.id === NodeId.make(`node:split-task-${commandId}`)),
            ),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          delegatedTaskResultPending: () => Effect.succeed(false),
          getThreadShell: (id) =>
            id === parentThreadId && options?.failParentShellRead?.()
              ? Effect.fail(new OrchestratorProjectionError({ threadId: id }))
              : Effect.succeed({
                  ...makeParentProjection().thread,
                  id,
                  activeRunId: id === parentThreadId ? makeParentProjection().runs[0]!.id : null,
                  worktreePath:
                    id === parentThreadId
                      ? parentWorktreePath
                      : childWorktrees.has(id)
                        ? childWorktrees.get(id)!
                        : workspaceRoot,
                  ...(id === parentThreadId
                    ? {}
                    : {
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId,
                          relationshipToParent: "subagent" as const,
                        },
                      }),
                } as never),
          getThreadRecords: (threadId, fields) =>
            threadId !== parentThreadId &&
            options?.failChildRead?.(
              fields.some((field) => field === "turnItems") ? "report" : "controls",
            )
              ? Effect.fail(new OrchestratorProjectionError({ threadId }))
              : Effect.sync(() =>
                  threadId === parentThreadId
                    ? makeParentProjection()
                    : makeChildProjection(
                        threadId,
                        children.get(threadId) ?? { status: "running" },
                      ),
                ),
          getProjectThreadRecords: ({ threadId }) =>
            Effect.sync(() =>
              threadId === parentThreadId
                ? makeParentProjection()
                : makeChildProjection(threadId, children.get(threadId) ?? { status: "running" }),
            ),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "delegated_task.request") {
                return { sequence: subagents.length, storedEvents: [] } as never;
              }
              const taskId = NodeId.make(`node:split-task-${command.commandId}`);
              const existing = subagents.find((task) => task.id === taskId);
              if (existing !== undefined) {
                return {
                  sequence: dispatchCount,
                  storedEvents: [{ event: { type: "subagent.updated", payload: existing } }],
                } as never;
              }
              const attemptNumber = dispatchCount + 1;
              if (options?.onDispatch !== undefined) {
                yield* options
                  .onDispatch(command, attemptNumber)
                  .pipe(Effect.mapError((error) => error as never));
              }
              dispatchCount += 1;
              const childThreadId = ThreadId.make(`thread:split-child-${dispatchCount}`);
              const timestamp = DateTime.makeUnsafe(
                DateTime.toEpochMillis(baseTime) + dispatchCount * 1_000,
              );
              const subagent: OrchestrationV2Subagent = {
                id: taskId,
                threadId: parentThreadId,
                runId: command.parentRunId,
                parentNodeId: command.parentNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver: codexDriver,
                providerInstanceId: command.modelSelection.instanceId,
                providerThreadId: null,
                childThreadId,
                nativeTaskRef: null,
                prompt: command.task,
                title: command.title ?? null,
                model: command.modelSelection.model,
                modelSelection: command.modelSelection,
                status: "running",
                result: null,
                startedAt: timestamp,
                completedAt: null,
                updatedAt: timestamp,
              };
              subagents.push(subagent);
              children.set(childThreadId, { status: "running" });
              return {
                sequence: dispatchCount,
                storedEvents: [{ event: { type: "subagent.updated", payload: subagent } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            providerSnapshot({ instanceId: codexInstanceId, model: "gpt-5.4" }),
          ]),
          refreshInstance: () =>
            Effect.succeed([providerSnapshot({ instanceId: codexInstanceId, model: "gpt-5.4" })]),
        }),
        Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            list: () => Effect.succeed([codexInstanceId]),
            get: () =>
              Effect.succeed({
                instanceId: codexInstanceId,
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"]),
          }),
        ),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "Split Review Project",
              workspaceRoot,
            } as Project),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveCommit: () =>
            Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
          execute: (req) =>
            Effect.sync(() => {
              gitExecCalls.push({ operation: req.operation, cwd: req.cwd, args: [...req.args] });
              const tag = diffByCwd.get(req.cwd) ?? diffState;
              if (req.args.includes("status")) {
                return { exitCode: 0, stdout: ` M src/${tag}.ts\0`, stderr: "" } as never;
              }
              return { exitCode: 0, stdout: `diff --git a/${tag}\n+${tag}\n`, stderr: "" } as never;
            }),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)(
          options?.remoteDelegate === undefined ? {} : { delegate: options.remoteDelegate },
        ),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      const serviceLayer = OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies));
      return {
        serviceLayer,
        workspaceRoot,
        getDispatchCount: () => dispatchCount,
        advanceParentTurn: () => {
          parentRunOrdinal += 1;
        },
        setDiffState: (next: string) => {
          diffState = next;
        },
        setDiffForCwd: (cwd: string, next: string) => {
          diffByCwd.set(cwd, next);
        },
        setChildWorktree: (childThreadId: ThreadId, worktreePath: string | null) => {
          childWorktrees.set(childThreadId, worktreePath);
        },
        getGitExecCalls: () => [...gitExecCalls],
        clearGitExecCalls: () => {
          gitExecCalls.length = 0;
        },
        settleTask: (
          taskId: NodeId,
          status: "completed" | "failed",
          result: string | null,
          extra?: {
            readonly worktreePath?: string | null;
            readonly turnItems?: (childRunId: RunId) => ReadonlyArray<OrchestrationV2TurnItem>;
            readonly completedAt?: DateTime.Utc;
            readonly recordedDelegation?: Pick<OrchestrationV2Subagent, "prompt" | "title">;
          },
        ) => {
          const idx = subagents.findIndex((candidate) => candidate.id === taskId);
          assert.isAtLeast(idx, 0);
          const current = subagents[idx]!;
          const completedAt =
            extra?.completedAt ??
            DateTime.makeUnsafe(DateTime.toEpochMillis(current.updatedAt) + 500);
          if (current.childThreadId !== null) {
            children.set(current.childThreadId, { status });
            if (extra?.worktreePath !== undefined) {
              childWorktrees.set(current.childThreadId, extra.worktreePath);
            }
            if (extra?.turnItems !== undefined) {
              const childRunId = RunId.make(`run:split-child-${current.childThreadId}`);
              childTurnItems.set(current.childThreadId, extra.turnItems(childRunId));
            }
          }
          subagents[idx] = {
            ...current,
            ...extra?.recordedDelegation,
            status,
            result,
            completedAt,
            updatedAt: completedAt,
          };
        },
      };
    });

  it.effect(
    "zero pre-spawn strikes: pre-spawn parameter and dispatch rejections never trip the review breaker",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let failDispatch = true;
          const harness = yield* makeSplitHarness({
            onDispatch: () =>
              failDispatch
                ? Effect.fail({ _tag: "MockDispatchErr", message: "Pre-spawn validation err" })
                : Effect.void,
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            for (let i = 1; i <= 3; i += 1) {
              const err = yield* service
                .delegateTask(scope, {
                  role: "review",
                  task: `Pre-spawn fail ${i}`,
                  mode: "async",
                  clientRequestId: `pre-spawn-${i}`,
                })
                .pipe(Effect.flip);
              assert.notMatch(err.message, /retry cap reached/i);
            }
            failDispatch = false;
            const ok = yield* service.delegateTask(scope, {
              role: "review",
              task: "Review after pre-spawn rejections",
              mode: "async",
              clientRequestId: "pre-spawn-ok",
            });
            assert.isString(ok.taskId);
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "2-strike unchanged-diff breaker trips after 2 FAILs on diff A and resets when diff changes to B",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeSplitHarness();
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: "item-stalled", text: "Fix review findings", status: "in_progress" }],
            });

            const r1 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-stalled",
              task: "Review pass 1",
              mode: "async",
              clientRequestId: "stalled-1",
            });
            harness.settleTask(r1.taskId, "completed", "FAIL\n- Bug A1");

            const r2 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-stalled",
              task: "Review pass 2 on unchanged diff",
              mode: "async",
              clientRequestId: "stalled-2",
            });
            harness.settleTask(r2.taskId, "completed", "FAIL\n- Bug A2");

            yield* mutateTeamChecklist(scratchpadScope, {
              action: "extend_cap",
              checklistItemId: "item-stalled",
              reason: "Approved more reviews",
            });
            const blockedSameDiff = yield* service
              .delegateTask(scope, {
                role: "review",
                checklistItemId: "item-stalled",
                task: "Review pass 3 still unchanged",
                mode: "async",
                clientRequestId: "stalled-3-blocked",
              })
              .pipe(Effect.flip);
            assert.equal(blockedSameDiff.code, "invalid_request");
            assert.match(blockedSameDiff.message, /retry cap reached/i);

            harness.setDiffState("diff-B");
            const r3NewDiff = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-stalled",
              task: "Review pass 3 after Coder updated diff",
              mode: "async",
              clientRequestId: "stalled-3-new-diff",
            });
            assert.isString(r3NewDiff.taskId);
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "allows one progressive extension at the 16-pass cap, then requires authorization",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeSplitHarness();
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: "item-review-cap", text: "Iterative fixes", status: "in_progress" }],
            });

            for (let pass = 1; pass <= 16; pass += 1) {
              harness.setDiffState(`diff-pass-${pass}`);
              const rev = yield* service.delegateTask(scope, {
                role: "review",
                checklistItemId: "item-review-cap",
                task: `Review pass ${pass}`,
                mode: "async",
                clientRequestId: `review-cap-${pass}`,
              });
              harness.settleTask(rev.taskId, "completed", `Verdict: FAIL\n- Issue ${pass}`);
            }

            harness.advanceParentTurn();
            harness.setDiffState("diff-pass-17");
            const requestReview = (clientRequestId: string) =>
              service.delegateTask(scope, {
                role: "review",
                checklistItemId: "item-review-cap",
                task: "Review the final patch",
                mode: "async",
                clientRequestId,
              });
            const firstBlocked = yield* requestReview("review-cap-17").pipe(Effect.flip);
            assert.equal(firstBlocked.code, "invalid_request");
            assert.deepEqual(firstBlocked.cap, {
              kind: "review",
              checklistItemId: "item-review-cap",
              count: 16,
              limit: 16,
            });
            assert.include(firstBlocked.message, "concrete progress without repeating errors");
            assert.include(firstBlocked.message, "may self-extend once");
            assert.include(firstBlocked.message, 'checklistItemId: "item-review-cap"');
            assert.include(firstBlocked.message, "Otherwise escalate to the user");

            yield* recordChecklistVerificationAttempt(scratchpadScope, {
              id: "item-review-cap",
              passed: false,
              rootErrorSignature: "parser regression",
            });
            const before = (yield* readTeamChecklist(scratchpadScope)).items[0];
            yield* Effect.gen(function* () {
              const toolkit = yield* ScratchpadToolkit;
              const results = yield* toolkit
                .handle("ec_checklist", {
                  action: "extend_cap",
                  checklistItemId: "item-review-cap",
                  reason: "Distinct issues resolved; only the final review remains",
                  additionalReviewRounds: 1,
                  additionalFixRounds: 0,
                })
                .pipe(Stream.unwrap, Stream.runCollect);
              assert.isFalse(results.at(-1)?.isFailure);
            }).pipe(
              Effect.provide(McpToolAccess.HandlersLayer.layer(ScratchpadHandlers.layer)),
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            );
            const [after] = (yield* readTeamChecklist(scratchpadScope)).items;
            const { capExtensions, ...unchangedItem } = after!;
            assert.deepEqual(unchangedItem, before);
            assert.deepEqual(
              capExtensions?.map(({ reason, reviewIncrement, fixIncrement }) => ({
                reason,
                reviewIncrement,
                fixIncrement,
              })),
              [
                {
                  reason: "Distinct issues resolved; only the final review remains",
                  reviewIncrement: 1,
                  fixIncrement: 0,
                },
              ],
            );

            const admissions = yield* Effect.forEach(
              ["review-cap-17", "review-cap-racing"],
              (id) =>
                requestReview(id).pipe(
                  Effect.match({
                    onFailure: (error) => ({ id, error }),
                    onSuccess: (task) => ({ id, task }),
                  }),
                ),
              { concurrency: "unbounded" },
            );
            const admitted = admissions.filter((entry) => "task" in entry);
            const rejected = admissions.filter((entry) => "error" in entry);
            assert.lengthOf(admitted, 1);
            assert.lengthOf(rejected, 1);
            assert.deepEqual(rejected[0]?.error.cap, {
              kind: "review",
              checklistItemId: "item-review-cap",
              count: 17,
              limit: 17,
            });
            assert.include(rejected[0]?.error.message, "Obtain explicit user authorization");
            assert.notInclude(rejected[0]?.error.message, "self-extend");
            const replay = yield* requestReview(admitted[0]!.id);
            assert.equal(replay.taskId, admitted[0]!.task.taskId);
            assert.equal(harness.getDispatchCount(), 17);
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("gives terminal guidance when eight cap extensions are exhausted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeSplitHarness();
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          const checklistItemId = "item-terminal-review-cap";
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "set",
            items: [{ id: checklistItemId, text: "Apply review feedback" }],
          });
          for (let grant = 0; grant < 8; grant++) {
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "extend_cap",
              checklistItemId,
              reason: `Approved fix extension ${grant}.`,
              reviewIncrement: 0,
              fixIncrement: 1,
            });
          }
          const requestReview = (pass: number) =>
            service.delegateTask(scope, {
              role: "review",
              checklistItemId,
              task: `Review pass ${pass}`,
              mode: "async",
              clientRequestId: `terminal-review-cap-${pass}`,
            });
          for (let pass = 1; pass <= 16; pass++) {
            harness.setDiffState(`terminal-diff-pass-${pass}`);
            const review = yield* requestReview(pass);
            harness.settleTask(review.taskId, "completed", `Verdict: FAIL\n- Issue ${pass}`);
          }

          harness.advanceParentTurn();
          harness.setDiffState("terminal-diff-pass-17");
          const blocked = yield* requestReview(17).pipe(Effect.flip);
          assert.equal(blocked.code, "invalid_request");
          assert.deepEqual(blocked.cap, { kind: "review", checklistItemId, count: 16, limit: 16 });
          assert.include(blocked.message, "has reached the maximum of 8 cap extensions");
          assert.include(blocked.message, "Split or revise the checklist item");
          assert.notInclude(blocked.message, "extend_cap");
          assert.equal(harness.getDispatchCount(), 16);
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not charge a crashed fix after restart, but reserves active fixes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeSplitHarness();
        const checklistItemId = "item-crashed-fix";
        const delegateFix = (clientRequestId: string) =>
          Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId,
              task: "Fix the parser.",
              mode: "async",
              clientRequestId,
            });
          });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "set",
            items: [{ id: checklistItemId, text: "Fix the parser" }],
          });
          const review = yield* service.delegateTask(scope, {
            role: "review",
            checklistItemId,
            task: "Independently review the parser.",
            mode: "async",
            clientRequestId: "crash-fix-review",
          });
          harness.settleTask(review.taskId, "completed", "Verdict: FAIL\nParser case is missing.");
          const crashed = yield* delegateFix("crashed-fix");
          const context = yield* readTeamDelegatedTaskContext(scratchpadScope, crashed.taskId);
          assert.equal(context?.fixForReviewTaskId, review.taskId);
          harness.settleTask(crashed.taskId, "failed", "Provider crashed.");
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "update",
            id: checklistItemId,
            status: "pending",
          });
          for (let round = 1; round <= 11; round += 1) {
            const completed = yield* delegateFix(`completed-fix-${round}`);
            harness.settleTask(completed.taskId, "completed", "Implemented.");
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "update",
              id: checklistItemId,
              status: "pending",
            });
          }
        }).pipe(Effect.provide(harness.serviceLayer));

        harness.advanceParentTurn();
        yield* Effect.gen(function* () {
          yield* delegateFix("active-fix");
          const blocked = yield* delegateFix("excess-fix").pipe(Effect.flip);
          assert.deepEqual(blocked.cap, { kind: "fix", checklistItemId, count: 12, limit: 12 });
          assert.equal(harness.getDispatchCount(), 14);
        }).pipe(Effect.provide(Layer.fresh(harness.serviceLayer)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("blocks a thirteenth fix after an independent FAIL across parent runs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeSplitHarness();
        const checklistItemId = "item-fix-cap";
        const delegateImplementation = (clientRequestId: string, item = checklistItemId) =>
          Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: item,
              task: "Implement the parser changes.",
              mode: "async",
              clientRequestId,
            });
          });
        const { firstFix, secondFix } = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "set",
            items: [
              { id: checklistItemId, text: "Fix the parser" },
              { id: "other-item", text: "Other work" },
            ],
          });
          const completeImplementation = (taskId: NodeId) =>
            Effect.gen(function* () {
              harness.settleTask(taskId, "completed", "Implemented.");
              yield* mutateTeamChecklist(scratchpadScope, {
                action: "update",
                id: checklistItemId,
                status: "pending",
              });
            });

          const original = yield* delegateImplementation("original");
          yield* completeImplementation(original.taskId);
          const review = yield* service.delegateTask(scope, {
            role: "review",
            checklistItemId,
            task: "Independently review the parser.",
            mode: "async",
            clientRequestId: "review-fix-cap",
          });
          harness.settleTask(review.taskId, "completed", "Verdict: FAIL\nParser case is missing.");
          const first = yield* service.delegateTask(scope, {
            role: "implementation",
            handoffTaskIds: [original.taskId, review.taskId],
            task: "Implement the parser changes.",
            mode: "async",
            clientRequestId: "fix-one",
          });
          const inferred = yield* readTeamDelegatedTaskContext(scratchpadScope, first.taskId);
          assert.equal(inferred?.fixForReviewTaskId, review.taskId);
          assert.isUndefined(inferred?.checklistItemId);
          yield* completeImplementation(first.taskId);
          const second = yield* delegateImplementation("fix-two");
          yield* completeImplementation(second.taskId);
          const persisted = yield* readTeamDelegatedTaskContext(scratchpadScope, second.taskId);
          assert.equal(persisted?.fixForReviewTaskId, review.taskId);
          for (let round = 3; round <= 12; round += 1) {
            const next = yield* delegateImplementation(`fix-${round}`);
            yield* completeImplementation(next.taskId);
          }
          return { firstFix: first.taskId, secondFix: second.taskId };
        }).pipe(Effect.provide(harness.serviceLayer));

        harness.advanceParentTurn();
        yield* Effect.gen(function* () {
          const blocked = yield* delegateImplementation("fix-13").pipe(Effect.flip);
          assert.deepEqual(blocked.cap, { kind: "fix", checklistItemId, count: 12, limit: 12 });
          assert.include(blocked.message, "may self-extend once");
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const handoffOnly = yield* service
            .delegateTask(scope, {
              role: "implementation",
              handoffTaskIds: [firstFix],
              task: "Implement one more parser fix.",
              mode: "async",
              clientRequestId: "fix-13-handoff",
            })
            .pipe(Effect.flip);
          assert.deepEqual(handoffOnly.cap, blocked.cap);
          assert.equal((yield* delegateImplementation("fix-two")).taskId, secondFix);
          assert.equal(harness.getDispatchCount(), 14);
          const unrelated = yield* delegateImplementation("other-original", "other-item");
          assert.isString(unrelated.taskId);

          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "extend_cap",
            checklistItemId,
            reason: "Approved one more fix",
            reviewIncrement: 0,
            fixIncrement: 1,
          });
          const thirteenth = yield* delegateImplementation("fix-13");
          harness.settleTask(thirteenth.taskId, "completed", "Implemented.");
          for (let attempt = 0; attempt < 3; attempt += 1) {
            yield* recordChecklistVerificationAttempt(scratchpadScope, {
              id: checklistItemId,
              passed: false,
              rootErrorSignature: "parser regression",
            });
          }
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "extend_cap",
            checklistItemId,
            reason: "Approved a further fix",
          });
          const stillTripped = yield* delegateImplementation("fix-14").pipe(Effect.flip);
          assert.include(stillTripped.message, "circuit breaker tripped");
          assert.isUndefined(stillTripped.cap);
          assert.equal(harness.getDispatchCount(), 16);
        }).pipe(Effect.provide(Layer.fresh(harness.serviceLayer)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the fix cap in force after a Reviewer-titled planner reports PASS", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeSplitHarness();
        const checklistItemId = "item-planner-pass";
        const run = Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          const delegate = (
            role: "review" | "implementation" | "planner",
            clientRequestId: string,
            title?: string,
          ) =>
            service.delegateTask(scope, {
              role,
              checklistItemId,
              task: "Check the parser changes.",
              title,
              mode: "async",
              clientRequestId,
            });
          return { delegate, scratchpadScope };
        });
        yield* Effect.gen(function* () {
          const { delegate, scratchpadScope } = yield* run;
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "set",
            items: [{ id: checklistItemId, text: "Fix the parser" }],
          });
          const review = yield* delegate("review", "initial-fail");
          harness.settleTask(review.taskId, "completed", "Verdict: FAIL");
          for (const id of Array.from({ length: 12 }, (_, i) => `fix-${i + 1}`)) {
            const fix = yield* delegate("implementation", id);
            harness.settleTask(fix.taskId, "completed", "Implemented.");
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "update",
              id: checklistItemId,
              status: "pending",
            });
          }
          const planner = yield* delegate("planner", "planner-pass", "Reviewer: plan next steps");
          harness.settleTask(planner.taskId, "completed", "Verdict: PASS");
          const context = yield* readTeamDelegatedTaskContext(scratchpadScope, planner.taskId);
          assert.equal(context?.ownerRole, "planner");
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "update",
            id: checklistItemId,
            status: "pending",
          });
        }).pipe(Effect.provide(harness.serviceLayer));

        harness.advanceParentTurn();
        yield* Effect.gen(function* () {
          const { delegate, scratchpadScope } = yield* run;
          const blockedCap = yield* delegate("implementation", "excess-fix").pipe(
            Effect.match({ onSuccess: () => undefined, onFailure: (error) => error.cap }),
          );
          assert.deepEqual(blockedCap, { kind: "fix", checklistItemId, count: 12, limit: 12 });
          assert.equal(harness.getDispatchCount(), 14);

          for (const id of Array.from({ length: 15 }, (_, i) => `followup-review-${i + 1}`)) {
            harness.setDiffState(id);
            const review = yield* delegate("review", id);
            harness.settleTask(review.taskId, "completed", "Verdict: PASS");
          }
          const reviewCap = yield* delegate("review", "excess-review").pipe(Effect.flip);
          assert.deepEqual(reviewCap.cap, {
            kind: "review",
            checklistItemId,
            count: 16,
            limit: 16,
          });
          const ordinary = yield* delegate("implementation", "ordinary-after-genuine-pass");
          const context = yield* readTeamDelegatedTaskContext(scratchpadScope, ordinary.taskId);
          assert.isNull(context?.fixForReviewTaskId);
          assert.equal(harness.getDispatchCount(), 30);
        }).pipe(Effect.provide(Layer.fresh(harness.serviceLayer)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { title: "Team Audit", task: "Check the parser." },
    { title: "Reviewer: recheck parser", task: "Implementer: change the parser" },
    { title: "Implementer: change the parser", task: "Reviewer: recheck parser" },
    { title: "[Implementer] change the parser", task: "Reviewer: recheck parser" },
  ])("charges a legacy $title slot without accepting its PASS as independent", ({ title, task }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeSplitHarness();
        const checklistItemId = "item-legacy-untrusted-pass";
        const run = Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          const delegate = (
            role: "review" | "implementation" | "general",
            clientRequestId: string,
          ) =>
            service.delegateTask(scope, {
              role,
              checklistItemId,
              task: "Check the parser.",
              mode: "async",
              clientRequestId,
            });
          const resetItem = mutateTeamChecklist(scratchpadScope, {
            action: "update",
            id: checklistItemId,
            status: "pending",
          });
          return { delegate, scratchpadScope, resetItem };
        });
        yield* Effect.gen(function* () {
          const { delegate, scratchpadScope, resetItem } = yield* run;
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "set",
            items: [{ id: checklistItemId, text: "Fix the parser" }],
          });
          const review = yield* delegate("review", "initial-fail");
          harness.settleTask(review.taskId, "completed", "Verdict: FAIL");
          for (const id of Array.from({ length: 12 }, (_, i) => `fix-${i + 1}`)) {
            const fix = yield* delegate("implementation", id);
            harness.settleTask(fix.taskId, "completed", "Implemented.");
            yield* resetItem;
          }
          harness.setDiffState("after-fixes");
          const legacy = yield* delegate("general", "legacy-untrusted-pass");
          const context = yield* readTeamDelegatedTaskContext(scratchpadScope, legacy.taskId);
          if (context === undefined) return assert.fail("Expected a durable legacy context");
          yield* recordTeamDelegatedTaskContext(scratchpadScope, {
            ...context,
            ownerRole: undefined,
          });
          harness.settleTask(legacy.taskId, "completed", "Verdict: PASS", {
            recordedDelegation: { title, prompt: task },
          });
          yield* resetItem;
        }).pipe(Effect.provide(harness.serviceLayer));

        harness.advanceParentTurn();
        yield* Effect.gen(function* () {
          const { delegate, scratchpadScope } = yield* run;
          const blockedCap = yield* delegate("implementation", "excess-fix").pipe(
            Effect.match({ onSuccess: () => undefined, onFailure: (error) => error.cap }),
          );
          assert.deepEqual(blockedCap, { kind: "fix", checklistItemId, count: 12, limit: 12 });
          assert.equal(harness.getDispatchCount(), 14);

          for (const id of Array.from({ length: 14 }, (_, i) => `followup-review-${i + 1}`)) {
            harness.setDiffState(id);
            const review = yield* delegate("review", id);
            harness.settleTask(review.taskId, "completed", "Verdict: PASS");
          }
          const reviewCap = yield* delegate("review", "excess-slot").pipe(Effect.flip);
          assert.deepEqual(reviewCap.cap, {
            kind: "review",
            checklistItemId,
            count: 16,
            limit: 16,
          });
          const ordinary = yield* delegate("implementation", "ordinary-after-genuine-pass");
          const context = yield* readTeamDelegatedTaskContext(scratchpadScope, ordinary.taskId);
          assert.isNull(context?.fixForReviewTaskId);
          assert.equal(harness.getDispatchCount(), 29);
        }).pipe(Effect.provide(Layer.fresh(harness.serviceLayer)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { legacyTitle: "Implementer: change the parser" },
    { legacyTitle: "[Implementer] change the parser" },
  ])("counts roleless legacy fixes after restart ($legacyTitle)", ({ legacyTitle }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeSplitHarness();
        const checklistItemId = "item-legacy-implementation";
        const delegate = (role: "review" | "implementation", clientRequestId: string) =>
          Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.delegateTask(scope, {
              role,
              checklistItemId,
              task: "Check the parser.",
              mode: "async",
              clientRequestId,
            });
          });
        yield* Effect.gen(function* () {
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "set",
            items: [{ id: checklistItemId, text: "Fix the parser" }],
          });
          const review = yield* delegate("review", "legacy-initial-fail");
          harness.settleTask(review.taskId, "completed", "Verdict: FAIL");
          for (const { id, title, task } of [
            { id: "legacy-title-fix", title: legacyTitle, task: "Fix it." },
            ...Array.from({ length: 11 }, (_, i) => ({
              id: `legacy-task-fix-${i + 1}`,
              title: "Parser fix",
              task: "Implementer: change the parser",
            })),
          ]) {
            const fix = yield* delegate("implementation", id);
            const context = yield* readTeamDelegatedTaskContext(scratchpadScope, fix.taskId);
            if (context === undefined) {
              return assert.fail("Expected a durable implementation context");
            }
            yield* recordTeamDelegatedTaskContext(scratchpadScope, {
              ...context,
              ownerRole: undefined,
              fixForReviewTaskId: undefined,
            });
            harness.settleTask(fix.taskId, "completed", "Implemented.", {
              recordedDelegation: { title, prompt: task },
            });
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "update",
              id: checklistItemId,
              status: "pending",
            });
          }
        }).pipe(Effect.provide(harness.serviceLayer));

        harness.advanceParentTurn();
        yield* Effect.gen(function* () {
          const blockedCap = yield* delegate("implementation", "legacy-extra-fix").pipe(
            Effect.match({ onSuccess: () => undefined, onFailure: (error) => error.cap }),
          );
          assert.deepEqual(blockedCap, { kind: "fix", checklistItemId, count: 12, limit: 12 });
          assert.equal(harness.getDispatchCount(), 13);
        }).pipe(Effect.provide(Layer.fresh(harness.serviceLayer)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { route: "local", itemSource: "explicit" },
    { route: "local", itemSource: "handoff" },
    { route: "linked", itemSource: "explicit" },
    { route: "linked", itemSource: "handoff" },
  ] as const)(
    "blocks a new roleless fix over the cap ($route, $itemSource)",
    ({ route, itemSource }) =>
      Effect.scoped(
        Effect.gen(function* () {
          let linkedDispatches = 0;
          const harness = yield* makeSplitHarness({
            remoteDelegate: () =>
              Effect.gen(function* () {
                linkedDispatches += 1;
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Linked fixture received an unexpected launch.",
                });
              }),
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            const checklistItemId = "item-roleless-fix-cap";
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: checklistItemId, text: "Fix the parser" }],
            });
            const review = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId,
              task: "Review the parser.",
              mode: "async",
              clientRequestId: "roleless-fix-review",
            });
            harness.settleTask(review.taskId, "completed", "Verdict: FAIL");
            for (const requestId of Array.from({ length: 12 }, (_, i) => `fix-${i + 1}`)) {
              const fix = yield* service.delegateTask(scope, {
                role: "implementation",
                checklistItemId,
                task: "Fix the parser.",
                mode: "async",
                clientRequestId: requestId,
              });
              harness.settleTask(fix.taskId, "completed", "Implemented.");
              yield* mutateTeamChecklist(scratchpadScope, {
                action: "update",
                id: checklistItemId,
                status: "pending",
              });
            }

            const blocked = yield* service
              .delegateTask(scope, {
                title: "[Implementer] change the parser",
                task: "Fix it.",
                ...(itemSource === "explicit"
                  ? { checklistItemId }
                  : { handoffTaskIds: [review.taskId] }),
                ...(route === "linked"
                  ? { target: { environmentId: EnvironmentId.make("environment:linked") } }
                  : {}),
                mode: "async",
                clientRequestId: "roleless-cap-extra-fix",
              })
              .pipe(Effect.match({ onSuccess: () => undefined, onFailure: (error) => error.cap }));
            assert.deepEqual(
              { cap: blocked, localDispatches: harness.getDispatchCount(), linkedDispatches },
              {
                cap: { kind: "fix", checklistItemId, count: 12, limit: 12 },
                localDispatches: 13,
                linkedDispatches: 0,
              },
            );
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { route: "local", fault: "contexts" },
    { route: "linked", fault: "contexts" },
    { route: "local", fault: "scope" },
    { route: "linked", fault: "scope" },
    { route: "local", fault: "sidecar-read" },
    { route: "local", fault: "sidecar-json" },
    { route: "local", fault: "sidecar-whitespace" },
    { route: "local", fault: "sidecar-grant" },
    { route: "linked", fault: "sidecar-breaker" },
  ] as const)(
    "rejects a chained handoff when the budget input is unavailable ($route, $fault)",
    ({ route, fault }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          let linkedDispatches = 0;
          let failScope = false;
          const harness = yield* makeSplitHarness({
            failParentShellRead: () => failScope,
            remoteDelegate: () =>
              Effect.sync(() => {
                linkedDispatches += 1;
              }).pipe(
                Effect.andThen(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Linked fixture received an unexpected launch.",
                  }),
                ),
              ),
          });
          const checklistItemId = "item-unreadable-handoff";
          const { handoffTaskId, scratchpadScope } = yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: checklistItemId, text: "Fix the parser" }],
            });
            const review = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId,
              task: "Review the parser.",
              mode: "async",
              clientRequestId: "unreadable-handoff-review",
            });
            harness.settleTask(review.taskId, "completed", "Verdict: FAIL");
            let handoffTaskId = review.taskId;
            for (let round = 1; round <= 12; round += 1) {
              const fix = yield* service.delegateTask(scope, {
                role: "implementation",
                handoffTaskIds: [handoffTaskId],
                task: "Fix the parser.",
                mode: "async",
                clientRequestId: `unreadable-handoff-fix-${round}`,
              });
              harness.settleTask(fix.taskId, "completed", "Implemented.");
              if (round >= 11) handoffTaskId = fix.taskId;
            }
            yield* recordTeamCompletionReceipt(
              scratchpadScope,
              decodeCompletionReceipt({
                id: `rcpt_${handoffTaskId}`,
                taskId: handoffTaskId,
                childThreadId: ThreadId.make("thread:split-child-13"),
                ownerRole: "implementation",
                baseSha: null,
                headSha: null,
                root: harness.workspaceRoot,
                files: [],
                additions: 0,
                deletions: 0,
                status: "passed",
                checks: [],
                completedAt: "2026-10-15T12:00:13.500Z",
              }),
            );
            if (fault.startsWith("sidecar-")) {
              yield* mutateTeamChecklist(scratchpadScope, {
                action: "extend_cap",
                checklistItemId,
                reason: "Approved one more fix",
                reviewIncrement: 0,
                fixIncrement: 1,
              });
            }
            return { handoffTaskId, scratchpadScope };
          }).pipe(Effect.provide(harness.serviceLayer));

          harness.advanceParentTurn();
          const contextsPath = path.join(scratchpadScope.dir, "delegated-tasks.json");
          const metaPath = path.join(scratchpadScope.dir, "checklist-meta.json");
          if (fault === "sidecar-breaker") {
            const grantedMeta = yield* fs.readFileString(metaPath);
            yield* fs.writeFileString(
              metaPath,
              grantedMeta.replace(
                '"capExtensions":',
                '"circuitBreakerTripped":true,"capExtensions":',
              ),
            );
          }
          const checklistBefore = yield* readTeamChecklist(scratchpadScope);
          const contextsBefore = yield* fs.readFileString(contextsPath);
          const metaBefore = fault.startsWith("sidecar-")
            ? yield* fs.readFileString(metaPath)
            : undefined;
          const malformedMeta =
            fault === "sidecar-json"
              ? "{"
              : fault === "sidecar-grant"
                ? JSON.stringify({ items: { [checklistItemId]: { capExtensions: [{}] } } })
                : fault === "sidecar-breaker"
                  ? metaBefore?.replace(
                      '"circuitBreakerTripped":true',
                      '"circuitBreakerTripped":"true"',
                    )
                  : fault === "sidecar-whitespace"
                    ? " \t\r\n"
                    : undefined;
          if (malformedMeta !== undefined) {
            yield* fs.writeFileString(metaPath, malformedMeta);
          }
          let contextReads = 0;
          const faultyFs = {
            ...fs,
            readFileString: (filePath: string, encoding?: string) =>
              // Let prompt enrichment succeed. The next read resolves the budget under the lock.
              (fault === "contexts" && filePath === contextsPath && ++contextReads === 2) ||
              (fault === "sidecar-read" && filePath === metaPath)
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "readFileString",
                    }),
                  )
                : fs.readFileString(filePath, encoding),
          };
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const request = service.delegateTask(scope, {
              role: "implementation",
              handoffTaskIds: [handoffTaskId],
              task: "Fix the parser again.",
              ...(route === "linked"
                ? { target: { environmentId: EnvironmentId.make("environment:linked") } }
                : {}),
              mode: "async",
              clientRequestId: "unreadable-handoff-retry",
            });
            failScope = fault === "scope";
            const blocked = yield* request.pipe(
              Effect.provideService(FileSystem.FileSystem, faultyFs),
              Effect.match({ onSuccess: () => undefined, onFailure: (error) => error }),
            );
            failScope = false;
            assert.deepEqual(
              { localDispatches: harness.getDispatchCount(), linkedDispatches },
              { localDispatches: 13, linkedDispatches: 0 },
            );
            if (fault === "contexts") assert.equal(contextReads, 2);
            assert.equal(blocked?.code, "orchestration_error");
            assert.match(blocked?.message ?? "", /delegation budget.*retry/i);
            assert.isUndefined(blocked?.cap);
            if (malformedMeta !== undefined && metaBefore !== undefined) {
              assert.equal(yield* fs.readFileString(metaPath), malformedMeta);
              yield* fs.writeFileString(metaPath, metaBefore);
            }
            assert.deepEqual(yield* readTeamChecklist(scratchpadScope), checklistBefore);
            assert.equal(yield* fs.readFileString(contextsPath), contextsBefore);

            if (metaBefore === undefined) {
              const retry = yield* request.pipe(Effect.flip);
              assert.deepEqual(retry.cap, { kind: "fix", checklistItemId, count: 12, limit: 12 });
              assert.equal(harness.getDispatchCount(), 13);
            } else if (route === "local") {
              const retry = yield* request;
              const context = yield* readTeamDelegatedTaskContext(scratchpadScope, retry.taskId);
              assert.isString(context?.fixForReviewTaskId);
              assert.equal(harness.getDispatchCount(), 14);
            } else {
              const retry = yield* request.pipe(Effect.flip);
              assert.include(retry.message, "circuit breaker tripped");
              assert.isUndefined(retry.cap);
              assert.equal(linkedDispatches, 0);
            }
          }).pipe(Effect.provide(Layer.fresh(harness.serviceLayer)));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { route: "local", unreadable: "controls" },
    { route: "linked", unreadable: "report" },
    { route: "local", unreadable: "json" },
    { route: "linked", unreadable: "envelope" },
    { route: "local", unreadable: "record" },
  ] as const)("rejects unavailable budget history ($route, $unreadable)", ({ route, unreadable }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        let failReads = false;
        let linkedDispatches = 0;
        const harness = yield* makeSplitHarness({
          failChildRead: (kind) => failReads && unreadable === kind,
          remoteDelegate: () =>
            Effect.sync(() => {
              linkedDispatches += 1;
            }).pipe(
              Effect.andThen(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Linked fixture received an unexpected launch.",
                }),
              ),
            ),
        });
        const checklistItemId = "item-budget-history";
        const scratchpadScope = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const team = yield* teamScratchpadScope(parentThreadId);
          yield* mutateTeamChecklist(team, {
            action: "set",
            items: [{ id: checklistItemId, text: "Fix the parser" }],
          });
          const review = yield* service.delegateTask(scope, {
            role: "review",
            checklistItemId,
            task: "Review the parser.",
            mode: "async",
            clientRequestId: "budget-history-review",
          });
          harness.settleTask(review.taskId, "completed", null, {
            turnItems: (childRunId) => [
              {
                id: TurnItemId.make("ti:budget-history-report"),
                threadId: ThreadId.make("thread:split-child-1"),
                runId: childRunId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                title: null,
                type: "assistant_message",
                status: "completed",
                messageId: MessageId.make("message:budget-history-report"),
                text: "Verdict: FAIL",
                streaming: false,
                startedAt: baseTime,
                completedAt: baseTime,
                updatedAt: baseTime,
              },
            ],
          });
          for (const clientRequestId of Array.from({ length: 12 }, (_, i) => `fix-${i + 1}`)) {
            const fix = yield* service.delegateTask(scope, {
              role: "implementation",
              handoffTaskIds: [review.taskId],
              task: "Fix the parser.",
              mode: "async",
              clientRequestId,
            });
            harness.settleTask(fix.taskId, "completed", "Implemented.");
          }
          return team;
        }).pipe(Effect.provide(harness.serviceLayer));

        harness.advanceParentTurn();
        const contextsPath = path.join(scratchpadScope.dir, "delegated-tasks.json");
        const checklistBefore = yield* readTeamChecklist(scratchpadScope);
        const contextsBefore = yield* fs.readFileString(contextsPath);
        const corrupt = {
          controls: contextsBefore,
          report: contextsBefore,
          json: contextsBefore.slice(0, -5),
          envelope: '{"version":1,"tasks":{}}',
          record: contextsBefore.replace(
            /"fixForReviewTaskId": "[^"]+"/,
            '"fixForReviewTaskId": false',
          ),
        }[unreadable];
        yield* fs.writeFileString(contextsPath, corrupt);
        failReads = true;

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const request = service.delegateTask(scope, {
            role: "implementation",
            checklistItemId,
            task: "Fix the parser again.",
            ...(route === "linked"
              ? { target: { environmentId: EnvironmentId.make("environment:linked") } }
              : {}),
            mode: "async",
            clientRequestId: "budget-history-retry",
          });
          const blocked = yield* request.pipe(
            Effect.match({ onSuccess: () => undefined, onFailure: (error) => error }),
          );
          assert.deepEqual(
            { localDispatches: harness.getDispatchCount(), linkedDispatches },
            { localDispatches: 13, linkedDispatches: 0 },
          );
          assert.equal(blocked?.code, "orchestration_error");
          assert.match(blocked?.message ?? "", /delegation budget.*retry/i);
          assert.isUndefined(blocked?.cap);
          assert.deepEqual(yield* readTeamChecklist(scratchpadScope), checklistBefore);
          assert.equal(yield* fs.readFileString(contextsPath), corrupt);

          failReads = false;
          yield* fs.writeFileString(contextsPath, contextsBefore);
          const retry = yield* request.pipe(Effect.flip);
          assert.deepEqual(retry.cap, { kind: "fix", checklistItemId, count: 12, limit: 12 });
          assert.deepEqual(
            { localDispatches: harness.getDispatchCount(), linkedDispatches },
            { localDispatches: 13, linkedDispatches: 0 },
          );
        }).pipe(Effect.provide(Layer.fresh(harness.serviceLayer)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves roleless admissions across replay and chained handoffs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeSplitHarness();
        const checklistItemId = "item-same-time-pass";
        const delegate = (
          role: "review" | "implementation",
          clientRequestId: string,
          handoffTaskId?: NodeId,
        ) =>
          Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.delegateTask(scope, {
              ...(role === "review" ? { role } : { title: "[Implementer] change the parser" }),
              ...(handoffTaskId === undefined
                ? { checklistItemId }
                : { handoffTaskIds: [handoffTaskId] }),
              task: role === "review" ? "Review the parser changes." : "Fix it.",
              mode: "async",
              clientRequestId,
            });
          });
        const resetItem = Effect.gen(function* () {
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "update",
            id: checklistItemId,
            status: "pending",
          });
        });
        const ordinary = yield* Effect.gen(function* () {
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "set",
            items: [{ id: checklistItemId, text: "Implement the parser" }],
          });
          const initial = yield* delegate("review", "same-time-initial-fail");
          harness.settleTask(initial.taskId, "completed", "Verdict: FAIL");
          harness.setDiffState("after-initial-fail");
          const passing = yield* delegate("review", "same-time-pass");
          harness.settleTask(passing.taskId, "completed", "Verdict: PASS", {
            completedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(baseTime) + 3_000),
          });
          const implementation = yield* delegate("implementation", "same-time-ordinary");
          harness.settleTask(implementation.taskId, "completed", "Implemented.");
          yield* resetItem;
          return implementation.taskId;
        }).pipe(Effect.provide(harness.serviceLayer));

        harness.advanceParentTurn();
        yield* Effect.gen(function* () {
          harness.setDiffState("after-ordinary-implementation");
          const review = yield* delegate("review", "same-time-next-fail");
          harness.settleTask(review.taskId, "completed", "Verdict: FAIL");
          const replay = yield* delegate("implementation", "same-time-ordinary");
          assert.equal(replay.taskId, ordinary);
          const first = yield* delegate("implementation", "same-time-first-fix", review.taskId);
          harness.settleTask(first.taskId, "completed", "Implemented.", {
            recordedDelegation: { title: "Parser update", prompt: "Fix it." },
          });
          for (let round = 2; round < 12; round += 1) {
            const fix = yield* delegate("implementation", `same-time-fix-${round}`, first.taskId);
            harness.settleTask(fix.taskId, "completed", "Implemented.");
          }
          const last = yield* delegate("implementation", "same-time-last-fix", first.taskId);
          const blocked = yield* delegate(
            "implementation",
            "same-time-extra-fix",
            first.taskId,
          ).pipe(Effect.match({ onSuccess: () => undefined, onFailure: (error) => error.cap }));
          assert.deepEqual(blocked, { kind: "fix", checklistItemId, count: 12, limit: 12 });
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          const ordinaryContext = yield* readTeamDelegatedTaskContext(scratchpadScope, ordinary);
          const fixContext = yield* readTeamDelegatedTaskContext(scratchpadScope, last.taskId);
          assert.isUndefined(ordinaryContext?.ownerRole);
          assert.isNull(ordinaryContext?.fixForReviewTaskId);
          assert.isUndefined(fixContext?.ownerRole);
          assert.isUndefined(fixContext?.checklistItemId);
          assert.equal(fixContext?.fixForReviewTaskId, review.taskId);
          assert.equal(harness.getDispatchCount(), 16);
        }).pipe(Effect.provide(Layer.fresh(harness.serviceLayer)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["PASS", "FAIL"] as const)(
    "blocks an extra fix when tied verdicts are projected with %s first",
    (firstVerdict) =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeSplitHarness();
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            const checklistItemId = "item-tied-verdicts";
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: checklistItemId, text: "Fix the parser" }],
            });
            const delegate = (role: "review" | "implementation", clientRequestId: string) =>
              service.delegateTask(scope, {
                role,
                checklistItemId,
                task: role === "review" ? "Review the parser changes." : "Fix the parser case.",
                mode: "async",
                clientRequestId,
              });
            const initial = yield* delegate("review", "initial-review");
            harness.settleTask(initial.taskId, "completed", "Verdict: FAIL");
            for (const requestId of Array.from({ length: 12 }, (_, i) => `fix-${i + 1}`)) {
              const fix = yield* delegate("implementation", requestId);
              harness.settleTask(fix.taskId, "completed", "Implemented.");
              yield* mutateTeamChecklist(scratchpadScope, {
                action: "update",
                id: checklistItemId,
                status: "pending",
              });
            }

            harness.setDiffState("after-fixes");
            const first = yield* delegate("review", "first-tied-review");
            const second = yield* delegate("review", "second-tied-review");
            const completedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(baseTime) + 15_500);
            const secondVerdict = firstVerdict === "PASS" ? "FAIL" : "PASS";
            harness.settleTask(first.taskId, "completed", `Verdict: ${firstVerdict}`, {
              completedAt,
            });
            harness.settleTask(second.taskId, "completed", `Verdict: ${secondVerdict}`, {
              completedAt,
            });
            harness.advanceParentTurn();

            const blockedCap = yield* delegate("implementation", "extra-fix").pipe(
              Effect.match({ onSuccess: () => undefined, onFailure: (error) => error.cap }),
            );
            assert.deepEqual(blockedCap, { kind: "fix", checklistItemId, count: 12, limit: 12 });
            assert.equal(harness.getDispatchCount(), 15);

            harness.setDiffState("after-tied-reviews");
            const later = yield* delegate("review", "later-review");
            harness.settleTask(later.taskId, "completed", "Verdict: PASS");
            const next = yield* delegate("implementation", "after-pass");
            const context = yield* readTeamDelegatedTaskContext(scratchpadScope, next.taskId);
            assert.isDefined(context);
            assert.isNull(context?.fixForReviewTaskId);
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "hashes isolated Coder worktree via handoffTaskIds and checklistItem.root instead of unchanged parent checkout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const coderWorktreeDir = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-split-coder-wt-",
          });
          const harness = yield* makeSplitHarness({ parentWorktreePath: null });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                {
                  id: "item-wt-handoff",
                  text: "Fix bug in isolated worktree",
                  status: "pending",
                },
                {
                  id: "item-wt-root",
                  text: "Review worktree pinned on checklist item",
                  status: "in_progress",
                  root: coderWorktreeDir,
                },
              ],
            });

            // Keep parent checkout constant while Coder's isolated worktree changes on each fix pass.
            harness.setDiffForCwd(harness.workspaceRoot, "parent-clean");
            harness.setDiffForCwd(coderWorktreeDir, "wt-v1");

            const coder = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-wt-handoff",
              task: "Implement fix in isolated worktree",
              mode: "async",
              clientRequestId: "wt-coder-1",
            });
            // Simulate isolated Coder worktree with NO receipt finalized yet (taskContext.root was main checkout).
            harness.settleTask(coder.taskId, "completed", "Implemented in worktree v1.", {
              worktreePath: coderWorktreeDir,
            });
            harness.clearGitExecCalls();

            const rev1 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-wt-handoff",
              handoffTaskIds: [coder.taskId],
              task: "Review worktree pass 1",
              mode: "async",
              clientRequestId: "wt-rev-1",
            });
            const fingerprintCalls1 = harness
              .getGitExecCalls()
              .filter((call) =>
                call.operation.startsWith("OrchestratorMcpService.reviewDiffFingerprint"),
              );
            assert.isTrue(fingerprintCalls1.some((call) => call.cwd === coderWorktreeDir));
            assert.isFalse(fingerprintCalls1.some((call) => call.cwd === harness.workspaceRoot));
            harness.settleTask(rev1.taskId, "completed", "FAIL\n- Defect wt-v1");

            harness.setDiffForCwd(coderWorktreeDir, "wt-v2");
            const rev2 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-wt-handoff",
              handoffTaskIds: [coder.taskId],
              task: "Review worktree pass 2",
              mode: "async",
              clientRequestId: "wt-rev-2",
            });
            harness.settleTask(rev2.taskId, "completed", "FAIL\n- Defect wt-v2");

            // Pass 3 must succeed because coderWorktreeDir changed to wt-v3 even though parent checkout stayed parent-clean.
            harness.setDiffForCwd(coderWorktreeDir, "wt-v3");
            const rev3 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-wt-handoff",
              handoffTaskIds: [coder.taskId],
              task: "Review worktree pass 3",
              mode: "async",
              clientRequestId: "wt-rev-3",
            });
            assert.isString(rev3.taskId);

            // Checklist item with explicit root: unchanged worktree trips stalled even if parent checkout changes;
            // updating coderWorktreeDir resets the stalled streak.
            harness.clearGitExecCalls();
            harness.setDiffForCwd(coderWorktreeDir, "item-root-v1");
            const rootRev1 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-wt-root",
              task: "Review item.root pass 1",
              mode: "async",
              clientRequestId: "wt-root-rev-1",
            });
            assert.isTrue(harness.getGitExecCalls().some((call) => call.cwd === coderWorktreeDir));
            harness.settleTask(rootRev1.taskId, "completed", "FAIL\n- Root issue 1");

            harness.setDiffForCwd(harness.workspaceRoot, "parent-unrelated-churn");
            const rootRev2 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-wt-root",
              task: "Review item.root pass 2",
              mode: "async",
              clientRequestId: "wt-root-rev-2",
            });
            harness.settleTask(rootRev2.taskId, "completed", "FAIL\n- Root issue 2");

            const rootRev3Blocked = yield* service
              .delegateTask(scope, {
                role: "review",
                checklistItemId: "item-wt-root",
                task: "Review item.root pass 3 unchanged",
                mode: "async",
                clientRequestId: "wt-root-rev-3-blocked",
              })
              .pipe(Effect.flip);
            assert.equal(rootRev3Blocked.code, "invalid_request");
            assert.match(rootRev3Blocked.message, /retry cap reached/i);

            harness.setDiffForCwd(coderWorktreeDir, "item-root-v2");
            const rootRev3NewDiff = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-wt-root",
              task: "Review item.root pass 3 after worktree change",
              mode: "async",
              clientRequestId: "wt-root-rev-3-ok",
            });
            assert.isString(rootRev3NewDiff.taskId);
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects leading-dash git baseSha options and terminates review fingerprint diff args with --",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeSplitHarness();
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                {
                  id: "item-bad-sha-1",
                  text: "Injected output flag",
                  status: "in_progress",
                  baseSha: "--output=/tmp/injected",
                },
                {
                  id: "item-bad-sha-2",
                  text: "Short option flag",
                  status: "in_progress",
                  baseSha: "-M",
                },
              ],
            });

            harness.clearGitExecCalls();
            yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-bad-sha-1",
              task: "Review with malicious baseSha 1",
              mode: "async",
              clientRequestId: "bad-sha-1",
            });
            yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-bad-sha-2",
              task: "Review with malicious baseSha 2",
              mode: "async",
              clientRequestId: "bad-sha-2",
            });

            const diffCalls = harness
              .getGitExecCalls()
              .filter((call) => call.args.includes("diff"));
            assert.isAtLeast(diffCalls.length, 2);
            for (const diffCall of diffCalls) {
              assert.notInclude(diffCall.args, "--output=/tmp/injected");
              assert.notInclude(diffCall.args, "-M");
              assert.include(diffCall.args, "1111111111111111111111111111111111111111");
              assert.equal(diffCall.args.at(-1), "--");
            }
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "prefers completed assistant verdict over non-fatal error turnItems when subagent.result is null",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeSplitHarness();
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                {
                  id: "item-err-plus-fail",
                  text: "Completed review with recovered error and FAIL assistant message",
                  status: "in_progress",
                },
              ],
            });

            const makeTurnItems = (childRunId: RunId, detail: string) =>
              [
                {
                  id: TurnItemId.make(`ti:err-${childRunId}`),
                  runId: childRunId,
                  providerTurnId: null,
                  type: "error",
                  status: "failed",
                  failure: {
                    class: "provider_error",
                    message: "Transient tool error",
                    retryable: true,
                  },
                  createdAt: baseTime,
                  updatedAt: baseTime,
                },
                {
                  id: TurnItemId.make(`ti:msg-${childRunId}`),
                  runId: childRunId,
                  providerTurnId: null,
                  ordinal: 2,
                  type: "assistant_message",
                  status: "completed",
                  text: `FAIL\n- ${detail}`,
                  createdAt: baseTime,
                  updatedAt: baseTime,
                },
              ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>;

            const r1 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-err-plus-fail",
              task: "Review pass 1",
              mode: "async",
              clientRequestId: "err-fail-1",
            });
            harness.settleTask(r1.taskId, "completed", null, {
              turnItems: (childRunId) => makeTurnItems(childRunId, "Real defect 1"),
            });

            const r2 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-err-plus-fail",
              task: "Review pass 2",
              mode: "async",
              clientRequestId: "err-fail-2",
            });
            harness.settleTask(r2.taskId, "completed", null, {
              turnItems: (childRunId) => makeTurnItems(childRunId, "Real defect 2"),
            });

            const blocked = yield* service
              .delegateTask(scope, {
                role: "review",
                checklistItemId: "item-err-plus-fail",
                task: "Review pass 3 on unchanged diff",
                mode: "async",
                clientRequestId: "err-fail-3",
              })
              .pipe(Effect.flip);
            assert.equal(blocked.code, "invalid_request");
            assert.match(blocked.message, /retry cap reached/i);
            assert.include(blocked.message, "Real defect 1");
            assert.include(blocked.message, "Real defect 2");
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips prior read-only/review handoff receipts pointing to parent checkout when handoffTaskIds includes isolated Coder worktree",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const coderWorktreeDir = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-split-multi-round-wt-",
          });
          const harness = yield* makeSplitHarness({ parentWorktreePath: null });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                {
                  id: "item-multi-round",
                  text: "Multi-round review in isolated worktree",
                  status: "pending",
                },
              ],
            });

            harness.setDiffForCwd(harness.workspaceRoot, "parent-clean");
            harness.setDiffForCwd(coderWorktreeDir, "coder-v1");

            const coder = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-multi-round",
              task: "Implement fix in isolated worktree",
              mode: "async",
              clientRequestId: "mr-coder-1",
            });
            harness.settleTask(coder.taskId, "completed", "Implemented v1.", {
              worktreePath: coderWorktreeDir,
            });
            yield* recordTeamCompletionReceipt(
              scratchpadScope,
              decodeCompletionReceipt({
                id: `rcpt_${coder.taskId}`,
                taskId: coder.taskId,
                childThreadId: ThreadId.make("thread:split-child-1"),
                checklistItemId: "item-multi-round",
                ownerRole: "implementation",
                baseSha: "1111111111111111111111111111111111111111",
                headSha: null,
                root: coderWorktreeDir,
                files: ["apps/server/src/fix.ts"],
                additions: 5,
                deletions: 1,
                status: "passed",
                checks: [{ source: "test", exitCode: 0, errorCount: 0, warningCount: 0 }],
                completedAt: "2026-11-25T00:00:00.000Z",
              }),
            );

            const rev1 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-multi-round",
              handoffTaskIds: [coder.taskId],
              task: "Review pass 1",
              mode: "async",
              clientRequestId: "mr-rev-1",
            });
            harness.settleTask(rev1.taskId, "completed", "FAIL\n- Round 1 defect");
            yield* recordTeamCompletionReceipt(
              scratchpadScope,
              decodeCompletionReceipt({
                id: `rcpt_${rev1.taskId}`,
                taskId: rev1.taskId,
                childThreadId: ThreadId.make("thread:split-child-2"),
                checklistItemId: "item-multi-round",
                ownerRole: "reviewer",
                baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                headSha: null,
                root: harness.workspaceRoot,
                files: [],
                additions: 0,
                deletions: 0,
                status: "passed",
                checks: [{ source: "test", exitCode: 0, errorCount: 0, warningCount: 0 }],
                completedAt: "2026-11-25T00:01:00.000Z",
              }),
            );

            harness.setDiffForCwd(coderWorktreeDir, "coder-v2");
            harness.clearGitExecCalls();
            const rev2 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-multi-round",
              handoffTaskIds: [coder.taskId, rev1.taskId],
              task: "Review pass 2",
              mode: "async",
              clientRequestId: "mr-rev-2",
            });
            const fingerprintCalls2 = harness
              .getGitExecCalls()
              .filter((call) =>
                call.operation.startsWith("OrchestratorMcpService.reviewDiffFingerprint"),
              );
            assert.isTrue(fingerprintCalls2.some((call) => call.cwd === coderWorktreeDir));
            assert.isFalse(fingerprintCalls2.some((call) => call.cwd === harness.workspaceRoot));
            assert.isTrue(
              fingerprintCalls2.some(
                (call) =>
                  call.args.includes("diff") &&
                  call.args.includes("1111111111111111111111111111111111111111"),
              ),
            );
            assert.isFalse(
              fingerprintCalls2.some((call) =>
                call.args.includes("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
              ),
            );
            harness.settleTask(rev2.taskId, "completed", "FAIL\n- Round 2 defect");
            yield* recordTeamCompletionReceipt(
              scratchpadScope,
              decodeCompletionReceipt({
                id: `rcpt_${rev2.taskId}`,
                taskId: rev2.taskId,
                childThreadId: ThreadId.make("thread:split-child-3"),
                checklistItemId: "item-multi-round",
                ownerRole: "reviewer",
                baseSha: null,
                headSha: null,
                root: harness.workspaceRoot,
                files: [],
                additions: 0,
                deletions: 0,
                status: "passed",
                checks: [{ source: "test", exitCode: 0, errorCount: 0, warningCount: 0 }],
                completedAt: "2026-11-25T00:02:00.000Z",
              }),
            );

            harness.setDiffForCwd(coderWorktreeDir, "coder-v3");
            harness.clearGitExecCalls();
            const rev3 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-multi-round",
              handoffTaskIds: [coder.taskId, rev2.taskId],
              task: "Review pass 3",
              mode: "async",
              clientRequestId: "mr-rev-3",
            });
            assert.isString(rev3.taskId);
            const fingerprintCalls3 = harness
              .getGitExecCalls()
              .filter((call) =>
                call.operation.startsWith("OrchestratorMcpService.reviewDiffFingerprint"),
              );
            assert.isTrue(fingerprintCalls3.some((call) => call.cwd === coderWorktreeDir));
            assert.isFalse(fingerprintCalls3.some((call) => call.cwd === harness.workspaceRoot));
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces the handoff-only stalled review breaker and 16-pass ceiling locally and on linked environments",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let remoteDispatches = 0;
          const harness = yield* makeSplitHarness({
            remoteDelegate: () =>
              Effect.gen(function* () {
                remoteDispatches += 1;
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Linked fixture received an unexpected launch.",
                });
              }),
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [
                {
                  id: "item-handoff-stalled",
                  text: "Handoff-only stalled breaker check",
                  status: "pending",
                },
                {
                  id: "item-handoff-review-cap",
                  text: "Handoff-only 16-pass ceiling check",
                  status: "pending",
                },
              ],
            });

            const coderStalled = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-handoff-stalled",
              task: "Implement stalled item",
              mode: "async",
              clientRequestId: "ho-coder-stalled",
            });
            harness.settleTask(coderStalled.taskId, "completed", "Done.");

            harness.setDiffState("handoff-unchanged");
            const r1 = yield* service.delegateTask(scope, {
              role: "review",
              handoffTaskIds: [coderStalled.taskId],
              task: "Review stalled pass 1",
              mode: "async",
              clientRequestId: "ho-rev-stalled-1",
            });
            harness.settleTask(r1.taskId, "completed", "FAIL\n- Issue 1");

            const r2 = yield* service.delegateTask(scope, {
              role: "review",
              handoffTaskIds: [coderStalled.taskId, r1.taskId],
              task: "Review stalled pass 2",
              mode: "async",
              clientRequestId: "ho-rev-stalled-2",
            });
            harness.settleTask(r2.taskId, "completed", "FAIL\n- Issue 2");

            const r3Blocked = yield* service
              .delegateTask(scope, {
                role: "review",
                handoffTaskIds: [coderStalled.taskId, r2.taskId],
                task: "Review stalled pass 3",
                mode: "async",
                clientRequestId: "ho-rev-stalled-3",
              })
              .pipe(Effect.flip);
            assert.equal(r3Blocked.code, "invalid_request");
            assert.match(r3Blocked.message, /retry cap reached/i);

            const coderAtCap = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-handoff-review-cap",
              task: "Implement 16-pass item",
              mode: "async",
              clientRequestId: "ho-coder-cap",
            });
            harness.settleTask(coderAtCap.taskId, "completed", "Done.");

            for (let pass = 1; pass <= 16; pass += 1) {
              harness.setDiffState(`handoff-pass-${pass}`);
              const rev = yield* service.delegateTask(scope, {
                role: "review",
                handoffTaskIds: [coderAtCap.taskId],
                task: `Review review-cap ${pass}`,
                mode: "async",
                clientRequestId: `ho-rev-cap-${pass}`,
              });
              harness.settleTask(rev.taskId, "completed", `Verdict: FAIL\n- Issue ${pass}`);
            }

            harness.setDiffState("handoff-pass-17");
            const capBlocked = yield* service
              .delegateTask(scope, {
                role: "review",
                handoffTaskIds: [coderAtCap.taskId],
                task: "Review pass 17",
                mode: "async",
                clientRequestId: "ho-rev-cap-17",
              })
              .pipe(Effect.flip);
            assert.equal(capBlocked.code, "invalid_request");
            assert.include(capBlocked.message, "limit: 16");
            assert.match(capBlocked.message, /escalate/i);

            harness.advanceParentTurn();
            const linkedBlocked = yield* service
              .delegateTask(scope, {
                role: "review",
                handoffTaskIds: [coderAtCap.taskId],
                task: "Review the item on another environment.",
                target: { environmentId: EnvironmentId.make("environment:linked") },
                mode: "async",
                clientRequestId: "ho-rev-cap-linked",
              })
              .pipe(Effect.flip);
            assert.deepEqual(linkedBlocked.cap, {
              kind: "review",
              checklistItemId: "item-handoff-review-cap",
              count: 16,
              limit: 16,
            });
            assert.equal(remoteDispatches, 0);
            assert.equal(harness.getDispatchCount(), 20);
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
