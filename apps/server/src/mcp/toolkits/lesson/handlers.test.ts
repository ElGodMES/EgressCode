import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2Run,
  ProviderThreadId,
  RunId,
  type ServerSettings as ServerSettingsModel,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@egresscode/contracts";
import type { Project } from "@egresscode/contracts";
import { AiError } from "effect/ai";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../../../config.ts";
import * as Repository from "../../../persistence/SimMemoryRepository.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as Sim from "../../../simMemory/SimMemoryService.ts";
import { createDelegatedRootContextLoader } from "../../delegatedRootContext.ts";
import { resolveRegisteredProjectLessonPath } from "../../projectLessonStorage.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  mutateTeamChecklist,
  readTeamChecklist,
  recordChecklistVerificationAttempt,
  recordTeamDelegatedTaskContext,
  teamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { computeProjectLessonContentHash } from "../../projectLessonOverlay.ts";
import { WorkspaceRunState } from "../../WorkspaceRunState.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import {
  LessonMutationGate,
  LessonMutationQueue,
  lessonIdForText,
  normalizeLessonText,
  parseLessonsDocument,
  type LessonEntry,
} from "./handlers.ts";
import * as LessonHandlers from "./handlers.ts";
import {
  LessonToolkit,
  MAX_READ_LIMIT,
  MAX_READ_MAX_BYTES,
  MAX_SEARCH_HITS,
  MIN_READ_MAX_BYTES,
} from "./tools.ts";

const environmentId = EnvironmentId.make("environment:lesson");
const parentThreadId = ThreadId.make("thread:lesson-parent");
const childThreadId = ThreadId.make("thread:lesson-child");
const projectId = ProjectId.make("project:lesson");
const PINNED_TIME = Date.UTC(2026, 10, 18, 18, 0, 0);
const PINNED_UTC = DateTime.makeUnsafe(PINNED_TIME);
const PINNED_ISO = DateTime.formatIso(PINNED_UTC);

const makeRegistration = (id: ProjectId, workspaceRoot: string): ProjectStore.ProjectRow => ({
  projectId: id,
  workspaceRoot,
  title: "Test Project",
  hasCustomTitle: false,
  autoPull: false,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  pinnedAt: null,
  archivedAt: null,
  deletedAt: null,
  createdAt: PINNED_ISO,
  updatedAt: PINNED_ISO,
});

it.effect.each([
  {
    label: "allows a single forward-slash registration",
    registered: "//server/share/project",
    others: [],
    selected: "\\\\server\\share\\project",
    allowed: true,
  },
  {
    label: "denies duplicate registrations written with different separators",
    registered: "\\\\server\\share\\project",
    others: ["//server/share/project"],
    selected: "\\\\server\\share\\project",
    allowed: false,
  },
  {
    label: "denies duplicate registrations in reversed order",
    registered: "//server/share/project",
    others: ["\\\\server\\share\\project"],
    selected: "\\\\server\\share\\project",
    allowed: false,
  },
  {
    label: "denies duplicate registrations with mixed case and dot segments",
    registered: "\\\\server\\share\\project",
    others: ["//SERVER/share/other\\..\\Project\\"],
    selected: "\\\\server\\share\\project",
    allowed: false,
  },
  {
    label: "allows an exact registration beside a sibling",
    registered: "//server/share\\project",
    others: ["\\\\SERVER\\share\\project-sibling"],
    selected: "\\\\server\\share\\project",
    allowed: true,
  },
  {
    label: "requires exact lexical selection even with a matching comparison key",
    registered: "//server/share/project",
    others: [],
    selected: "\\\\server\\share\\Project",
    allowed: false,
  },
])("Windows UNC lesson overlay $label", ({ registered, others, selected, allowed }) =>
  Effect.gen(function* () {
    const overlay = yield* resolveRegisteredProjectLessonPath(selected, "C:\\state", projectId);
    if (allowed) {
      expect(overlay).toMatch(
        /^C:\\state\\project-lessons\\registered-v1\\[a-f0-9]{64}\\lessons\.md$/,
      );
    } else {
      expect(overlay).toBeUndefined();
    }
  }).pipe(
    Effect.provide(
      Layer.merge(
        NodePath.layerWin32,
        Layer.mock(ProjectStore.ProjectStoreV2)({
          list: () =>
            Effect.succeed([
              makeRegistration(projectId, registered),
              ...others.map((root, index) =>
                makeRegistration(ProjectId.make(`project:${index}`), root),
              ),
            ]),
        }),
      ),
    ),
  ),
);

it.effect.each([
  { registered: "/project", other: "/project/." },
  { registered: "/project/.", other: "/project" },
])(
  "POSIX lesson overlay rejects ambiguous registrations for $registered",
  ({ registered, other }) =>
    Effect.gen(function* () {
      const owner = makeRegistration(projectId, registered);
      const duplicate = makeRegistration(ProjectId.make("project:duplicate"), other);
      for (const rows of [
        [owner, duplicate],
        [duplicate, owner],
      ]) {
        const overlay = yield* resolveRegisteredProjectLessonPath(
          registered,
          "/state",
          projectId,
        ).pipe(
          Effect.provide(
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed(rows) }),
          ),
        );
        expect(overlay).toBeUndefined();
      }
    }).pipe(Effect.provide(NodePath.layerPosix)),
);

it.effect("POSIX lesson overlay requires the exact spelling of a unique registration", () =>
  Effect.gen(function* () {
    const overlay = yield* resolveRegisteredProjectLessonPath("/project/.", "/state", projectId);
    expect(overlay).toMatch(/^\/state\/project-lessons\/registered-v1\/[a-f0-9]{64}\/lessons\.md$/);
    const alias = yield* resolveRegisteredProjectLessonPath("/project", "/state", projectId);
    expect(alias).toBeUndefined();
  }).pipe(
    Effect.provide(
      Layer.merge(
        NodePath.layerPosix,
        Layer.mock(ProjectStore.ProjectStoreV2)({
          list: () => Effect.succeed([makeRegistration(projectId, "/project/.")]),
        }),
      ),
    ),
  ),
);

const overlayPath = Effect.fn("test.overlayPath")(function* (root: string) {
  const config = yield* ServerConfig.ServerConfig;
  const target = yield* resolveRegisteredProjectLessonPath(root, config.stateDir, projectId);
  if (target === undefined) throw new Error("Expected a registered lesson overlay");
  return target;
});

const notGit = (
  _input: VcsProcess.VcsProcessInput,
): Effect.Effect<VcsProcess.VcsProcessOutput, never> =>
  Effect.succeed({
    exitCode: ChildProcessSpawner.ExitCode(128),
    stdout: "",
    stderr: "fatal: not a git repository",
    stdoutTruncated: false,
    stderrTruncated: false,
  });

const makeInvocationScope = (
  callerId: ThreadId | undefined,
  subagent = false,
  providerInstanceId = ProviderInstanceId.make("codex"),
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: callerId ? `provider:${callerId}` : "anonymous",
  thread:
    callerId === undefined
      ? undefined
      : {
          threadId: callerId,
          providerSessionId: `provider:${callerId}`,
          providerInstanceId,
          subagent,
        },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

const makeLayer = (input: {
  readonly callerId?: ThreadId;
  readonly subagent?: boolean;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly workspaceRoot: string;
  readonly shells?: Readonly<Record<string, OrchestrationV2ThreadShell>>;
  readonly serverSettings?: ServerSettingsModel;
  readonly projects?: Readonly<Record<string, Project>>;
  readonly listRegistrations?: ProjectStore.ProjectStoreV2["Service"]["list"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly mutationGate?: Effect.Effect<void>;
  readonly mutationQueue?: Effect.Effect<void>;
  readonly onGetThreadShell?: (id: ThreadId) => void;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly runs?: () => ReadonlyArray<OrchestrationV2Run>;
  readonly configLayer?: Layer.Layer<ServerConfig.ServerConfig, PlatformError.PlatformError>;
}) => {
  const shells = input.shells ?? {
    [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
    [childThreadId]: {
      ...liveThreadShell(childThreadId),
      projectId,
      lineage: {
        rootThreadId: parentThreadId,
        parentThreadId,
        relationshipToParent: "subagent",
      },
    },
  };
  const defaultSubagents: ReadonlyArray<OrchestrationV2Subagent> = Object.values(shells).flatMap(
    (shell, index) =>
      shell.lineage.relationshipToParent === "subagent" && shell.lineage.parentThreadId !== null
        ? [
            {
              id: `subagent:${shell.id}:${index}` as OrchestrationV2Subagent["id"],
              threadId: shell.lineage.parentThreadId,
              runId: null,
              parentNodeId:
                `node:${shell.lineage.parentThreadId}` as OrchestrationV2Subagent["parentNodeId"],
              origin: "app_owned",
              createdBy: "agent",
              driver: "codex" as OrchestrationV2Subagent["driver"],
              providerInstanceId: shell.providerInstanceId,
              providerThreadId: null,
              childThreadId: shell.id,
              nativeTaskRef: null,
              prompt: "Act as the implementation sub-agent for this task.\nImplement.",
              title: null,
              model: null,
              status: "running",
              result: null,
              startedAt: null,
              completedAt: null,
              updatedAt: shell.updatedAt,
            },
          ]
        : [],
  );
  const subagentRecords = input.subagents ?? defaultSubagents;
  const configLayer =
    input.configLayer ??
    ServerConfig.layerTest(input.workspaceRoot, { prefix: "ec-lesson-state-" }).pipe(
      Layer.provide(NodeServices.layer),
    );
  const baseServices = Layer.mergeAll(
    NodeServices.layer,
    configLayer,
    Layer.mock(ProjectStore.ProjectStoreV2)({
      list:
        input.listRegistrations ??
        (() => Effect.succeed([makeRegistration(projectId, input.workspaceRoot)])),
      get: (id) => {
        const list = input.listRegistrations
          ? input.listRegistrations()
          : Effect.succeed([makeRegistration(projectId, input.workspaceRoot)]);
        return Effect.map(list, (rows) =>
          Option.fromUndefinedOr(rows.find((row) => row.projectId === id)),
        );
      },
    }),
    Layer.succeed(VcsProcess.VcsProcess, VcsProcess.VcsProcess.of({ run: notGit })),
    Layer.succeed(
      McpInvocationContext.McpInvocationContext,
      makeInvocationScope(input.callerId, input.subagent ?? false, input.providerInstanceId),
    ),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: ((id: ThreadId) => {
        input.onGetThreadShell?.(id);
        return Effect.succeed(shells[id] ?? null);
      }) as never,
      getThreadRecords: (id, _fields, filter) =>
        Effect.succeed({
          ...idleThreadProjection(shells[id] ?? liveThreadShell(id)),
          runs: input.runs?.() ?? [],
          messages: input.messages?.filter((message) => message.threadId === id) ?? [],
          subagents: subagentRecords.filter(
            (task) =>
              task.threadId === id &&
              task.childThreadId !== null &&
              (filter?.subagentChildThreadIds === undefined ||
                filter.subagentChildThreadIds.includes(task.childThreadId)),
          ),
        }),
      getProjectThreadRecords: (recordInput) =>
        Effect.succeed({
          thread: shells[recordInput.threadId] ?? null,
          runs: [
            {
              ordinal: 1,
              workspacePreparation: { type: "root", root: input.workspaceRoot },
              lessonRootBinding: { projectId, root: input.workspaceRoot },
            },
          ],
          messages: [],
          turnItems: [],
          providerSessions: [],
          providerThreads: [],
          providerTurns: [],
          checkpoints: [],
          pendingRequests: [],
          subagents: subagentRecords.filter((task) => task.threadId === recordInput.threadId),
          transfers: [],
        } as never),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) => {
        const record = input.projects?.[id];
        if (record !== undefined) return Effect.succeedSome(record);
        return Effect.succeedSome({
          id: projectId,
          title: "Test Project",
          workspaceRoot: input.workspaceRoot,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          faviconPath: null,
          autoPull: false,
          projectIcon: null,
          pinnedAt: null,
          archivedAt: null,
          hasCustomTitle: false,
        });
      },
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed(
        input.serverSettings ?? {
          ...DEFAULT_SERVER_SETTINGS,
          additionalWorkspaceRoots: [],
        },
      ),
    }),
    ...(input.mutationGate === undefined
      ? []
      : [Layer.succeed(LessonMutationGate, input.mutationGate)]),
    ...(input.mutationQueue === undefined
      ? []
      : [Layer.succeed(LessonMutationQueue, input.mutationQueue)]),
  );
  const effectiveServices =
    input.fileSystem === undefined
      ? baseServices
      : Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, input.fileSystem), baseServices);

  return McpToolAccess.HandlersLayer.layer(LessonHandlers.layer).pipe(
    Layer.provideMerge(effectiveServices),
  );
};

