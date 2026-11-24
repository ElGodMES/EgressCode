import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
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
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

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
    "tracks pre-dispatch rejections per parentRun, ignores parent_not_active and accepted replays, and serializes concurrent review admissions",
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

          // 3. Fire 3 concurrent failing review delegations with distinct clientRequestIds.
          // Serialized admission must allow only 2 dispatch attempts and fail-fast the 3rd with the cap.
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

          assert.equal(yield* Ref.get(dispatchAttempts), 2);
          const failures = [err1, err2, err3];
          const capRejections = failures.filter(
            (err) => err.code === "invalid_request" && /retry cap reached/i.test(err.message),
          );
          assert.lengthOf(capRejections, 1);
          assert.include(capRejections[0]!.message, "Dispatch rejected attempt");

          // 4. Idempotent replay of the already-accepted clientRequestId must still succeed.
          const replayed = yield* service.delegateTask(scope, {
            role: "review",
            task: "Accepted baseline review.",
            mode: "async",
            clientRequestId: "accepted-replay-key",
          });
          assert.equal(replayed.taskId, acceptedTask.taskId);

          // 5. New user turn evicts stale pre-dispatch ledger entries so review works again.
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
