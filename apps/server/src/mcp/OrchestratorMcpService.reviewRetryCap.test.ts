import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CompletionReceiptSummary,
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";

import * as ServerConfig from "../config.ts";
import {
  mutateTeamChecklist,
  recordTeamCompletionReceipt,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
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
              id: RunId.make("run:split-parent-1"),
              ordinal: 1,
              status: "running",
              rootNodeId: NodeId.make("node:split-root-1"),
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
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          delegatedTaskResultPending: () => Effect.succeed(false),
          getThreadShell: (id) =>
            Effect.succeed({
              ...makeParentProjection().thread,
              id,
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
          getThreadRecords: (threadId) =>
            Effect.sync(() =>
              threadId === parentThreadId
                ? makeParentProjection()
                : makeChildProjection(threadId, children.get(threadId) ?? { status: "running" }),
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
              const attemptNumber = dispatchCount + 1;
              if (options?.onDispatch !== undefined) {
                yield* options
                  .onDispatch(command, attemptNumber)
                  .pipe(Effect.mapError((error) => error as never));
              }
              dispatchCount += 1;
              const taskId = NodeId.make(`node:split-task-${command.commandId}`);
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
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      const serviceLayer = OrchestratorMcpService.layer.pipe(Layer.provideMerge(dependencies));
      return {
        serviceLayer,
        workspaceRoot,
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
          },
        ) => {
          const idx = subagents.findIndex((candidate) => candidate.id === taskId);
          assert.isAtLeast(idx, 0);
          const current = subagents[idx]!;
          const completedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(current.updatedAt) + 500);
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
    "4-pass ceiling allows 4 active fix-loop review passes per checklist item across changing diffs and escalates on the 5th",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeSplitHarness();
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
            yield* mutateTeamChecklist(scratchpadScope, {
              action: "set",
              items: [{ id: "item-four-pass", text: "Iterative fixes", status: "in_progress" }],
            });

            for (let pass = 1; pass <= 4; pass += 1) {
              harness.setDiffState(`diff-pass-${pass}`);
              const rev = yield* service.delegateTask(scope, {
                role: "review",
                checklistItemId: "item-four-pass",
                task: `Review pass ${pass}`,
                mode: "async",
                clientRequestId: `four-pass-${pass}`,
              });
              harness.settleTask(rev.taskId, "completed", `Verdict: FAIL\n- Issue ${pass}`);
            }

            harness.setDiffState("diff-pass-5");
            const fifthBlocked = yield* service
              .delegateTask(scope, {
                role: "review",
                checklistItemId: "item-four-pass",
                task: "Review pass 5",
                mode: "async",
                clientRequestId: "four-pass-5",
              })
              .pipe(Effect.flip);
            assert.equal(fifthBlocked.code, "invalid_request");
            assert.include(fifthBlocked.message, "4");
            assert.match(fifthBlocked.message, /escalate/i);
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
    "enforces 2-strike stalled breaker and 4-pass ceiling for handoffTaskIds-only review delegations omitting checklistItemId",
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
                  id: "item-handoff-stalled",
                  text: "Handoff-only stalled breaker check",
                  status: "pending",
                },
                {
                  id: "item-handoff-four-pass",
                  text: "Handoff-only 4-pass ceiling check",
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

            const coderFour = yield* service.delegateTask(scope, {
              role: "implementation",
              checklistItemId: "item-handoff-four-pass",
              task: "Implement 4-pass item",
              mode: "async",
              clientRequestId: "ho-coder-four",
            });
            harness.settleTask(coderFour.taskId, "completed", "Done.");

            for (let pass = 1; pass <= 4; pass += 1) {
              harness.setDiffState(`handoff-pass-${pass}`);
              const rev = yield* service.delegateTask(scope, {
                role: "review",
                handoffTaskIds: [coderFour.taskId],
                task: `Review four-pass ${pass}`,
                mode: "async",
                clientRequestId: `ho-rev-four-${pass}`,
              });
              harness.settleTask(rev.taskId, "completed", `Verdict: FAIL\n- Issue ${pass}`);
            }

            harness.setDiffState("handoff-pass-5");
            const fifthBlocked = yield* service
              .delegateTask(scope, {
                role: "review",
                handoffTaskIds: [coderFour.taskId],
                task: "Review four-pass 5",
                mode: "async",
                clientRequestId: "ho-rev-four-5",
              })
              .pipe(Effect.flip);
            assert.equal(fifthBlocked.code, "invalid_request");
            assert.include(fifthBlocked.message, "4");
            assert.match(fifthBlocked.message, /escalate/i);
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
