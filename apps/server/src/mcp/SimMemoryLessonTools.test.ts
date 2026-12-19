import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SimMemoryRepository from "../persistence/SimMemoryRepository.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SimMemoryService from "../simMemory/SimMemoryService.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as LessonHandlers from "./toolkits/lesson/handlers.ts";
import { LessonToolkit } from "./toolkits/lesson/tools.ts";

const environmentId = EnvironmentId.make("environment:sim-memory-tools");
const threadId = ThreadId.make("thread:sim-memory-tools");
const projectId = ProjectId.make("project:sim-memory-tools");
const otherProjectId = ProjectId.make("project:sim-memory-other");

const invocation = {
  environmentId,
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    subagent: false,
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
} satisfies McpInvocationContext.McpInvocationScope;

const gitless = () =>
  Effect.succeed({
    exitCode: ChildProcessSpawner.ExitCode(128),
    stdout: "",
    stderr: "fatal: not a git repository",
    stdoutTruncated: false,
    stderrTruncated: false,
  });

const makeLayer = (
  workspaceRoot: string,
  otherWorkspaceRoot: string,
  options?: {
    readonly client?: McpInvocationContext.McpInvocationScope["client"];
    readonly additionalWorkspaceRoots?: ReadonlyArray<string>;
    readonly delegatedRole?: string;
  },
) => {
  const parentThreadId = ThreadId.make("thread:sim-memory-parent");
  const shell = {
    ...liveThreadShell(threadId),
    projectId,
    ...(options?.delegatedRole !== undefined
      ? {
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        }
      : {}),
  };
  const row = (id: ProjectId, root: string) => ({ projectId: id, workspaceRoot: root });
  const baseServices = Layer.mergeAll(
    ServerConfig.layerTest(workspaceRoot, { prefix: "ec-sim-lesson-tools-" }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      ...invocation,
      ...(options?.client !== undefined ? { client: options.client } : {}),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (id) =>
        Effect.succeedSome({
          ...row(id, id === projectId ? workspaceRoot : otherWorkspaceRoot),
          title: id,
        } as never),
      list: () =>
        Effect.succeed([
          { ...row(projectId, workspaceRoot), title: projectId },
          { ...row(otherProjectId, otherWorkspaceRoot), title: otherProjectId },
        ] as never),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeedSome({
          id,
          title: id,
          workspaceRoot: id === projectId ? workspaceRoot : otherWorkspaceRoot,
        } as never),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(id === threadId ? shell : null),
      getThreadRecords: (id) => {
        if (id === parentThreadId && options?.delegatedRole !== undefined) {
          const parentShell = { ...liveThreadShell(parentThreadId), projectId };
          return Effect.succeed({
            ...idleThreadProjection(parentShell),
            subagents: [
              {
                id: NodeId.make("task:sim-ro-delegate"),
                childThreadId: threadId,
                assignedRole: options.delegatedRole,
                prompt: `Role: ${options.delegatedRole}`,
                status: "running",
              },
            ],
          } as never);
        }
        return Effect.succeed(idleThreadProjection(id === threadId ? shell : liveThreadShell(id)));
      },
      getProjectThreadRecords: () =>
        Effect.succeed({
          thread: shell,
          subagents: [],
          runs: [
            {
              ordinal: 1,
              workspacePreparation: { type: "root", root: workspaceRoot },
              lessonRootBinding: { projectId, root: workspaceRoot },
            },
          ],
        } as never),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        additionalWorkspaceRoots: [...(options?.additionalWorkspaceRoots ?? [])],
      }),
    }),
    Layer.succeed(VcsProcess.VcsProcess, VcsProcess.VcsProcess.of({ run: gitless })),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const simMemory = SimMemoryService.layer.pipe(
    Layer.provideMerge(SimMemoryRepository.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
    Layer.provideMerge(baseServices),
  );
  const services = Layer.mergeAll(baseServices, simMemory);
  return McpToolAccess.HandlersLayer.layer(LessonHandlers.layer).pipe(Layer.provideMerge(services));
};

type ToolName = keyof typeof LessonToolkit.tools;

