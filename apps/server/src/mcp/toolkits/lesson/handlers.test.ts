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
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import {
  LessonMutationGate,
  LessonMutationQueue,
  lessonIdForText,
  normalizeLessonText,
  type LessonEntry,
} from "./handlers.ts";
import * as LessonHandlers from "./handlers.ts";
import { LessonToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:lesson");
const parentThreadId = ThreadId.make("thread:lesson-parent");
const childThreadId = ThreadId.make("thread:lesson-child");
const projectId = ProjectId.make("project:lesson");
const PINNED_TIME = Date.UTC(2026, 10, 18, 18, 0, 0);
const PINNED_ISO = DateTime.formatIso(DateTime.makeUnsafe(PINNED_TIME));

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
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: callerId ? `provider:${callerId}` : "anonymous",
  thread:
    callerId === undefined
      ? undefined
      : {
          threadId: callerId,
          providerSessionId: `provider:${callerId}`,
          providerInstanceId: ProviderInstanceId.make("codex"),
          subagent,
        },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

const makeLayer = (input: {
  readonly callerId?: ThreadId;
  readonly subagent?: boolean;
  readonly workspaceRoot: string;
  readonly shells?: Readonly<Record<string, OrchestrationV2ThreadShell>>;
  readonly serverSettings?: ServerSettingsModel;
  readonly projects?: Readonly<Record<string, Project>>;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly mutationGate?: Effect.Effect<void>;
  readonly mutationQueue?: Effect.Effect<void>;
  readonly onGetThreadShell?: (id: ThreadId) => void;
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
  const baseServices = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(VcsProcess.VcsProcess, VcsProcess.VcsProcess.of({ run: notGit })),
    Layer.succeed(
      McpInvocationContext.McpInvocationContext,
      makeInvocationScope(input.callerId, input.subagent ?? false),
    ),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: ((id: ThreadId) => {
        input.onGetThreadShell?.(id);
        return Effect.succeed(shells[id] ?? null);
      }) as never,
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
          expect(result).toEqual({ lessons: [], truncated: false });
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
        expect(added).toEqual({
          root: realRoot,
          deduplicated: false,
          lesson: {
            id: lessonIdForText(normalized),
            date: "2026-11-18",
            text: normalized,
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
            },
          ],
          truncated: false,
        });

        const onDisk = yield* fs.readFileString(path.join(realRoot, ".agents", "lessons.md"));
        expect(onDisk).toContain("## 2026-11-18");
        expect(onDisk).toContain(`- ${lessonIdForText(normalized)} ${normalized}`);
        expect(onDisk).toContain(
          `  <!-- ec_lesson: {"updatedAt":"${PINNED_ISO}","occurrences":1} -->`,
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
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-dup-" });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const text = "Duplicate lesson should stay idempotent";

        yield* pinClock;
        yield* Effect.gen(function* () {
          const first = yield* call("ec_lesson_add", { text });
          yield* TestClock.adjust(Duration.hours(2));
          const laterIso = DateTime.formatIso(
            DateTime.makeUnsafe(PINNED_TIME + 2 * 60 * 60 * 1_000),
          );

          const second = yield* call("ec_lesson_add", { text: `  ${text}  ` });
          expect(second).toEqual({
            root: realRoot,
            deduplicated: true,
            lesson: {
              ...(first!.lesson as LessonEntry),
              updatedAt: laterIso,
              occurrences: 2,
            },
          });

          const read = yield* call("ec_lesson_read", {});
          const { id, date, text: lessonText } = second!.lesson as LessonEntry;
          expect(read).toEqual({
            lessons: [{ id, date, text: lessonText }],
            truncated: false,
          });

          const onDisk = yield* fs.readFileString(path.join(realRoot, ".agents", "lessons.md"));
          const bullets = onDisk.split("\n").filter((line) => line.startsWith("- "));
          expect(bullets).toHaveLength(1);
          expect(onDisk).toContain(
            `  <!-- ec_lesson: {"updatedAt":"${laterIso}","occurrences":2} -->`,
          );
        }).pipe(Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_lesson_add validates live caller even on an exact duplicate hit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-dead-" });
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
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-near-" });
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
              updatedAt: laterIso,
              occurrences: 2,
            },
          });

          // Ambiguous near-duplicate candidates must never merge; exact match still wins.
          const lessonsPath = path.join(realRoot, ".agents", "lessons.md");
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
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-neg-" });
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
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-legacy-" });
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
          expect(onDisk).toContain("## 2026-11-18\n\n- ");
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
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-bounds-" });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const asReadEntry = ({ id, date, text }: LessonEntry) => ({ id, date, text });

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
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-race-" });
        const realRoot = yield* fs.realPath(workspaceRoot);
        const alternateRootForm = `${realRoot.replaceAll("\\", "/")}/`;

        const firstHeld = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const secondQueued = yield* Deferred.make<void>();
        const secondEntered = yield* Deferred.make<void>();
        const seenCallers = new Set<ThreadId>();

        const parentDupLayer = makeLayer({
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
          path.join(realRoot, ".agents", "lessons.md"),
        );
        expect(onDiskAfterDup.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(1);

        // 2) Concurrent distinct writes across separate layers on the same root must keep both entries with no lost update.
        const distinctHeld = yield* Deferred.make<void>();
        const releaseDistinct = yield* Deferred.make<void>();
        const distinctQueued = yield* Deferred.make<void>();
        const distinctEntered = yield* Deferred.make<void>();

        const parentDistinctLayer = makeLayer({
          callerId: parentThreadId,
          workspaceRoot: realRoot,
          mutationGate: Effect.gen(function* () {
            yield* Deferred.succeed(distinctHeld, undefined);
            yield* Deferred.await(releaseDistinct);
          }),
        });
        const childDistinctLayer = makeLayer({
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

        const read = yield* call("ec_lesson_read", {}).pipe(
          Effect.provide(makeLayer({ callerId: parentThreadId, workspaceRoot: realRoot })),
        );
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
        const primary = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-lock-a-" });
        const secondary = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lesson-lock-b-" });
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

          // Distinct root B must succeed immediately without waiting for root A.
          const secondaryRes = yield* call("ec_lesson_add", {
            root: realSecondary,
            text: "Unblocked lesson on secondary root",
          });
          expect(secondaryRes).toMatchObject({
            root: realSecondary,
            deduplicated: false,
          });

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

          const entriesAfterFailure = yield* fs.readDirectory(`${realPrimary}/.agents`);
          expect(entriesAfterFailure).toEqual(["lessons.md"]);

          const succeeded = yield* call("ec_lesson_add", {
            text: "Subsequent write succeeds after failed publish",
          });
          expect(succeeded).toMatchObject({
            deduplicated: false,
            lesson: { text: "Subsequent write succeeds after failed publish" },
          });

          const entriesAfterSuccess = yield* fs.readDirectory(`${realPrimary}/.agents`);
          expect(entriesAfterSuccess).toEqual(["lessons.md"]);
        }).pipe(Effect.provide(failureLayer));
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
        expect(hits!.lessons).toHaveLength(20);
        expect(
          (hits!.lessons as Array<LessonEntry>).every(
            (lesson) =>
              lesson.text.toLowerCase().includes("searchcap") && !lesson.text.includes("ec_lesson"),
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
        expect(primaryRead!.lessons).toHaveLength(1);
        expect(extraRead!.lessons).toHaveLength(1);
        expect((primaryRead!.lessons as Array<{ text: string }>)[0]?.text).toContain("Primary");
        expect((extraRead!.lessons as Array<{ text: string }>)[0]?.text).toContain("Extra");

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
