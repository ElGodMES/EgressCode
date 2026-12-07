import { approveChecklistCap } from "../testUtils/checklistCap.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  CompletionReceiptSummary,
  ContextTransferId,
  EventId,
  EnvironmentId,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  PlanId,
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
import { vi } from "vite-plus/test";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";

import * as ServerConfig from "../config.ts";
import {
  listTeamCompletionReceiptRecords,
  sealTeamWorktreeReceipt,
  mutateTeamChecklist,
  readTeamChecklist,
  readTeamDelegatedTaskContext,
  recordChecklistVerificationAttempt,
  recordTeamDelegatedTaskContext,
  recordTeamCompletionReceipt,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import {
  AuthenticatedDelegation,
  OrchestratorProjectionError,
  OrchestratorV2,
  type OrchestratorV2DispatchResult,
  type OrchestratorV2Error,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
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
import {
  captureDelegatedTaskGitBaseline,
  resolveDelegatedTaskGitWorktree,
} from "./delegatedTaskReceiptGitState.ts";
import { MAX_ITEM_REVIEW_PASSES } from "./reviewDelegationRetryCap.ts";
import * as ScratchpadHandlers from "./toolkits/scratchpad/handlers.ts";
import { ScratchpadToolkit } from "./toolkits/scratchpad/tools.ts";

type ContinuationCommand = Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>;

function deliveredContinuation(command: ContinuationCommand): OrchestratorV2DispatchResult {
  return {
    sequence: 1,
    storedEvents: [
      {
        commandId: command.commandId,
        sequence: 1,
        event: {
          id: EventId.make("event:cap-delivered"),
          type: "message.updated",
          threadId: command.threadId,
          occurredAt: baseTime,
          payload: {
            id: command.messageId,
            threadId: command.threadId,
            role: "user",
            text: command.text,
            createdBy: command.createdBy,
            creationSource: command.creationSource,
            runId: null,
            nodeId: null,
            streaming: false,
            attachments: [],
            createdAt: baseTime,
            updatedAt: baseTime,
          },
        },
      },
    ],
  };
}

const decodePublicDispatch = Schema.decodeUnknownEffect(OrchestrationV2Command);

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
  readonly legacySubagents?: boolean;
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
            ...(options?.legacySubagents
              ? {}
              : { assignedRole: (yield* AuthenticatedDelegation)?.localLaunch?.assignedRole }),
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
    "classifies historical reviews without assigned roles, ignores unanchored prose, and resets the counter on a new user turn",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({ legacySubagents: true });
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
    readonly captureParserChanges?: boolean;
    readonly preparedHead?: () => string;
    readonly missingCommit?: () => boolean;
    readonly deletedChild?: () => ThreadId | undefined;
    readonly failParentShellRead?: () => boolean;
    readonly leadMode?: "full-access" | "approval-required";
    readonly leadSupportedModes?: ServerProvider["supportedRuntimeModes"];
    readonly beforeLeadShellRead?: () => void;
    readonly leadAvailability?: () => "running" | "idle" | "archived" | "deleted";
    readonly dispatchContinuation?: (
      command: Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>,
    ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-split-rev-" });
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(workspaceRoot, ".git"));
      const parentWorktreePath =
        options?.parentWorktreePath === undefined ? workspaceRoot : options.parentWorktreePath;
      const configLayer = Layer.succeedContext(
        yield* Layer.build(
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-split-rev-state-" }),
        ),
      );
      let dispatchCount = 0;
      let parentRunOrdinal = 1;
      const subagents: Array<OrchestrationV2Subagent> = [];
      const children = new Map<ThreadId, ChildMockState>();
      const childWorktrees = new Map<ThreadId, string | null>();
      const childTurnItems = new Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>();
      const gitExecCalls: Array<{
        readonly operation: string;
        readonly cwd: string;
        readonly args: ReadonlyArray<string>;
        readonly env?: NodeJS.ProcessEnv | undefined;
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
            runtimeMode: options?.leadMode ?? "full-access",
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
            Effect.gen(function* () {
              if (id === parentThreadId) {
                options?.beforeLeadShellRead?.();
                if (options?.failParentShellRead?.())
                  return yield* new OrchestratorProjectionError({ threadId: id });
              }
              return {
                ...makeParentProjection().thread,
                id,
                archivedAt:
                  id === parentThreadId && options?.leadAvailability?.() === "archived"
                    ? baseTime
                    : null,
                deletedAt:
                  id === options?.deletedChild?.() ||
                  (id === parentThreadId && options?.leadAvailability?.() === "deleted")
                    ? baseTime
                    : null,
                activeRunId:
                  id === parentThreadId && options?.leadAvailability?.() !== "idle"
                    ? makeParentProjection().runs[0]!.id
                    : null,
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
              } as never;
            }),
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
                if (command.type === "message.dispatch") {
                  return options?.dispatchContinuation === undefined
                    ? deliveredContinuation(command)
                    : yield* options.dispatchContinuation(command);
                }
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
            {
              ...providerSnapshot({ instanceId: codexInstanceId, model: "gpt-5.4" }),
              supportedRuntimeModes: options?.leadSupportedModes ?? [
                "approval-required",
                "auto",
                "full-access",
              ],
            },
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
          resolveCommit: (req) =>
            Effect.sync(() => {
              gitExecCalls.push({ operation: "resolveCommit", cwd: req.cwd, args: [req.revision] });
              return { commitSha: options?.preparedHead?.() ?? "1".repeat(40) };
            }),
          execute: (req) =>
            Effect.gen(function* () {
              gitExecCalls.push({
                operation: req.operation,
                cwd: req.cwd,
                args: [...req.args],
                env: req.env,
              });
              if (req.args.includes("--absolute-git-dir")) {
                const gitDir = path.join(req.cwd, ".git");
                return {
                  exitCode: 0,
                  stdout: [req.cwd, gitDir, gitDir].join("\n"),
                  stderr: "",
                } as never;
              }
              if (
                options?.captureParserChanges &&
                req.args.includes("--others") &&
                !req.args.includes("--ignored")
              ) {
                const exists = yield* fs.exists(path.join(req.cwd, "parser.ts")).pipe(Effect.orDie);
                return { exitCode: 0, stdout: exists ? "parser.ts\0" : "", stderr: "" } as never;
              }
              if (req.args.includes("--verify")) {
                if (req.args.includes("1".repeat(40) + "^{commit}") && options?.missingCommit?.())
                  return {
                    exitCode: 128,
                    stdout: "",
                    stderr: "fatal: Needed a single revision",
                  } as never;
                if (req.operation === "OrchestratorMcpService.reviewDispatchCommit")
                  return {
                    exitCode: 0,
                    stdout: options?.preparedHead?.() ?? "1".repeat(40),
                    stderr: "",
                  } as never;
                return { exitCode: 0, stdout: "1".repeat(40), stderr: "" } as never;
              }
              if (req.operation === "OrchestratorMcpService.reviewCheckoutOrigin") {
                return { exitCode: 1, stdout: "", stderr: "" } as never;
              }
              return { exitCode: 0, stdout: "", stderr: "" } as never;
            }),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({
          pendingRunId: () => Effect.undefined,
          ...(options?.remoteDelegate === undefined ? {} : { delegate: options.remoteDelegate }),
        }),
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
        setChildWorktree: (childThreadId: ThreadId, worktreePath: string | null) => {
          childWorktrees.set(childThreadId, worktreePath);
        },
        assertLocalReviewGit: () => {
          assert.isTrue(
            gitExecCalls.some((call) => call.args.includes("1".repeat(40) + "^{commit}")),
          );
          for (const call of gitExecCalls) {
            assert.equal(call.env?.GIT_NO_LAZY_FETCH, "1", call.operation);
            assert.include(call.args, "core.hooksPath=/dev/null", call.operation);
          }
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
            readonly recordedDelegation?: Partial<
              Pick<OrchestrationV2Subagent, "prompt" | "title" | "remoteChild">
            >;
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

  const sealedImplementation = Effect.fn("test.sealedImplementation")(function* (
    harness: Effect.Success<ReturnType<typeof makeSplitHarness>>,
    item: string,
    name: string,
    content = name,
    linkItem = false,
  ) {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const team = yield* teamScratchpadScope(parentThreadId);
    const git = yield* GitVcsDriver.GitVcsDriver;
    const identity = yield* resolveDelegatedTaskGitWorktree(git.execute, harness.workspaceRoot);
    const coder = yield* service.delegateTask(scope, {
      role: "implementation",
      recordToScratchpad: { heading: "Implementation" },
      ...(linkItem ? { checklistItemId: item } : {}),
      task: "Implement parser",
      mode: "async",
      clientRequestId: name,
    });
    harness.settleTask(coder.taskId, "completed", "Implemented.");
    const context = (yield* readTeamDelegatedTaskContext(team, coder.taskId))!;
    const head = "1".repeat(40);
    const terminalKey = `${coder.taskId}:run:split-child-${context.childThreadId}:completed`;
    const receipt = decodeCompletionReceipt({
      id: `rcpt_${coder.taskId}`,
      taskId: coder.taskId,
      childThreadId: context.childThreadId,
      checklistItemId: item,
      ownerRole: "implementation",
      baseSha: head,
      headSha: head,
      root: identity.root,
      files: ["parser.ts"],
      additions: 1,
      deletions: 1,
      status: "passed",
      checks: [],
      completedAt: "2026-11-25T00:00:00.000Z",
    });
    yield* recordTeamCompletionReceipt(team, receipt, {
      terminalKey,
      patch: `diff --git a/parser.ts b/parser.ts\n--- a/parser.ts\n+++ b/parser.ts\n@@ -1 +1 @@\n-old\n+${content}\n`,
    });
    assert.isTrue(yield* sealTeamWorktreeReceipt(team, coder.taskId, terminalKey));
    yield* recordTeamDelegatedTaskContext(team, {
      ...context,
      checklistItemId: item,
      receiptFinalizedKey: terminalKey,
      receiptSealed: true,
      receiptGitBaseline: { state: "captured", ...identity, head, entries: [] },
    });
    if (linkItem)
      yield* mutateTeamChecklist(team, { action: "update", id: item, status: "pending" });
    return coder.taskId;
  });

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

            const firstPatch = yield* sealedImplementation(harness, "item-stalled", "patch-a");
            const nextPatch = yield* sealedImplementation(harness, "item-stalled", "patch-b");
            const r1 = yield* service.delegateTask(scope, {
              role: "review",
              handoffTaskIds: [firstPatch],
              checklistItemId: "item-stalled",
              task: "Review pass 1",
              mode: "async",
              clientRequestId: "stalled-1",
            });
            harness.settleTask(r1.taskId, "completed", "FAIL\n- Bug A1");

            const r2 = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-stalled",
              handoffTaskIds: [firstPatch],
              task: "Review pass 2 on unchanged diff",
              mode: "async",
              clientRequestId: "stalled-2",
            });
            harness.settleTask(r2.taskId, "completed", "FAIL\n- Bug A2");

            yield* approveChecklistCap(scratchpadScope, {
              checklistItemId: "item-stalled",
              reason: "Approved more reviews",
            });
            const blockedSameDiff = yield* service
              .delegateTask(scope, {
                role: "review",
                checklistItemId: "item-stalled",
                handoffTaskIds: [firstPatch],
                task: "Review pass 3 still unchanged",
                mode: "async",
                clientRequestId: "stalled-3-blocked",
              })
              .pipe(Effect.flip);
            assert.equal(blockedSameDiff.code, "invalid_request");
            assert.match(blockedSameDiff.message, /retry cap reached/i);

            const r3NewDiff = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-stalled",
              handoffTaskIds: [nextPatch],
              task: "Review pass 3 after Coder updated diff",
              mode: "async",
              clientRequestId: "stalled-3-new-diff",
            });
            assert.isString(r3NewDiff.taskId);
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "direct",
    "unmanaged handoff",
    "registered legacy handoff",
    "remote handoff",
  ] as const)(
    "does not probe a receipt root without checkout identity during review or replay (%s)",
    (route) =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeSplitHarness({ parentWorktreePath: null });
          const fs = yield* FileSystem.FileSystem;
          const revoked = yield* fs.makeTempDirectoryScoped({ prefix: "ec-revoked-review-" });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const team = yield* teamScratchpadScope(parentThreadId);
            const settings = yield* ServerSettings.ServerSettingsService;
            yield* settings.updateSettings({ additionalWorkspaceRoots: [revoked] });
            yield* mutateTeamChecklist(team, {
              action: "set",
              items: [{ id: "parser", text: "Fix parser", root: revoked }],
            });
            let handoffTaskIds: NodeId[] | undefined;
            if (route !== "direct") {
              const coder = yield* service.delegateTask(scope, {
                role: "implementation",
                recordToScratchpad: { heading: "Parser" },
                task: "Implement parser",
                mode: "async",
                clientRequestId: "unmanaged",
              });
              harness.settleTask(coder.taskId, "completed", "Implemented.", {
                worktreePath: revoked,
                ...(route === "remote handoff"
                  ? {
                      recordedDelegation: {
                        remoteChild: {
                          environmentId: EnvironmentId.make("peer"),
                          threadId: parentThreadId,
                          label: "peer",
                        },
                      },
                    }
                  : {}),
              });
              const context = (yield* readTeamDelegatedTaskContext(team, coder.taskId))!;
              yield* recordTeamDelegatedTaskContext(team, {
                ...context,
                root: revoked,
                checklistItemId: "parser",
              });
              yield* recordTeamCompletionReceipt(
                team,
                decodeCompletionReceipt({
                  id: "rcpt_" + coder.taskId,
                  taskId: coder.taskId,
                  childThreadId: context.childThreadId,
                  checklistItemId: "parser",
                  ownerRole: "implementation",
                  root: revoked,
                  baseSha: "1".repeat(40),
                  headSha: null,
                  files: ["parser.ts"],
                  additions: 1,
                  deletions: 0,
                  status: "passed",
                  checks: [],
                  completedAt: "2026-11-25T00:00:00.000Z",
                }),
              );
              handoffTaskIds = [coder.taskId];
            }
            harness.clearGitExecCalls();
            if (route !== "registered legacy handoff")
              yield* settings.updateSettings({ additionalWorkspaceRoots: [] });
            const probes: string[] = [];
            const observedFs = new Proxy(fs, {
              get(target, key: keyof typeof fs) {
                const method = target[key];
                if (typeof method !== "function") return method;
                return (...args: unknown[]) => {
                  if (
                    typeof args[0] === "string" &&
                    (args[0] === revoked ||
                      args[0].startsWith(revoked + "\\") ||
                      args[0].startsWith(revoked + "/"))
                  )
                    probes.push(String(key));
                  return Reflect.apply(method, target, args);
                };
              },
            });
            const request = service.delegateTask(scope, {
              role: "review",
              checklistItemId: "parser",
              task: "Review parser",
              ...(handoffTaskIds ? { handoffTaskIds } : {}),
              mode: "async",
              clientRequestId: "revoked",
            });
            const review = yield* request.pipe(
              Effect.provideService(FileSystem.FileSystem, observedFs),
            );
            assert.equal((yield* request).taskId, review.taskId);
            assert.deepEqual(
              harness.getGitExecCalls().filter((call) => call.cwd === revoked),
              [],
            );
            assert.deepEqual(probes, []);
            assert.isUndefined(
              (yield* readTeamDelegatedTaskContext(team, review.taskId))?.reviewDiffFingerprint,
            );
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "advancing",
    "advancing with legacy cap receipt",
    "pre-existing",
    "reversed",
    "missing linkage",
    "tied reviews",
    "equal patch",
    "terminal key",
    "changed baseline",
    "deleted patch",
    "same error",
    "legacy",
    "revoked item",
    "deleted child",
    "prepared target",
    "missing commit at handoff",
    "missing commit at extension",
    "inline receipt",
    "unknown producer",
    "non-independent verdict",
  ] as const)("checks sealed review evidence at exhaustion (%s)", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        let deletedChild: ThreadId | undefined;
        let preparedHead = "1".repeat(40);
        let missingCommit = false;
        let publicTask: string | undefined;
        let childMessage: string | undefined;
        const legacyCapReceipt = scenario === "advancing with legacy cap receipt";
        const advances = scenario === "advancing" || legacyCapReceipt;
        const harness = yield* makeSplitHarness({
          leadMode: "approval-required",
          captureParserChanges: advances,
          deletedChild: () => deletedChild,
          preparedHead: () => preparedHead,
          missingCommit: () => missingCommit,
          onDispatch: (command) =>
            Effect.gen(function* () {
              publicTask = command.task;
              childMessage = (yield* AuthenticatedDelegation)?.localLaunch?.childMessage;
            }),
        });
        const team = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const team = yield* teamScratchpadScope(parentThreadId);
          yield* mutateTeamChecklist(team, {
            action: "set",
            items: [
              {
                id: "parser",
                text: "Fix parser",
                files: ["parser.ts"],
                root: harness.workspaceRoot,
                baseSha: "1".repeat(40),
              },
            ],
          });
          const implementParser = Effect.fn("test.implementParser")(function* (name: string) {
            const fs = yield* FileSystem.FileSystem;
            const file = (yield* Path.Path).join(harness.workspaceRoot, "parser.ts");
            const coder = yield* service.delegateTask(scope, {
              role: "implementation",
              task: "Implement parser",
              checklistItemId: "parser",
              mode: "async",
              clientRequestId: name,
            });
            const context = (yield* readTeamDelegatedTaskContext(team, coder.taskId))!;
            const git = yield* GitVcsDriver.GitVcsDriver;
            yield* recordTeamDelegatedTaskContext(team, {
              ...context,
              receiptGitBaseline: yield* captureDelegatedTaskGitBaseline(
                git.execute,
                harness.workspaceRoot,
              ),
            });
            yield* fs.writeFileString(
              file,
              name === "patch-a"
                ? "export const parse = () => [];\n"
                : "export const parse = (token: string) => [token];\n",
            );
            harness.settleTask(coder.taskId, "completed", "Implemented parser.");
            const status = yield* service.taskStatus(scope, coder.taskId);
            assert.deepEqual(status.receipt?.files, ["parser.ts"]);
            yield* fs.remove(file);
            yield* mutateTeamChecklist(team, { action: "update", id: "parser", status: "pending" });
            return coder.taskId;
          });
          const a = advances
            ? yield* implementParser("patch-a")
            : yield* sealedImplementation(harness, "parser", "patch-a");
          const implementFix = () =>
            advances
              ? implementParser("patch-b")
              : sealedImplementation(
                  harness,
                  "parser",
                  "patch-b",
                  scenario === "equal patch" ? "patch-a" : "patch-b",
                  true,
                );
          const preexisting =
            scenario === "pre-existing" || scenario === "reversed"
              ? yield* implementFix()
              : undefined;
          for (let index = 0; index < MAX_ITEM_REVIEW_PASSES; index++) {
            const last = index === MAX_ITEM_REVIEW_PASSES - 1;
            const id = last
              ? scenario === "reversed"
                ? a
                : (preexisting ?? (yield* implementFix()))
              : scenario === "reversed"
                ? preexisting!
                : a;
            if (last && scenario === "missing linkage") {
              const fix = (yield* readTeamDelegatedTaskContext(team, id))!;
              yield* recordTeamDelegatedTaskContext(team, {
                ...fix,
                fixForReviewTaskId: undefined,
              });
            }
            const reviewed = index >= MAX_ITEM_REVIEW_PASSES - 2;
            if (reviewed && scenario === "prepared target") preparedHead = "2".repeat(40);
            if (reviewed && scenario === "missing commit at handoff") missingCommit = true;
            if (last && scenario === "inline receipt") {
              const fs = yield* FileSystem.FileSystem;
              const records = yield* listTeamCompletionReceiptRecords(team);
              const legacy = [];
              for (const { receipt, patchFile, patchSha256, ...metadata } of records) {
                if (receipt.taskId === id) {
                  const patch = yield* fs.readFileString(
                    (yield* Path.Path).join(team.dir, patchFile!),
                  );
                  legacy.push({ ...receipt, ...metadata, patch });
                } else legacy.push({ ...receipt, ...metadata, patchFile, patchSha256 });
              }
              yield* fs.writeFileString(
                team.receiptsPath,
                JSON.stringify({ version: 1, receipts: legacy }),
              );
            }
            harness.clearGitExecCalls();
            const round = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId: "parser",
              task: "Review parser",
              ...(reviewed ? { handoffTaskIds: [id] } : {}),
              mode: "async",
              clientRequestId: `review-${index}`,
            });
            if (reviewed) {
              const ctx = (yield* readTeamDelegatedTaskContext(team, round.taskId))!;
              if (advances || scenario === "missing commit at handoff") {
                harness.assertLocalReviewGit();
              }
              if (last && scenario === "inline receipt") {
                assert.equal(publicTask, "Review parser");
                assert.include(childMessage, "+patch-b");
                assert.include(childMessage, "ec_diff with receiptId:");
                assert.isFalse(
                  harness.getGitExecCalls().some((call) => call.args.includes("diff")),
                );
              }
              if (
                scenario === "prepared target" ||
                scenario === "missing commit at handoff" ||
                (last && scenario === "inline receipt")
              )
                assert.isUndefined(ctx.reviewDiffFingerprint);
              else assert.match(ctx.reviewDiffFingerprint ?? "", /^review-v5:/);
              if (scenario === "non-independent verdict")
                yield* recordTeamDelegatedTaskContext(team, { ...ctx, ownerRole: "audit" });
              if (scenario === "legacy")
                yield* recordTeamDelegatedTaskContext(team, {
                  ...ctx,
                  reviewDiffFingerprint: "review-v4:" + "e".repeat(64),
                });
            }
            harness.settleTask(
              round.taskId,
              "completed",
              scenario === "same error"
                ? "FAIL\n- Lost token"
                : last
                  ? "PASS"
                  : "FAIL\n- Lost token",
              scenario === "tied reviews" && reviewed
                ? { completedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(baseTime) + 99_000) }
                : undefined,
            );
          }
          const prior = (yield* readTeamDelegatedTaskContext(team, a))!;
          if (scenario === "deleted child") deletedChild = prior.childThreadId!;
          if (scenario === "unknown producer")
            yield* recordTeamDelegatedTaskContext(team, { ...prior, ownerRole: "general" });
          if (scenario === "terminal key")
            yield* recordTeamDelegatedTaskContext(team, { ...prior, receiptFinalizedKey: "stale" });
          if (scenario === "changed baseline" && prior.receiptGitBaseline?.state === "captured")
            yield* recordTeamDelegatedTaskContext(team, {
              ...prior,
              receiptGitBaseline: {
                ...prior.receiptGitBaseline,
                entries: [{ path: "parser.ts", fingerprint: "a".repeat(64) }],
              },
            });
          if (scenario === "deleted patch") {
            const record = (yield* listTeamCompletionReceiptRecords(team)).find(
              (entry) => entry.receipt.taskId === a,
            )!;
            yield* (yield* FileSystem.FileSystem).remove(
              (yield* Path.Path).join(team.dir, record.patchFile!),
            );
          }
          if (scenario === "revoked item")
            yield* mutateTeamChecklist(team, {
              action: "update_item",
              id: "parser",
              root: team.dir,
            });
          const input = {
            ...(advances ? {} : { expectedRevision: (yield* readTeamChecklist(team)).revision }),
            checklistItemId: "parser",
            reviewIncrement: 1,
            fixIncrement: 0,
            reason: "Complete review",
          };
          if (scenario === "missing commit at extension") missingCommit = true;
          harness.clearGitExecCalls();
          const result = yield* service.requestChecklistCapExtension(scope, input);
          if (advances || scenario === "missing commit at extension") {
            harness.assertLocalReviewGit();
          }
          const replay = yield* service.requestChecklistCapExtension(scope, input);
          assert.deepEqual(replay, result);
          if (advances) {
            const withOrigin = yield* service.requestChecklistCapExtension(scope, {
              ...input,
              expectedRevision: result.items[0]!.capRequest!.originRevision,
            });
            assert.deepEqual(withOrigin, result);
          }
          assert.equal(result.extension, advances ? "granted" : "awaiting_user");
          assert.deepEqual(
            result.items[0]?.capExtensions?.map((grant) => grant.reviewIncrement) ?? [],
            advances ? [1] : [],
          );
          if (scenario === "reversed" || missingCommit || scenario === "inline receipt") {
            const request = result.items[0]!.capRequest!;
            yield* service.decideChecklistCapExtension({
              threadId: parentThreadId,
              checklistItemId: request.checklistItemId,
              requestId: request.requestId,
              decision: "approve",
            });
            const approved = yield* readTeamChecklist(team);
            assert.deepEqual(
              approved.items[0]?.capExtensions?.map((grant) => grant.reviewIncrement),
              [1],
            );
          }
          return team;
        }).pipe(Effect.provide(harness.serviceLayer));
        if (advances)
          yield* Effect.gen(function* () {
            assert.lengthOf((yield* readTeamChecklist(team)).items[0]!.capExtensions!, 1);
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const before = (yield* readTeamChecklist(team)).items[0]!.capRequest!;
            assert.isString(
              (yield* service.delegateTask(scope, {
                role: "review",
                task: "Review parser",
                checklistItemId: "parser",
                mode: "async",
                clientRequestId: "extra",
              })).taskId,
            );
            if (legacyCapReceipt) {
              const fs = yield* FileSystem.FileSystem;
              const metaPath = (yield* Path.Path).join(team.dir, "checklist-meta.json");
              const sidecar = JSON.parse(yield* fs.readFileString(metaPath)) as {
                items: Record<string, Record<string, unknown>>;
              };
              sidecar.items.parser = {
                ...sidecar.items.parser,
                capRequest: { ...before, allowance: undefined },
                capDecisionReceipts: undefined,
              };
              yield* fs.writeFileString(metaPath, JSON.stringify(sidecar));
              assert.isUndefined((yield* readTeamChecklist(team)).items[0]?.capRequest?.allowance);
            }
            const input = {
              checklistItemId: "parser",
              reviewIncrement: 1,
              fixIncrement: 0,
              reason: "Complete review",
            };
            const next = yield* service.requestChecklistCapExtension(scope, {
              ...input,
              reason: "Check a new patch",
            });
            assert.equal(next.extension, "awaiting_user");
            assert.notEqual(next.items[0]?.capRequest?.requestId, before.requestId);
            assert.deepEqual(next.items[0]?.capExtensions, [before.grant]);
            if (legacyCapReceipt) {
              assert.equal(
                next.items[0]?.capRequest?.allowance?.reviews?.used,
                MAX_ITEM_REVIEW_PASSES + 1,
              );
              const replay = yield* service.requestChecklistCapExtension(scope, {
                ...input,
                expectedRevision: before.originRevision,
              });
              assert.deepEqual(replay, { ...next, extension: "granted" });
            }
          }).pipe(Effect.provide(harness.serviceLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("applies one approved slot at the cap and preserves replay under contention", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeSplitHarness({ leadMode: "approval-required" });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          yield* mutateTeamChecklist(scratchpadScope, {
            action: "set",
            items: [{ id: "item-review-cap", text: "Iterative fixes", status: "in_progress" }],
          });

          for (let pass = 1; pass <= 6; pass += 1) {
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
          const requestReview = (clientRequestId: string) =>
            service.delegateTask(scope, {
              role: "review",
              checklistItemId: "item-review-cap",
              task: "Review the final patch",
              mode: "async",
              clientRequestId,
            });
          const firstBlocked = yield* requestReview("review-cap-7").pipe(Effect.flip);
          assert.equal(firstBlocked.code, "invalid_request");
          assert.deepEqual(firstBlocked.cap, {
            kind: "review",
            checklistItemId: "item-review-cap",
            count: 6,
            limit: 6,
          });
          assert.include(firstBlocked.message, "concrete progress without repeating errors");
          assert.include(firstBlocked.message, "may self-extend once");
          assert.include(firstBlocked.message, 'checklistItemId: "item-review-cap"');
          assert.include(
            firstBlocked.message,
            "On awaiting_user, escalate to Mission Control and wait",
          );

          yield* recordChecklistVerificationAttempt(scratchpadScope, {
            id: "item-review-cap",
            passed: false,
            rootErrorSignature: "parser regression",
          });
          const before = yield* readTeamChecklist(scratchpadScope);
          yield* Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            const extend = toolkit
              .handle("ec_checklist", {
                action: "extend_cap",
                checklistItemId: "item-review-cap",
                expectedRevision: before.revision,
                reason: "Distinct issues resolved; only the final review remains",
                additionalReviewRounds: 1,
                additionalFixRounds: 0,
              })
              .pipe(Stream.unwrap, Stream.runCollect);
            const [first, replay] = yield* Effect.all([extend, extend], { concurrency: 2 });
            assert.isFalse(first.at(-1)?.isFailure);
            assert.deepEqual(first.at(-1), replay.at(-1));
          }).pipe(
            Effect.provide(McpToolAccess.HandlersLayer.layer(ScratchpadHandlers.layer)),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          );
          const pending = (yield* readTeamChecklist(scratchpadScope)).items[0]!.capRequest!;
          assert.equal(pending.status, "pending");
          yield* service.decideChecklistCapExtension({
            threadId: parentThreadId,
            checklistItemId: pending.checklistItemId,
            requestId: pending.requestId,
            decision: "approve",
          });
          const [after] = (yield* readTeamChecklist(scratchpadScope)).items;
          const { capExtensions, capRequest, ...unchangedItem } = after!;
          assert.equal(capRequest?.status, "approved");
          assert.deepEqual(unchangedItem, before.items[0]);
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
            ["review-cap-7", "review-cap-racing"],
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
            count: 7,
            limit: 7,
          });
          assert.include(
            rejected[0]?.error.message,
            "On awaiting_user, wait for Mission Control approval",
          );
          assert.notInclude(rejected[0]?.error.message, "self-extend");
          const replay = yield* requestReview(admitted[0]!.id);
          assert.equal(replay.taskId, admitted[0]!.task.taskId);
          assert.equal(harness.getDispatchCount(), 7);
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
            yield* approveChecklistCap(scratchpadScope, {
              checklistItemId,
              reason: `Approved extension ${grant}.`,
              reviewIncrement: grant < 6 ? 1 : 0,
              fixIncrement: grant < 6 ? 0 : 1,
            });
          }
          const fs = yield* FileSystem.FileSystem;
          const metaPath = (yield* Path.Path).join(scratchpadScope.dir, "checklist-meta.json");
          const sidecar = JSON.parse(yield* fs.readFileString(metaPath)) as {
            items: Record<string, { capExtensions: { reviewIncrement: number }[] }>;
          };
          sidecar.items[checklistItemId]!.capExtensions[0]!.reviewIncrement = 100;
          yield* fs.writeFileString(metaPath, JSON.stringify(sidecar));
          assert.equal(
            (yield* readTeamChecklist(scratchpadScope)).items[0]?.capExtensions?.[0]
              ?.reviewIncrement,
            100,
          );

          const requestReview = (pass: number) =>
            service.delegateTask(scope, {
              role: "review",
              checklistItemId,
              task: `Review pass ${pass}`,
              mode: "async",
              clientRequestId: `terminal-review-cap-${pass}`,
            });
          for (let pass = 1; pass <= 12; pass++) {
            const review = yield* requestReview(pass);
            harness.settleTask(review.taskId, "completed", `Verdict: FAIL\n- Issue ${pass}`);
          }

          harness.advanceParentTurn();
          const blocked = yield* requestReview(13).pipe(Effect.flip);
          assert.equal(blocked.code, "invalid_request");
          assert.deepEqual(blocked.cap, {
            kind: "review",
            checklistItemId,
            count: 12,
            limit: 12,
          });
          assert.include(blocked.message, "has reached the maximum of 8 cap extensions");
          assert.include(blocked.message, "Split or revise the checklist item");
          assert.notInclude(blocked.message, "extend_cap");
          assert.equal(harness.getDispatchCount(), 12);
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("grants exact Full access proposals once without a continuation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeSplitHarness({
          dispatchContinuation: () =>
            Effect.die("Automatic grants must not enqueue a continuation"),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const team = yield* teamScratchpadScope(parentThreadId);
          const checklistItemId = "parser";
          yield* mutateTeamChecklist(team, {
            action: "set",
            items: [{ id: checklistItemId, text: "Fix the parser" }],
          });
          const input = {
            checklistItemId,
            reason: "Verify the parser",
            reviewIncrement: 1,
            fixIncrement: 0,
          };
          const first = yield* service.requestChecklistCapExtension(scope, input);
          assert.equal(first.extension, "granted");
          assert.deepEqual(yield* service.requestChecklistCapExtension(scope, input), first);
          for (let index = 1; index < 8; index++) {
            yield* service.requestChecklistCapExtension(scope, {
              ...input,
              reason: `Grant ${index}`,
              reviewIncrement: index < 6 ? 1 : 0,
              fixIncrement: index < 6 ? 0 : 1,
            });
          }
          const rejected = yield* Effect.flip(
            service.requestChecklistCapExtension(scope, {
              ...input,
              reason: "Over ceiling",
              reviewIncrement: 0,
              fixIncrement: 2,
            }),
          );
          assert.include(rejected.message, "maximum of 8 cap extensions");
          const ceiling = {
            ...input,
            reason: "Remaining parser finding",
            reviewIncrement: 0,
            fixIncrement: 1,
          };
          const exact = yield* service.requestChecklistCapExtension(scope, ceiling);
          const request = exact.items[0]!.capRequest!;
          assert.equal(exact.extension, "granted");
          assert.equal(request.status, "approved");
          assert.deepInclude(request.allowance, {
            extensions: { used: 8, limit: 8, proposedLimit: 9 },
          });
          assert.lengthOf(exact.items[0]!.capExtensions!, 9);
          assert.deepEqual(yield* service.requestChecklistCapExtension(scope, ceiling), exact);
          assert.deepEqual(
            yield* service.requestChecklistCapExtension(scope, {
              ...input,
              expectedRevision: first.items[0]!.capRequest!.originRevision,
            }),
            exact,
          );
          yield* service.decideChecklistCapExtension({
            threadId: parentThreadId,
            checklistItemId,
            requestId: request.requestId,
            decision: "approve",
          });
          const { extension: _, ...settled } = exact;
          assert.deepEqual(yield* readTeamChecklist(team), settled);
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("requires operator approval when the active provider falls back from Full access", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeSplitHarness({
          leadMode: "full-access",
          leadSupportedModes: ["approval-required"],
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const team = yield* teamScratchpadScope(parentThreadId);
          yield* mutateTeamChecklist(team, {
            action: "set",
            items: [{ id: "parser", text: "Fix the parser" }],
          });
          const proposal = yield* service.requestChecklistCapExtension(scope, {
            checklistItemId: "parser",
            reason: "Verify the parser",
            reviewIncrement: 1,
            fixIncrement: 0,
          });
          assert.equal(proposal.extension, "awaiting_user");
          assert.equal(proposal.items[0]?.capRequest?.status, "pending");
          assert.isUndefined(proposal.items[0]?.capExtensions);
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not write a proposal when the lead loses its run during progress verification",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let beforeLeadShellRead: (() => void) | undefined;
          const harness = yield* makeSplitHarness({
            leadMode: "approval-required",
            beforeLeadShellRead: () => beforeLeadShellRead?.(),
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const team = yield* teamScratchpadScope(parentThreadId);
            const checklistItemId = "parser";
            yield* mutateTeamChecklist(team, {
              action: "set",
              items: [{ id: checklistItemId, text: "Fix the parser" }],
            });
            for (let pass = 1; pass <= MAX_ITEM_REVIEW_PASSES; pass++) {
              const review = yield* service.delegateTask(scope, {
                role: "review",
                checklistItemId,
                task: `Review parser pass ${pass}`,
                mode: "async",
                clientRequestId: `cap-progress-${pass}`,
              });
              harness.settleTask(
                review.taskId,
                "completed",
                `Verdict: FAIL\n- Parser issue ${pass}`,
              );
              if (pass >= MAX_ITEM_REVIEW_PASSES - 1) {
                const context = (yield* readTeamDelegatedTaskContext(team, review.taskId))!;
                const patch = (pass === MAX_ITEM_REVIEW_PASSES - 1 ? "c" : "d").repeat(64);
                yield* recordTeamDelegatedTaskContext(team, {
                  ...context,
                  reviewDiffFingerprint: `review-v5:${"a".repeat(64)}:${"b".repeat(40)}:${patch}:${"e".repeat(64)}`,
                });
              }
            }
            const before = yield* readTeamChecklist(team);
            let reads = 0;
            beforeLeadShellRead = () => {
              if (++reads === 4) harness.advanceParentTurn();
            };
            const result = yield* Effect.result(
              service.requestChecklistCapExtension(scope, {
                checklistItemId,
                reason: "Verify the next patch",
                reviewIncrement: 1,
                fixIncrement: 0,
              }),
            );
            assert.isAtLeast(
              reads,
              4,
              "Must reach the ownership check during progress verification",
            );
            assert.equal(result._tag, "Failure");
            if (result._tag === "Failure") assert.equal(result.failure.code, "parent_not_active");
            assert.deepEqual(yield* readTeamChecklist(team), before);
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retries a temporary merge-back refusal with one grant and one continuation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const harness = yield* makeSplitHarness({
          leadMode: "approval-required",
          dispatchContinuation: orchestrator.dispatch,
        });
        const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:cap-merge-back"),
          threadId: parentThreadId,
          projectId,
          title: "Lead",
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.workspaceRoot,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start:cap-merge-back"),
          messageId: MessageId.make("message:cap-merge-back"),
          threadId: parentThreadId,
          text: "Work on the parser",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const sourceThreadId = ThreadId.make("thread:cap-merge-back-source");
        const transfer = {
          id: ContextTransferId.make("transfer:cap-merge-back"),
          type: "merge_back",
          sourceThreadId,
          targetThreadId: parentThreadId,
          sourcePoint: { threadId: sourceThreadId },
          basePoint: null,
          sourceProviderInstanceId: codexInstanceId,
          targetProviderInstanceId: codexInstanceId,
          targetRunId: null,
          status: "pending",
          resolution: null,
          createdBy: "user",
          error: null,
          createdAt: baseTime,
          updatedAt: baseTime,
          consumedAt: null,
        } as const;
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:cap-merge-back-created"),
              type: "context-transfer.created",
              threadId: parentThreadId,
              occurredAt: baseTime,
              payload: transfer,
            },
          ],
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const team = yield* teamScratchpadScope(parentThreadId);
          const checklistItemId = "parser";
          yield* mutateTeamChecklist(team, {
            action: "set",
            items: [{ id: checklistItemId, text: "Fix the parser" }],
          });
          const proposal = yield* service.requestChecklistCapExtension(scope, {
            checklistItemId,
            reason: "Remaining parser finding",
            reviewIncrement: 0,
            fixIncrement: 1,
          });
          const requestId = proposal.items[0]!.capRequest!.requestId;
          const approve = service.decideChecklistCapExtension({
            threadId: parentThreadId,
            checklistItemId,
            requestId,
            decision: "approve",
          });
          const refused = yield* approve.pipe(Effect.flip);
          assert.equal(refused.code, "orchestration_error");
          const [pending] = (yield* readTeamChecklist(team)).items;
          assert.lengthOf(pending!.capExtensions!, 1);
          assert.isTrue(pending!.capRequest!.continuationPending);
          const records = () => orchestrator.getThreadRecords(parentThreadId, ["messages", "runs"]);
          assert.lengthOf((yield* records()).messages, 1);

          yield* sink.write({
            events: [
              {
                id: EventId.make("event:cap-merge-back-cleared"),
                type: "context-transfer.updated",
                threadId: parentThreadId,
                occurredAt: baseTime,
                payload: { ...transfer, status: "superseded" },
              },
            ],
          });
          yield* Effect.all([approve, approve], { concurrency: 2 });

          const [approved] = (yield* readTeamChecklist(team)).items;
          assert.lengthOf(approved!.capExtensions!, 1);
          assert.isUndefined(approved!.capRequest!.continuationPending);
          const { messages, runs } = yield* records();
          const continuationId = `message:checklist-cap-continuation:${parentThreadId}:${requestId}`;
          assert.lengthOf(
            messages.filter(({ id }) => id === continuationId),
            1,
          );
          assert.lengthOf(
            runs.filter(
              ({ userMessageId, status }) =>
                userMessageId === continuationId && status === "queued",
            ),
            1,
          );
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderReplayHarness.layerWithRegistry(
            { name: "cap-merge-back-retry" },
            ProviderAdapterRegistry.layerFromAdapters([
              {
                driver: codexDriver,
                instanceId: codexInstanceId,
                getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
                openSession: () => Effect.die("No provider process needed for cap approval"),
              },
            ]),
            { runEffectWorker: false },
          ),
          NodeServices.layer,
        ),
      ),
    ),
  );

  it.effect.each([
    { leadStatus: "running", fault: "runtime policy lookup" },
    { leadStatus: "running", fault: "checkpoint scope allocation" },
    { leadStatus: "idle", fault: "runtime policy lookup" },
    { leadStatus: "idle", fault: "checkpoint scope allocation" },
    { leadStatus: "running", fault: "unrelated legacy receipt" },
    { leadStatus: "running", fault: "genuine legacy receipt" },
    { leadStatus: "running", fault: "unrelated current receipt" },
    { leadStatus: "running", fault: "unrelated rejected receipt" },
    { leadStatus: "running", fault: "genuine rejected receipt" },
    { leadStatus: "running", fault: "same-thread message owner" },
    { leadStatus: "running", fault: "cross-thread message owner" },
    { leadStatus: "running", fault: "promotion attempt" },
    { leadStatus: "running", fault: "event allocation" },
    { leadStatus: "idle", fault: "event allocation" },
    { leadStatus: "running", fault: "public message runtime policy lookup" },
    { leadStatus: "running", fault: "invalid source plan" },
  ] as const)(
    "records receipts for the correct dispatch scope after preparation fails ($leadStatus lead, $fault)",
    ({ leadStatus, fault }) => {
      const database = Layer.unwrap(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "ec-cap-admission-" });
          return SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
        }),
      ).pipe(Layer.provide(NodeServices.layer));
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        {
          driver: codexDriver,
          instanceId: codexInstanceId,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: () => Effect.die("No provider process needed for cap approval"),
        },
      ]);
      const layer = Layer.mergeAll(
        ProviderReplayHarness.layerWithRegistry({ name: "cap-preparation-retry" }, registry, {
          databaseLayer: database,
          runEffectWorker: false,
        }),
        CommandReceiptStore.layer.pipe(Layer.provide(database)),
        IdAllocator.layer,
        RuntimePolicy.layer,
        NodeServices.layer,
      );
      return Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
          const ids = yield* IdAllocator.IdAllocatorV2;
          let continuation:
            | Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>
            | undefined;
          let admissions = 0;
          const harness = yield* makeSplitHarness({
            leadMode: "approval-required",
            dispatchContinuation: (command) => {
              continuation = command;
              return orchestrator.dispatch(command).pipe(
                Effect.tap(({ replayed }) =>
                  Effect.sync(() => {
                    if (!replayed) admissions++;
                  }),
                ),
              );
            },
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:cap-preparation"),
            threadId: parentThreadId,
            projectId,
            title: "Lead",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.workspaceRoot,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start:cap-preparation"),
            messageId: MessageId.make("message:cap-preparation"),
            threadId: parentThreadId,
            text: "Work on the parser",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const records = () => orchestrator.getThreadRecords(parentThreadId, ["messages", "runs"]);
          const [leadRun] = (yield* records()).runs;
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:cap-preparation-lead-state"),
                type: "run.updated",
                threadId: parentThreadId,
                runId: leadRun!.id,
                providerInstanceId: codexInstanceId,
                occurredAt: baseTime,
                payload: {
                  ...leadRun!,
                  status: leadStatus === "running" ? "running" : "completed",
                  startedAt: baseTime,
                  completedAt: leadStatus === "running" ? null : baseTime,
                },
              },
            ],
          });

          const policyFailure = () =>
            Effect.fail(
              new RuntimePolicy.RuntimePolicyResolveError({
                projectId,
                providerInstanceId: codexInstanceId,
                cause: new Error("Runtime policy store temporarily unavailable"),
              }),
            );
          if (fault === "public message runtime policy lookup" || fault === "invalid source plan") {
            const command = {
              type: "message.dispatch",
              commandId: CommandId.make("public:cap-preparation"),
              messageId: MessageId.make("message:public-cap-preparation"),
              threadId: parentThreadId,
              text: "Send a message",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              requireActiveThread: true,
            } satisfies OrchestrationV2ServerCommand;
            const dispatch = Effect.gen(function* () {
              if (fault === "invalid source plan") {
                return yield* orchestrator.dispatch({
                  ...command,
                  sourcePlanRef: { threadId: parentThreadId, planId: PlanId.make("missing-plan") },
                });
              }
              const decoded = yield* decodePublicDispatch(command);
              assert.notProperty(decoded, "requireActiveThread");
              return yield* orchestrator.dispatch(
                ThreadManagementService.withCreationProvenance(decoded, {
                  createdBy: "user",
                  creationSource: command.creationSource,
                }),
              );
            });
            {
              using _fault =
                fault === "public message runtime policy lookup"
                  ? vi.spyOn(runtimePolicy, "resolve").mockReturnValueOnce(policyFailure())
                  : undefined;
              const refusal = yield* Effect.flip(dispatch);
              assert.equal(refusal._tag, "OrchestratorDispatchError");
              if (fault === "invalid source plan")
                assert.propertyVal(refusal, "permanentRefusal", true);
            }
            const receipt = yield* receipts.getByCommandId(command.commandId);
            assert.equal(receipt._tag === "Some" ? receipt.value.status : undefined, "rejected");
            assert.equal(
              (yield* Effect.flip(dispatch))._tag,
              "OrchestratorCommandPreviouslyRejectedError",
            );
            const { messages, runs } = yield* records();
            assert.lengthOf(messages, 1);
            assert.lengthOf(runs, 1);
            return;
          }

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const team = yield* teamScratchpadScope(parentThreadId);
            const checklistItemId = "parser";
            yield* mutateTeamChecklist(team, {
              action: "set",
              items: [{ id: checklistItemId, text: "Fix the parser" }],
            });
            const proposal = yield* service.requestChecklistCapExtension(scope, {
              checklistItemId,
              reason: "Remaining parser finding",
              reviewIncrement: 0,
              fixIncrement: 1,
            });
            const requestId = proposal.items[0]!.capRequest!.requestId;
            const key = `${parentThreadId}:${requestId}`;
            const commandId = CommandId.make(`server:checklist-cap-continuation:${key}`);
            const messageId = MessageId.make(`message:checklist-cap-continuation:${key}`);
            const approve = service.decideChecklistCapExtension({
              threadId: parentThreadId,
              checklistItemId,
              requestId,
              decision: "approve",
            });
            if (
              fault === "unrelated legacy receipt" ||
              fault === "genuine legacy receipt" ||
              fault === "unrelated current receipt"
            ) {
              const genuine = fault === "genuine legacy receipt";
              const current = fault === "unrelated current receipt";
              const fixtureCommandId = current
                ? commandId
                : CommandId.make(`server:checklist-cap-approved:${key}`);
              const fixtureMessageId = current
                ? messageId
                : MessageId.make(`message:checklist-cap-approved:${key}`);
              const text = `Mission Control approved checklist item "${checklistItemId}" (request ${requestId}) for 1 fix round(s) and 0 review round(s). If the blocked work is still needed, retry it for this item through delegate_task. Existing blockers and dependencies still apply.`;
              if (genuine) {
                yield* orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: fixtureCommandId,
                  messageId: fixtureMessageId,
                  threadId: parentThreadId,
                  text,
                  attachments: [],
                  dispatchMode: { type: "queue_after_active" },
                  createdBy: "agent",
                  creationSource: "server",
                  requireActiveThread: true,
                });
              } else {
                const { messages } = yield* records();
                yield* sink.commitCommand({
                  commandId: fixtureCommandId,
                  threadId: parentThreadId,
                  commandType: "message.dispatch",
                  acceptedAt: baseTime,
                  events: [
                    {
                      id: EventId.make("event:cap-receipt-fixture"),
                      type: "message.updated",
                      threadId: parentThreadId,
                      occurredAt: baseTime,
                      payload: {
                        ...messages[0]!,
                        id: fixtureMessageId,
                        text,
                        createdBy: "user",
                        creationSource: "server",
                      },
                    },
                  ],
                  effects: [],
                });
              }
              const receipt = yield* receipts.getByCommandId(fixtureCommandId);
              assert.equal(receipt._tag === "Some" ? receipt.value.status : undefined, "accepted");
              let replacementId: CommandId | undefined;
              if (current) {
                using _fault = vi
                  .spyOn(runtimePolicy, "resolve")
                  .mockReturnValueOnce(policyFailure());
                assert.equal((yield* Effect.flip(approve)).code, "orchestration_error");
                replacementId = continuation?.commandId;
                assert.isDefined(replacementId);
                assert.notEqual(replacementId, fixtureCommandId);
                assert.equal((yield* receipts.getByCommandId(replacementId!))._tag, "None");
                const [pending] = (yield* readTeamChecklist(team)).items;
                assert.lengthOf(pending!.capExtensions!, 1);
                assert.isTrue(pending!.capRequest!.continuationPending);
              }
              yield* Effect.all([approve, approve], { concurrency: 2 });
              const [approved] = (yield* readTeamChecklist(team)).items;
              assert.lengthOf(approved!.capExtensions!, 1);
              assert.isUndefined(approved!.capRequest!.continuationPending);
              const after = yield* records();
              const delivered = after.messages.filter(
                (message) =>
                  message.createdBy === "agent" &&
                  message.creationSource === "server" &&
                  message.text === text,
              );
              assert.lengthOf(delivered, 1);
              if (current) {
                assert.notEqual(delivered[0]!.id, fixtureMessageId);
                assert.isDefined(continuation);
                assert.equal(continuation!.commandId, replacementId);
                const persisted = yield* receipts.getByCommandId(continuation!.commandId);
                assert.equal(
                  persisted._tag === "Some" ? persisted.value.status : undefined,
                  "accepted",
                );
                assert.isTrue((yield* orchestrator.dispatch(continuation!)).replayed);
              } else {
                assert.equal(delivered[0]!.id, genuine ? fixtureMessageId : messageId);
              }
              assert.lengthOf(
                after.runs.filter(
                  ({ userMessageId, status }) =>
                    userMessageId === delivered[0]!.id && status === "queued",
                ),
                1,
              );
              assert.deepEqual(yield* receipts.getByCommandId(fixtureCommandId), receipt);
              assert.equal(admissions, genuine ? 0 : 1);
              return;
            }
            if (
              fault === "unrelated rejected receipt" ||
              fault === "genuine rejected receipt" ||
              fault === "same-thread message owner" ||
              fault === "cross-thread message owner"
            ) {
              const text = `Mission Control approved checklist item "${checklistItemId}" (request ${requestId}) for 1 fix round(s) and 0 review round(s). If the blocked work is still needed, retry it for this item through delegate_task. Existing blockers and dependencies still apply.`;
              const messageOwner =
                fault === "same-thread message owner" || fault === "cross-thread message owner";
              const ownerThreadId =
                fault === "cross-thread message owner"
                  ? ThreadId.make("thread:cap-message-owner")
                  : parentThreadId;
              const fixtureCommandId = messageOwner
                ? CommandId.make("fixture:cap-message-owner")
                : commandId;
              if (fault === "genuine rejected receipt") {
                const refusal = yield* orchestrator
                  .dispatch({
                    type: "message.dispatch",
                    commandId,
                    messageId,
                    threadId: parentThreadId,
                    text,
                    attachments: [],
                    dispatchMode: { type: "queue_after_active" },
                    createdBy: "agent",
                    creationSource: "server",
                    requireActiveThread: true,
                    sourcePlanRef: {
                      threadId: parentThreadId,
                      planId: PlanId.make("missing-plan"),
                    },
                  })
                  .pipe(Effect.flip);
                assert.propertyVal(refusal, "permanentRefusal", true);
              } else if (fault === "unrelated rejected receipt") {
                yield* sink.commitRejectedCommand({
                  commandId,
                  threadId: parentThreadId,
                  commandType: "message.dispatch",
                  rejectedAt: baseTime,
                  error: "Unrelated refusal",
                });
              } else {
                if (ownerThreadId !== parentThreadId) {
                  yield* orchestrator.dispatch({
                    type: "thread.create",
                    commandId: CommandId.make("create:cap-message-owner"),
                    threadId: ownerThreadId,
                    projectId,
                    title: "Owner",
                    modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: harness.workspaceRoot,
                    createdBy: "user",
                    creationSource: "web",
                  });
                }
                const { messages } = yield* records();
                yield* sink.commitCommand({
                  commandId: fixtureCommandId,
                  threadId: ownerThreadId,
                  commandType: "message.dispatch",
                  acceptedAt: baseTime,
                  events: [
                    {
                      id: EventId.make("event:cap-message-owner"),
                      type: "message.updated",
                      threadId: ownerThreadId,
                      occurredAt: baseTime,
                      payload: {
                        ...messages[0]!,
                        id: messageId,
                        threadId: ownerThreadId,
                        text: "Original history",
                      },
                    },
                  ],
                  effects: [],
                });
              }
              const receipt = yield* receipts.getByCommandId(fixtureCommandId);
              assert.equal(
                receipt._tag === "Some" ? receipt.value.status : undefined,
                messageOwner ? "accepted" : "rejected",
              );
              const original = yield* orchestrator.getMessagesById(ownerThreadId, [messageId]);
              assert.equal(
                original.get(messageId)?.text,
                messageOwner ? "Original history" : undefined,
              );
              if (fault === "genuine rejected receipt") {
                for (let attempt = 0; attempt < 2; attempt++) {
                  assert.equal((yield* Effect.flip(approve)).code, "orchestration_error");
                  assert.equal(continuation?.commandId, commandId);
                }
                const [pending] = (yield* readTeamChecklist(team)).items;
                assert.lengthOf(pending!.capExtensions!, 1);
                assert.isTrue(pending!.capRequest!.continuationPending);
                assert.deepEqual(yield* receipts.getByCommandId(commandId), receipt);
                assert.isEmpty(
                  (yield* records()).messages.filter((message) => message.text === text),
                );
                assert.equal(admissions, 0);
                return;
              }
              yield* Effect.all([approve, approve], { concurrency: 2 });
              const [approved] = (yield* readTeamChecklist(team)).items;
              assert.lengthOf(approved!.capExtensions!, 1);
              assert.isUndefined(approved!.capRequest!.continuationPending);
              assert.isDefined(continuation);
              assert.notEqual(continuation!.commandId, commandId);
              assert.notEqual(continuation!.messageId, messageId);
              const after = yield* records();
              const delivered = after.messages.filter(
                (message) =>
                  message.createdBy === "agent" &&
                  message.creationSource === "server" &&
                  message.text === text,
              );
              assert.deepEqual(
                delivered.map(({ id }) => id),
                [continuation!.messageId],
              );
              assert.lengthOf(
                after.runs.filter(
                  ({ userMessageId, status }) =>
                    userMessageId === continuation!.messageId && status === "queued",
                ),
                1,
              );
              const persisted = yield* receipts.getByCommandId(continuation!.commandId);
              assert.equal(
                persisted._tag === "Some" ? persisted.value.status : undefined,
                "accepted",
              );
              assert.deepEqual(yield* receipts.getByCommandId(fixtureCommandId), receipt);
              assert.deepEqual(
                yield* orchestrator.getMessagesById(ownerThreadId, [messageId]),
                original,
              );
              assert.equal(admissions, 1);
              assert.isTrue((yield* orchestrator.dispatch(continuation!)).replayed);
              return;
            }
            if (fault === "promotion attempt") {
              yield* Effect.all([approve, approve], { concurrency: 2 });
              const [approved] = (yield* readTeamChecklist(team)).items;
              assert.lengthOf(approved!.capExtensions!, 1);
              assert.isUndefined(approved!.capRequest!.continuationPending);
              const queued = (yield* records()).runs.find(
                ({ userMessageId }) => userMessageId === messageId,
              )!;
              assert.equal(queued.status, "queued");
              const promotion = yield* orchestrator
                .dispatch({
                  type: "queued-message.promote-to-steer",
                  commandId: CommandId.make("promote:cap-continuation"),
                  threadId: parentThreadId,
                  queuedRunId: queued.id,
                  targetRunId: leadRun!.id,
                })
                .pipe(Effect.result);
              assert.equal(promotion._tag, "Failure");
              if (promotion._tag === "Failure") {
                assert.propertyVal(
                  promotion.failure,
                  "cause",
                  "Checklist cap continuations cannot be promoted to Steer.",
                );
              }
              const afterPromotion = (yield* records()).runs.find(({ id }) => id === queued.id);
              assert.equal(afterPromotion?.status, "queued");
              assert.isUndefined(afterPromotion?.steerWhenReadyRunId);

              const stream = orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.id === queued.id &&
                    event.payload.status === "starting",
                ),
                Stream.runHead,
                Effect.forkScoped({ startImmediately: true }),
              );
              const next = yield* stream;
              yield* sink.write({
                events: [
                  {
                    id: EventId.make("event:cap-preparation-lead-completed"),
                    type: "run.updated",
                    threadId: parentThreadId,
                    runId: leadRun!.id,
                    providerInstanceId: codexInstanceId,
                    occurredAt: baseTime,
                    payload: {
                      ...leadRun!,
                      status: "completed",
                      startedAt: baseTime,
                      completedAt: baseTime,
                    },
                  },
                ],
              });
              assert.equal((yield* Fiber.join(next))._tag, "Some");
              const { messages, runs } = yield* records();
              assert.lengthOf(
                messages.filter(({ id }) => id === messageId),
                1,
              );
              const continued = runs.filter(({ userMessageId }) => userMessageId === messageId);
              assert.deepEqual(
                continued.map(({ id, status }) => [id, status]),
                [[queued.id, "starting"]],
              );
              assert.equal(admissions, 1);
              return;
            }
            {
              using _fault =
                fault === "runtime policy lookup"
                  ? vi.spyOn(runtimePolicy, "resolve").mockReturnValueOnce(policyFailure())
                  : fault === "event allocation"
                    ? vi
                        .spyOn(ids.allocate, "event")
                        .mockReturnValueOnce(
                          Effect.fail(
                            new IdAllocator.IdAllocatorV2AllocationError({ kind: "event" }),
                          ),
                        )
                    : vi.spyOn(ids.allocate, "checkpointScope").mockReturnValueOnce(
                        Effect.fail(
                          new IdAllocator.IdAllocatorV2AllocationError({
                            kind: "checkpoint_scope",
                          }),
                        ),
                      );
              assert.equal((yield* approve.pipe(Effect.flip)).code, "orchestration_error");
            }
            const [pending] = (yield* readTeamChecklist(team)).items;
            assert.lengthOf(pending!.capExtensions!, 1);
            assert.isTrue(pending!.capRequest!.continuationPending);
            const before = yield* records();
            assert.lengthOf(before.messages, 1);
            assert.lengthOf(before.runs, 1);
            assert.equal((yield* receipts.getByCommandId(commandId))._tag, "None");

            yield* Effect.all([approve, approve], { concurrency: 2 });
            const [approved] = (yield* readTeamChecklist(team)).items;
            assert.deepEqual(approved!.capExtensions, pending!.capExtensions);
            assert.isUndefined(approved!.capRequest!.continuationPending);
            const receipt = yield* receipts.getByCommandId(commandId);
            assert.equal(receipt._tag === "Some" ? receipt.value.status : undefined, "accepted");
            assert.equal(admissions, 1);
            assert.isDefined(continuation);
            const replay = yield* orchestrator.dispatch(continuation!);
            assert.isTrue(replay.replayed);
            const { messages, runs } = yield* records();
            assert.lengthOf(
              messages.filter(({ id }) => id === messageId),
              1,
            );
            const continuationRuns = runs.filter(
              ({ userMessageId }) => userMessageId === messageId,
            );
            assert.deepEqual(
              continuationRuns.map(({ status }) => status),
              [leadStatus === "running" ? "queued" : "starting"],
            );
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect.each(["running", "idle", "archived", "deleted", "declined"] as const)(
    "replays manual approval safely after a continuation dispatch failure (%s)",
    (scenario) =>
      Effect.scoped(
        Effect.gen(function* () {
          let availability: "running" | "idle" | "archived" | "deleted" = "running";
          let attempts = 0;
          type Continuation = Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>;
          const delivered = new Map<string, Continuation>();
          const harness = yield* makeSplitHarness({
            leadMode: "approval-required",
            leadAvailability: () => availability,
            dispatchContinuation: (command) =>
              Effect.gen(function* () {
                attempts++;
                if (attempts === 1) {
                  if (scenario === "idle") delivered.set(command.commandId, command);
                  return yield* new OrchestratorProjectionError({
                    threadId: command.threadId,
                    cause:
                      scenario === "idle"
                        ? "Delivery acknowledgement lost"
                        : "Dispatch failed before delivery",
                  });
                }
                const previous = delivered.get(command.commandId);
                if (previous !== undefined) assert.deepEqual(command, previous);
                delivered.set(command.commandId, command);
                return deliveredContinuation(command);
              }),
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const team = yield* teamScratchpadScope(parentThreadId);
            const checklistItemId = "parser";
            yield* mutateTeamChecklist(team, {
              action: "set",
              items: [{ id: checklistItemId, text: "Fix the parser" }],
            });
            const proposal = yield* service.requestChecklistCapExtension(scope, {
              checklistItemId,
              reason: "Remaining parser finding",
              reviewIncrement: 0,
              fixIncrement: 1,
            });
            assert.equal(proposal.extension, "awaiting_user");
            const requestId = proposal.items[0]!.capRequest!.requestId;
            const input = {
              threadId: parentThreadId,
              checklistItemId,
              requestId,
              decision: "approve",
            } as const;
            if (scenario === "declined") {
              yield* service.decideChecklistCapExtension({ ...input, decision: "decline" });
              assert.equal(
                (yield* Effect.result(service.decideChecklistCapExtension(input)))._tag,
                "Failure",
              );
              assert.equal(attempts, 0);
              return;
            }
            availability = scenario;
            const decide = service.decideChecklistCapExtension(input);
            if (scenario === "archived" || scenario === "deleted") {
              const failure = yield* decide.pipe(Effect.flip);
              assert.equal(
                failure.code,
                scenario === "archived" ? "thread_not_sendable" : "thread_not_found",
              );
              assert.equal(attempts, 0);
              assert.deepEqual((yield* readTeamChecklist(team)).items, proposal.items);
              return;
            }
            const failed = yield* Effect.result(decide);
            assert.equal(failed._tag, "Failure");
            const refreshed = (yield* readTeamChecklist(team)).items[0]!;
            assert.lengthOf(refreshed.capExtensions!, 1);
            assert.equal(refreshed.capRequest?.status, "approved");
            assert.equal(refreshed.capRequest?.continuationPending, true);
            assert.equal(delivered.size, scenario === "idle" ? 1 : 0);
            if (scenario === "running") {
              const replacement = yield* service
                .requestChecklistCapExtension(scope, {
                  checklistItemId,
                  reason: "Another parser finding",
                  reviewIncrement: 0,
                  fixIncrement: 1,
                })
                .pipe(Effect.flip);
              assert.include(replacement.message, "lead continuation is pending");
              assert.deepEqual((yield* readTeamChecklist(team)).items[0], refreshed);
            }
            const retry = service.decideChecklistCapExtension({
              ...input,
              requestId: refreshed.capRequest!.requestId,
            });
            yield* Effect.all([retry, retry], { concurrency: "unbounded" });
            const recovered = (yield* readTeamChecklist(team)).items[0]!;
            assert.lengthOf(recovered.capExtensions!, 1);
            assert.isUndefined(recovered.capRequest?.continuationPending);
            const attemptsAfterRecovery = attempts;
            yield* retry;
            assert.equal(attempts, attemptsAfterRecovery);
            assert.equal(delivered.size, 1);
            const [message] = [...delivered.values()];
            assert.deepInclude(message!, {
              threadId: parentThreadId,
              dispatchMode: { type: "queue_after_active" },
              creationSource: "server",
              createdBy: "agent",
              requireActiveThread: true,
            });
            for (const detail of [
              checklistItemId,
              requestId,
              "1 fix",
              "0 review",
              "delegate_task",
            ]) {
              assert.include(message!.text, detail);
            }
          }).pipe(Effect.provide(harness.serviceLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["unchanged", "crash before approval", "crash before replay"] as const)(
    "uses dispatch usage for the operator's next fix slot and proposal replays (%s)",
    (scenario) =>
      Effect.scoped(
        Effect.gen(function* () {
          let continuationCount = 0;
          const harness = yield* makeSplitHarness({
            leadMode: "approval-required",
            dispatchContinuation: (command) =>
              Effect.sync(() => {
                continuationCount++;
                return deliveredContinuation(command);
              }),
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const team = yield* teamScratchpadScope(parentThreadId);
            const checklistItemId = "S2";
            yield* mutateTeamChecklist(team, {
              action: "set",
              items: [
                { id: checklistItemId, text: "Fix the parser" },
                { id: "docs", text: "Document the fix", dependsOn: [checklistItemId] },
              ],
            });
            for (const [index, fixIncrement] of [0, 0, 0, 0, 0, 0, 1, 1].entries()) {
              yield* approveChecklistCap(team, {
                checklistItemId,
                reason: `Earlier fix grant ${index + 1}`,
                reviewIncrement: fixIncrement === 0 ? 1 : 0,
                fixIncrement,
              });
            }

            const review = yield* service.delegateTask(scope, {
              role: "review",
              checklistItemId,
              task: "Review the parser",
              mode: "async",
              clientRequestId: "s2-review",
            });
            harness.settleTask(review.taskId, "completed", "FAIL\n- Missing parser case");
            const requestFix = (round: number) =>
              service.delegateTask(scope, {
                role: "implementation",
                checklistItemId,
                task: "Fix the missing parser case",
                mode: "async",
                clientRequestId: `s2-fix-${round}`,
              });
            let activeFix: NodeId | undefined;
            for (let round = 1; round <= 6; round++) {
              const fixed = yield* requestFix(round);
              if (round === 6 && scenario !== "unchanged") activeFix = fixed.taskId;
              else harness.settleTask(fixed.taskId, "completed", "Implemented.");
              yield* mutateTeamChecklist(team, {
                action: "update",
                id: checklistItemId,
                status: "pending",
              });
            }
            const blocked = { kind: "fix", checklistItemId, count: 6, limit: 6 };
            const exhausted = yield* requestFix(7).pipe(Effect.flip);
            assert.deepEqual(exhausted.cap, blocked);
            assert.include(exhausted.message, 'action: "extend_cap"');
            assert.include(exhausted.message, "additionalFixRounds: 1, additionalReviewRounds: 0");

            const input = {
              checklistItemId,
              reason: "Address the remaining parser finding",
              reviewIncrement: 0,
              fixIncrement: 1,
            };
            const first = yield* service.requestChecklistCapExtension(scope, input);
            const request = first.items[0]!.capRequest!;
            assert.equal(first.extension, "awaiting_user");
            assert.deepEqual(request.allowance, {
              extensions: { used: 8, limit: 8, proposedLimit: 9 },
              reviews: { used: 1, limit: 12, proposedLimit: 12 },
              fixes: { used: 6, limit: 6, proposedLimit: 7 },
            });
            assert.deepEqual(yield* service.requestChecklistCapExtension(scope, input), first);
            const waiting = yield* requestFix(7).pipe(Effect.flip);
            assert.deepEqual(waiting.cap, blocked);
            assert.include(waiting.message, "Wait for the operator's decision in Mission Control");
            assert.notInclude(waiting.message, "extend_cap");

            const approve = service.decideChecklistCapExtension({
              threadId: parentThreadId,
              checklistItemId,
              requestId: request.requestId,
              decision: "approve",
            });
            if (activeFix !== undefined) {
              harness.settleTask(activeFix, "failed", "Provider crashed");
              assert.equal((yield* readTeamChecklist(team)).revision, first.revision);
              const decision =
                scenario === "crash before approval"
                  ? approve
                  : service.requestChecklistCapExtension(scope, input);
              const stale = yield* Effect.result(decision);
              assert.equal(stale._tag, "Failure");
              if (stale._tag === "Failure") assert.include(stale.failure.message, "stale");
              const after = yield* readTeamChecklist(team);
              assert.equal(after.items[0]?.capRequest?.status, "stale");
              assert.equal(after.items[0]?.capRequest?.requestId, request.requestId);
              assert.deepEqual(after.items[0]?.capExtensions, first.items[0]?.capExtensions);
              assert.equal(harness.getDispatchCount(), 7);
              assert.include((yield* approve.pipe(Effect.flip)).message, "stale");
              assert.equal(continuationCount, 0);
              assert.deepEqual(yield* readTeamChecklist(team), after);
              const renewed = yield* service.requestChecklistCapExtension(scope, input);
              assert.notEqual(renewed.items[0]?.capRequest?.requestId, request.requestId);
              assert.equal(renewed.items[0]?.capRequest?.allowance?.fixes?.used, 5);
              return;
            }
            yield* approve;
            assert.equal(continuationCount, 1);
            const approvedReplay = yield* service.requestChecklistCapExtension(scope, input);
            assert.equal(approvedReplay.extension, "granted");
            assert.equal(approvedReplay.items[0]?.capRequest?.requestId, request.requestId);
            assert.lengthOf(approvedReplay.items[0]!.capExtensions!, 9);
            assert.equal(harness.getDispatchCount(), 7);

            const dependent = yield* service
              .delegateTask(scope, {
                role: "implementation",
                checklistItemId: "docs",
                task: "Document the parser change",
                clientRequestId: "s2-docs",
                mode: "async",
              })
              .pipe(Effect.flip);
            assert.include(dependent.message, "docs depends on S2");
            yield* mutateTeamChecklist(team, {
              action: "update",
              id: checklistItemId,
              status: "blocked",
            });
            const held = yield* requestFix(7).pipe(Effect.flip);
            assert.include(held.message, "blocked");
            assert.equal(harness.getDispatchCount(), 7);
            yield* mutateTeamChecklist(team, {
              action: "update",
              id: checklistItemId,
              status: "pending",
            });

            const attempts = yield* Effect.forEach(
              [7, 8],
              (round) =>
                requestFix(round).pipe(
                  Effect.match({
                    onFailure: (error) => ({ round, error }),
                    onSuccess: (task) => ({ round, task }),
                  }),
                ),
              { concurrency: "unbounded" },
            );
            const admitted = attempts.filter((entry) => "task" in entry);
            const rejected = attempts.filter((entry) => "error" in entry);
            assert.lengthOf(admitted, 1);
            assert.lengthOf(rejected, 1);
            assert.deepEqual(rejected[0]?.error.cap, { ...blocked, count: 7, limit: 7 });
            const replay = yield* requestFix(admitted[0]!.round);
            assert.equal(replay.taskId, admitted[0]!.task.taskId);
            const spent = yield* requestFix(9).pipe(Effect.flip);
            assert.include(spent.message, "(9/9)");
            assert.deepEqual(spent.cap, {
              ...blocked,
              count: 7,
              limit: 7,
            });
            const next = yield* service.requestChecklistCapExtension(scope, input);
            assert.equal(next.extension, "awaiting_user");
            assert.notEqual(next.items[0]?.capRequest?.requestId, request.requestId);
            assert.deepEqual(next.items[0]?.capRequest?.allowance, {
              extensions: { used: 9, limit: 9, proposedLimit: 10 },
              reviews: { used: 1, limit: 12, proposedLimit: 12 },
              fixes: { used: 7, limit: 7, proposedLimit: 8 },
            });
            assert.lengthOf(next.items[0]!.capExtensions!, 9);
            yield* service.decideChecklistCapExtension({
              threadId: parentThreadId,
              checklistItemId,
              requestId: next.items[0]!.capRequest!.requestId,
              decision: "approve",
            });
            harness.settleTask(replay.taskId, "completed", "Implemented.");
            yield* mutateTeamChecklist(team, {
              action: "update",
              id: checklistItemId,
              status: "pending",
            });
            const eighth = yield* requestFix(9);
            harness.settleTask(eighth.taskId, "completed", "Implemented.");
            yield* mutateTeamChecklist(team, {
              action: "update",
              id: checklistItemId,
              status: "pending",
            });
            const absolute = yield* requestFix(10).pipe(Effect.flip);
            assert.deepEqual(absolute.cap, { ...blocked, count: 8, limit: 8 });
            assert.notInclude(absolute.message, "extend_cap");
            const impossible = yield* service
              .requestChecklistCapExtension(scope, { ...input, reason: "One more fix" })
              .pipe(Effect.flip);
            assert.include(impossible.message, "total delegation ceilings");
            assert.equal(harness.getDispatchCount(), 9);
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
          for (let round = 1; round <= 3; round += 1) {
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
          assert.deepEqual(blocked.cap, { kind: "fix", checklistItemId, count: 4, limit: 4 });
          assert.equal(harness.getDispatchCount(), 6);
        }).pipe(Effect.provide(Layer.fresh(harness.serviceLayer)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("blocks a fifth fix after an independent FAIL across parent runs", () =>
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
          for (let round = 3; round <= 4; round += 1) {
            const next = yield* delegateImplementation(`fix-${round}`);
            yield* completeImplementation(next.taskId);
          }
          return { firstFix: first.taskId, secondFix: second.taskId };
        }).pipe(Effect.provide(harness.serviceLayer));

        harness.advanceParentTurn();
        yield* Effect.gen(function* () {
          const blocked = yield* delegateImplementation("fix-5").pipe(Effect.flip);
          assert.deepEqual(blocked.cap, { kind: "fix", checklistItemId, count: 4, limit: 4 });
          assert.include(blocked.message, "may self-extend once");
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const handoffOnly = yield* service
            .delegateTask(scope, {
              role: "implementation",
              handoffTaskIds: [firstFix],
              task: "Implement one more parser fix.",
              mode: "async",
              clientRequestId: "fix-5-handoff",
            })
            .pipe(Effect.flip);
          assert.deepEqual(handoffOnly.cap, blocked.cap);
          assert.equal((yield* delegateImplementation("fix-two")).taskId, secondFix);
          assert.equal(harness.getDispatchCount(), 6);
          const unrelated = yield* delegateImplementation("other-original", "other-item");
          assert.isString(unrelated.taskId);

          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          yield* approveChecklistCap(scratchpadScope, {
            checklistItemId,
            reason: "Approved one more fix",
            reviewIncrement: 0,
            fixIncrement: 1,
          });
          const fifth = yield* delegateImplementation("fix-5");
          harness.settleTask(fifth.taskId, "completed", "Implemented.");
          for (let attempt = 0; attempt < 3; attempt += 1) {
            yield* recordChecklistVerificationAttempt(scratchpadScope, {
              id: checklistItemId,
              passed: false,
              rootErrorSignature: "parser regression",
            });
          }
          yield* approveChecklistCap(scratchpadScope, {
            checklistItemId,
            reason: "Approved a further fix",
          });
          const stillTripped = yield* delegateImplementation("fix-6").pipe(Effect.flip);
          assert.include(stillTripped.message, "circuit breaker tripped");
          assert.isUndefined(stillTripped.cap);
          assert.equal(harness.getDispatchCount(), 8);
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
          for (const id of Array.from({ length: 4 }, (_, i) => `fix-${i + 1}`)) {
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
          assert.deepEqual(blockedCap, { kind: "fix", checklistItemId, count: 4, limit: 4 });
          assert.equal(harness.getDispatchCount(), 6);

          for (const id of Array.from({ length: 5 }, (_, i) => `followup-review-${i + 1}`)) {
            const review = yield* delegate("review", id);
            harness.settleTask(review.taskId, "completed", "Verdict: PASS");
          }
          const reviewCap = yield* delegate("review", "excess-review").pipe(Effect.flip);
          assert.deepEqual(reviewCap.cap, {
            kind: "review",
            checklistItemId,
            count: 6,
            limit: 6,
          });
          const ordinary = yield* delegate("implementation", "ordinary-after-genuine-pass");
          const context = yield* readTeamDelegatedTaskContext(scratchpadScope, ordinary.taskId);
          assert.isNull(context?.fixForReviewTaskId);
          assert.equal(harness.getDispatchCount(), 12);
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
          for (const id of Array.from({ length: 4 }, (_, i) => `fix-${i + 1}`)) {
            const fix = yield* delegate("implementation", id);
            harness.settleTask(fix.taskId, "completed", "Implemented.");
            yield* resetItem;
          }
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
          assert.deepEqual(blockedCap, { kind: "fix", checklistItemId, count: 4, limit: 4 });
          assert.equal(harness.getDispatchCount(), 6);

          for (const id of Array.from({ length: 4 }, (_, i) => `followup-review-${i + 1}`)) {
            const review = yield* delegate("review", id);
            harness.settleTask(review.taskId, "completed", "Verdict: PASS");
          }
          const reviewCap = yield* delegate("review", "excess-slot").pipe(Effect.flip);
          assert.deepEqual(reviewCap.cap, {
            kind: "review",
            checklistItemId,
            count: 6,
            limit: 6,
          });
          const ordinary = yield* delegate("implementation", "ordinary-after-genuine-pass");
          const context = yield* readTeamDelegatedTaskContext(scratchpadScope, ordinary.taskId);
          assert.isNull(context?.fixForReviewTaskId);
          assert.equal(harness.getDispatchCount(), 11);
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
            ...Array.from({ length: 3 }, (_, i) => ({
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
          assert.deepEqual(blockedCap, { kind: "fix", checklistItemId, count: 4, limit: 4 });
          assert.equal(harness.getDispatchCount(), 5);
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
            for (const requestId of Array.from({ length: 4 }, (_, i) => `fix-${i + 1}`)) {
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
                cap: { kind: "fix", checklistItemId, count: 4, limit: 4 },
                localDispatches: 5,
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
            for (let round = 1; round <= 4; round += 1) {
              const fix = yield* service.delegateTask(scope, {
                role: "implementation",
                handoffTaskIds: [handoffTaskId],
                task: "Fix the parser.",
                mode: "async",
                clientRequestId: `unreadable-handoff-fix-${round}`,
              });
              harness.settleTask(fix.taskId, "completed", "Implemented.");
              if (round >= 3) handoffTaskId = fix.taskId;
            }
            yield* recordTeamCompletionReceipt(
              scratchpadScope,
              decodeCompletionReceipt({
                id: `rcpt_${handoffTaskId}`,
                taskId: handoffTaskId,
                childThreadId: ThreadId.make("thread:split-child-5"),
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
              yield* approveChecklistCap(scratchpadScope, {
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
              { localDispatches: 5, linkedDispatches: 0 },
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
              assert.deepEqual(retry.cap, { kind: "fix", checklistItemId, count: 4, limit: 4 });
              assert.equal(harness.getDispatchCount(), 5);
            } else if (route === "local") {
              const retry = yield* request;
              const context = yield* readTeamDelegatedTaskContext(scratchpadScope, retry.taskId);
              assert.isString(context?.fixForReviewTaskId);
              assert.equal(harness.getDispatchCount(), 6);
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
          for (const clientRequestId of Array.from({ length: 4 }, (_, i) => `fix-${i + 1}`)) {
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
            { localDispatches: 5, linkedDispatches: 0 },
          );
          assert.equal(blocked?.code, "orchestration_error");
          assert.match(blocked?.message ?? "", /delegation budget.*retry/i);
          assert.isUndefined(blocked?.cap);
          assert.deepEqual(yield* readTeamChecklist(scratchpadScope), checklistBefore);
          assert.equal(yield* fs.readFileString(contextsPath), corrupt);

          failReads = false;
          yield* fs.writeFileString(contextsPath, contextsBefore);
          const retry = yield* request.pipe(Effect.flip);
          assert.deepEqual(retry.cap, { kind: "fix", checklistItemId, count: 4, limit: 4 });
          assert.deepEqual(
            { localDispatches: harness.getDispatchCount(), linkedDispatches },
            { localDispatches: 5, linkedDispatches: 0 },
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
          const review = yield* delegate("review", "same-time-next-fail");
          harness.settleTask(review.taskId, "completed", "Verdict: FAIL");
          const replay = yield* delegate("implementation", "same-time-ordinary");
          assert.equal(replay.taskId, ordinary);
          const first = yield* delegate("implementation", "same-time-first-fix", review.taskId);
          harness.settleTask(first.taskId, "completed", "Implemented.", {
            recordedDelegation: { title: "Parser update", prompt: "Fix it." },
          });
          for (let round = 2; round < 4; round += 1) {
            const fix = yield* delegate("implementation", `same-time-fix-${round}`, first.taskId);
            harness.settleTask(fix.taskId, "completed", "Implemented.");
          }
          const last = yield* delegate("implementation", "same-time-last-fix", first.taskId);
          const blocked = yield* delegate(
            "implementation",
            "same-time-extra-fix",
            first.taskId,
          ).pipe(Effect.match({ onSuccess: () => undefined, onFailure: (error) => error.cap }));
          assert.deepEqual(blocked, { kind: "fix", checklistItemId, count: 4, limit: 4 });
          const scratchpadScope = yield* teamScratchpadScope(parentThreadId);
          const ordinaryContext = yield* readTeamDelegatedTaskContext(scratchpadScope, ordinary);
          const fixContext = yield* readTeamDelegatedTaskContext(scratchpadScope, last.taskId);
          assert.isUndefined(ordinaryContext?.ownerRole);
          assert.isNull(ordinaryContext?.fixForReviewTaskId);
          assert.isUndefined(fixContext?.ownerRole);
          assert.isUndefined(fixContext?.checklistItemId);
          assert.equal(fixContext?.fixForReviewTaskId, review.taskId);
          assert.equal(harness.getDispatchCount(), 8);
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
            for (const requestId of Array.from({ length: 4 }, (_, i) => `fix-${i + 1}`)) {
              const fix = yield* delegate("implementation", requestId);
              harness.settleTask(fix.taskId, "completed", "Implemented.");
              yield* mutateTeamChecklist(scratchpadScope, {
                action: "update",
                id: checklistItemId,
                status: "pending",
              });
            }

            const first = yield* delegate("review", "first-tied-review");
            const second = yield* delegate("review", "second-tied-review");
            const completedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(baseTime) + 7_500);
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
            assert.deepEqual(blockedCap, { kind: "fix", checklistItemId, count: 4, limit: 4 });
            assert.equal(harness.getDispatchCount(), 7);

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

            const patch = yield* sealedImplementation(harness, "item-err-plus-fail", "parser-fix");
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
              handoffTaskIds: [patch],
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
              handoffTaskIds: [patch],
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
                handoffTaskIds: [patch],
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

  it.effect("enforces the handoff-only six-pass ceiling locally and on linked environments", () =>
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
                id: "item-handoff-review-cap",
                text: "Handoff-only six-pass ceiling check",
                status: "pending",
              },
            ],
          });

          const coderAtCap = yield* service.delegateTask(scope, {
            role: "implementation",
            checklistItemId: "item-handoff-review-cap",
            task: "Implement six-pass item",
            mode: "async",
            clientRequestId: "ho-coder-cap",
          });
          harness.settleTask(coderAtCap.taskId, "completed", "Done.");

          for (let pass = 1; pass <= 6; pass += 1) {
            const rev = yield* service.delegateTask(scope, {
              role: "review",
              handoffTaskIds: [coderAtCap.taskId],
              task: `Review review-cap ${pass}`,
              mode: "async",
              clientRequestId: `ho-rev-cap-${pass}`,
            });
            harness.settleTask(rev.taskId, "completed", `Verdict: FAIL\n- Issue ${pass}`);
          }

          const capBlocked = yield* service
            .delegateTask(scope, {
              role: "review",
              handoffTaskIds: [coderAtCap.taskId],
              task: "Review pass 7",
              mode: "async",
              clientRequestId: "ho-rev-cap-7",
            })
            .pipe(Effect.flip);
          assert.equal(capBlocked.code, "invalid_request");
          assert.include(capBlocked.message, "limit: 6");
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
            count: 6,
            limit: 6,
          });
          assert.equal(remoteDispatches, 0);
          assert.equal(harness.getDispatchCount(), MAX_ITEM_REVIEW_PASSES + 1);
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