const call = (name: ToolName, params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* LessonToolkit;
    const handle = toolkit.handle as unknown as (
      tool: string,
      arguments_: Record<string, unknown>,
    ) => Effect.Effect<Stream.Stream<{ readonly result: unknown }>, never>;
    const parts = yield* handle(name, params).pipe(Stream.unwrap, Stream.runCollect);
    return parts.at(-1)?.result as Record<string, unknown> | undefined;
  });

const callFailure = (name: ToolName, params: Record<string, unknown>) =>
  Effect.exit(call(name, params)).pipe(
    Effect.map((exit) =>
      Exit.isSuccess(exit)
        ? { code: "unexpected-success", value: exit.value }
        : Cause.squash(exit.cause),
    ),
  );

const withWorkspace = <A, E, R>(use: (root: string, otherRoot: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-memory-ws-" }),
      );
      const otherRoot = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-memory-other-" }),
      );
      return yield* use(root, otherRoot).pipe(Effect.provide(makeLayer(root, otherRoot)));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

it.effect("stores bounded SIM metadata and filters reads without changing legacy entries", () =>
  withWorkspace((root) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const legacy = yield* call("ec_lesson_add", {
        root,
        text: "Keep legacy lesson responses unchanged.",
      });
      expect(legacy?.lesson).toMatchObject({ text: "Keep legacy lesson responses unchanged." });
      expect(legacy?.lesson).not.toHaveProperty("simId");
      expect(legacy?.lesson).not.toHaveProperty("revision");

      const added = yield* call("ec_lesson_add", {
        root,
        text: "Run focused tests before editing shared memory.",
        rootCause: "Unverified edits caused a regression.",
        rationale: "A narrow check catches the regression quickly.",
        predicted: "The focused test fails before the fix and passes after it.",
        model: "gpt-5",
        domain: "testing",
        problemGroup: "verification",
        paths: ["apps/server/**/*.ts"],
        roles: ["coder"],
        severity: "high",
      });
      expect(added?.deduplicated).toBe(false);
      expect(added?.lesson).toMatchObject({
        rootCause: "Unverified edits caused a regression.",
        rationale: "A narrow check catches the regression quickly.",
        predicted: "The focused test fails before the fix and passes after it.",
        model: "gpt-5",
        domain: "testing",
        problemGroup: "verification",
        severity: "high",
      });

      const matching = yield* call("ec_lesson_read", {
        root,
        includeAll: true,
        domain: "testing",
        problemGroup: "verification",
        model: "gpt-5",
      });
      expect(matching?.lessons).toHaveLength(1);
      const matchingLessons = matching?.lessons as ReadonlyArray<{ id?: string }> | undefined;
      expect(matchingLessons?.[0]?.id).toBe((added?.lesson as { id: string } | undefined)?.id);
      const mismatched = yield* call("ec_lesson_read", {
        root,
        includeAll: true,
        domain: "ops",
      });
      expect(mismatched?.lessons).toEqual([]);
      const searched = yield* call("ec_lesson_search", {
        root,
        query: "focused tests",
        domain: "testing",
      });
      expect(searched?.lessons).toHaveLength(1);

      expect(yield* fs.exists(path.join(root, ".agents", "lessons.md"))).toBe(false);
    }),
  ),
);

