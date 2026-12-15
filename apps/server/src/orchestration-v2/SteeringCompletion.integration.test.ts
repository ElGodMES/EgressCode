import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import * as WorkspaceLease from "../workspace/workspaceLease.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { assert, it } from "@effect/vitest";
import * as TestClock from "effect/testing/TestClock";
import {
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  MessageId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type RunId,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { checkpointWorkspace } from "@egresscode/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@egresscode/provider-core/server/ProviderContinuationRequests";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type { ProviderInstance } from "@egresscode/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

it.effect.each(
  (
    [
      [false, "during delivery"],
      [false, "before acknowledgment"],
      [false, "before dispatch"],
      [false, "after queued model disappears"],
      [false, "at explicit restart"],
      [false, "at unavailable restart"],
      [false, "at unavailable queued restart"],
      [false, "after prepared checkout changes"],
      [false, "at prepared release"],
      [false, "at available prepared release"],
      [false, "after delivery"],
      [true, "after delivery"],
      [true, "without native steering"],
      [true, "with interrupting native steering"],
      [true, "settled only"],
      [false, "during continuation"],
      ["question", "during delivery"],
    ] as const
  ).map(([kind, timing]) => ({
    mailbox: kind === true,
    question: kind === "question",
    timing,
    label:
      kind === "question" ? "delegated task question" : kind ? "mailbox notification" : "steering",
  })),
)("delivers $label when completion wins $timing", ({ mailbox, question, timing }) =>
  Effect.gen(function* () {
    const repository = yield* checkpointWorkspace(
      `steering-completion-${timing.replaceAll(" ", "-")}`,
    );
    const boundCheckout = timing === "after prepared checkout changes";
    const adapterEntered = yield* Deferred.make<void>();
    const acceptPrompt = yield* Deferred.make<void>();
    let gateAcceptance = false;
    const checkout = boundCheckout
      ? (yield* Path.Path.pipe(Effect.provide(NodeServices.layer))).join(repository, "Prepared")
      : repository;
    const cwd = boundCheckout
      ? (yield* HostProcess.isWindows)
        ? checkout.replace(/Prepared$/, "prepared")
        : `${checkout}/.`
      : repository;
    const git = (args: string[]) =>
      VcsProcess.VcsProcess.use((vcs) =>
        vcs.run({
          operation: "test.checkout",
          command: "git",
          cwd: repository,
          args,
        }),
      ).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provide(NodeServices.layer))));
    if (boundCheckout) yield* git(["worktree", "add", "-b", "prepared", checkout]);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const prepared =
      boundCheckout ||
      timing === "at prepared release" ||
      timing === "at available prepared release";
    const restartRequested =
      timing === "at explicit restart" ||
      timing === "at unavailable restart" ||
      timing === "at unavailable queued restart";
    const secondInstance = ProviderInstanceId.make("claudeAgent");
    const teamTwoLead: ModelSelection = {
      instanceId:
        prepared || restartRequested || timing === "after queued model disappears"
          ? secondInstance
          : instanceId,
      model: "second-lead",
      options: [{ id: "effort", value: "high" }],
    };
    const currentWorker: ModelSelection = {
      ...modelSelection,
      options: [{ id: "effort", value: "high" }],
    };
    let interrupts = 0;
    const catalogModels = (available: boolean) =>
      [modelSelection, ...(available ? [teamTwoLead] : [])].map(({ model }) => ({
        slug: model,
        name: model,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select" as const,
              options: [{ id: "high", label: "High" }],
            },
          ],
        },
      }));
    const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
    const steerSelections: Array<ModelSelection | undefined> = [];
    let teamTwoAvailable = true;
    const steerEntered = yield* Deferred.make<void>();
    const rejectSteer = yield* Deferred.make<void>();
    let steerCalls = 0;
    const capabilities = {
      ...CodexProviderCapabilitiesV2,
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        supportsSteeringByInterruptRestart:
          timing !== "at unavailable queued restart" &&
          (restartRequested ||
            CodexProviderCapabilitiesV2.turns.supportsSteeringByInterruptRestart),
        supportsActiveSteering: timing !== "without native steering",
        activeSteeringInterruptsTools: timing === "with interrupting native steering",
      },
    };
    const adapterFor = (
      instanceId: ProviderInstanceId,
    ): ProviderAdapter.ProviderAdapterV2["Service"] => ({
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          return {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${instanceId}:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Effect.gen(function* () {
                if (gateAcceptance) {
                  yield* Deferred.succeed(adapterEntered, undefined);
                  yield* Deferred.await(acceptPrompt);
                }
                started.push(turn);
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: (turn) =>
              Effect.gen(function* () {
                steerSelections.push(turn.modelSelection);
                steerCalls += 1;
                if (timing === "after delivery" || timing === "during continuation") return;
                yield* Deferred.succeed(steerEntered, undefined);
                yield* Deferred.await(rejectSteer);
                if (timing === "before acknowledgment") return;
                return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  cause: "turn already completed",
                });
              }),
            interruptTurn: ({ providerTurnId, providerThread }) =>
              Effect.gen(function* () {
                interrupts += 1;
                const turn = started[0]!;
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: providerThread.id,
                    runAttemptId: turn.attemptId,
                    nodeId: turn.rootNodeId,
                    ordinal: turn.providerTurnOrdinal,
                    nativeTurnRef: null,
                    status: "interrupted",
                    startedAt: now,
                    completedAt: now,
                  },
                });
              }),
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:steering-completion");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:steering-completion"),
        title: "Steering race",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: prepared ? null : cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("assign-teams"),
        threadId,
        agentRoleAssignments: { orchestrator: modelSelection, coder: modelSelection },
      });
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("message:first"),
          ...(!mailbox && !question ? { teamSlot: "team1" as const } : {}),
          text: "first",
          attachments: [],
          dispatchMode: prepared
            ? {
                type: "defer_start",
                ...(boundCheckout
                  ? { workspaceStrategy: { type: "worktree" as const, baseRef: "main" } }
                  : {}),
              }
            : { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(
          Effect.provideService(
            Orchestrator.WorktreeBindingProject,
            boundCheckout ? ProjectId.make("project:steering-completion") : undefined,
          ),
        );
      if (prepared) {
        const preparing = yield* orchestrator.getThreadProjection(threadId);
        const runId = preparing.runs[0]!.id;
        const binding = boundCheckout
          ? {
              projectId: preparing.thread.projectId,
              runId,
              branch: "prepared",
              root: cwd,
              repository,
            }
          : undefined;
        yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("change-prepared-team"),
            threadId,
            worktreePath: cwd,
            ...(binding ? { branch: binding.branch } : {}),
            agentRoleAssignments: { orchestrator: teamTwoLead, debugger: currentWorker },
          })
          .pipe(Effect.provideService(Orchestrator.PreparedWorktreeContext, binding));
        teamTwoAvailable = timing === "at available prepared release";
        yield* orchestrator
          .dispatch({
            type: "prepared-run.release",
            commandId: CommandId.make("release"),
            threadId,
            runId,
          })
          .pipe(
            Effect.provideService(
              Orchestrator.VerifiedReleaseCheckout,
              binding ? { ...binding, verify: () => Effect.void } : undefined,
            ),
          );
        if (!teamTwoAvailable) {
          yield* worker.drain();
          assert.lengthOf(started, 0);
          const retained = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(retained.runs[0]?.status, "queued");
          assert.isTrue(retained.runs[0]?.queueHeld);
          assert.isTrue(
            retained.turnItems.some(
              (item) => item.type === "error" && item.failure.message.includes("Team 1"),
            ),
          );
          assert.equal(retained.messages[0]?.text, "first");
          teamTwoAvailable = true;
          if (binding) {
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("switch-checkout"),
              threadId,
              branch: "another-checkout",
            });
          }
          yield* orchestrator.dispatch({
            type: "queued-run.start",
            commandId: CommandId.make("retry-release"),
            threadId,
            runId,
          });
        }
        yield* worker.drain();
        if (binding) {
          assert.lengthOf(started, 0);
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(held.runs[0]?.status, "queued");
          assert.isTrue(held.runs[0]?.queueHeld);
          assert.isTrue(
            held.visibleTurnItems.some(
              ({ item }) =>
                item.type === "error" &&
                item.failure.retryable &&
                item.failure.message.includes("checkout"),
            ),
          );
          assert.isEmpty(held.checkpointScopes);
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("restore-binding"),
            threadId,
            branch: binding.branch,
          });
          yield* git(["-C", cwd, "switch", "-c", "moved-on-disk"]);
          const retry = (id: string) =>
            orchestrator.dispatch({
              type: "queued-run.start",
              commandId: CommandId.make(id),
              threadId,
              runId,
            });
          yield* retry("retry-changed-branch");
          yield* worker.drain();
          assert.lengthOf(started, 0);
          assert.isTrue((yield* orchestrator.getThreadProjection(threadId)).runs[0]?.queueHeld);
          yield* git(["-C", cwd, "switch", binding.branch]);
          yield* retry("retry-restored-checkout");
          const beforeWorker = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(beforeWorker.runs[0]?.status, "starting");
          yield* git(["-C", cwd, "switch", "moved-on-disk"]);
          yield* worker.drain();
          assert.lengthOf(started, 0);
          const blocked = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(blocked.runs[0]?.status, "queued");
          assert.isTrue(blocked.runs[0]?.queueHeld);
          assert.equal(blocked.runs[0]?.queuePosition, 1);
          assert.equal(blocked.attempts[0]?.status, "pending");
          assert.equal(blocked.nodes[0]?.status, "pending");
          assert.deepEqual(blocked.messages, beforeWorker.messages);
          assert.equal(blocked.messages[0]?.teamRequestText, "first");
          assert.equal(blocked.messages[0]?.teamSlot, "team1");
          assert.isTrue(
            blocked.visibleTurnItems.some(
              ({ item }) =>
                !beforeWorker.visibleTurnItems.some((previous) => previous.item.id === item.id) &&
                item.type === "error" &&
                item.failure.retryable &&
                item.failure.message.includes("checkout"),
            ),
          );
          yield* git(["-C", cwd, "switch", binding.branch]);
          if (yield* HostProcess.isWindows) {
            const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer));
            const oldKey = yield* fs.realPath(checkout);
            const requested = yield* Deferred.make<string>();
            const acquire = WorkspaceLease.withWorkspaceLease;
            yield* retry("retry-before-checkout-rename");
            const startup = yield* acquire(
              oldKey,
              Effect.gen(function* () {
                using spy = vi.spyOn(WorkspaceLease, "withWorkspaceLease");
                spy.mockImplementation(<A, E, R>(key: string, effect: Effect.Effect<A, E, R>) => {
                  Deferred.doneUnsafe(requested, Effect.succeed(key));
                  return acquire(key, effect);
                });
                const waiting = yield* worker.drain().pipe(Effect.forkScoped);
                assert.equal(yield* Deferred.await(requested), oldKey);
                yield* fs.rename(checkout, cwd);
                assert.notEqual(yield* fs.realPath(cwd), oldKey);
                return waiting;
              }),
            );
            yield* Fiber.join(startup);
            const retained = yield* orchestrator.getThreadProjection(threadId);
            assert.lengthOf(started, 0, "a changed canonical lease must hold startup");
            assert.isTrue(retained.runs[0]?.queueHeld);
            assert.deepEqual(retained.messages, beforeWorker.messages);
            yield* fs.rename(cwd, checkout);
          }
          gateAcceptance = true;
          yield* retry("retry-after-startup-hold");
          const startup = yield* worker.drain().pipe(Effect.forkChild);
          yield* Deferred.await(adapterEntered);
          let acceptedAtSwitch: number | undefined;
          const workflow = yield* Effect.gen(function* () {
            const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
            const fs = yield* FileSystem.FileSystem;
            const handle = yield* registry.resolve({ cwd: checkout });
            const canonical = yield* fs.realPath(handle.repository.rootPath);
            assert.notEqual(canonical, cwd);
            // Resolve I/O up front so the fork reaches the lease before we open the adapter gate.
            return yield* GitWorkflowService.make.pipe(
              Effect.provideService(VcsDriverRegistry.VcsDriverRegistry, {
                ...registry,
                resolve: () => Effect.succeed(handle),
              }),
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                realPath: (root) =>
                  root === handle.repository.rootPath
                    ? Effect.succeed(canonical)
                    : fs.realPath(root),
              }),
              Effect.updateService(GitVcsDriver.GitVcsDriver, (driver) => ({
                ...driver,
                switchRef: (input) =>
                  Effect.suspend(() => {
                    acceptedAtSwitch = started.length;
                    return driver.switchRef(input);
                  }),
              })),
            );
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(GitManager.GitManager)({}),
                GitVcsDriver.layer,
                VcsDriverRegistry.layer,
              ).pipe(
                Layer.provideMerge(
                  VcsProcess.layer.pipe(
                    Layer.provideMerge(
                      ServerConfig.layerTest(repository, { prefix: "ec-switch-lease-" }).pipe(
                        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
          const branchSwitch = yield* workflow
            .switchRef({ cwd: checkout, refName: "moved-on-disk" })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.succeed(acceptPrompt, undefined);
          yield* Fiber.join(branchSwitch);
          yield* Fiber.join(startup);
          assert.equal(acceptedAtSwitch, 1, "checkout lease released before acceptance");
          assert.lengthOf(started, 1);
          assert.equal(
            (yield* git(["-C", cwd, "branch", "--show-current"])).stdout.trim(),
            "moved-on-disk",
          );
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
            "running",
          );
        }
        assert.deepEqual(started[0]?.modelSelection, teamTwoLead);
        assert.equal(started[0]?.providerThread.providerInstanceId, secondInstance);
        assert.include(
          started[0]!.message.text,
          'model "test-model", options [{"id":"effort","value":"high"}]',
        );
        assert.include(started[0]!.message.text, 'teammateId "debugger"');
        const released = yield* orchestrator.getThreadProjection(threadId);
        if (binding) assert.equal(released.checkpointScopes[0]?.cwd, binding.root);
        assert.deepEqual(released.thread.modelSelection, teamTwoLead);
        assert.equal(released.attempts[0]?.providerInstanceId, secondInstance);
        assert.equal(released.nodes[0]?.providerThreadId, released.runs[0]?.providerThreadId);
        assert.equal(
          released.checkpointScopes[0]?.providerThreadId,
          released.runs[0]?.providerThreadId,
        );
        return;
      }
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const first = started[0]!;
      const messageId = MessageId.make("message:steering");
      const taskId = NodeId.make("task:mailbox");
      if (restartRequested) {
        teamTwoAvailable = timing === "at explicit restart";
        const restart = orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart-selected-team"),
          threadId,
          messageId,
          teamSlot: "team2",
          text: "restart with this team",
          attachments: [],
          dispatchMode: { type: "restart_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        if (!teamTwoAvailable) {
          const error = yield* restart.pipe(Effect.flip);
          assert.include(String(error.cause), "Team 2");
          yield* worker.drain();
          assert.equal(interrupts, 0);
          assert.lengthOf(started, 1);
          const retained = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(retained.runs[0]?.activeAttemptId, first.attemptId);
          assert.equal(retained.runs[0]?.status, "running");
        } else {
          yield* restart;
          yield* worker.drain();
          assert.equal(interrupts, 1);
          assert.deepEqual(started[1]?.modelSelection, teamTwoLead);
          assert.equal(started[1]?.providerThread.providerInstanceId, secondInstance);
        }
        return;
      }
      if (mailbox) {
        const sink = yield* EventSink.EventSinkV2;
        const current = yield* orchestrator.getThreadProjection(threadId);
        const parentRun = current.runs.find((run) => run.id === first.runId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("mailbox:cohort"),
              type: "run.updated",
              threadId,
              runId: first.runId,
              occurredAt: now,
              payload: {
                ...parentRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId, taskIds: [taskId] },
                },
              },
            },
            {
              id: EventId.make("mailbox:task"),
              type: "subagent.updated",
              threadId,
              runId: first.runId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: first.runId,
                parentNodeId: first.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Do background work",
                title: "Background test",
                model: null,
                completionWake: timing === "settled only" ? "settled_only" : "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      }
      if (question || (!mailbox && timing === "after delivery")) {
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
      }
      const requestText =
        timing === "after queued model disappears"
          ? "Keep this example literally:\n\nTeammates:\n- example\n\nUser request:\n\nfix the popover"
          : "fix the popover";
      const dispatchSteer = orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: requestText,
        ...(!mailbox && !question
          ? { teamSlot: timing === "during continuation" ? null : ("team2" as const) }
          : {}),
        attachments: [
          {
            type: "image",
            id: "steering-screenshot",
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 10,
          },
        ],
        dispatchMode:
          mailbox ||
          question ||
          timing === "during continuation" ||
          timing === "after queued model disappears"
            ? { type: "queue_after_active" }
            : { type: "steer_active", targetRunId: first.runId },
        createdBy: mailbox || question ? "agent" : "user",
        creationSource: mailbox || question ? "server" : "web",
        ...(question
          ? {
              notification: {
                source: { kind: "delegated_task", taskIds: [taskId] },
                outcome: "updated",
                summary: "Delegated task has a question",
              },
            }
          : {}),
        ...(mailbox
          ? {
              delegatedCompletion: {
                parentRunId: first.runId,
                generation: 1,
                taskIds: [taskId],
              },
            }
          : {}),
      });
      if (timing !== "before dispatch") yield* dispatchSteer;
      if (timing === "after queued model disappears") {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("change-queued-worker"),
          threadId,
          agentRoles: [
            { id: "orchestrator", label: "Lead", fallbackModelSelection: teamTwoLead },
            { id: "coder", label: "Worker", fallbackModelSelection: currentWorker },
          ],
        });
        teamTwoAvailable = false;
      }
      if (timing === "during continuation") {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const queued = projection.runs.find((row) => row.userMessageId === messageId)!;
        assert.equal(queued.status, "queued");
        assert.isNull(projection.messages.find((row) => row.id === messageId)?.teamSlot);
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote-steer"),
          threadId,
          queuedRunId: queued.id,
          targetRunId: first.runId,
        });
        const turn = projection.providerTurns[0]!;
        const failed = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "failed",
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(failed);
        yield* worker.drain();
        assert.equal(steerCalls, 1);
        assert.lengthOf(started, 1);
        const continued = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(continued.runs[0]?.status, "running");
        const opening = continued.messages.find((row) => row.id === first.message.messageId);
        assert.isNull(opening?.acceptedTeamSteer?.slot);
        assert.equal(
          continued.messages.find((message) => message.id === messageId)?.runId,
          first.runId,
        );
        return;
      }
      if (timing === "after delivery") yield* worker.drain();
      if (!mailbox && !question) {
        const snapshot = yield* orchestrator.getThreadProjection(threadId);
        const opening = snapshot.messages.find((row) => row.id === first.message.messageId);
        assert.equal(opening?.teamSlot, "team1");
        assert.equal(
          opening?.acceptedTeamSteer?.slot,
          timing === "after delivery" ? "team2" : undefined,
        );
        if (timing === "after delivery") {
          assert.deepEqual(steerSelections, [undefined]);
          assert.deepEqual(snapshot.thread.modelSelection, composerSelection);
          assert.deepEqual(
            snapshot.runs.find((run) => run.id === first.runId)?.modelSelection,
            modelSelection,
          );
          const singleAgentId = MessageId.make("message:single-agent");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("single-agent"),
            threadId,
            messageId: singleAgentId,
            text: "Continue on your own.",
            attachments: [],
            teamSlot: null,
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const prior = (yield* outbox.listByCommandId(CommandId.make("steer"))).find(
            (effect) => effect.request.type === "provider-turn.steer",
          )!;
          yield* outbox.enqueue([
            {
              id: "effect:duplicate-steer-delivery",
              commandId: prior.commandId,
              threadId,
              request: prior.request,
            },
          ]);
          yield* worker.drain();
          const latest = yield* orchestrator.getThreadProjection(threadId);
          const accepted = latest.messages.find(
            (row) => row.id === first.message.messageId,
          )?.acceptedTeamSteer;
          assert.equal(accepted?.messageId, singleAgentId);
          assert.isNull(accepted?.slot);
          const echoText = "Provider snapshot of the opening message";
          const matchingEcho = yield* watch(
            (event) => event.type === "message.updated" && event.payload.text === echoText,
          );
          yield* Queue.offer(events, {
            type: "message.updated",
            driver,
            message: {
              ...opening!,
              text: echoText,
              teamSlot: undefined,
              acceptedTeamSteer: undefined,
            },
          });
          yield* Fiber.join(matchingEcho);
          const barrierId = MessageId.make("message:after-conflicting-snapshot");
          const echoed = yield* watch(
            (event) => event.type === "message.updated" && event.payload.id === barrierId,
          );
          yield* Queue.offer(events, {
            type: "message.updated",
            driver,
            message: {
              ...opening!,
              role: "assistant",
              text: "Conflicting provider snapshot",
              teamSlot: undefined,
              acceptedTeamSteer: undefined,
            },
          });
          yield* Queue.offer(events, {
            type: "message.updated",
            driver,
            message: { ...opening!, id: barrierId, role: "assistant", text: "after collision" },
          });
          yield* Fiber.join(echoed);
          const refreshed = yield* orchestrator.getThreadProjection(threadId);
          const original = refreshed.messages.find((row) => row.id === first.message.messageId);
          assert.equal(original?.text, echoText);
          assert.equal(original?.role, "user");
          assert.equal(original?.runId, first.runId);
          assert.equal(original?.teamSlot, "team1");
          assert.deepEqual(original?.acceptedTeamSteer, accepted);
          const history = yield* orchestrator
            .streamStoredEventsFrom({ threadId, eventType: "message.updated" })
            .pipe(
              Stream.map((stored) => stored.event),
              Stream.filter((event) => event.type === "message.updated"),
              Stream.map((event) => event.payload),
              Stream.takeUntil((message) => message.id === barrierId),
              Stream.filter((message) => message.id === first.message.messageId),
              Stream.runCollect,
            );
          assert.isTrue(history.every((message) => message.role === "user"));
          assert.deepEqual(history.at(-1)?.acceptedTeamSteer, accepted);
        }
      }
      const delivery =
        timing === "during delivery" || timing === "before acknowledgment"
          ? yield* worker.runOnce().pipe(Effect.forkScoped)
          : null;
      if (delivery !== null) yield* Deferred.await(steerEntered);
      const completed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "waiting",
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const turn = projection.providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(completed);
      if (delivery !== null) {
        yield* Deferred.succeed(rejectSteer, undefined);
        yield* Fiber.join(delivery);
      }
      if (timing === "before acknowledgment") {
        const settled = yield* orchestrator.getThreadProjection(threadId);
        assert.isUndefined(
          settled.messages.find((row) => row.id === first.message.messageId)?.acceptedTeamSteer,
        );
        assert.lengthOf(settled.runs, 1);
        return;
      }
      if (delivery !== null && !question) {
        const requeued = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(requeued.runs.some((run) => run.status === "queued"));
        assert.isFalse(
          requeued.visibleTurnItems.some(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ),
          "a steer that fell back to the queue must not appear delivered",
        );
        const item = requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === messageId,
        );
        assert.equal(item?.status, "pending");
        assert.isNull(item?.startedAt);
        assert.isNull(item?.completedAt);
      }
      if (timing === "before dispatch") yield* dispatchSteer;
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      if (timing === "after queued model disappears") {
        const held = yield* orchestrator.getThreadProjection(threadId);
        const run = held.runs.find((candidate) => candidate.userMessageId === messageId)!;
        assert.equal(started.length, 1);
        assert.equal(run.status, "queued");
        assert.isTrue(run.queueHeld);
        assert.equal(held.messages.find((message) => message.id === messageId)?.text, requestText);
        assert.isTrue(
          held.visibleTurnItems.some(
            ({ item }) =>
              item.runId === run.id &&
              item.type === "error" &&
              item.failure.message.includes("Team 2"),
          ),
        );
        teamTwoAvailable = true;
        yield* orchestrator.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make("retry-team"),
          threadId,
          runId: run.id,
        });
        yield* worker.drain();
      }
      if (timing === "after delivery") {
        assert.equal(steerCalls, mailbox ? 1 : 3);
        assert.equal(started.length, 1);
        if (mailbox) {
          const delivered = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(delivered.subagents[0]?.completionDelivery?.state, "delivered");
          assert.equal(delivered.subagents[0]?.completionDelivery?.observedByRunId, null);
          assert.equal(delivered.runs[0]?.delegatedCompletion?.delivery, null);
          assert.equal(
            delivered.turnItems.filter((item) => item.type === "notification").length,
            1,
          );
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("duplicate-acceptance"),
            threadId,
            messageId,
          });
          yield* worker.drain();
          assert.equal(steerCalls, 1);
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("read-result"),
            parentThreadId: threadId,
            taskId,
            observedByRunId: first.runId,
          });
          const acknowledged = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(acknowledged.subagents[0]?.completionDelivery?.state, "acknowledged");
        }
        return;
      }
      assert.equal(started.length, 2);
      assert.equal(started[1]?.message.messageId, messageId);
      if (mailbox) assert.include(started[1]?.message.text ?? "", String(taskId));
      else assert.isTrue(started[1]?.message.text.endsWith(requestText));
      assert.deepEqual(started[1]?.message.attachments, [
        {
          type: "image",
          id: "steering-screenshot",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 10,
        },
      ]);
      assert.equal(steerCalls, timing === "during delivery" ? 1 : 0);
      const final = yield* orchestrator.getThreadProjection(threadId);
      if (!mailbox && !question) {
        assert.isUndefined(
          final.messages.find((row) => row.id === first.message.messageId)?.acceptedTeamSteer,
        );
        assert.equal(final.messages.find((row) => row.id === messageId)?.teamSlot, "team2");
        assert.deepEqual(started[1]?.modelSelection, teamTwoLead);
        if (timing === "after queued model disappears") {
          const text = started[1]!.message.text;
          assert.equal(
            final.messages.find((row) => row.id === messageId)?.teamRequestText,
            requestText,
          );
          assert.include(
            text,
            'providerInstanceId "codex", model "test-model", options [{"id":"effort","value":"high"}]',
          );
          assert.notInclude(text, 'model "second-lead"');
        }
      }
      if (question) {
        assert.deepEqual(final.thread.modelSelection, composerSelection);
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
      }
      if (!mailbox && !question) {
        assert.equal(
          final.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          )?.status,
          "completed",
        );
      }
      assert.equal(final.messages.filter((message) => message.id === messageId).length, 1);
      assert.equal(
        final.messages.find((message) => message.id === messageId)?.runId,
        started[1]?.runId,
      );
      assert.equal(
        final.turnItems.filter((item) =>
          mailbox || question
            ? item.type === "notification"
            : item.type === "user_message" && item.messageId === messageId,
        ).length,
        1,
      );
      if (!mailbox && !question) {
        assert.equal(
          final.visibleTurnItems.filter(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ).length,
          1,
        );
      }
      yield* worker.drain();
      assert.equal(started.length, 2);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `steering-completion-${timing}` },
          ProviderAdapterRegistry.layerFromAdapters([
            adapterFor(instanceId),
            adapterFor(secondInstance),
          ]),
          {
            runEffectWorker: false,
            settings: {
              agentRoles: ["orchestrator", "coder"].map((id) => ({
                id,
                label: id,
                fallbackModelSelection: teamTwoLead,
              })),
            },
            providers: Effect.sync(() =>
              [instanceId, secondInstance].map((instanceId) => ({
                instanceId,
                driver,
                enabled:
                  instanceId !== secondInstance ||
                  timing !== "at unavailable queued restart" ||
                  teamTwoAvailable,
                installed: true,
                version: null,
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: "2026-01-01T00:00:00.000Z",
                models: prepared ? catalogModels(true) : catalogModels(teamTwoAvailable),
                ...(prepared
                  ? {
                      workspaceSnapshots: [
                        {
                          cwd,
                          checkedAt: "2026-01-01T00:00:00.000Z",
                          slashCommands: [],
                          skills: [],
                          models: catalogModels(teamTwoAvailable),
                        },
                      ],
                    }
                  : {}),
                slashCommands: [],
                skills: [],
              })),
            ),
          },
        ),
      ),
    );
  }),
);

const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};
const composerSelection = {
  ...runSelection,
  options: [...runSelection.options, { id: "fastMode", value: false }],
};

const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  name: string,
  canRestart = false,
  canSteer = true,
  interruptTurn: Effect.Effect<void> = Effect.void,
  steeringAcceptsAttachments = true,
  nativeGoals?: boolean,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> = () => Effect.void,
  extraAdapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]> = [],
) {
  const driver = ProviderDriverKind.make(nativeGoals === undefined ? "codex" : "opencode");
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
  const steered: string[] = [];
  const steeredSelections: Array<ModelSelection | undefined> = [];
  const interrupted: ProviderTurnId[] = [];
  const capabilities = {
    ...CodexProviderCapabilitiesV2,
    turns: {
      ...CodexProviderCapabilitiesV2.turns,
      supportsActiveSteering: canSteer,
      supportsSteeringByInterruptRestart: canRestart,
      activeSteeringAcceptsAttachments: steeringAcceptsAttachments,
      ...(nativeGoals === undefined ? {} : { supportsNativeGoals: nativeGoals }),
    },
  };
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const turnUpdated = (
          turn: ProviderAdapter.ProviderAdapterV2TurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* turnUpdated(turn, "running");
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: runSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
              steeredSelections.push(turn.modelSelection);
            }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupted.push(providerTurnId);
            }).pipe(
              Effect.andThen(interruptTurn),
              Effect.andThen(
                Effect.forEach(
                  started.filter(
                    (turn) =>
                      ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
                  ),
                  (turn) =>
                    turnUpdated(turn, "interrupted").pipe(
                      Effect.andThen(
                        Queue.offer(events, {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: turn.providerThread.id,
                          providerTurnId,
                          runOrdinal: turn.runOrdinal,
                          status: "interrupted",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter, ...extraAdapters]),
    { runEffectWorker: false },
  );
  const startFirstTurn = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer with changed options",
      modelSelection: runSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text: "first",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    // Ingestion checks turn ownership under this lock after committing the running turn.
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
    return threadId;
  });
  return { cwd, events, started, steered, steeredSelections, interrupted, layer, startFirstTurn };
});

