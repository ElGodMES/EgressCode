import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Tracer from "effect/Tracer";
import { assert, describe, it } from "@effect/vitest";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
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
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorCoreService from "./OrchestratorCoreService.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import {
  makeOrchestratorTelemetry,
  recoverOptionalMcpOperation,
  resolveMaxWaitTimeoutMs,
} from "./OrchestratorOperationRecovery.ts";

const environmentId = EnvironmentId.make("env:core-service-test");
const projectId = ProjectId.make("project:core-service-test");
const threadId = ThreadId.make("thread:core-service-caller");
const providerInstanceId = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");

const scope: McpInvocationScope = {
  environmentId,
  requestNamespace: "session:core-service-test",
  thread: {
    threadId,
    providerSessionId: "session:core-service-test",
    providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const makeProvider = (): ServerProvider => ({
  instanceId: providerInstanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: {},
    },
  ],
  checkedAt: "2026-08-04T12:00:00.000Z",
});

function makeDependencies() {
  const callerShell = {
    ...liveThreadShell(threadId),
    projectId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  };
  const callerProjection = {
    ...idleThreadProjection(callerShell),
    runs: [
      {
        id: RunId.make("run:core-active"),
        ordinal: 1,
        status: "running" as const,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        providerInstanceId,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        activeAttemptId: null,
        rootNodeId: null,
        queuedAfterRunId: null,
        createdAt: now,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    ],
  };

  return Layer.mergeAll(
    NodeCrypto.layer,
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(id === threadId ? callerShell : null),
      getThreadRecords: () => Effect.succeed(callerProjection as never),
      listProjectThreads: () => Effect.succeed([callerProjection.thread]),
      getShellSnapshot: () => Effect.succeed({ threads: [callerShell] } as never),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([makeProvider()]),
    }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([providerInstanceId]),
    }),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      list: () => Effect.succeed({ tasks: [], runs: [] }),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id: projectId,
                title: "Core Test Project",
                workspaceRoot: "/tmp/core-test",
                defaultModelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
                scripts: [],
                createdAt: now,
                updatedAt: now,
              } as never)
            : Option.none(),
        ),
    }),
    Layer.mock(SecretRequests.SecretRequests)({}),
    ServerSettings.layerTest({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  );
}

