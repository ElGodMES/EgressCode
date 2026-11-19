import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type ServerSettings as ServerSettingsModel,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@egresscode/contracts";
import type { Project } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { lessonIdForText, normalizeLessonText } from "./handlers.ts";
import * as LessonHandlers from "./handlers.ts";
import { LessonToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:lesson");
const parentThreadId = ThreadId.make("thread:lesson-parent");
const projectId = ProjectId.make("project:lesson");
const PINNED_TIME = Date.UTC(2026, 10, 18, 18, 0, 0);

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

const makeLayer = (input: {
  readonly callerId?: ThreadId;
  readonly workspaceRoot: string;
  readonly shells?: Readonly<Record<string, OrchestrationV2ThreadShell>>;
  readonly serverSettings?: ServerSettingsModel;
  readonly projects?: Readonly<Record<string, Project>>;
}) => {
  const shells = input.shells ?? {
    [parentThreadId]: { ...liveThreadShell(parentThreadId), projectId },
  };
  return McpToolAccess.HandlersLayer.layer(LessonHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(VcsProcess.VcsProcess, VcsProcess.VcsProcess.of({ run: notGit })),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: input.callerId ? `provider:${input.callerId}` : "anonymous",
          thread:
            input.callerId === undefined
              ? undefined
              : {
                  threadId: input.callerId,
                  providerSessionId: `provider:${input.callerId}`,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  subagent: false,
                },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: ((id: ThreadId) => Effect.succeed(shells[id] ?? null)) as never,
          getProjectThreadRecords: () =>
            Effect.succeed({
              thread: shells[parentThreadId] ?? null,
              runs: [],
              messages: [],
              turnItems: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              checkpoints: [],
              pendingRequests: [],
              subagents: [],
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
      ),
    ),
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

const callWithFailure = (name: ToolName, params: Record<string, unknown>) =>
  call(name, params).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        error instanceof OrchestratorMcpFailure
          ? ({ code: error.code, message: error.message } satisfies Record<string, unknown>)
          : { code: "unexpected", message: String(error) },
      ),
    ),
  );

const pinClock = Effect.gen(function* () {
  yield* TestClock.adjust(Duration.millis(PINNED_TIME));
});

it.effect(
  "ec_lesson_read on a missing file returns empty lessons and does not create .agents",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-empty-" });
        const realRoot = yield* fs.realPath(workspaceRoot);

        yield* pinClock;
        yield* Effect.gen(function* () {
          const result = yield* call("ec_lesson_read", {});
          expect(result).toMatchObject({ root: realRoot, lessons: [] });
          expect(yield* fs.exists(path.join(realRoot, ".agents"))).toBe(false);
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson_add appends under today's UTC date and a read returns it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-add-" });
      const realRoot = yield* fs.realPath(workspaceRoot);
      const text = "Always run validate-js after editing Web JS";

      yield* pinClock;
      yield* Effect.gen(function* () {
        const added = yield* call("ec_lesson_add", { text });
        const normalized = normalizeLessonText(text);
        expect(added).toMatchObject({
          root: realRoot,
          lesson: {
            id: lessonIdForText(normalized),
            date: "2026-11-18",
            text: normalized,
          },
        });

        const read = yield* call("ec_lesson_read", {});
        expect(read?.lessons).toEqual([added!.lesson]);

        const onDisk = yield* fs.readFileString(path.join(realRoot, ".agents", "lessons.md"));
        expect(onDisk).toContain("## 2026-11-18");
        expect(onDisk).toContain(`- ${lessonIdForText(normalized)} ${normalized}`);
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson_add returns an existing lesson on duplicate text without writing twice", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-dup-" });
      const realRoot = yield* fs.realPath(workspaceRoot);
      const text = "Duplicate lesson should stay idempotent";

      yield* pinClock;
      yield* Effect.gen(function* () {
        const first = yield* call("ec_lesson_add", { text });
        const second = yield* call("ec_lesson_add", { text: `  ${text}  ` });
        expect(second).toEqual(first);

        const read = yield* call("ec_lesson_read", {});
        expect(read?.lessons).toHaveLength(1);

        const onDisk = yield* fs.readFileString(path.join(realRoot, ".agents", "lessons.md"));
        const bullets = onDisk.split("\n").filter((line) => line.startsWith("- "));
        expect(bullets).toHaveLength(1);
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson_search matches case-insensitively and caps at 20 hits", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const workspaceRoot = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-lesson-search-" })),
      );
      const realRoot = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.realPath(workspaceRoot)),
      );

      yield* pinClock;
      yield* Effect.gen(function* () {
        for (let i = 0; i < 25; i += 1) {
          yield* call("ec_lesson_add", { text: `SearchCAP token lesson number ${i}` });
        }
        const hits = yield* call("ec_lesson_search", { query: "searchcap" });
        expect(hits).not.toBeNull();
        expect(hits.lessons).toHaveLength(20);
        expect(
          (hits.lessons as Array<{ text: string }>).every((lesson) =>
            lesson.text.toLowerCase().includes("searchcap"),
          ),
        ).toBe(true);
      }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson tools reject unknown roots and list allowed paths", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-root-" });
      const realRoot = yield* fs.realPath(workspaceRoot);
      const outsider = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-outsider-" });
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

it.effect("lessons stay in separate files per allowed workspace root", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-primary-" });
      const extraRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-extra-" });
      const realPrimary = yield* fs.realPath(workspaceRoot);
      const realExtra = yield* fs.realPath(extraRoot);

      yield* pinClock;
      yield* Effect.gen(function* () {
        yield* call("ec_lesson_add", { text: "Primary root lesson entry" });
        yield* call("ec_lesson_add", { root: realExtra, text: "Extra root lesson entry" });

        const primaryRead = yield* call("ec_lesson_read", {});
        const extraRead = yield* call("ec_lesson_read", { root: realExtra });
        expect(primaryRead).not.toBeNull();
        expect(extraRead).not.toBeNull();
        expect(primaryRead.lessons).toHaveLength(1);
        expect(extraRead.lessons).toHaveLength(1);
        expect((primaryRead.lessons as Array<{ text: string }>)[0]?.text).toContain("Primary");
        expect((extraRead.lessons as Array<{ text: string }>)[0]?.text).toContain("Extra");

        const primaryDisk = yield* fs.readFileString(
          path.join(realPrimary, ".agents", "lessons.md"),
        );
        const extraDisk = yield* fs.readFileString(path.join(realExtra, ".agents", "lessons.md"));
        expect(primaryDisk).toContain("Primary root");
        expect(extraDisk).toContain("Extra root");
        expect(primaryDisk).not.toContain("Extra root");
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
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-reject-" });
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