type ToolName = keyof typeof LessonToolkit.tools;

const call = (name: ToolName, params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* LessonToolkit;
    const handle = toolkit.handle as unknown as (
      tool: string | number,
      arguments_: Record<string, unknown>,
    ) => Effect.Effect<Stream.Stream<{ readonly result: unknown }>, never>;
    const parts = yield* handle(name, params).pipe(Stream.unwrap, Stream.runCollect);
    return parts.at(-1)?.result as Record<string, unknown> | undefined;
  });

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

const callWithFailure = (name: ToolName, params: Record<string, unknown>) =>
  Effect.exit(call(name, params)).pipe(
    Effect.map((exit) => {
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      const error = Cause.squash(exit.cause);
      return isOrchestratorMcpFailure(error)
        ? ({ code: error.code, message: error.message } satisfies Record<string, unknown>)
        : ({ code: "unexpected", message: String(error) } satisfies Record<string, unknown>);
    }),
  );

const pinClock = TestClock.adjust(Duration.millis(PINNED_TIME));

it.effect("parses all migrated workspace lessons with valid metadata", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filename = yield* path.fromFileUrl(
      new URL("../../../../../../.agents/lessons.md", import.meta.url),
    );
    const { lessons } = parseLessonsDocument(yield* fs.readFileString(filename));
    const knownIds = `
      57fb6154 7f0183fc 7d479ce6 0ae33e53 84e72bc7 985e454d 34fabf93 4e587da7
      2dd281b3 087cb3bd 63998047 f8ef001d e9296071 61c42511 ccbd7a0c 9004d8d5
      81144f65 0f92a074 ae2ac690 5b395886 8f64d271 ba64ea56 01294209 bad49a46
      c5ff6928 176500c5 c4cf14f7 1af6f07e 6165c98b a271aebf 63f97d14 9d140095
      d3cc5005 904efc31 2dba29e8 aa2a8a89 24e8a4d7 8ad7ac21 1e69471b ada27253
      7091cf9d 3a06373b 992fb2ff 4ad5cb69 82fae05a 6bf6ed15 ebfc935e 93ac1098
      386c959e e8cc7e45 1588e914 8ebdd6a5 b3829a37 a508e325 66ecd2e0 50037c87
      8dbf109c 5bd671d9
    `
      .trim()
      .split(/\s+/);
    expect(lessons.length).toBeGreaterThanOrEqual(58);
    expect(lessons.map(({ entry }) => entry.id)).toEqual(expect.arrayContaining(knownIds));
    const byId = new Map(lessons.map(({ entry }) => [entry.id, entry]));
    for (const id of knownIds) {
      const entry = byId.get(id);
      expect(entry, `missing migrated lesson ${id}`).toBeDefined();
      expect(["high", "medium", "low"]).toContain(entry?.severity);
      expect(entry?.roles?.length).toBeGreaterThan(0);
    }
    for (const { entry } of lessons) {
      if (entry.severity !== undefined) {
        expect(["high", "medium", "low"]).toContain(entry.severity);
      }
      if (entry.roles !== undefined) {
        expect(entry.roles.length).toBeGreaterThan(0);
      }
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("advertises lesson roles and severities as strings and hides all and force", () => {
  expect(MAX_READ_LIMIT).toBe(100);
  expect(MAX_SEARCH_HITS).toBe(40);
  expect(MIN_READ_MAX_BYTES).toBe(2);
  expect(MAX_READ_MAX_BYTES).toBe(65_536);
  expect(advertisedJsonSchema(LessonToolkit.tools.ec_lesson_read).properties).toMatchObject({
    role: {
      type: "string",
      enum: ["orchestrator", "planner", "coder", "reviewer", "designer", "inspector"],
    },
    includeAll: { type: "boolean" },
    limit: { type: "integer", minimum: 1, maximum: MAX_READ_LIMIT },
    maxBytes: { type: "integer", minimum: MIN_READ_MAX_BYTES, maximum: MAX_READ_MAX_BYTES },
  });
  expect(advertisedJsonSchema(LessonToolkit.tools.ec_lesson_read).properties).not.toHaveProperty(
    "all",
  );
  expect(advertisedJsonSchema(LessonToolkit.tools.ec_lesson_read).properties).not.toHaveProperty(
    "force",
  );
  expect(advertisedJsonSchema(LessonToolkit.tools.ec_lesson_search).properties).toMatchObject({
    query: { type: "string", minLength: 1, maxLength: 500 },
    limit: { type: "integer", minimum: 1, maximum: MAX_SEARCH_HITS },
  });
  const decodeSearch = Schema.decodeUnknownSync(
    LessonToolkit.tools.ec_lesson_search.parametersSchema,
  );
  expect(decodeSearch({ query: "search", limit: 1 }).limit).toBe(1);
  expect(decodeSearch({ query: "search", limit: 40 }).limit).toBe(40);
  for (const invalidLimit of [0, 41, 2.5]) {
    expect(() => decodeSearch({ query: "search", limit: invalidLimit })).toThrow();
  }
  expect(advertisedJsonSchema(LessonToolkit.tools.ec_lesson_add).properties).toMatchObject({
    text: { type: "string", minLength: 1, maxLength: 500 },
    severity: { type: "string", enum: ["high", "medium", "low"] },
  });
});

it.effect("reuses startup and cross-run lessons only in the same provider conversation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const seed = path.join(root, ".agents", "lessons.md");
      const raw = "## 2026-11-18\n- 00000001 Keep a focused regression test.\n";
      yield* fs.makeDirectory(path.dirname(seed), { recursive: true });
      yield* fs.writeFileString(seed, raw);
      yield* pinClock;
      const state = yield* WorkspaceRunState;
      let ordinal = 1;
      let providerThreadId = ProviderThreadId.make("conversation-a");
      const runs = () => [
        {
          id: RunId.make(`run-${ordinal}`),
          providerThreadId,
          status: "running",
          ordinal,
          requestedAt: PINNED_UTC,
        } as OrchestrationV2Run,
      ];
      state.seedPreinjectedLessonRead({
        threadId: parentThreadId,
        sessionKey: `provider-thread:${providerThreadId}`,
        canonicalRoot: root,
        signature: `${computeProjectLessonContentHash(raw)}:${computeProjectLessonContentHash(null)}`,
        role: undefined,
        truncated: false,
        lessonCount: 1,
      });

      const parent = makeLayer({ callerId: parentThreadId, workspaceRoot: root, runs });
      const other = makeLayer({ callerId: childThreadId, workspaceRoot: root, runs });
      const read = (params: Record<string, unknown> = {}) => call("ec_lesson_read", params);
      for (const provider of ["antigravity", "acpRegistry"]) {
        const acpCaller = makeLayer({
          callerId: parentThreadId,
          providerInstanceId: ProviderInstanceId.make(provider),
          workspaceRoot: root,
          runs,
        });
        expect(yield* read().pipe(Effect.provide(acpCaller))).toMatchObject({
          deduplicated: true,
          note: expect.stringContaining("startup context"),
        });
      }
      expect(yield* read().pipe(Effect.provide(parent))).toMatchObject({
        deduplicated: true,
        note: expect.stringContaining("startup context"),
      });
      expect((yield* read({ force: true }).pipe(Effect.provide(parent)))?.lessons).toHaveLength(1);
      ordinal++;
      expect(yield* read().pipe(Effect.provide(parent))).toMatchObject({
        deduplicated: true,
        note: expect.stringContaining("earlier in this conversation"),
      });
      expect((yield* read().pipe(Effect.provide(other)))?.lessons).toHaveLength(1);
      providerThreadId = ProviderThreadId.make("conversation-b");
      expect((yield* read().pipe(Effect.provide(parent)))?.lessons).toHaveLength(1);
      yield* Effect.gen(function* () {
        yield* call("ec_lesson_add", { text: "Check the persisted receipt before returning." });
        expect((yield* read())?.lessons).toHaveLength(2);
        expect(yield* read()).toMatchObject({ deduplicated: true });
      }).pipe(Effect.provide(parent));
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, WorkspaceRunState.layerTest()))),
);

it.live(
  "does not suppress first ec_lesson_read in a bound worktree when SIM startup lists distinct registered checkout lessons",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const registeredRoot = path.join(baseDir, "registered");
        const worktreeRoot = path.join(baseDir, "worktree");
        yield* fs.makeDirectory(path.join(registeredRoot, ".agents"), { recursive: true });
        yield* fs.makeDirectory(path.join(worktreeRoot, ".agents"), { recursive: true });
        yield* fs.writeFileString(
          path.join(registeredRoot, ".agents", "lessons.md"),
          "## 2026-11-18\n- aaaaaaaa registered checkout websocket advice.\n",
        );
        yield* fs.writeFileString(
          path.join(worktreeRoot, ".agents", "lessons.md"),
          "## 2026-11-18\n- bbbbbbbb worktree only websocket advice.\n",
        );

        const state = yield* WorkspaceRunState;
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(registeredRoot, { prefix: "ec-lesson-sim-worktree-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        );
        const listRegistrations = () =>
          Effect.succeed([makeRegistration(projectId, registeredRoot)]);
        const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
          list: listRegistrations,
          get: (id) =>
            Effect.succeed(
              Option.fromUndefinedOr(
                id === projectId ? makeRegistration(projectId, registeredRoot) : undefined,
              ),
            ),
        });
        const simLayer = Sim.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Repository.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
              projectStoreLayer,
              configLayer,
              NodeServices.layer,
            ),
          ),
        );

        const providerThreadId = ProviderThreadId.make("conversation-sim-worktree");
        const runs = () => [
          {
            id: RunId.make("run-1"),
            providerThreadId,
            status: "running",
            ordinal: 1,
            requestedAt: PINNED_UTC,
          } as OrchestrationV2Run,
        ];

        const loader = createDelegatedRootContextLoader();
        const worktreeSelection = yield* loader
          .loadWithSelection({
            root: worktreeRoot,
            task: "websocket",
            projectId,
            lessonRootBinding: { root: worktreeRoot, projectId },
          })
          .pipe(Effect.provide(simLayer));
        expect(worktreeSelection.preinjectedLessons).toBeUndefined();
        if (worktreeSelection.preinjectedLessons !== undefined) {
          state.seedPreinjectedLessonRead({
            threadId: parentThreadId,
            sessionKey: `provider-thread:${providerThreadId}`,
            canonicalRoot: worktreeSelection.preinjectedLessons.canonicalRoot,
            signature: worktreeSelection.preinjectedLessons.signature,
            role: worktreeSelection.preinjectedLessons.role,
            truncated: worktreeSelection.preinjectedLessons.truncated,
            lessonCount: worktreeSelection.preinjectedLessons.lessonCount,
          });
        }

        const worktreeLayer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot: worktreeRoot,
          runs,
          configLayer,
          listRegistrations,
        });
        const firstWorktreeRead = yield* call("ec_lesson_read", {}).pipe(
          Effect.provide(worktreeLayer),
        );
        expect(firstWorktreeRead?.deduplicated).toBeUndefined();
        expect(firstWorktreeRead?.lessons).toEqual([
          expect.objectContaining({
            id: "bbbbbbbb",
            text: "worktree only websocket advice.",
          }),
        ]);
        const secondWorktreeRead = yield* call("ec_lesson_read", {}).pipe(
          Effect.provide(worktreeLayer),
        );
        expect(secondWorktreeRead).toMatchObject({
          lessons: [],
          deduplicated: true,
        });

        const registeredSelection = yield* loader
          .loadWithSelection({
            root: registeredRoot,
            task: "websocket",
            projectId,
          })
          .pipe(Effect.provide(simLayer));
        expect(registeredSelection.preinjectedLessons).toBeDefined();
        if (registeredSelection.preinjectedLessons !== undefined) {
          state.seedPreinjectedLessonRead({
            threadId: parentThreadId,
            sessionKey: `provider-thread:${providerThreadId}`,
            canonicalRoot: registeredSelection.preinjectedLessons.canonicalRoot,
            signature: registeredSelection.preinjectedLessons.signature,
            role: registeredSelection.preinjectedLessons.role,
            truncated: registeredSelection.preinjectedLessons.truncated,
            lessonCount: registeredSelection.preinjectedLessons.lessonCount,
          });
        }
        const registeredLayer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot: registeredRoot,
          runs,
          configLayer,
          listRegistrations,
        });
        const firstRegisteredRead = yield* call("ec_lesson_read", {}).pipe(
          Effect.provide(registeredLayer),
        );
        expect(firstRegisteredRead).toMatchObject({
          lessons: [],
          deduplicated: true,
        });
      }),
    ).pipe(Effect.provide(Layer.merge(NodeServices.layer, WorkspaceRunState.layerTest()))),
);