it.effect.each([
  { notice: "delegated task question", goal: null, steers: true },
  { notice: "background command", goal: "active", steers: true },
  { notice: "background command", goal: null, steers: false },
] as const)(
  "a $notice notice steers into the running turn: $steers (goal $goal)",
  ({ notice, goal, steers }) =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `notice-steer-${notice.replaceAll(" ", "-")}-${goal ?? "none"}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
        if (goal !== null) {
          const providerThread = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("event:goal-active"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...providerThread, goal: { objective: "Ship it", status: goal } },
              },
            ],
          });
        }
        const messageId = MessageId.make("message:notice");
        const notification =
          notice === "delegated task question"
            ? {
                source: {
                  kind: "delegated_task" as const,
                  taskIds: [NodeId.make("task:question")],
                  childThreadId: ThreadId.make("thread:question-child"),
                },
                outcome: "updated" as const,
                summary: "Delegated task has a question",
              }
            : {
                source: { kind: "command" as const },
                outcome: "completed" as const,
                summary: "Background command finished",
              };
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("notice-wake"),
          threadId,
          messageId,
          text: `${notification.summary}\nexit 0: built 12 files`,
          notification,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          steered,
          steers ? [`${notification.summary}\nexit 0: built 12 files`] : [],
        );
        assert.lengthOf(started, 1);
        assert.equal(
          after.runs.some((run) => run.status === "queued"),
          !steers,
        );
        const message = after.messages.find((candidate) => candidate.id === messageId);
        assert.deepEqual(message?.notification, notification);
        if (steers) assert.equal(message?.runId, started[0]?.runId);
        assert.deepEqual(after.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("sends a selected held message once and preserves the remaining queue order", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("send-held-message");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* Effect.forEach(["queued-first", "selected", "queued-last"], (text) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(text),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        }),
      );
      const before = yield* orchestrator.getThreadProjection(threadId);
      const selected = before.runs.find(
        (run) => run.userMessageId === MessageId.make("message:selected"),
      )!;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      // Restart recovery cancels the active run and holds every queued message.
      yield* sink.write({
        events: [
          ...before.runs.map((run) => ({
            id: EventId.make(`restart:${run.id}`),
            type: "run.updated" as const,
            threadId,
            runId: run.id,
            occurredAt: now,
            payload:
              run.status === "queued"
                ? { ...run, queueHeld: true }
                : { ...run, status: "cancelled" as const, completedAt: now },
          })),
          ...before.providerTurns.map((turn) => ({
            id: EventId.make(`restart:${turn.id}`),
            type: "provider-turn.updated" as const,
            threadId,
            occurredAt: now,
            payload: { ...turn, status: "cancelled" as const, completedAt: now },
          })),
        ],
      });
      const command = {
        type: "queued-run.start" as const,
        commandId: CommandId.make("send-selected"),
        threadId,
        runId: selected.id,
      };
      yield* orchestrator.dispatch(command);
      yield* worker.drain();
      yield* orchestrator.dispatch(command);
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === selected.id)?.status, "running");
      assert.deepEqual(
        started.map((input) => input.message.text),
        ["first", "selected"],
      );
      assert.equal(started[1]?.runId, selected.id);
      assert.equal(started[1]?.message.messageId, selected.userMessageId);
      assert.deepEqual(started[1]?.modelSelection, runSelection);
      assert.deepEqual(steered, []);
      assert.lengthOf(
        after.messages.filter((message) => message.id === selected.userMessageId),
        1,
      );
      assert.deepEqual(
        after.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        [MessageId.make("message:queued-first"), MessageId.make("message:queued-last")],
      );
      assert.isFalse(after.runs.some((run) => run.status === "queued" && run.queueHeld));
      const duplicate = yield* orchestrator
        .dispatch({
          ...command,
          commandId: CommandId.make("send-selected-again"),
        })
        .pipe(Effect.flip);
      assert.equal(duplicate._tag, "OrchestratorDispatchError");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(
  (["preparing", "starting", "running"] as const).flatMap((status) =>
    [false, true].map((direct) => ({ status, direct })),
  ),
)("delivers a deferred steer for a $status run (direct: $direct)", ({ status, direct }) =>
  Effect.gen(function* () {
    const restarting = status === "starting" && !direct;
    const { started, steered, layer, startFirstTurn, events } = yield* nextTurnSelectionHarness(
      `deferred-steer-${status}-${direct}`,
      restarting,
      !restarting,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const turn = before.providerTurns[0]!;
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("setup-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status },
          },
          {
            id: EventId.make("setup-turn"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: { ...turn, status: "pending" },
          },
        ],
      });
      if (status === "preparing" && !direct) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("edited-steer"),
          threadId,
          messageId: MessageId.make("message:edited-steer"),
          text: "edit this steer",
          attachments: [],
          deliveryIntent: "steer",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const edited = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make("message:edited-steer"),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit-steer-to-compact"),
          threadId,
          runId: edited.id,
          text: "/compact",
        });
      }
      if (direct) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("earlier-queue"),
          threadId,
          messageId: MessageId.make("message:earlier-queue"),
          text: "earlier queued selection",
          modelSelection: composerSelection,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue"),
        threadId,
        messageId: MessageId.make("message:steer-after-setup"),
        text: "steer after setup",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...(direct ? { deliveryIntent: "steer" as const } : {}),
        createdBy: "user",
        creationSource: "web",
      });
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === MessageId.make("message:steer-after-setup"),
      )!;
      assert.deepEqual(queued.modelSelection, runSelection);
      for (const text of ["/compact", "/logout"]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`queue-${text}`),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const maintenance = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make(`message:${text}`),
        )!;
        const error = yield* orchestrator
          .dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make(`promote-${text}`),
            threadId,
            queuedRunId: maintenance.id,
            targetRunId: run.id,
          })
          .pipe(Effect.flip);
        assert.equal(error._tag, "OrchestratorDispatchError");
      }
      const command = {
        type: "queued-message.promote-to-steer" as const,
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queued.id,
        targetRunId: run.id,
      };
      if (!direct) {
        yield* orchestrator.dispatch(command);
        yield* orchestrator.dispatch(command);
      }
      let secondQueuedId: typeof queued.id | undefined;
      if (restarting) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("second"),
          threadId,
          messageId: MessageId.make("message:second"),
          text: "second steer",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        secondQueuedId = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make("message:second"),
        )!.id;
        yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("promote-second"),
          queuedRunId: secondQueuedId,
        });
      }
      const secondReDeferred = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === secondQueuedId &&
            event.payload.status === "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const secondPromoted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === secondQueuedId &&
            event.payload.status === "cancelled",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* worker.drain();
      assert.deepEqual(steered, []);
      const promoted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === queued.id &&
            event.payload.status === "cancelled",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("ready-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: run,
          },
        ],
      });
      yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
      yield* Fiber.join(promoted);
      if (restarting) yield* Fiber.join(secondReDeferred);
      yield* worker.drain();
      if (restarting) {
        yield* Fiber.join(secondPromoted);
        yield* worker.drain();
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "steer after setup", "second steer"],
        );
      } else {
        assert.deepEqual(steered, ["steer after setup"]);
        assert.lengthOf(started, 1);
      }
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.messages.find((message) => message.id === queued.userMessageId)?.runId,
        run.id,
      );
      assert.equal(after.runs.find((candidate) => candidate.id === run.id)?.status, "running");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("force sends multiple queued messages and can force send a requeued message again", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "multiple-promoted-messages",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const queue = (text: string, commandId: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(commandId),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      for (const text of ["one", "two", "remaining"]) yield* queue(text, `queue-${text}`);
      const promote = Effect.fn("test.promote")(function* (text: string, commandId: string) {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const queued = projection.runs.find(
          (run) =>
            run.status === "queued" && run.userMessageId === MessageId.make(`message:${text}`),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(commandId),
          threadId,
          queuedRunId: queued.id,
          targetRunId: started[0]!.runId,
        });
      });
      yield* promote("one", "promote-one");
      yield* promote("two", "promote-two");
      yield* worker.drain();
      assert.deepEqual(steered, ["one", "two"]);

      // The completion-race fallback redispatches the same message into the queue.
      yield* queue("one", "requeue-one");
      const requeued = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === "message:one",
        )?.status,
        "pending",
      );
      yield* promote("one", "promote-one-again");
      yield* worker.drain();
      assert.deepEqual(steered, ["one", "two", "one"]);
      assert.lengthOf(started, 1);
      const final = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        final.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        [MessageId.make("message:remaining")],
      );
      for (const text of ["one", "two"]) {
        const items = final.turnItems.filter(
          (item) => item.type === "user_message" && item.messageId === `message:${text}`,
        );
        assert.lengthOf(items, 1);
        assert.equal(items[0]?.status, "completed");
      }
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a message queued when send now races with a running turn", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("send-queued-race");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const queued = before.runs.find((run) => run.status === "queued")!;
      const error = yield* orchestrator
        .dispatch({
          type: "queued-run.start",
          commandId: CommandId.make("send-now"),
          threadId,
          runId: queued.id,
        })
        .pipe(Effect.flip);
      yield* worker.drain();
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(started.length, 1);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(after.runs, before.runs);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #19210 a provider that can restart the turn must still steer, since restarting ends its native subagents
it.effect(
  "steers a changed turn-scoped selection into a running turn the provider could restart",
  () =>
    Effect.gen(function* () {
      const { started, steered, steeredSelections, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("steering-selection-change", true);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const steer = (id: string, selection: ModelSelection) =>
          orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(`message:${id}`),
              text: id,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.andThen(worker.drain()));

        yield* steer("steer-changed", composerSelection);
        const changed = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed"]);
        assert.equal(started.length, 1);
        assert.lengthOf(changed.attempts, 1);
        assert.equal(changed.runs[0]?.status, "running");
        assert.deepEqual(changed.runs[0]?.modelSelection, runSelection);
        assert.deepEqual(changed.thread.modelSelection, composerSelection);

        yield* steer("steer-reverted", runSelection);
        const reverted = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed", "steer-reverted"]);
        assert.lengthOf(reverted.attempts, 1);
        assert.deepEqual(reverted.thread.modelSelection, runSelection);

        const otherSelection = {
          instanceId: ProviderInstanceId.make("codex-work"),
          model: "other",
        };
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make("switched-away"),
              type: "thread.provider-switched",
              threadId,
              providerInstanceId: otherSelection.instanceId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...reverted.thread,
                providerInstanceId: otherSelection.instanceId,
                modelSelection: otherSelection,
              },
            },
          ],
        });
        yield* steer("steer-back", runSelection);
        const back = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed", "steer-reverted", "steer-back"]);
        // The adapter gets each steer's selection so it can switch the live turn, and back.
        assert.deepEqual(steeredSelections, [composerSelection, runSelection, runSelection]);
        assert.equal(back.thread.providerInstanceId, instanceId);
        assert.deepEqual(back.thread.modelSelection, runSelection);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("restarts the turn for an image when native steering takes text only", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-text-only-attachment",
      true,
      true,
      Effect.void,
      false,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const originalStart = before.runs[0]!.startedAt;
      assert.isNotNull(originalStart);
      yield* TestClock.adjust("10 seconds");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer-image"),
        threadId,
        messageId: MessageId.make("message:steer-image"),
        text: "look at this",
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make("steer-image"),
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 4,
          },
        ],
        modelSelection: runSelection,
        dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs[0]?.id, before.runs[0]?.id);
      assert.deepEqual(after.runs[0]?.startedAt, originalStart);
      assert.equal(after.attempts[0]?.status, "superseded");
      const restartedAt = yield* DateTime.now;
      assert.deepEqual(after.attempts[1]?.startedAt, restartedAt);
      assert.deepEqual(
        after.nodes.find((node) => node.id === after.runs[0]?.rootNodeId)?.startedAt,
        restartedAt,
      );
      assert.deepEqual(steered, []);
      assert.deepEqual(
        started.map((turn) => [turn.message.text, turn.message.attachments.length]),
        [
          ["first", 0],
          ["look at this", 1],
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("starts a steer that missed the turn on the saved next-turn selection", () =>
  Effect.gen(function* () {
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-selection-follow-up",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "late steer",
        attachments: [],
        modelSelection: composerSelection,
        dispatchMode: { type: "steer_active", targetRunId: first.runId },
        createdBy: "user",
        creationSource: "web",
      });
      const settled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "waiting",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(steered, []);
      assert.equal(started.length, 2);
      assert.equal(started[1]?.message.messageId, MessageId.make("message:steer"));
      assert.deepEqual(started[1]?.modelSelection, composerSelection);
      assert.deepEqual(projection.thread.modelSelection, composerSelection);
      const message = projection.turnItems.find(
        (item) =>
          item.type === "user_message" && item.messageId === MessageId.make("message:steer"),
      );
      assert.equal(message?.runId, started[1]!.runId);
      assert.isAbove(
        message!.ordinal,
        Math.max(
          ...projection.turnItems
            .filter((item) => item.runId === first.runId)
            .map((item) => item.ordinal),
        ),
      );
    }).pipe(Effect.provide(layer));
  }),
);

const declinedSteerTimings = [
  "complete",
  "stop-before-decline",
  "stop-after-decline",
  "queued-model",
  "two-steers",
] as const;

it.effect.each(declinedSteerTimings)(
  "persists a declined steer without blocking the worker: %s",
  (timing) =>
    Effect.gen(function* () {
      let beforeDecline: Effect.Effect<void> = Effect.void;
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-declined-${timing}`,
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.suspend(() => beforeDecline).pipe(
            Effect.andThen(
              Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                }),
              ),
            ),
          ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const stop = orchestrator
          .dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          })
          .pipe(Effect.asVoid, Effect.orDie);
        if (timing === "stop-before-decline") beforeDecline = stop;
        const steerSelection = { ...runSelection, model: "steer-model" };
        if (timing === "queued-model") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queued-model"),
            threadId,
            messageId: MessageId.make("message:queued-model"),
            text: "already queued",
            attachments: [],
            modelSelection: composerSelection,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          beforeDecline = Effect.forEach(["queued-later", "steer-later", "queued-last"], (id) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(`message:${id}`),
              text: id,
              attachments: [],
              dispatchMode:
                id === "steer-later"
                  ? { type: "steer_active", targetRunId: first.runId }
                  : { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "web",
            }),
          ).pipe(Effect.asVoid, Effect.orDie);
        }
        if (timing === "two-steers") {
          // The second steer arrives before the first is declined.
          beforeDecline = orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("steer-second"),
              threadId,
              messageId: MessageId.make("message:steer-second"),
              text: "second",
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: first.runId },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(
              Effect.andThen(Effect.sync(() => (beforeDecline = Effect.void))),
              Effect.asVoid,
              Effect.orDie,
            );
        }
        const messageId = MessageId.make("message:declined");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId,
          text: "follow up",
          attachments: [],
          ...(timing === "queued-model"
            ? { modelSelection: steerSelection, teamSlot: "team2" as const }
            : {}),
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const pending = yield* orchestrator.getThreadProjection(threadId);
        const queued = pending.runs.find(
          (run) => run.userMessageId === messageId && run.id !== first.runId,
        );
        const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
          CommandId.make("steer"),
        );
        assert.deepEqual(
          effects.map((effect) => [effect.request.type, effect.status]),
          [["provider-turn.steer", "succeeded"]],
        );
        assert.equal(started.length, 1);
        if (timing === "stop-before-decline") {
          assert.isUndefined(queued);
          return;
        }
        assert.equal(queued?.status, "queued");
        assert.equal(queued?.userMessageId, messageId);
        if (timing === "queued-model") {
          assert.equal(
            pending.messages.find(
              (message) => message.id === messageId && message.runId === queued?.id,
            )?.teamSlot,
            "team2",
          );
          assert.isUndefined(
            pending.messages.find((message) => message.id === first.message.messageId)
              ?.acceptedTeamSteer,
          );
          assert.deepEqual(queued?.modelSelection, steerSelection);
          assert.deepEqual(
            pending.runs
              .filter((run) => run.status === "queued")
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              )
              .map((run) => run.userMessageId),
            [
              MessageId.make("message:queued-model"),
              messageId,
              MessageId.make("message:queued-later"),
              MessageId.make("message:steer-later"),
              MessageId.make("message:queued-last"),
            ],
          );
          return;
        }
        if (timing === "two-steers") {
          assert.deepEqual(
            pending.runs
              .filter((run) => run.status === "queued")
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              )
              .map((run) => run.userMessageId),
            [messageId, MessageId.make("message:steer-second")],
          );
          return;
        }
        if (timing === "stop-after-decline") {
          yield* stop;
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(held.runs.find((run) => run.id === queued?.id)?.queueHeld, true);
          assert.equal(started.length, 1);
          return;
        }
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "waiting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = pending.providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, messageId);
        assert.equal(started[1]?.runId, queued?.id);
      }).pipe(Effect.provide(layer));
    }),
);

// regression: #26695 cancelling a Copilot prompt to steer it kills its background agents
it.effect("queues a steer until the turn ends when the provider cannot steer it", () =>
  Effect.gen(function* () {
    const { events, started, steered, interrupted, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-unsupported", false, false);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const messageId = MessageId.make("message:steer");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "follow up",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "steer",
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(steered, []);
      assert.deepEqual(interrupted, []);
      assert.equal(started.length, 1);
      assert.equal(held.runs.find((run) => run.id === first.runId)?.status, "running");
      const queued = held.runs.find((run) => run.userMessageId === messageId);
      assert.equal(queued?.status, "queued");

      const settled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "waiting",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const turn = held.providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();

      assert.deepEqual(interrupted, []);
      assert.equal(started.length, 2);
      assert.equal(started[1]?.runId, queued?.id);
      assert.equal(started[1]?.message.text, "follow up");
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #39404 a later agent message steers ahead of one queued behind /compact
it.effect("delivers agent messages queued behind /compact before a later one steers", () =>
  Effect.gen(function* () {
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "agent-order-after-compact",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const nextRunning = Effect.fn("nextRunning")(function* () {
        return yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      });
      const lock = (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(
        threadId,
        Effect.void,
      );
      const finishTurn = Effect.fn("finishTurn")(function* (index: number) {
        const turnInput = started[index]!;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
          (candidate) => candidate.runAttemptId === turnInput.attemptId,
        )!;
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === turnInput.runId &&
              (event.payload.status === "waiting" || event.payload.status === "completed"),
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: turnInput.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
      });
      yield* finishTurn(0);
      const compactRunning = yield* nextRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("compact"),
        threadId,
        messageId: MessageId.make("message:compact"),
        text: "/compact",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(compactRunning);
      yield* lock;
      const sendFromAgent = (codeword: string) =>
        Effect.gen(function* () {
          const active = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.status === "running",
          )!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send-${codeword}`),
            threadId,
            messageId: MessageId.make(`message:${codeword}`),
            text: codeword,
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: active.id },
            deliveryIntent: "auto",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make("thread:orchestrator"),
          });
          yield* worker.drain();
        });
      yield* sendFromAgent("ALPHA");
      yield* sendFromAgent("BRAVO");
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
        (run) => run.status === "queued",
      );
      assert.lengthOf(queued, 2);
      assert.deepEqual(steered, []);

      const alphaRunning = yield* nextRunning();
      yield* finishTurn(1);
      yield* Fiber.join(alphaRunning);
      yield* lock;
      assert.deepEqual(
        started.map((turn) => turn.message.text.split("\n").at(-1)),
        ["first", "/compact", "ALPHA"],
      );

      yield* sendFromAgent("CHARLIE");
      const delivered = [...steered, ...started.slice(3).map((turn) => turn.message.text)]
        .map((text) => text.split("\n").at(-1))
        .filter((text) => text === "BRAVO" || text === "CHARLIE");
      // Whatever reaches the agent so far does so in send order: CHARLIE never before BRAVO.
      assert.deepEqual(delivered, ["BRAVO", "CHARLIE"].slice(0, delivered.length));
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #33454 a steer that restarts a completion wake run left its cohort claimed forever
const restartCompletionWake = Effect.fn("restartCompletionWake")(function* (
  harness: Pick<
    Effect.Success<ReturnType<typeof nextTurnSelectionHarness>>,
    "events" | "started" | "startFirstTurn"
  >,
  siblingFinishesFirst: boolean,
  userRunBeforeWake = false,
  intentNamesTarget = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* harness.startFirstTurn;
  const watchRun = (runId: string, status: string) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status === status,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const watchTurnRunning = (ordinal: number) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.ordinal === ordinal,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const finishTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
    Effect.gen(function* () {
      const providerTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
        (candidate) => candidate.runAttemptId === turn.attemptId,
      )!;
      const settled = yield* watchRun(turn.runId, "waiting");
      yield* Queue.offer(harness.events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          ...providerTurn,
          status: "completed",
          completedAt: yield* DateTime.now,
        },
      });
      yield* Queue.offer(harness.events, {
        type: "turn.terminal",
        driver,
        providerThreadId: providerTurn.providerThreadId,
        providerTurnId: providerTurn.id,
        runOrdinal: turn.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
    });

  const origin = harness.started[0]!;
  const firstTaskId = NodeId.make("task:steered-wake-first");
  const siblingTaskId = NodeId.make("task:steered-wake-sibling");
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [firstTaskId, siblingTaskId].map((taskId) => ({
      id: EventId.make(`event:seed:${taskId}`),
      type: "subagent.updated" as const,
      threadId,
      runId: origin.runId,
      nodeId: taskId,
      occurredAt: now,
      payload: {
        id: taskId,
        threadId,
        runId: origin.runId,
        parentNodeId: origin.rootNodeId,
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId: instanceId,
        providerThreadId: null,
        childThreadId: null,
        remoteChild: {
          environmentId: EnvironmentId.make("environment:box"),
          threadId: ThreadId.make(`thread:remote:${taskId}`),
          label: "box",
        },
        nativeTaskRef: null,
        prompt: "Do background work",
        title: null,
        model: null,
        completionWake: "always" as const,
        completionDelivery: { state: "pending" as const, observedByRunId: null },
        status: "running" as const,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    })),
  });
  yield* finishTurn(origin);
  // The wake queues behind a user run that started after the origin run finished.
  if (userRunBeforeWake) {
    const userRunning = yield* watchTurnRunning(2);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:user-run"),
      threadId,
      messageId: MessageId.make("message:user-run"),
      text: "unrelated question",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(userRunning);
  }

  const completeTask = (taskId: NodeId) =>
    orchestrator.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make(`command:remote-complete:${taskId}`),
      parentThreadId: threadId,
      taskId,
      status: "completed",
      result: `${taskId} finished`,
      stoppedThere: "ran-out",
    });
  yield* completeTask(firstTaskId);
  const firstDelivery = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (run) => run.id === origin.runId,
  )!.delegatedCompletion!.delivery!;
  assert.deepEqual(firstDelivery.taskIds, [firstTaskId]);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:first-wake"),
    threadId,
    messageId: firstDelivery.messageId,
    text: "Delegated task completed",
    attachments: [],
    modelSelection: runSelection,
    dispatchMode: { type: "queue_after_active" },
    delegatedCompletion: {
      parentRunId: origin.runId,
      generation: firstDelivery.generation,
      taskIds: firstDelivery.taskIds,
    },
    createdBy: "agent",
    creationSource: "server",
  });
  const wakeOrdinal = userRunBeforeWake ? 3 : 2;
  const wakeRunning = yield* watchTurnRunning(wakeOrdinal);
  if (userRunBeforeWake) yield* finishTurn(harness.started[1]!);
  yield* orchestrator.resumeQueuedRuns;
  yield* worker.drain();
  yield* Fiber.join(wakeRunning);
  const wake = harness.started[wakeOrdinal - 1]!;
  assert.equal(wake.message.messageId, firstDelivery.messageId);
  if (userRunBeforeWake) {
    // The wake's run holds a compaction, so the origin run's records are older than the window.
    const compactedAt = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:wake-compaction"),
          type: "turn-item.updated" as const,
          threadId,
          runId: wake.runId,
          nodeId: wake.rootNodeId,
          occurredAt: compactedAt,
          payload: {
            id: TurnItemId.make("item:wake-compaction"),
            threadId,
            runId: wake.runId,
            nodeId: wake.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1_000,
            status: "completed" as const,
            title: null,
            startedAt: compactedAt,
            completedAt: compactedAt,
            updatedAt: compactedAt,
            type: "compaction" as const,
            driver,
          },
        },
      ],
    });
  }

  if (siblingFinishesFirst) {
    yield* completeTask(siblingTaskId);
  }

  // The provider cannot steer natively, so the steer restarts the wake run.
  const steeredRunning = yield* watchTurnRunning(wakeOrdinal + 1);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:steer-wake"),
    threadId,
    messageId: MessageId.make("message:steer-wake"),
    text: "also check the logs",
    attachments: [],
    modelSelection: runSelection,
    ...(intentNamesTarget
      ? { dispatchMode: { type: "start_immediately" as const }, deliveryIntent: "restart" as const }
      : { dispatchMode: { type: "steer_active" as const, targetRunId: wake.runId } }),
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  yield* Fiber.join(steeredRunning);
  const steered = harness.started[wakeOrdinal]!;
  assert.equal(steered.runId, wake.runId);
  assert.equal(
    (yield* orchestrator.getThreadProjection(threadId)).attempts.find(
      (attempt) => attempt.id === steered.attemptId,
    )?.reason,
    "steering_restart",
  );
  return {
    threadId,
    origin,
    wake,
    steered,
    firstTaskId,
    siblingTaskId,
    watchRun,
    finishTurn,
    completeTask,
  };
});

it.effect("wakes the parent for a sibling result after a steer restarts the completion wake", () =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness("steered-completion-wake", true, false);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const {
        threadId,
        origin,
        wake,
        steered,
        firstTaskId,
        siblingTaskId,
        watchRun,
        finishTurn,
        completeTask,
      } = yield* restartCompletionWake(harness, false);

      // A follow-up queued behind the wake starts once the terminal-run listener has settled it.
      const followUp = MessageId.make("message:follow-up");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:follow-up"),
        threadId,
        messageId: followUp,
        text: "follow up",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const followUpRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === followUp,
      )!;
      const followUpStarted = yield* watchRun(followUpRun.id, "starting");
      yield* finishTurn(steered);
      yield* Fiber.join(followUpStarted);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === wake.runId,
        )?.status,
        "completed",
      );

      yield* completeTask(siblingTaskId);
      const final = yield* orchestrator.getThreadProjection(threadId);
      const tasks = new Map(
        final.subagents.map((task) => [task.id, task.completionDelivery?.state]),
      );
      assert.deepInclude(
        final.runs.find((run) => run.id === origin.runId)?.delegatedCompletion?.delivery ?? {},
        { generation: 2, taskIds: [siblingTaskId] },
        "the sibling finished after the steered wake but no new completion wake was reserved",
      );
      assert.equal(tasks.get(siblingTaskId), "claimed");
      assert.equal(
        tasks.get(firstTaskId),
        "delivered",
        "the steered wake run's own task stays claimed after that run completed",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([false, true])(
  "settles a steered completion wake whose parent run is before the last compaction (restart by intent: %s)",
  (intentNamesTarget) =>
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness(
        `steered-wake-after-compaction-${intentNamesTarget}`,
        true,
        false,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, steered, firstTaskId, finishTurn } = yield* restartCompletionWake(
          harness,
          false,
          true,
          intentNamesTarget,
        );
        yield* finishTurn(steered);
        const tasks = (yield* orchestrator.getThreadProjection(threadId)).subagents;
        assert.equal(
          tasks.find((task) => task.id === firstTaskId)?.completionDelivery?.state,
          "delivered",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "offers the next completion wake when a steer restarts a wake a sibling finished behind",
  () =>
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness(
        "steered-completion-wake-behind",
        true,
        false,
      );
      const offers: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
      const requests = Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
        offer: (request) => Effect.sync(() => void offers.push(request)),
        take: Effect.never,
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, origin, firstTaskId, siblingTaskId } = yield* restartCompletionWake(
          harness,
          true,
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const delivery = projection.runs.find((run) => run.id === origin.runId)?.delegatedCompletion
          ?.delivery;
        assert.deepInclude(delivery ?? {}, { generation: 2, taskIds: [siblingTaskId] });
        const tasks = new Map(
          projection.subagents.map((task) => [task.id, task.completionDelivery?.state]),
        );
        assert.equal(tasks.get(firstTaskId), "delivered");
        assert.equal(tasks.get(siblingTaskId), "claimed");
        assert.deepEqual(offers.at(-1)?.delegatedCompletion, {
          parentRunId: origin.runId,
          generation: 2,
          messageId: delivery!.messageId,
        });
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provide(requests))));
    }),
);

// Codex flushes held drafts after the final answer; reserve their pre-steer position before turn end.
it.effect("keeps a held commentary draft before the steer when turn end flushes it", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-held-draft");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const now = yield* DateTime.now;
      const assistantItem = (id: string, text: string, streaming: boolean) =>
        ({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: TurnItemId.make(id),
            threadId,
            runId: first.runId,
            nodeId: first.rootNodeId,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: streaming ? "running" : "completed",
            title: null,
            startedAt: now,
            completedAt: streaming ? null : now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`message:${id}`),
            text,
            streaming,
          },
        }) satisfies ProviderAdapter.ProviderAdapterV2Event;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );

      yield* Queue.offer(events, assistantItem("draft", "Let me look at the", true));
      const commentaryWritten = yield* watch(
        (event) => event.type === "turn-item.updated" && event.payload.id === "commentary",
      );
      yield* Queue.offer(events, assistantItem("commentary", "Checking the popover.", false));
      yield* Fiber.join(commentaryWritten);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "fix the popover",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: first.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      const settled = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "waiting",
      );
      yield* Queue.offer(events, assistantItem("answer", "All fixed.", false));
      yield* Queue.offer(events, assistantItem("draft", "Let me look at the", false));
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();

      const items = (yield* orchestrator.getThreadProjection(threadId)).turnItems
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .flatMap((item) =>
          item.type === "user_message"
            ? [String(item.messageId)]
            : item.type === "assistant_message"
              ? [String(item.id)]
              : [],
        );
      assert.deepEqual(items, ["message:first", "draft", "commentary", "message:steer", "answer"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("steers a promoted queued message with the selection it was queued with", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "promote-queued-selection",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: composerSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(steered, ["queued"]);
      assert.deepEqual(projection.thread.modelSelection, composerSelection);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("steers a promoted scheduled delivery with the thread's current selection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "promote-scheduled-selection",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        // Bound scheduled tasks send like ScheduledTaskService: no model of their own.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("scheduled"),
          threadId,
          messageId: MessageId.make("message:scheduled"),
          scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
          text: "scheduled",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        assert.deepEqual(queuedRun.modelSelection, runSelection);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("select-composer"),
          threadId,
          modelSelection: composerSelection,
        });
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: started[0]!.runId,
        });
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, [
          '[Egress Code: scheduled task "task:scheduled" sent this prompt, not the user typing in this chat.]\n\nscheduled',
        ]);
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

const claudeSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-test",
};
const claudeAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId: claudeSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("the Claude instance never starts a turn here"),
};

// Queues a scheduled delivery behind the Codex turn, stops that turn (Stop holds the queue), then
// switches the thread to Claude: a thread changes instance only while no run is active.
const scheduledDeliveryAfterClaudeSwitch = (name: string, text: string) =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness(
      name,
      false,
      true,
      Effect.void,
      true,
      undefined,
      undefined,
      [claudeAdapter],
    );
    const queueAndSwitch = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("scheduled"),
        threadId,
        messageId: MessageId.make("message:scheduled"),
        scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      assert.equal(queuedRun.providerInstanceId, instanceId);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const first = harness.started[0]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: first.runId,
        holdQueue: true,
      });
      yield* worker.drain();
      const stopped = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.equal(stopped.find((run) => run.id === first.runId)?.status, "interrupted");
      const held = stopped.find((run) => run.id === queuedRun.id);
      assert.equal(held?.status, "queued");
      assert.isTrue(held?.queueHeld);
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("select-claude"),
        threadId,
        modelSelection: claudeSelection,
      });
      return { threadId, queuedRun };
    });
    return { ...harness, queueAndSwitch };
  });

it.effect("checks an edited scheduled /goal against the thread's current provider", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { layer, queueAndSwitch } = yield* scheduledDeliveryAfterClaudeSwitch(
        "edit-scheduled-goal",
        "scheduled",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, queuedRun } = yield* queueAndSwitch;
        const editError = yield* orchestrator
          .dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make("edit"),
            threadId,
            runId: queuedRun.id,
            text: "/goal pause",
          })
          .pipe(Effect.flip);

        assert.match(String(editError.cause), /Claude goals cannot be paused or resumed/);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).messages.find(
            (message) => message.id === queuedRun.userMessageId,
          )?.text,
          "scheduled",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("checks a queued scheduled /goal against the thread's current provider at start", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, layer, queueAndSwitch } = yield* scheduledDeliveryAfterClaudeSwitch(
        "start-scheduled-goal",
        "/goal pause",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { threadId, queuedRun } = yield* queueAndSwitch;
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId,
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const failure = projection.turnItems.find(
          (item) => item.type === "error" && item.runId === queuedRun.id,
        );
        assert.equal(started.length, 1);
        assert.equal(projection.runs.find((run) => run.id === queuedRun.id)?.status, "failed");
        assert.equal(
          failure?.type === "error" ? failure.failure.code : null,
          "queued_start_failed",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("marks the model switch on a promoted message that restarts the turn", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "promote-restart-switch",
      true,
      false,
    );
    const otherSelection = { ...runSelection, model: "other-model" };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: otherSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      const promoted = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "user_message" && item.messageId === "message:queued",
      );
      assert.deepEqual(promoted?.type === "user_message" ? promoted.modelSwitch : undefined, {
        from: runSelection,
        to: otherSelection,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a queued message queued when promoted into a run that Stop reached", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-after-stop");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      // The worker has not delivered the interrupt yet, so the run still reads as running.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: first.runId,
        holdQueue: true,
      });

      const promoteError = yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: first.runId,
        })
        .pipe(Effect.flip);
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(promoteError._tag, "OrchestratorDispatchError");
      assert.deepEqual(steered, []);
      const queued = projection.runs.find((run) => run.id === queuedRun.id);
      assert.equal(queued?.status, "queued");
      assert.isTrue(queued?.queueHeld);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #32891 a restart that Stop already reached is lost
it.effect.each([false, true])(
  "refuses a steer after Stop (provider turn ready: %s)",
  (providerTurnReady) =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("restart-after-stop");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        // The worker has not delivered the interrupt yet, so the run still reads as running.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: first.runId,
        });
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        if (!providerTurnReady) {
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("turn-not-ready"),
                type: "provider-turn.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...turn, status: "pending" },
              },
            ],
          });
        }
        const steerError = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer"),
            threadId,
            messageId: MessageId.make("message:steer"),
            text: "steer",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.flip);
        assert.equal(steerError._tag, "OrchestratorDispatchError");
        assert.include(String(steerError.cause), "is stopping and cannot be steered");
        if (!providerTurnReady) {
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("restore-ready-turn"),
                type: "provider-turn.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: turn,
              },
            ],
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart"),
          threadId,
          messageId: MessageId.make("message:restart"),
          text: "restart",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "restart_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();

        assert.deepEqual(steered, []);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "restart"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

// regression: #32891 a restart that arrives after the turn ended is lost
it.effect.each([
  { status: "completed", settled: true },
  { status: "completed", settled: false },
  { status: "interrupted", settled: true },
  { status: "interrupted", settled: false },
  { status: "cancelled", settled: false },
] as const)(
  "starts a restart that missed the turn ($status, run settled: $settled) as a new turn",
  ({ status, settled: runSettled }) =>
    Effect.gen(function* () {
      const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `restart-after-${status}-${runSettled ? "settled" : "unsettled"}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        const turnEnded = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.id === turn.id &&
              event.payload.status === status,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status, completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(turnEnded);
        const settleRun = Effect.gen(function* () {
          const settled = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === first.runId &&
                event.payload.status !== "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: first.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(settled);
          yield* worker.drain();
        });
        if (runSettled) yield* settleRun;

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart"),
          threadId,
          messageId: MessageId.make("message:restart"),
          text: "restart",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "restart_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        if (!runSettled) {
          const restartLeftQueue = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === "message:restart" &&
                event.payload.status !== "queued",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* settleRun;
          yield* Fiber.join(restartLeftQueue);
          yield* worker.drain();
        }

        assert.deepEqual(steered, []);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "restart"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

// regression: #32891 a restart into a failed provider turn is lost
it.effect("queues a restart sent into a provider turn that failed before its run settled", () =>
  Effect.gen(function* () {
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "restart-after-failed-unsettled",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const turnFailed = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.payload.id === turn.id &&
            event.payload.status === "failed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
      });
      yield* Fiber.join(turnFailed);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "restart",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: first.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.runs.find((run) => run.userMessageId === "message:restart")?.status,
        "queued",
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("queues a plain send behind the stopped queue and releases its hold", () =>
  Effect.gen(function* () {
    const interruptReached = yield* Deferred.make<void>();
    const releaseInterrupt = yield* Deferred.make<void>();
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "plain-send-after-stop",
      false,
      true,
      Deferred.succeed(interruptReached, undefined).pipe(
        Effect.andThen(Deferred.await(releaseInterrupt)),
      ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const send = (id: string, delivery: "queue" | "auto") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text: id,
          attachments: [],
          modelSelection: runSelection,
          ...(delivery === "queue"
            ? { dispatchMode: { type: "queue_after_active" } }
            : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" }),
          createdBy: "user",
          creationSource: "web",
        });
      yield* send("queued", "queue");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: started[0]!.runId,
        holdQueue: true,
      });
      // The provider has not stopped yet, so a plain send still resolves to a steer.
      yield* send("sent", "auto");
      // Once the stop settles, the run-update reactor promotes the queue on
      // its own fiber, so read the queue while the provider is still stopping.
      const draining = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(interruptReached);

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(started.length, 1);
      const queued = projection.runs
        .filter((run) => run.status === "queued")
        .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
      assert.deepEqual(
        queued.map(
          (run) => projection.messages.find((message) => message.id === run.userMessageId)?.text,
        ),
        ["queued", "sent"],
      );
      // The user sent it, so the queue they stopped runs again once the provider stops.
      assert.isFalse(queued.some((run) => run.queueHeld === true));
      yield* Deferred.succeed(releaseInterrupt, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(steered, []);
    }).pipe(Effect.provide(layer));
  }),
);

const goalHarness = Effect.fn("goalHarness")(function* (name: string, nativeGoals?: boolean) {
  const harness = yield* nextTurnSelectionHarness(
    name,
    false,
    true,
    Effect.void,
    true,
    nativeGoals,
  );
  const send = (id: string, text: string, delivery: "queue" | "auto", freshContext = false) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId: ThreadId.make(`thread:${name}`),
        messageId: MessageId.make(`message:${id}`),
        text,
        attachments: [],
        modelSelection: runSelection,
        ...(freshContext ? { freshContext } : {}),
        ...(delivery === "queue"
          ? { dispatchMode: { type: "queue_after_active" } }
          : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" }),
        createdBy: "user",
        creationSource: "web",
      });
    });
  const read = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      const textOf = (run: (typeof projection.runs)[number]) =>
        projection.messages.find((message) => message.id === run.userMessageId)?.text;
      return {
        queue: projection.runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
          .map(textOf),
        started: harness.started.map((turn) => turn.message.text),
        stopRequested: projection.turnItems.some(
          (item) =>
            item.type === "run_interrupt_request" && item.runId === harness.started[0]?.runId,
        ),
      };
    });
  return { ...harness, send, read };
});