it.effect(
  "revises and observes project memory through the shared service without cross-project access",
  () =>
    withWorkspace((root) =>
      Effect.gen(function* () {
        const added = yield* call("ec_lesson_add", {
          root,
          text: "Verify the narrow regression first.",
          domain: "testing",
          problemGroup: "verification",
        });
        const lesson = added?.lesson as { id: string };
        const revised = yield* call("ec_lesson_revise", {
          root,
          id: lesson.id,
          expectedRevision: 1,
          mode: "update_in_place",
          text: "Run the narrow regression test before and after the fix.",
          rootCause: "The original advice omitted the pre-fix failure check.",
          observed: "The focused test failed before the fix and passed after it.",
          model: "gpt-5",
          domain: "testing",
          problemGroup: "verification",
        });
        const revisedLesson = revised?.lesson as {
          simId?: string;
          revision?: number;
          status?: string;
          rootCause?: string;
        };
        expect(revisedLesson.simId).toMatch(/^(?:sim|legacy):/);
        expect(revisedLesson.revision).toBe(2);
        expect(revisedLesson.status).toBe("revised");
        expect(revisedLesson.rootCause).toBe(
          "The original advice omitted the pre-fix failure check.",
        );

        const observed = yield* call("ec_lesson_record_observation", {
          root,
          id: revisedLesson.simId,
          model: "gpt-5",
          result: "pass",
          summary: "Focused regression verification passed.",
        });
        expect((observed?.lesson as { revision?: number } | undefined)?.revision).toBe(2);

        const stale = yield* callFailure("ec_lesson_revise", {
          root,
          id: revisedLesson.simId,
          expectedRevision: 1,
          mode: "update_in_place",
          text: "Stale mutation must not apply.",
        });
        expect(String((stale as { message?: unknown }).message ?? stale)).toContain("changed");

        const sim = yield* SimMemoryService.SimMemoryService;
        const foreign = yield* sim.create(
          {
            canRead: true,
            canOperate: true,
            canManageGlobal: false,
            projectIds: [otherProjectId],
          },
          {
            requestId: "foreign-create",
            scope: "project",
            projectId: otherProjectId,
            fields: { text: "Foreign project memory stays private." },
          },
        );
        const denied = yield* callFailure("ec_lesson_revise", {
          root,
          id: foreign.id,
          expectedRevision: foreign.revision,
          mode: "update_in_place",
          text: "Cross-project mutation must not apply.",
        });
        expect(
          (denied as { code?: unknown }).code ?? String((denied as { message?: unknown }).message),
        ).toMatch(/capability_denied|unauthorized|invalid_request/);
      }),
    ),
);