it.effect("deduplicates unchanged lesson reads across equivalent roots and concurrent calls", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const seed = path.join(root, ".agents", "lessons.md");
      yield* fs.makeDirectory(path.dirname(seed), { recursive: true });
      yield* fs.writeFileString(
        seed,
        [
          "## 2026-11-18",
          "- 00000001 Keep the first lesson.",
          "- 00000002 Revisit an updated recommendation.",
          '  <!-- ec_lesson: {"status":"revised"} -->',
        ].join("\n"),
      );
      yield* pinClock;
      yield* Effect.gen(function* () {
        const read = (params: Record<string, unknown> = {}) => call("ec_lesson_read", params);
        const fresh = yield* read();
        expect(fresh).toEqual({ lessons: expect.any(Array), truncated: false });
        expect(fresh?.lessons).toHaveLength(2);
        const duplicate = {
          lessons: [],
          truncated: false,
          deduplicated: true,
          note: expect.stringContaining("(2 lessons, unchanged)"),
        };
        expect(yield* read({ root })).toEqual(duplicate);
        expect(yield* read({ root, force: true })).toEqual(fresh);
        expect((yield* read({ status: "active" }))?.lessons).toHaveLength(1);
        expect((yield* read({ status: "revised" }))?.lessons).toHaveLength(1);
        expect(yield* read({ maxBytes: 2 })).toEqual({ lessons: [], truncated: true });
        expect(yield* read({ maxBytes: 4096 })).toEqual(fresh);
        expect((yield* read({ limit: 1 }))?.truncated).toBe(true);
        expect(yield* read({ limit: 2 })).toEqual(fresh);

        const results = yield* Effect.all(
          [read({ role: "reviewer", paths: ["src"] }), read({ role: "reviewer", paths: ["src"] })],
          { concurrency: "unbounded" },
        );
        expect(results).toEqual(expect.arrayContaining([fresh, duplicate]));

        const text = "Keep the new recommendation in view.";
        expect(yield* call("ec_lesson_add", { text })).toMatchObject({ deduplicated: false });
        expect((yield* read())?.lessons).toHaveLength(3);
        expect(yield* call("ec_lesson_add", { text })).toMatchObject({
          deduplicated: true,
          lesson: { text, occurrences: 2 },
        });
        expect((yield* read())?.lessons).toHaveLength(3);

        yield* fs.writeFileString(
          seed,
          "## 2026-11-18\n- 00000003 External edit replaces the seed.\n",
        );
        expect((yield* read())?.lessons).toContainEqual(
          expect.objectContaining({ id: "00000003" }),
        );
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: root })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("merges scoped lesson metadata and searches by ID, path, role, and severity", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-tags-" });
      const root = yield* fs.realPath(workspaceRoot);
      yield* pinClock;
      yield* Effect.gen(function* () {
        const text = "Keep the first lesson bullet byte-for-byte.";
        const first = yield* call("ec_lesson_add", {
          text,
          roles: ["reviewer", "coder", "reviewer"],
          paths: [" apps\\server\\**\\*.ts ", "apps/server/**/*.ts", "docs/-->.md"],
          severity: "high",
        });
        yield* TestClock.adjust(Duration.minutes(1));
        const duplicate = yield* call("ec_lesson_add", {
          text,
          roles: ["planner", "coder"],
          paths: ["packages/shared"],
          severity: "low",
        });
        const entry = duplicate?.lesson as LessonEntry;
        expect(first?.deduplicated).toBe(false);
        expect(duplicate?.deduplicated).toBe(true);
        expect(entry).toMatchObject({
          id: lessonIdForText(text),
          roles: ["planner", "coder", "reviewer"],
          paths: ["apps/server/**/*.ts", "docs/-->.md", "packages/shared"],
          severity: "high",
          occurrences: 2,
        });
        expect(entry.updatedAt).not.toBe((first!.lesson as LessonEntry).updatedAt);
        const seed = path.join(root, ".agents", "lessons.md");
        expect(yield* fs.exists(seed)).toBe(false);
        const config = yield* ServerConfig.ServerConfig;
        const overlayDir = path.join(config.stateDir, "project-lessons", "registered-v1");
        const [project] = yield* fs.readDirectory(overlayDir);
        expect(project).toMatch(/^[a-f0-9]{64}$/);
        const raw = yield* fs.readFileString(path.join(overlayDir, project!, "lessons.md"));
        expect(raw).toContain(String.raw`docs/\u002d\u002d\u003e.md`);
        expect(raw.match(/-->/g)).toHaveLength(1);
        expect(
          (yield* call("ec_lesson_search", {
            query: "SERVER/",
            paths: ["apps/server/src/tool.ts"],
            role: "coder",
            severity: "high",
          }))?.lessons,
        ).toEqual([entry]);
        expect(
          (yield* call("ec_lesson_search", {
            query: entry.id.toUpperCase(),
            paths: ["apps/server"],
          }))?.lessons,
        ).toEqual([entry]);
        expect(
          (yield* call("ec_lesson_search", {
            query: entry.id,
            paths: ["apps/server-other/tool.ts"],
          }))?.lessons,
        ).toEqual([]);
        expect(
          (yield* call("ec_lesson_search", {
            query: entry.id,
            paths: ["apps/server/src/tool.js"],
          }))?.lessons,
        ).toEqual([]);
        expect(
          (yield* call("ec_lesson_search", {
            query: entry.id,
            paths: ["apps/server/tool.ts"],
          }))?.lessons,
        ).toEqual([entry]);
        expect(
          (yield* call("ec_lesson_search", { query: entry.id, role: "designer" }))?.lessons,
        ).toEqual([]);
        expect(
          (yield* call("ec_lesson_search", { query: entry.id, severity: "low" }))?.lessons,
        ).toEqual([]);
        expect(
          (yield* callWithFailure("ec_lesson_add", { text, paths: ["../elsewhere"] }))?.code,
        ).toBe("invalid_request");
        expect(
          (yield* callWithFailure("ec_lesson_add", { text, paths: ["docs/multiline\nname"] }))
            ?.code,
        ).toBe("invalid_request");
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: root })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reads scoped lessons for a delegate or team lead and keeps applicable traps under the cap",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-role-" });
        const root = yield* fs.realPath(workspaceRoot);
        const taskId = NodeId.make("task:lesson-coder");
        const task: OrchestrationV2Subagent = {
          id: taskId,
          threadId: parentThreadId,
          runId: null,
          parentNodeId: taskId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Act as the implementation sub-agent for this task.",
          title: null,
          model: null,
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
          updatedAt: PINNED_UTC,
        };
        const opening: OrchestrationV2ConversationMessage = {
          id: MessageId.make("lesson-lead-opening"),
          threadId: parentThreadId,
          runId: null,
          nodeId: null,
          role: "user",
          createdBy: "user",
          creationSource: "web",
          text: "You are leading an agent team.",
          attachments: [],
          streaming: false,
          createdAt: PINNED_UTC,
          updatedAt: PINNED_UTC,
        };
        const doc = [
          "## 2026-11-18",
          "- 00000001 Old high severity global trap.",
          '  <!-- ec_lesson: {"severity":"high","roles":["coder"]} -->',
          "- 00000002 Old high severity matching trap.",
          '  <!-- ec_lesson: {"severity":"high","roles":["coder"],"paths":["apps/server/**/*.ts"]} -->',
          "## 2026-11-22",
          "- 00000003 New matching medium entry.",
          '  <!-- ec_lesson: {"roles":["coder"],"paths":["apps/server"]} -->',
          "- 00000004 Unrelated high severity path.",
          '  <!-- ec_lesson: {"severity":"high","roles":["coder"],"paths":["apps/mobile"]} -->',
          "- 00000005 Lead-only trap.",
          '  <!-- ec_lesson: {"severity":"high","roles":["orchestrator"]} -->',
          "- 00000006 Legacy untagged guidance.",
        ].join("\n");
        yield* fs.makeDirectory(path.join(root, ".agents"), { recursive: true });
        yield* fs.writeFileString(path.join(root, ".agents", "lessons.md"), doc);
        const ids = (response: Record<string, unknown> | undefined) =>
          (response!.lessons as Array<{ id: string }>).map(({ id }) => id);
        yield* Effect.gen(function* () {
          const pathScope = { paths: ["apps\\server\\src\\main.ts"] };
          const ranked = yield* call("ec_lesson_read", { ...pathScope, limit: 3 });
          expect(ids(ranked).sort()).toEqual(["00000001", "00000002", "00000003"]);
          const one = yield* call("ec_lesson_read", { ...pathScope, limit: 1 });
          expect(ids(one)).toEqual(["00000002"]);
          const budget = Buffer.byteLength(JSON.stringify(one?.lessons), "utf8");
          expect(ids(yield* call("ec_lesson_read", { ...pathScope, maxBytes: budget }))).toEqual(
            ids(one),
          );
          expect(ids(yield* call("ec_lesson_read", { role: "orchestrator" })).sort()).toEqual([
            "00000005",
            "00000006",
          ]);
          const allLessons = ids(yield* call("ec_lesson_read", { includeAll: true })).sort();
          expect(allLessons).toHaveLength(6);
          expect(ids(yield* call("ec_lesson_read", { all: true, force: true })).sort()).toEqual(
            allLessons,
          );
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: childThreadId,
              subagent: true,
              workspaceRoot: root,
              subagents: [task],
            }),
          ),
        );
        expect(
          ids(
            yield* call("ec_lesson_read", {}).pipe(
              Effect.provide(
                makeLayer({ callerId: parentThreadId, workspaceRoot: root, messages: [opening] }),
              ),
            ),
          ).sort(),
        ).toEqual(["00000005", "00000006"]);
        expect(
          ids(
            yield* call("ec_lesson_read", {}).pipe(
              Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: root })),
            ),
          ),
        ).toHaveLength(6);

        const oversizedRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-lesson-oversized-",
        });
        const realOversizedRoot = yield* fs.realPath(oversizedRoot);
        yield* fs.makeDirectory(path.join(realOversizedRoot, ".agents"), { recursive: true });
        yield* fs.writeFileString(
          path.join(realOversizedRoot, ".agents", "lessons.md"),
          [
            "## 2026-11-22",
            `- 00000099 ${"Oversized path-matched trap ".repeat(20).trim()}.`,
            '  <!-- ec_lesson: {"severity":"high","roles":["coder"],"paths":["apps/server/**/*.ts"]} -->',
            "- 00000098 Compact high severity fallback trap.",
            '  <!-- ec_lesson: {"severity":"high","roles":["coder"]} -->',
          ].join("\n"),
        );
        const edgeRes = yield* call("ec_lesson_read", {
          paths: ["apps/server/src/main.ts"],
          maxBytes: 256,
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: childThreadId,
              subagent: true,
              workspaceRoot: realOversizedRoot,
              subagents: [task],
            }),
          ),
        );
        expect(ids(edgeRes)).toEqual(["00000098"]);
        expect(edgeRes?.truncated).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_read on a missing file returns empty lessons and does not create .agents",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-empty-" });
        const realRoot = yield* fs.realPath(workspaceRoot);

        yield* pinClock;
        yield* Effect.gen(function* () {
          const result = yield* call("ec_lesson_read", {});
          expect(result).toEqual({ lessons: [], truncated: false });
          expect(yield* fs.exists(path.join(realRoot, ".agents"))).toBe(false);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("adding a registered lesson keeps a clean Git workspace clean", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const git = (args: string[]) => spawner.string(ChildProcess.make("git", args, { cwd: root }));
      yield* git(["init", "--quiet"]);
      expect(yield* git(["status", "--porcelain"])).toBe("");
      yield* Effect.gen(function* () {
        expect(
          yield* call("ec_lesson_add", { text: "Store this lesson outside Git." }),
        ).toMatchObject({ deduplicated: false });
        expect((yield* call("ec_lesson_read", {}))?.lessons).toHaveLength(1);
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: root })));
      expect(yield* git(["status", "--porcelain"])).toBe("");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a queued add rechecks registration before opening the seed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const seed = path.join(root, ".agents", "lessons.md");
      const held = yield* Deferred.make<void>();
      const queued = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let owner = projectId;
      let staleSeedReads = 0;
      const services = makeLayer({
        callerId: parentThreadId,
        workspaceRoot: root,
        listRegistrations: () => Effect.succeed([makeRegistration(owner, root)]),
        mutationGate: Deferred.succeed(held, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        mutationQueue: Deferred.succeed(queued, undefined).pipe(Effect.asVoid),
        fileSystem: FileSystem.FileSystem.of({
          ...fs,
          readFileString: (target, encoding) => {
            if (target === seed && owner !== projectId) staleSeedReads++;
            return fs.readFileString(target, encoding);
          },
        }),
      });
      yield* Effect.gen(function* () {
        const holder = yield* call("ec_lesson_add", { text: "First test entry." }).pipe(
          Effect.forkChild(),
        );
        yield* Deferred.await(held);
        const waiter = yield* callWithFailure("ec_lesson_add", { text: "Queued test entry." }).pipe(
          Effect.forkChild(),
        );
        yield* Deferred.await(queued);
        owner = ProjectId.make("project:reassigned");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        expect(yield* Fiber.join(waiter)).toMatchObject({ code: "invalid_request" });
        expect(staleSeedReads).toBe(0);
      }).pipe(Effect.provide(services));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson_add appends under today's UTC date and a read returns it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-add-" });
      const realRoot = yield* fs.realPath(workspaceRoot);
      const text = "Always run validate-js after editing Web JS";

      yield* pinClock;
      yield* Effect.gen(function* () {
        const added = yield* call("ec_lesson_add", { text });
        const normalized = normalizeLessonText(text);
        expect(added).toEqual({
          root: realRoot,
          deduplicated: false,
          lesson: {
            id: lessonIdForText(normalized),
            date: "2026-11-18",
            text: normalized,
            providerInstanceId: "codex",
            updatedAt: PINNED_ISO,
            occurrences: 1,
          },
        });

        const read = yield* call("ec_lesson_read", {});
        expect(read).toEqual({
          lessons: [
            {
              id: lessonIdForText(normalized),
              date: "2026-11-18",
              text: normalized,
              providerInstanceId: "codex",
            },
          ],
          truncated: false,
        });

        const onDisk = yield* fs.readFileString(yield* overlayPath(realRoot));
        expect(onDisk).toContain("## 2026-11-18");
        expect(onDisk).toContain(`- ${lessonIdForText(normalized)} ${normalized}`);
        expect(onDisk).toContain(
          `  <!-- ec_lesson: {"updatedAt":"${PINNED_ISO}","occurrences":1,"providerInstanceId":"codex","injectionPolicy":{"status":"candidate"}} -->`,
        );
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add increments occurrences and refreshes updatedAt on exact duplicate without writing twice",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-dup-" });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const text = "Duplicate lesson should stay idempotent";

        yield* pinClock;
        yield* Effect.gen(function* () {
          const source = { model: "claude-sonnet-4-5", providerInstanceId: "claude" };
          const first = yield* call("ec_lesson_add", { text, ...source });
          expect(first?.lesson).toMatchObject(source);
          yield* TestClock.adjust(Duration.hours(2));
          const laterIso = DateTime.formatIso(
            DateTime.makeUnsafe(PINNED_TIME + 2 * 60 * 60 * 1_000),
          );

          const rationale = "Record the new evidence without changing the original author.";
          const second = yield* call("ec_lesson_add", {
            text: `  ${text}  `,
            model: "gpt-5",
            providerInstanceId: "codex",
            rationale,
          });
          expect(second).toEqual({
            root: realRoot,
            deduplicated: true,
            lesson: {
              ...(first!.lesson as LessonEntry),
              ...source,
              rationale,
              updatedAt: laterIso,
              occurrences: 2,
            },
          });

          const read = yield* call("ec_lesson_read", {});
          const { id, date, text: lessonText } = second!.lesson as LessonEntry;
          expect(read).toEqual({
            lessons: [{ id, date, text: lessonText, ...source, rationale }],
            truncated: false,
          });

          const onDisk = yield* fs.readFileString(yield* overlayPath(realRoot));
          const bullets = onDisk.split("\n").filter((line) => line.startsWith("- "));
          expect(bullets).toHaveLength(1);
          expect(onDisk).toContain(
            `  <!-- ec_lesson: {"updatedAt":"${laterIso}","occurrences":2,"model":"${source.model}","providerInstanceId":"${source.providerInstanceId}","injectionPolicy":{"status":"candidate"},"rationale":"${rationale}"} -->`,
          );
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson_add preserves unknown source attribution on a duplicate", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-dup-unknown-" });
      const root = yield* fs.realPath(workspaceRoot);
      const text = "Keep source attribution unknown on legacy lessons.";
      const id = lessonIdForText(text);

      yield* pinClock;
      yield* fs.makeDirectory(path.join(root, ".agents"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, ".agents", "lessons.md"),
        `## 2026-11-18\n- ${id} ${text}\n`,
      );
      yield* Effect.gen(function* () {
        const duplicate = yield* call("ec_lesson_add", {
          text,
          model: "gpt-5",
          providerInstanceId: "codex",
        });
        expect(duplicate).toEqual({
          root,
          deduplicated: true,
          lesson: { id, date: "2026-11-18", text, updatedAt: PINNED_ISO, occurrences: 2 },
        });
        expect(yield* call("ec_lesson_read", {})).toEqual({
          lessons: [{ id, date: "2026-11-18", text }],
          truncated: false,
        });
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: root })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add stages candidate policy on substantive edits to policy-less legacy seeds while preserving unchanged, malformed, archived, and graduated entries",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-lesson-legacy-policy-",
        });
        const root = yield* fs.realPath(workspaceRoot);
        const seedPath = path.join(root, ".agents", "lessons.md");
        const pathsText = "Legacy seed lesson gaining paths.";
        const rolesText = "Legacy seed lesson gaining roles.";
        const unchangedText = "Legacy seed lesson staying unchanged.";
        const malformedText = "Legacy lesson with malformed policy metadata.";
        const archivedText = "Archived policy lesson gaining paths.";
        const graduatedText = "Graduated policy lesson gaining paths.";
        const pathsId = lessonIdForText(pathsText);
        const rolesId = lessonIdForText(rolesText);
        const unchangedId = lessonIdForText(unchangedText);
        const malformedId = lessonIdForText(malformedText);
        const archivedId = lessonIdForText(archivedText);
        const graduatedId = lessonIdForText(graduatedText);
        const seedContent = [
          "## 2026-11-18",
          `- ${pathsId} ${pathsText}`,
          `- ${rolesId} ${rolesText}`,
          `- ${unchangedId} ${unchangedText}`,
          '  <!-- ec_lesson: {"paths":["apps/server/src/http.ts"]} -->',
          `- ${malformedId} ${malformedText}`,
          '  <!-- ec_lesson: {"injectionPolicy":"bogus"} -->',
          `- ${archivedId} ${archivedText}`,
          '  <!-- ec_lesson: {"injectionPolicy":{"status":"archived","providers":["codex"]}} -->',
          `- ${graduatedId} ${graduatedText}`,
          '  <!-- ec_lesson: {"injectionPolicy":{"status":"graduated","providers":["codex"]}} -->',
          "",
        ].join("\n");

        yield* pinClock;
        yield* fs.makeDirectory(path.join(root, ".agents"), { recursive: true });
        yield* fs.writeFileString(seedPath, seedContent);

        yield* Effect.gen(function* () {
          const addedPaths = yield* call("ec_lesson_add", {
            text: pathsText,
            paths: ["apps/server/src/ws.ts"],
          });
          expect(addedPaths).toMatchObject({ deduplicated: true });
          expect(addedPaths?.lesson).not.toHaveProperty("injectionPolicy");

          const addedRoles = yield* call("ec_lesson_add", {
            text: rolesText,
            roles: ["coder"],
          });
          expect(addedRoles).toMatchObject({ deduplicated: true });
          expect(addedRoles?.lesson).not.toHaveProperty("injectionPolicy");

          const unchanged = yield* call("ec_lesson_add", {
            text: unchangedText,
            paths: ["apps/server/src/http.ts"],
            model: "gpt-5",
            providerInstanceId: "codex",
          });
          expect(unchanged).toMatchObject({ deduplicated: true });
          expect(unchanged?.lesson).not.toHaveProperty("injectionPolicy");

          const malformed = yield* call("ec_lesson_add", {
            text: malformedText,
            paths: ["apps/server/src/ws.ts"],
          });
          expect(malformed).toMatchObject({ deduplicated: true });
          expect(malformed?.lesson).not.toHaveProperty("injectionPolicy");

          const archived = yield* call("ec_lesson_add", {
            text: archivedText,
            paths: ["apps/server/src/ws.ts"],
          });
          expect(archived).toMatchObject({ deduplicated: true });
          expect(archived?.lesson).not.toHaveProperty("injectionPolicy");

          const graduated = yield* call("ec_lesson_add", {
            text: graduatedText,
            paths: ["apps/server/src/ws.ts"],
          });
          expect(graduated).toMatchObject({ deduplicated: true });
          expect(graduated?.lesson).not.toHaveProperty("injectionPolicy");

          expect(yield* fs.readFileString(seedPath)).toBe(seedContent);

          const parsedOverlay = parseLessonsDocument(
            yield* fs.readFileString(yield* overlayPath(root)),
            false,
          );
          const policyFor = (id: string) =>
            parsedOverlay.lessons.find((item) => item.entry.id === id)?.rawMetadata;
          expect(policyFor(pathsId)?.injectionPolicy).toEqual({ status: "candidate" });
          expect(policyFor(rolesId)?.injectionPolicy).toEqual({ status: "candidate" });
          expect(policyFor(unchangedId)).not.toHaveProperty("injectionPolicy");
          expect(policyFor(malformedId)?.injectionPolicy).toBe("bogus");
          expect(policyFor(archivedId)?.injectionPolicy).toEqual({
            status: "archived",
            providers: ["codex"],
          });
          expect(policyFor(graduatedId)?.injectionPolicy).toEqual({
            status: "graduated",
            providers: ["codex"],
          });
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: root })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson_add validates live caller even on an exact duplicate hit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-dead-" });
      const realRoot = yield* fs.realPath(workspaceRoot);
      const text = "Validate caller before updating duplicate lesson";
      const idleShell: OrchestrationV2ThreadShell = {
        ...liveThreadShell(parentThreadId, { activeRunId: null }),
        projectId,
        status: "idle",
      };

      yield* pinClock;
      yield* fs.makeDirectory(path.join(realRoot, ".agents"), { recursive: true });
      yield* fs.writeFileString(
        path.join(realRoot, ".agents", "lessons.md"),
        `## 2026-11-18\n\n- ${lessonIdForText(text)} ${text}\n  <!-- ec_lesson: {"updatedAt":"${PINNED_ISO}","occurrences":1} -->\n`,
      );

      yield* TestClock.adjust(Duration.hours(1));
      yield* Effect.gen(function* () {
        const failed = yield* callWithFailure("ec_lesson_add", { text });
        expect(failed?.code).not.toBeUndefined();

        const read = yield* call("ec_lesson_read", {});
        expect(read?.lessons).toEqual([
          {
            id: lessonIdForText(text),
            date: "2026-11-18",
            text,
          },
        ]);
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: parentThreadId,
            workspaceRoot: realRoot,
            shells: { [parentThreadId]: idleShell },
          }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add merges conservative near-duplicates while refusing ambiguous candidates and hash collisions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-near-" });
        const realRoot = yield* fs.realPath(workspaceRoot);

        yield* pinClock;
        yield* Effect.gen(function* () {
          const original = yield* call("ec_lesson_add", {
            text: "Always run the linter before committing a change.",
          });
          yield* TestClock.adjust(Duration.hours(26));
          const laterIso = DateTime.formatIso(
            DateTime.makeUnsafe(PINNED_TIME + 26 * 60 * 60 * 1_000),
          );

          const merged = yield* call("ec_lesson_add", {
            text: "always run linter before committing change!",
          });
          expect(merged).toEqual({
            root: realRoot,
            deduplicated: true,
            lesson: {
              id: (original!.lesson as LessonEntry).id,
              date: "2026-11-18",
              text: "Always run the linter before committing a change.",
              providerInstanceId: "codex",
              updatedAt: laterIso,
              occurrences: 2,
            },
          });

          // Ambiguous near-duplicate candidates must never merge; exact match still wins.
          const lessonsPath = yield* overlayPath(realRoot);
          const existingDisk = yield* fs.readFileString(lessonsPath);
          yield* fs.writeFileString(
            lessonsPath,
            `${existingDisk}- 11111111 Restart the server after changing config.\n- 22222222 Restart a server after changing config!\n`,
          );

          const ambiguous = yield* call("ec_lesson_add", {
            text: "restart server after changing config",
          });
          expect(ambiguous?.deduplicated).toBe(false);

          const exactOverAmbiguous = yield* call("ec_lesson_add", {
            text: "Restart the server after changing config.",
          });
          expect(exactOverAmbiguous).toMatchObject({
            deduplicated: true,
            lesson: {
              id: "11111111",
              text: "Restart the server after changing config.",
              occurrences: 2,
            },
          });
          expect(exactOverAmbiguous?.lesson).not.toHaveProperty("providerInstanceId");
          expect(exactOverAmbiguous?.lesson).not.toHaveProperty("model");

          // Hash collision with unrelated text must not falsely merge and must allocate a distinct ID.
          const collidingText = "Distinct lesson colliding on short prefix";
          const collidingId = lessonIdForText(collidingText);
          const beforeCollision = yield* fs.readFileString(lessonsPath);
          yield* fs.writeFileString(
            lessonsPath,
            `${beforeCollision}- ${collidingId} Completely unrelated existing rule\n`,
          );

          const inserted = yield* call("ec_lesson_add", { text: collidingText });
          const insertedLesson = inserted!.lesson as LessonEntry;
          expect(inserted?.deduplicated).toBe(false);
          expect(insertedLesson.id).not.toBe(collidingId);
          expect(insertedLesson.id).toMatch(/^[0-9a-f]{8}$/);
          expect(insertedLesson.text).toBe(collidingText);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add never falsely merges distinct lessons differing by negation, numbers, flags, paths, quotes, or identifier case",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-neg-" });
        const realRoot = yield* fs.realPath(workspaceRoot);

        const distinctPairs: ReadonlyArray<readonly [string, string]> = [
          ["Do not run full suite", "Run full suite"],
          ["Never skip migrations", "Always skip migrations"],
          ["Run tests without cache", "Run tests with cache"],
          ["Default read limit is 30 entries", "Default read limit is 50 entries"],
          ["Pass --force when cleaning", "Pass --dry-run when cleaning"],
          ["Pass -f to grep command", "Pass -F to grep command"],
          ["Edit apps/server/src/a.ts carefully", "Edit apps/server/src/b.ts carefully"],
          ["Edit apps/server/src/Foo.ts carefully", "Edit apps/server/src/foo.ts carefully"],
          ["Run `vp test` before pushing", "Run `vp Test` before pushing"],
          ['Preserve "a literal" string', 'Preserve "literal" string'],
          ["Update maxBytes before reading", "Update maxbytes before reading"],
          ["Use ServerSettings for root config", "Use serversettings for root config"],
          ["Avoid O_TRUNC flag on Windows", "Avoid o_trunc flag on Windows"],
          ["Keep snake_case option names", "Keep SNAKE_CASE option names"],
          ["Prefer Ref over mutable vars", "Prefer ref over mutable vars"],
        ];

        yield* pinClock;
        yield* Effect.gen(function* () {
          for (const [firstText, secondText] of distinctPairs) {
            const first = yield* call("ec_lesson_add", { text: firstText });
            const second = yield* call("ec_lesson_add", { text: secondText });
            expect(first?.deduplicated, `first: ${firstText}`).toBe(false);
            expect(second?.deduplicated, `pair: ${firstText} vs ${secondText}`).toBe(false);
            expect((second!.lesson as LessonEntry).id).not.toBe((first!.lesson as LessonEntry).id);
          }

          const read = yield* call("ec_lesson_read", { limit: 50, maxBytes: 16_384 });
          expect(read?.lessons).toHaveLength(distinctPairs.length * 2);
          expect(read?.truncated).toBe(false);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "parses legacy lessons with UTC midnight defaults, ignores metadata comments in search, and preserves unrelated Markdown",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-legacy-" });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const lessonsPath = path.join(realRoot, ".agents", "lessons.md");

        yield* fs.makeDirectory(path.dirname(lessonsPath), { recursive: true });
        yield* fs.writeFileString(
          lessonsPath,
          [
            "# Workspace Lessons",
            "",
            "Curated notes maintained by the team.",
            "",
            "## 2026-11-10",
            "",
            "- a1b2c3d4 Legacy lesson without metadata comment",
            "",
            "## Manual Notes",
            "",
            "- deadbeef Not under a dated heading",
            "Keep this paragraph intact.",
            "",
          ].join("\n"),
        );

        yield* pinClock;
        yield* Effect.gen(function* () {
          const initial = yield* call("ec_lesson_read", {});
          expect(initial).toEqual({
            truncated: false,
            lessons: [
              {
                id: "a1b2c3d4",
                date: "2026-11-10",
                text: "Legacy lesson without metadata comment",
              },
            ],
          });

          const updated = yield* call("ec_lesson_add", {
            text: "legacy lesson without metadata comment.",
          });
          expect(updated).toEqual({
            root: realRoot,
            deduplicated: true,
            lesson: {
              id: "a1b2c3d4",
              date: "2026-11-10",
              text: "Legacy lesson without metadata comment",
              updatedAt: PINNED_ISO,
              occurrences: 2,
            },
          });

          yield* call("ec_lesson_add", { text: "Fresh lesson added under today" });

          const metaSearch = yield* call("ec_lesson_search", { query: "ec_lesson" });
          expect(metaSearch?.lessons).toEqual([]);
          const occSearch = yield* call("ec_lesson_search", { query: "occurrences" });
          expect(occSearch?.lessons).toEqual([]);
          const validSearch = yield* call("ec_lesson_search", { query: "legacy lesson" });
          expect(validSearch?.lessons).toEqual([updated!.lesson]);

          const onDisk = yield* fs.readFileString(lessonsPath);
          expect(onDisk).toContain("# Workspace Lessons\n\nCurated notes maintained by the team.");
          expect(onDisk).toContain(
            "## Manual Notes\n\n- deadbeef Not under a dated heading\nKeep this paragraph intact.",
          );
          expect(onDisk).not.toContain("Fresh lesson added under today");
          expect(yield* fs.readFileString(yield* overlayPath(realRoot))).toContain(
            "Fresh lesson added under today",
          );
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_read bounds by limit and maxBytes UTF-8 JSON length, selecting newest updatedAt and returning oldest-first",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-bounds-" });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const asReadEntry = ({ id, date, text }: LessonEntry) => ({
          id,
          date,
          text,
          providerInstanceId: "codex",
        });

        yield* pinClock;
        yield* Effect.gen(function* () {
          const first = (yield* call("ec_lesson_add", {
            text: 'First lesson with "quotes" and \\backslash\\ and 日本語🚀',
          }))!.lesson as LessonEntry;
          yield* TestClock.adjust(Duration.minutes(1));
          const second = (yield* call("ec_lesson_add", {
            text: "Second lesson with multibyte 日本語テキスト and emoji 🧪",
          }))!.lesson as LessonEntry;
          yield* TestClock.adjust(Duration.minutes(1));
          const third = (yield* call("ec_lesson_add", {
            text: "Third lesson with ordinary ASCII text",
          }))!.lesson as LessonEntry;
          yield* TestClock.adjust(Duration.minutes(1));
          // Re-touch the first lesson so its updatedAt becomes the newest.
          const firstBumped = (yield* call("ec_lesson_add", {
            text: first.text,
          }))!.lesson as LessonEntry;

          const slimSecond = asReadEntry(second);
          const slimThird = asReadEntry(third);
          const slimFirstBumped = asReadEntry(firstBumped);

          // limit=2 selects [third, firstBumped] (newest two by updatedAt), returned oldest-first.
          const limited = yield* call("ec_lesson_read", { limit: 2 });
          expect(limited).toEqual({
            lessons: [slimThird, slimFirstBumped],
            truncated: true,
          });

          // Exact UTF-8 JSON byte budget fitting only the two newest entries (including escaping & UTF-8 bytes).
          const twoNewestBytes = Buffer.byteLength(
            JSON.stringify([slimThird, slimFirstBumped]),
            "utf8",
          );
          const exactFit = yield* call("ec_lesson_read", { maxBytes: twoNewestBytes });
          expect(exactFit).toEqual({
            lessons: [slimThird, slimFirstBumped],
            truncated: true,
          });
          expect(Buffer.byteLength(JSON.stringify(exactFit!.lessons), "utf8")).toBeLessThanOrEqual(
            twoNewestBytes,
          );

          // One byte less must drop the older of the two and keep only the single newest complete entry.
          const oneLess = yield* call("ec_lesson_read", { maxBytes: twoNewestBytes - 1 });
          expect(oneLess).toEqual({
            lessons: [slimFirstBumped],
            truncated: true,
          });
          expect(Buffer.byteLength(JSON.stringify(oneLess!.lessons), "utf8")).toBeLessThanOrEqual(
            twoNewestBytes - 1,
          );

          // Minimum budget (2 bytes = "[]") returns empty array with truncated: true.
          const minBudget = yield* call("ec_lesson_read", { maxBytes: 2 });
          expect(minBudget).toEqual({ lessons: [], truncated: true });

          // Full read with ample budget returns all 3 in oldest-first updatedAt order with truncated: false.
          const full = yield* call("ec_lesson_read", {});
          expect(full).toEqual({
            lessons: [slimSecond, slimThird, slimFirstBumped],
            truncated: false,
          });

          // Equal updatedAt uses file order as tie-breaker (later entries are newer, returned oldest-first).
          yield* TestClock.adjust(Duration.minutes(1));
          const tiedA = (yield* call("ec_lesson_add", { text: "Tied timestamp entry A" }))!
            .lesson as LessonEntry;
          const tiedB = (yield* call("ec_lesson_add", { text: "Tied timestamp entry B" }))!
            .lesson as LessonEntry;
          const tiedC = (yield* call("ec_lesson_add", { text: "Tied timestamp entry C" }))!
            .lesson as LessonEntry;
          expect(tiedA.updatedAt).toBe(tiedB.updatedAt);
          expect(tiedB.updatedAt).toBe(tiedC.updatedAt);
          const tiedPage = yield* call("ec_lesson_read", { limit: 2 });
          expect(tiedPage).toEqual({
            lessons: [asReadEntry(tiedB), asReadEntry(tiedC)],
            truncated: true,
          });
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add serializes concurrent duplicate and distinct writes on the same root without lost updates",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-race-" });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const alternateRootForm = `${realRoot.replaceAll("\\", "/")}/`;

        const firstHeld = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const secondQueued = yield* Deferred.make<void>();
        const secondEntered = yield* Deferred.make<void>();
        const seenCallers = new Set<ThreadId>();

        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-race-state-" });
        const configLayer = ServerConfig.layerTest(realRoot, stateDir).pipe(
          Layer.provide(NodeServices.layer),
        );
        const parentDupLayer = makeLayer({
          configLayer,
          callerId: parentThreadId,
          workspaceRoot: realRoot,
          onGetThreadShell: (id) => {
            seenCallers.add(id);
          },
          mutationGate: Effect.gen(function* () {
            yield* Deferred.succeed(firstHeld, undefined);
            yield* Deferred.await(releaseFirst);
          }),
        });
        const childDupLayer = makeLayer({
          configLayer,
          callerId: childThreadId,
          subagent: true,
          workspaceRoot: realRoot,
          onGetThreadShell: (id) => {
            seenCallers.add(id);
          },
          mutationGate: Deferred.succeed(secondEntered, undefined),
          mutationQueue: Deferred.succeed(secondQueued, undefined),
        });

        yield* pinClock;
        // 1) Concurrent near-duplicate writes from separate parent and child invocation layers
        //    (using an alternate canonical root spelling).
        const parentFiber = yield* call("ec_lesson_add", {
          text: "Serialize concurrent writes per workspace root.",
        }).pipe(Effect.provide(parentDupLayer), Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(firstHeld);

        const childFiber = yield* call("ec_lesson_add", {
          root: alternateRootForm,
          text: "serialize concurrent writes per workspace root",
        }).pipe(Effect.provide(childDupLayer), Effect.forkChild({ startImmediately: true }));

        const outcome = yield* Deferred.await(secondQueued).pipe(
          Effect.as("queued" as const),
          Effect.raceFirst(Deferred.await(secondEntered).pipe(Effect.as("entered" as const))),
        );
        yield* Deferred.succeed(releaseFirst, undefined);

        expect(outcome).toBe("queued");
        const parentRes = yield* Fiber.join(parentFiber);
        const childRes = yield* Fiber.join(childFiber);
        expect(seenCallers.has(parentThreadId)).toBe(true);
        expect(seenCallers.has(childThreadId)).toBe(true);
        expect(parentRes).toMatchObject({
          deduplicated: false,
          lesson: { occurrences: 1, text: "Serialize concurrent writes per workspace root." },
        });
        expect(childRes).toMatchObject({
          deduplicated: true,
          lesson: {
            id: (parentRes!.lesson as LessonEntry).id,
            occurrences: 2,
            text: "Serialize concurrent writes per workspace root.",
          },
        });

        const onDiskAfterDup = yield* fs.readFileString(
          yield* overlayPath(realRoot).pipe(Effect.provide(parentDupLayer)),
        );
        expect(onDiskAfterDup.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(1);

        // 2) Concurrent distinct writes across separate layers on the same root must keep both entries with no lost update.
        const distinctHeld = yield* Deferred.make<void>();
        const releaseDistinct = yield* Deferred.make<void>();
        const distinctQueued = yield* Deferred.make<void>();
        const distinctEntered = yield* Deferred.make<void>();

        const parentDistinctLayer = makeLayer({
          configLayer,
          callerId: parentThreadId,
          workspaceRoot: realRoot,
          mutationGate: Effect.gen(function* () {
            yield* Deferred.succeed(distinctHeld, undefined);
            yield* Deferred.await(releaseDistinct);
          }),
        });
        const childDistinctLayer = makeLayer({
          configLayer,
          callerId: childThreadId,
          subagent: true,
          workspaceRoot: realRoot,
          mutationGate: Deferred.succeed(distinctEntered, undefined),
          mutationQueue: Deferred.succeed(distinctQueued, undefined),
        });

        const first = yield* call("ec_lesson_add", {
          text: "Distinct concurrent lesson alpha",
        }).pipe(Effect.provide(parentDistinctLayer), Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(distinctHeld);

        const second = yield* call("ec_lesson_add", {
          text: "Distinct concurrent lesson beta",
        }).pipe(Effect.provide(childDistinctLayer), Effect.forkChild({ startImmediately: true }));

        const distinctOutcome = yield* Deferred.await(distinctQueued).pipe(
          Effect.as("queued" as const),
          Effect.raceFirst(Deferred.await(distinctEntered).pipe(Effect.as("entered" as const))),
        );
        yield* Deferred.succeed(releaseDistinct, undefined);

        expect(distinctOutcome).toBe("queued");
        yield* Fiber.join(first);
        yield* Fiber.join(second);

        const read = yield* call("ec_lesson_read", {}).pipe(Effect.provide(parentDupLayer));
        const texts = (read!.lessons as Array<LessonEntry>).map((entry) => entry.text);
        expect(texts).toContain("Distinct concurrent lesson alpha");
        expect(texts).toContain("Distinct concurrent lesson beta");
        expect(texts).toHaveLength(3);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add releases the per-root permit on interruption and write failure, and does not block distinct roots",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const primary = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-lock-a-" });
        const secondary = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-lock-b-" });
        const realPrimary = yield* fs.realPath(primary);
        const realSecondary = yield* fs.realPath(secondary);

        const holderParked = yield* Deferred.make<void>();
        const neverRelease = yield* Deferred.make<void>();
        const firstWaiterQueued = yield* Deferred.make<void>();
        const secondWaiterQueued = yield* Deferred.make<void>();
        let gateCalls = 0;
        let queueCalls = 0;

        const interruptLayer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot: realPrimary,
          serverSettings: {
            ...DEFAULT_SERVER_SETTINGS,
            additionalWorkspaceRoots: [realSecondary],
          },
          mutationGate: Effect.gen(function* () {
            gateCalls += 1;
            if (gateCalls === 1) {
              yield* Deferred.succeed(holderParked, undefined);
              yield* Deferred.await(neverRelease);
            }
          }),
          mutationQueue: Effect.gen(function* () {
            queueCalls += 1;
            if (queueCalls === 1) {
              yield* Deferred.succeed(firstWaiterQueued, undefined);
            } else if (queueCalls === 2) {
              yield* Deferred.succeed(secondWaiterQueued, undefined);
            }
          }),
        });

        yield* pinClock;
        yield* Effect.gen(function* () {
          // Holder acquires root A and blocks in gate.
          const holder = yield* call("ec_lesson_add", {
            text: "Interrupted holder lesson on primary root",
          }).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(holderParked);

          const secondaryRes = yield* callWithFailure("ec_lesson_add", {
            root: realSecondary,
            text: "Unblocked lesson on secondary root",
          });
          expect(secondaryRes).toMatchObject({ code: "invalid_request" });

          // Interrupting a queued waiter must not strand the lock for the next waiter.
          const cancelledWaiter = yield* call("ec_lesson_add", {
            text: "Cancelled queued waiter lesson",
          }).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(firstWaiterQueued);

          const survivorWaiter = yield* call("ec_lesson_add", {
            text: "Waiter lesson committed after interruption",
          }).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(secondWaiterQueued);

          yield* Fiber.interrupt(cancelledWaiter);
          yield* Fiber.interrupt(holder);
          const waiterRes = yield* Fiber.join(survivorWaiter);
          expect(waiterRes).toMatchObject({
            root: realPrimary,
            deduplicated: false,
            lesson: { text: "Waiter lesson committed after interruption" },
          });
        }).pipe(Effect.provide(interruptLayer));

        // Failure inside write releases permit and cleans up temp file.
        let failFirstRename = true;
        const failingFs = FileSystem.FileSystem.of({
          ...fs,
          rename: (oldPath, newPath) => {
            if (failFirstRename && oldPath.includes(".lessons.md.")) {
              failFirstRename = false;
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: newPath,
                  cause: Object.assign(new Error("EIO, simulated rename failure"), {
                    code: "EIO",
                  }),
                }),
              );
            }
            return fs.rename(oldPath, newPath);
          },
        });
        const failureLayer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot: realPrimary,
          fileSystem: failingFs,
        });

        yield* Effect.gen(function* () {
          const failed = yield* callWithFailure("ec_lesson_add", {
            text: "First write triggers rename failure",
          });
          expect(failed).toEqual({
            code: "orchestration_error",
            message: "Failed to write .agents/lessons.md.",
          });

          const path = yield* Path.Path;
          const directory = path.dirname(yield* overlayPath(realPrimary));
          expect(yield* fs.readDirectory(directory)).toEqual([]);

          const succeeded = yield* call("ec_lesson_add", {
            text: "Subsequent write succeeds after failed publish",
          });
          expect(succeeded).toMatchObject({
            deduplicated: false,
            lesson: { text: "Subsequent write succeeds after failed publish" },
          });

          const entriesAfterSuccess = yield* fs.readDirectory(directory);
          expect(entriesAfterSuccess).toEqual(["lessons.md"]);
        }).pipe(Effect.provide(failureLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson_search matches case-insensitively and caps at 40 hits", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const workspaceRoot = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "ec-lesson-search-" })),
      );
      const realRoot = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.realPath(workspaceRoot)),
      );

      yield* pinClock;
      yield* Effect.gen(function* () {
        yield* call("ec_lesson_add", {
          text: "SearchCAP wrong role skipped before limit",
          roles: ["designer"],
        });
        for (let i = 0; i < 41; i += 1) {
          yield* call("ec_lesson_add", {
            text: `SearchCAP token lesson number ${i}`,
            roles: ["coder"],
          });
        }
        const hits = yield* call("ec_lesson_search", { query: "searchcap", role: "coder" });
        expect(hits).not.toBeNull();
        expect(hits!.lessons).toHaveLength(40);
        expect(
          (hits!.lessons as Array<LessonEntry>).every(
            (lesson) =>
              lesson.text.toLowerCase().includes("searchcap") &&
              !lesson.text.includes("wrong role") &&
              !lesson.text.includes("ec_lesson"),
          ),
        ).toBe(true);

        const limited = yield* call("ec_lesson_search", {
          query: "searchcap",
          role: "coder",
          limit: 4,
        });
        expect(limited).not.toBeNull();
        expect(limited!.lessons).toHaveLength(4);
        expect(limited!.lessons).toEqual((hits!.lessons as Array<LessonEntry>).slice(0, 4));

        const empty = yield* call("ec_lesson_search", { query: "searchcap-nomatch", limit: 4 });
        expect(empty).toEqual({ root: realRoot, lessons: [] });
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson_search counts only byte-fitting matches toward limit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-search-cap-" });
      const realRoot = yield* fs.realPath(workspaceRoot);
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-search-cap-state-" });
      const configLayer = ServerConfig.layerTest(realRoot, stateDir).pipe(
        Layer.provide(NodeServices.layer),
      );
      const layerFor = (providerInstanceId: string) =>
        makeLayer({
          configLayer,
          callerId: parentThreadId,
          providerInstanceId: ProviderInstanceId.make(providerInstanceId),
          workspaceRoot: realRoot,
        });

      yield* pinClock;
      yield* Effect.gen(function* () {
        yield* call("ec_lesson_add", {
          text: "SmallByteCap oversized entry skipped by inline cap",
          rootCause: "R".repeat(2_000),
          rationale: "A".repeat(2_000),
          predicted: "P".repeat(2_000),
          observed: "O".repeat(2_000),
          model: "claude-sonnet-4-5",
          domain: "mcp-inline-caps",
          problemGroup: "lesson-search-limit",
        });
        for (let i = 0; i < 3; i += 1) {
          yield* TestClock.adjust(Duration.seconds(1));
          yield* call("ec_lesson_add", { text: `SmallByteCap fitting entry ${i}` });
        }
      }).pipe(Effect.provide(layerFor("codex")));

      yield* Effect.gen(function* () {
        const limited = yield* call("ec_lesson_search", { query: "smallbytecap", limit: 2 });
        expect(limited).not.toBeNull();
        expect(limited!.lessons).toHaveLength(2);
        expect((limited!.lessons as Array<LessonEntry>).map((lesson) => lesson.text)).toEqual([
          "SmallByteCap fitting entry 0",
          "SmallByteCap fitting entry 1",
        ]);
      }).pipe(Effect.provide(layerFor("acpRegistry")));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_read and ec_lesson_search fit Unicode SIM lessons inside each caller's inline cap",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-caps-" });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-caps-state-" });
        const configLayer = ServerConfig.layerTest(realRoot, stateDir).pipe(
          Layer.provide(NodeServices.layer),
        );
        const layerFor = (providerInstanceId: string) =>
          makeLayer({
            configLayer,
            callerId: parentThreadId,
            providerInstanceId: ProviderInstanceId.make(providerInstanceId),
            workspaceRoot: realRoot,
          });
        const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
        const rootCauseFor = (i: number) => `Root cause ${i} ${"原因の説明".repeat(30)}`;

        yield* pinClock;
        yield* Effect.gen(function* () {
          for (let i = 0; i < 45; i += 1) {
            yield* call("ec_lesson_add", {
              text: `InlineCap lesson ${i} keeps 日本語テキスト🚀 with "quotes" and \\backslash\\ ${"ü".repeat(40)}`,
              rootCause: rootCauseFor(i),
              rationale: `Rationale ${i} ${"理由🧪".repeat(30)}`,
              predicted: `Predicted ${i} ${"予測".repeat(40)}`,
              observed: `Observed ${i} ${"観察".repeat(40)}`,
              model: "claude-sonnet-4-5",
              domain: "mcp-inline-caps",
              problemGroup: "lesson-response-budget",
              paths: [`apps/server/src/mcp/toolkits/lesson/inline${i}.ts`],
            });
            yield* TestClock.adjust(Duration.seconds(1));
          }
        }).pipe(Effect.provide(layerFor("codex")));

        for (const [providerInstanceId, capBytes] of [
          ["codex", 16_384],
          ["antigravity", 10_240],
          ["acpRegistry", 7_680],
        ] as const) {
          yield* Effect.gen(function* () {
            const search = yield* call("ec_lesson_search", { query: "inlinecap" });
            const hits = search!.lessons as Array<LessonEntry & { rootCause?: string }>;
            expect(jsonBytes(search)).toBeLessThanOrEqual(capBytes);
            expect(search!.root).toBe(realRoot);
            expect(hits.length).toBeGreaterThan(0);
            expect(hits.length).toBeLessThan(40);
            for (const hit of hits) {
              const index = Number(/InlineCap lesson (\d+)/.exec(hit.text)?.[1]);
              expect(hit.rootCause).toBe(rootCauseFor(index));
              expect(typeof hit.updatedAt).toBe("string");
              expect(hit.occurrences).toBe(1);
            }

            const defaulted = yield* call("ec_lesson_read", { force: true });
            const defaultedLessons = defaulted!.lessons as Array<LessonEntry>;
            expect(defaulted!.truncated).toBe(true);
            expect(defaultedLessons.length).toBeGreaterThan(0);
            if (providerInstanceId === "codex") {
              expect(jsonBytes(defaultedLessons)).toBeGreaterThan(16_384);
              expect(jsonBytes(defaultedLessons)).toBeLessThanOrEqual(32_768);
            } else {
              expect(jsonBytes(defaulted)).toBeLessThanOrEqual(capBytes);
              const oversized = yield* call("ec_lesson_read", { force: true, maxBytes: 65_536 });
              expect(jsonBytes(oversized)).toBeLessThanOrEqual(capBytes);
              expect(oversized).toEqual(defaulted);
            }

            const tighter = yield* call("ec_lesson_read", { force: true, maxBytes: 4_096 });
            expect(tighter!.truncated).toBe(true);
            expect(jsonBytes(tighter!.lessons)).toBeLessThanOrEqual(4_096);
            expect((tighter!.lessons as Array<LessonEntry>).length).toBeGreaterThan(0);
            expect((tighter!.lessons as Array<LessonEntry>).length).toBeLessThan(
              defaultedLessons.length,
            );
          }).pipe(Effect.provide(layerFor(providerInstanceId)));
        }

        yield* Effect.gen(function* () {
          const explicit = yield* call("ec_lesson_read", { force: true, maxBytes: 20_000 });
          expect(jsonBytes(explicit!.lessons)).toBeGreaterThan(16_384);
          expect(jsonBytes(explicit!.lessons)).toBeLessThanOrEqual(20_000);
        }).pipe(Effect.provide(layerFor("codex")));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson tools reject unknown roots and list allowed paths", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-root-" });
      const realRoot = yield* fs.realPath(workspaceRoot);
      const outsider = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-outsider-" });
      const realOutsider = yield* fs.realPath(outsider);

      yield* pinClock;
      yield* Effect.gen(function* () {
        const denied = yield* callWithFailure("ec_lesson_read", { root: realOutsider });
        expect(denied).toMatchObject({ code: "invalid_request" });
        expect(String(denied?.message)).toContain(realRoot);
        expect(yield* fs.exists(path.join(realOutsider, ".agents", "lessons.md"))).toBe(false);
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson tools accept delegated worktree roots and reject unrelated paths", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-team-" });
      const realRoot = yield* fs.realPath(workspaceRoot);
      const worktreeRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-wt-" });
      const realWorktree = yield* fs.realPath(worktreeRoot);
      const outsider = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-outside-" });
      const realOutsider = yield* fs.realPath(outsider);

      const shells = {
        [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
        [childThreadId]: {
          ...liveThreadShell(childThreadId),
          projectId,
          worktreePath: realWorktree,
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        },
      };

      yield* pinClock;
      yield* Effect.gen(function* () {
        const added = yield* callWithFailure("ec_lesson_add", {
          root: realWorktree,
          text: "Delegated worktree lesson entry",
        });
        expect(added).toMatchObject({ code: "invalid_request" });
        expect((yield* call("ec_lesson_read", { root: realWorktree }))?.lessons).toEqual([]);

        const denied = yield* callWithFailure("ec_lesson_read", { root: realOutsider });
        expect(denied).toMatchObject({ code: "invalid_request" });
      }).pipe(
        Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot, shells })),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("additional workspace roots without a project registration stay seed-only", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-primary-" });
      const extraRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-extra-" });
      const realPrimary = yield* fs.realPath(workspaceRoot);
      const realExtra = yield* fs.realPath(extraRoot);

      yield* pinClock;
      yield* Effect.gen(function* () {
        yield* call("ec_lesson_add", { text: "Primary root lesson entry" });
        const extra = yield* callWithFailure("ec_lesson_add", {
          root: realExtra,
          text: "Extra root lesson entry",
        });
        expect(extra).toMatchObject({ code: "invalid_request" });
        expect((yield* call("ec_lesson_read", {}))?.lessons).toHaveLength(1);
        expect((yield* call("ec_lesson_read", { root: realExtra }))?.lessons).toEqual([]);
        expect(yield* fs.exists(path.join(realPrimary, ".agents", "lessons.md"))).toBe(false);
        expect(yield* fs.exists(path.join(realExtra, ".agents", "lessons.md"))).toBe(false);
      }).pipe(
        Effect.provide(
          makeLayer({
            callerId: parentThreadId,
            workspaceRoot: realPrimary,
            serverSettings: {
              ...DEFAULT_SERVER_SETTINGS,
              additionalWorkspaceRoots: [realExtra],
            },
          }),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add rejects single-word lessons, path-only lessons, and AGENTS.md duplicates",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-reject-" });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const standingRule = "Never commit secrets to the repository";
        yield* fs.writeFileString(path.join(realRoot, "AGENTS.md"), `# Rules\n\n${standingRule}\n`);

        yield* pinClock;
        yield* Effect.gen(function* () {
          const word = yield* callWithFailure("ec_lesson_add", { text: "secrets" });
          expect(word).toMatchObject({ code: "invalid_request" });

          const pathOnly = yield* callWithFailure("ec_lesson_add", {
            text: "C:\\Program Files\\App",
          });
          expect(pathOnly).toMatchObject({ code: "invalid_request" });

          const duplicateRule = yield* callWithFailure("ec_lesson_add", { text: standingRule });
          expect(duplicateRule).toMatchObject({ code: "invalid_request" });

          expect(yield* fs.exists(path.join(realRoot, ".agents", "lessons.md"))).toBe(false);
          const agents = yield* fs.readFileString(path.join(realRoot, "AGENTS.md"));
          expect(agents).toContain(standingRule);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add advertises checklistItemId and validates 1-10 sentence rules for checklist-linked lessons",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        expect(advertisedJsonSchema(LessonToolkit.tools.ec_lesson_add).properties).toMatchObject({
          checklistItemId: { type: "string", maxLength: 128 },
        });

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-lesson-distill-sentences-",
        });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(realRoot, { prefix: "ec-lesson-distill-state-" }),
          ),
        );
        const scope = yield* teamScratchpadScope(parentThreadId).pipe(Effect.provide(configLayer));
        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            { id: "slice-1", text: "Distill retry constraint", status: "in_progress" },
            { id: "slice-2", text: "Distill ten-sentence constraint", status: "in_progress" },
          ],
        });

        const tenSentences = Array.from(
          { length: 10 },
          (_, index) => `Rule ${index + 1} applies cleanly.`,
        ).join(" ");
        const elevenSentences = `${tenSentences} Rule 11 exceeds cap.`;

        yield* pinClock;
        yield* Effect.gen(function* () {
          const tooLong = yield* callWithFailure("ec_lesson_add", {
            checklistItemId: "slice-1",
            text: elevenSentences,
          });
          expect(tooLong).toEqual({
            code: "invalid_request",
            message:
              "Checklist-linked lessons must be concise 1-10 sentence rules (got 11 sentences).",
          });
          expect(yield* fs.exists(path.join(realRoot, ".agents", "lessons.md"))).toBe(false);

          const blankId = yield* callWithFailure("ec_lesson_add", {
            checklistItemId: "   ",
            text: "Keep checklist ids non-empty when linking lessons.",
          });
          expect(blankId).toMatchObject({ code: "invalid_request" });

          const missingId = yield* callWithFailure("ec_lesson_add", {
            checklistItemId: "does-not-exist",
            text: "Verify checklist item exists before writing lessons.",
          });
          expect(missingId).toMatchObject({ code: "invalid_request" });
          expect(yield* fs.exists(path.join(realRoot, ".agents", "lessons.md"))).toBe(false);

          const acceptedTen = yield* call("ec_lesson_add", {
            checklistItemId: "slice-2",
            text: tenSentences,
          });
          const tenLesson = acceptedTen?.lesson as LessonEntry | undefined;
          expect(acceptedTen).toMatchObject({
            root: realRoot,
            deduplicated: false,
            checklistItemId: "slice-2",
          });
          expect(tenLesson?.id).toMatch(/^[0-9a-f]{8}$/);

          const accepted = yield* call("ec_lesson_add", {
            checklistItemId: "slice-1",
            text: "Handle e.g. apps/server/src/handlers.ts and `a. b. c.` (i.e. v1.2.3 config) cleanly. Always run `vp test run` before settling.",
          });
          const lesson = accepted?.lesson as LessonEntry | undefined;
          expect(accepted).toMatchObject({
            root: realRoot,
            deduplicated: false,
            checklistItemId: "slice-1",
          });
          expect(lesson?.id).toMatch(/^[0-9a-f]{8}$/);

          const checklist = yield* readTeamChecklist(scope);
          expect(checklist.items[0]).toMatchObject({
            id: "slice-1",
            lessonDistillationStatus: "distilled",
            distilledLessonId: lesson!.id,
          });
          expect(checklist.items[1]).toMatchObject({
            id: "slice-2",
            lessonDistillationStatus: "distilled",
            distilledLessonId: tenLesson!.id,
          });
        }).pipe(
          Effect.provide(
            makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot, configLayer }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add reuses exact and near-duplicate lesson IDs while linking distilledLessonId on the checklist item",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-lesson-distill-dedupe-",
        });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(realRoot, { prefix: "ec-lesson-dedupe-state-" }),
          ),
        );
        const scope = yield* teamScratchpadScope(parentThreadId).pipe(Effect.provide(configLayer));
        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            { id: "slice-exact", text: "Exact duplicate distillation", status: "in_progress" },
            { id: "slice-near", text: "Near duplicate distillation", status: "in_progress" },
          ],
        });

        yield* pinClock;
        yield* Effect.gen(function* () {
          const initial = yield* call("ec_lesson_add", {
            text: "Run scoped verification before settling `teamScratchpadStore.ts`.",
          });
          const initialLesson = initial?.lesson as LessonEntry | undefined;
          expect(initialLesson).toBeDefined();
          const originalId = initialLesson!.id;

          const exactReuse = yield* call("ec_lesson_add", {
            checklistItemId: "slice-exact",
            text: "Run scoped verification before settling `teamScratchpadStore.ts`.",
          });
          expect(exactReuse).toMatchObject({
            deduplicated: true,
            checklistItemId: "slice-exact",
            lesson: { id: originalId, occurrences: 2 },
          });

          const nearReuse = yield* call("ec_lesson_add", {
            checklistItemId: "slice-near",
            text: "run the scoped verification before settling `teamScratchpadStore.ts`",
          });
          expect(nearReuse).toMatchObject({
            deduplicated: true,
            checklistItemId: "slice-near",
            lesson: { id: originalId, occurrences: 3 },
          });

          const checklist = yield* readTeamChecklist(scope);
          expect(checklist.items.find((item) => item.id === "slice-exact")).toMatchObject({
            lessonDistillationStatus: "distilled",
            distilledLessonId: originalId,
          });
          expect(checklist.items.find((item) => item.id === "slice-near")).toMatchObject({
            lessonDistillationStatus: "distilled",
            distilledLessonId: originalId,
          });
        }).pipe(
          Effect.provide(
            makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot, configLayer }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add falls back to active delegated checklistItemId and handles removed inferred items gracefully",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-lesson-distill-inferred-",
        });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(realRoot, { prefix: "ec-lesson-inferred-state-" }),
          ),
        );
        const scope = yield* teamScratchpadScope(parentThreadId).pipe(Effect.provide(configLayer));
        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [{ id: "delegated-item", text: "Active delegated slice", status: "in_progress" }],
        });
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make("node:delegated-task:lesson-1"),
          childThreadId,
          checklistItemId: "delegated-item",
          ownerRole: "coder",
          baseSha: null,
          root: realRoot,
        });

        yield* pinClock;
        yield* Effect.gen(function* () {
          const rejected = yield* callWithFailure("ec_lesson_add", {
            text: Array.from({ length: 11 }, (_, index) => `Sentence ${index + 1} fails.`).join(
              " ",
            ),
          });
          expect(rejected).toEqual({
            code: "invalid_request",
            message:
              "Checklist-linked lessons must be concise 1-10 sentence rules (got 11 sentences).",
          });

          const linked = yield* call("ec_lesson_add", {
            text: "Keep delegated `checklistItemId` fallback scoped to unsettled tasks. Record the resulting ID on the checklist item.",
          });
          const lesson = linked?.lesson as LessonEntry;
          expect(linked).toMatchObject({
            deduplicated: false,
            checklistItemId: "delegated-item",
          });

          const checklist = yield* readTeamChecklist(scope);
          expect(checklist.items[0]).toMatchObject({
            id: "delegated-item",
            lessonDistillationStatus: "distilled",
            distilledLessonId: lesson.id,
          });

          // Remove the checklist item and confirm the inferred fallback degrades gracefully.
          yield* mutateTeamChecklist(scope, {
            action: "clear",
            expectedRevision: checklist.revision,
          });
          const afterRemoval = yield* call("ec_lesson_add", {
            text: "Removed inferred checklist items should not block recording lessons.",
          });
          expect(afterRemoval).toMatchObject({
            root: realRoot,
            deduplicated: false,
          });
          expect(afterRemoval).not.toHaveProperty("checklistItemId");
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: childThreadId,
              subagent: true,
              workspaceRoot: realRoot,
              configLayer,
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_add unlocks enforceEvidenceGate completion after more than one verification retry",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-lesson-distill-unlock-",
        });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(realRoot, { prefix: "ec-lesson-unlock-state-" }),
          ),
        );
        const scope = yield* teamScratchpadScope(parentThreadId).pipe(Effect.provide(configLayer));
        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [{ id: "retry-item", text: "Fix flaky schema decode", status: "in_progress" }],
        });
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make("node:delegated-task:lesson-unlock"),
          childThreadId,
          checklistItemId: "retry-item",
          ownerRole: "coder",
          baseSha: null,
          root: realRoot,
        });

        yield* recordChecklistVerificationAttempt(scope, {
          id: "retry-item",
          passed: false,
          rootErrorSignature: "TS2322: type mismatch in handlers.ts",
        });
        yield* recordChecklistVerificationAttempt(scope, {
          id: "retry-item",
          passed: false,
          rootErrorSignature: "TS2345: schema mismatch in tools.ts",
        });
        const passingEvidence = {
          kind: "test" as const,
          command: "vp test run apps/server/src/mcp/toolkits/lesson/handlers.test.ts",
          passed: true,
          summary: "All tests passed",
          recordedAt: PINNED_ISO,
        };
        yield* recordChecklistVerificationAttempt(scope, {
          id: "retry-item",
          passed: true,
          evidence: passingEvidence,
        });

        const blockedExit = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id: "retry-item",
            status: "completed",
            enforceEvidenceGate: true,
          }),
        );
        expect(Exit.isFailure(blockedExit)).toBe(true);

        yield* pinClock;
        const added = yield* call("ec_lesson_add", {
          text: "Always align Schema.Struct fields in `tools.ts` with handler return types. Run package typecheck after editing tool schemas.",
        }).pipe(
          Effect.provide(
            makeLayer({
              callerId: childThreadId,
              subagent: true,
              workspaceRoot: realRoot,
              configLayer,
            }),
          ),
        );
        const lesson = added?.lesson as LessonEntry;
        expect(added).toMatchObject({
          checklistItemId: "retry-item",
          deduplicated: false,
        });

        const completed = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "retry-item",
          status: "completed",
          enforceEvidenceGate: true,
        });
        expect(completed.items[0]).toMatchObject({
          id: "retry-item",
          status: "completed",
          verificationRetryCount: 2,
          lessonDistillationStatus: "distilled",
          distilledLessonId: lesson.id,
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_lesson_read aligns schema and runtime limit/maxBytes boundaries, defaults, UTF-8 truncation, and 500-char text cap",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const shortRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-limit-short-" }),
        );
        const multibyteRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-limit-utf8-" }),
        );
        const addRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-lesson-text-cap-" }),
        );

        const buildLessonsDoc = (count: number, makeText: (index: number) => string) => {
          const lines = ["## 2026-11-18", ""];
          for (let i = 1; i <= count; i += 1) {
            const id = i.toString(16).padStart(8, "0");
            const updatedAt = DateTime.formatIso(DateTime.makeUnsafe(PINNED_TIME + i * 1_000));
            lines.push(`- ${id} ${makeText(i)}`);
            lines.push(`  <!-- ec_lesson: {"updatedAt":"${updatedAt}","occurrences":1} -->`);
          }
          return `${lines.join("\n")}\n`;
        };

        const callSchemaRejection = (name: ToolName, params: Record<string, unknown>) =>
          Effect.exit(call(name, params)).pipe(
            Effect.map((exit) => {
              expect(Exit.isFailure(exit)).toBe(true);
              if (Exit.isSuccess(exit)) return "";
              const error = Cause.squash(exit.cause);
              expect(AiError.isAiError(error)).toBe(true);
              if (AiError.isAiError(error)) {
                expect(error.reason._tag).toBe("ToolParameterValidationError");
                return error.reason.message;
              }
              return String(error);
            }),
          );

        const callRawHandlerFailure = (name: ToolName, params: Record<string, unknown>) =>
          Effect.gen(function* () {
            const ctx = yield* Effect.context<never>();
            const entry = ctx.mapUnsafe.get(LessonToolkit.tools[name].id) as
              | {
                  readonly handler: (
                    input: Record<string, unknown>,
                  ) => Effect.Effect<unknown, OrchestratorMcpFailure>;
                }
              | undefined;
            expect(entry).toBeDefined();
            const exit = yield* Effect.exit(entry!.handler(params));
            if (Exit.isSuccess(exit)) {
              return exit.value;
            }
            const error = Cause.squash(exit.cause);
            return isOrchestratorMcpFailure(error)
              ? ({ code: error.code, message: error.message } satisfies Record<string, unknown>)
              : ({ code: "unexpected", message: String(error) } satisfies Record<string, unknown>);
          });

        yield* fs.makeDirectory(path.join(shortRoot, ".agents"), { recursive: true });
        yield* fs.writeFileString(
          path.join(shortRoot, ".agents", "lessons.md"),
          buildLessonsDoc(105, (i) => `Short lesson entry ${String(i).padStart(3, "0")}.`),
        );

        const multibyteSuffix = "日本語🚀".repeat(55);
        const multibyteTexts = new Map<string, string>();
        yield* fs.makeDirectory(path.join(multibyteRoot, ".agents"), { recursive: true });
        yield* fs.writeFileString(
          path.join(multibyteRoot, ".agents", "lessons.md"),
          buildLessonsDoc(100, (i) => {
            const id = i.toString(16).padStart(8, "0");
            const text = `UTF8 lesson ${String(i).padStart(3, "0")} ${multibyteSuffix}`;
            multibyteTexts.set(id, text);
            return text;
          }),
        );

        const decodeRead = Schema.decodeUnknownEffect(
          LessonToolkit.tools.ec_lesson_read.parametersSchema,
        );
        for (const valid of [
          {},
          { limit: 1 },
          { limit: 60 },
          { limit: 100 },
          { maxBytes: 2 },
          { maxBytes: 256 },
          { maxBytes: 32_768 },
          { maxBytes: 65_536 },
        ]) {
          expect(Exit.isSuccess(yield* Effect.exit(decodeRead(valid)))).toBe(true);
        }
        for (const invalid of [
          { limit: 0 },
          { limit: 101 },
          { maxBytes: 1 },
          { maxBytes: 65_537 },
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(decodeRead(invalid)))).toBe(true);
        }

        yield* pinClock;
        yield* Effect.gen(function* () {
          const defaulted = yield* call("ec_lesson_read", {});
          const defaultedLessons = defaulted?.lessons as Array<{ id: string; text: string }>;
          expect(defaultedLessons).toHaveLength(60);
          expect(defaulted?.truncated).toBe(true);
          expect(defaultedLessons[0]?.id).toBe((46).toString(16).padStart(8, "0"));
          expect(defaultedLessons.at(-1)?.id).toBe((105).toString(16).padStart(8, "0"));

          const one = yield* call("ec_lesson_read", { limit: 1 });
          expect(one?.lessons).toHaveLength(1);
          expect(one?.truncated).toBe(true);

          const sixty = yield* call("ec_lesson_read", { limit: 60, force: true });
          expect(sixty?.lessons).toHaveLength(60);
          expect(sixty?.truncated).toBe(true);

          const hundred = yield* call("ec_lesson_read", { limit: 100 });
          expect(hundred?.lessons).toHaveLength(100);
          expect(hundred?.truncated).toBe(true);

          expect(yield* callSchemaRejection("ec_lesson_read", { limit: 0 })).toContain("1");
          expect(yield* callSchemaRejection("ec_lesson_read", { limit: 101 })).toContain("100");
          expect(yield* callRawHandlerFailure("ec_lesson_read", { limit: 0 })).toEqual({
            code: "invalid_request",
            message: "Lesson read limit must be between 1 and 100.",
          });
          expect(yield* callRawHandlerFailure("ec_lesson_read", { limit: 101 })).toEqual({
            code: "invalid_request",
            message: "Lesson read limit must be between 1 and 100.",
          });

          expect(yield* callSchemaRejection("ec_lesson_read", { maxBytes: 1 })).toContain("2");
          expect(yield* callRawHandlerFailure("ec_lesson_read", { maxBytes: 1 })).toEqual({
            code: "invalid_request",
            message: "Lesson read maxBytes must be between 2 and 65536.",
          });
          expect(yield* call("ec_lesson_read", { maxBytes: 2 })).toEqual({
            lessons: [],
            truncated: true,
          });
          const small = yield* call("ec_lesson_read", { maxBytes: 256 });
          const smallLessons = small?.lessons as Array<{ id: string; text: string }>;
          expect(smallLessons.length).toBeGreaterThan(0);
          expect(small?.truncated).toBe(true);
          expect(Buffer.byteLength(JSON.stringify(smallLessons), "utf8")).toBeLessThanOrEqual(256);

          expect(yield* callSchemaRejection("ec_lesson_read", { maxBytes: 65_537 })).toContain(
            "65536",
          );
          expect(yield* callRawHandlerFailure("ec_lesson_read", { maxBytes: 65_537 })).toEqual({
            code: "invalid_request",
            message: "Lesson read maxBytes must be between 2 and 65536.",
          });
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: shortRoot })));

        yield* Effect.gen(function* () {
          const defaulted = yield* call("ec_lesson_read", {});
          const defaultedLessons = defaulted?.lessons as Array<{
            id: string;
            date: string;
            text: string;
          }>;
          const defaultedBytes = Buffer.byteLength(JSON.stringify(defaultedLessons), "utf8");
          expect(defaulted?.truncated).toBe(true);
          expect(defaultedLessons.length).toBeGreaterThan(0);
          expect(defaultedLessons.length).toBeLessThan(60);
          expect(defaultedBytes).toBeGreaterThan(16_384);
          expect(defaultedBytes).toBeLessThanOrEqual(32_768);

          const explicitDefaultBytes = yield* call("ec_lesson_read", {
            limit: 100,
            maxBytes: 32_768,
          });
          expect(explicitDefaultBytes).toEqual(defaulted);

          const maxCap = yield* call("ec_lesson_read", { limit: 100, maxBytes: 65_536 });
          const maxCapLessons = maxCap?.lessons as Array<{
            id: string;
            date: string;
            text: string;
          }>;
          const maxCapBytes = Buffer.byteLength(JSON.stringify(maxCapLessons), "utf8");
          expect(maxCap?.truncated).toBe(true);
          expect(maxCapLessons.length).toBeGreaterThan(defaultedLessons.length);
          expect(maxCapBytes).toBeGreaterThan(32_768);
          expect(maxCapBytes).toBeLessThanOrEqual(65_536);

          for (const entry of maxCapLessons) {
            expect(entry.text).toBe(multibyteTexts.get(entry.id));
            expect(entry.text).not.toContain("\uFFFD");
          }

          const nextDroppedId = (100 - maxCapLessons.length).toString(16).padStart(8, "0");
          const nextDroppedEntry = {
            id: nextDroppedId,
            date: "2026-11-18",
            text: multibyteTexts.get(nextDroppedId)!,
          };
          expect(
            Buffer.byteLength(JSON.stringify([nextDroppedEntry, ...maxCapLessons]), "utf8"),
          ).toBeGreaterThan(65_536);
        }).pipe(
          Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: multibyteRoot })),
        );

        const decodeAdd = Schema.decodeUnknownEffect(
          LessonToolkit.tools.ec_lesson_add.parametersSchema,
        );
        const exact500 = `Keep text cap ${"a".repeat(500 - "Keep text cap ".length)}`;
        const over500 = `${exact500}b`;
        expect(exact500).toHaveLength(500);
        expect(over500).toHaveLength(501);
        expect(Exit.isSuccess(yield* Effect.exit(decodeAdd({ text: exact500 })))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(decodeAdd({ text: over500 })))).toBe(true);

        yield* Effect.gen(function* () {
          const accepted = yield* call("ec_lesson_add", { text: exact500 });
          expect(accepted?.lesson).toMatchObject({ text: exact500 });
          expect(yield* callSchemaRejection("ec_lesson_add", { text: over500 })).toContain("500");
          expect(yield* callRawHandlerFailure("ec_lesson_add", { text: over500 })).toEqual({
            code: "invalid_request",
            message: "Lesson text must be 1 to 500 characters after trimming.",
          });
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: addRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