it.effect.each([undefined, false, true])(
  "goal dispatch stops the active turn only with native support: %s",
  (nativeGoals) =>
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn, send, read } = yield* goalHarness(
        "goal-steer",
        nativeGoals,
      );
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* send("queued", "queued", "queue");
        const sending = send("goal", "/goal all tests pass", "auto");
        if (nativeGoals === false) {
          yield* Effect.flip(sending);
        } else yield* sending;
        yield* worker.drain();

        assert.deepEqual(steered, []);
        assert.deepEqual(yield* read(threadId), {
          queue: ["queued"],
          started: nativeGoals === false ? ["first"] : ["first", "/goal all tests pass"],
          stopRequested: nativeGoals !== false,
        });
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("starts a goal that names no model on the thread's model ahead of a queued pick", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn, read } = yield* goalHarness("goal-ahead-of-pick");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      for (const [id, text, modelSelection] of [
        ["picked", "picked", composerSelection],
        ["goal", "/goal all tests pass", undefined],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text,
          attachments: [],
          ...(modelSelection === undefined ? {} : { modelSelection }),
          dispatchMode:
            id === "picked" ? { type: "queue_after_active" } : { type: "start_immediately" },
          ...(id === "picked" ? {} : { deliveryIntent: "auto" as const }),
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* worker.drain();

      assert.deepEqual(yield* read(threadId), {
        queue: ["picked"],
        started: ["first", "/goal all tests pass"],
        stopRequested: true,
      });
      assert.deepEqual(started[1]?.modelSelection, runSelection);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("restarts by stopping the running turn when the provider cannot interrupt-restart", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } = yield* goalHarness(
      "restart-without-interrupt-restart",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: started[0]!.runId },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued"],
        started: ["first", "do this instead"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("starts a restart that stops the running turn ahead of an older held queue", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn, send, read } =
      yield* goalHarness("restart-past-held-queue");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId,
      });
      yield* worker.drain();
      const secondRunning = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("second"),
        threadId,
        messageId: MessageId.make("message:second"),
        text: "second",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* Fiber.join(secondRunning);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        dispatchMode: { type: "restart_active", targetRunId: started[1]!.runId },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();

      const { queue, started: startedTexts } = yield* read(threadId);
      assert.deepEqual(
        { queue, started: startedTexts },
        {
          queue: ["queued"],
          started: [
            "first",
            ...["second", "do this instead"].map(
              (text) =>
                `[Egress Code: this message came through Egress Code's tools, not from the user typing in this chat.]\n\n${text}`,
            ),
          ],
        },
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("reports a restart that stops the running turn as restarted", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* goalHarness("restart-send-delivery");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const input = {
        projectId: ProjectId.make("project:restart-send-delivery"),
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        mode: "restart",
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const sent = yield* threadManagement.sendToThread(input);
      // Stop holds the replacement before it starts; a replay must still report the restart.
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-after-restart"),
        threadId,
      });
      const replayed = yield* threadManagement.sendToThread(input);

      assert.equal(started.length, 1);
      assert.deepEqual([sent.delivery, replayed.delivery], ["restarted", "restarted"]);
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

it.effect("replays an accepted steer after its target turn completes", () =>
  Effect.gen(function* () {
    const name = "steer-retry-after-completion";
    const { events, started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const input = {
        projectId: ProjectId.make(`project:${name}`),
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "Please report the test result",
        attachments: [],
        mode: "steer",
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const accepted = yield* threadManagement.sendToThread(input);
      assert.equal(accepted.delivery, "steered");
      yield* worker.drain();

      const waiting = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === accepted.run.id &&
            event.payload.status === "waiting",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: accepted.run.ordinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(waiting);
      yield* worker.drain();

      const replayed = yield* threadManagement.sendToThread(input);
      assert.equal(replayed.dispatch.replayed, true);
      assert.equal(replayed.delivery, accepted.delivery);
      assert.equal(replayed.message.id, accepted.message.id);
      assert.equal(replayed.run.id, accepted.run.id);
      assert.equal(replayed.run.status, "completed");

      const fresh = yield* threadManagement
        .sendToThread({
          ...input,
          commandId: CommandId.make("fresh-steer"),
          messageId: MessageId.make("message:fresh-steer"),
        })
        .pipe(Effect.flip);
      assert.equal(fresh._tag, "ThreadManagementNoSteerableRunError");
      yield* worker.drain();
      assert.deepEqual(steered, [
        `[Egress Code: this message came through Egress Code's tools, not from the user typing in this chat.]\n\n${input.text}`,
      ]);
      assert.lengthOf(started, 1);
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

it.effect("queues a goal clear without stopping work when no goal drives it", () =>
  Effect.gen(function* () {
    const { steered, layer, startFirstTurn, send, read } = yield* goalHarness("goal-clear");
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("clear", "/goal clear", "auto");
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued", "/goal clear"],
        started: ["first"],
        stopRequested: false,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("promotes a queued goal by stopping the running turn", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } =
      yield* goalHarness("goal-promote");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("goal", "/goal ship it", "queue");
      const goalRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make("message:goal"),
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: goalRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued"],
        started: ["first", "/goal ship it"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

// A fresh message skips compaction as its own turn, which steering a running turn would not.
it.effect.each(["next", "/goal ship it", "fresh next", "unavailable team"])(
  "promoting %s during active compaction",
  (promoted) =>
    Effect.gen(function* () {
      const { events, layer, send, read, started, steered, interrupted, startFirstTurn } =
        yield* goalHarness(`compaction-promote-${promoted.length}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* send("compact", "/compact", "queue");
        yield* send("queued", "queued", "queue");
        if (promoted === "unavailable team") {
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("assign-team-two"),
            threadId,
            agentRoles: ["orchestrator", "coder"].map((id) => ({
              id,
              label: id,
              fallbackModelSelection: modelSelection,
            })),
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("next"),
            threadId,
            messageId: MessageId.make("message:next"),
            text: promoted,
            attachments: [],
            teamSlot: "team2",
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
        } else yield* send("next", promoted, "queue", promoted.startsWith("fresh"));
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === started[0]!.runId &&
              event.payload.status === "waiting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const compacting = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.status === "running" &&
              event.payload.runAttemptId !== started[0]!.attemptId,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: started[0]!.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        yield* Fiber.join(compacting);
        const compactRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("message:compact"),
        )!;
        const nextRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("message:next"),
        )!;
        const promote = orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: nextRun.id,
          targetRunId: compactRun.id,
        });
        if (promoted === "unavailable team") {
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("remove-team-two"),
            threadId,
            agentRoles: [{ id: "orchestrator", label: "Lead" }],
          });
          const before = yield* orchestrator.getThreadProjection(threadId);
          const rejected = yield* Effect.flip(promote);
          assert.include(String(rejected.cause), "Team 2");
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(interrupted, []);
          assert.deepEqual(after.runs, before.runs);
          assert.deepEqual(after.messages, before.messages);
          assert.deepEqual(
            started.map((turn) => turn.message.text),
            ["first", "/compact"],
          );
          return;
        }
        yield* promote;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.isTrue(
          projection.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.runId === compactRun.id,
          ),
        );
        assert.deepEqual((yield* read(threadId)).queue, ["queued"]);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "/compact", promoted],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("stops a turn that is still starting when a goal is sent into it", () =>
  Effect.gen(function* () {
    const { cwd, layer, send, started } = yield* goalHarness("goal-during-start");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:goal-during-start");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:goal-during-start"),
        title: "Goal during start",
        modelSelection: runSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      // The stopped run's end starts the queue, which then needs one more drain.
      const goalStarting = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "run.updated" && event.payload.status === "starting",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* send("first", "first", "auto");
      yield* send("goal", "/goal all tests pass", "auto");
      yield* worker.drain();
      yield* Fiber.join(goalStarting);
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const statusOf = (text: string) =>
        projection.runs.find(
          (run) =>
            projection.messages.find((message) => message.id === run.userMessageId)?.text === text,
        )?.status;
      assert.equal(statusOf("first"), "interrupted");
      assert.deepEqual(
        started.map((turn) => turn.message.text),
        ["/goal all tests pass"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("stops the running turn when a goal clear ends the goal driving it", () =>
  Effect.gen(function* () {
    const { events, layer, startFirstTurn, send, read, steered } =
      yield* goalHarness("goal-clear-active");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const providerThread = (yield* orchestrator.getThreadProjection(threadId))
        .providerThreads[0]!;
      const goalSeen = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider-thread.updated" && event.payload.goal?.status === "active",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offer(events, {
        type: "provider_thread.updated",
        driver,
        providerThread: {
          ...providerThread,
          goal: { objective: "all tests pass", status: "active" },
        },
      });
      yield* Fiber.join(goalSeen);
      yield* send("clear", "/goal clear", "auto");
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: [],
        started: ["first", "/goal clear"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a side chat that opens with /goal gets its context on the next question", () =>
  Effect.gen(function* () {
    const { events, layer, started, startFirstTurn } = yield* goalHarness("side-chat-goal");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const parentId = yield* startFirstTurn;
      const sideChatId = ThreadId.make("thread:side-chat-goal-child");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("side-chat"),
        sourceThreadId: parentId,
        targetThreadId: sideChatId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const ask = (id: string, text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: sideChatId,
          messageId: MessageId.make(`message:${id}`),
          text,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      const sideChatEvent = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter((event) => event.threadId === sideChatId && matches(event)),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      const running = yield* sideChatEvent(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      const settled = yield* sideChatEvent(
        (event) => event.type === "run.updated" && event.payload.status === "waiting",
      );
      yield* ask("goal", "/goal clear");
      yield* worker.drain();
      yield* Fiber.join(running);
      const turn = (yield* orchestrator.getThreadProjection(sideChatId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: started[1]!.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* ask("question", "What is the main thread doing?");
      yield* worker.drain();

      const [first, goal, question] = started.map((turn) => turn.message.text);
      assert.deepEqual([first, goal], ["first", "/goal clear"]);
      assert.include(question, "You are in a side chat beside the main thread.");
      assert.include(question, "- User: first");
      assert.isTrue(question?.endsWith("What is the main thread doing?"));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  ["ordinary", "auto", "full-access", true, true],
  ["native", "native", "full-access", true, false],
  ["supervised", "auto", "approval-required", true, false],
  ["unavailable", "auto", "full-access", false, false],
] as const)(
  "gates Team roster on %s orchestration sends and live steers while preserving accepted slot metadata and literal quoted text",
  ([label, executionMode, runtimeMode, canDelegate, expectRoster]) =>
    Effect.gen(function* () {
      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const steered: Array<ProviderAdapter.ProviderAdapterV2SteerInput> = [];
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const steerCapabilities = {
        ...CodexProviderCapabilitiesV2,
        tools: { ...CodexProviderCapabilitiesV2.tools, supportsMcpTools: canDelegate },
        subagents: { ...CodexProviderCapabilitiesV2.subagents, supportsSubagents: canDelegate },
        approvals: {
          ...CodexProviderCapabilitiesV2.approvals,
          approvalsCanOriginateFromSubagents: runtimeMode !== "approval-required",
        },
        turns: {
          ...CodexProviderCapabilitiesV2.turns,
          supportsActiveSteering: true,
        },
      };
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(steerCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: process.cwd(),
                model: modelSelection.model,
                capabilities: steerCapabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`provider-thread:${label}:${threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: `native-${label}`, strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${label}:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: (turn) =>
                Effect.sync(() => {
                  steered.push(turn);
                }),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };

      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: `team-live-steer-gate-${label}` },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          runEffectWorker: false,
          settings: {
            adaptiveExecution: {
              executionMode,
              capabilities: {
                scratchpadPolicy: "auto",
                checklistPolicy: "auto",
                teamPolicy: "auto",
              },
              orchestrationPolicy: {
                allowDynamicEscalation: true,
                escalationRiskThreshold: 0.7,
                maxParallelAgents: 4,
                maxReviewRounds: 2,
              },
            },
            agentRoles: [
              { id: "orchestrator", label: "Lead", fallbackModelSelection: modelSelection },
              { id: "coder", label: "Coder", fallbackModelSelection: modelSelection },
            ],
          },
          providers: Effect.succeed([
            {
              instanceId,
              driver,
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [
                {
                  slug: modelSelection.model,
                  name: modelSelection.model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ]),
        },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`thread:live-steer-gate:${label}`);
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create-${label}`),
          threadId,
          projectId: ProjectId.make(`project:live-steer-gate:${label}`),
          title: `Live steer gate ${label}`,
          modelSelection,
          runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`assign-${label}`),
          threadId,
          agentRoleAssignments: { orchestrator: modelSelection, coder: modelSelection },
        });
        const running = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        const openingId = MessageId.make(`msg-open-${label}`);
        const openingRequest = "Fix the typo in README.md.";
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`open-${label}`),
          threadId,
          messageId: openingId,
          teamSlot: "team1",
          text: openingRequest,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);

        assert.lengthOf(started, 1);
        const openingPrompt = started[0]!.message.text;
        assert.include(openingPrompt, openingRequest);
        if (expectRoster) {
          assert.include(openingPrompt, "You are leading an agent team.");
        } else {
          assert.notInclude(openingPrompt, "You are leading an agent team.");
        }

        const firstRunId = started[0]!.runId;
        const quotedSteerText =
          'Handle this live steer with quoted text: "Teammates:\n- example\nUser request:\nkeep me"';
        const teamSteerId = MessageId.make(`msg-steer-team-${label}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`steer-team-${label}`),
          threadId,
          messageId: teamSteerId,
          teamSlot: "team1",
          text: quotedSteerText,
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: firstRunId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();

        assert.lengthOf(steered, 1);
        assert.include(steered[0]!.message.text, quotedSteerText);
        if (expectRoster) {
          assert.include(steered[0]!.message.text, "You are leading an agent team.");
        } else {
          assert.notInclude(steered[0]!.message.text, "You are leading an agent team.");
        }
        const afterTeamSteer = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          afterTeamSteer.messages.find((m) => m.id === openingId)?.acceptedTeamSteer?.slot,
          "team1",
        );

        const soloSteerId = MessageId.make(`msg-steer-solo-${label}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`steer-solo-${label}`),
          threadId,
          messageId: soloSteerId,
          teamSlot: null,
          text: "Continue solo without roster.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: firstRunId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();

        assert.lengthOf(steered, 2);
        assert.equal(steered[1]!.message.text, "Continue solo without roster.");
        const afterSoloSteer = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(
          afterSoloSteer.messages.find((m) => m.id === openingId)?.acceptedTeamSteer?.slot,
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "strips historical server rosters after repeated unsent Team refusals and deduplicates manual resumes with explicit Single Agent override",
  () =>
    Effect.gen(function* () {
      const countOccurrences = (haystack: string, needle: string) =>
        needle === "" ? 0 : haystack.split(needle).length - 1;
      const rosterMarker = "You are leading an agent team.";
      const quotedExample =
        'Quoted user example: "You are leading an agent team.\nTeammates:\n- keep"';
      const makeImage = (name: string) => ({
        type: "image" as const,
        id: ChatAttachmentId.make(`att-${name.replaceAll(".", "_")}`),
        name,
        mimeType: "image/png",
        sizeBytes: 128,
      });

      const ocDriver = driver;
      const ocInstanceId = instanceId;
      const ocSelection = modelSelection;
      const runJourney = (
        label: string,
        steps: ReadonlyArray<{
          readonly teamSlot?: string | null;
          readonly text: string;
          readonly imageName?: string;
          readonly refuseUnsent?: boolean;
          readonly manualResumeOfStepIndex?: number;
        }>,
      ) =>
        Effect.gen(function* () {
          const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          let stepCursor = 0;
          const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
            instanceId: ocInstanceId,
            driver: ocDriver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
            openSession: (input) =>
              Effect.gen(function* () {
                const now = yield* DateTime.now;
                return {
                  instanceId: ocInstanceId,
                  driver: ocDriver,
                  providerSessionId: input.providerSessionId,
                  providerSession: {
                    id: input.providerSessionId,
                    driver: ocDriver,
                    providerInstanceId: ocInstanceId,
                    status: "ready",
                    cwd: process.cwd(),
                    model: ocSelection.model,
                    capabilities: CodexProviderCapabilitiesV2,
                    createdAt: now,
                    updatedAt: now,
                    lastError: null,
                  },
                  events: Stream.fromQueue(events),
                  ensureThread: ({ threadId }) =>
                    Effect.succeed({
                      id: ProviderThreadId.make(`pt-refusal-${label}-${threadId}`),
                      driver: ocDriver,
                      providerInstanceId: ocInstanceId,
                      providerSessionId: input.providerSessionId,
                      appThreadId: threadId,
                      ownerNodeId: null,
                      nativeThreadRef: {
                        driver: ocDriver,
                        nativeId: `ses-refusal-${label}`,
                        strength: "strong",
                      },
                      nativeConversationHeadRef: null,
                      status: "idle",
                      firstRunOrdinal: null,
                      lastRunOrdinal: null,
                      handoffIds: [],
                      forkedFrom: null,
                      createdAt: now,
                      updatedAt: now,
                    }),
                  resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
                  startTurn: (turn) =>
                    Effect.gen(function* () {
                      const currentStep = steps[stepCursor++];
                      started.push(turn);
                      const delivery = yield* ProviderAdapter.ProviderPromptDelivery;
                      const settle = delivery?.claim();
                      if (currentStep?.refuseUnsent) {
                        if (settle) yield* settle("unsent");
                        return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                          driver: ocDriver,
                          threadId:
                            turn.providerThread.appThreadId ??
                            ThreadId.make(`thread-refusal-${label}`),
                          providerThreadId: turn.providerThread.id,
                          runId: turn.runId,
                          cause: "previous turn still stopping",
                        });
                      }
                      if (settle) yield* settle("accepted");
                      const turnId = ProviderTurnId.make(`turn-refusal-${label}-${turn.attemptId}`);
                      yield* Queue.offer(events, {
                        type: "provider_turn.updated",
                        driver: ocDriver,
                        providerTurn: {
                          id: turnId,
                          providerThreadId: turn.providerThread.id,
                          nodeId: turn.rootNodeId,
                          runAttemptId: turn.attemptId,
                          nativeTurnRef: {
                            driver: ocDriver,
                            nativeId: `native-turn:${turn.attemptId}`,
                            strength: "strong",
                          },
                          ordinal: turn.providerTurnOrdinal,
                          status: "running",
                          startedAt: now,
                          completedAt: null,
                        },
                      });
                    }),
                  steerTurn: () => Effect.void,
                  interruptTurn: () => Effect.void,
                  respondToRuntimeRequest: () => Effect.void,
                  readThreadSnapshot: () => Effect.die("unused"),
                  rollbackThread: () => Effect.die("unused"),
                  forkThread: () => Effect.die("unused"),
                };
              }),
          };

          const layer = ProviderReplayHarness.layerWithRegistry(
            { name: `repeated-refusal-${label}` },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            {
              runEffectWorker: false,
              settings: {
                adaptiveExecution: {
                  executionMode: "auto",
                  capabilities: {
                    scratchpadPolicy: "auto",
                    checklistPolicy: "auto",
                    teamPolicy: "auto",
                  },
                  orchestrationPolicy: {
                    allowDynamicEscalation: true,
                    escalationRiskThreshold: 0.7,
                    maxParallelAgents: 4,
                    maxReviewRounds: 2,
                  },
                },
                agentRoles: [
                  { id: "orchestrator", label: "Lead", fallbackModelSelection: ocSelection },
                  { id: "coder", label: "Coder", fallbackModelSelection: ocSelection },
                ],
              },
              providers: Effect.succeed([
                {
                  instanceId: ocInstanceId,
                  driver: ocDriver,
                  enabled: true,
                  installed: true,
                  version: null,
                  status: "ready",
                  auth: { status: "authenticated" },
                  checkedAt: "2026-01-01T00:00:00.000Z",
                  models: [
                    {
                      slug: ocSelection.model,
                      name: ocSelection.model,
                      isCustom: false,
                      capabilities: null,
                    },
                  ],
                  slashCommands: [],
                  skills: [],
                },
              ]),
            },
          );

          return yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const eventSink = yield* EventSink.EventSinkV2;
            const threadId = ThreadId.make(`thread-refusal-${label}`);
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create-refusal-${label}`),
              threadId,
              projectId: ProjectId.make(`project-refusal-${label}`),
              title: `Refusal ${label}`,
              modelSelection: ocSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: process.cwd(),
              createdBy: "user",
              creationSource: "web",
            });
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`assign-refusal-${label}`),
              threadId,
              agentRoleAssignments: { orchestrator: ocSelection, coder: ocSelection },
            });

            const settleStartedStep = (refuseUnsent: boolean) =>
              Effect.gen(function* () {
                const settled = yield* orchestrator.streamDomainEvents.pipe(
                  Stream.filter(
                    (e) =>
                      e.type === "run.updated" &&
                      (e.payload.status === "completed" ||
                        e.payload.status === "failed" ||
                        e.payload.status === "waiting"),
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                  Effect.forkScoped({ startImmediately: true }),
                );
                const latestProj = yield* orchestrator.getThreadProjection(threadId);
                const latestTurn = latestProj.providerTurns.at(-1)!;
                const latestRun = latestProj.runs.at(-1)!;
                const doneAt = yield* DateTime.now;
                if (refuseUnsent) {
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver: ocDriver,
                    providerTurn: ProviderAdapter.markPromptUnsent({
                      ...latestTurn,
                      status: "failed",
                      completedAt: doneAt,
                    }),
                  });
                  yield* Queue.offer(events, {
                    type: "turn.terminal",
                    driver: ocDriver,
                    providerThreadId: latestTurn.providerThreadId,
                    providerTurnId: latestTurn.id,
                    runOrdinal: latestRun.ordinal,
                    failureItemOrdinal: 1,
                    status: "failed",
                    failure: {
                      message: "previous turn still stopping",
                      code: "turn_refused",
                      class: "provider_error",
                      retryable: true,
                    },
                    threadDisposition: "reusable",
                  });
                } else {
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver: ocDriver,
                    providerTurn: {
                      ...latestTurn,
                      status: "completed",
                      completedAt: doneAt,
                    },
                  });
                  yield* Queue.offer(events, {
                    type: "turn.terminal",
                    driver: ocDriver,
                    providerThreadId: latestTurn.providerThreadId,
                    providerTurnId: latestTurn.id,
                    runOrdinal: latestRun.ordinal,
                    status: "completed",
                    failure: null,
                    threadDisposition: "reusable",
                  });
                }
                yield* Fiber.join(settled);
                yield* worker.drain();
              });

            const runIds: Array<string> = [];
            for (const [index, step] of steps.entries()) {
              const targetRunIndex = step.manualResumeOfStepIndex;
              if (targetRunIndex !== undefined) {
                const beforeResume = yield* orchestrator.getThreadProjection(threadId);
                const targetRun = beforeResume.runs.find((r) => r.id === runIds[targetRunIndex])!;
                const now = yield* DateTime.now;
                if (targetRun.status !== "interrupted") {
                  yield* eventSink.write({
                    events: [
                      {
                        id: EventId.make(`evt-interrupt-${label}-${index}`),
                        type: "run.updated",
                        threadId,
                        runId: targetRun.id,
                        providerInstanceId: ocInstanceId,
                        occurredAt: now,
                        payload: { ...targetRun, status: "interrupted", completedAt: now },
                      },
                    ],
                  });
                }
                const running = yield* orchestrator.streamDomainEvents.pipe(
                  Stream.filter(
                    (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                  Effect.forkScoped({ startImmediately: true }),
                );
                yield* orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`dispatch-refusal-${label}-${index}`),
                  threadId,
                  messageId: MessageId.make(`msg-refusal-${label}-${index}`),
                  ...(step.teamSlot === undefined ? {} : { teamSlot: step.teamSlot }),
                  text: "",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  manualContinuationOfRunId: targetRun.id,
                  createdBy: "user",
                  creationSource: "web",
                });
                yield* worker.drain();
                yield* Fiber.join(running);
                yield* settleStartedStep(step.refuseUnsent === true);
                const afterResume = yield* orchestrator.getThreadProjection(threadId);
                runIds.push(afterResume.runs.at(-1)!.id);
                continue;
              }

              if (step.refuseUnsent) {
                yield* orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`dispatch-refusal-${label}-${index}`),
                  threadId,
                  messageId: MessageId.make(`msg-refusal-${label}-${index}`),
                  ...(step.teamSlot === undefined ? {} : { teamSlot: step.teamSlot }),
                  text: step.text,
                  attachments: step.imageName ? [makeImage(step.imageName)] : [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                yield* worker.drain();
                const afterStep = yield* orchestrator.getThreadProjection(threadId);
                runIds.push(afterStep.runs.at(-1)!.id);
                continue;
              }
              const running = yield* orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped({ startImmediately: true }),
              );
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`dispatch-refusal-${label}-${index}`),
                threadId,
                messageId: MessageId.make(`msg-refusal-${label}-${index}`),
                ...(step.teamSlot === undefined ? {} : { teamSlot: step.teamSlot }),
                text: step.text,
                attachments: step.imageName ? [makeImage(step.imageName)] : [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
              yield* worker.drain();
              yield* Fiber.join(running);
              yield* settleStartedStep(false);
              const afterStep = yield* orchestrator.getThreadProjection(threadId);
              runIds.push(afterStep.runs.at(-1)!.id);
            }
            return started;
          }).pipe(Effect.provide(layer));
        });

      // 1) TTS with literal pasted quote: zero server rosters on solo turn, both missed requests preserved once, quote preserved
      const tts = yield* runJourney("tts-quote", [
        { teamSlot: "team1", text: `0-original. ${quotedExample}`, refuseUnsent: true },
        { teamSlot: "team1", text: `1-original. ${quotedExample}`, refuseUnsent: true },
        { teamSlot: null, text: `2-original. ${quotedExample}` },
      ]);
      const ttsFinal = tts[2]!.message.text;
      // 3 literal user quotes, 0 server rosters
      assert.equal(countOccurrences(ttsFinal, rosterMarker), 3);
      assert.equal(countOccurrences(ttsFinal, "0-original."), 1);
      assert.equal(countOccurrences(ttsFinal, "1-original."), 1);
      assert.equal(countOccurrences(ttsFinal, "2-original."), 1);
      assert.isTrue(
        ttsFinal.indexOf("0-original.") < ttsFinal.indexOf("1-original.") &&
          ttsFinal.indexOf("1-original.") < ttsFinal.indexOf("2-original."),
      );

      // 2) TTT: exactly 1 active server roster on final authorized Team turn (0 historical rosters)
      const ttt = yield* runJourney("ttt", [
        { teamSlot: "team1", text: "0-original.", refuseUnsent: true },
        { teamSlot: "team1", text: "1-original.", refuseUnsent: true },
        { teamSlot: "team1", text: "2-original." },
      ]);
      const tttFinal = ttt[2]!.message.text;
      assert.equal(countOccurrences(tttFinal, rosterMarker), 1);
      assert.equal(countOccurrences(tttFinal, "0-original."), 1);
      assert.equal(countOccurrences(tttFinal, "1-original."), 1);
      assert.equal(countOccurrences(tttFinal, "2-original."), 1);

      // 3) TTR with explicit Single Agent (teamSlot: null): zero rosters, no duplicate 1-original, both images once
      const ttr = yield* runJourney("ttr-solo", [
        { teamSlot: "team1", text: "0-original.", imageName: "input-0.png", refuseUnsent: true },
        { teamSlot: "team1", text: "1-original.", imageName: "input-1.png", refuseUnsent: true },
        { teamSlot: null, text: "", manualResumeOfStepIndex: 1 },
      ]);
      const ttrFinal = ttr[2]!;
      assert.equal(countOccurrences(ttrFinal.message.text, rosterMarker), 0);
      assert.equal(countOccurrences(ttrFinal.message.text, "0-original."), 1);
      assert.equal(countOccurrences(ttrFinal.message.text, "1-original."), 1);
      assert.isTrue(
        ttrFinal.message.text.indexOf("0-original.") < ttrFinal.message.text.indexOf("1-original."),
      );
      assert.deepEqual(
        ttrFinal.message.attachments.map((a) => a.name),
        ["input-0.png", "input-1.png"],
      );
      assert.notEqual(ttrFinal.adaptiveInstructions?.resolvedExecutionMode, "team");

      // 4) TU with omitted teamSlot: inherits Team with 1 roster, no duplicate 0-original, image once
      const tu = yield* runJourney("tu-inherit", [
        { teamSlot: "team1", text: "0-original.", imageName: "input-0.png", refuseUnsent: true },
        { text: "", manualResumeOfStepIndex: 0 },
      ]);
      const tuFinal = tu[1]!;
      assert.equal(countOccurrences(tuFinal.message.text, rosterMarker), 1);
      assert.equal(countOccurrences(tuFinal.message.text, "0-original."), 1);
      assert.deepEqual(
        tuFinal.message.attachments.map((a) => a.name),
        ["input-0.png"],
      );
      assert.equal(tuFinal.adaptiveInstructions?.resolvedExecutionMode, "team");
    }),
);