describe("OrchestratorCoreService", () => {
  it.effect(
    "shares one live construction across typed domain services and the thin OrchestratorMcpService adapter",
    () =>
      Effect.gen(function* () {
        const sharedLayer = Layer.merge(
          OrchestratorCoreService.layer,
          OrchestratorMcpService.layerFromCore.pipe(Layer.provide(OrchestratorCoreService.layer)),
        ).pipe(Layer.provide(makeDependencies()));

        yield* Effect.gen(function* () {
          const core = yield* OrchestratorCoreService.OrchestratorCoreService;
          const legacy = yield* OrchestratorMcpService.OrchestratorMcpService;

          assert.strictEqual(legacy.capabilities, core.capabilities);
          assert.strictEqual(legacy.scheduleTask, core.scheduling.scheduleTask);
          assert.strictEqual(legacy.listThreads, core.threads.listThreads);
          assert.strictEqual(legacy.taskStatus, core.tasks.taskStatus);
          assert.strictEqual(legacy.delegateTask, core.delegation.delegateTask);

          const runId = RunId.make("run:shared-state");
          core.routing.recordRunSelection(runId, {
            instanceId: providerInstanceId,
            model: "gpt-5.4",
          });
          assert.deepEqual(core.routing.getRecentRunSelection(runId), {
            instanceId: providerInstanceId,
            model: "gpt-5.4",
          });

          const [coreCaps, legacyCaps] = yield* Effect.all([
            core.capabilities(scope, {}),
            legacy.capabilities(scope, {}),
          ]);
          assert.deepEqual(legacyCaps, coreCaps);

          const [coreThreads, legacyThreads] = yield* Effect.all([
            core.threads.listThreads(scope, {}),
            legacy.listThreads(scope, {}),
          ]);
          assert.deepEqual(legacyThreads, coreThreads);
          assert.lengthOf(coreThreads.threads, 1);
        }).pipe(Effect.provide(sharedLayer));
      }),
  );

  it.effect(
    "preserves fiber interrupts through recovery and records safe telemetry without leaking raw error text",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const recoveredFiber = yield* Effect.forkChild(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            recoverOptionalMcpOperation({
              operation: "core.interrupt_test",
              category: "thread_read",
              remediation: "Retry after interruption.",
            }),
          ),
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(recoveredFiber);
        const exit = yield* Fiber.await(recoveredFiber);
        assert.isTrue(Exit.isFailure(exit));

        const capturedAttributes: Record<string, unknown> = {};
        const recordingTracer = Tracer.make({
          span: (options) => {
            const attributes = new Map<string, unknown>();
            const inner: Tracer.Span = {
              _tag: "Span",
              name: options.name,
              spanId: "span-1",
              traceId: "trace-1",
              parent: options.parent,
              annotations: options.annotations,
              links: options.links,
              kind: options.kind,
              status: { _tag: "Started", startTime: options.startTime },
              attributes,
              sampled: options.sampled,
              end: () => {},
              attribute: (key, value) => {
                capturedAttributes[key] = value;
                attributes.set(key, value);
              },
              event: () => {},
              addLinks: () => {},
            };
            return inner;
          },
        });

        const telemetry = yield* makeOrchestratorTelemetry;
        const secretErrorMessage = "Bearer sk-super-secret-token-99999 failed against /private/key";
        const failed = yield* telemetry
          .observeRpcOperation(
            "ec_thread_read",
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "capability_denied",
                message: secretErrorMessage,
              }),
            ),
          )
          .pipe(
            Effect.withSpan("test.rpc"),
            Effect.provideService(Tracer.Tracer, recordingTracer),
            Effect.flip,
          );

        assert.equal(failed.code, "capability_denied");
        assert.equal(capturedAttributes["ec.rpc.operation"], "ec_thread_read");
        assert.equal(capturedAttributes["ec.rpc.status"], "error");
        assert.equal(capturedAttributes["ec.rpc.error_code"], "capability_denied");
        assert.isNumber(capturedAttributes["ec.rpc.duration_ms"]);
        const serializedAttrs = JSON.stringify(capturedAttributes);
        assert.notInclude(serializedAttrs, "sk-super-secret-token");
        assert.notInclude(serializedAttrs, "/private/key");

        // Arbitrary untrusted error tags/names containing JSON credentials or paths are never echoed.
        const untrustedTagError = {
          _tag: '{"api_key":"sk-untrusted-tag-secret"} /Users/alice/.env',
          name: "SecretName C:\\Users\\bob\\.ssh\\id_rsa",
          message: '{"password":"json-password-999"} at /Users/alice/.ssh/id_rsa',
        };
        yield* telemetry
          .observeRpcOperation("ec_thread_read", Effect.fail(untrustedTagError))
          .pipe(
            Effect.withSpan("test.rpc.untrusted"),
            Effect.provideService(Tracer.Tracer, recordingTracer),
            Effect.flip,
          );
        assert.equal(capturedAttributes["ec.rpc.error_code"], "UnknownError");
        const untrustedAttrs = JSON.stringify(capturedAttributes);
        assert.notInclude(untrustedAttrs, "sk-untrusted-tag-secret");
        assert.notInclude(untrustedAttrs, "json-password-999");
        assert.notInclude(untrustedAttrs, "/Users/alice");
        assert.notInclude(untrustedAttrs, "C:\\Users\\bob");
      }),
  );

  it.effect(
    "preserves pure and mixed interrupt causes through project/workspace resolution before context loading",
    () =>
      Effect.gen(function* () {
        type ResolutionBehavior =
          | "ok"
          | "missing"
          | "unexpected_error"
          | "pure_interrupt"
          | "mixed_fail_interrupt";

        const projectBehavior = yield* Ref.make<ResolutionBehavior>("ok");
        const runsBehavior = yield* Ref.make<ResolutionBehavior>("ok");
        const parentShellBehavior = yield* Ref.make<ResolutionBehavior>("ok");

        const parentThreadId = ThreadId.make("thread:core-context-parent");
        const childWithWorktree = {
          ...liveThreadShell(threadId),
          projectId,
          worktreePath: "/tmp/core-worktree",
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        };
        const childWithoutWorktree = {
          ...liveThreadShell(threadId),
          projectId,
          worktreePath: null,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        };
        const parentShell = {
          ...liveThreadShell(parentThreadId),
          projectId,
          worktreePath: null,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        };

        const runBehavior = <A, E>(
          behavior: ResolutionBehavior,
          okValue: A,
          missingValue: A,
          makeError: () => E,
        ): Effect.Effect<A, E> => {
          switch (behavior) {
            case "ok":
              return Effect.succeed(okValue);
            case "missing":
              return Effect.succeed(missingValue);
            case "unexpected_error":
              return Effect.fail(makeError());
            case "pure_interrupt":
              return Effect.failCause(Cause.interrupt());
            case "mixed_fail_interrupt":
              return Effect.failCause(Cause.combine(Cause.fail(makeError()), Cause.interrupt()));
          }
        };

        const capturedSpans: Array<{
          readonly name: string;
          readonly attributes: Record<string, unknown>;
        }> = [];
        const recordingTracer = Tracer.make({
          span: (options) => {
            const attributes = new Map<string, unknown>();
            const recorded: Record<string, unknown> = {};
            capturedSpans.push({ name: options.name, attributes: recorded });
            const inner: Tracer.Span = {
              _tag: "Span",
              name: options.name,
              spanId: `span-${capturedSpans.length}`,
              traceId: "trace-context-resolution",
              parent: options.parent,
              annotations: options.annotations,
              links: options.links,
              kind: options.kind,
              status: { _tag: "Started", startTime: options.startTime },
              attributes,
              sampled: options.sampled,
              end: () => {},
              attribute: (key, value) => {
                recorded[key] = value;
                attributes.set(key, value);
              },
              event: () => {},
              addLinks: () => {},
            };
            return inner;
          },
        });

        const secretLeakCause = "Bearer sk-context-secret-42 at /private/project/secret.env";
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) =>
              Ref.get(parentShellBehavior).pipe(
                Effect.flatMap((behavior) =>
                  id === parentThreadId
                    ? runBehavior(
                        behavior,
                        parentShell,
                        null,
                        () =>
                          new Orchestrator.OrchestratorProjectionError({
                            threadId: parentThreadId,
                            cause: secretLeakCause,
                          }),
                      )
                    : Effect.succeed(null),
                ),
              ),
            getProjectThreadRecords: (input) =>
              Ref.get(runsBehavior).pipe(
                Effect.flatMap((behavior) =>
                  runBehavior(
                    behavior,
                    { thread: childWithoutWorktree, runs: [] } as never,
                    null as never,
                    () =>
                      new ThreadManagementService.ThreadManagementProjectionLoadError({
                        projectId: input.projectId,
                        threadId: input.threadId,
                        cause: secretLeakCause,
                      }),
                  ),
                ),
              ),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([makeProvider()]),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([providerInstanceId]),
          }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () => Effect.succeed({ tasks: [], runs: [] }),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Ref.get(projectBehavior).pipe(
                Effect.flatMap((behavior) =>
                  runBehavior(
                    behavior,
                    Option.some({
                      id: projectId,
                      title: "Core Test Project",
                      workspaceRoot: "/tmp/core-test",
                      defaultModelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
                      scripts: [],
                      createdAt: now,
                      updatedAt: now,
                    } as never),
                    Option.none(),
                    () =>
                      new ProjectService.ProjectOperationError({
                        operation: "read-project",
                        projectId,
                        cause: secretLeakCause,
                      }),
                  ),
                ),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          ServerSettings.layerTest({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        );

        const coreLayer = OrchestratorCoreService.layer.pipe(Layer.provide(dependencies));

        yield* Effect.gen(function* () {
          const core = yield* OrchestratorCoreService.OrchestratorCoreService;

          const assertInterruptPreserved = <A>(
            exit: Exit.Exit<A, unknown>,
            expectMixedFail: boolean,
          ) => {
            assert.isTrue(Exit.isFailure(exit));
            if (Exit.isFailure(exit)) {
              assert.isTrue(Cause.hasInterrupts(exit.cause));
              if (expectMixedFail) {
                assert.isTrue(Cause.hasFails(exit.cause));
              } else {
                assert.isTrue(Cause.hasInterruptsOnly(exit.cause));
              }
            }
          };

          // 1. projects.getById (resolveDelegatedTaskTarget) before context loading
          yield* Ref.set(projectBehavior, "mixed_fail_interrupt");
          assertInterruptPreserved(
            yield* Effect.exit(
              core.context.loadChildRootContext(childWithoutWorktree, "Inspect project"),
            ),
            true,
          );
          yield* Ref.set(projectBehavior, "pure_interrupt");
          assertInterruptPreserved(
            yield* Effect.exit(
              core.context.loadChildRootContext(childWithoutWorktree, "Inspect project"),
            ),
            false,
          );

          // Unexpected project error falls back cleanly without leaking raw message/paths
          yield* Ref.set(projectBehavior, "unexpected_error");
          const degradedProjectTarget = yield* core.context
            .resolveDelegatedTaskTarget(childWithoutWorktree, "Inspect project", {
              allowHomeFallback: true,
            })
            .pipe(Effect.withSpan("test.degraded_project_lookup"));
          assert.isUndefined(degradedProjectTarget.root);

          // Missing project still preserves ordinary missing-context fallback
          yield* Ref.set(projectBehavior, "missing");
          const missingProjectTarget = yield* core.context.resolveDelegatedTaskTarget(
            childWithoutWorktree,
            "Inspect project",
            { allowHomeFallback: false },
          );
          assert.isUndefined(missingProjectTarget.root);

          // 2. worktree runs lookup (resolveThreadBoundWorkspaceRoot, depth 0 with worktreePath)
          yield* Ref.set(projectBehavior, "ok");
          yield* Ref.set(runsBehavior, "mixed_fail_interrupt");
          assertInterruptPreserved(
            yield* Effect.exit(
              core.context.loadChildRootContext(childWithWorktree, "Inspect worktree"),
            ),
            true,
          );
          yield* Ref.set(runsBehavior, "pure_interrupt");
          assertInterruptPreserved(
            yield* Effect.exit(
              core.context.loadChildRootContext(childWithWorktree, "Inspect worktree"),
            ),
            false,
          );
          yield* Ref.set(runsBehavior, "unexpected_error");
          const fallbackWorktreeBound = yield* core.context
            .resolveThreadBoundWorkspaceRoot(childWithWorktree)
            .pipe(Effect.withSpan("test.degraded_worktree_runs"));
          assert.deepEqual(fallbackWorktreeBound, {
            root: "/tmp/core-worktree",
            lessonRootBinding: undefined,
          });

          // 3. non-worktree runs lookup (resolveThreadBoundWorkspaceRoot)
          yield* Ref.set(runsBehavior, "mixed_fail_interrupt");
          assertInterruptPreserved(
            yield* Effect.exit(
              core.context.loadChildRootContext(childWithoutWorktree, "Inspect runs"),
            ),
            true,
          );
          yield* Ref.set(runsBehavior, "pure_interrupt");
          assertInterruptPreserved(
            yield* Effect.exit(
              core.context.loadChildRootContext(childWithoutWorktree, "Inspect runs"),
            ),
            false,
          );

          // 4. parent shell lineage lookup (resolveThreadBoundWorkspaceRoot)
          yield* Ref.set(runsBehavior, "ok");
          yield* Ref.set(parentShellBehavior, "mixed_fail_interrupt");
          assertInterruptPreserved(
            yield* Effect.exit(
              core.context.loadChildRootContext(childWithoutWorktree, "Inspect parent lineage"),
            ),
            true,
          );
          yield* Ref.set(parentShellBehavior, "pure_interrupt");
          assertInterruptPreserved(
            yield* Effect.exit(
              core.context.loadChildRootContext(childWithoutWorktree, "Inspect parent lineage"),
            ),
            false,
          );
          yield* Ref.set(parentShellBehavior, "unexpected_error");
          const fallbackLineageBound = yield* core.context
            .resolveThreadBoundWorkspaceRoot(childWithoutWorktree)
            .pipe(Effect.withSpan("test.degraded_parent_shell"));
          assert.isUndefined(fallbackLineageBound);

          // Verify allowlisted safe telemetry was recorded with zero secret/path leakage
          const serializedSpans = JSON.stringify(capturedSpans);
          assert.include(serializedSpans, "resolve_delegated_task_target.read_project");
          assert.include(serializedSpans, "resolve_thread_bound_workspace_root.read_worktree_runs");
          assert.include(serializedSpans, "resolve_thread_bound_workspace_root.read_parent_shell");
          assert.include(serializedSpans, "degraded_error");
          assert.notInclude(serializedSpans, "sk-context-secret-42");
          assert.notInclude(serializedSpans, "/private/project/secret.env");
        }).pipe(Effect.provide(coreLayer), Effect.provideService(Tracer.Tracer, recordingTracer));
      }),
  );

  it.effect.each([
    { label: "unset", value: undefined, expected: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS },
    { label: "blank", value: "   ", expected: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS },
    { label: "non-numeric", value: "abc", expected: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS },
    { label: "below floor 50", value: "50", expected: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS },
    { label: "below floor 500", value: "500", expected: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS },
    { label: "below floor 999", value: "999", expected: ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS },
    { label: "exact floor 1000", value: "1000", expected: 1_000 },
    { label: "custom ceiling 90000", value: "90000", expected: 90_000 },
  ])("resolveMaxWaitTimeoutMs enforces the 1000ms floor ($label)", (scenario) =>
    Effect.sync(() => {
      const env =
        scenario.value === undefined ? {} : { ECCODE_MCP_MAX_WAIT_TIMEOUT_MS: scenario.value };
      assert.equal(resolveMaxWaitTimeoutMs(env), scenario.expected);
    }),
  );
});
