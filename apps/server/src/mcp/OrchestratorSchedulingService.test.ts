import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  type ServerProvider,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { assert, describe, it } from "@effect/vitest";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorRoutingService from "./OrchestratorRoutingService.ts";
import * as OrchestratorSchedulingService from "./OrchestratorSchedulingService.ts";

const environmentId = EnvironmentId.make("env:scheduling-test");
const projectId = ProjectId.make("project:scheduling-test");
const otherProjectId = ProjectId.make("project:scheduling-other");
const threadId = ThreadId.make("thread:scheduling-caller");
const providerInstanceId = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");
const nowIso = "2026-08-04T12:00:00.000Z";

const callerScope: McpInvocationScope = {
  environmentId,
  requestNamespace: "session:scheduling-test",
  thread: {
    threadId,
    providerSessionId: "session:scheduling-test",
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
  checkedAt: nowIso,
});

function makeHarness(options?: { readonly callerActive?: boolean }) {
  const stored = new Map<ScheduledTaskId, ScheduledTask>();
  let nextId = 1;

  const callerShell = {
    ...liveThreadShell(threadId, {
      runtimeMode: "full-access",
      interactionMode: "default",
      activeRunId: options?.callerActive === false ? null : RunId.make("run:sched-active"),
    }),
    projectId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  };
  const callerProjection = {
    ...idleThreadProjection(callerShell),
    runs:
      options?.callerActive === false
        ? []
        : [
            {
              id: RunId.make("run:sched-active"),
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

  const upsertTask = (input: ScheduledTaskUpsertInput): ScheduledTask => {
    const id = input.id ?? ScheduledTaskId.make(`sched:${nextId++}`);
    const task: ScheduledTask = {
      id,
      title: input.title,
      prompt: input.prompt,
      enabled: input.enabled,
      schedule: input.schedule as ScheduledTask["schedule"],
      projectId: input.projectId,
      threadId: input.threadId ?? null,
      threadMode: input.threadMode,
      workspaceStrategy: input.workspaceStrategy,
      modelSelection: input.modelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      createdBy: input.createdBy ?? "agent",
      creationSource: input.creationSource ?? "mcp",
      nextRunAt: "2026-08-05T12:00:00.000Z",
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    stored.set(id, task);
    return task;
  };

  const deps = Layer.mergeAll(
    NodeCrypto.layer,
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(id === threadId ? callerShell : null),
      getThreadRecords: () => Effect.succeed(callerProjection as never),
    }),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      list: () => Effect.succeed({ tasks: [...stored.values()], runs: [] }),
      upsert: (input) => Effect.succeed({ task: upsertTask(input) }),
      delete: ({ id }) => {
        const existed = stored.delete(id);
        return Effect.succeed({ id, deleted: existed });
      },
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId || id === otherProjectId
            ? Option.some({
                id,
                title: `Project ${id}`,
                workspaceRoot: "/tmp/scheduling-project",
                defaultModelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
                scripts: [],
                createdAt: now,
                updatedAt: now,
              } as never)
            : Option.none(),
        ),
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      execute: () => Effect.succeed({ code: 0, stdout: "", stderr: "" } as never),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([makeProvider()]),
    }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([providerInstanceId]),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        defaultModelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
      } as never),
    }),
  );

  const layer = OrchestratorSchedulingService.layer.pipe(
    Layer.provide(OrchestratorRoutingService.layer),
    Layer.provide(deps),
  );

  return { layer, stored };
}

describe("OrchestratorSchedulingService", () => {
  it.effect("schedules, lists, updates, and deletes tasks through the vertical slice", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const scheduling = yield* OrchestratorSchedulingService.OrchestratorSchedulingService;

        const created = yield* scheduling.scheduleTask(callerScope, {
          prompt: "Check nightly build health\nand summarize failures",
          schedule: { type: "interval", everyMs: 3_600_000 },
          clientRequestId: "req-sched-1",
        });
        assert.equal(created.title, "Check nightly build health");
        assert.equal(created.boundThreadId, threadId);
        assert.equal(created.projectId, projectId);
        assert.equal(created.enabled, true);

        const listed = yield* scheduling.listScheduledTasks(callerScope, {});
        assert.lengthOf(listed.tasks, 1);
        assert.equal(listed.tasks[0]?.scheduledTaskId, created.scheduledTaskId);

        const updated = yield* scheduling.updateScheduledTask(callerScope, {
          scheduledTaskId: created.scheduledTaskId,
          title: "Nightly health check",
          enabled: false,
        });
        assert.equal(updated.title, "Nightly health check");
        assert.equal(updated.enabled, false);

        const deleted = yield* scheduling.deleteScheduledTask(callerScope, {
          scheduledTaskId: created.scheduledTaskId,
        });
        assert.equal(deleted.deleted, true);

        const afterDelete = yield* scheduling.listScheduledTasks(callerScope, {});
        assert.lengthOf(afterDelete.tasks, 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("fails with task_not_found when updating or deleting an unknown scheduled task", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const missingId = ScheduledTaskId.make("sched:missing");
      const error = yield* OrchestratorSchedulingService.OrchestratorSchedulingService.pipe(
        Effect.flatMap((scheduling) =>
          scheduling.deleteScheduledTask(callerScope, { scheduledTaskId: missingId }),
        ),
        Effect.flip,
        Effect.provide(harness.layer),
      );
      assert.equal(error.code, "task_not_found");
    }),
  );

  it.effect("denies cross-project scheduling when the calling thread run is no longer active", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ callerActive: false });
      const error = yield* OrchestratorSchedulingService.OrchestratorSchedulingService.pipe(
        Effect.flatMap((scheduling) =>
          scheduling.scheduleTask(callerScope, {
            projectId: otherProjectId,
            prompt: "Run cross-project maintenance",
            schedule: { type: "interval", everyMs: 3_600_000 },
          }),
        ),
        Effect.flip,
        Effect.provide(harness.layer),
      );
      assert.equal(error.code, "parent_not_active");
    }),
  );
});