it.effect.each([
  [
    "pi-auto-unsupported",
    "auto" as const,
    ["approval-required", "auto-accept-edits", "full-access"] as const,
    undefined,
    false,
  ],
  [
    "pi-full-access-supported",
    "full-access" as const,
    ["approval-required", "auto-accept-edits", "full-access"] as const,
    undefined,
    true,
  ],
  [
    "pi-managed-ceiling-blocks",
    "full-access" as const,
    ["approval-required", "auto-accept-edits", "full-access"] as const,
    "approval-required" as const,
    false,
  ],
] as const)(
  "authorizes live Team steers using active provider effective runtime (%s)",
  ([label, requestedRuntimeMode, supportedRuntimeModes, maxRuntimeMode, expectRoster]) =>
    Effect.gen(function* () {
      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const steered: Array<ProviderAdapter.ProviderAdapterV2SteerInput> = [];
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const piLikeCaps = {
        ...CodexProviderCapabilitiesV2,
        approvals: {
          ...CodexProviderCapabilitiesV2.approvals,
          approvalsCanOriginateFromSubagents: false,
        },
        turns: {
          ...CodexProviderCapabilitiesV2.turns,
          supportsActiveSteering: true,
        },
      };
      const piSelection: ModelSelection = { instanceId, model: "pi-model" };
      const otherSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex-other"),
        model: "other-model",
      };
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(piLikeCaps),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: process.cwd(),
                model: piSelection.model,
                capabilities: piLikeCaps,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`pt-eff-${label}-${threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: `native-eff-${label}`, strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`turn-eff-${label}-${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native-turn:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: (turn) =>
                Effect.sync(() => {
                  steered.push(turn);
                }),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };
      const otherAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        ...adapter,
        instanceId: otherSelection.instanceId,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      };
      const makeInstance = (
        sel: ModelSelection,
        instAdapter: ProviderAdapter.ProviderAdapterV2["Service"],
        modes: ReadonlyArray<"approval-required" | "auto-accept-edits" | "auto" | "full-access">,
      ): ProviderInstance => ({
        instanceId: sel.instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: `${sel.instanceId}:test` },
        displayName: sel.instanceId,
        enabled: true,
        snapshot: {
          getSnapshot: Effect.succeed({
            instanceId: sel.instanceId,
            driver,
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            supportedRuntimeModes: modes,
            models: [{ slug: sel.model, name: sel.model, isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          }),
        } as unknown as ProviderInstance["snapshot"],
        orchestrationAdapter: instAdapter,
        textGeneration: {} as ProviderInstance["textGeneration"],
      });
      const piInstance = makeInstance(piSelection, adapter, supportedRuntimeModes);
      const otherInstance = makeInstance(otherSelection, otherAdapter, [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
      const layerPlatformTest = Layer.merge(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => Effect.die("unused"),
        }),
      );
      const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
        prefix: `ec-steer-eff-${label}-`,
      });
      const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
        Layer.provide(VcsProcess.layer),
        Layer.provide(layerServerConfig),
        Layer.provide(layerPlatformTest),
      );
      const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
        Layer.provide(layerVcsDriverRegistryTest),
      );
      const layerInstances = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (id) =>
          Effect.succeed(
            id === piInstance.instanceId
              ? piInstance
              : id === otherInstance.instanceId
                ? otherInstance
                : undefined,
          ),
        listInstances: Effect.succeed([piInstance, otherInstance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      });
      const layer = Layer.mergeAll(
        RuntimeLayer.layer,
        RuntimeLayer.layerEventSink,
        ThreadCommandExecutor.layer,
        EffectOutbox.layer,
      ).pipe(
        Layer.provideMerge(RuntimeLayer.layerProjectService),
        Layer.provide(
          Layer.mock(WorkspacePaths.WorkspacePaths)({
            normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
          }),
        ),
        Layer.provide(ProviderTurnStartServiceTestkit.layer),
        Layer.provide(
          Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
            peek: () =>
              Effect.succeed({
                repositoryIdentity: null,
                faviconPath: null,
                repositoryIdentityResolved: false,
              }),
            request: () => Effect.void,
            readRepositoryIdentity: () => Effect.succeed(null),
            getAvailable: () =>
              Effect.succeed({
                repositoryIdentity: null,
                faviconPath: null,
                repositoryIdentityResolved: false,
              }),
            invalidate: () => Effect.void,
            refreshRepositoryIdentity: () => Effect.void,
            subscribeChanges: Effect.never,
          }),
        ),
        Layer.provide(McpSessionRegistryTestkit.layer),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(layerCheckpointStoreTest),
        Layer.provide(layerServerConfig),
        Layer.provide(
          ServerSettings.layerTest(
            {
              adaptiveExecution: {
                executionMode: "auto",
                capabilities: {
                  scratchpadPolicy: "auto",
                  checklistPolicy: "auto",
                  teamPolicy: "auto",
                },
                orchestrationPolicy: {
                  allowDynamicEscalation: true,
                  escalationRiskThreshold: 0.7,
                  maxParallelAgents: 4,
                  maxReviewRounds: 2,
                },
              },
              agentRoles: [
                { id: "orchestrator", label: "Lead", fallbackModelSelection: piSelection },
                { id: "coder", label: "Coder", fallbackModelSelection: piSelection },
              ],
            },
            maxRuntimeMode === undefined
              ? undefined
              : {
                  organization: "TestOrg",
                  lockedSettings: [],
                  limits: { maxRuntimeMode },
                },
          ),
        ),
        Layer.provide(layerInstances),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.all([
              piInstance.snapshot.getSnapshot,
              otherInstance.snapshot.getSnapshot,
            ]),
            refresh: () =>
              Effect.all([piInstance.snapshot.getSnapshot, otherInstance.snapshot.getSnapshot]),
            streamChanges: Stream.empty,
          }),
        ),
        Layer.provide(layerPlatformTest),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projects = yield* ProjectService.ProjectService;
        const projectId = ProjectId.make(`project-eff-${label}`);
        yield* projects.create({
          commandId: CommandId.make(`project-create-eff-${label}`),
          projectId,
          title: `Eff ${label}`,
          workspaceRoot: process.cwd(),
        });
        const threadId = ThreadId.make(`thread-eff-${label}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create-eff-${label}`),
          threadId,
          projectId,
          title: `Eff ${label}`,
          modelSelection: piSelection,
          runtimeMode: maxRuntimeMode ?? requestedRuntimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`assign-eff-${label}`),
          threadId,
          agentRoleAssignments: { orchestrator: piSelection, coder: piSelection },
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        const openingId = MessageId.make(`open-eff-${label}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`open-cmd-eff-${label}`),
          threadId,
          messageId: openingId,
          teamSlot: "team1",
          text: "Opening Team request.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);

        assert.lengthOf(started, 1);
        assert.equal(
          started[0]!.message.text.includes("You are leading an agent team."),
          expectRoster,
        );

        // Live steer with differing picker selection (otherSelection supports auto, but active run is piSelection!)
        const quotedSteer = 'Steer quote: "You are leading an agent team." keep verbatim';
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`steer-cmd-eff-${label}`),
          threadId,
          messageId: MessageId.make(`steer-eff-${label}`),
          teamSlot: "team1",
          modelSelection: otherSelection,
          text: quotedSteer,
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();

        assert.lengthOf(steered, 1);
        assert.include(steered[0]!.message.text, quotedSteer);
        // Must wrap ONLY when active provider's effective runtime permits Team
        assert.equal(
          steered[0]!.message.text.startsWith("You are leading an agent team."),
          expectRoster,
        );
      }).pipe(Effect.provide(layer));
    }),
);

function makeRegressionImage(name: string) {
  return {
    type: "image" as const,
    id: ChatAttachmentId.make(`att-reg-${name.replaceAll(".", "_")}`),
    name,
    mimeType: "image/png",
    sizeBytes: 128,
  };
}

function countSubstr(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

type RegressionTurnOutcome =
  | "accepted"
  | "refused_resolved"
  | "failed_after_accept"
  | "leave_running"
  | "refused_before_terminal"
  | "failed_without_marker_before_terminal";

function makeResolvedRefusalAdapter(options: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly nativeThreadId: string;
  readonly ensureNativeThreadId?: (forceNew?: boolean) => string;
  readonly resumeNativeThreadId?: () => string;
  readonly providerThreadId: ProviderThreadId;
  readonly outcomes: Array<RegressionTurnOutcome>;
  readonly started: Array<ProviderAdapter.ProviderAdapterV2TurnInput>;
  readonly injected?: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext>;
  readonly enableNativeInjection?: boolean;
  readonly injectHistoryResult?: boolean | (() => boolean);
  readonly onInjectHistory?: (history: ProviderAdapter.ProviderAdapterV2HistoricalContext) => void;
  readonly emitCommandOnLeaveRunning?: boolean;
  readonly commandOutputForTurn?: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) => string;
  readonly getModelContextWindow?: () => number | undefined;
  readonly contextUsage?: () => OrchestrationV2ProviderThread["contextUsage"] | undefined;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly onInterruptTurn?: (providerTurnId: ProviderTurnId) => void;
  readonly enableCompactThread?: boolean;
  readonly enableResumeTurn?: boolean;
  readonly resumedTurns?: Array<{
    readonly providerThreadId: ProviderThreadId;
    readonly attemptId: ProviderAdapter.ProviderAdapterV2TurnInput["attemptId"];
  }>;
  readonly compactedTurns?: Array<ProviderAdapter.ProviderAdapterV2TurnInput>;
}) {
  return Effect.gen(function* () {
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const openTurns = new Map<
      ProviderTurnId,
      {
        readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
        readonly providerTurn: OrchestrationV2ProviderTurn;
      }
    >();
    const effectiveCapabilities = options.capabilities ?? CodexProviderCapabilitiesV2;

    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId: options.instanceId,
      driver: options.driver,
      getCapabilities: () => Effect.succeed(effectiveCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          return {
            instanceId: options.instanceId,
            driver: options.driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver: options.driver,
              providerInstanceId: options.instanceId,
              status: "ready",
              cwd: process.cwd(),
              model: input.modelSelection.model,
              capabilities: effectiveCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId, existingProviderThread, forceNewNativeThread }) => {
              const usage = options.contextUsage?.();
              return Effect.succeed({
                id: existingProviderThread?.id ?? options.providerThreadId,
                driver: options.driver,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: options.driver,
                  nativeId:
                    options.ensureNativeThreadId?.(forceNewNativeThread) ??
                    options.resumeNativeThreadId?.() ??
                    options.nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                ...(usage === undefined ? {} : { contextUsage: usage }),
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: existingProviderThread?.handoffIds ?? [],
                forkedFrom: existingProviderThread?.forkedFrom ?? null,
                createdAt: existingProviderThread?.createdAt ?? now,
                updatedAt: now,
              });
            },
            resumeThread: ({ providerThread }) => {
              const targetNativeId = options.resumeNativeThreadId?.();
              const usage = options.contextUsage?.();
              return Effect.succeed({
                ...providerThread,
                ...(usage === undefined ? {} : { contextUsage: usage }),
                ...(targetNativeId === undefined
                  ? {}
                  : {
                      nativeThreadRef: {
                        driver: options.driver,
                        nativeId: targetNativeId,
                        strength: "strong" as const,
                      },
                    }),
              });
            },
            ...(options.getModelContextWindow === undefined
              ? {}
              : {
                  getModelContextWindow: () => options.getModelContextWindow?.(),
                }),
            ...(options.enableNativeInjection
              ? {
                  injectHistory: (
                    history: ProviderAdapter.ProviderAdapterV2HistoricalContext & {
                      readonly providerThread: unknown;
                    },
                  ) =>
                    Effect.sync(() => {
                      const entry = {
                        messages: history.messages,
                        context: history.context,
                      };
                      options.onInjectHistory?.(entry);
                      const accepted =
                        typeof options.injectHistoryResult === "function"
                          ? options.injectHistoryResult()
                          : (options.injectHistoryResult ?? true);
                      if (accepted) {
                        options.injected?.push(entry);
                      }
                      return accepted;
                    }),
                }
              : {}),
            startTurn: (turn) =>
              Effect.gen(function* () {
                const outcome = options.outcomes.shift() ?? "accepted";
                options.started.push(turn);
                const delivery = yield* ProviderAdapter.ProviderPromptDelivery;
                const settle = delivery?.claim();
                const startedAt = yield* DateTime.now;
                const turnId = ProviderTurnId.make(
                  `provider-turn:${options.instanceId}:${turn.attemptId}`,
                );
                const weakAttemptNativeRef = {
                  driver: options.driver,
                  nativeId: `msg_ec_turn_${options.nativeThreadId}:${turn.attemptId}`,
                  strength: "weak" as const,
                };
                if (outcome === "refused_resolved") {
                  // OpenCode2 resolved refusal: resolves cleanly after emitting marked unsent turn + terminal failure.
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver: options.driver,
                    providerTurn: ProviderAdapter.markPromptUnsent({
                      id: turnId,
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: weakAttemptNativeRef,
                      ordinal: turn.providerTurnOrdinal,
                      status: "failed",
                      startedAt,
                      completedAt: startedAt,
                    }),
                  });
                  yield* Queue.offer(events, {
                    type: "turn.terminal",
                    driver: options.driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turnId,
                    runOrdinal: turn.runOrdinal,
                    failureItemOrdinal: 1,
                    status: "failed",
                    failure: {
                      message: "previous turn still stopping",
                      code: "turn_refused",
                      class: "provider_error",
                      retryable: true,
                    },
                    threadDisposition: "reusable",
                  });
                  if (settle) yield* settle("unsent");
                  return;
                }

                if (
                  outcome === "refused_before_terminal" ||
                  outcome === "failed_without_marker_before_terminal"
                ) {
                  const baseTurn = {
                    id: turnId,
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: weakAttemptNativeRef,
                    ordinal: turn.providerTurnOrdinal,
                    status: "failed" as const,
                    startedAt,
                    completedAt: startedAt,
                  };
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver: options.driver,
                    providerTurn:
                      outcome === "refused_before_terminal"
                        ? ProviderAdapter.markPromptUnsent(baseTurn)
                        : baseTurn,
                  });
                  if (settle) {
                    yield* settle(outcome === "refused_before_terminal" ? "unsent" : "uncertain");
                  }
                  return;
                }

                if (settle) yield* settle("accepted");
                const runningTurn = {
                  id: turnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: weakAttemptNativeRef,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running" as const,
                  startedAt,
                  completedAt: null,
                };
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver: options.driver,
                  providerTurn: runningTurn,
                });

                if (outcome === "leave_running") {
                  openTurns.set(turnId, { turn, providerTurn: runningTurn });
                  if (options.emitCommandOnLeaveRunning) {
                    const cmdOutput = options.commandOutputForTurn?.(turn) ?? "accepted-attempt-1";
                    yield* Queue.offer(events, {
                      type: "turn_item.updated",
                      driver: options.driver,
                      turnItem: {
                        id: TurnItemId.make(`cmd-item:${turn.attemptId}`),
                        threadId: turn.providerThread.appThreadId ?? ThreadId.make("unknown"),
                        runId: turn.runId,
                        nodeId: turn.rootNodeId,
                        providerThreadId: turn.providerThread.id,
                        providerTurnId: turnId,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 2,
                        status: "completed",
                        title: "Run check",
                        startedAt,
                        completedAt: startedAt,
                        updatedAt: startedAt,
                        type: "command_execution",
                        input: "run-check",
                        output: cmdOutput,
                        exitCode: 0,
                      },
                    });
                  }
                  return;
                }

                const completedAt = yield* DateTime.now;
                if (outcome === "failed_after_accept") {
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver: options.driver,
                    providerTurn: {
                      ...runningTurn,
                      status: "failed",
                      completedAt,
                    },
                  });
                  yield* Queue.offer(events, {
                    type: "turn.terminal",
                    driver: options.driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turnId,
                    runOrdinal: turn.runOrdinal,
                    failureItemOrdinal: 2,
                    status: "failed",
                    failure: {
                      message: "execution failed after acceptance",
                      code: "runtime_error",
                      class: "provider_error",
                      retryable: true,
                    },
                    threadDisposition: "reusable",
                  });
                  return;
                }

                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver: options.driver,
                  providerTurn: {
                    ...runningTurn,
                    status: "completed",
                    completedAt,
                  },
                });
                yield* Queue.offer(events, {
                  type: "turn.terminal",
                  driver: options.driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turnId,
                  runOrdinal: turn.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                });
              }),
            ...(options.enableCompactThread
              ? {
                  compactThread: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
                    Effect.gen(function* () {
                      options.compactedTurns?.push(turn);
                      const startedAt = yield* DateTime.now;
                      const turnId = ProviderTurnId.make(
                        `provider-turn:${options.instanceId}:compact:${turn.attemptId}`,
                      );
                      yield* Queue.offer(events, {
                        type: "provider_turn.updated",
                        driver: options.driver,
                        providerTurn: {
                          id: turnId,
                          providerThreadId: turn.providerThread.id,
                          nodeId: turn.rootNodeId,
                          runAttemptId: turn.attemptId,
                          nativeTurnRef: null,
                          ordinal: turn.providerTurnOrdinal,
                          status: "completed",
                          startedAt,
                          completedAt: startedAt,
                        },
                      });
                      yield* Queue.offer(events, {
                        type: "turn.terminal",
                        driver: options.driver,
                        providerThreadId: turn.providerThread.id,
                        providerTurnId: turnId,
                        runOrdinal: turn.runOrdinal,
                        status: "completed",
                        failure: null,
                        threadDisposition: "reusable",
                      });
                    }),
                }
              : {}),
            ...(options.enableResumeTurn
              ? {
                  resumeTurn: (
                    input: Omit<
                      ProviderAdapter.ProviderAdapterV2TurnInput,
                      "message" | "resume"
                    > & {
                      readonly messageId: MessageId;
                    },
                  ) =>
                    Effect.gen(function* () {
                      options.resumedTurns?.push({
                        providerThreadId: input.providerThread.id,
                        attemptId: input.attemptId,
                      });
                      const startedAt = yield* DateTime.now;
                      const turnId = ProviderTurnId.make(
                        `provider-turn:${options.instanceId}:resume:${input.attemptId}`,
                      );
                      yield* Queue.offer(events, {
                        type: "provider_turn.updated",
                        driver: options.driver,
                        providerTurn: {
                          id: turnId,
                          providerThreadId: input.providerThread.id,
                          nodeId: input.rootNodeId,
                          runAttemptId: input.attemptId,
                          nativeTurnRef: null,
                          ordinal: input.providerTurnOrdinal,
                          status: "completed",
                          startedAt,
                          completedAt: startedAt,
                        },
                      });
                      yield* Queue.offer(events, {
                        type: "turn.terminal",
                        driver: options.driver,
                        providerThreadId: input.providerThread.id,
                        providerTurnId: turnId,
                        runOrdinal: input.runOrdinal,
                        status: "completed",
                        failure: null,
                        threadDisposition: "reusable",
                      });
                    }),
                }
              : {}),
            steerTurn: () => Effect.void,
            interruptTurn: ({ providerTurnId }) =>
              Effect.gen(function* () {
                options.onInterruptTurn?.(providerTurnId);
                const open = openTurns.get(providerTurnId) ?? Array.from(openTurns.values()).at(-1);
                if (open === undefined) return;
                openTurns.delete(open.providerTurn.id);
                const doneAt = yield* DateTime.now;
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver: options.driver,
                  providerTurn: {
                    ...open.providerTurn,
                    id: providerTurnId,
                    status: "interrupted",
                    completedAt: doneAt,
                  },
                });
                yield* Queue.offer(events, {
                  type: "turn.terminal",
                  driver: options.driver,
                  providerThreadId: open.turn.providerThread.id,
                  providerTurnId,
                  runOrdinal: open.turn.runOrdinal,
                  status: "interrupted",
                  failure: null,
                  threadDisposition: "reusable",
                });
              }),
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    return { adapter, events };
  });
}

function dispatchAndWaitForTerminal(
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
  command: Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0],
) {
  return Effect.gen(function* () {
    const settled = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (e) =>
          e.type === "run.updated" &&
          (e.payload.status === "completed" ||
            e.payload.status === "failed" ||
            e.payload.status === "interrupted" ||
            e.payload.status === "waiting"),
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* orchestrator.dispatch(command);
    yield* worker.drain();
    yield* Fiber.join(settled);
    yield* worker.drain();
  });
}

function dispatchAndWaitForRunningAttempt(
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
  threadId: ThreadId,
  command: Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0],
  options?: { readonly waitForCommandItem?: boolean },
) {
  return Effect.gen(function* () {
    const before = yield* orchestrator.getThreadProjection(threadId);
    const priorAttemptIds = new Set(before.attempts.map((a) => a.id));
    const priorTurnItemIds = new Set(before.turnItems.map((i) => i.id));
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (e) =>
          e.type === "provider-turn.updated" &&
          e.payload.status === "running" &&
          e.payload.runAttemptId !== null &&
          !priorAttemptIds.has(e.payload.runAttemptId),
      ),
      Stream.map((e) => (e.type === "provider-turn.updated" ? e.payload.runAttemptId : undefined)),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkScoped({ startImmediately: true }),
    );
    const commandPersisted = options?.waitForCommandItem
      ? yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (e) =>
              e.type === "turn-item.updated" &&
              e.payload.type === "command_execution" &&
              !priorTurnItemIds.has(e.payload.id),
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        )
      : undefined;
    yield* orchestrator.dispatch(command);
    yield* worker.drain();
    const collected = yield* Fiber.join(running);
    if (commandPersisted !== undefined) {
      yield* Fiber.join(commandPersisted);
    }
    yield* worker.drain();
    const runningAttemptId = Array.from(collected)[0]!;
    const after = yield* orchestrator.getThreadProjection(threadId);
    const activeRun = after.runs.at(-1)!;
    assert.equal(activeRun.activeAttemptId, runningAttemptId);
    return { run: activeRun, attemptId: runningAttemptId, projection: after };
  });
}

it.effect(
  "covers an accepted empty manual resume on the same native session across two follow-ups and SQLite runtime reconstruction",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-resume-reconstruct-" });
      const dbPath = path.join(tempDir, "statev2.sqlite");
      const databaseLayer = SqlitePersistence.layerFromPath(dbPath).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const ocDriver = ProviderDriverKind.make("opencode");
      const ocInstanceId = ProviderInstanceId.make("opencode");
      const ocSelection = { instanceId: ocInstanceId, model: "openai/gpt-5" };
      const threadId = ThreadId.make("thread-resume-post-accepted-reconstruct");
      const providerThreadId = ProviderThreadId.make("pt-resume-reconstruct");
      const nativeThreadId = "native-resume-reconstruct";

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: ocInstanceId,
            driver: ocDriver,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [
              {
                slug: ocSelection.model,
                name: ocSelection.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      // Runtime 1: S (accepted) -> S (refused_resolved) -> R (accepted manual resume)
      const runtime1Started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const phase1 = yield* Effect.scoped(
        Effect.gen(function* () {
          const { adapter } = yield* makeResolvedRefusalAdapter({
            instanceId: ocInstanceId,
            driver: ocDriver,
            nativeThreadId,
            providerThreadId,
            outcomes: ["accepted", "refused_resolved", "accepted"],
            started: runtime1Started,
          });
          const layer = ProviderReplayHarness.layerWithRegistry(
            { name: "resume-reconstruct-phase1" },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            {
              databaseLayer,
              runEffectWorker: false,
              providers: makeProviders(),
            },
          );
          return yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const eventSink = yield* EventSink.EventSinkV2;

            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("create-resume-rec"),
              threadId,
              projectId: ProjectId.make("project-resume-rec"),
              title: "Resume reconstruction",
              modelSelection: ocSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: process.cwd(),
              createdBy: "user",
              creationSource: "web",
            });

            // Turn 0: accepted
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("dispatch-rec-0"),
              threadId,
              messageId: MessageId.make("msg-rec-0"),
              teamSlot: null,
              text: "0-original.",
              attachments: [makeRegressionImage("input-0.png")],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });

            // Turn 1: resolved refusal before submission
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("dispatch-rec-1"),
              threadId,
              messageId: MessageId.make("msg-rec-1"),
              teamSlot: null,
              text: "1-original.",
              attachments: [makeRegressionImage("input-1.png")],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });

            const afterRefusal = yield* orchestrator.getThreadProjection(threadId);
            const refusedRun = afterRefusal.runs.at(-1)!;
            const refusedTurn = afterRefusal.providerTurns.find(
              (turn) => turn.runAttemptId === refusedRun.activeAttemptId,
            );
            assert.isDefined(refusedTurn);
            assert.isTrue(ProviderAdapter.isPromptUnsent(refusedTurn!));

            // Mark refused run interrupted so manual continuation is permitted, then send empty manual resume.
            const now = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("evt-interrupt-rec-1"),
                  type: "run.updated",
                  threadId,
                  runId: refusedRun.id,
                  providerInstanceId: ocInstanceId,
                  occurredAt: now,
                  payload: { ...refusedRun, status: "interrupted", completedAt: now },
                },
              ],
            });
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("dispatch-rec-2-resume"),
              threadId,
              messageId: MessageId.make("msg-rec-2-resume"),
              teamSlot: null,
              text: "",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              manualContinuationOfRunId: refusedRun.id,
              createdBy: "user",
              creationSource: "web",
            });
            return yield* orchestrator.getThreadProjection(threadId);
          }).pipe(Effect.provide(layer));
        }),
      );

      assert.lengthOf(runtime1Started, 3);
      assert.equal(countSubstr(runtime1Started[2]!.message.text, "1-original."), 1);
      assert.deepEqual(
        runtime1Started[2]!.message.attachments.map((a) => a.name),
        ["input-1.png"],
      );
      assert.equal(phase1.runs.at(-1)!.status, "completed");

      // Runtime 2: reconstructed fresh from the same SQLite DB -> send TWO follow-up ordinary turns.
      const runtime2Started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { adapter } = yield* makeResolvedRefusalAdapter({
            instanceId: ocInstanceId,
            driver: ocDriver,
            nativeThreadId,
            providerThreadId,
            outcomes: ["accepted", "accepted"],
            started: runtime2Started,
          });
          const layer = ProviderReplayHarness.layerWithRegistry(
            { name: "resume-reconstruct-phase2" },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            {
              databaseLayer,
              runEffectWorker: false,
              providers: makeProviders(),
            },
          );
          return yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

            // Follow-up 1 (Turn 3)
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("dispatch-rec-3"),
              threadId,
              messageId: MessageId.make("msg-rec-3"),
              teamSlot: null,
              text: "3-original.",
              attachments: [makeRegressionImage("input-3.png")],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });

            // Follow-up 2 (Turn 4)
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("dispatch-rec-4"),
              threadId,
              messageId: MessageId.make("msg-rec-4"),
              teamSlot: null,
              text: "4-original.",
              attachments: [makeRegressionImage("input-4.png")],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
          }).pipe(Effect.provide(layer));
        }),
      );

      assert.lengthOf(runtime2Started, 2);
      // Neither follow-up may repeat 1-original.
      assert.equal(countSubstr(runtime2Started[0]!.message.text, "1-original."), 0);
      assert.equal(countSubstr(runtime2Started[0]!.message.text, "3-original."), 1);
      assert.deepEqual(
        runtime2Started[0]!.message.attachments.map((a) => a.name),
        ["input-3.png"],
      );
      assert.equal(countSubstr(runtime2Started[1]!.message.text, "1-original."), 0);
      assert.equal(countSubstr(runtime2Started[1]!.message.text, "4-original."), 1);
      assert.deepEqual(
        runtime2Started[1]!.message.attachments.map((a) => a.name),
        ["input-4.png"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "credits only actual injected items during mixed native injection and retains a withheld resume item when its prompt is refused",
  () =>
    Effect.gen(function* () {
      const ocDriver = ProviderDriverKind.make("opencode");
      const ocInstanceId = ProviderInstanceId.make("opencode");
      const ocSelection = { instanceId: ocInstanceId, model: "openai/gpt-5" };
      const threadId = ThreadId.make("thread-mixed-native-injection");
      const providerThreadId = ProviderThreadId.make("pt-mixed-native");
      const nativeThreadId = "native-mixed-injection";

      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const injected: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
      const { adapter } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId,
        providerThreadId,
        outcomes: [
          "refused_resolved",
          "refused_resolved",
          "refused_resolved",
          "accepted",
          "accepted",
        ],
        started,
        injected,
        enableNativeInjection: true,
      });

      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: "mixed-native-injection" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          runEffectWorker: false,
          providers: Effect.succeed([
            {
              instanceId: ocInstanceId,
              driver: ocDriver,
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [
                {
                  slug: ocSelection.model,
                  name: ocSelection.model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ]),
        },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-mixed-inj"),
          threadId,
          projectId: ProjectId.make("project-mixed-inj"),
          title: "Mixed native injection",
          modelSelection: ocSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });

        // Turn 0 refused
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("dispatch-mix-0"),
          threadId,
          messageId: MessageId.make("msg-mix-0"),
          teamSlot: null,
          text: "0-original.",
          attachments: [makeRegressionImage("input-0.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        // Turn 1 refused
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("dispatch-mix-1"),
          threadId,
          messageId: MessageId.make("msg-mix-1"),
          teamSlot: null,
          text: "1-original.",
          attachments: [makeRegressionImage("input-1.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const beforeResume = yield* orchestrator.getThreadProjection(threadId);
        const run0 = beforeResume.runs[0]!;
        const run1 = beforeResume.runs[1]!;
        const actualProviderThreadId = run0.providerThreadId ?? providerThreadId;
        const item0Id = TurnItemId.make(`turn-item:message:${run0.userMessageId}`);
        const item1Id = TurnItemId.make(`turn-item:message:${run1.userMessageId}`);
        const now = yield* DateTime.now;
        // Mark run1 interrupted and persist a mixed pending handoff containing BOTH 0-original. and 1-original.
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("evt-interrupt-mix-1"),
              type: "run.updated",
              threadId,
              runId: run1.id,
              providerInstanceId: ocInstanceId,
              occurredAt: now,
              payload: { ...run1, status: "interrupted", completedAt: now },
            },
            {
              id: EventId.make("evt-mixed-handoff-seed"),
              type: "context-handoff.updated",
              threadId,
              runId: run1.id,
              providerInstanceId: ocInstanceId,
              occurredAt: now,
              payload: {
                id: beforeResume.contextHandoffs[0]?.id ?? (`handoff:mixed:${threadId}` as never),
                transferId: null,
                threadId,
                targetRunId: run1.id,
                fromProviderThreadIds: [actualProviderThreadId],
                toProviderThreadId: actualProviderThreadId,
                coveredRunOrdinals: { from: 1, to: 2 },
                strategy: "delta_since_target_last_seen",
                status: "ready",
                summaryMessageId: null,
                summaryText: "",
                history: {
                  messages: [
                    {
                      role: "user",
                      kind: "user_message",
                      threadId,
                      runId: run0.id,
                      providerThreadId: actualProviderThreadId,
                      itemId: item0Id,
                      status: "completed",
                      runStatus: "failed",
                      text: "0-original.",
                    },
                    {
                      role: "user",
                      kind: "user_message",
                      threadId,
                      runId: run1.id,
                      providerThreadId: actualProviderThreadId,
                      itemId: item1Id,
                      status: "completed",
                      runStatus: "interrupted",
                      text: "1-original.",
                    },
                  ],
                  coverage: "Prior unsent requests 0 and 1.",
                  omittedItems: 0,
                  omittedItemIds: [],
                },
                createdByProviderInstanceId: ocInstanceId,
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
        });

        // Turn 2: empty manual resume of run1 -> injects 0-original. natively, then prompt 1-original. is REFUSED.
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("dispatch-mix-2-resume"),
          threadId,
          messageId: MessageId.make("msg-mix-2-resume"),
          teamSlot: null,
          text: "",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          manualContinuationOfRunId: run1.id,
          createdBy: "user",
          creationSource: "web",
        });

        const afterRefusedResume = yield* orchestrator.getThreadProjection(threadId);
        const injectedHandoff = afterRefusedResume.contextHandoffs.find(
          (handoff) => handoff.delivery?.status === "injected",
        );
        assert.isDefined(injectedHandoff);
        // 0-original. WAS injected; withheld 1-original. MUST NOT be credited before prompt acceptance.
        assert.isTrue(injectedHandoff!.delivery!.itemIds.includes(item0Id));
        assert.isFalse(injectedHandoff!.delivery!.itemIds.includes(item1Id));

        // Turn 3: ordinary follow-up 3-original. (accepted) -> must recover 1-original. without repeating 0-original.
        const injectedBeforeTurn3 = injected.length;
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("dispatch-mix-3"),
          threadId,
          messageId: MessageId.make("msg-mix-3"),
          teamSlot: null,
          text: "3-original.",
          attachments: [makeRegressionImage("input-3.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const turn3InjectedText = injected
          .slice(injectedBeforeTurn3)
          .flatMap((batch) => batch.messages.map((m) => m.text))
          .join("\n");
        const turn3Supplied = `${turn3InjectedText}\n${started[3]!.message.text}`;
        assert.equal(countSubstr(turn3Supplied, "0-original."), 0);
        assert.equal(countSubstr(turn3Supplied, "1-original."), 1);
        assert.equal(countSubstr(turn3Supplied, "3-original."), 1);
        assert.deepEqual(
          started[3]!.message.attachments.map((a) => a.name),
          ["input-0.png", "input-1.png", "input-3.png"],
        );

        // Turn 4: ordinary follow-up 4-original. -> clean, no repetition
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("dispatch-mix-4"),
          threadId,
          messageId: MessageId.make("msg-mix-4"),
          teamSlot: null,
          text: "4-original.",
          attachments: [makeRegressionImage("input-4.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        assert.equal(countSubstr(started[4]!.message.text, "1-original."), 0);
        assert.equal(countSubstr(started[4]!.message.text, "4-original."), 1);
        assert.deepEqual(
          started[4]!.message.attachments.map((a) => a.name),
          ["input-4.png"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "recovers only the refused steering replacement input and image after restart_active interrupts an accepted attempt",
  () =>
    Effect.gen(function* () {
      const ocDriver = ProviderDriverKind.make("opencode");
      const ocInstanceId = ProviderInstanceId.make("opencode");
      const ocSelection = { instanceId: ocInstanceId, model: "openai/gpt-5" };
      const threadId = ThreadId.make("thread-steer-restart-refusal");
      const providerThreadId = ProviderThreadId.make("pt-steer-restart-refusal");
      const nativeThreadId = "native-steer-restart-refusal";

      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const { adapter } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId,
        providerThreadId,
        outcomes: ["leave_running", "refused_resolved", "accepted", "accepted"],
        started,
        emitCommandOnLeaveRunning: true,
      });

      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: "steer-restart-refusal" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          runEffectWorker: false,
          providers: Effect.succeed([
            {
              instanceId: ocInstanceId,
              driver: ocDriver,
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [
                {
                  slug: ocSelection.model,
                  name: ocSelection.model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ]),
        },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-steer-ref"),
          threadId,
          projectId: ProjectId.make("project-steer-ref"),
          title: "Steer restart refusal",
          modelSelection: ocSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });

        // 1) Start Turn A with text A and image A; accept and leave running.
        const runningA = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("dispatch-steer-A"),
          threadId,
          messageId: MessageId.make("msg-steer-A"),
          teamSlot: null,
          text: "0-original.",
          attachments: [makeRegressionImage("input-0.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(runningA);

        const afterA = yield* orchestrator.getThreadProjection(threadId);
        const firstRun = afterA.runs[0]!;

        // 2) Dispatch B with restart_active on firstRun; interrupts A, refuses B before submission.
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("dispatch-steer-B"),
          threadId,
          messageId: MessageId.make("msg-steer-B"),
          teamSlot: null,
          text: "1-original.",
          attachments: [makeRegressionImage("input-1.png")],
          dispatchMode: { type: "restart_active", targetRunId: firstRun.id },
          createdBy: "user",
          creationSource: "web",
        });

        const afterB = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(afterB.runs, 1);
        assert.lengthOf(afterB.attempts, 2);
        const attempt2Turn = afterB.providerTurns.find(
          (t) => t.runAttemptId === afterB.attempts[1]!.id,
        );
        assert.isDefined(attempt2Turn);
        assert.isTrue(ProviderAdapter.isPromptUnsent(attempt2Turn!));

        // 3) Dispatch C -> must recover ONLY 1-original. + input-1.png alongside 2-original. + input-2.png.
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("dispatch-steer-C"),
          threadId,
          messageId: MessageId.make("msg-steer-C"),
          teamSlot: null,
          text: "2-original.",
          attachments: [makeRegressionImage("input-2.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        assert.lengthOf(started, 3);
        const promptC = started[2]!.message.text;
        assert.equal(countSubstr(promptC, "0-original."), 0);
        assert.equal(countSubstr(promptC, "accepted-attempt-1"), 0);
        assert.equal(countSubstr(promptC, "1-original."), 1);
        assert.equal(countSubstr(promptC, "2-original."), 1);
        assert.isTrue(promptC.indexOf("1-original.") < promptC.indexOf("2-original."));
        assert.deepEqual(
          started[2]!.message.attachments.map((a) => a.name),
          ["input-1.png", "input-2.png"],
        );

        // 4) Dispatch D -> must repeat neither 0-original. nor 1-original.
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("dispatch-steer-D"),
          threadId,
          messageId: MessageId.make("msg-steer-D"),
          teamSlot: null,
          text: "3-original.",
          attachments: [makeRegressionImage("input-3.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        assert.lengthOf(started, 4);
        assert.equal(countSubstr(started[3]!.message.text, "0-original."), 0);
        assert.equal(countSubstr(started[3]!.message.text, "1-original."), 0);
        assert.equal(countSubstr(started[3]!.message.text, "3-original."), 1);
        assert.deepEqual(
          started[3]!.message.attachments.map((a) => a.name),
          ["input-3.png"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "carries undelivered images across authorized provider switches and refusals, retires on acceptance across return switches, and respects fresh-context boundaries",
  () =>
    Effect.gen(function* () {
      const driverA = ProviderDriverKind.make("opencode");
      const instanceA = ProviderInstanceId.make("opencode");
      const selectionA = { instanceId: instanceA, model: "openai/gpt-5" };

      const driverB = ProviderDriverKind.make("opencode");
      const instanceB = ProviderInstanceId.make("codex_alternate");
      const selectionB = { instanceId: instanceB, model: "openai/gpt-5.4" };

      const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const injectedB: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];

      const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
        instanceId: instanceA,
        driver: driverA,
        nativeThreadId: "native-switch-A",
        providerThreadId: ProviderThreadId.make("pt-switch-A"),
        outcomes: ["accepted", "refused_resolved", "accepted", "refused_resolved"],
        started: startedA,
      });
      const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
        instanceId: instanceB,
        driver: driverB,
        nativeThreadId: "native-switch-B",
        providerThreadId: ProviderThreadId.make("pt-switch-B"),
        // Switch 1 refused after native injection, retry accepted, follow-up accepted, fresh-context negative control accepted.
        outcomes: ["refused_resolved", "accepted", "accepted", "accepted"],
        started: startedB,
        injected: injectedB,
        enableNativeInjection: true,
      });

      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: "switch-undelivered-images" },
        ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
        {
          runEffectWorker: false,
          providers: Effect.succeed([
            {
              instanceId: instanceA,
              driver: driverA,
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [
                {
                  slug: selectionA.model,
                  name: selectionA.model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
            {
              instanceId: instanceB,
              driver: driverB,
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [
                {
                  slug: selectionB.model,
                  name: selectionB.model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ]),
        },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread-switch-images-main");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-sw-img"),
          threadId,
          projectId: ProjectId.make("project-sw-img"),
          title: "Switch undelivered images",
          modelSelection: selectionA,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });

        // Turn 0 on A: accepted with input-0.png
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("sw-0"),
          threadId,
          messageId: MessageId.make("msg-sw-0"),
          modelSelection: selectionA,
          teamSlot: null,
          text: "0-original.",
          attachments: [makeRegressionImage("input-0.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        // Turn 1 on A: refused with input-1.png
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("sw-1"),
          threadId,
          messageId: MessageId.make("msg-sw-1"),
          modelSelection: selectionA,
          teamSlot: null,
          text: "1-original.",
          attachments: [makeRegressionImage("input-1.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        // Turn 2 switches to B (native injection settles text, then prompt is REFUSED) -> carries input-1.png + input-2.png
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("sw-2"),
          threadId,
          messageId: MessageId.make("msg-sw-2"),
          modelSelection: selectionB,
          teamSlot: null,
          text: "2-original.",
          attachments: [makeRegressionImage("input-2.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        assert.lengthOf(startedB, 1);
        assert.deepEqual(
          startedB[0]!.message.attachments.map((a) => a.name),
          ["input-1.png", "input-2.png"],
        );

        // Turn 3 retries on B (ACCEPTED) -> MUST still carry input-1.png + input-2.png + input-3.png (and NOT input-0.png)
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("sw-3"),
          threadId,
          messageId: MessageId.make("msg-sw-3"),
          modelSelection: selectionB,
          teamSlot: null,
          text: "3-original.",
          attachments: [makeRegressionImage("input-3.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        assert.lengthOf(startedB, 2);
        assert.deepEqual(
          startedB[1]!.message.attachments.map((a) => a.name),
          ["input-1.png", "input-2.png", "input-3.png"],
        );

        // Turn 4 on B -> images retired, only input-4.png
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("sw-4"),
          threadId,
          messageId: MessageId.make("msg-sw-4"),
          modelSelection: selectionB,
          teamSlot: null,
          text: "4-original.",
          attachments: [makeRegressionImage("input-4.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        assert.lengthOf(startedB, 3);
        assert.deepEqual(
          startedB[2]!.message.attachments.map((a) => a.name),
          ["input-4.png"],
        );

        // Turn 5 switches BACK to A -> input-1.png was retired by durable receipt on B, so ONLY input-5.png
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("sw-5-return-A"),
          threadId,
          messageId: MessageId.make("msg-sw-5"),
          modelSelection: selectionA,
          teamSlot: null,
          text: "5-original.",
          attachments: [makeRegressionImage("input-5.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        assert.lengthOf(startedA, 3);
        assert.deepEqual(
          startedA[2]!.message.attachments.map((a) => a.name),
          ["input-5.png"],
        );

        // Fresh-context negative control on a second thread: refused image on A MUST NOT cross freshContext:true to B.
        const freshThreadId = ThreadId.make("thread-switch-images-fresh");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-sw-fresh"),
          threadId: freshThreadId,
          projectId: ProjectId.make("project-sw-img"),
          title: "Fresh boundary negative control",
          modelSelection: selectionA,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("sw-fresh-0"),
          threadId: freshThreadId,
          messageId: MessageId.make("msg-sw-fresh-0"),
          modelSelection: selectionA,
          teamSlot: null,
          text: "pre-fresh-refused.",
          attachments: [makeRegressionImage("pre-fresh.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("sw-fresh-1"),
          threadId: freshThreadId,
          messageId: MessageId.make("msg-sw-fresh-1"),
          modelSelection: selectionB,
          teamSlot: null,
          text: "post-fresh.",
          attachments: [makeRegressionImage("post-fresh.png")],
          freshContext: true,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        assert.lengthOf(startedB, 4);
        assert.deepEqual(
          startedB[3]!.message.attachments.map((a) => a.name),
          ["post-fresh.png"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  ["ordinary", "auto", "full-access", true, true],
  ["native", "native", "full-access", true, false],
  ["supervised", "auto", "approval-required", true, false],
  ["unavailable", "auto", "full-access", false, false],
] as const)(
  "gates Team roster on multi-segment absolute path prompts under %s settings while preserving genuine slash commands and attachments",
  ([label, executionMode, runtimeMode, canDelegate, expectRoster]) =>
    Effect.gen(function* () {
      const ocDriver = driver;
      const ocInstanceId = instanceId;
      const ocSelection = modelSelection;
      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const caps = {
        ...CodexProviderCapabilitiesV2,
        tools: { ...CodexProviderCapabilitiesV2.tools, supportsMcpTools: canDelegate },
        subagents: { ...CodexProviderCapabilitiesV2.subagents, supportsSubagents: canDelegate },
        approvals: {
          ...CodexProviderCapabilitiesV2.approvals,
          approvalsCanOriginateFromSubagents: runtimeMode !== "approval-required",
        },
      };
      const { adapter } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId: `native-abs-path-${label}`,
        providerThreadId: ProviderThreadId.make(`pt-abs-path-${label}`),
        outcomes: ["accepted", "accepted"],
        started,
        capabilities: caps,
      });

      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: `abs-path-team-${label}` },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          runEffectWorker: false,
          settings: {
            adaptiveExecution: {
              executionMode,
              capabilities: {
                scratchpadPolicy: "auto",
                checklistPolicy: "auto",
                teamPolicy: "auto",
              },
              orchestrationPolicy: {
                allowDynamicEscalation: true,
                escalationRiskThreshold: 0.7,
                maxParallelAgents: 4,
                maxReviewRounds: 2,
              },
            },
            agentRoles: [
              { id: "orchestrator", label: "Lead", fallbackModelSelection: ocSelection },
              { id: "coder", label: "Coder", fallbackModelSelection: ocSelection },
            ],
            agentTeams: [
              {
                id: "team1",
                label: "Team 1",
                assignments: { orchestrator: ocSelection, coder: ocSelection },
              },
            ],
          },
          providers: Effect.succeed([
            {
              instanceId: ocInstanceId,
              driver: ocDriver,
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [
                {
                  slug: ocSelection.model,
                  name: ocSelection.model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ]),
        },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`thread-abs-path-${label}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create-abs-${label}`),
          threadId,
          projectId: ProjectId.make(`project-abs-${label}`),
          title: `Absolute path ${label}`,
          modelSelection: ocSelection,
          runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`assign-abs-${label}`),
          threadId,
          agentRoleAssignments: { orchestrator: ocSelection, coder: ocSelection },
        });

        const promptText = "/home/user/project/file.ts needs review";
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make(`dispatch-abs-0-${label}`),
          threadId,
          messageId: MessageId.make(`msg-abs-0-${label}`),
          teamSlot: "team1",
          text: promptText,
          attachments: [makeRegressionImage("abs-0.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        assert.lengthOf(started, 1);
        assert.include(started[0]!.message.text, promptText);
        assert.deepEqual(
          started[0]!.message.attachments.map((a) => a.name),
          ["abs-0.png"],
        );
        const rosterCount = countSubstr(started[0]!.message.text, "You are leading an agent team.");
        assert.equal(rosterCount, expectRoster ? 1 : 0);

        // Genuine single-segment slash command still bypasses roster injection.
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make(`dispatch-abs-1-${label}`),
          threadId,
          messageId: MessageId.make(`msg-abs-1-${label}`),
          teamSlot: "team1",
          text: "/status check",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        assert.lengthOf(started, 2);
        assert.equal(started[1]!.message.text, "/status check");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "return switch to accepted native session after mixed steering refusal omits accepted A, delivers B and C once, and preserves A for rotated cold recovery",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "ec-return-mixed-steer-",
      });
      const dbPath = path.join(tempDir, "return-mixed.sqlite");
      const driverA = ProviderDriverKind.make("opencode");
      const instanceA = ProviderInstanceId.make("opencode");
      const selectionA = { instanceId: instanceA, model: "openai/gpt-5" };

      const driverB = ProviderDriverKind.make("opencode");
      const instanceB = ProviderInstanceId.make("codex_alternate");
      const selectionB = { instanceId: instanceB, model: "openai/gpt-5.4" };

      const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const injectedB: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
      const threadId = ThreadId.make("thread-ret-mixed");
      const ptAId = ProviderThreadId.make("pt-ret-A");
      const ptBId = ProviderThreadId.make("pt-ret-B");

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: instanceA,
            driver: driverA,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [
              {
                slug: selectionA.model,
                name: selectionA.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: instanceB,
            driver: driverB,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [
              {
                slug: selectionB.model,
                name: selectionB.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
        instanceId: instanceA,
        driver: driverA,
        nativeThreadId: "native-ret-A",
        providerThreadId: ptAId,
        outcomes: ["leave_running", "refused_resolved", "accepted", "accepted", "accepted"],
        started: startedA,
        emitCommandOnLeaveRunning: true,
      });
      const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
        instanceId: instanceB,
        driver: driverB,
        nativeThreadId: "native-ret-B",
        providerThreadId: ptBId,
        outcomes: ["accepted"],
        started: startedB,
        injected: injectedB,
        enableNativeInjection: true,
      });

      const dbPhase1 = SqlitePersistence.layerFromPath(dbPath).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const layerPhase1 = ProviderReplayHarness.layerWithRegistry(
        { name: "return-mixed-steering-recovery" },
        ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
        {
          runEffectWorker: false,
          databaseLayer: dbPhase1,
          providers: makeProviders(),
        },
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-ret-mixed"),
            threadId,
            projectId: ProjectId.make("project-ret-mixed"),
            title: "Return mixed steering",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });

          // 1) Accept A (with command output accepted-attempt-1) and leave running.
          const runningA = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("ret-A"),
            threadId,
            messageId: MessageId.make("msg-ret-A"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "0-original.",
            attachments: [makeRegressionImage("input-0.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(runningA);
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          // 2) Refuse replacement steer B on Run 1.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("ret-B"),
            threadId,
            messageId: MessageId.make("msg-ret-B"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "1-original.",
            attachments: [makeRegressionImage("input-1.png")],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });

          // 3) Switch to provider B and accept C -> provider B receives A and B legitimately + input-1.png retired.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("ret-C"),
            threadId,
            messageId: MessageId.make("msg-ret-C"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "2-original.",
            attachments: [makeRegressionImage("input-2.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const suppliedB = [
            ...injectedB.flatMap((batch) => batch.messages.map((m) => m.text)),
            startedB[0]!.message.text,
          ].join("\n");
          assert.equal(countSubstr(suppliedB, "0-original."), 1);
          assert.equal(countSubstr(suppliedB, "1-original."), 1);
          assert.equal(countSubstr(suppliedB, "2-original."), 1);
          assert.deepEqual(
            startedB[0]!.message.attachments.map((a) => a.name),
            ["input-1.png", "input-2.png"],
          );

          // 4) Return to provider A's ORIGINAL native session -> A and its command output MUST be absent; B and C once; input-1.png retired.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("ret-D"),
            threadId,
            messageId: MessageId.make("msg-ret-D"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "3-original.",
            attachments: [makeRegressionImage("input-3.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 3);
          const returnPrompt = startedA[2]!.message.text;
          assert.equal(countSubstr(returnPrompt, "0-original."), 0);
          assert.equal(countSubstr(returnPrompt, "accepted-attempt-1"), 0);
          assert.equal(countSubstr(returnPrompt, "1-original."), 1);
          assert.equal(countSubstr(returnPrompt, "2-original."), 1);
          assert.equal(countSubstr(returnPrompt, "3-original."), 1);
          assert.deepEqual(
            startedA[2]!.message.attachments.map((a) => a.name),
            ["input-3.png"],
          );

          // 5) Two subsequent prompts on A repeat neither A, B, nor C.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("ret-E"),
            threadId,
            messageId: MessageId.make("msg-ret-E"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "4-original.",
            attachments: [makeRegressionImage("input-4.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("ret-F"),
            threadId,
            messageId: MessageId.make("msg-ret-F"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "5-original.",
            attachments: [makeRegressionImage("input-5.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal(countSubstr(startedA[3]!.message.text, "0-original."), 0);
          assert.equal(countSubstr(startedA[3]!.message.text, "1-original."), 0);
          assert.equal(countSubstr(startedA[3]!.message.text, "2-original."), 0);
          assert.equal(countSubstr(startedA[4]!.message.text, "1-original."), 0);
          assert.equal(countSubstr(startedA[4]!.message.text, "2-original."), 0);
        }).pipe(Effect.provide(layerPhase1)),
      );

      // 6) Reopen SQLite with a fresh runtime whose provider A rotates to a new native ID:
      //    proves A (and its command output) remains available for full recovery on a cold replacement.
      const dbPhase2 = SqlitePersistence.layerFromPath(dbPath).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const startedRotated: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const { adapter: adapterARotated } = yield* makeResolvedRefusalAdapter({
        instanceId: instanceA,
        driver: driverA,
        nativeThreadId: "native-ret-A-rotated",
        resumeNativeThreadId: () => "native-ret-A-rotated",
        providerThreadId: ptAId,
        outcomes: ["accepted"],
        started: startedRotated,
      });
      const layerPhase2 = ProviderReplayHarness.layerWithRegistry(
        { name: "return-mixed-steering-rotated" },
        ProviderAdapterRegistry.layerFromAdapters([adapterARotated, adapterB]),
        {
          runEffectWorker: false,
          databaseLayer: dbPhase2,
          providers: makeProviders(),
        },
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("ret-G-rotated"),
            threadId,
            messageId: MessageId.make("msg-ret-G-rotated"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "6-after-rotation.",
            attachments: [makeRegressionImage("input-6.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedRotated, 1);
          assert.equal(countSubstr(startedRotated[0]!.message.text, "0-original."), 1);
          assert.equal(countSubstr(startedRotated[0]!.message.text, "1-original."), 1);
          assert.equal(countSubstr(startedRotated[0]!.message.text, "2-original."), 1);
          assert.equal(countSubstr(startedRotated[0]!.message.text, "6-after-rotation."), 1);
        }).pipe(Effect.provide(layerPhase2)),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "multiple failed-after-accept requests across native session rotation use structured delivery with exact receipts while singleton verbatim replay credits only the user item",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "ec-zero-output-multi-",
      });
      const dbPath = path.join(tempDir, "multi.sqlite");
      const ocDriver = ProviderDriverKind.make("opencode");
      const ocInstanceId = ProviderInstanceId.make("opencode");
      const ocSelection = { instanceId: ocInstanceId, model: "openai/gpt-5" };
      const threadId = ThreadId.make("thread-zero-output-multi");
      const providerThreadId = ProviderThreadId.make("pt-zero-output-multi");

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: ocInstanceId,
            driver: ocDriver,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [
              {
                slug: ocSelection.model,
                name: ocSelection.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      // Phase 1: two distinct failed-after-accept requests with terminal errors on native-1.
      const dbPhase1 = SqlitePersistence.layerFromPath(dbPath).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const startedPhase1: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const { adapter: adapterPhase1 } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId: "native-rot-1",
        providerThreadId,
        outcomes: ["failed_after_accept", "failed_after_accept"],
        started: startedPhase1,
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-zmulti"),
            threadId,
            projectId: ProjectId.make("project-zmulti"),
            title: "Zero output multi",
            modelSelection: ocSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("zmulti-0"),
            threadId,
            messageId: MessageId.make("msg-zmulti-0"),
            teamSlot: null,
            text: "first-failed-request.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("zmulti-1"),
            threadId,
            messageId: MessageId.make("msg-zmulti-1"),
            teamSlot: null,
            text: "second-failed-request.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "zmulti-phase1" },
              ProviderAdapterRegistry.layerFromAdapters([adapterPhase1]),
              { runEffectWorker: false, databaseLayer: dbPhase1, providers: makeProviders() },
            ),
          ),
        ),
      );

      // Phase 2: reopen same SQLite database with fresh runtime and rotated native ID native-rot-2.
      const dbPhase2 = SqlitePersistence.layerFromPath(dbPath).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const startedPhase2: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const { adapter: adapterPhase2 } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId: "native-rot-2",
        resumeNativeThreadId: () => "native-rot-2",
        providerThreadId,
        outcomes: ["accepted"],
        started: startedPhase2,
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("zmulti-2"),
            threadId,
            messageId: MessageId.make("msg-zmulti-2"),
            teamSlot: null,
            text: "third-recovery-request.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedPhase2, 1);
          const delivered = startedPhase2[0]!.message.text;
          assert.equal(countSubstr(delivered, "first-failed-request."), 1);
          assert.equal(countSubstr(delivered, "second-failed-request."), 1);
          assert.equal(countSubstr(delivered, "third-recovery-request."), 1);
          assert.isTrue(
            delivered.indexOf("first-failed-request.") <
              delivered.indexOf("second-failed-request."),
          );
          assert.isTrue(
            delivered.indexOf("second-failed-request.") <
              delivered.indexOf("third-recovery-request."),
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "zmulti-phase2" },
              ProviderAdapterRegistry.layerFromAdapters([adapterPhase2]),
              { runEffectWorker: false, databaseLayer: dbPhase2, providers: makeProviders() },
            ),
          ),
        ),
      );

      // Phase 3: Singleton verbatim replay on a separate thread constrains delivery.itemIds to ONLY the user item ID (error IDs go to omittedItemIds).
      const singleDbPath = path.join(tempDir, "single.sqlite");
      const singleThreadId = ThreadId.make("thread-zero-output-single");
      const singlePtId = ProviderThreadId.make("pt-zero-output-single");
      const dbSingle1 = SqlitePersistence.layerFromPath(singleDbPath).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const { adapter: adapterSingle1 } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId: "native-single-1",
        providerThreadId: singlePtId,
        outcomes: ["failed_after_accept"],
        started: [],
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-zsingle"),
            threadId: singleThreadId,
            projectId: ProjectId.make("project-zsingle"),
            title: "Zero output single",
            modelSelection: ocSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("zsingle-0"),
            threadId: singleThreadId,
            messageId: MessageId.make("msg-zsingle-0"),
            teamSlot: null,
            text: "only-failed-request.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "zsingle-phase1" },
              ProviderAdapterRegistry.layerFromAdapters([adapterSingle1]),
              { runEffectWorker: false, databaseLayer: dbSingle1, providers: makeProviders() },
            ),
          ),
        ),
      );

      const dbSingle2 = SqlitePersistence.layerFromPath(singleDbPath).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const startedSingle2: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const { adapter: adapterSingle2 } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId: "native-single-2",
        resumeNativeThreadId: () => "native-single-2",
        providerThreadId: singlePtId,
        outcomes: ["accepted"],
        started: startedSingle2,
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("zsingle-1"),
            threadId: singleThreadId,
            messageId: MessageId.make("msg-zsingle-1"),
            teamSlot: null,
            text: "follow-after-single.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const proj = yield* orchestrator.getThreadProjection(singleThreadId);
          const recoveryHandoff = proj.contextHandoffs.find(
            (h) => h.strategy === "full_thread_summary" && h.delivery?.status === "inline",
          );
          assert.isDefined(recoveryHandoff);
          const errorHistoryIds = (recoveryHandoff!.history?.messages ?? [])
            .filter((m) => m.kind === "error")
            .map((m) => m.itemId);
          const userHistoryIds = (recoveryHandoff!.history?.messages ?? [])
            .filter((m) => m.kind === "user_message")
            .map((m) => m.itemId);
          assert.deepEqual(recoveryHandoff!.delivery!.itemIds, userHistoryIds);
          const omittedIds = recoveryHandoff!.delivery!.omittedItemIds ?? [];
          for (const errId of errorHistoryIds) {
            assert.isFalse(recoveryHandoff!.delivery!.itemIds.includes(errId));
            assert.isTrue(omittedIds.includes(errId));
          }
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "zsingle-phase2" },
              ProviderAdapterRegistry.layerFromAdapters([adapterSingle2]),
              { runEffectWorker: false, databaseLayer: dbSingle2, providers: makeProviders() },
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "startup recovery after crash between marked unsent steering replacement and turn.terminal interrupts B cleanly and recovers B with its image without repeating A",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "ec-crash-unsent-steer-",
      });
      const snapshotPath = path.join(tempDir, "crash-snapshot.sqlite");
      const ocDriver = ProviderDriverKind.make("opencode");
      const ocInstanceId = ProviderInstanceId.make("opencode");
      const ocSelection = { instanceId: ocInstanceId, model: "openai/gpt-5" };
      const threadId = ThreadId.make("thread-crash-unsent-steer");
      const providerThreadId = ProviderThreadId.make("pt-crash-unsent-steer");

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: ocInstanceId,
            driver: ocDriver,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [
              {
                slug: ocSelection.model,
                name: ocSelection.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      // Phase 1: Accept A, steer with replacement B which emits durably marked isPromptUnsent provider_turn.updated WITHOUT turn.terminal, then VACUUM INTO snapshot.
      const liveDb = SqlitePersistence.layerMemory;
      const startedBefore: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const { adapter: adapterBefore } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId: "native-crash-steer",
        providerThreadId,
        outcomes: ["leave_running", "refused_before_terminal"],
        started: startedBefore,
        emitCommandOnLeaveRunning: true,
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sql = yield* SqlClient.SqlClient;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-crash-steer"),
            threadId,
            projectId: ProjectId.make("project-crash-steer"),
            title: "Crash after marked unsent steering",
            modelSelection: ocSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });

          const runningA = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("crash-A"),
            threadId,
            messageId: MessageId.make("msg-crash-A"),
            teamSlot: null,
            text: "0-crash-accepted.",
            attachments: [makeRegressionImage("crash-0.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(runningA);
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          // Await persisted marked unsent provider-turn.updated for Attempt 2 (no turn.terminal emitted).
          const unsentPersisted = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) =>
                e.type === "provider-turn.updated" &&
                e.payload.status === "failed" &&
                ProviderAdapter.isPromptUnsent(e.payload),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("crash-B"),
            threadId,
            messageId: MessageId.make("msg-crash-B"),
            teamSlot: null,
            text: "1-crash-refused-steer.",
            attachments: [makeRegressionImage("crash-1.png")],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(unsentPersisted);

          // Snapshot isolated DB before teardown (simulating abrupt process crash before turn.terminal).
          yield* sql`VACUUM INTO ${snapshotPath}`;
        }).pipe(
          Effect.provide(
            Layer.merge(
              ProviderReplayHarness.layerWithRegistry(
                { name: "crash-unsent-steer-before" },
                ProviderAdapterRegistry.layerFromAdapters([adapterBefore]),
                { runEffectWorker: false, databaseLayer: liveDb, providers: makeProviders() },
              ),
              liveDb,
            ),
          ),
        ),
      );

      // Phase 2: Reopen snapshot with recoverOnStartup: true and worker enabled.
      const snapshotDb = SqlitePersistence.layerFromPath(snapshotPath).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const startedAfter: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const { adapter: adapterAfter } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId: "native-crash-steer",
        providerThreadId,
        outcomes: ["accepted", "accepted"],
        started: startedAfter,
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* worker.drain();

          const recovered = yield* orchestrator.getThreadProjection(threadId);
          // No automatic resend on startup.
          assert.lengthOf(startedAfter, 0);
          assert.lengthOf(recovered.runs, 1);
          const recoveredRun = recovered.runs[0]!;
          assert.equal(recoveredRun.status, "interrupted");
          assert.isNotNull(recoveredRun.startedAt);
          const activeAttempt = recovered.attempts.find(
            (a) => a.id === recoveredRun.activeAttemptId,
          );
          assert.equal(activeAttempt?.status, "interrupted");
          const activeRootNode = recovered.nodes.find((n) => n.id === recoveredRun.rootNodeId);
          assert.equal(activeRootNode?.status, "interrupted");

          // Next ordinary turn recovers ONLY B + crash-1.png (never repeating A or accepted-attempt-1).
          const settledC = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) =>
                e.type === "run.updated" &&
                e.payload.id !== recoveredRun.id &&
                e.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("crash-C"),
            threadId,
            messageId: MessageId.make("msg-crash-C"),
            teamSlot: null,
            text: "2-after-restart.",
            attachments: [makeRegressionImage("crash-2.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(settledC);

          assert.lengthOf(startedAfter, 1);
          assert.equal(countSubstr(startedAfter[0]!.message.text, "0-crash-accepted."), 0);
          assert.equal(countSubstr(startedAfter[0]!.message.text, "accepted-attempt-1"), 0);
          assert.equal(countSubstr(startedAfter[0]!.message.text, "1-crash-refused-steer."), 1);
          assert.equal(countSubstr(startedAfter[0]!.message.text, "2-after-restart."), 1);
          assert.deepEqual(
            startedAfter[0]!.message.attachments.map((a) => a.name),
            ["crash-1.png", "crash-2.png"],
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "crash-unsent-steer-after" },
              ProviderAdapterRegistry.layerFromAdapters([adapterAfter]),
              {
                runEffectWorker: true,
                recoverOnStartup: true,
                databaseLayer: snapshotDb,
                providers: makeProviders(),
              },
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "excludes explicitly stopped pending steering replacement text and image across same-provider, switched-provider, return, and native rotation while preserving accepted history and explicit empty Resume",
  () =>
    Effect.gen(function* () {
      const driverA = ProviderDriverKind.make("opencode");
      const instanceA = ProviderInstanceId.make("opencode");
      const selectionA = { instanceId: instanceA, model: "openai/gpt-5" };
      const driverB = ProviderDriverKind.make("opencode");
      const instanceB = ProviderInstanceId.make("codex_alternate");
      const selectionB = { instanceId: instanceB, model: "openai/gpt-5.4" };

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: instanceA,
            driver: driverA,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [
              {
                slug: selectionA.model,
                name: selectionA.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: instanceB,
            driver: driverB,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [
              {
                slug: selectionB.model,
                name: selectionB.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      // Scenario 1: Stop pending steering replacement B before draining, then ordinary sends C, D, switch E, return+rotation F.
      {
        const threadId = ThreadId.make("thread-stop-pending-steer-ordinary");
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        let rotateNativeA = false;

        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: "native-stop-A-1",
          resumeNativeThreadId: () => (rotateNativeA ? "native-stop-A-2" : "native-stop-A-1"),
          providerThreadId: ProviderThreadId.make("pt-stop-A"),
          outcomes: ["leave_running", "accepted", "accepted", "accepted"],
          started: startedA,
          emitCommandOnLeaveRunning: true,
        });
        const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: "native-stop-B-1",
          providerThreadId: ProviderThreadId.make("pt-stop-B"),
          outcomes: ["accepted"],
          started: startedB,
        });

        const layer = ProviderReplayHarness.layerWithRegistry(
          { name: "stop-pending-steer-ordinary" },
          ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          { runEffectWorker: false, providers: makeProviders() },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("stop-ord-create"),
            threadId,
            projectId: ProjectId.make("project-stop-ord"),
            title: "Stop pending steering replacement",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });

          const runningA = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("stop-ord-A"),
            threadId,
            messageId: MessageId.make("msg-stop-ord-A"),
            teamSlot: null,
            text: "A-accepted-original.",
            attachments: [makeRegressionImage("stop-A.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(runningA);
          const firstRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          // Dispatch restart_active B with different image, then Stop BEFORE draining B.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("stop-ord-B"),
            threadId,
            messageId: MessageId.make("msg-stop-ord-B"),
            teamSlot: null,
            text: "B-stopped-replacement.",
            attachments: [makeRegressionImage("stop-B.png")],
            dispatchMode: { type: "restart_active", targetRunId: firstRun.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop-ord-interrupt-B"),
            threadId,
            runId: firstRun.id,
          });
          yield* worker.drain();

          // B must NEVER have started.
          assert.lengthOf(startedA, 1);
          const afterStop = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(afterStop.runs[0]!.status, "interrupted");
          assert.isTrue(
            afterStop.turnItems.some(
              (item) => item.type === "run_interrupt_request" && item.runId === firstRun.id,
            ),
          );

          // Same-provider C and D must exclude B text and stop-B.png.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("stop-ord-C"),
            threadId,
            messageId: MessageId.make("msg-stop-ord-C"),
            teamSlot: null,
            text: "C-ordinary-followup.",
            attachments: [makeRegressionImage("stop-C.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 2);
          assert.equal(countSubstr(startedA[1]!.message.text, "B-stopped-replacement."), 0);
          assert.equal(countSubstr(startedA[1]!.message.text, "C-ordinary-followup."), 1);
          assert.deepEqual(
            startedA[1]!.message.attachments.map((a) => a.name),
            ["stop-C.png"],
          );

          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("stop-ord-D"),
            threadId,
            messageId: MessageId.make("msg-stop-ord-D"),
            teamSlot: null,
            text: "D-second-followup.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 3);
          assert.equal(countSubstr(startedA[2]!.message.text, "B-stopped-replacement."), 0);
          assert.deepEqual(startedA[2]!.message.attachments, []);

          // Switch to Provider B -> handoff preserves A + command output, excludes B and stop-B.png.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("stop-ord-E"),
            threadId,
            messageId: MessageId.make("msg-stop-ord-E"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "E-switched-provider.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedB, 1);
          assert.isAtLeast(countSubstr(startedB[0]!.message.text, "A-accepted-original."), 1);
          assert.isAtLeast(countSubstr(startedB[0]!.message.text, "accepted-attempt-1"), 1);
          assert.equal(countSubstr(startedB[0]!.message.text, "B-stopped-replacement."), 0);
          assert.deepEqual(startedB[0]!.message.attachments, []);

          // Return switch to Provider A with native session rotation -> recovery preserves A, excludes B and stop-B.png.
          rotateNativeA = true;
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("stop-ord-F"),
            threadId,
            messageId: MessageId.make("msg-stop-ord-F"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "F-return-rotated.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 4);
          assert.isAtLeast(countSubstr(startedA[3]!.message.text, "A-accepted-original."), 1);
          assert.isAtLeast(countSubstr(startedA[3]!.message.text, "accepted-attempt-1"), 1);
          assert.equal(countSubstr(startedA[3]!.message.text, "B-stopped-replacement."), 0);
          assert.deepEqual(startedA[3]!.message.attachments, []);
        }).pipe(Effect.provide(layer));
      }

      // Scenario 2: Stop pending replacement B via thread.stop, then immediately select explicit empty Resume
      // -> B and res-B.png delivered ONCE, and two ordinary follow-ups do not repeat them.
      {
        const threadId = ThreadId.make("thread-stop-pending-steer-resume");
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: "native-stop-resume-A",
          providerThreadId: ProviderThreadId.make("pt-stop-resume-A"),
          outcomes: ["leave_running", "accepted", "accepted", "accepted"],
          started: startedA,
          emitCommandOnLeaveRunning: true,
        });
        const layer = ProviderReplayHarness.layerWithRegistry(
          { name: "stop-pending-steer-resume" },
          ProviderAdapterRegistry.layerFromAdapters([adapterA]),
          { runEffectWorker: false, providers: makeProviders() },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("stop-res-create"),
            threadId,
            projectId: ProjectId.make("project-stop-res"),
            title: "Stop then explicit Resume",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });

          const runningA = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("stop-res-A"),
            threadId,
            messageId: MessageId.make("msg-stop-res-A"),
            teamSlot: null,
            text: "A-accepted-original.",
            attachments: [makeRegressionImage("res-A.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(runningA);
          const firstRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("stop-res-B"),
            threadId,
            messageId: MessageId.make("msg-stop-res-B"),
            teamSlot: null,
            text: "B-resumed-once.",
            attachments: [makeRegressionImage("res-B.png")],
            dispatchMode: { type: "restart_active", targetRunId: firstRun.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-res-thread-stop"),
            threadId,
          });
          yield* worker.drain();
          assert.lengthOf(startedA, 1);

          // Explicit empty Resume delivers B and res-B.png ONCE.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("stop-res-explicit-resume"),
            threadId,
            messageId: MessageId.make("msg-stop-res-resume"),
            teamSlot: null,
            text: "",
            attachments: [],
            manualContinuationOfRunId: firstRun.id,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 2);
          assert.equal(countSubstr(startedA[1]!.message.text, "B-resumed-once."), 1);
          assert.deepEqual(
            startedA[1]!.message.attachments.map((a) => a.name),
            ["res-B.png"],
          );

          // Two ordinary follow-ups must NOT repeat B or res-B.png.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("stop-res-C"),
            threadId,
            messageId: MessageId.make("msg-stop-res-C"),
            teamSlot: null,
            text: "C-after-resume.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 3);
          assert.equal(countSubstr(startedA[2]!.message.text, "B-resumed-once."), 0);
          assert.deepEqual(startedA[2]!.message.attachments, []);

          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("stop-res-D"),
            threadId,
            messageId: MessageId.make("msg-stop-res-D"),
            teamSlot: null,
            text: "D-second-after-resume.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 4);
          assert.equal(countSubstr(startedA[3]!.message.text, "B-resumed-once."), 0);
          assert.deepEqual(startedA[3]!.message.attachments, []);
        }).pipe(Effect.provide(layer));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves undelivered OpenCode2 images across native /goal, session detach, provider switch with native injection, refusals, follow-up, return rotation, compact, unsupported/attached goals, and resumes",
  () =>
    Effect.gen(function* () {
      const driverA = ProviderDriverKind.make("opencode");
      const instanceA = ProviderInstanceId.make("opencode");
      const selectionA = { instanceId: instanceA, model: "openai/gpt-5" };
      const driverB = ProviderDriverKind.make("opencode");
      const instanceB = ProviderInstanceId.make("codex_alternate");
      const selectionB = { instanceId: instanceB, model: "openai/gpt-5.4" };

      const openCodeNativeGoalCaps: OrchestrationV2ProviderCapabilities = {
        ...CodexProviderCapabilitiesV2,
        turns: {
          ...CodexProviderCapabilitiesV2.turns,
          supportsNativeGoals: true,
        },
      };
      const openCodeNoGoalCaps: OrchestrationV2ProviderCapabilities = {
        ...CodexProviderCapabilitiesV2,
        turns: {
          ...CodexProviderCapabilitiesV2.turns,
          supportsNativeGoals: false,
        },
      };

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: instanceA,
            driver: driverA,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [
              {
                slug: selectionA.model,
                name: selectionA.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: instanceB,
            driver: driverB,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [
              {
                slug: selectionB.model,
                name: selectionB.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      // Scenario 1: OpenCode2 refusal -> native /goal -> provider.switch (detaches source session) ->
      // Provider B native injection + refused C -> accepted D (carries image ONCE + persists receipt) ->
      // follow-up E (no image) -> return switch to OpenCode2 with rotation F (no image).
      {
        const threadId = ThreadId.make("thread-oc-goal-detach-switch");
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const injectedB: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
        let rotateA = false;

        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: "native-oc-goal-A1",
          resumeNativeThreadId: () => (rotateA ? "native-oc-goal-A2" : "native-oc-goal-A1"),
          providerThreadId: ProviderThreadId.make("pt-oc-goal-A"),
          outcomes: ["refused_resolved", "accepted", "accepted"],
          started: startedA,
          capabilities: openCodeNativeGoalCaps,
        });
        const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: "native-oc-goal-B1",
          providerThreadId: ProviderThreadId.make("pt-oc-goal-B"),
          outcomes: ["refused_resolved", "accepted", "accepted"],
          started: startedB,
          injected: injectedB,
          enableNativeInjection: true,
          capabilities: openCodeNoGoalCaps,
        });

        const layer = ProviderReplayHarness.layerWithRegistry(
          { name: "oc-goal-detach-switch" },
          ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          { runEffectWorker: false, providers: makeProviders() },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("oc-goal-create"),
            threadId,
            projectId: ProjectId.make("project-oc-goal"),
            title: "OpenCode2 native goal detach switch",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });

          // 1) Refused image prompt on OpenCode2.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-goal-1"),
            threadId,
            messageId: MessageId.make("msg-oc-goal-1"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "Inspect screenshot",
            attachments: [makeRegressionImage("oc-goal-img.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });

          // 2) Bare native /goal on OpenCode2 -> carries NO image and records deferred policy.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-goal-2"),
            threadId,
            messageId: MessageId.make("msg-oc-goal-2"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "/goal",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 2);
          assert.deepEqual(startedA[1]!.message.attachments, []);
          const afterGoal = yield* orchestrator.getThreadProjection(threadId);
          const goalAttempt = afterGoal.attempts.find(
            (attempt) => attempt.runId === afterGoal.runs[1]!.id,
          );
          assert.equal(goalAttempt?.retryAttachmentPolicy, "deferred");

          // 3) Detach source OpenCode2 session via provider.switch.
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("oc-goal-switch"),
            threadId,
            modelSelection: selectionB,
          });
          yield* worker.drain();
          const afterSwitch = yield* orchestrator.getThreadProjection(threadId);
          assert.isFalse(
            afterSwitch.providerSessions.some(
              (session) => session.providerInstanceId === instanceA,
            ),
          );

          // 4) Refused C on Provider B (with native history injection) -> carries oc-goal-img.png, does not retire.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-goal-3"),
            threadId,
            messageId: MessageId.make("msg-oc-goal-3"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "C-refused-on-B",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedB, 1);
          assert.isAtLeast(injectedB.length, 1);
          assert.deepEqual(
            startedB[0]!.message.attachments.map((a) => a.name),
            ["oc-goal-img.png"],
          );

          // 5) Accepted D on Provider B -> carries oc-goal-img.png ONCE and persists per-item receipt.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-goal-4"),
            threadId,
            messageId: MessageId.make("msg-oc-goal-4"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "D-accepted-on-B",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedB, 2);
          assert.deepEqual(
            startedB[1]!.message.attachments.map((a) => a.name),
            ["oc-goal-img.png"],
          );
          const afterD = yield* orchestrator.getThreadProjection(threadId);
          const dAttempt = afterD.attempts.find((attempt) => attempt.runId === afterD.runs[3]!.id)!;
          const run1Item = afterD.turnItems.find(
            (item) => item.type === "user_message" && item.runId === afterD.runs[0]!.id,
          );
          assert.equal(
            run1Item?.type === "user_message"
              ? run1Item.retryAttachmentsAcceptedByAttemptId
              : undefined,
            dAttempt.id,
          );

          // 6) Follow-up E on Provider B -> carries NO image.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-goal-5"),
            threadId,
            messageId: MessageId.make("msg-oc-goal-5"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "E-followup-on-B",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedB, 3);
          assert.deepEqual(startedB[2]!.message.attachments, []);

          // 7) Return switch to OpenCode2 with native rotation -> carries NO image.
          rotateA = true;
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-goal-6"),
            threadId,
            messageId: MessageId.make("msg-oc-goal-6"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "F-return-rotated-A",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 3);
          assert.deepEqual(startedA[2]!.message.attachments, []);
        }).pipe(Effect.provide(layer));
      }

      // Scenario 2: /compact defers images; prompted resume carries & retires pending image;
      // promptless resume defers; /goal WITH attachment and unsupported /goal are ordinary prompts
      // that carry & retire pending images; rollback restores and fresh boundary clears.
      {
        const threadId = ThreadId.make("thread-oc-goal-controls-matrix");
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const compactedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const resumedA: Array<{
          readonly providerThreadId: ProviderThreadId;
          readonly attemptId: ProviderAdapter.ProviderAdapterV2TurnInput["attemptId"];
        }> = [];
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: "native-oc-matrix-A",
          providerThreadId: ProviderThreadId.make("pt-oc-matrix-A"),
          outcomes: [
            "refused_resolved", // 1: img-compact refused
            "leave_running", // 2: accepted-then-interrupted run (carries img-compact via ordinary prompt? No -> /compact is before this!)
            "accepted", // 3: follow-up after promptless resume
            "refused_resolved", // 4: img-before-goal refused
            "accepted", // 5: /goal WITH attachment
            "accepted", // 6: follow-up after attached goal
            "refused_resolved", // 7: img-before-fresh refused
            "accepted", // 8: freshContext turn clears img-before-fresh
          ],
          started: startedA,
          enableCompactThread: true,
          enableResumeTurn: true,
          compactedTurns: compactedA,
          resumedTurns: resumedA,
          capabilities: openCodeNativeGoalCaps,
        });
        const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: "native-oc-matrix-B",
          providerThreadId: ProviderThreadId.make("pt-oc-matrix-B"),
          outcomes: [
            "refused_resolved", // 1: img-unsup refused on B (supportsNativeGoals=false)
            "accepted", // 2: unsupported /goal on B carries + retires img-unsup
            "accepted", // 3: follow-up on B carries no img-unsup
          ],
          started: startedB,
          capabilities: openCodeNoGoalCaps,
        });
        const layer = ProviderReplayHarness.layerWithRegistry(
          { name: "oc-goal-controls-matrix" },
          ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          { runEffectWorker: false, providers: makeProviders() },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("oc-mat-create"),
            threadId,
            projectId: ProjectId.make("project-oc-mat"),
            title: "Controls matrix",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });

          // 1) Refused prompt with img-compact.png
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-1"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-1"),
            teamSlot: null,
            text: "Check first image",
            attachments: [makeRegressionImage("img-compact.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });

          // 2) /compact defers img-compact.png and records retryAttachmentPolicy: "deferred"
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-2"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-2"),
            teamSlot: null,
            text: "/compact",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(compactedA, 1);
          assert.deepEqual(compactedA[0]!.message.attachments, []);
          const afterCompact = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            afterCompact.attempts.find((a) => a.runId === afterCompact.runs[1]!.id)
              ?.retryAttachmentPolicy,
            "deferred",
          );

          // 3) Accepted-then-interrupted run carries img-compact.png ONCE and retires it;
          // then an empty Resume targeting that interrupted run has NO pending images, so it is
          // genuinely promptless (calls resumeTurn and records retryAttachmentPolicy: "deferred").
          const running3 = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-3"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-3"),
            teamSlot: null,
            text: "Accepted then interrupted",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running3);
          assert.lengthOf(startedA, 2);
          assert.deepEqual(
            startedA[1]!.message.attachments.map((a) => a.name),
            ["img-compact.png"],
          );
          const run3 = (yield* orchestrator.getThreadProjection(threadId)).runs[2]!;
          const interrupted3 = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) =>
                e.type === "run.updated" &&
                e.payload.id === run3.id &&
                e.payload.status === "interrupted",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("oc-mat-3-stop"),
            threadId,
            runId: run3.id,
          });
          yield* worker.drain();
          yield* Fiber.join(interrupted3);

          // Truly promptless resume after images are retired uses resumeTurn and records "deferred".
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-4"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-4"),
            teamSlot: null,
            text: "",
            attachments: [],
            manualContinuationOfRunId: run3.id,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(resumedA, 1);
          const afterPromptlessResume = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            afterPromptlessResume.attempts.find(
              (a) => a.runId === afterPromptlessResume.runs[3]!.id,
            )?.retryAttachmentPolicy,
            "deferred",
          );

          // 5) Follow-up carries no img-compact.png.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-5"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-5"),
            teamSlot: null,
            text: "After promptless resume",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 3);
          assert.deepEqual(startedA[2]!.message.attachments, []);

          // 6) Refused image -> /goal WITH attachment is ordinary ("per_item") and carries + retires both.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-6"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-6"),
            teamSlot: null,
            text: "Refused before attached goal",
            attachments: [makeRegressionImage("img-before-goal.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-7"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-7"),
            teamSlot: null,
            text: "/goal",
            attachments: [makeRegressionImage("img-on-goal.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 5);
          assert.deepEqual(
            startedA[4]!.message.attachments.map((a) => a.name),
            ["img-before-goal.png", "img-on-goal.png"],
          );
          const afterAttachedGoal = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            afterAttachedGoal.attempts.find((a) => a.runId === afterAttachedGoal.runs[6]!.id)
              ?.retryAttachmentPolicy,
            "per_item",
          );

          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-8"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-8"),
            teamSlot: null,
            text: "After attached goal",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 6);
          assert.deepEqual(startedA[5]!.message.attachments, []);

          // 7) Fresh-context boundary clears earlier refused image.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-9"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-9"),
            teamSlot: null,
            text: "Refused before fresh boundary",
            attachments: [makeRegressionImage("img-before-fresh.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-10"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-10"),
            teamSlot: null,
            text: "Fresh context boundary",
            attachments: [],
            freshContext: true,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 8);
          assert.deepEqual(startedA[7]!.message.attachments, []);

          // 8) Unsupported /goal on Provider B (supportsNativeGoals=false) is ordinary ("per_item") and carries + retires pending image.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-11"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-11"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "Refused on unsupported-goal provider",
            attachments: [makeRegressionImage("img-unsup-goal.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-12"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-12"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "/goal",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedB, 2);
          assert.deepEqual(
            startedB[1]!.message.attachments.map((a) => a.name),
            ["img-unsup-goal.png"],
          );
          const afterUnsupGoal = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            afterUnsupGoal.attempts.find((a) => a.runId === afterUnsupGoal.runs.at(-1)!.id)
              ?.retryAttachmentPolicy,
            "per_item",
          );
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("oc-mat-13"),
            threadId,
            messageId: MessageId.make("msg-oc-mat-13"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "Followup after unsupported goal",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedB, 3);
          assert.deepEqual(startedB[2]!.message.attachments, []);
        }).pipe(Effect.provide(layer));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "early crash right after restart_active dispatch before worker start recovers untouched pending replacement as interrupted without auto-submit and delivers B + image once via ordinary prompt or explicit Resume",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-crash-pending-steer-" });
      const snapshotOrdinary = path.join(tmpDir, "pending-steer-ordinary.sqlite");
      const snapshotResume = path.join(tmpDir, "pending-steer-resume.sqlite");

      const ocInstanceId = ProviderInstanceId.make("opencode");
      const ocDriver = ProviderDriverKind.make("opencode");
      const ocSelection = { instanceId: ocInstanceId, model: "opencode/big-pickle" } as const;
      const threadId = ThreadId.make("thread-crash-pending-steer");
      const providerThreadId = ProviderThreadId.make("pt-crash-pending-steer");
      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: ocInstanceId,
            driver: ocDriver,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: ocSelection.model,
                name: ocSelection.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      // Phase 1: Accept A, dispatch restart_active replacement B, and snapshot IMMEDIATELY before draining worker.
      const liveDb = SqlitePersistence.layerMemory;
      const startedBefore: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const { adapter: adapterBefore } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId: "native-crash-pending-steer",
        providerThreadId,
        outcomes: ["leave_running", "accepted"],
        started: startedBefore,
        emitCommandOnLeaveRunning: true,
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sql = yield* SqlClient.SqlClient;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-crash-pending-steer"),
            threadId,
            projectId: ProjectId.make("project-crash-pending-steer"),
            title: "Crash after pending steering dispatch",
            modelSelection: ocSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });

          const runningA = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("crash-pend-A"),
            threadId,
            messageId: MessageId.make("msg-crash-pend-A"),
            teamSlot: null,
            text: "0-pending-accepted.",
            attachments: [makeRegressionImage("pend-0.png")],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(runningA);
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("crash-pend-B"),
            threadId,
            messageId: MessageId.make("msg-crash-pend-B"),
            teamSlot: null,
            text: "1-pending-steering-replacement.",
            attachments: [makeRegressionImage("pend-1.png")],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });
          // Do NOT drain worker: simulate crash right after restart_active commits.
          assert.lengthOf(startedBefore, 1);

          yield* sql`VACUUM INTO ${snapshotOrdinary}`;
          yield* sql`VACUUM INTO ${snapshotResume}`;
        }).pipe(
          Effect.provide(
            Layer.merge(
              ProviderReplayHarness.layerWithRegistry(
                { name: "crash-pending-steer-before" },
                ProviderAdapterRegistry.layerFromAdapters([adapterBefore]),
                { runEffectWorker: false, databaseLayer: liveDb, providers: makeProviders() },
              ),
              liveDb,
            ),
          ),
        ),
      );

      // Phase 2A: Reopen snapshot -> startup recovery marks B interrupted (no auto-submit),
      // next ordinary prompt carries B + pend-1.png once, follow-up is clean.
      {
        const snapshotDb = SqlitePersistence.layerFromPath(snapshotOrdinary).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const startedAfter: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterAfter } = yield* makeResolvedRefusalAdapter({
          instanceId: ocInstanceId,
          driver: ocDriver,
          nativeThreadId: "native-crash-pending-steer",
          providerThreadId,
          outcomes: ["accepted", "accepted"],
          started: startedAfter,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.drain();

            const recovered = yield* orchestrator.getThreadProjection(threadId);
            assert.lengthOf(startedAfter, 0);
            assert.lengthOf(recovered.runs, 1);
            const recoveredRun = recovered.runs[0]!;
            assert.equal(recoveredRun.status, "interrupted");
            assert.isNotNull(recoveredRun.startedAt);
            const attempt1 = recovered.attempts.find((a) => a.attemptOrdinal === 1);
            const attempt2 = recovered.attempts.find((a) => a.id === recoveredRun.activeAttemptId);
            assert.equal(attempt1?.status, "superseded");
            assert.equal(attempt2?.status, "interrupted");
            const activeRoot = recovered.nodes.find((n) => n.id === recoveredRun.rootNodeId);
            assert.equal(activeRoot?.status, "interrupted");

            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("crash-pend-C"),
              threadId,
              messageId: MessageId.make("msg-crash-pend-C"),
              teamSlot: null,
              text: "2-ordinary-after-pending-crash.",
              attachments: [makeRegressionImage("pend-2.png")],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedAfter, 1);
            assert.equal(countSubstr(startedAfter[0]!.message.text, "0-pending-accepted."), 0);
            assert.equal(
              countSubstr(startedAfter[0]!.message.text, "1-pending-steering-replacement."),
              1,
            );
            assert.equal(
              countSubstr(startedAfter[0]!.message.text, "2-ordinary-after-pending-crash."),
              1,
            );
            assert.deepEqual(
              startedAfter[0]!.message.attachments.map((a) => a.name),
              ["pend-1.png", "pend-2.png"],
            );

            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("crash-pend-D"),
              threadId,
              messageId: MessageId.make("msg-crash-pend-D"),
              teamSlot: null,
              text: "3-clean-followup.",
              attachments: [makeRegressionImage("pend-3.png")],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedAfter, 2);
            assert.equal(
              countSubstr(startedAfter[1]!.message.text, "1-pending-steering-replacement."),
              0,
            );
            assert.equal(countSubstr(startedAfter[1]!.message.text, "3-clean-followup."), 1);
            assert.deepEqual(
              startedAfter[1]!.message.attachments.map((a) => a.name),
              ["pend-3.png"],
            );
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                { name: "crash-pending-steer-after-ordinary" },
                ProviderAdapterRegistry.layerFromAdapters([adapterAfter]),
                {
                  runEffectWorker: true,
                  recoverOnStartup: true,
                  databaseLayer: snapshotDb,
                  providers: makeProviders(),
                },
              ),
            ),
          ),
        );
      }

      // Phase 2B: Reopen identical snapshot -> explicit Resume succeeds and delivers B + pend-1.png ONCE,
      // then follow-up is clean.
      {
        const snapshotDb = SqlitePersistence.layerFromPath(snapshotResume).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const startedAfter: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterAfter } = yield* makeResolvedRefusalAdapter({
          instanceId: ocInstanceId,
          driver: ocDriver,
          nativeThreadId: "native-crash-pending-steer",
          providerThreadId,
          outcomes: ["accepted", "accepted"],
          started: startedAfter,
          enableResumeTurn: true,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.drain();

            const recovered = yield* orchestrator.getThreadProjection(threadId);
            assert.lengthOf(startedAfter, 0);
            const recoveredRun = recovered.runs[0]!;
            assert.equal(recoveredRun.status, "interrupted");

            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("crash-pend-resume"),
              threadId,
              messageId: MessageId.make("msg-crash-pend-resume"),
              teamSlot: null,
              text: "",
              attachments: [],
              manualContinuationOfRunId: recoveredRun.id,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedAfter, 1);
            assert.equal(
              countSubstr(startedAfter[0]!.message.text, "1-pending-steering-replacement."),
              1,
            );
            assert.deepEqual(
              startedAfter[0]!.message.attachments.map((a) => a.name),
              ["pend-1.png"],
            );

            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("crash-pend-after-resume"),
              threadId,
              messageId: MessageId.make("msg-crash-pend-after-resume"),
              teamSlot: null,
              text: "2-after-explicit-resume.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedAfter, 2);
            assert.equal(
              countSubstr(startedAfter[1]!.message.text, "1-pending-steering-replacement."),
              0,
            );
            assert.deepEqual(startedAfter[1]!.message.attachments, []);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                { name: "crash-pending-steer-after-resume" },
                ProviderAdapterRegistry.layerFromAdapters([adapterAfter]),
                {
                  runEffectWorker: true,
                  recoverOnStartup: true,
                  databaseLayer: snapshotDb,
                  providers: makeProviders(),
                },
              ),
            ),
          ),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "explicitly resumed stopped input survives SQLite reopen, cold switch, return switch, native rotation, steered real notification Resume, accepted-failure, and Team roster sanitization without re-attaching images or resurrecting unresumed, refused, pre-boundary, or rolled-back inputs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-resumed-cold-history-" });
      const instanceA = ProviderInstanceId.make("opencode-a");
      const driverA = ProviderDriverKind.make("opencode");
      const selectionA = { instanceId: instanceA, model: "opencode/model-a" } as const;
      const instanceB = ProviderInstanceId.make("codex-b");
      const driverB = ProviderDriverKind.make("codex");
      const selectionB = { instanceId: instanceB, model: "codex/model-b" } as const;

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: instanceA,
            driver: driverA,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: selectionA.model,
                name: selectionA.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: instanceB,
            driver: driverB,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: selectionB.model,
                name: selectionB.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      // Scenario 1: Inline + Native Injection + Accepted-Failure + SQLite Reopen + Cold Switch + Return Switch + Rotation
      // + Unresumed stopped duplicate-text sibling + Ordinary missed item
      for (const mode of ["inline", "inject", "accepted_failure"] as const) {
        const snapshotPath = path.join(tmpDir, `stop-resume-${mode}.sqlite`);
        const threadId = ThreadId.make(`thread-res-cold-${mode}`);
        const ptAId = ProviderThreadId.make(`pt-res-cold-A-${mode}`);
        const ptBId = ProviderThreadId.make(`pt-res-cold-B-${mode}`);
        let nativeA = `native-res-cold-A1-${mode}`;
        const startedBefore: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const liveDb = SqlitePersistence.layerMemory;
        const { adapter: adapterABefore } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: nativeA,
          resumeNativeThreadId: () => nativeA,
          providerThreadId: ptAId,
          outcomes: [
            "leave_running",
            mode === "accepted_failure" ? "failed_after_accept" : "accepted",
            "leave_running",
          ],
          started: startedBefore,
          emitCommandOnLeaveRunning: true,
          enableResumeTurn: true,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const sql = yield* SqlClient.SqlClient;

            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`rc-create-${mode}`),
              threadId,
              projectId: ProjectId.make(`project-rc-${mode}`),
              title: `Resumed cold ${mode}`,
              modelSelection: selectionA,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: process.cwd(),
              createdBy: "user",
              creationSource: "web",
            });

            // Run 1: A accepted, steer B (with image) stopped via thread.stop.
            const runningA = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`rc-A-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-A-${mode}`),
              teamSlot: null,
              text: "0-original-accepted.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(runningA);
            const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`rc-B-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-B-${mode}`),
              teamSlot: null,
              text: "1-resumed-after-stop.",
              attachments: [makeRegressionImage(`res-b-${mode}.png`)],
              dispatchMode: { type: "restart_active", targetRunId: run1.id },
              createdBy: "user",
              creationSource: "web",
            });
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make(`rc-stop-B-${mode}`),
              threadId,
            });
            yield* worker.drain();

            // Run 2: Explicit empty Resume of run1 -> ACCEPTED (completed or failed_after_accept).
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make(`rc-resume-B-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-resume-B-${mode}`),
              teamSlot: null,
              text: "",
              attachments: [],
              manualContinuationOfRunId: run1.id,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedBefore, 2);
            assert.equal(countSubstr(startedBefore[1]!.message.text, "1-resumed-after-stop."), 1);
            assert.deepEqual(
              startedBefore[1]!.message.attachments.map((a) => a.name),
              [`res-b-${mode}.png`],
            );

            // Run 3: Another run with an UNRESUMED stopped steer carrying the EXACT SAME TEXT as B,
            // proving exact source identity does not resurrect unresumed stopped duplicates.
            const running3 = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`rc-C-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-C-${mode}`),
              teamSlot: null,
              text: "2-ordinary-accepted.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(running3);
            const run3 = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`rc-unresumed-dup-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-unresumed-dup-${mode}`),
              teamSlot: null,
              text: "1-resumed-after-stop.",
              attachments: [makeRegressionImage(`unresumed-dup-${mode}.png`)],
              dispatchMode: { type: "restart_active", targetRunId: run3.id },
              createdBy: "user",
              creationSource: "web",
            });
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make(`rc-stop-dup-${mode}`),
              threadId,
            });
            yield* worker.drain();

            yield* sql`VACUUM INTO ${snapshotPath}`;
          }).pipe(
            Effect.provide(
              Layer.merge(
                ProviderReplayHarness.layerWithRegistry(
                  { name: `rc-before-${mode}` },
                  ProviderAdapterRegistry.layerFromAdapters([adapterABefore]),
                  { runEffectWorker: false, databaseLayer: liveDb, providers: makeProviders() },
                ),
                liveDb,
              ),
            ),
          ),
        );

        // Reopen from SQLite snapshot: test warm A -> cold switch B -> warm B -> return warm A -> rotated cold A!
        const snapshotDb = SqlitePersistence.layerFromPath(snapshotPath).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const startedAAfter: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const injectedA: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
        const startedBAfter: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const injectedB: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
        const useInject = mode === "inject";
        const { adapter: adapterAAfter } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: nativeA,
          resumeNativeThreadId: () => nativeA,
          providerThreadId: ptAId,
          outcomes: ["accepted", "accepted", "accepted"],
          started: startedAAfter,
          injected: injectedA,
          enableNativeInjection: useInject,
          enableResumeTurn: true,
        });
        const { adapter: adapterBAfter } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: `native-res-cold-B1-${mode}`,
          providerThreadId: ptBId,
          outcomes: ["accepted", "accepted", "accepted"],
          started: startedBAfter,
          injected: injectedB,
          enableNativeInjection: useInject,
          enableResumeTurn: true,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

            // 1) Warm turn on A (same accepting native session): B must NOT be repeated, image NOT re-attached.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make(`rc-warm-A-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-warm-A-${mode}`),
              modelSelection: selectionA,
              teamSlot: null,
              text: "3-warm-A.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedAAfter, 1);
            assert.equal(countSubstr(startedAAfter[0]!.message.text, "1-resumed-after-stop."), 0);
            assert.deepEqual(startedAAfter[0]!.message.attachments, []);

            // 2) Cold switch to Provider B: B's text MUST appear EXACTLY ONCE (not 0, not 2 for duplicate),
            // and B's image MUST NOT be attached.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make(`rc-cold-B-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-cold-B-${mode}`),
              modelSelection: selectionB,
              teamSlot: null,
              text: "4-cold-B.",
              attachments: [makeRegressionImage(`cold-b-${mode}.png`)],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedBAfter, 1);
            assert.deepEqual(
              startedBAfter[0]!.message.attachments.map((a) => a.name),
              [`cold-b-${mode}.png`],
            );
            const coldBHistoryText = useInject
              ? injectedB.flatMap((h) => h.messages.map((m) => m.text)).join("\n")
              : startedBAfter[0]!.message.text;
            assert.equal(countSubstr(coldBHistoryText, "0-original-accepted."), 1, mode);
            assert.equal(countSubstr(coldBHistoryText, "1-resumed-after-stop."), 1, mode);
            assert.equal(countSubstr(coldBHistoryText, "2-ordinary-accepted."), 1, mode);

            // 3) Warm follow-up on B: B must NOT be repeated.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make(`rc-warm-B-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-warm-B-${mode}`),
              modelSelection: selectionB,
              teamSlot: null,
              text: "5-warm-B.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedBAfter, 2);
            assert.equal(countSubstr(startedBAfter[1]!.message.text, "1-resumed-after-stop."), 0);
            assert.deepEqual(startedBAfter[1]!.message.attachments, []);

            // 4) Return switch to warm A (same accepting nativeA1): B must NOT be repeated.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make(`rc-return-A-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-return-A-${mode}`),
              modelSelection: selectionA,
              teamSlot: null,
              text: "6-return-warm-A.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedAAfter, 2);
            const returnAHistory = useInject
              ? injectedA.flatMap((h) => h.messages.map((m) => m.text)).join("\n")
              : startedAAfter[1]!.message.text;
            assert.equal(countSubstr(returnAHistory, "1-resumed-after-stop."), 0, mode);
            assert.deepEqual(startedAAfter[1]!.message.attachments, []);

            // 5) Switch to B then return to A with A's native session rotated to cold nativeA2:
            // B's text MUST appear EXACTLY ONCE, no image.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make(`rc-bounce-B-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-bounce-B-${mode}`),
              modelSelection: selectionB,
              teamSlot: null,
              text: "6b-bounce-B.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            const injectedABeforeRotate = injectedA.length;
            nativeA = `native-res-cold-A2-rotated-${mode}`;
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make(`rc-rotate-A-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-rc-rotate-A-${mode}`),
              modelSelection: selectionA,
              teamSlot: null,
              text: "7-rotated-cold-A.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedAAfter, 3);
            assert.deepEqual(startedAAfter[2]!.message.attachments, []);
            const rotatedAHistory = useInject
              ? injectedA
                  .slice(injectedABeforeRotate)
                  .flatMap((h) => h.messages.map((m) => m.text))
                  .join("\n")
              : startedAAfter[2]!.message.text;
            assert.equal(countSubstr(rotatedAHistory, "0-original-accepted."), 1, mode);
            assert.equal(countSubstr(rotatedAHistory, "1-resumed-after-stop."), 1, mode);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                { name: `rc-after-${mode}` },
                ProviderAdapterRegistry.layerFromAdapters([adapterAAfter, adapterBAfter]),
                { runEffectWorker: false, databaseLayer: snapshotDb, providers: makeProviders() },
              ),
            ),
          ),
        );
      }

      // Scenario 2: Steered real Resume (notification turn item, NO messageId!) + cold switch + warm suppression
      {
        const threadId = ThreadId.make("thread-res-steered-notif");
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: "native-steered-notif-A",
          providerThreadId: ProviderThreadId.make("pt-steered-notif-A"),
          outcomes: ["leave_running", "leave_running", "accepted", "accepted"],
          started: startedA,
          emitCommandOnLeaveRunning: true,
          enableResumeTurn: true,
        });
        const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: "native-steered-notif-B",
          providerThreadId: ProviderThreadId.make("pt-steered-notif-B"),
          outcomes: ["accepted"],
          started: startedB,
          enableResumeTurn: true,
        });
        const layer = ProviderReplayHarness.layerWithRegistry(
          { name: "res-steered-notif" },
          ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          { runEffectWorker: false, providers: makeProviders() },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("sn-create"),
            threadId,
            projectId: ProjectId.make("project-sn"),
            title: "Steered real notification resume",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });
          const running1 = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("sn-A"),
            threadId,
            messageId: MessageId.make("msg-sn-A"),
            teamSlot: null,
            text: "0-sn-accepted.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running1);
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("sn-B"),
            threadId,
            messageId: MessageId.make("msg-sn-B"),
            teamSlot: null,
            text: "1-sn-stopped-resumed.",
            attachments: [makeRegressionImage("sn-B.png")],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("sn-stop-B"),
            threadId,
          });
          yield* worker.drain();

          // Real empty Resume run2 (renders a notification turnItem without messageId!), left running on attempt 2a,
          // then steered by restart_active (attempt 2b) with a new user message!
          const running2a = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("sn-resume-2a"),
            threadId,
            messageId: MessageId.make("msg-sn-resume-2a"),
            teamSlot: null,
            text: "",
            attachments: [],
            manualContinuationOfRunId: run1.id,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running2a);
          const run2 = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          // Prove real Resume rendered a notification turnItem, not a user_message item.
          const after2a = yield* orchestrator.getThreadProjection(threadId);
          assert.isTrue(
            after2a.turnItems.some(
              (item) => item.runId === run2.id && item.type === "notification",
            ),
          );

          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("sn-steer-2b"),
            threadId,
            messageId: MessageId.make("msg-sn-steer-2b"),
            teamSlot: null,
            text: "2-sn-steer-over-resume.",
            attachments: [],
            dispatchMode: { type: "restart_active", targetRunId: run2.id },
            createdBy: "user",
            creationSource: "web",
          });

          // Warm follow-up on A: 1-sn-stopped-resumed. must NOT be duplicated.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("sn-warm-A"),
            threadId,
            messageId: MessageId.make("msg-sn-warm-A"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "3-sn-warm-A.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal(countSubstr(startedA.at(-1)!.message.text, "1-sn-stopped-resumed."), 0);

          // Cold switch to B: 1-sn-stopped-resumed. MUST appear ONCE, no sn-B.png!
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("sn-cold-B"),
            threadId,
            messageId: MessageId.make("msg-sn-cold-B"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "4-sn-cold-B.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedB, 1);
          assert.equal(countSubstr(startedB[0]!.message.text, "1-sn-stopped-resumed."), 1);
          assert.equal(countSubstr(startedB[0]!.message.text, "2-sn-steer-over-resume."), 1);
          assert.deepEqual(startedB[0]!.message.attachments, []);
        }).pipe(Effect.provide(layer));
      }

      // Scenario 3: Refused Resume, Fresh Context boundary, and Cross-Provider Resume -> Return Switch
      {
        // 3A) Refused Resume MUST NOT resurrect stopped B on cold switch
        const threadRefused = ThreadId.make("thread-res-refused-cold");
        const startedARef: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedBRef: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterARef } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: "native-ref-A",
          providerThreadId: ProviderThreadId.make("pt-ref-A"),
          outcomes: ["leave_running", "refused_resolved"],
          started: startedARef,
          emitCommandOnLeaveRunning: true,
          enableResumeTurn: true,
        });
        const { adapter: adapterBRef } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: "native-ref-B",
          providerThreadId: ProviderThreadId.make("pt-ref-B"),
          outcomes: ["accepted"],
          started: startedBRef,
          enableResumeTurn: true,
        });
        const layerRef = ProviderReplayHarness.layerWithRegistry(
          { name: "res-refused-cold" },
          ProviderAdapterRegistry.layerFromAdapters([adapterARef, adapterBRef]),
          { runEffectWorker: false, providers: makeProviders() },
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("ref-create"),
            threadId: threadRefused,
            projectId: ProjectId.make("project-ref"),
            title: "Refused resume stays excluded",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });
          const running1 = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("ref-A"),
            threadId: threadRefused,
            messageId: MessageId.make("msg-ref-A"),
            teamSlot: null,
            text: "0-ref-accepted.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running1);
          const run1 = (yield* orchestrator.getThreadProjection(threadRefused)).runs[0]!;

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("ref-B"),
            threadId: threadRefused,
            messageId: MessageId.make("msg-ref-B"),
            teamSlot: null,
            text: "1-ref-stopped-never-accepted.",
            attachments: [makeRegressionImage("ref-B.png")],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("ref-stop"),
            threadId: threadRefused,
          });
          yield* worker.drain();

          // Explicit Resume is REFUSED before prompt!
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("ref-resume-refused"),
            threadId: threadRefused,
            messageId: MessageId.make("msg-ref-resume-refused"),
            teamSlot: null,
            text: "",
            attachments: [],
            manualContinuationOfRunId: run1.id,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });

          // Cold switch to B MUST NOT include the stopped, never-accepted B!
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("ref-cold-B"),
            threadId: threadRefused,
            messageId: MessageId.make("msg-ref-cold-B"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "2-ref-cold-B.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedBRef, 1);
          assert.equal(
            countSubstr(startedBRef[0]!.message.text, "1-ref-stopped-never-accepted."),
            0,
          );
          assert.deepEqual(startedBRef[0]!.message.attachments, []);
        }).pipe(Effect.provide(layerRef));

        // 3B) Fresh context boundary blocks pre-boundary accepted Resume on later cold switch
        const threadFresh = ThreadId.make("thread-res-fresh-boundary");
        const startedAFresh: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedBFresh: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterAFresh } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: "native-fresh-A",
          providerThreadId: ProviderThreadId.make("pt-fresh-A"),
          outcomes: ["leave_running", "accepted", "accepted"],
          started: startedAFresh,
          emitCommandOnLeaveRunning: true,
          enableResumeTurn: true,
        });
        const { adapter: adapterBFresh } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: "native-fresh-B",
          providerThreadId: ProviderThreadId.make("pt-fresh-B"),
          outcomes: ["accepted"],
          started: startedBFresh,
          enableResumeTurn: true,
        });
        const layerFresh = ProviderReplayHarness.layerWithRegistry(
          { name: "res-fresh-boundary" },
          ProviderAdapterRegistry.layerFromAdapters([adapterAFresh, adapterBFresh]),
          { runEffectWorker: false, providers: makeProviders() },
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("fb-create"),
            threadId: threadFresh,
            projectId: ProjectId.make("project-fb"),
            title: "Fresh boundary isolates accepted resume",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });
          const running1 = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("fb-A"),
            threadId: threadFresh,
            messageId: MessageId.make("msg-fb-A"),
            teamSlot: null,
            text: "0-fb-before.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running1);
          const run1 = (yield* orchestrator.getThreadProjection(threadFresh)).runs[0]!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("fb-B"),
            threadId: threadFresh,
            messageId: MessageId.make("msg-fb-B"),
            teamSlot: null,
            text: "1-fb-pre-boundary-resumed.",
            attachments: [],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("fb-stop"),
            threadId: threadFresh,
          });
          yield* worker.drain();
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("fb-resume"),
            threadId: threadFresh,
            messageId: MessageId.make("msg-fb-resume"),
            teamSlot: null,
            text: "",
            attachments: [],
            manualContinuationOfRunId: run1.id,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("fb-fresh"),
            threadId: threadFresh,
            messageId: MessageId.make("msg-fb-fresh"),
            teamSlot: null,
            text: "2-fb-fresh-start.",
            attachments: [],
            freshContext: true,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("fb-cold-B"),
            threadId: threadFresh,
            messageId: MessageId.make("msg-fb-cold-B"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "3-fb-cold-B.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedBFresh, 1);
          assert.equal(
            countSubstr(startedBFresh[0]!.message.text, "1-fb-pre-boundary-resumed."),
            0,
          );
          assert.equal(countSubstr(startedBFresh[0]!.message.text, "2-fb-fresh-start."), 1);
        }).pipe(Effect.provide(layerFresh));

        // 3C) Cross-provider Resume on B -> return switch to warm A delivers sanitized B ONCE (no image)
        const threadReturn = ThreadId.make("thread-res-cross-return");
        const startedARet: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedBRet: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterARet } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: "native-cross-A",
          providerThreadId: ProviderThreadId.make("pt-cross-A"),
          outcomes: ["leave_running", "accepted", "accepted"],
          started: startedARet,
          emitCommandOnLeaveRunning: true,
          enableResumeTurn: true,
        });
        const { adapter: adapterBRet } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: "native-cross-B",
          providerThreadId: ProviderThreadId.make("pt-cross-B"),
          outcomes: ["accepted"],
          started: startedBRet,
          enableResumeTurn: true,
        });
        const layerRet = ProviderReplayHarness.layerWithRegistry(
          { name: "res-cross-return" },
          ProviderAdapterRegistry.layerFromAdapters([adapterARet, adapterBRet]),
          { runEffectWorker: false, providers: makeProviders() },
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cr-create"),
            threadId: threadReturn,
            projectId: ProjectId.make("project-cr"),
            title: "Cross-provider resume return switch",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });
          const running1 = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cr-A"),
            threadId: threadReturn,
            messageId: MessageId.make("msg-cr-A"),
            teamSlot: null,
            text: "0-cr-A.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running1);
          const run1 = (yield* orchestrator.getThreadProjection(threadReturn)).runs[0]!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cr-B"),
            threadId: threadReturn,
            messageId: MessageId.make("msg-cr-B"),
            teamSlot: null,
            text: "1-cr-resumed-on-B.",
            attachments: [makeRegressionImage("cr-B.png")],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("cr-stop"),
            threadId: threadReturn,
          });
          yield* worker.drain();

          // Switch to B AND explicitly Resume B on B!
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("cr-resume-on-B"),
            threadId: threadReturn,
            messageId: MessageId.make("msg-cr-resume-on-B"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "",
            attachments: [],
            manualContinuationOfRunId: run1.id,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedBRet, 1);
          assert.equal(countSubstr(startedBRet[0]!.message.text, "1-cr-resumed-on-B."), 1);

          // Return switch to warm A: A never saw B, so A MUST get B's text ONCE (no image)!
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("cr-return-A"),
            threadId: threadReturn,
            messageId: MessageId.make("msg-cr-return-A"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "2-cr-return-A.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedARet, 2);
          assert.equal(countSubstr(startedARet[1]!.message.text, "1-cr-resumed-on-B."), 1);
          assert.deepEqual(startedARet[1]!.message.attachments, []);

          // Follow-up on warm A: B must NOT repeat!
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("cr-followup-A"),
            threadId: threadReturn,
            messageId: MessageId.make("msg-cr-followup-A"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "3-cr-followup-A.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedARet, 3);
          assert.equal(countSubstr(startedARet[2]!.message.text, "1-cr-resumed-on-B."), 0);
        }).pipe(Effect.provide(layerRet));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "immediate restart_active while an accepted explicit Resume is still running preserves resumed stopped text once on cold destinations without repeating retired images, suppresses both on warm same-session restarts, and excludes unresumed duplicates",
  () =>
    Effect.gen(function* () {
      const instanceA = ProviderInstanceId.make("opencode-imm-a");
      const driverA = ProviderDriverKind.make("opencode");
      const selectionA = { instanceId: instanceA, model: "opencode/model-a" } as const;
      const instanceB = ProviderInstanceId.make("codex-imm-b");
      const driverB = ProviderDriverKind.make("codex");
      const selectionB = { instanceId: instanceB, model: "codex/model-b" } as const;

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: instanceA,
            driver: driverA,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: selectionA.model,
                name: selectionA.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: instanceB,
            driver: driverB,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: selectionB.model,
                name: selectionB.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      // 1A: Stop B after A -> explicit Resume B left running -> immediate restart_active onto incompatible Provider B
      // Covers inline, native injection, and declined-injection fallback, plus warm/return/rotated follow-ups
      // and an earlier unresumed duplicate-text stopped sibling.
      for (const mode of ["inline", "inject", "inject_declined"] as const) {
        const threadId = ThreadId.make(`thread-imm-res-cold-${mode}`);
        let nativeA = `native-imm-A1-${mode}`;
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const injectedA: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
        const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const injectedB: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
        const useInject = mode === "inject";
        const enableInject = mode !== "inline";
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: nativeA,
          resumeNativeThreadId: () => nativeA,
          providerThreadId: ProviderThreadId.make(`pt-imm-A-${mode}`),
          outcomes: ["leave_running", "leave_running", "leave_running", "accepted", "accepted"],
          started: startedA,
          injected: injectedA,
          enableNativeInjection: enableInject,
          injectHistoryResult: mode !== "inject_declined",
          emitCommandOnLeaveRunning: true,
          enableResumeTurn: true,
        });
        const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: `native-imm-B1-${mode}`,
          providerThreadId: ProviderThreadId.make(`pt-imm-B-${mode}`),
          outcomes: ["accepted", "accepted", "accepted"],
          started: startedB,
          injected: injectedB,
          enableNativeInjection: enableInject,
          injectHistoryResult: mode !== "inject_declined",
          enableResumeTurn: true,
        });
        const layer = ProviderReplayHarness.layerWithRegistry(
          { name: `imm-res-cold-${mode}` },
          ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          { runEffectWorker: false, providers: makeProviders() },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`imm-create-${mode}`),
            threadId,
            projectId: ProjectId.make(`project-imm-${mode}`),
            title: `Immediate restart active resume ${mode}`,
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });

          // Run 1: Unresumed stopped duplicate-text sibling carrying the EXACT same text as B.
          const { run: run1 } = yield* dispatchAndWaitForRunningAttempt(
            orchestrator,
            worker,
            threadId,
            {
              type: "message.dispatch",
              commandId: CommandId.make(`imm-dup-base-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-imm-dup-base-${mode}`),
              teamSlot: null,
              text: "0a-imm-ordinary.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            },
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`imm-dup-${mode}`),
            threadId,
            messageId: MessageId.make(`msg-imm-dup-${mode}`),
            teamSlot: null,
            text: "1-imm-stopped-resumed.",
            attachments: [makeRegressionImage(`imm-dup-${mode}.png`)],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`imm-stop-dup-${mode}`),
            threadId,
          });
          yield* worker.drain();

          // Run 2: accepted A, then stopped unsent B with image (to be explicitly resumed next).
          const { run: run2 } = yield* dispatchAndWaitForRunningAttempt(
            orchestrator,
            worker,
            threadId,
            {
              type: "message.dispatch",
              commandId: CommandId.make(`imm-A-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-imm-A-${mode}`),
              teamSlot: null,
              text: "0-imm-accepted.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            },
          );
          const msgBId = MessageId.make(`msg-imm-B-${mode}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`imm-B-${mode}`),
            threadId,
            messageId: msgBId,
            teamSlot: null,
            text: "1-imm-stopped-resumed.",
            attachments: [makeRegressionImage(`imm-b-${mode}.png`)],
            dispatchMode: { type: "restart_active", targetRunId: run2.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`imm-stop-B-${mode}`),
            threadId,
          });
          yield* worker.drain();

          // Run 3 Attempt 1: Deliberately Resume run2 (B) on A, leave running!
          const { run: resumeRun, attemptId: resumeAttempt1Id } =
            yield* dispatchAndWaitForRunningAttempt(orchestrator, worker, threadId, {
              type: "message.dispatch",
              commandId: CommandId.make(`imm-resume-B-${mode}`),
              threadId,
              messageId: MessageId.make(`msg-imm-resume-B-${mode}`),
              teamSlot: null,
              text: "",
              attachments: [],
              manualContinuationOfRunId: run2.id,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
          assert.lengthOf(startedA, 3);
          assert.equal(countSubstr(startedA[2]!.message.text, "1-imm-stopped-resumed."), 1, mode);
          assert.deepEqual(
            startedA[2]!.message.attachments.map((a) => a.name),
            [`imm-b-${mode}.png`],
            mode,
          );

          // Immediately restart_active Run 3 (while Resume Attempt 1 is still running) onto Provider B!
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make(`imm-steer-B-${mode}`),
            threadId,
            messageId: MessageId.make(`msg-imm-steer-B-${mode}`),
            modelSelection: selectionB,
            teamSlot: null,
            text: "2-imm-steer-to-B.",
            attachments: [makeRegressionImage(`imm-steer-b-${mode}.png`)],
            dispatchMode: { type: "restart_active", targetRunId: resumeRun.id },
            createdBy: "user",
            creationSource: "web",
          });

          // Inspect the immediate replacement prompt itself on Provider B!
          assert.lengthOf(startedB, 1, mode);
          assert.deepEqual(
            startedB[0]!.message.attachments.map((a) => a.name),
            [`imm-steer-b-${mode}.png`],
            mode,
          );
          const replacementHistoryText = useInject
            ? injectedB.flatMap((h) => h.messages.map((m) => m.text)).join("\n")
            : startedB[0]!.message.text;
          assert.equal(
            countSubstr(replacementHistoryText, "1-imm-stopped-resumed."),
            1,
            `${mode}: resumed text must appear once on immediate cold restart_active`,
          );
          assert.equal(countSubstr(startedB[0]!.message.text, "2-imm-steer-to-B."), 1, mode);
          if (useInject) {
            assert.equal(
              countSubstr(startedB[0]!.message.text, "1-imm-stopped-resumed."),
              0,
              `${mode}: injected history must not duplicate inline`,
            );
          }

          // Warm follow-up on B: neither resumed text nor retired image repeats.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make(`imm-warm-B-${mode}`),
            threadId,
            messageId: MessageId.make(`msg-imm-warm-B-${mode}`),
            modelSelection: selectionB,
            teamSlot: null,
            text: "3-imm-warm-B.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedB, 2, mode);
          assert.equal(countSubstr(startedB[1]!.message.text, "1-imm-stopped-resumed."), 0, mode);
          assert.deepEqual(startedB[1]!.message.attachments, [], mode);

          // Return switch to warm A (same nativeA1 that accepted Resume Attempt 1): B must NOT repeat.
          const injectedABeforeReturn = injectedA.length;
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make(`imm-return-A-${mode}`),
            threadId,
            messageId: MessageId.make(`msg-imm-return-A-${mode}`),
            modelSelection: selectionA,
            teamSlot: null,
            text: "4-imm-return-warm-A.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 4, mode);
          const returnAHistory = useInject
            ? injectedA
                .slice(injectedABeforeReturn)
                .flatMap((h) => h.messages.map((m) => m.text))
                .join("\n")
            : startedA[3]!.message.text;
          assert.equal(countSubstr(returnAHistory, "1-imm-stopped-resumed."), 0, mode);
          assert.deepEqual(startedA[3]!.message.attachments, [], mode);

          // Bounce to B and return to rotated cold A (nativeA2): resumed B text appears ONCE, no image.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make(`imm-bounce-B-${mode}`),
            threadId,
            messageId: MessageId.make(`msg-imm-bounce-B-${mode}`),
            modelSelection: selectionB,
            teamSlot: null,
            text: "4b-imm-bounce-B.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const injectedABeforeRotate = injectedA.length;
          nativeA = `native-imm-A2-rotated-${mode}`;
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make(`imm-rotate-A-${mode}`),
            threadId,
            messageId: MessageId.make(`msg-imm-rotate-A-${mode}`),
            modelSelection: selectionA,
            teamSlot: null,
            text: "5-imm-rotated-A.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 5, mode);
          const rotatedAHistory = useInject
            ? injectedA
                .slice(injectedABeforeRotate)
                .flatMap((h) => h.messages.map((m) => m.text))
                .join("\n")
            : startedA[4]!.message.text;
          assert.equal(countSubstr(rotatedAHistory, "1-imm-stopped-resumed."), 1, mode);
          assert.deepEqual(startedA[4]!.message.attachments, [], mode);

          // Confirm Run 3 still owns both attempts (1 initial Resume, 2 steering_restart) with Attempt 1 receipt intact.
          const finalProj = yield* orchestrator.getThreadProjection(threadId);
          const run3Attempts = finalProj.attempts
            .filter((a) => a.runId === resumeRun.id)
            .toSorted((l, r) => l.attemptOrdinal - r.attemptOrdinal);
          assert.lengthOf(run3Attempts, 2, mode);
          assert.equal(run3Attempts[0]!.id, resumeAttempt1Id, mode);
          assert.equal(run3Attempts[0]!.reason, "initial", mode);
          assert.equal(run3Attempts[1]!.reason, "steering_restart", mode);
        }).pipe(Effect.provide(layer));
      }

      // 1B: Same-provider warm control: Stop B -> Resume B on A (leave_running) -> immediate restart_active on SAME A
      {
        const threadId = ThreadId.make("thread-imm-res-same-A");
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: "native-imm-same-A",
          providerThreadId: ProviderThreadId.make("pt-imm-same-A"),
          outcomes: ["leave_running", "leave_running", "accepted", "accepted"],
          started: startedA,
          emitCommandOnLeaveRunning: true,
          enableResumeTurn: true,
        });
        const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: "native-imm-same-B",
          providerThreadId: ProviderThreadId.make("pt-imm-same-B"),
          outcomes: ["accepted"],
          started: startedB,
          enableResumeTurn: true,
        });
        const layer = ProviderReplayHarness.layerWithRegistry(
          { name: "imm-res-same-A" },
          ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          { runEffectWorker: false, providers: makeProviders() },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("imm-same-create"),
            threadId,
            projectId: ProjectId.make("project-imm-same"),
            title: "Immediate restart active resume same provider",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });
          const { run: run1 } = yield* dispatchAndWaitForRunningAttempt(
            orchestrator,
            worker,
            threadId,
            {
              type: "message.dispatch",
              commandId: CommandId.make("imm-same-A"),
              threadId,
              messageId: MessageId.make("msg-imm-same-A"),
              teamSlot: null,
              text: "0-same-accepted.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            },
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("imm-same-B"),
            threadId,
            messageId: MessageId.make("msg-imm-same-B"),
            teamSlot: null,
            text: "1-same-stopped-resumed.",
            attachments: [makeRegressionImage("same-b.png")],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("imm-same-stop"),
            threadId,
          });
          yield* worker.drain();

          const { run: resumeRun } = yield* dispatchAndWaitForRunningAttempt(
            orchestrator,
            worker,
            threadId,
            {
              type: "message.dispatch",
              commandId: CommandId.make("imm-same-resume"),
              threadId,
              messageId: MessageId.make("msg-imm-same-resume"),
              teamSlot: null,
              text: "",
              attachments: [],
              manualContinuationOfRunId: run1.id,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            },
          );

          // Immediate same-session restart_active on A: neither B text nor same-b.png repeats.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("imm-same-steer"),
            threadId,
            messageId: MessageId.make("msg-imm-same-steer"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "2-same-steer-over-resume.",
            attachments: [makeRegressionImage("same-steer.png")],
            dispatchMode: { type: "restart_active", targetRunId: resumeRun.id },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 3);
          assert.equal(countSubstr(startedA[2]!.message.text, "1-same-stopped-resumed."), 0);
          assert.equal(countSubstr(startedA[2]!.message.text, "2-same-steer-over-resume."), 1);
          assert.deepEqual(
            startedA[2]!.message.attachments.map((a) => a.name),
            ["same-steer.png"],
          );

          // Follow-up on warm A stays clean; later cold switch to B carries B text ONCE without image.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("imm-same-followup"),
            threadId,
            messageId: MessageId.make("msg-imm-same-followup"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "3-same-followup.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 4);
          assert.equal(countSubstr(startedA[3]!.message.text, "1-same-stopped-resumed."), 0);
          assert.deepEqual(startedA[3]!.message.attachments, []);

          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("imm-same-cold-B"),
            threadId,
            messageId: MessageId.make("msg-imm-same-cold-B"),
            modelSelection: selectionB,
            teamSlot: null,
            text: "4-same-cold-B.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedB, 1);
          assert.equal(countSubstr(startedB[0]!.message.text, "1-same-stopped-resumed."), 1);
          assert.deepEqual(startedB[0]!.message.attachments, []);
        }).pipe(Effect.provide(layer));
      }

      // 1C: Cross-provider Resume on B (leave_running) -> immediate restart_active returning to warm A
      {
        const threadId = ThreadId.make("thread-imm-cross-return");
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: "native-imm-cr-A",
          providerThreadId: ProviderThreadId.make("pt-imm-cr-A"),
          outcomes: ["leave_running", "accepted", "accepted"],
          started: startedA,
          emitCommandOnLeaveRunning: true,
          enableResumeTurn: true,
        });
        const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: "native-imm-cr-B",
          providerThreadId: ProviderThreadId.make("pt-imm-cr-B"),
          outcomes: ["leave_running"],
          started: startedB,
          emitCommandOnLeaveRunning: true,
          enableResumeTurn: true,
        });
        const layer = ProviderReplayHarness.layerWithRegistry(
          { name: "imm-cross-return" },
          ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          { runEffectWorker: false, providers: makeProviders() },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("imm-cr-create"),
            threadId,
            projectId: ProjectId.make("project-imm-cr"),
            title: "Immediate cross-provider resume return switch",
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });
          const { run: run1 } = yield* dispatchAndWaitForRunningAttempt(
            orchestrator,
            worker,
            threadId,
            {
              type: "message.dispatch",
              commandId: CommandId.make("imm-cr-A"),
              threadId,
              messageId: MessageId.make("msg-imm-cr-A"),
              teamSlot: null,
              text: "0-imm-cr-A.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            },
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("imm-cr-B"),
            threadId,
            messageId: MessageId.make("msg-imm-cr-B"),
            teamSlot: null,
            text: "1-imm-cr-resumed-on-B.",
            attachments: [makeRegressionImage("imm-cr-B.png")],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("imm-cr-stop"),
            threadId,
          });
          yield* worker.drain();

          // Explicit Resume on Provider B, left running!
          const { run: resumeRun } = yield* dispatchAndWaitForRunningAttempt(
            orchestrator,
            worker,
            threadId,
            {
              type: "message.dispatch",
              commandId: CommandId.make("imm-cr-resume-B"),
              threadId,
              messageId: MessageId.make("msg-imm-cr-resume-B"),
              modelSelection: selectionB,
              teamSlot: null,
              text: "",
              attachments: [],
              manualContinuationOfRunId: run1.id,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            },
          );
          assert.lengthOf(startedB, 1);
          assert.equal(countSubstr(startedB[0]!.message.text, "1-imm-cr-resumed-on-B."), 1);

          // Immediately restart_active returning to warm A: A never saw B, so A gets B's text ONCE and NO image!
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("imm-cr-return-A"),
            threadId,
            messageId: MessageId.make("msg-imm-cr-return-A"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "2-imm-cr-return-A.",
            attachments: [],
            dispatchMode: { type: "restart_active", targetRunId: resumeRun.id },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 2);
          assert.equal(countSubstr(startedA[1]!.message.text, "1-imm-cr-resumed-on-B."), 1);
          assert.equal(countSubstr(startedA[1]!.message.text, "2-imm-cr-return-A."), 1);
          assert.deepEqual(startedA[1]!.message.attachments, []);

          // Follow-up on warm A stays clean.
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make("imm-cr-followup-A"),
            threadId,
            messageId: MessageId.make("msg-imm-cr-followup-A"),
            modelSelection: selectionA,
            teamSlot: null,
            text: "3-imm-cr-followup-A.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedA, 3);
          assert.equal(countSubstr(startedA[2]!.message.text, "1-imm-cr-resumed-on-B."), 0);
        }).pipe(Effect.provide(layer));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "reopening a pending steering crash snapshot without Stop and immediately restarting an active Resume, ordinary recovery, or earlier steering delivery on the same conversation preserves the first receipt and never duplicates recovered text or images",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-imm-pending-steer-" });
      const snapshotResume = path.join(tmpDir, "imm-pending-resume.sqlite");
      const snapshotOrdinary = path.join(tmpDir, "imm-pending-ordinary.sqlite");
      const snapshotSteerReceipt = path.join(tmpDir, "imm-pending-steer-receipt.sqlite");
      const snapshotUncertain = path.join(tmpDir, "imm-pending-uncertain.sqlite");

      const ocInstanceId = ProviderInstanceId.make("opencode-imm-pend");
      const ocDriver = ProviderDriverKind.make("opencode");
      const ocSelection = { instanceId: ocInstanceId, model: "opencode/big-pickle" } as const;
      const codexInstanceId = ProviderInstanceId.make("codex-imm-pend");
      const codexDriver = ProviderDriverKind.make("codex");
      const codexSelection = { instanceId: codexInstanceId, model: "codex/model-b" } as const;
      const threadId = ThreadId.make("thread-imm-pending-steer");
      const providerThreadId = ProviderThreadId.make("pt-imm-pending-steer");
      const msgBId = MessageId.make("msg-imm-pend-B");
      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: ocInstanceId,
            driver: ocDriver,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: ocSelection.model,
                name: ocSelection.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: codexInstanceId,
            driver: codexDriver,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: codexSelection.model,
                name: codexSelection.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      // Phase 1: Accept A, dispatch restart_active replacement B (with image), snapshot BEFORE worker drains (no Stop).
      const liveDb = SqlitePersistence.layerMemory;
      const startedBefore: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const { adapter: adapterBefore } = yield* makeResolvedRefusalAdapter({
        instanceId: ocInstanceId,
        driver: ocDriver,
        nativeThreadId: "native-imm-pending-steer",
        providerThreadId,
        outcomes: ["leave_running", "accepted"],
        started: startedBefore,
        emitCommandOnLeaveRunning: true,
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sql = yield* SqlClient.SqlClient;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-imm-pending-steer"),
            threadId,
            projectId: ProjectId.make("project-imm-pending-steer"),
            title: "Immediate restart after pending steering crash",
            modelSelection: ocSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });
          const { run: run1 } = yield* dispatchAndWaitForRunningAttempt(
            orchestrator,
            worker,
            threadId,
            {
              type: "message.dispatch",
              commandId: CommandId.make("imm-pend-A"),
              threadId,
              messageId: MessageId.make("msg-imm-pend-A"),
              teamSlot: null,
              text: "0-imm-pending-accepted.",
              attachments: [makeRegressionImage("imm-pend-0.png")],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            },
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("imm-pend-B"),
            threadId,
            messageId: msgBId,
            teamSlot: null,
            text: "1-imm-pending-replacement.",
            attachments: [makeRegressionImage("imm-pend-1.png")],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedBefore, 1);

          yield* sql`VACUUM INTO ${snapshotResume}`;
          yield* sql`VACUUM INTO ${snapshotOrdinary}`;
          yield* sql`VACUUM INTO ${snapshotSteerReceipt}`;
          yield* sql`VACUUM INTO ${snapshotUncertain}`;
        }).pipe(
          Effect.provide(
            Layer.merge(
              ProviderReplayHarness.layerWithRegistry(
                { name: "imm-pending-steer-before" },
                ProviderAdapterRegistry.layerFromAdapters([adapterBefore]),
                { runEffectWorker: false, databaseLayer: liveDb, providers: makeProviders() },
              ),
              liveDb,
            ),
          ),
        ),
      );

      const readReceiptAttemptId = (
        projection: Effect.Success<
          ReturnType<Orchestrator.OrchestratorV2["Service"]["getThreadProjection"]>
        >,
      ) => {
        const userItem = projection.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === msgBId,
        );
        return userItem?.type === "user_message"
          ? userItem.retryAttachmentsAcceptedByAttemptId
          : undefined;
      };

      // Phase 2A: Reopen -> explicit manual Resume delivers B + imm-pend-1.png (leave_running) ->
      // immediately restart_active on same conversation -> neither text nor image repeats, receipt stays Attempt 1!
      {
        const snapshotDb = SqlitePersistence.layerFromPath(snapshotResume).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: ocInstanceId,
          driver: ocDriver,
          nativeThreadId: "native-imm-pending-steer",
          providerThreadId,
          outcomes: ["leave_running", "accepted", "accepted"],
          started: startedA,
          emitCommandOnLeaveRunning: true,
          enableResumeTurn: true,
        });
        const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
          instanceId: codexInstanceId,
          driver: codexDriver,
          nativeThreadId: "native-imm-pend-codex",
          providerThreadId: ProviderThreadId.make("pt-imm-pend-codex"),
          outcomes: ["accepted"],
          started: startedB,
          enableResumeTurn: true,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.drain();
            const recovered = yield* orchestrator.getThreadProjection(threadId);
            const recoveredRun = recovered.runs[0]!;
            assert.equal(recoveredRun.status, "interrupted");

            const {
              run: resumeRun,
              attemptId: resumeAttempt1Id,
              projection: afterResumeStart,
            } = yield* dispatchAndWaitForRunningAttempt(orchestrator, worker, threadId, {
              type: "message.dispatch",
              commandId: CommandId.make("imm-pend-resume"),
              threadId,
              messageId: MessageId.make("msg-imm-pend-resume"),
              teamSlot: null,
              text: "",
              attachments: [],
              manualContinuationOfRunId: recoveredRun.id,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedA, 1);
            assert.equal(countSubstr(startedA[0]!.message.text, "1-imm-pending-replacement."), 1);
            assert.deepEqual(
              startedA[0]!.message.attachments.map((a) => a.name),
              ["imm-pend-1.png"],
            );
            assert.equal(readReceiptAttemptId(afterResumeStart), resumeAttempt1Id);

            // Immediately restart_active on the SAME native session while Resume is still running!
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("imm-pend-resume-steer"),
              threadId,
              messageId: MessageId.make("msg-imm-pend-resume-steer"),
              teamSlot: null,
              text: "2-imm-steer-over-resume.",
              attachments: [makeRegressionImage("imm-pend-steer-res.png")],
              dispatchMode: { type: "restart_active", targetRunId: resumeRun.id },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedA, 2);
            assert.equal(countSubstr(startedA[1]!.message.text, "1-imm-pending-replacement."), 0);
            assert.equal(countSubstr(startedA[1]!.message.text, "2-imm-steer-over-resume."), 1);
            assert.deepEqual(
              startedA[1]!.message.attachments.map((a) => a.name),
              ["imm-pend-steer-res.png"],
            );
            const afterSteer = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(readReceiptAttemptId(afterSteer), resumeAttempt1Id);

            // Clean warm follow-up on A.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("imm-pend-resume-followup"),
              threadId,
              messageId: MessageId.make("msg-imm-pend-resume-followup"),
              teamSlot: null,
              text: "3-imm-followup-after-resume.",
              attachments: [makeRegressionImage("imm-pend-3.png")],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedA, 3);
            assert.equal(countSubstr(startedA[2]!.message.text, "1-imm-pending-replacement."), 0);
            assert.deepEqual(
              startedA[2]!.message.attachments.map((a) => a.name),
              ["imm-pend-3.png"],
            );

            // Cold switch to Provider B: resumed text appears ONCE, retired image stays absent.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("imm-pend-resume-cold-B"),
              threadId,
              messageId: MessageId.make("msg-imm-pend-resume-cold-B"),
              modelSelection: codexSelection,
              teamSlot: null,
              text: "4-imm-cold-B.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedB, 1);
            assert.equal(countSubstr(startedB[0]!.message.text, "1-imm-pending-replacement."), 1);
            assert.deepEqual(startedB[0]!.message.attachments, []);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                { name: "imm-pending-steer-after-resume" },
                ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
                {
                  runEffectWorker: true,
                  recoverOnStartup: true,
                  databaseLayer: snapshotDb,
                  providers: makeProviders(),
                },
              ),
            ),
          ),
        );
      }

      // Phase 2B: Reopen identical snapshot -> ORDINARY new request delivers B + imm-pend-1.png (leave_running) ->
      // immediately restart_active on same conversation -> neither text nor image repeats, receipt stays Attempt 1!
      {
        const snapshotDb = SqlitePersistence.layerFromPath(snapshotOrdinary).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: ocInstanceId,
          driver: ocDriver,
          nativeThreadId: "native-imm-pending-steer",
          providerThreadId,
          outcomes: ["leave_running", "accepted", "accepted"],
          started: startedA,
          emitCommandOnLeaveRunning: true,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.drain();

            const {
              run: ordinaryRun,
              attemptId: ordinaryAttempt1Id,
              projection: afterOrdinaryStart,
            } = yield* dispatchAndWaitForRunningAttempt(orchestrator, worker, threadId, {
              type: "message.dispatch",
              commandId: CommandId.make("imm-pend-ordinary"),
              threadId,
              messageId: MessageId.make("msg-imm-pend-ordinary"),
              teamSlot: null,
              text: "2-imm-ordinary-recovery.",
              attachments: [makeRegressionImage("imm-pend-ord.png")],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedA, 1);
            assert.equal(countSubstr(startedA[0]!.message.text, "1-imm-pending-replacement."), 1);
            assert.deepEqual(
              startedA[0]!.message.attachments.map((a) => a.name),
              ["imm-pend-1.png", "imm-pend-ord.png"],
            );
            assert.equal(readReceiptAttemptId(afterOrdinaryStart), ordinaryAttempt1Id);

            // Immediately restart_active on the SAME native session while ordinary recovery is still running!
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("imm-pend-ordinary-steer"),
              threadId,
              messageId: MessageId.make("msg-imm-pend-ordinary-steer"),
              teamSlot: null,
              text: "3-imm-steer-over-ordinary.",
              attachments: [makeRegressionImage("imm-pend-steer-ord.png")],
              dispatchMode: { type: "restart_active", targetRunId: ordinaryRun.id },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedA, 2);
            assert.equal(countSubstr(startedA[1]!.message.text, "1-imm-pending-replacement."), 0);
            assert.equal(countSubstr(startedA[1]!.message.text, "3-imm-steer-over-ordinary."), 1);
            assert.deepEqual(
              startedA[1]!.message.attachments.map((a) => a.name),
              ["imm-pend-steer-ord.png"],
            );
            const afterSteer = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(readReceiptAttemptId(afterSteer), ordinaryAttempt1Id);

            // Clean warm follow-up.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("imm-pend-ordinary-followup"),
              threadId,
              messageId: MessageId.make("msg-imm-pend-ordinary-followup"),
              teamSlot: null,
              text: "4-imm-ordinary-followup.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedA, 3);
            assert.equal(countSubstr(startedA[2]!.message.text, "1-imm-pending-replacement."), 0);
            assert.deepEqual(startedA[2]!.message.attachments, []);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                { name: "imm-pending-steer-after-ordinary" },
                ProviderAdapterRegistry.layerFromAdapters([adapterA]),
                {
                  runEffectWorker: true,
                  recoverOnStartup: true,
                  databaseLayer: snapshotDb,
                  providers: makeProviders(),
                },
              ),
            ),
          ),
        );
      }

      // Phase 2C: Earlier steering_restart attempt owns valid attachment receipt -> Attempt 3 sees it!
      {
        const snapshotDb = SqlitePersistence.layerFromPath(snapshotSteerReceipt).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const nativeGoalCaps = {
          ...CodexProviderCapabilitiesV2,
          turns: { ...CodexProviderCapabilitiesV2.turns, supportsNativeGoals: true },
        };
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: ocInstanceId,
          driver: ocDriver,
          nativeThreadId: "native-imm-pending-steer",
          providerThreadId,
          outcomes: ["leave_running", "leave_running", "accepted"],
          started: startedA,
          emitCommandOnLeaveRunning: true,
          capabilities: nativeGoalCaps,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.drain();

            // Attempt 1: native /goal defers imm-pend-1.png (retryAttachmentPolicy: "deferred").
            const { run: goalRun, projection: afterGoal } = yield* dispatchAndWaitForRunningAttempt(
              orchestrator,
              worker,
              threadId,
              {
                type: "message.dispatch",
                commandId: CommandId.make("imm-pend-goal-1"),
                threadId,
                messageId: MessageId.make("msg-imm-pend-goal-1"),
                teamSlot: null,
                text: "/goal",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              },
            );
            assert.deepEqual(startedA[0]!.message.attachments, []);
            assert.isUndefined(readReceiptAttemptId(afterGoal));

            // Attempt 2 (steering_restart): delivers imm-pend-1.png and records Attempt 2 as the receipt owner.
            const { attemptId: steerAttempt2Id, projection: afterSteer2 } =
              yield* dispatchAndWaitForRunningAttempt(orchestrator, worker, threadId, {
                type: "message.dispatch",
                commandId: CommandId.make("imm-pend-steer-2"),
                threadId,
                messageId: MessageId.make("msg-imm-pend-steer-2"),
                teamSlot: null,
                text: "2-steering-delivers-image.",
                attachments: [],
                dispatchMode: { type: "restart_active", targetRunId: goalRun.id },
                createdBy: "user",
                creationSource: "web",
              });
            assert.deepEqual(
              startedA[1]!.message.attachments.map((a) => a.name),
              ["imm-pend-1.png"],
            );
            assert.equal(readReceiptAttemptId(afterSteer2), steerAttempt2Id);

            // Attempt 3 (steering_restart): honors earlier steering_restart Attempt 2 receipt -> no duplicate image!
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make("imm-pend-steer-3"),
              threadId,
              messageId: MessageId.make("msg-imm-pend-steer-3"),
              teamSlot: null,
              text: "3-steering-after-steering-receipt.",
              attachments: [],
              dispatchMode: { type: "restart_active", targetRunId: goalRun.id },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedA, 3);
            assert.deepEqual(startedA[2]!.message.attachments, []);
            const afterSteer3 = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(readReceiptAttemptId(afterSteer3), steerAttempt2Id);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                { name: "imm-pending-steer-receipt" },
                ProviderAdapterRegistry.layerFromAdapters([adapterA]),
                {
                  runEffectWorker: true,
                  recoverOnStartup: true,
                  databaseLayer: snapshotDb,
                  providers: makeProviders(),
                },
              ),
            ),
          ),
        );
      }

      // Phase 2D: Uncertain settlement writes NO acceptance receipt.
      {
        const snapshotDb = SqlitePersistence.layerFromPath(snapshotUncertain).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: ocInstanceId,
          driver: ocDriver,
          nativeThreadId: "native-imm-pending-steer",
          providerThreadId,
          outcomes: ["failed_without_marker_before_terminal"],
          started: startedA,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.drain();
            const failedTurn = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (e) => e.type === "provider-turn.updated" && e.payload.status === "failed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("imm-pend-uncertain"),
              threadId,
              messageId: MessageId.make("msg-imm-pend-uncertain"),
              teamSlot: null,
              text: "2-uncertain-settlement.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(failedTurn);
            yield* worker.drain();
            assert.lengthOf(startedA, 1);
            const afterUncertain = yield* orchestrator.getThreadProjection(threadId);
            assert.isUndefined(readReceiptAttemptId(afterUncertain));
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                { name: "imm-pending-steer-uncertain" },
                ProviderAdapterRegistry.layerFromAdapters([adapterA]),
                {
                  runEffectWorker: true,
                  recoverOnStartup: true,
                  databaseLayer: snapshotDb,
                  providers: makeProviders(),
                },
              ),
            ),
          ),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "explicit Resume onto a fresh provider supporting native Resume and history injection commits per_item inline delivery when injectHistory declines, deferred native resume when it accepts, restores handoff on refusal, and preserves pending handoff on uncertain settlement",
  () =>
    Effect.gen(function* () {
      const instanceA = ProviderInstanceId.make("opencode-decl-a");
      const driverA = ProviderDriverKind.make("opencode");
      const selectionA = { instanceId: instanceA, model: "opencode/model-a" } as const;
      const instanceB = ProviderInstanceId.make("codex-decl-b");
      const driverB = ProviderDriverKind.make("codex");
      const selectionB = { instanceId: instanceB, model: "codex/model-b" } as const;

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: instanceA,
            driver: driverA,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: selectionA.model,
                name: selectionA.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: instanceB,
            driver: driverB,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: selectionB.model,
                name: selectionB.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      for (const variant of [
        {
          name: "declined_accepted",
          injectAccepts: false,
          resumeOutcome: "accepted" as const,
          swapDrivers: false,
        },
        {
          name: "accepted_native",
          injectAccepts: true,
          resumeOutcome: "accepted" as const,
          swapDrivers: false,
        },
        {
          name: "declined_refused",
          injectAccepts: false,
          resumeOutcome: "refused_resolved" as const,
          swapDrivers: false,
        },
        {
          name: "declined_refused_opencode",
          injectAccepts: false,
          resumeOutcome: "refused_resolved" as const,
          swapDrivers: true,
        },
        {
          name: "declined_uncertain",
          injectAccepts: false,
          resumeOutcome: "failed_without_marker_before_terminal" as const,
          swapDrivers: false,
        },
      ]) {
        const srcDriver = variant.swapDrivers ? driverB : driverA;
        const srcInstance = variant.swapDrivers ? instanceB : instanceA;
        const srcSelection = variant.swapDrivers ? selectionB : selectionA;
        const dstDriver = variant.swapDrivers ? driverA : driverB;
        const dstInstance = variant.swapDrivers ? instanceA : instanceB;
        const dstSelection = variant.swapDrivers ? selectionA : selectionB;
        const threadId = ThreadId.make(`thread-decl-inj-${variant.name}`);
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const injectedB: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
        const resumedB: Array<{
          readonly providerThreadId: ProviderThreadId;
          readonly attemptId: ProviderAdapter.ProviderAdapterV2TurnInput["attemptId"];
        }> = [];
        let injectCalls = 0;

        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: srcInstance,
          driver: srcDriver,
          nativeThreadId: `native-decl-A-${variant.name}`,
          providerThreadId: ProviderThreadId.make(`pt-decl-A-${variant.name}`),
          outcomes: ["leave_running"],
          started: startedA,
          emitCommandOnLeaveRunning: true,
        });
        const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
          instanceId: dstInstance,
          driver: dstDriver,
          nativeThreadId: `native-decl-B-${variant.name}`,
          providerThreadId: ProviderThreadId.make(`pt-decl-B-${variant.name}`),
          outcomes: [variant.resumeOutcome, "accepted"],
          started: startedB,
          injected: injectedB,
          enableNativeInjection: true,
          injectHistoryResult: variant.injectAccepts,
          onInjectHistory: () => {
            injectCalls += 1;
          },
          enableResumeTurn: true,
          resumedTurns: resumedB,
        });
        const layer = ProviderReplayHarness.layerWithRegistry(
          { name: `decl-inj-${variant.name}` },
          ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          { runEffectWorker: false, providers: makeProviders() },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`decl-create-${variant.name}`),
            threadId,
            projectId: ProjectId.make(`project-decl-${variant.name}`),
            title: `Declined injection ${variant.name}`,
            modelSelection: srcSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });

          // Ordinary accepted turn on A, then explicitly interrupted (no unsent prompt, no missed images).
          const { run: run1 } = yield* dispatchAndWaitForRunningAttempt(
            orchestrator,
            worker,
            threadId,
            {
              type: "message.dispatch",
              commandId: CommandId.make(`decl-A-${variant.name}`),
              threadId,
              messageId: MessageId.make(`msg-decl-A-${variant.name}`),
              teamSlot: null,
              text: "0-declined-hist-base.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            },
          );
          const interrupted1 = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) =>
                e.type === "run.updated" &&
                e.payload.id === run1.id &&
                e.payload.status === "interrupted",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(`decl-int-${variant.name}`),
            threadId,
            runId: run1.id,
          });
          yield* worker.drain();
          yield* Fiber.join(interrupted1);
          yield* worker.drain();

          const resumeCommand = {
            type: "message.dispatch" as const,
            commandId: CommandId.make(`decl-resume-B-${variant.name}`),
            threadId,
            messageId: MessageId.make(`msg-decl-resume-B-${variant.name}`),
            modelSelection: dstSelection,
            teamSlot: null,
            text: "",
            attachments: [],
            manualContinuationOfRunId: run1.id,
            dispatchMode: { type: "start_immediately" as const },
            createdBy: "user" as const,
            creationSource: "web" as const,
          };

          if (variant.resumeOutcome === "failed_without_marker_before_terminal") {
            const failedTurn = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (e) => e.type === "provider-turn.updated" && e.payload.status === "failed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
            yield* orchestrator.dispatch(resumeCommand);
            yield* worker.drain();
            yield* Fiber.join(failedTurn);
            yield* worker.drain();
          } else {
            yield* dispatchAndWaitForTerminal(orchestrator, worker, resumeCommand);
          }

          assert.equal(injectCalls, 1, variant.name);
          const afterResume = yield* orchestrator.getThreadProjection(threadId);
          const resumeRun = afterResume.runs[1]!;
          const resumeAttempt = afterResume.attempts.find(
            (a) => a.id === resumeRun.activeAttemptId,
          );
          const switchHandoff = afterResume.contextHandoffs.find(
            (h) => h.targetRunId === resumeRun.id,
          );
          assert.isDefined(switchHandoff, variant.name);

          if (variant.name === "accepted_native") {
            assert.lengthOf(resumedB, 1, variant.name);
            assert.lengthOf(startedB, 0, variant.name);
            assert.lengthOf(injectedB, 1, variant.name);
            assert.equal(
              countSubstr(
                injectedB.flatMap((h) => h.messages.map((m) => m.text)).join("\n"),
                "0-declined-hist-base.",
              ),
              1,
              variant.name,
            );
            assert.equal(resumeAttempt?.retryAttachmentPolicy, "deferred", variant.name);
            assert.equal(switchHandoff?.delivery?.status, "injected", variant.name);

            // Follow-up on warm B starts cleanly without repeating injected history.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make(`decl-follow-B-${variant.name}`),
              threadId,
              messageId: MessageId.make(`msg-decl-follow-B-${variant.name}`),
              modelSelection: dstSelection,
              teamSlot: null,
              text: "1-followup-after-native.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedB, 1, variant.name);
            assert.equal(
              countSubstr(startedB[0]!.message.text, "0-declined-hist-base."),
              0,
              variant.name,
            );
          } else if (variant.name === "declined_accepted") {
            assert.lengthOf(resumedB, 0, variant.name);
            assert.lengthOf(startedB, 1, variant.name);
            assert.lengthOf(injectedB, 0, variant.name);
            assert.equal(
              countSubstr(startedB[0]!.message.text, "0-declined-hist-base."),
              1,
              variant.name,
            );
            assert.equal(resumeAttempt?.retryAttachmentPolicy, "per_item", variant.name);
            assert.equal(switchHandoff?.delivery?.status, "inline", variant.name);

            // Follow-up on warm B does not repeat inline-delivered history.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make(`decl-follow-B-${variant.name}`),
              threadId,
              messageId: MessageId.make(`msg-decl-follow-B-${variant.name}`),
              modelSelection: dstSelection,
              teamSlot: null,
              text: "1-followup-after-declined.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedB, 2, variant.name);
            assert.equal(
              countSubstr(startedB[1]!.message.text, "0-declined-hist-base."),
              0,
              variant.name,
            );
          } else if (
            variant.name === "declined_refused" ||
            variant.name === "declined_refused_opencode"
          ) {
            assert.lengthOf(resumedB, 0, variant.name);
            assert.lengthOf(startedB, 1, variant.name);
            assert.equal(resumeAttempt?.retryAttachmentPolicy, "per_item", variant.name);
            assert.notEqual(switchHandoff?.delivery?.status, "inline", variant.name);
            assert.notEqual(switchHandoff?.delivery?.status, "pending", variant.name);
            if (variant.name === "declined_refused_opencode") {
              const refusedTurn = afterResume.providerTurns.find(
                (t) => t.runAttemptId === resumeAttempt?.id,
              );
              assert.isDefined(refusedTurn, variant.name);
              assert.isTrue(ProviderAdapter.isPromptUnsent(refusedTurn!), variant.name);
            }

            // Restored handoff delivers 0-declined-hist-base. inline on the next accepted turn.
            yield* dispatchAndWaitForTerminal(orchestrator, worker, {
              type: "message.dispatch",
              commandId: CommandId.make(`decl-retry-B-${variant.name}`),
              threadId,
              messageId: MessageId.make(`msg-decl-retry-B-${variant.name}`),
              modelSelection: dstSelection,
              teamSlot: null,
              text: "1-after-refused-declined.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            assert.lengthOf(startedB, 2, variant.name);
            assert.equal(
              countSubstr(startedB[1]!.message.text, "0-declined-hist-base."),
              1,
              variant.name,
            );
          } else {
            // declined_uncertain: pending handoff preserved on uncertain settlement!
            assert.lengthOf(resumedB, 0, variant.name);
            assert.lengthOf(startedB, 1, variant.name);
            assert.equal(resumeAttempt?.retryAttachmentPolicy, "per_item", variant.name);
            assert.equal(switchHandoff?.delivery?.status, "pending", variant.name);
          }
        }).pipe(Effect.provide(layer));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