it.effect(
  "denies ec_lesson_add, ec_lesson_revise, and ec_lesson_record_observation for read-only MCP clients",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-ro-client-ws-" }),
        );
        const otherRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-ro-client-other-" }),
        );

        const readOnlyLayer = makeLayer(root, otherRoot, {
          client: {
            sessionId: "read-only-session",
            label: "Read-only client",
            access: "read-only",
          },
        });
        yield* Effect.gen(function* () {
          const readResult = yield* call("ec_lesson_read", { root, includeAll: true });
          expect(readResult?.lessons).toEqual([]);

          const searchResult = yield* call("ec_lesson_search", { root, query: "anything" });
          expect(searchResult?.lessons).toEqual([]);

          const addDenied = yield* callFailure("ec_lesson_add", {
            root,
            text: "Read-only client must not add lessons.",
          });
          expect((addDenied as { code?: unknown }).code).toBe("capability_denied");

          const reviseDenied = yield* callFailure("ec_lesson_revise", {
            root,
            id: "00000001",
            expectedRevision: 1,
            mode: "update_in_place",
            text: "Read-only client must not revise lessons.",
          });
          expect((reviseDenied as { code?: unknown }).code).toBe("capability_denied");

          const observeDenied = yield* callFailure("ec_lesson_record_observation", {
            root,
            id: "00000001",
            model: "gpt-5",
            result: "pass",
            summary: "Read-only client must not observe lessons.",
          });
          expect((observeDenied as { code?: unknown }).code).toBe("capability_denied");
        }).pipe(Effect.provide(readOnlyLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  "design",
  "review",
  "planner",
  "inspector",
  "architect",
  "researcher",
  "performance-specialist",
])(
  "denies ec_lesson_add, ec_lesson_revise, and ec_lesson_record_observation for delegated %s threads",
  (delegatedRole) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: `ec-sim-ro-${delegatedRole}-ws-` }),
        );
        const otherRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: `ec-sim-ro-${delegatedRole}-other-` }),
        );

        const delegatedLayer = makeLayer(root, otherRoot, { delegatedRole });
        yield* Effect.gen(function* () {
          const readResult = yield* call("ec_lesson_read", { root, includeAll: true });
          expect(readResult?.lessons).toEqual([]);

          const searchResult = yield* call("ec_lesson_search", { root, query: "anything" });
          expect(searchResult?.lessons).toEqual([]);

          const addDenied = yield* callFailure("ec_lesson_add", {
            root,
            text: `Delegated ${delegatedRole} must not add lessons.`,
          });
          expect((addDenied as { code?: unknown }).code).toBe("capability_denied");

          const reviseDenied = yield* callFailure("ec_lesson_revise", {
            root,
            id: "00000001",
            expectedRevision: 1,
            mode: "update_in_place",
            text: `Delegated ${delegatedRole} must not revise lessons.`,
          });
          expect((reviseDenied as { code?: unknown }).code).toBe("capability_denied");

          const observeDenied = yield* callFailure("ec_lesson_record_observation", {
            root,
            id: "00000001",
            model: "gpt-5",
            result: "fail",
            summary: `Delegated ${delegatedRole} must not observe lessons.`,
          });
          expect((observeDenied as { code?: unknown }).code).toBe("capability_denied");
        }).pipe(Effect.provide(delegatedLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects ec_lesson_revise and ec_lesson_record_observation on additionalWorkspaceRoots without mutating caller.projectId",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-extra-root-ws-" }),
        );
        const otherRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-extra-root-other-" }),
        );
        const extraRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-extra-root-unreg-" }),
        );

        const layer = makeLayer(root, otherRoot, {
          additionalWorkspaceRoots: [extraRoot],
        });
        yield* Effect.gen(function* () {
          const added = yield* call("ec_lesson_add", {
            root,
            text: "Keep project ledger isolated from extra roots.",
            domain: "security",
          });
          const created = added?.lesson as { id: string; text: string };
          expect(created.id).toBeTruthy();

          const reviseRejected = yield* callFailure("ec_lesson_revise", {
            root: extraRoot,
            id: created.id,
            expectedRevision: 1,
            mode: "update_in_place",
            text: "Cross-root revise must fail.",
          });
          expect(reviseRejected).toMatchObject({
            code: "invalid_request",
            message:
              "Lesson writes require the calling project's exact, uniquely registered workspace root.",
          });

          const observeRejected = yield* callFailure("ec_lesson_record_observation", {
            root: extraRoot,
            id: created.id,
            model: "gpt-5",
            result: "fail",
            summary: "Cross-root observation must fail.",
          });
          expect(observeRejected).toMatchObject({
            code: "invalid_request",
            message:
              "Lesson writes require the calling project's exact, uniquely registered workspace root.",
          });

          const sim = yield* SimMemoryService.SimMemoryService;
          const listed = yield* sim.list(
            {
              canRead: true,
              canOperate: true,
              canManageGlobal: false,
              projectIds: [projectId],
            },
            { projectIds: [projectId] },
          );
          expect(listed.records).toHaveLength(1);
          expect(listed.records[0]).toMatchObject({
            lessonId: created.id,
            text: "Keep project ledger isolated from extra roots.",
            revision: 1,
            status: "active",
            modelStats: [],
          });
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "excludes superseded and retired lessons from default reads/searches and ec_lesson_add dedup while allowing explicit status queries",
  () =>
    withWorkspace((root) =>
      Effect.gen(function* () {
        const supersededInitial = yield* call("ec_lesson_add", {
          root,
          text: "Use bounded slices in handlers.",
          domain: "testing",
        });
        const supersededLesson = supersededInitial?.lesson as { id: string };

        const revised = yield* call("ec_lesson_revise", {
          root,
          id: supersededLesson.id,
          expectedRevision: 1,
          mode: "supersede",
          text: "Always use bounded slices with explicit cursors in handlers.",
          domain: "testing",
        });
        const activeReplacement = revised?.lesson as { id: string; status?: string };
        expect(activeReplacement.status).toBe("revised");

        const retiredInitial = yield* call("ec_lesson_add", {
          root,
          text: "Retire stale timeout workaround.",
          domain: "testing",
        });
        const retiredLesson = retiredInitial?.lesson as { id: string };
        const sim = yield* SimMemoryService.SimMemoryService;
        const simCaller: SimMemoryService.SimMemoryCaller = {
          canRead: true,
          canOperate: true,
          canManageGlobal: false,
          projectIds: [projectId],
        };
        const listedBeforeRetire = yield* sim.list(simCaller, { projectIds: [projectId] });
        const retiredRecord = listedBeforeRetire.records.find(
          (item) => item.lessonId === retiredLesson.id,
        );
        expect(retiredRecord).toBeDefined();
        yield* sim.setStatus(simCaller, {
          requestId: "retire-lesson-c",
          id: retiredRecord!.id,
          expectedRevision: retiredRecord!.revision,
          status: "retired",
        });

        const defaultRead = yield* call("ec_lesson_read", { root, includeAll: true });
        const defaultReadIds = ((defaultRead?.lessons ?? []) as Array<{ id: string }>).map(
          (l) => l.id,
        );
        expect(defaultReadIds).toContain(activeReplacement.id);
        expect(defaultReadIds).not.toContain(supersededLesson.id);
        expect(defaultReadIds).not.toContain(retiredLesson.id);

        const defaultSearchSuperseded = yield* call("ec_lesson_search", {
          root,
          query: "Use bounded slices in handlers",
        });
        expect(defaultSearchSuperseded?.lessons).toEqual([]);

        const defaultSearchRetired = yield* call("ec_lesson_search", {
          root,
          query: "Retire stale timeout workaround",
        });
        expect(defaultSearchRetired?.lessons).toEqual([]);

        const explicitSupersededRead = yield* call("ec_lesson_read", {
          root,
          includeAll: true,
          status: "superseded",
        });
        expect(
          ((explicitSupersededRead?.lessons ?? []) as Array<{ id: string }>).map((l) => l.id),
        ).toEqual([supersededLesson.id]);

        const explicitSupersededSearch = yield* call("ec_lesson_search", {
          root,
          query: "Use bounded slices in handlers",
          status: "superseded",
        });
        expect(
          ((explicitSupersededSearch?.lessons ?? []) as Array<{ id: string }>).map((l) => l.id),
        ).toEqual([supersededLesson.id]);

        const explicitRetiredRead = yield* call("ec_lesson_read", {
          root,
          includeAll: true,
          status: "retired",
        });
        expect(
          ((explicitRetiredRead?.lessons ?? []) as Array<{ id: string }>).map((l) => l.id),
        ).toEqual([retiredLesson.id]);

        const explicitRetiredSearch = yield* call("ec_lesson_search", {
          root,
          query: "Retire stale timeout workaround",
          status: "retired",
        });
        expect(
          ((explicitRetiredSearch?.lessons ?? []) as Array<{ id: string }>).map((l) => l.id),
        ).toEqual([retiredLesson.id]);

        const readdedSuperseded = yield* call("ec_lesson_add", {
          root,
          text: "Use bounded slices in handlers.",
        });
        expect(readdedSuperseded?.deduplicated).toBe(false);
        const readdedSupersededLesson = readdedSuperseded?.lesson as {
          id: string;
          occurrences?: number;
        };
        expect(readdedSupersededLesson.id).not.toBe(supersededLesson.id);
        expect(readdedSupersededLesson.occurrences).toBe(1);

        const readdedRetired = yield* call("ec_lesson_add", {
          root,
          text: "Retire stale timeout workaround.",
        });
        expect(readdedRetired?.deduplicated).toBe(false);
        const readdedRetiredLesson = readdedRetired?.lesson as {
          id: string;
          occurrences?: number;
        };
        expect(readdedRetiredLesson.id).not.toBe(retiredLesson.id);
        expect(readdedRetiredLesson.occurrences).toBe(1);

        const supersededAfterReadd = yield* call("ec_lesson_read", {
          root,
          includeAll: true,
          status: "superseded",
        });
        expect(supersededAfterReadd?.lessons).toHaveLength(1);
        expect(supersededAfterReadd?.lessons).toMatchObject([{ id: supersededLesson.id }]);
      }),
    ),
);

it.effect(
  "starts new ec_lesson_add entries as candidate, promotes only through ec_lesson_revise promoteWith, and omits policy metadata from tool responses",
  () =>
    withWorkspace((root) =>
      Effect.gen(function* () {
        const added = yield* call("ec_lesson_add", {
          root,
          text: "Always check revision before promoting a lesson.",
          domain: "coding",
          paths: ["apps/server/src/ws.ts"],
          roles: ["coder"],
        });
        const lesson = added?.lesson as { id: string; text: string };
        expect(added?.lesson).not.toHaveProperty("injectionPolicy");

        const sim = yield* SimMemoryService.SimMemoryService;
        const simCaller: SimMemoryService.SimMemoryCaller = {
          canRead: true,
          canOperate: true,
          canManageGlobal: false,
          projectIds: [projectId],
        };
        const initialList = yield* sim.list(simCaller, { projectIds: [projectId] });
        const initialRecord = initialList.records.find((r) => r.lessonId === lesson.id)!;
        expect(initialRecord.injectionPolicy).toEqual({ status: "candidate" });

        yield* call("ec_lesson_record_observation", {
          root,
          requestId: "mcp-base-fail",
          id: lesson.id,
          model: "gpt-5.4",
          providerInstanceId: "codex",
          result: "fail",
          summary: "[case=promotion-test exit=1] promotion test saw exit code 1",
        });
        yield* TestClock.adjust(Duration.seconds(1));
        yield* call("ec_lesson_record_observation", {
          root,
          requestId: "mcp-probe-pass",
          id: lesson.id,
          model: "gpt-5.4",
          providerInstanceId: "codex",
          result: "pass",
          summary: "[case=promotion-test exit=0] promotion test saw exit code 0 with rule",
        });

        const rejectedEdit = yield* callFailure("ec_lesson_revise", {
          root,
          requestId: "mcp-promote-changed",
          id: lesson.id,
          expectedRevision: 1,
          mode: "update_in_place",
          text: "Changed text should fail promotion.",
          promoteWith: {
            baselineRequestId: "mcp-base-fail",
            probeRequestId: "mcp-probe-pass",
          },
        });
        expect((rejectedEdit as { code?: unknown }).code).toBe("invalid_request");

        const promoted = yield* call("ec_lesson_revise", {
          root,
          requestId: "mcp-promote-ok",
          id: lesson.id,
          expectedRevision: 1,
          mode: "update_in_place",
          text: lesson.text,
          promoteWith: {
            baselineRequestId: "mcp-base-fail",
            probeRequestId: "mcp-probe-pass",
          },
        });
        expect(promoted?.lesson).not.toHaveProperty("injectionPolicy");

        const afterList = yield* sim.list(simCaller, { projectIds: [projectId] });
        const promotedRecord = afterList.records.find((r) => r.lessonId === lesson.id)!;
        expect(promotedRecord.revision).toBe(2);
        expect(promotedRecord.domain).toBe("coding");
        expect(promotedRecord.paths).toEqual(["apps/server/src/ws.ts"]);
        expect(promotedRecord.roles).toEqual(["coder"]);
        expect(promotedRecord.injectionPolicy?.status).toBe("active");
        expect(promotedRecord.injectionPolicy?.verifiedRevision).toBe(2);
        expect(promotedRecord.injectionPolicy?.evidence).toHaveLength(2);
        expect(JSON.stringify(promotedRecord.injectionPolicy)).not.toContain("mcp-base-fail");
        expect(JSON.stringify(promotedRecord.injectionPolicy)).not.toContain("exit code");

        const readResult = yield* call("ec_lesson_read", { root, includeAll: true, force: true });
        expect(JSON.stringify(readResult)).not.toContain("injectionPolicy");
        const searchResult = yield* call("ec_lesson_search", { root, query: "revision before" });
        expect(JSON.stringify(searchResult)).not.toContain("injectionPolicy");

        // Duplicate ec_lesson_add that widens paths on an active lesson demotes it back to candidate.
        yield* call("ec_lesson_add", {
          root,
          text: lesson.text,
          paths: ["apps/server/src/ws.ts", "apps/server/src/http.ts"],
        });
        const demotedList = yield* sim.list(simCaller, { projectIds: [projectId] });
        const demotedRecord = demotedList.records.find((r) => r.lessonId === lesson.id)!;
        expect(demotedRecord.injectionPolicy).toEqual({ status: "candidate" });
      }),
    ),
);