interface ChainedActiveSwitchScenario {
  readonly name: string;
  readonly kind: "explicit_resume" | "ordinary" | "stop_without_resume";
  readonly mixedTeam: boolean;
  readonly rotateB5: boolean;
  readonly sameProviderRotateB4?: true;
  readonly b3: ReadonlyArray<number>;
  readonly a4: ReadonlyArray<number>;
  readonly b5: ReadonlyArray<number>;
  readonly b4?: ReadonlyArray<number>;
}

const chainedActiveSwitchScenarios: ReadonlyArray<ChainedActiveSwitchScenario> = [
  {
    name: "explicit_resume solo warm",
    kind: "explicit_resume" as const,
    mixedTeam: false,
    rotateB5: false,
    b3: [0, 1, 3],
    a4: [3, 4],
    b5: [4, 5],
  },
  {
    name: "explicit_resume solo rotated",
    kind: "explicit_resume" as const,
    mixedTeam: false,
    rotateB5: true,
    b3: [0, 1, 3],
    a4: [3, 4],
    b5: [0, 1, 3, 4, 5],
  },
  {
    name: "ordinary solo warm",
    kind: "ordinary" as const,
    mixedTeam: false,
    rotateB5: false,
    b3: [0, 1, 2, 3],
    a4: [3, 4],
    b5: [4, 5],
  },
  {
    name: "ordinary solo rotated",
    kind: "ordinary" as const,
    mixedTeam: false,
    rotateB5: true,
    b3: [0, 1, 2, 3],
    a4: [3, 4],
    b5: [0, 1, 2, 3, 4, 5],
  },
  {
    name: "stop_without_resume solo warm",
    kind: "stop_without_resume" as const,
    mixedTeam: false,
    rotateB5: false,
    b3: [0, 2, 3],
    a4: [3, 4],
    b5: [4, 5],
  },
  {
    name: "stop_without_resume solo rotated",
    kind: "stop_without_resume" as const,
    mixedTeam: false,
    rotateB5: true,
    b3: [0, 2, 3],
    a4: [3, 4],
    b5: [0, 2, 3, 4, 5],
  },
  {
    name: "explicit_resume mixed-team warm",
    kind: "explicit_resume" as const,
    mixedTeam: true,
    rotateB5: false,
    b3: [0, 1, 3],
    a4: [3, 4],
    b5: [4, 5],
  },
  {
    name: "explicit_resume mixed-team rotated",
    kind: "explicit_resume" as const,
    mixedTeam: true,
    rotateB5: true,
    b3: [0, 1, 3],
    a4: [3, 4],
    b5: [0, 1, 3, 4, 5],
  },
  {
    name: "ordinary solo same-provider rotated B4",
    kind: "ordinary" as const,
    mixedTeam: false,
    rotateB5: false,
    sameProviderRotateB4: true,
    b3: [0, 1, 2, 3],
    a4: [],
    b5: [],
    b4: [0, 1, 2, 3, 4],
  },
  {
    name: "explicit_resume solo same-provider rotated B4",
    kind: "explicit_resume" as const,
    mixedTeam: false,
    rotateB5: false,
    sameProviderRotateB4: true,
    b3: [0, 1, 3],
    a4: [],
    b5: [],
    b4: [0, 1, 3, 4],
  },
  {
    name: "stop_without_resume solo same-provider rotated B4",
    kind: "stop_without_resume" as const,
    mixedTeam: false,
    rotateB5: false,
    sameProviderRotateB4: true,
    b3: [0, 2, 3],
    a4: [],
    b5: [],
    b4: [0, 2, 3, 4],
  },
];

it.effect.each(chainedActiveSwitchScenarios)(
  "preserves destination receipts and exact accepted history across chained active provider switches ($name)",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const countSubstr = (haystack: string, needle: string) =>
        needle === "" ? 0 : haystack.split(needle).length - 1;
      const rosterMarker = "You are leading an agent team.";

      const instanceA = ProviderInstanceId.make("opencode");
      const driverA = ProviderDriverKind.make("opencode");
      const selectionA = { instanceId: instanceA, model: "opencode/model-a" } as const;
      const instanceB = ProviderInstanceId.make("codex");
      const driverB = ProviderDriverKind.make("codex");
      const selectionB = { instanceId: instanceB, model: "codex/model-b" } as const;

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: instanceA,
            driver: driverA,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: selectionA.model,
                name: selectionA.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: instanceB,
            driver: driverB,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: selectionB.model,
                name: selectionB.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      const allMarkers = [
        "0-original.",
        "1-original.",
        "2-original.",
        "3-original.",
        "4-original.",
        "5-original.",
        "6-original.",
        "7-original.",
        "8-original.",
        "9-original.",
      ] as const;

      const assertExactMarkers = (
        payload: string,
        expectedIndices: ReadonlyArray<number>,
        label: string,
      ) => {
        const expectedSet = new Set(expectedIndices);
        for (let i = 0; i < allMarkers.length; i += 1) {
          const expectedCount = expectedSet.has(i) ? 1 : 0;
          assert.equal(
            countSubstr(payload, allMarkers[i]!),
            expectedCount,
            `${label}: expected marker ${allMarkers[i]} count=${expectedCount}`,
          );
        }
      };

      const snapshotReceipt = (handoff: OrchestrationV2ContextHandoff) => ({
        id: handoff.id,
        toProviderThreadId: handoff.toProviderThreadId,
        delivery:
          handoff.delivery === undefined
            ? undefined
            : {
                nativeThreadId: handoff.delivery.nativeThreadId,
                status: handoff.delivery.status,
                itemIds: [...handoff.delivery.itemIds],
                omittedItemIds: [...(handoff.delivery.omittedItemIds ?? [])],
              },
      });

      const tempDir = yield* fs.makeTempDirectoryScoped({
        prefix: `ec-chain-${scenario.kind}-${scenario.mixedTeam ? "mixed" : "solo"}-${scenario.sameProviderRotateB4 ? "b4rot" : scenario.rotateB5 ? "rot" : "warm"}-`,
      });
      const dbPath = path.join(tempDir, "statev2.sqlite");
      const databaseLayer = SqlitePersistence.layerFromPath(dbPath).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      for (const mode of ["inline", "inject", "inject_declined"] as const) {
        const tag = `${scenario.kind}-${scenario.mixedTeam ? "mixed" : "solo"}-${scenario.sameProviderRotateB4 ? "b4rot" : scenario.rotateB5 ? "rot" : "warm"}-${mode}`;
        const threadId = ThreadId.make(`thread-chain-${tag}`);
        const nativeA = `native-chain-A1-${tag}`;
        let nativeB = `native-chain-B1-${tag}`;
        const useInject = mode === "inject";
        const enableInject = mode !== "inline";
        const teamSettings = scenario.mixedTeam
          ? {
              providerInstances: {
                [instanceA]: {
                  id: instanceA,
                  driver: driverA,
                  label: "OpenCode",
                  enabled: true,
                  config: {},
                },
                [instanceB]: {
                  id: instanceB,
                  driver: driverB,
                  label: "Codex",
                  enabled: true,
                  config: {},
                },
              },
              adaptiveExecution: {
                executionMode: "auto" as const,
                capabilities: {
                  scratchpadPolicy: "auto" as const,
                  checklistPolicy: "auto" as const,
                  teamPolicy: "auto" as const,
                },
                orchestrationPolicy: {
                  allowDynamicEscalation: true,
                  escalationRiskThreshold: 0.7,
                  maxParallelAgents: 4,
                  maxReviewRounds: 2,
                },
              },
              agentRoles: [
                { id: "orchestrator", label: "Lead", fallbackModelSelection: selectionA },
                { id: "coder", label: "Coder", fallbackModelSelection: selectionA },
              ],
            }
          : undefined;

        const phase1 = yield* Effect.scoped(
          Effect.gen(function* () {
            const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
            const injectedA: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
            const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
            const injectedB: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
            let injectCallsA = 0;
            let injectCallsB = 0;

            const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
              instanceId: instanceA,
              driver: driverA,
              nativeThreadId: nativeA,
              resumeNativeThreadId: () => nativeA,
              providerThreadId: ProviderThreadId.make(`pt-chain-A-${tag}`),
              outcomes:
                scenario.kind === "ordinary"
                  ? ["accepted", "accepted", "leave_running", "leave_running"]
                  : ["leave_running", "leave_running", "leave_running"],
              started: startedA,
              injected: injectedA,
              enableNativeInjection: enableInject,
              injectHistoryResult: mode !== "inject_declined",
              onInjectHistory: () => {
                injectCallsA += 1;
              },
              emitCommandOnLeaveRunning: true,
              commandOutputForTurn: (turn) => `cmd-A-${turn.attemptId}`,
              enableResumeTurn: true,
            });
            const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
              instanceId: instanceB,
              driver: driverB,
              nativeThreadId: nativeB,
              resumeNativeThreadId: () => nativeB,
              providerThreadId: ProviderThreadId.make(`pt-chain-B-${tag}`),
              outcomes: ["leave_running", "accepted", "accepted", "accepted"],
              started: startedB,
              injected: injectedB,
              enableNativeInjection: enableInject,
              injectHistoryResult: mode !== "inject_declined",
              onInjectHistory: () => {
                injectCallsB += 1;
              },
              emitCommandOnLeaveRunning: true,
              commandOutputForTurn: (turn) => `cmd-B-${turn.attemptId}`,
              enableResumeTurn: true,
            });
            const layer = ProviderReplayHarness.layerWithRegistry(
              { name: `chain-p1-${tag}` },
              ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
              {
                databaseLayer,
                runEffectWorker: false,
                providers: makeProviders(),
                ...(teamSettings === undefined ? {} : { settings: teamSettings }),
              },
            );

            return yield* Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`chain-create-${tag}`),
                threadId,
                projectId: ProjectId.make(`project-chain-${tag}`),
                title: `Chain ${tag}`,
                modelSelection: selectionA,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: process.cwd(),
                createdBy: "user",
                creationSource: "web",
              });
              if (scenario.mixedTeam) {
                yield* orchestrator.dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`chain-roles-${tag}`),
                  threadId,
                  agentRoleAssignments: {
                    orchestrator: selectionA,
                    coder: selectionA,
                  },
                });
              }

              const step0Slot = scenario.mixedTeam ? ("team1" as const) : null;
              const step1Slot = scenario.mixedTeam ? ("team1" as const) : null;
              let activeRunId: RunId;
              let resumeAttempt1Id: string | undefined;
              let msg1Id: MessageId | undefined;
              let initialAttachmentReceipt: string | undefined;

              if (scenario.kind === "ordinary") {
                yield* dispatchAndWaitForTerminal(orchestrator, worker, {
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-0-${tag}`),
                  threadId,
                  messageId: MessageId.make(`msg-chain-0-${tag}`),
                  teamSlot: step0Slot,
                  text: "0-original.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                yield* dispatchAndWaitForTerminal(orchestrator, worker, {
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-1-${tag}`),
                  threadId,
                  messageId: MessageId.make(`msg-chain-1-${tag}`),
                  teamSlot: step1Slot,
                  text: "1-original.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                const { run: activeRun } = yield* dispatchAndWaitForRunningAttempt(
                  orchestrator,
                  worker,
                  threadId,
                  {
                    type: "message.dispatch",
                    commandId: CommandId.make(`chain-2-${tag}`),
                    threadId,
                    messageId: MessageId.make(`msg-chain-2-${tag}`),
                    teamSlot: null,
                    text: "2-original.",
                    attachments: [],
                    dispatchMode: { type: "start_immediately" },
                    createdBy: "user",
                    creationSource: "web",
                  },
                );
                activeRunId = activeRun.id;
              } else {
                const { run: run1 } = yield* dispatchAndWaitForRunningAttempt(
                  orchestrator,
                  worker,
                  threadId,
                  {
                    type: "message.dispatch",
                    commandId: CommandId.make(`chain-0-${tag}`),
                    threadId,
                    messageId: MessageId.make(`msg-chain-0-${tag}`),
                    teamSlot: step0Slot,
                    text: "0-original.",
                    attachments: [],
                    dispatchMode: { type: "start_immediately" },
                    createdBy: "user",
                    creationSource: "web",
                  },
                );
                msg1Id = MessageId.make(`msg-chain-1-${tag}`);
                yield* orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-1-${tag}`),
                  threadId,
                  messageId: msg1Id,
                  teamSlot: step1Slot,
                  text: "1-original.",
                  attachments: [makeRegressionImage(`chain-1-${tag}.png`)],
                  dispatchMode: { type: "restart_active", targetRunId: run1.id },
                  createdBy: "user",
                  creationSource: "web",
                });
                yield* orchestrator.dispatch({
                  type: "thread.stop",
                  commandId: CommandId.make(`chain-stop-1-${tag}`),
                  threadId,
                });
                yield* worker.drain();

                const {
                  run: activeRun,
                  attemptId: firstAttemptId,
                  projection: projAfterFirstAttempt,
                } = yield* dispatchAndWaitForRunningAttempt(orchestrator, worker, threadId, {
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-2-${tag}`),
                  threadId,
                  messageId: MessageId.make(`msg-chain-2-${tag}`),
                  teamSlot: null,
                  text: scenario.kind === "explicit_resume" ? "" : "2-original.",
                  attachments: [],
                  ...(scenario.kind === "explicit_resume"
                    ? { manualContinuationOfRunId: run1.id }
                    : {}),
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                activeRunId = activeRun.id;
                resumeAttempt1Id = firstAttemptId;
                const initialSourceItem1 = projAfterFirstAttempt.turnItems.find(
                  (i) => i.type === "user_message" && i.messageId === msg1Id,
                );
                initialAttachmentReceipt =
                  initialSourceItem1?.type === "user_message"
                    ? initialSourceItem1.retryAttachmentsAcceptedByAttemptId
                    : undefined;
              }

              // Step 3: restart_active -> B3 (left running!)
              const injBBeforeB3 = injectedB.length;
              const { attemptId: b3AttemptId, projection: projAfterB3 } =
                yield* dispatchAndWaitForRunningAttempt(
                  orchestrator,
                  worker,
                  threadId,
                  {
                    type: "message.dispatch",
                    commandId: CommandId.make(`chain-3-B-${tag}`),
                    threadId,
                    messageId: MessageId.make(`msg-chain-3-${tag}`),
                    modelSelection: selectionB,
                    teamSlot: null,
                    text: "3-original.",
                    attachments: [makeRegressionImage(`chain-3-${tag}.png`)],
                    dispatchMode: { type: "restart_active", targetRunId: activeRunId },
                    createdBy: "user",
                    creationSource: "web",
                  },
                  { waitForCommandItem: true },
                );
              assert.lengthOf(startedB, 1, `${tag}:B3 startedB`);
              const b3Payload = [
                ...injectedB.slice(injBBeforeB3).flatMap((h) => h.messages.map((m) => m.text)),
                startedB[0]!.message.text,
              ].join("\n");
              assertExactMarkers(b3Payload, scenario.b3, `${tag}:B3`);
              assert.deepEqual(
                startedB[0]!.message.attachments.map((a) => a.name),
                [`chain-3-${tag}.png`],
                `${tag}:B3 images`,
              );
              if (useInject) {
                assert.equal(
                  countSubstr(startedB[0]!.message.text, "0-original."),
                  0,
                  `${tag}:B3 no inline dup`,
                );
              }
              if (mode === "inject_declined") {
                assert.isAbove(injectCallsB, 0, `${tag}:B3 tried inject`);
                assert.lengthOf(injectedB, 0, `${tag}:B3 declined not recorded as injected`);
              }
              if (scenario.mixedTeam) {
                assert.equal(
                  countSubstr(b3Payload, rosterMarker),
                  0,
                  `${tag}:B3 sanitized team roster`,
                );
              }
              const b3Handoff = projAfterB3.contextHandoffs.find(
                (h) => h.targetRunId === activeRunId,
              );
              assert.isDefined(b3Handoff, `${tag}:B3 handoff exists`);
              const b3ReceiptSnapshot = snapshotReceipt(b3Handoff!);
              assert.equal(
                b3ReceiptSnapshot.delivery?.nativeThreadId,
                nativeB,
                `${tag}:B3 receipt native`,
              );
              assert.equal(
                b3ReceiptSnapshot.delivery?.status,
                useInject ? "injected" : "inline",
                `${tag}:B3 receipt status`,
              );
              const b3CmdMarker = `cmd-B-${b3AttemptId}`;

              if (scenario.sameProviderRotateB4) {
                const priorB = startedB[0]!;
                assert.isNotNull(
                  priorB.providerThread.providerSessionId,
                  `${tag}:B3 providerSessionId`,
                );
                yield* (yield* ProviderSessionManager.ProviderSessionManagerV2).forgetLoadedProviderThread(
                  {
                    providerSessionId: priorB.providerThread.providerSessionId!,
                    threadId,
                    providerThread: priorB.providerThread,
                    modelSelection: priorB.modelSelection,
                    runtimePolicy: priorB.runtimePolicy,
                  },
                );
                const rotatedNativeB = `native-chain-B2-rotated-${tag}`;
                nativeB = rotatedNativeB;

                const injBBeforeB4 = injectedB.length;
                const injectCallsBBeforeB4 = injectCallsB;
                yield* dispatchAndWaitForTerminal(orchestrator, worker, {
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-4-B-${tag}`),
                  threadId,
                  messageId: MessageId.make(`msg-chain-4-${tag}`),
                  modelSelection: selectionB,
                  teamSlot: null,
                  text: "4-original.",
                  attachments: [],
                  dispatchMode: { type: "restart_active", targetRunId: activeRunId },
                  createdBy: "user",
                  creationSource: "web",
                });
                assert.lengthOf(startedB, 2, `${tag}:B4 startedB`);
                const b4Turn = startedB[1]!;
                assert.equal(
                  b4Turn.providerThread.nativeThreadRef?.nativeId,
                  rotatedNativeB,
                  `${tag}:B4 uses rotated native thread`,
                );
                const b4Injected = injectedB.slice(injBBeforeB4);
                const b4Payload = [
                  ...b4Injected.flatMap((h) => h.messages.map((m) => m.text)),
                  b4Turn.message.text,
                ].join("\n");
                assertExactMarkers(b4Payload, scenario.b4!, `${tag}:B4`);
                assert.equal(
                  countSubstr(b4Payload, b3CmdMarker),
                  1,
                  `${tag}:B4 gets B3 command output once`,
                );
                assert.deepEqual(b4Turn.message.attachments, [], `${tag}:B4 no old images`);
                assert.equal(
                  countSubstr(b4Turn.message.text, "4-original."),
                  1,
                  `${tag}:B4 immediate prompt`,
                );
                if (useInject) {
                  assert.lengthOf(b4Injected, 1, `${tag}:B4 exactly one successful injection`);
                  assert.equal(
                    countSubstr(b4Turn.message.text, "0-original."),
                    0,
                    `${tag}:B4 no inline dup 0`,
                  );
                  assert.equal(
                    countSubstr(b4Turn.message.text, "3-original."),
                    0,
                    `${tag}:B4 no inline dup 3`,
                  );
                  assert.equal(
                    countSubstr(b4Turn.message.text, b3CmdMarker),
                    0,
                    `${tag}:B4 no inline dup cmd`,
                  );
                }
                if (mode === "inject_declined") {
                  assert.isAbove(injectCallsB, injectCallsBBeforeB4, `${tag}:B4 tried inject`);
                  assert.lengthOf(injectedB, 0, `${tag}:B4 declined not recorded as injected`);
                }

                const projAfterB4 = yield* orchestrator.getThreadProjection(threadId);
                assert.deepEqual(
                  snapshotReceipt(
                    projAfterB4.contextHandoffs.find((h) => h.id === b3ReceiptSnapshot.id)!,
                  ),
                  b3ReceiptSnapshot,
                  `${tag}:B3 receipt immutable after rotated B4`,
                );
                const b4RecoveryHandoffs = projAfterB4.contextHandoffs.filter(
                  (h) => h.targetRunId === activeRunId && h.id !== b3ReceiptSnapshot.id,
                );
                assert.lengthOf(b4RecoveryHandoffs, 1, `${tag}:B4 distinct recovery handoff`);
                const b4RecoverySnapshot = snapshotReceipt(b4RecoveryHandoffs[0]!);
                assert.equal(
                  b4RecoverySnapshot.delivery?.nativeThreadId,
                  rotatedNativeB,
                  `${tag}:B4 recovery receipt native`,
                );
                assert.equal(
                  b4RecoverySnapshot.delivery?.status,
                  useInject ? "injected" : "inline",
                  `${tag}:B4 recovery receipt status`,
                );
                const activeAttempts = projAfterB4.attempts.filter((a) => a.runId === activeRunId);
                assert.equal(
                  new Set(activeAttempts.map((a) => a.rootNodeId)).size,
                  activeAttempts.length,
                  `${tag}:distinct rootNodeIds across replacements`,
                );
                if (scenario.kind === "explicit_resume" && msg1Id !== undefined) {
                  const sourceItem1 = projAfterB4.turnItems.find(
                    (i) => i.type === "user_message" && i.messageId === msg1Id,
                  );
                  assert.equal(
                    sourceItem1?.type === "user_message"
                      ? sourceItem1.retryAttachmentsAcceptedByAttemptId
                      : undefined,
                    initialAttachmentReceipt,
                    `${tag}:attachment receipt unchanged`,
                  );
                  const sortedActiveAttempts = activeAttempts.toSorted(
                    (l, r) => l.attemptOrdinal - r.attemptOrdinal,
                  );
                  assert.equal(
                    sortedActiveAttempts[0]!.id,
                    resumeAttempt1Id,
                    `${tag}:attempt 1 resume identity preserved`,
                  );
                }

                // Follow-ups 5 & 6 on rotated B2 get ONLY their own messages and no extra injection
                const injBBeforeB5 = injectedB.length;
                yield* dispatchAndWaitForTerminal(orchestrator, worker, {
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-5-B-${tag}`),
                  threadId,
                  messageId: MessageId.make(`msg-chain-5-${tag}`),
                  modelSelection: selectionB,
                  teamSlot: null,
                  text: "5-original.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                assert.lengthOf(startedB, 3, `${tag}:B5 followup startedB`);
                assert.equal(
                  startedB[2]!.providerThread.nativeThreadRef?.nativeId,
                  rotatedNativeB,
                  `${tag}:B5 followup native`,
                );
                assert.lengthOf(
                  injectedB.slice(injBBeforeB5),
                  0,
                  `${tag}:B5 followup no extra injection`,
                );
                assertExactMarkers(startedB[2]!.message.text, [5], `${tag}:B5 followup`);
                assert.deepEqual(startedB[2]!.message.attachments, [], `${tag}:B5 followup images`);

                const injBBeforeB6 = injectedB.length;
                yield* dispatchAndWaitForTerminal(orchestrator, worker, {
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-6-B-${tag}`),
                  threadId,
                  messageId: MessageId.make(`msg-chain-6-${tag}`),
                  modelSelection: selectionB,
                  teamSlot: null,
                  text: "6-original.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                assert.lengthOf(startedB, 4, `${tag}:B6 followup startedB`);
                assert.equal(
                  startedB[3]!.providerThread.nativeThreadRef?.nativeId,
                  rotatedNativeB,
                  `${tag}:B6 followup native`,
                );
                assert.lengthOf(
                  injectedB.slice(injBBeforeB6),
                  0,
                  `${tag}:B6 followup no extra injection`,
                );
                assertExactMarkers(startedB[3]!.message.text, [6], `${tag}:B6 followup`);
                assert.deepEqual(startedB[3]!.message.attachments, [], `${tag}:B6 followup images`);

                const projAfterFollowups = yield* orchestrator.getThreadProjection(threadId);
                assert.deepEqual(
                  snapshotReceipt(
                    projAfterFollowups.contextHandoffs.find((h) => h.id === b3ReceiptSnapshot.id)!,
                  ),
                  b3ReceiptSnapshot,
                  `${tag}:B3 receipt immutable after follow-ups`,
                );
                assert.deepEqual(
                  snapshotReceipt(
                    projAfterFollowups.contextHandoffs.find((h) => h.id === b4RecoverySnapshot.id)!,
                  ),
                  b4RecoverySnapshot,
                  `${tag}:B4 recovery receipt immutable after follow-ups`,
                );

                return {
                  b3ReceiptSnapshot,
                  a4ReceiptSnapshot: undefined,
                  b3CmdMarker,
                  a4CmdMarker: "",
                };
              }

              // Step 4: restart_active -> warm A4 (left running!)
              const injABeforeA4 = injectedA.length;
              const startedABeforeA4 = startedA.length;
              const { attemptId: a4AttemptId, projection: projAfterA4 } =
                yield* dispatchAndWaitForRunningAttempt(
                  orchestrator,
                  worker,
                  threadId,
                  {
                    type: "message.dispatch",
                    commandId: CommandId.make(`chain-4-A-${tag}`),
                    threadId,
                    messageId: MessageId.make(`msg-chain-4-${tag}`),
                    modelSelection: selectionA,
                    teamSlot: null,
                    text: "4-original.",
                    attachments: [],
                    dispatchMode: { type: "restart_active", targetRunId: activeRunId },
                    createdBy: "user",
                    creationSource: "web",
                  },
                  { waitForCommandItem: true },
                );
              assert.lengthOf(startedA, startedABeforeA4 + 1, `${tag}:A4 startedA`);
              const a4Turn = startedA.at(-1)!;
              const a4Payload = [
                ...injectedA.slice(injABeforeA4).flatMap((h) => h.messages.map((m) => m.text)),
                a4Turn.message.text,
              ].join("\n");
              assertExactMarkers(a4Payload, scenario.a4, `${tag}:A4`);
              assert.equal(
                countSubstr(a4Payload, b3CmdMarker),
                1,
                `${tag}:A4 gets B3 command output once`,
              );
              assert.deepEqual(a4Turn.message.attachments, [], `${tag}:A4 images`);
              if (useInject) {
                assert.equal(
                  countSubstr(a4Turn.message.text, "3-original."),
                  0,
                  `${tag}:A4 no inline dup`,
                );
              }
              if (mode === "inject_declined") {
                assert.isAbove(injectCallsA, 0, `${tag}:A4 tried inject`);
                assert.lengthOf(injectedA, 0, `${tag}:A4 declined not recorded as injected`);
              }
              // B3's persisted receipt MUST remain completely unchanged after A4!
              const b3HandoffAfterA4 = projAfterA4.contextHandoffs.find(
                (h) => h.id === b3ReceiptSnapshot.id,
              );
              assert.deepEqual(
                snapshotReceipt(b3HandoffAfterA4!),
                b3ReceiptSnapshot,
                `${tag}:B3 receipt immutable after A4`,
              );
              const a4Handoff = projAfterA4.contextHandoffs.find(
                (h) => h.targetRunId === activeRunId && h.id !== b3ReceiptSnapshot.id,
              );
              assert.isDefined(a4Handoff, `${tag}:A4 handoff exists`);
              const a4ReceiptSnapshot = snapshotReceipt(a4Handoff!);
              assert.equal(
                a4ReceiptSnapshot.delivery?.nativeThreadId,
                nativeA,
                `${tag}:A4 receipt native`,
              );
              const a4CmdMarker = `cmd-A-${a4AttemptId}`;

              // Step 5: restart_active -> B5 (warm or rotated, completes!)
              if (scenario.rotateB5) {
                nativeB = `native-chain-B2-rotated-${tag}`;
              }
              const injBBeforeB5 = injectedB.length;
              yield* dispatchAndWaitForTerminal(orchestrator, worker, {
                type: "message.dispatch",
                commandId: CommandId.make(`chain-5-B-${tag}`),
                threadId,
                messageId: MessageId.make(`msg-chain-5-${tag}`),
                modelSelection: selectionB,
                teamSlot: null,
                text: "5-original.",
                attachments: [],
                dispatchMode: { type: "restart_active", targetRunId: activeRunId },
                createdBy: "user",
                creationSource: "web",
              });
              assert.lengthOf(startedB, 2, `${tag}:B5 startedB`);
              const b5Turn = startedB[1]!;
              const b5Payload = [
                ...injectedB.slice(injBBeforeB5).flatMap((h) => h.messages.map((m) => m.text)),
                b5Turn.message.text,
              ].join("\n");
              assertExactMarkers(b5Payload, scenario.b5, `${tag}:B5`);
              assert.equal(
                countSubstr(b5Payload, a4CmdMarker),
                1,
                `${tag}:B5 gets A4 command output once`,
              );
              assert.equal(
                countSubstr(b5Payload, b3CmdMarker),
                scenario.rotateB5 ? 1 : 0,
                `${tag}:B5 B3 command output`,
              );
              assert.deepEqual(b5Turn.message.attachments, [], `${tag}:B5 images`);
              if (useInject) {
                assert.equal(
                  countSubstr(b5Turn.message.text, "4-original."),
                  0,
                  `${tag}:B5 no inline dup`,
                );
              }
              if (scenario.mixedTeam) {
                assert.equal(
                  countSubstr(b5Payload, rosterMarker),
                  0,
                  `${tag}:B5 sanitized team roster`,
                );
              }

              const projAfterB5 = yield* orchestrator.getThreadProjection(threadId);
              // Distinct replacement root identities on the active run
              const activeAttempts = projAfterB5.attempts.filter((a) => a.runId === activeRunId);
              assert.equal(
                new Set(activeAttempts.map((a) => a.rootNodeId)).size,
                activeAttempts.length,
                `${tag}:distinct rootNodeIds across replacements`,
              );
              // Both B3 and A4 settled receipts remain immutable after B5 (warm or rotated)!
              assert.deepEqual(
                snapshotReceipt(
                  projAfterB5.contextHandoffs.find((h) => h.id === b3ReceiptSnapshot.id)!,
                ),
                b3ReceiptSnapshot,
                `${tag}:B3 receipt immutable after B5`,
              );
              assert.deepEqual(
                snapshotReceipt(
                  projAfterB5.contextHandoffs.find((h) => h.id === a4ReceiptSnapshot.id)!,
                ),
                a4ReceiptSnapshot,
                `${tag}:A4 receipt immutable after B5`,
              );
              if (scenario.kind === "explicit_resume" && msg1Id !== undefined) {
                const sourceItem1 = projAfterB5.turnItems.find(
                  (i) => i.type === "user_message" && i.messageId === msg1Id,
                );
                assert.equal(
                  sourceItem1?.type === "user_message"
                    ? sourceItem1.retryAttachmentsAcceptedByAttemptId
                    : undefined,
                  initialAttachmentReceipt,
                  `${tag}:attachment receipt unchanged`,
                );
                const sortedActiveAttempts = activeAttempts.toSorted(
                  (l, r) => l.attemptOrdinal - r.attemptOrdinal,
                );
                assert.equal(
                  sortedActiveAttempts[0]!.id,
                  resumeAttempt1Id,
                  `${tag}:attempt 1 resume identity preserved`,
                );
              }

              if (!scenario.rotateB5) {
                // Steps 6 & 7: ordinary warm follow-ups on B1 get ONLY their own messages
                const injBBeforeB6 = injectedB.length;
                yield* dispatchAndWaitForTerminal(orchestrator, worker, {
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-6-B-${tag}`),
                  threadId,
                  messageId: MessageId.make(`msg-chain-6-${tag}`),
                  modelSelection: selectionB,
                  teamSlot: null,
                  text: "6-original.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                const b6Payload = [
                  ...injectedB.slice(injBBeforeB6).flatMap((h) => h.messages.map((m) => m.text)),
                  startedB[2]!.message.text,
                ].join("\n");
                assertExactMarkers(b6Payload, [6], `${tag}:B6`);

                const injBBeforeB7 = injectedB.length;
                yield* dispatchAndWaitForTerminal(orchestrator, worker, {
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-7-B-${tag}`),
                  threadId,
                  messageId: MessageId.make(`msg-chain-7-${tag}`),
                  modelSelection: selectionB,
                  teamSlot: null,
                  text: "7-original.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                const b7Payload = [
                  ...injectedB.slice(injBBeforeB7).flatMap((h) => h.messages.map((m) => m.text)),
                  startedB[3]!.message.text,
                ].join("\n");
                assertExactMarkers(b7Payload, [7], `${tag}:B7`);
              }

              return { b3ReceiptSnapshot, a4ReceiptSnapshot, b3CmdMarker, a4CmdMarker };
            }).pipe(Effect.provide(layer));
          }),
        );

        // Phase 2 (warm journeys): reopen SQLite and verify ordinary return switch A8 -> B9!
        if (
          !scenario.rotateB5 &&
          !scenario.sameProviderRotateB4 &&
          phase1.a4ReceiptSnapshot !== undefined
        ) {
          const a4ReceiptSnapshot = phase1.a4ReceiptSnapshot;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const startedA2: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
              const injectedA2: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
              const startedB2: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
              const injectedB2: Array<ProviderAdapter.ProviderAdapterV2HistoricalContext> = [];
              const { adapter: adapterA2 } = yield* makeResolvedRefusalAdapter({
                instanceId: instanceA,
                driver: driverA,
                nativeThreadId: nativeA,
                resumeNativeThreadId: () => nativeA,
                providerThreadId: ProviderThreadId.make(`pt-chain-A-${tag}`),
                outcomes: ["accepted"],
                started: startedA2,
                injected: injectedA2,
                enableNativeInjection: enableInject,
                injectHistoryResult: mode !== "inject_declined",
                enableResumeTurn: true,
              });
              const { adapter: adapterB2 } = yield* makeResolvedRefusalAdapter({
                instanceId: instanceB,
                driver: driverB,
                nativeThreadId: nativeB,
                resumeNativeThreadId: () => nativeB,
                providerThreadId: ProviderThreadId.make(`pt-chain-B-${tag}`),
                outcomes: ["accepted"],
                started: startedB2,
                injected: injectedB2,
                enableNativeInjection: enableInject,
                injectHistoryResult: mode !== "inject_declined",
                enableResumeTurn: true,
              });
              const layer2 = ProviderReplayHarness.layerWithRegistry(
                { name: `chain-p2-${tag}` },
                ProviderAdapterRegistry.layerFromAdapters([adapterA2, adapterB2]),
                {
                  databaseLayer,
                  runEffectWorker: false,
                  providers: makeProviders(),
                  ...(teamSettings === undefined ? {} : { settings: teamSettings }),
                },
              );

              yield* Effect.gen(function* () {
                const orchestrator = yield* Orchestrator.OrchestratorV2;
                const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

                // Step 8: ordinary switch back to warm A1 -> [5, 6, 7, 8], NO 3-original. repeat!
                yield* dispatchAndWaitForTerminal(orchestrator, worker, {
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-8-A-${tag}`),
                  threadId,
                  messageId: MessageId.make(`msg-chain-8-${tag}`),
                  modelSelection: selectionA,
                  teamSlot: null,
                  text: "8-original.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                assert.lengthOf(startedA2, 1, `${tag}:A8 startedA2`);
                const a8Payload = [
                  ...injectedA2.flatMap((h) => h.messages.map((m) => m.text)),
                  startedA2[0]!.message.text,
                ].join("\n");
                assertExactMarkers(a8Payload, [5, 6, 7, 8], `${tag}:A8`);
                assert.equal(
                  countSubstr(a8Payload, phase1.b3CmdMarker),
                  0,
                  `${tag}:A8 no B3 cmd repeat`,
                );
                assert.equal(
                  countSubstr(a8Payload, phase1.a4CmdMarker),
                  0,
                  `${tag}:A8 no A4 cmd repeat`,
                );

                // Step 9: ordinary switch back to warm B1 -> [8, 9] only!
                yield* dispatchAndWaitForTerminal(orchestrator, worker, {
                  type: "message.dispatch",
                  commandId: CommandId.make(`chain-9-B-${tag}`),
                  threadId,
                  messageId: MessageId.make(`msg-chain-9-${tag}`),
                  modelSelection: selectionB,
                  teamSlot: null,
                  text: "9-original.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "user",
                  creationSource: "web",
                });
                assert.lengthOf(startedB2, 1, `${tag}:B9 startedB2`);
                const b9Payload = [
                  ...injectedB2.flatMap((h) => h.messages.map((m) => m.text)),
                  startedB2[0]!.message.text,
                ].join("\n");
                assertExactMarkers(b9Payload, [8, 9], `${tag}:B9`);

                const finalProj = yield* orchestrator.getThreadProjection(threadId);
                assert.deepEqual(
                  snapshotReceipt(
                    finalProj.contextHandoffs.find((h) => h.id === phase1.b3ReceiptSnapshot.id)!,
                  ),
                  phase1.b3ReceiptSnapshot,
                  `${tag}:B3 receipt still immutable after A8/B9`,
                );
                assert.deepEqual(
                  snapshotReceipt(
                    finalProj.contextHandoffs.find((h) => h.id === a4ReceiptSnapshot.id)!,
                  ),
                  a4ReceiptSnapshot,
                  `${tag}:A4 receipt still immutable after A8/B9`,
                );
              }).pipe(Effect.provide(layer2));
            }),
          );
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "counts earlier accepted active-run attempts in fallback occupancy budget while preserving measured usage precedence and accepted-error vs unsent-refusal distinctions",
  () =>
    Effect.gen(function* () {
      const countSubstr = (haystack: string, needle: string) =>
        needle === "" ? 0 : haystack.split(needle).length - 1;
      const instanceA = ProviderInstanceId.make("opencode-neg-a");
      const driverA = ProviderDriverKind.make("opencode");
      const selectionA = { instanceId: instanceA, model: "opencode/model-a" } as const;
      const instanceB = ProviderInstanceId.make("codex-neg-b");
      const driverB = ProviderDriverKind.make("codex");
      const selectionB = { instanceId: instanceB, model: "codex/model-b" } as const;

      const makeProviders = () =>
        Effect.succeed([
          {
            instanceId: instanceA,
            driver: driverA,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: selectionA.model,
                name: selectionA.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: instanceB,
            driver: driverB,
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T12:00:00.000Z",
            models: [
              {
                slug: selectionB.model,
                name: selectionB.model,
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ]);

      // 1) Fallback occupancy estimate vs measured usage precedence on warm active-run return
      for (const withMeasuredUsage of [false, true] as const) {
        const label = withMeasuredUsage ? "measured" : "fallback";
        const threadId = ThreadId.make(`thread-neg-budget-${label}`);
        let bFreshCount = 0;
        const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
        const now = yield* DateTime.now;
        const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceA,
          driver: driverA,
          nativeThreadId: `native-neg-A-${label}`,
          providerThreadId: ProviderThreadId.make(`pt-neg-A-${label}`),
          outcomes: ["leave_running", "leave_running"],
          started: startedA,
        });
        const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
          instanceId: instanceB,
          driver: driverB,
          nativeThreadId: `native-neg-B1-${label}`,
          ensureNativeThreadId: (forceNew) =>
            forceNew ? `native-neg-B-fresh-${++bFreshCount}-${label}` : `native-neg-B1-${label}`,
          providerThreadId: ProviderThreadId.make(`pt-neg-B-${label}`),
          outcomes: ["leave_running", "accepted"],
          started: startedB,
          getModelContextWindow: () => 80_000,
          contextUsage: () =>
            withMeasuredUsage ? { usedTokens: 100, maxTokens: 80_000, updatedAt: now } : undefined,
        });
        const layer = ProviderReplayHarness.layerWithRegistry(
          { name: `neg-budget-${label}` },
          ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          { runEffectWorker: false, providers: makeProviders() },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`neg-b-create-${label}`),
            threadId,
            projectId: ProjectId.make(`project-neg-b-${label}`),
            title: `Budget ${label}`,
            modelSelection: selectionA,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            createdBy: "user",
            creationSource: "web",
          });
          const { run: activeRun } = yield* dispatchAndWaitForRunningAttempt(
            orchestrator,
            worker,
            threadId,
            {
              type: "message.dispatch",
              commandId: CommandId.make(`neg-b-0-${label}`),
              threadId,
              messageId: MessageId.make(`msg-neg-b-0-${label}`),
              teamSlot: null,
              text: "0-budget-opener.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            },
          );
          // B3 accepts five images (40,960 allowance) directly on B1 (active run attempt 2)
          yield* dispatchAndWaitForRunningAttempt(orchestrator, worker, threadId, {
            type: "message.dispatch",
            commandId: CommandId.make(`neg-b-3-${label}`),
            threadId,
            messageId: MessageId.make(`msg-neg-b-3-${label}`),
            modelSelection: selectionB,
            teamSlot: null,
            text: "3-budget-heavy.",
            attachments: [1, 2, 3, 4, 5].map((n) =>
              makeRegressionImage(`budget-b3-${n}-${label}.png`),
            ),
            dispatchMode: { type: "restart_active", targetRunId: activeRun.id },
            createdBy: "user",
            creationSource: "web",
          });
          // A4 runs on A1 with a short message
          yield* dispatchAndWaitForRunningAttempt(orchestrator, worker, threadId, {
            type: "message.dispatch",
            commandId: CommandId.make(`neg-b-4-${label}`),
            threadId,
            messageId: MessageId.make(`msg-neg-b-4-${label}`),
            modelSelection: selectionA,
            teamSlot: null,
            text: "4-budget-delta.",
            attachments: [],
            dispatchMode: { type: "restart_active", targetRunId: activeRun.id },
            createdBy: "user",
            creationSource: "web",
          });
          // B5 returns to B1 with three images (24,576 allowance):
          // - Without measured usage, fallback estimate includes B3's accepted active-run images
          //   (~40,960 tokens), pushing warm B1 past the 80,000-token window -> fresh recovery!
          // - With measured usage (usedTokens=100), measured usage takes precedence -> stays warm!
          yield* dispatchAndWaitForTerminal(orchestrator, worker, {
            type: "message.dispatch",
            commandId: CommandId.make(`neg-b-5-${label}`),
            threadId,
            messageId: MessageId.make(`msg-neg-b-5-${label}`),
            modelSelection: selectionB,
            teamSlot: null,
            text: "5-budget-return.",
            attachments: [1, 2, 3].map((n) => makeRegressionImage(`budget-b5-${n}-${label}.png`)),
            dispatchMode: { type: "restart_active", targetRunId: activeRun.id },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf(startedB, 2, label);
          if (withMeasuredUsage) {
            assert.equal(bFreshCount, 0, "measured usage takes precedence and stays warm");
            assert.equal(countSubstr(startedB[1]!.message.text, "3-budget-heavy."), 0, label);
            assert.equal(countSubstr(startedB[1]!.message.text, "4-budget-delta."), 1, label);
          } else {
            assert.equal(
              bFreshCount,
              1,
              "fallback estimate counts active-run B3 and recovers fresh",
            );
          }
        }).pipe(Effect.provide(layer));
      }

      // 2) Accepted error after acceptance is preserved; confirmed unsent OpenCode refusal is excluded
      const threadId = ThreadId.make("thread-neg-accept-vs-refuse");
      const startedA: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const startedB: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const { adapter: adapterA } = yield* makeResolvedRefusalAdapter({
        instanceId: instanceA,
        driver: driverA,
        nativeThreadId: "native-neg-err-A1",
        providerThreadId: ProviderThreadId.make("pt-neg-err-A"),
        outcomes: ["failed_after_accept", "refused_resolved", "accepted"],
        started: startedA,
      });
      const { adapter: adapterB } = yield* makeResolvedRefusalAdapter({
        instanceId: instanceB,
        driver: driverB,
        nativeThreadId: "native-neg-err-B1",
        providerThreadId: ProviderThreadId.make("pt-neg-err-B"),
        outcomes: ["accepted"],
        started: startedB,
      });
      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: "neg-accept-vs-refuse" },
        ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
        { runEffectWorker: false, providers: makeProviders() },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("neg-err-create"),
          threadId,
          projectId: ProjectId.make("project-neg-err"),
          title: "Accept vs refuse",
          modelSelection: selectionA,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });
        // Run 1: failed AFTER acceptance on A1 -> MUST be credited on A1 and delivered to B1
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("neg-err-0"),
          threadId,
          messageId: MessageId.make("msg-neg-err-0"),
          teamSlot: null,
          text: "0-failed-after-accept.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        // Run 2: confirmed unsent OpenCode refusal with image -> MUST NOT be credited as natively accepted on A1
        const refusedMsgId = MessageId.make("msg-neg-err-1");
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("neg-err-1"),
          threadId,
          messageId: refusedMsgId,
          teamSlot: null,
          text: "1-confirmed-unsent.",
          attachments: [makeRegressionImage("neg-refused.png")],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        // Run 3: switch to B1 -> gets 0-failed-after-accept., carries missed image once, stamps receipt
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("neg-err-2"),
          threadId,
          messageId: MessageId.make("msg-neg-err-2"),
          modelSelection: selectionB,
          teamSlot: null,
          text: "2-switch-to-B.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(countSubstr(startedB[0]!.message.text, "0-failed-after-accept."), 1);
        assert.deepEqual(
          startedB[0]!.message.attachments.map((a) => a.name),
          ["neg-refused.png"],
        );
        const projAfterB = yield* orchestrator.getThreadProjection(threadId);
        const receiptAfterB = projAfterB.turnItems.find(
          (i) => i.type === "user_message" && i.messageId === refusedMsgId,
        );
        const bAcceptAttemptId = projAfterB.runs[2]!.activeAttemptId;
        assert.equal(
          receiptAfterB?.type === "user_message"
            ? receiptAfterB.retryAttachmentsAcceptedByAttemptId
            : undefined,
          bAcceptAttemptId,
        );
        // Run 4: return to warm A1 -> 0-failed-after-accept. was accepted on A1 so does NOT repeat;
        // retired image does not re-attach and its attachment receipt stays pinned to B's accepting attempt
        yield* dispatchAndWaitForTerminal(orchestrator, worker, {
          type: "message.dispatch",
          commandId: CommandId.make("neg-err-3"),
          threadId,
          messageId: MessageId.make("msg-neg-err-3"),
          modelSelection: selectionA,
          teamSlot: null,
          text: "3-return-A.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(countSubstr(startedA[2]!.message.text, "0-failed-after-accept."), 0);
        assert.equal(countSubstr(startedA[2]!.message.text, "2-switch-to-B."), 1);
        assert.equal(countSubstr(startedA[2]!.message.text, "3-return-A."), 1);
        assert.deepEqual(startedA[2]!.message.attachments, []);
        const projAfterA = yield* orchestrator.getThreadProjection(threadId);
        const receiptAfterA = projAfterA.turnItems.find(
          (i) => i.type === "user_message" && i.messageId === refusedMsgId,
        );
        assert.equal(
          receiptAfterA?.type === "user_message"
            ? receiptAfterA.retryAttachmentsAcceptedByAttemptId
            : undefined,
          bAcceptAttemptId,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
