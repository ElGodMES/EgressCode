import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import {
  computeProjectLessonContentHash,
  LessonMutationGate,
  LessonMutationQueue,
  mutateProjectLessonOverlay,
  ProjectLessonOverlayAccessError,
  ProjectLessonOverlayConflictError,
  ProjectLessonOverlayIoError,
  type ProjectLessonOverlayError,
  readProjectLessonOverlay,
  readProjectLessonsSnapshot,
  resolveProjectLessonSeedPath,
  resolveRegisteredProjectLessonOverlay,
  withProjectLessonOverlayLock,
  writeProjectLessonOverlay,
} from "./projectLessonOverlay.ts";
import {
  applyLessonInsert,
  applyLessonRemove,
  applyLessonUpdate,
  applyLessonUpsert,
  computeRegisteredProjectLessonOverlayPath,
  formatLessonBulletLine,
  formatLessonMetadataLine,
  lessonIdForText,
  mergeLessonExtraMetadata,
  mergeProjectLessons,
  normalizeLessonText,
  parseLessonMetadata,
  parseLessonsDocument,
  parseLessonSimMetadata,
  resolveRegisteredProjectLessonPath,
  sha256Hex,
  type LessonEntry,
} from "./projectLessonStorage.ts";
import * as LessonHandlers from "./toolkits/lesson/handlers.ts";
import { LessonToolkit } from "./toolkits/lesson/tools.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment:sim-overlay");
const PINNED_ISO = IsoDateTime.make("2026-11-27T12:00:00.000Z");
const PINNED_TIME = Date.parse(PINNED_ISO);
const PROJECT_ID = ProjectId.make("project:sim-overlay");
const OTHER_PROJECT_ID = ProjectId.make("project:sim-overlay-other");
const THREAD_ID = ThreadId.make("thread:sim-overlay");
const isOverlayAccessError = Schema.is(ProjectLessonOverlayAccessError);
const isOverlayConflictError = Schema.is(ProjectLessonOverlayConflictError);
const isOverlayIoError = Schema.is(ProjectLessonOverlayIoError);

const createDirectoryLink = (targetDir: string, linkPath: string) =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "win32") {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.symlink(targetDir, linkPath);
      return;
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make("cmd.exe", ["/d", "/c", "mklink", "/J", linkPath, targetDir], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    );
    expect(exitCode).toBe(ChildProcessSpawner.ExitCode(0));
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

const makeRegistration = (
  projectId: ProjectId,
  workspaceRoot: string,
): ProjectStore.ProjectRow => ({
  projectId,
  workspaceRoot,
  title: "Overlay Test",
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

const makeProjectStoreLayer = (list: () => Effect.Effect<ReadonlyArray<ProjectStore.ProjectRow>>) =>
  Layer.succeed(ProjectStore.ProjectStoreV2, {
    list,
    getById: (id: ProjectId) =>
      list().pipe(
        Effect.map((items) => Option.fromNullishOr(items.find((item) => item.projectId === id))),
      ),
    getByWorkspaceRoot: (workspaceRoot: string) =>
      list().pipe(
        Effect.map((items) =>
          Option.fromNullishOr(items.find((item) => item.workspaceRoot === workspaceRoot)),
        ),
      ),
    upsert: () => Effect.void,
    remove: () => Effect.void,
  } as unknown as ProjectStore.ProjectStoreV2["Service"]);

const makeLessonToolkitLayer = (input: {
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly projectId?: ProjectId;
  readonly registrations?: ReadonlyArray<ProjectStore.ProjectRow>;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly mutationGate?: Effect.Effect<void>;
  readonly mutationQueue?: Effect.Effect<void>;
}) => {
  const projectId = input.projectId ?? PROJECT_ID;
  const registrations = input.registrations ?? [makeRegistration(projectId, input.workspaceRoot)];
  const shell = {
    ...liveThreadShell(THREAD_ID),
    projectId,
  };

  const base = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: ENVIRONMENT_ID,
      requestNamespace: `provider:${THREAD_ID}`,
      thread: {
        threadId: THREAD_ID,
        providerSessionId: `provider:${THREAD_ID}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
        subagent: false,
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: ((id: ThreadId) => Effect.succeed(id === THREAD_ID ? shell : null)) as never,
      getThreadRecords: (id) =>
        Effect.succeed({
          ...idleThreadProjection(id === THREAD_ID ? shell : liveThreadShell(id)),
          messages: [],
          subagents: [],
        }),
      getProjectThreadRecords: (recordInput) =>
        Effect.succeed({
          thread: recordInput.threadId === THREAD_ID ? shell : null,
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
          subagents: [],
          transfers: [],
        } as never),
    }),
    makeProjectStoreLayer(() => Effect.succeed(registrations)),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id: ProjectId) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id: projectId,
                title: "Overlay Test",
                workspaceRoot: input.workspaceRoot,
                scripts: [],
                createdAt: PINNED_ISO,
                updatedAt: PINNED_ISO,
                deletedAt: null,
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                faviconPath: null,
                autoPull: false,
                projectIcon: null,
                pinnedAt: null,
                archivedAt: null,
                hasCustomTitle: false,
              })
            : Option.none(),
        ),
    }),
    Layer.mock(ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        additionalWorkspaceRoots: [],
      }),
    }),
    Layer.succeed(ServerConfig.ServerConfig, {
      stateDir: input.stateDir,
    } as unknown as ServerConfig.ServerConfig["Service"]),
    Layer.succeed(VcsProcess.VcsProcess, VcsProcess.VcsProcess.of({ run: notGit })),
    ...(input.fileSystem === undefined
      ? []
      : [Layer.succeed(FileSystem.FileSystem, input.fileSystem)]),
    ...(input.mutationGate === undefined
      ? []
      : [Layer.succeed(LessonMutationGate, input.mutationGate)]),
    ...(input.mutationQueue === undefined
      ? []
      : [Layer.succeed(LessonMutationQueue, input.mutationQueue)]),
  );

  return McpToolAccess.HandlersLayer.layer(LessonHandlers.layer).pipe(Layer.provideMerge(base));
};

const callLessonTool = (name: keyof typeof LessonToolkit.tools, input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* LessonToolkit;
    const handle = toolkit.handle as unknown as (
      tool: string | number,
      arguments_: Record<string, unknown>,
    ) => Effect.Effect<Stream.Stream<{ readonly result: unknown }>, never>;
    const parts = yield* handle(name, input).pipe(Stream.unwrap, Stream.runCollect);
    return parts.at(-1)?.result as Record<string, unknown> | undefined;
  });

describe("projectLessonStorage metadata codec and dependency boundaries", () => {
  it.effect("keeps metadata codec and overlay primitives below the toolkit dependency graph", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const storageFile = yield* path.fromFileUrl(
        new URL("./projectLessonStorage.ts", import.meta.url),
      );
      const overlayFile = yield* path.fromFileUrl(
        new URL("./projectLessonOverlay.ts", import.meta.url),
      );
      const overlayTestFile = yield* path.fromFileUrl(
        new URL("./projectLessonOverlay.test.ts", import.meta.url),
      );

      for (const file of [storageFile, overlayFile]) {
        const source = yield* fs.readFileString(file);
        expect(source).not.toMatch(/from\s+["'][^"']*toolkits\//);
        expect(source).not.toMatch(/import\(\s*["'][^"']*toolkits\//);
        expect(source).not.toMatch(/from\s+["'][^"']*simMemory\//);
        expect(source).not.toMatch(/import\(\s*["'][^"']*simMemory\//);
      }
      for (const file of [storageFile, overlayFile, overlayTestFile]) {
        const source = yield* fs.readFileString(file);
        expect(source).not.toMatch(/^\s*\/\/\s*@effect-diagnostics.*nodeBuiltinImport/m);
        expect(source).not.toMatch(/^\s*import\b.*from\s+["']node:/m);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("parses seed and stored legacy IDs while preserving absent fields, unknown keys, and other bullets", () => {
    const seedDoc = [
      "# Project Lessons",
      "",
      "## 2026-11-20",
      "",
      "- A1B2C3D4 Uppercase hex seed lesson",
      '  <!-- ec_lesson: {"severity":"high","domain":"testing","customSeedFlag":true} -->',
      "- [B2C3D4E5] Bracketed hex seed lesson",
      "- [legacy-seed-01] Bracketed custom seed lesson",
      "  <!-- unrelated seed comment -->",
      '  <!-- ec_lesson: {"rootCause":"Flaky clock","unknownNested":{"a":1}} -->',
      "* Star bullet without explicit ID",
      "  continued across an indented line.",
      "",
      "## Manual Notes",
      "",
      "- deadbeef Non-dated note kept untouched",
    ].join("\n");

    const parsedSeed = parseLessonsDocument(seedDoc, true);
    expect(parsedSeed.lessons).toHaveLength(4);
    expect(parsedSeed.lessons[0]?.entry).toEqual({
      id: "a1b2c3d4",
      date: "2026-11-20",
      text: "Uppercase hex seed lesson",
      updatedAt: "2026-11-20T00:00:00.000Z",
      occurrences: 1,
      severity: "high",
      extraMetadata: {
        domain: "testing",
        customSeedFlag: true,
      },
    });
    expect(parsedSeed.lessons[0]?.entry).not.toHaveProperty("roles");
    expect(parsedSeed.lessons[0]?.entry).not.toHaveProperty("paths");
    expect(parsedSeed.lessons[0]?.extraMetadata).toEqual({
      domain: "testing",
      customSeedFlag: true,
    });
    expect(parseLessonSimMetadata(parsedSeed.lessons[0]?.rawMetadata)).toEqual({
      domain: "testing",
    });

    expect(parsedSeed.lessons[1]?.entry).toEqual({
      id: "b2c3d4e5",
      date: "2026-11-20",
      text: "Bracketed hex seed lesson",
      updatedAt: "2026-11-20T00:00:00.000Z",
      occurrences: 1,
    });
    expect(parsedSeed.lessons[1]?.rawMetadata).toBeUndefined();
    expect(parsedSeed.lessons[1]?.extraMetadata).toBeUndefined();
    expect(parseLessonSimMetadata(parsedSeed.lessons[1]?.rawMetadata)).toEqual({});

    expect(parsedSeed.lessons[2]?.entry.id).toBe("legacy-seed-01");
    expect(parsedSeed.lessons[2]?.extraMetadata).toEqual({
      rootCause: "Flaky clock",
      unknownNested: { a: 1 },
    });

    const expectedHashText = "Star bullet without explicit ID continued across an indented line.";
    expect(parsedSeed.lessons[3]?.entry.id).toBe(lessonIdForText(expectedHashText));
    expect(parsedSeed.lessons[3]?.hasExplicitId).toBe(false);

    const storedDoc = [
      "# Private Overlay",
      "",
      "## 2026-11-21",
      "",
      "- Manual bullet without explicit ID stays untouched",
      "- A1B2C3D4 Stored hex legacy lesson",
      "  <!-- user annotation preserved -->",
      '  <!-- ec_lesson: {"updatedAt":"2026-11-21T01:00:00.000Z","occurrences":2,"roles":["coder"],"domain":"ops","vendorTag":"v1"} -->',
      "- [legacy-stored-2] Stored bracketed legacy lesson",
      '  <!-- ec_lesson: {"updatedAt":"2026-11-21T02:00:00.000Z","occurrences":1,"status":"revised","revision":2,"supersedesId":"legacy:old"} -->',
    ].join("\n");

    const parsedStored = parseLessonsDocument(storedDoc, false);
    expect(parsedStored.lessons.map((item) => item.entry.id)).toEqual([
      "a1b2c3d4",
      "legacy-stored-2",
    ]);
    expect(parsedStored.lessons[0]?.extraMetadata).toEqual({
      domain: "ops",
      vendorTag: "v1",
    });
    expect(parseLessonSimMetadata(parsedStored.lessons[1]?.rawMetadata)).toEqual({
      status: "revised",
      revision: 2,
      supersedesId: "legacy:old",
    });

    // Updating one lesson preserves unknown keys, unrelated comments, other lesson bullets, and manual bullets.
    const updatedMarkdown = applyLessonUpdate(parsedStored.lines, parsedStored.lessons[0]!, {
      ...parsedStored.lessons[0]!.entry,
      updatedAt: PINNED_ISO,
      occurrences: 3,
      roles: ["reviewer", "coder", "coder"],
      paths: ["apps/server/./src", "apps/server/src"],
    });
    expect(updatedMarkdown).toContain("- Manual bullet without explicit ID stays untouched");
    expect(updatedMarkdown).toContain("  <!-- user annotation preserved -->");
    expect(updatedMarkdown).toContain("- [legacy-stored-2] Stored bracketed legacy lesson");

    const reparsed = parseLessonsDocument(updatedMarkdown, false);
    expect(reparsed.lessons[0]?.entry).toEqual({
      id: "a1b2c3d4",
      date: "2026-11-21",
      text: "Stored hex legacy lesson",
      updatedAt: PINNED_ISO,
      occurrences: 3,
      roles: ["coder", "reviewer"],
      paths: ["apps/server/src"],
      extraMetadata: {
        domain: "ops",
        vendorTag: "v1",
      },
    });
    expect(reparsed.lessons[0]?.extraMetadata).toEqual({
      domain: "ops",
      vendorTag: "v1",
    });
    expect(reparsed.lessons[1]?.extraMetadata).toEqual({
      status: "revised",
      revision: 2,
      supersedesId: "legacy:old",
    });
  });

  it("escapes single-line metadata comments and round-trips special characters and absent fields", () => {
    const entry: LessonEntry = {
      id: "legacy-escape",
      date: "2026-11-27",
      text: "Escape HTML comment delimiters safely",
      updatedAt: PINNED_ISO,
      occurrences: 2,
      roles: ["coder"],
      paths: ["docs/-->.md", "docs/<!--.md"],
    };
    const extraMetadata = {
      rootCause: "Line 1\nLine 2\r\n--!> <!-- <tag> ---> \u2028\u2029",
      rationale: "Keep single-line comment invariant",
      model: "claude-sonnet",
      providerInstanceId: ProviderInstanceId.make("anthropic"),
      customFuture: { nested: ["-->", "<!--", "\u2028"] },
    };

    const line = formatLessonMetadataLine(entry, { extraMetadata });
    expect(line).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(line.match(/<!--/g)).toHaveLength(1);
    expect(line.match(/-->/g)).toHaveLength(1);
    expect(line).toContain(String.raw`docs/\u002d\u002d\u003e.md`);
    expect(line).toContain(String.raw`docs/\u003c!\u002d\u002d.md`);
    expect(line).not.toContain('"severity"');
    expect(line).not.toContain('"domain"');
    expect(line).not.toContain('"status"');

    const decoded = parseLessonMetadata(line);
    expect(decoded).toEqual({
      updatedAt: PINNED_ISO,
      occurrences: 2,
      roles: ["coder"],
      paths: ["docs/-->.md", "docs/<!--.md"],
      ...extraMetadata,
    });

    // Clearing one SIM field drops it from JSON while keeping unknown keys intact.
    const patched = mergeLessonExtraMetadata(extraMetadata, {
      rootCause: undefined,
      observed: "Verified fix",
    });
    const patchedLine = formatLessonMetadataLine(entry, { extraMetadata: patched });
    const decodedPatched = parseLessonMetadata(patchedLine);
    expect(decodedPatched).not.toHaveProperty("rootCause");
    expect(decodedPatched?.observed).toBe("Verified fix");
    expect(decodedPatched?.customFuture).toEqual(extraMetadata.customFuture);
  });

  it("ignores prototype-polluting keys and cleanly removes lessons without disturbing other bullets", () => {
    const poisonedLine =
      '  <!-- ec_lesson: {"updatedAt":"2026-11-27T00:00:00.000Z","occurrences":1,"__proto__":{"polluted":true},"constructor":"bad","safe":"ok"} -->';
    const parsed = parseLessonMetadata(poisonedLine);
    expect(parsed).toEqual({
      updatedAt: "2026-11-27T00:00:00.000Z",
      occurrences: 1,
      safe: "ok",
    });
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

    const doc = [
      "## 2026-11-27",
      "",
      "- Manual bullet kept",
      "- a1b2c3d4 Removable rule",
      `  <!-- ec_lesson: {"updatedAt":"${PINNED_ISO}","occurrences":1,"custom":"x"} -->`,
      "- [keep-1] Remaining rule",
      `  <!-- ec_lesson: {"updatedAt":"${PINNED_ISO}","occurrences":1} -->`,
    ].join("\n");
    const parsedDoc = parseLessonsDocument(doc, false);
    const afterRemove = applyLessonRemove(parsedDoc.lines, parsedDoc.lessons[0]!);
    expect(afterRemove).toContain("- Manual bullet kept");
    expect(afterRemove).toContain("- [keep-1] Remaining rule");
    expect(afterRemove).not.toContain("Removable rule");

    // Removing the last remaining lesson in a minimal overlay collapses cleanly to empty string.
    const singleDoc = applyLessonInsert([], {
      id: "a1b2c3d4",
      date: "2026-11-27",
      text: "Only lesson in overlay",
      updatedAt: PINNED_ISO,
      occurrences: 1,
    });
    const parsedSingle = parseLessonsDocument(singleDoc, false);
    expect(applyLessonRemove(parsedSingle.lines, parsedSingle.lessons[0]!)).toBe("");
  });

  it.each(["\n", "\r\n"])("revises only the stored text span across list layouts (%j)", (eol) => {
    for (const marker of ["-    ", "* \t"]) {
      for (const gap of [[], [""]]) {
        const source = [
          "## 2026-11-27",
          marker + "[AAAAAAAA]\t Old",
          ...gap,
          '      <!--  ec_lesson: { "keep" : true }  --> ',
          "      *   Nested example",
          "          wrapped child",
          "- bbbbbbbb Visible",
        ].join(eol);
        const parsed = parseLessonsDocument(source);
        const first = parsed.lessons[0]!;
        expect(first.rawMetadata).toEqual({ keep: true });
        const revised = applyLessonUpsert(parsed, { ...first.entry, text: "New" });
        const after = parseLessonsDocument(revised);
        expect(after.lessons.map((l) => [l.entry.id, l.entry.text, l.rawMetadata])).toEqual([
          ["aaaaaaaa", "New", { keep: true }],
          ["bbbbbbbb", "Visible", undefined],
        ]);
        expect(revised).toBe(source.replace("Old", "New"));
      }
    }
  });

  it("revises only the stored text span before a multiline inline comment", () => {
    const source = [
      "## 2026-11-27",
      "- aaaaaaaa Old   \t<!--",
      "- deadbeef Hidden",
      "-->",
      '<!-- ec_lesson: {"keep":true} -->',
      "- bbbbbbbb Visible",
    ].join("\r\n");
    const parsed = parseLessonsDocument(source);
    const revised = applyLessonUpsert(parsed, { ...parsed.lessons[0]!.entry, text: "New" });
    expect(parseLessonsDocument(revised).lessons.map((l) => [l.entry.id, l.rawMetadata])).toEqual([
      ["aaaaaaaa", { keep: true }],
      ["bbbbbbbb", undefined],
    ]);
    expect(revised).toBe(source.replace("Old", "New"));
  });

  it.each([
    {
      name: "before a multiline opener",
      original: "Old <!-- keep this -->",
      replacement: "New",
    },
    {
      name: "between visible phrases on the bullet",
      original: 'Old \t<!-- keep  this -->  middle <!-- ec_lesson: { "domain": "note" } -->  stale',
      replacement: "New middle fresh",
      expected: 'New \t<!-- keep  this -->  middle <!-- ec_lesson: { "domain": "note" } -->  fresh',
    },
    {
      name: "inside a continuation beside literal comment syntax",
      original: "Old `<!-- literal -->`\r\n  Keep \\<!-- escaped --> <!-- handwritten -->  stale",
      replacement: "New `<!-- literal -->` Keep \\<!-- escaped --> fresh",
      expected: "New `<!-- literal -->`\r\n  Keep \\<!-- escaped --> <!-- handwritten -->  fresh",
    },
    {
      name: "with whitespace on only one side",
      original: "Old <!-- keep -->tail   stays",
      replacement: "New tail stays",
      expected: "New <!-- keep -->tail   stays",
    },
    {
      name: "with a visible separator between adjacent comments",
      original: "Old<!-- first --> \t<!-- second -->tail",
      replacement: "New tail",
      expected: "New<!-- first --> \t<!-- second -->tail",
    },
    {
      name: "when a continuation containing a comment loses all its prose",
      original: "Old\n  stale <!-- keep the note -->",
      replacement: "Old",
      expected: "Old <!-- keep the note -->",
    },
    {
      name: "outside newly balanced inline code",
      original: "Old <!-- keep --> stale",
      replacement: "`New fresh`",
      expected: "`New fresh` <!-- keep --> ",
    },
    {
      name: "outside inline code without joining its CRLF continuation",
      original: "Old <!-- keep --> head\r\n  tail `",
      replacement: "`New head tail `",
      expected: "<!-- keep --> `New head\r\n  tail `",
    },
    {
      name: "before a prose backtick that would pair with a handwritten note",
      original: "Old <!-- keep ` -->",
      replacement: "New `",
      expected: "<!-- keep ` --> New `",
    },
    {
      name: "outside cross-line code without flattening either continuation",
      original: "Old <!-- keep --> head\r\n  tail `\n  keep   spacing",
      replacement: "`New head tail ` keep spacing",
      expected: "<!-- keep --> `New head\r\n  tail `\n  keep   spacing",
    },
    {
      name: "after promotion to an encoded header",
      original: "Old <!-- keep -->",
      replacement: "New <!-- literal -->",
      encoded: "[aaaaaaaa ec:v1] New <\\!-- literal --> <!-- keep -->",
    },
  ])("preserves closed inline comments during revision $name", (fixture) => {
    const source =
      `## 2026-11-27\r\n- aaaaaaaa ${fixture.original}  <!-- note\n- deadbeef Hidden\n-->\r\n` +
      '<!-- ec_lesson: {"keep":true} -->\n- 11111111 Visible';
    const parsed = parseLessonsDocument(source);
    const output = applyLessonUpsert(parsed, {
      ...parsed.lessons[0]!.entry,
      text: fixture.replacement,
    });
    const revised = parseLessonsDocument(output);
    const { lessons } = revised;
    const activeNotes = ({ lessons, lines }: typeof parsed) =>
      [...(lessons[0]?.closedInlineComments ?? [])].flatMap(([line, comments]) =>
        comments.map(({ start, end }) => lines[line]!.slice(start, end)),
      );
    const expected =
      "encoded" in fixture
        ? source.replace(`aaaaaaaa ${fixture.original}`, fixture.encoded)
        : "expected" in fixture
          ? source.replace(fixture.original, fixture.expected)
          : source.replace("Old", "New");
    expect.soft(output).toBe(expected);
    expect.soft(lessons[0]?.entry.text).toBe(fixture.replacement);
    expect.soft(activeNotes(revised)).toEqual(activeNotes(parsed));
    expect.soft(lessons[0]?.rawMetadata).toEqual({ keep: true });
    expect(lessons.map(({ entry }) => entry.id)).toEqual(["aaaaaaaa", "11111111"]);
  });

  it("keeps a multiline comment hidden when moving a closed note exposes its backtick", () => {
    const source = [
      "## 2026-11-27",
      "- aaaaaaaa Old <!-- keep ` -->  <!-- note`",
      "- deadbeef Hidden",
      "-->",
      "- 11111111 Visible",
    ].join("\n");
    const parsed = parseLessonsDocument(source);
    const output = applyLessonUpsert(parsed, { ...parsed.lessons[0]!.entry, text: "New `" });
    const { lessons } = parseLessonsDocument(output);
    expect
      .soft(output)
      .toBe(source.replace("Old <!-- keep ` -->  <!--", "<!-- keep ` --> New `\n<!--"));
    expect.soft(lessons[0]?.entry.text).toBe("New `");
    expect(lessons.map(({ entry }) => entry.id)).toEqual(["aaaaaaaa", "11111111"]);
  });

  it("moves closed notes from separate lines ahead of revised code without flattening its continuation", () => {
    const hidden = '\n- deadbeef Hidden\n-->\n  <!-- ec_lesson: {"keep":true} -->\n';
    const source =
      "## 2026-11-27\n- aaaaaaaa Old <!-- note` -->\r\n  A\r\n  C <!--ok--> D  <!-- multi`" +
      hidden +
      "- 11111111 Visible";
    const parsed = parseLessonsDocument(source);
    const text = "`new A end tail`";
    const output = applyLessonUpsert(parsed, { ...parsed.lessons[0]!.entry, text });
    expect(output).toBe(
      "## 2026-11-27\n- aaaaaaaa <!-- note` --> <!--ok--> `new\r\n  A\r\n  end tail`  <!-- multi`" +
        hidden +
        "- 11111111 Visible",
    );
    const { lessons } = parseLessonsDocument(output);
    expect(lessons[0]?.entry.text).toBe(text);
    expect(lessons[0]?.rawMetadata).toEqual({ keep: true });
    expect(lessons.map(({ entry }) => entry.id)).toEqual(["aaaaaaaa", "11111111"]);
  });

  it.each([
    { name: "preceding note", before: "  Old", after: "", tail: "" },
    { name: "notes on both sides", before: "  Old", after: "", tail: "  Tail <!-- after -->\r\n" },
    {
      name: "notes on both sides of a cross-line code span",
      before: "  Old\r\n  End",
      after: "  End\r\n",
      tail: "  Tail <!-- after -->\r\n",
    },
  ])("moves only the conflicting continuation note with $name", ({ before, after, tail }) => {
    const hidden = "<!--\r\n- deadbeef Hidden\r\n-->\r\n";
    const head = "## 2026-11-27\r\n" + hidden + "- aaaaaaaa Head\r\n  Stable <!-- first -->\r\n";
    const source = head + before + " <!-- keep ` -->\r\n" + tail + "- 11111111 Visible";
    const parsed = parseLessonsDocument(source);
    const text = "Head Stable New `" + (after ? " End" : "") + (tail ? " Tail" : "");
    const output = applyLessonUpsert(parsed, { ...parsed.lessons[0]!.entry, text });
    const { lessons } = parseLessonsDocument(output);
    expect
      .soft(output)
      .toBe(head + "  New <!-- keep ` --> `\r\n" + after + tail + "- 11111111 Visible");
    expect.soft(lessons[0]?.entry.text).toBe(text);
    expect(lessons.map(({ entry }) => entry.id)).toEqual(["aaaaaaaa", "11111111"]);
  });

  it("keeps attached metadata when both handwritten comments need repositioning", () => {
    const metadata = '<!-- ec_lesson: { "keep":true } -->\r\n';
    const multiline = "<!-- note`\n- deadbeef Hidden\r\n-->\n";
    const source =
      "## 2026-11-27\n- aaaaaaaa Old <!-- keep ` -->  " +
      multiline +
      metadata +
      "- 11111111 Visible";
    const parsed = parseLessonsDocument(source);
    const output = applyLessonUpsert(parsed, { ...parsed.lessons[0]!.entry, text: "New `" });
    const { lessons } = parseLessonsDocument(output);
    expect(output).toBe(
      "## 2026-11-27\n- aaaaaaaa <!-- keep ` --> New `\n" +
        metadata +
        multiline +
        "- 11111111 Visible",
    );
    expect(lessons[0]?.entry.text).toBe("New `");
    expect(lessons[0]?.rawMetadata).toEqual({ keep: true });
    expect(lessons.map(({ entry }) => entry.id)).toEqual(["aaaaaaaa", "11111111"]);
  });

  it("reattaches metadata moved from EOF without joining it to the comment opener", () => {
    const header = "## 2026-11-27\n- 11111111 Visible\n";
    const metadata = '<!-- ec_lesson: { "keep":true } -->';
    const multiline = "<!-- note`\n- deadbeef Hidden\r\n-->";
    const source = header + "- aaaaaaaa Old <!-- keep ` -->  " + multiline + "\n" + metadata;
    const parsed = parseLessonsDocument(source);
    const output = applyLessonUpsert(parsed, { ...parsed.lessons[1]!.entry, text: "New `" });
    const { lessons } = parseLessonsDocument(output);
    expect(output).toBe(
      header + "- aaaaaaaa <!-- keep ` --> New `\n" + metadata + "\n" + multiline,
    );
    expect(lessons[1]?.entry.text).toBe("New `");
    expect(lessons[1]?.rawMetadata).toEqual({ keep: true });
    expect(lessons.map(({ entry }) => entry.id)).toEqual(["11111111", "aaaaaaaa"]);
  });

  it.each([
    {
      name: "unchanged metadata",
      before: '  <!-- ec_lesson: { "keep":true } -->\r\n',
      after: '  <!-- ec_lesson: { "keep":true } -->\r\n',
      metadata: { keep: true },
    },
    {
      name: "new metadata",
      occurrences: 4,
      before: "",
      after: '  <!-- ec_lesson: {"occurrences":4} -->\r\n',
      metadata: { occurrences: 4 },
    },
  ])(
    "keeps $name attached before a relocated opener",
    ({ before, after, occurrences, metadata }) => {
      const header = "## 2026-11-27\r\n";
      const multiline = "<!-- note`\r\n- deadbeef Hidden\n-->\n";
      const sibling = "- 11111111 Visible";
      const source = header + "- aaaaaaaa Old  " + multiline + before + sibling;
      const parsed = parseLessonsDocument(source);
      const entry = parsed.lessons[0]!.entry;
      const output = applyLessonUpsert(parsed, {
        ...entry,
        text: "New `",
        occurrences: occurrences ?? entry.occurrences,
      });
      const { lessons } = parseLessonsDocument(output);
      expect.soft(lessons[0]?.rawMetadata).toEqual(metadata);
      expect.soft(output).toBe(header + "- aaaaaaaa New `\r\n" + after + multiline + sibling);
      expect.soft(lessons[0]?.entry.text).toBe("New `");
      expect(lessons.map(({ entry }) => entry.id)).toEqual(["aaaaaaaa", "11111111"]);
    },
  );

  it.each([
    {
      name: "updated EOF metadata without a closed note",
      note: "",
      before: '\n<!-- ec_lesson: { "keep":true, "occurrences" : 2 } -->',
      after: '<!-- ec_lesson: { "keep":true, "occurrences" : 4 } -->\r\n',
      metadata: { keep: true, occurrences: 4 },
    },
    {
      name: "new EOF metadata with a closed note",
      note: "<!-- keep ` --> ",
      before: "",
      after: '  <!-- ec_lesson: {"occurrences":4} -->\r\n',
      metadata: { occurrences: 4 },
    },
  ])("keeps $name attached before a relocated opener", ({ note, before, after, metadata }) => {
    const header = "## 2026-11-27\n- 11111111 Visible\r\n";
    const multiline = "<!-- note`\r\n- deadbeef Hidden\n-->";
    const source = header + "- aaaaaaaa Old " + note + " " + multiline + before;
    const parsed = parseLessonsDocument(source);
    const output = applyLessonUpsert(parsed, {
      ...parsed.lessons[1]!.entry,
      text: "New `",
      occurrences: 4,
    });
    const { lessons } = parseLessonsDocument(output);
    expect.soft(lessons[1]?.rawMetadata).toEqual(metadata);
    expect.soft(output).toBe(header + "- aaaaaaaa " + note + "New `\r\n" + after + multiline);
    expect.soft(lessons[1]?.entry.text).toBe("New `");
    expect(lessons.map(({ entry }) => entry.id)).toEqual(["11111111", "aaaaaaaa"]);
  });

  it("leaves metadata after a relocated container-bounded comment", () => {
    const header = "## 2026-11-27\r\n";
    const multiline = "<!-- note`\r\n  kept   comment bytes\r\n";
    const sibling = "- 11111111 Visible";
    const parsed = parseLessonsDocument(header + "- aaaaaaaa Old  " + multiline + sibling);
    const output = applyLessonUpsert(parsed, {
      ...parsed.lessons[0]!.entry,
      text: "New `",
      occurrences: 4,
    });
    const { lessons } = parseLessonsDocument(output);
    expect(output).toBe(
      header +
        "- aaaaaaaa New `\r\n  " +
        multiline +
        '<!-- ec_lesson: {"occurrences":4} -->\r\n' +
        sibling,
    );
    expect(lessons[0]?.entry.text).toBe("New `");
    expect(lessons[0]?.rawMetadata).toEqual({ occurrences: 4 });
    expect(lessons.map(({ entry }) => entry.id)).toEqual(["aaaaaaaa", "11111111"]);
  });

  it("revises only the stored ID span without rewriting its multiline prose", () => {
    const source = "## 2026-11-27\n*  [AAAAAAAA]\tFirst  line\n   continued   prose  \n";
    const parsed = parseLessonsDocument(source);
    const first = parsed.lessons[0]!;
    const revised = applyLessonUpdate(
      parsed,
      first,
      { ...first.entry, id: "bbbbbbbb" },
      {
        updateBulletLine: true,
      },
    );
    expect(revised).toBe(source.replace("AAAAAAAA", "bbbbbbbb"));
    expect(parseLessonsDocument(revised).lessons[0]?.entry.text).toBe(first.entry.text);
  });

  it("revises only the stored metadata value within an existing comment", () => {
    const source =
      '## 2026-11-27\n- aaaaaaaa Lesson\n  <!--  ec_lesson:\t{ "keep":1e2, "domain" : "old" }   -->  ';
    const parsed = parseLessonsDocument(source);
    const first = parsed.lessons[0]!;
    const revised = applyLessonUpsert(parsed, first.entry, { extraMetadata: { domain: "new" } });
    expect(revised).toBe(source.replace('"old"', '"new"'));
    expect(parseLessonsDocument(revised).lessons[0]?.rawMetadata).toEqual({
      keep: 100,
      domain: "new",
    });
  });

  it("places new metadata after a wide item's flush-left comment closer", () => {
    const source =
      "## 2026-11-27\n-    aaaaaaaa Old  <!--\n- deadbeef Hidden\n-->\n- bbbbbbbb Visible";
    const doc = parseLessonsDocument(source);
    const updated = applyLessonUpsert(doc, doc.lessons[0]!.entry, {
      extraMetadata: { keep: true },
    });
    expect(parseLessonsDocument(updated).lessons.map((l) => [l.entry.id, l.rawMetadata])).toEqual([
      ["aaaaaaaa", { keep: true }],
      ["bbbbbbbb", undefined],
    ]);
    expect(updated).toContain(source.slice(0, source.indexOf("-->") + 3));
  });

  it("edits the owning metadata value and removes shadowed copies of deleted keys", () => {
    const source = [
      "## 2026-11-27",
      "*  [AAAAAAAA]  Old",
      '   <!-- ec_lesson: {"shadow":"earlier","drop":0,"nested":{"x":[",",1e+3]}} -->',
      '   <!-- ec_lesson: {"shadow" : "later","drop":true} -->',
    ].join("\r\n");
    const doc = parseLessonsDocument(source);
    const updated = applyLessonUpsert(doc, doc.lessons[0]!.entry, {
      extraMetadata: { shadow: "latest", drop: undefined },
    });
    expect(updated).toBe(
      source.replace('"later"', '"latest"').replace('"drop":0,', "").replace(',"drop":true', ""),
    );
    expect(parseLessonsDocument(updated).lessons[0]?.rawMetadata).toEqual({
      shadow: "latest",
      nested: { x: [",", 1000] },
    });
  });

  it("retains flush-left legacy metadata when incrementing a duplicate lesson", () => {
    const metadata = { roles: ["reviewer"], occurrences: 3, custom: "keep" };
    const document = parseLessonsDocument(
      [
        "## 2026-11-27",
        "- abcdef01 Existing",
        `<!-- ec_lesson: ${JSON.stringify(metadata)} -->`,
      ].join("\n"),
      false,
    );
    const existing = document.lessons[0]!;
    expect(existing.rawMetadata).toEqual(metadata);
    expect(existing.entry).toMatchObject({ roles: ["reviewer"], occurrences: 3 });
    const updated = applyLessonUpdate(document, existing, {
      ...existing.entry,
      occurrences: existing.entry.occurrences + 1,
    });
    expect(updated.match(/<!-- ec_lesson:/g)).toHaveLength(1);
    expect(parseLessonsDocument(updated, false).lessons[0]?.rawMetadata).toEqual({
      ...metadata,
      occurrences: 4,
    });
  });

  it("upserts the visible lesson when stored IDs repeat", () => {
    const document = parseLessonsDocument(
      "## 2026-11-27\n- abcdef01 First\n- ABCDEF01 Second",
      false,
    );
    const updated = applyLessonUpsert(document, { ...document.lessons[0]!.entry, text: "Revised" });
    const stored = parseLessonsDocument(updated, false).lessons.map((item) => item.entry);
    const merged = mergeProjectLessons(
      [],
      stored,
      (item) => item.id,
      (item) => item.text,
    );
    expect(merged.map((item) => item.text)).toEqual(["Revised"]);
    expect(stored[0]?.text).toBe("First");
  });

  it("resolves losing active overlay aliases and keeps superseded seed entries distinct from re-added active lessons", () => {
    const aliasMerged = mergeProjectLessons(
      [{ id: "11111111", text: "Neighbor", status: "active" }],
      [
        { id: "11111111", text: "Keep  original", status: "active" },
        { id: "22222222", text: "Keep original", status: "active" },
      ],
      (item) => item.id,
      (item) => item.text,
      (item) => item.status === "superseded",
    );
    expect(aliasMerged).toEqual([{ id: "22222222", text: "Keep original", status: "active" }]);

    const readdedMerged = mergeProjectLessons(
      [{ id: "aaaa1111", text: "Rule X", status: "active" }],
      [
        { id: "aaaa1111", text: "Rule X", status: "superseded" },
        { id: "bbbb2222", text: "Rule X", status: "active" },
      ],
      (item) => item.id,
      (item) => item.text,
      (item) => item.status === "superseded",
    );
    expect(readdedMerged).toEqual([
      { id: "bbbb2222", text: "Rule X", status: "active" },
      { id: "aaaa1111", text: "Rule X", status: "superseded" },
    ]);
  });

  it("preserves nested bullets, multiline HTML comments, fences, and malformed metadata across upsert and removal", () => {
    const doc = [
      "## 2026-11-27",
      "- a1b2c3d4 First",
      "  prose continuation line",
      "  - Keep this nested bullet",
      "    with wrapped detail",
      "  <!-- note starts",
      "       note ends -->",
      "  <!-- ec_lesson: {broken json -->",
      "  ```md",
      '  <!-- ec_lesson: {"domain":"inside-fence"} -->',
      "  ```",
      "- deadbeef Other",
    ].join("\n");

    const parsed = parseLessonsDocument(doc, false);
    expect(parsed.lessons).toHaveLength(2);
    expect(parsed.lessons[0]?.entry.text).toBe("First prose continuation line");
    expect(parsed.lessons[0]?.rawMetadata).toBeUndefined();

    const upserted = applyLessonUpsert(
      parsed,
      {
        ...parsed.lessons[0]!.entry,
        text: "Updated first",
      },
      { extraMetadata: { domain: "testing" } },
    );
    expect(upserted).toContain("- a1b2c3d4 Updated first");
    expect(upserted).not.toContain("prose continuation line");
    expect(upserted).toContain("  - Keep this nested bullet");
    expect(upserted).toContain("    with wrapped detail");
    expect(upserted).toContain("  <!-- note starts\n       note ends -->");
    expect(upserted).toContain("  <!-- ec_lesson: {broken json -->");
    expect(upserted).toContain('  ```md\n  <!-- ec_lesson: {"domain":"inside-fence"} -->\n  ```');
    expect(upserted).toContain("- deadbeef Other");

    const reparsed = parseLessonsDocument(upserted, false);
    expect(reparsed.lessons[0]?.entry.text).toBe("Updated first");
    expect(reparsed.lessons[0]?.extraMetadata).toEqual({ domain: "testing" });

    const removed = applyLessonRemove(reparsed.lines, reparsed.lessons[0]!);
    expect(removed).not.toContain("- a1b2c3d4 Updated first");
    expect(removed).not.toContain('"domain":"testing"');
    expect(removed).toContain("  - Keep this nested bullet");
    expect(removed).toContain("    with wrapped detail");
    expect(removed).toContain("  <!-- note starts\n       note ends -->");
    expect(removed).toContain("  <!-- ec_lesson: {broken json -->");
    expect(removed).toContain('  ```md\n  <!-- ec_lesson: {"domain":"inside-fence"} -->\n  ```');
    expect(removed).toContain("- deadbeef Other");
  });

  it("preserves absent updatedAt and occurrences on legacy lessons across update, upsert, remove, and rewrite", () => {
    const legacyDoc = [
      "## 2026-11-27",
      "- a1b2c3d4 Bare legacy lesson",
      "- b2c3d4e5 UpdatedAt-only legacy lesson",
      '  <!-- ec_lesson: {"updatedAt":"2026-11-27T04:05:06.000Z"} -->',
      "- c3d4e5f6 Occurrences-only legacy lesson",
      '  <!-- ec_lesson: {"occurrences":3} -->',
      "- deadbeef Untouched legacy lesson",
    ].join("\n");

    const parsed = parseLessonsDocument(legacyDoc, false);
    expect(parsed.lessons).toHaveLength(4);

    // Updating only text on a bare legacy lesson must not fabricate a metadata comment.
    const textOnly = applyLessonUpsert(parsed, {
      ...parsed.lessons[0]!.entry,
      text: "Bare legacy lesson revised",
    });
    expect(textOnly).toContain("- a1b2c3d4 Bare legacy lesson revised");
    expect(textOnly).not.toContain("2026-11-27T00:00:00.000Z");
    expect(parseLessonsDocument(textOnly, false).lessons[0]?.rawMetadata).toBeUndefined();

    // Upserting extra metadata on a bare legacy lesson must not write synthesized updatedAt or occurrences.
    const withDomain = applyLessonUpsert(
      parseLessonsDocument(textOnly, false),
      {
        ...parseLessonsDocument(textOnly, false).lessons[0]!.entry,
        text: "Bare legacy lesson with domain",
      },
      { extraMetadata: { domain: "testing" } },
    );
    const reparsedDomain = parseLessonsDocument(withDomain, false);
    expect(reparsedDomain.lessons[0]?.rawMetadata).toEqual({ domain: "testing" });
    expect(withDomain).not.toContain("2026-11-27T00:00:00.000Z");
    expect(withDomain).not.toContain('"occurrences":1');

    // Updating a lesson with only updatedAt keeps occurrences absent.
    const updatedTimestampOnly = applyLessonUpdate(
      reparsedDomain.lines,
      reparsedDomain.lessons[1]!,
      {
        ...reparsedDomain.lessons[1]!.entry,
        roles: ["coder"],
      },
    );
    const reparsedTsOnly = parseLessonsDocument(updatedTimestampOnly, false);
    expect(reparsedTsOnly.lessons[1]?.rawMetadata).toEqual({
      updatedAt: "2026-11-27T04:05:06.000Z",
      roles: ["coder"],
    });

    // Updating a lesson with only occurrences keeps updatedAt absent.
    const updatedOccOnly = applyLessonUpdate(reparsedTsOnly.lines, reparsedTsOnly.lessons[2]!, {
      ...reparsedTsOnly.lessons[2]!.entry,
      severity: "high",
    });
    const reparsedOccOnly = parseLessonsDocument(updatedOccOnly, false);
    expect(reparsedOccOnly.lessons[2]?.rawMetadata).toEqual({
      occurrences: 3,
      severity: "high",
    });

    // Explicitly changing updatedAt writes updatedAt while keeping occurrences absent.
    const explicitTsChange = applyLessonUpdate(reparsedOccOnly.lines, reparsedOccOnly.lessons[0]!, {
      ...reparsedOccOnly.lessons[0]!.entry,
      updatedAt: PINNED_ISO,
    });
    const reparsedExplicitTs = parseLessonsDocument(explicitTsChange, false);
    expect(reparsedExplicitTs.lessons[0]?.rawMetadata).toEqual({
      updatedAt: PINNED_ISO,
      domain: "testing",
    });

    // Removing another lesson leaves untouched legacy lesson metadata absent.
    const afterRemove = applyLessonRemove(reparsedExplicitTs.lines, reparsedExplicitTs.lessons[1]!);
    const reparsedAfterRemove = parseLessonsDocument(afterRemove, false);
    expect(
      reparsedAfterRemove.lessons.find((item) => item.entry.id === "deadbeef")?.rawMetadata,
    ).toBeUndefined();

    // Rewriting a legacy lesson via applyLessonInsert without updatedAt/occurrences keeps both absent.
    const untouched = reparsedAfterRemove.lessons.find((item) => item.entry.id === "deadbeef")!;
    expect(untouched.hasExplicitUpdatedAt).toBe(false);
    expect(untouched.hasExplicitOccurrences).toBe(false);
    const rewrittenBare = applyLessonInsert([], {
      id: untouched.entry.id,
      date: untouched.entry.date,
      text: untouched.entry.text,
    });
    expect(rewrittenBare).toBe("## 2026-11-27\n\n- deadbeef Untouched legacy lesson");
    const rewrittenWithMeta = applyLessonInsert([], untouched.entry, {
      extraMetadata: { domain: "review" },
      includeUpdatedAt: untouched.hasExplicitUpdatedAt,
      includeOccurrences: untouched.hasExplicitOccurrences,
    });
    expect(parseLessonsDocument(rewrittenWithMeta, false).lessons[0]?.rawMetadata).toEqual({
      domain: "review",
    });
  });
});

describe("projectLessonOverlay shared storage primitives", () => {
  it.live("rejects writes to seed paths, foreign overlays, unregistered roots, and symlinks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-ro-" }));
        const stateDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-state-" }),
        );
        const seedPath = path.join(root, ".agents", "lessons.md");
        const seedContent = "## 2026-11-20\n\n- a1b2c3d4 Immutable seed rule\n";
        yield* fs.makeDirectory(path.dirname(seedPath), { recursive: true });
        yield* fs.writeFileString(seedPath, seedContent);

        const storeLayer = makeProjectStoreLayer(() =>
          Effect.succeed([makeRegistration(PROJECT_ID, root)]),
        );

        const target = yield* resolveRegisteredProjectLessonOverlay({
          selectedRoot: root,
          stateDir,
          authorizedProjectId: PROJECT_ID,
        }).pipe(Effect.provide(storeLayer));
        expect(target).toBeDefined();

        // Direct attempt to write seed path fails closed.
        const seedWrite = yield* Effect.result(
          writeProjectLessonOverlay({
            overlayPath: seedPath,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            content: "## 2026-11-27\n\n- deadbeef Should fail",
          }),
        );
        expect(Result.isFailure(seedWrite)).toBe(true);
        if (Result.isFailure(seedWrite)) {
          expect(isOverlayAccessError(seedWrite.failure)).toBe(true);
        }
        expect(yield* fs.readFileString(seedPath)).toBe(seedContent);

        // Attempt to write another project's overlay fails closed.
        const foreignWrite = yield* Effect.result(
          writeProjectLessonOverlay({
            overlayPath: target!.overlayPath,
            stateDir,
            authorizedProjectId: OTHER_PROJECT_ID,
            content: "## 2026-11-27\n\n- deadbeef Wrong project",
          }),
        );
        expect(Result.isFailure(foreignWrite)).toBe(true);
        if (Result.isFailure(foreignWrite)) {
          expect(isOverlayAccessError(foreignWrite.failure)).toBe(true);
        }

        // Unregistered project root fails closed in mutateProjectLessonOverlay.
        const unregistered = yield* Effect.result(
          mutateProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: OTHER_PROJECT_ID,
            mutate: () => Effect.succeed({ content: "nope", result: undefined }),
          }).pipe(Effect.provide(storeLayer)),
        );
        expect(Result.isFailure(unregistered)).toBe(true);
        if (Result.isFailure(unregistered)) {
          expect(isOverlayAccessError(unregistered.failure)).toBe(true);
        }

        // Directory junction (Windows) or symlink (POSIX) redirecting the overlay directory to the seed directory fails closed unconditionally.
        const overlayParent = path.dirname(target!.overlayPath);
        yield* fs.makeDirectory(path.dirname(overlayParent), { recursive: true });
        yield* createDirectoryLink(path.dirname(seedPath), overlayParent);
        const junctionWrite = yield* Effect.result(
          writeProjectLessonOverlay({
            overlayPath: target!.overlayPath,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            content: "## 2026-11-27\n\n- deadbeef Junction escape",
          }),
        );
        expect(Result.isFailure(junctionWrite)).toBe(true);
        if (Result.isFailure(junctionWrite)) {
          expect(isOverlayAccessError(junctionWrite.failure)).toBe(true);
        }
        expect(yield* fs.readFileString(seedPath)).toBe(seedContent);

        // Also test direct file symlink escape when OS policy allows file symlink creation.
        yield* fs.remove(overlayParent);
        yield* fs.makeDirectory(overlayParent, { recursive: true });
        const linked = yield* Effect.result(fs.symlink(seedPath, target!.overlayPath));
        if (Result.isSuccess(linked)) {
          const symlinkWrite = yield* Effect.result(
            writeProjectLessonOverlay({
              overlayPath: target!.overlayPath,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              content: "## 2026-11-27\n\n- deadbeef Symlink escape",
            }),
          );
          expect(Result.isFailure(symlinkWrite)).toBe(true);
          if (Result.isFailure(symlinkWrite)) {
            expect(isOverlayAccessError(symlinkWrite.failure)).toBe(true);
          }
          expect(yield* fs.readFileString(seedPath)).toBe(seedContent);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "detects content-hash conflicts before and during mutation without overwriting edits",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-conflict-" }),
          );
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-conflict-state-" }),
          );
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );

          const target = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          // Initial write succeeds against absent-file hash.
          const initialHash = computeProjectLessonContentHash(null);
          const firstContent = applyLessonInsert([], {
            id: "a1b2c3d4",
            date: "2026-11-27",
            text: "Initial overlay rule",
            updatedAt: PINNED_ISO,
            occurrences: 1,
          });
          const firstWrite = yield* writeProjectLessonOverlay({
            overlayPath: target.overlayPath,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            expectedContentHash: initialHash,
            content: firstContent,
          });
          expect(firstWrite.exists).toBe(true);

          // Stale caller hash fails with ProjectLessonOverlayConflictError and preserves current file.
          const staleAttempt = yield* Effect.result(
            mutateProjectLessonOverlay({
              selectedRoot: root,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              expectedContentHash: initialHash,
              mutate: () =>
                Effect.succeed({
                  content: "## 2026-11-27\n\n- deadbeef Clobber attempt",
                  result: undefined,
                }),
            }).pipe(Effect.provide(storeLayer)),
          );
          expect(Result.isFailure(staleAttempt)).toBe(true);
          if (Result.isFailure(staleAttempt)) {
            expect(isOverlayConflictError(staleAttempt.failure)).toBe(true);
            if (isOverlayConflictError(staleAttempt.failure)) {
              expect(staleAttempt.failure.expectedContentHash).toBe(initialHash);
              expect(staleAttempt.failure.actualContentHash).toBe(firstWrite.contentHash);
            }
          }

          // External on-disk edit while paused at LessonMutationGate triggers conflict and is preserved.
          const paused = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const externalContent = `${firstContent}\n- [ext-1] Independent external edit\n`;

          const gatedLayer = Layer.mergeAll(
            storeLayer,
            Layer.succeed(
              LessonMutationGate,
              Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(release))),
            ),
          );

          const fiber = yield* mutateProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            mutate: ({ snapshot }) =>
              Effect.succeed({
                content: applyLessonInsert(snapshot.stored.lines, {
                  id: "b2c3d4e5",
                  date: "2026-11-27",
                  text: "Mid-flight write that should conflict",
                  updatedAt: PINNED_ISO,
                  occurrences: 1,
                }),
                result: "updated",
              }),
          }).pipe(Effect.result, Effect.provide(gatedLayer), Effect.forkChild());

          yield* Deferred.await(paused);
          yield* fs.writeFileString(target.overlayPath, externalContent);
          yield* Deferred.succeed(release, undefined);

          const outcome = yield* Fiber.join(fiber);
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome)) {
            expect(isOverlayConflictError(outcome.failure)).toBe(true);
          }
          expect(yield* fs.readFileString(target.overlayPath)).toBe(externalContent);

          // ec_lesson_add also refuses to overwrite an external on-disk overlay edit made mid-flight.
          const toolkitPaused = yield* Deferred.make<void>();
          const toolkitRelease = yield* Deferred.make<void>();
          const secondExternalContent = `${externalContent}- [ext-2] Second independent edit\n`;
          const toolkitConflictLayer = makeLessonToolkitLayer({
            stateDir,
            workspaceRoot: root,
            mutationGate: Deferred.succeed(toolkitPaused, undefined).pipe(
              Effect.andThen(Deferred.await(toolkitRelease)),
            ),
          });
          const toolkitConflictFiber = yield* callLessonTool("ec_lesson_add", {
            text: "Toolkit write that must detect external conflict",
          }).pipe(Effect.result, Effect.provide(toolkitConflictLayer), Effect.forkChild());

          yield* Deferred.await(toolkitPaused);
          yield* fs.writeFileString(target.overlayPath, secondExternalContent);
          yield* Deferred.succeed(toolkitRelease, undefined);

          const toolkitConflictOutcome = yield* Fiber.join(toolkitConflictFiber);
          expect(Result.isFailure(toolkitConflictOutcome)).toBe(true);
          expect(yield* fs.readFileString(target.overlayPath)).toBe(secondExternalContent);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes simultaneous writes across lesson toolkit and overlay callers while preserving metadata and dedup tags",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-race-" }),
          );
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-race-state-" }),
          );

          // Seed contains an existing rule with SIM + unknown metadata and a manual bullet.
          const seedPath = path.join(root, ".agents", "lessons.md");
          const sharedText = "Always run scoped verify before pushing a slice";
          const sharedId = lessonIdForText(normalizeLessonText(sharedText));
          const initialSeed = [
            "## 2026-11-20",
            "",
            `- ${sharedId} ${sharedText}`,
            '  <!-- ec_lesson: {"updatedAt":"2026-11-20T00:00:00.000Z","occurrences":1,"roles":["coder"],"paths":["apps/server"],"domain":"testing","rootCause":"Unverified edits broke CI","customVendorKey":"preserve-me"} -->',
            "- [seed-only] Untouched seed rule",
          ].join("\n");
          yield* fs.makeDirectory(path.dirname(seedPath), { recursive: true });
          yield* fs.writeFileString(seedPath, `${initialSeed}\n`);

          yield* TestClock.adjust(Duration.millis(PINNED_TIME));

          const holderEntered = yield* Deferred.make<void>();
          const waiterQueued = yield* Deferred.make<void>();
          const releaseHolder = yield* Deferred.make<void>();

          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const overlayCallerLayer = Layer.mergeAll(
            storeLayer,
            Layer.succeed(
              LessonMutationGate,
              Deferred.succeed(holderEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHolder)),
              ),
            ),
          );
          const toolkitCallerLayer = makeLessonToolkitLayer({
            stateDir,
            workspaceRoot: root,
            mutationQueue: Deferred.succeed(waiterQueued, undefined).pipe(Effect.asVoid),
          });

          // Caller 1 (SimMemory-style overlay caller) enters the shared lock and pauses at the gate.
          const overlayFiber = yield* mutateProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            mutate: ({ snapshot }) => {
              const content = applyLessonUpsert(
                snapshot.stored,
                {
                  id: "sim-001",
                  date: "2026-11-27",
                  text: "Use shared overlay lock across toolkit and service",
                  updatedAt: PINNED_ISO,
                  occurrences: 1,
                  roles: ["coder"],
                  severity: "high",
                },
                {
                  extraMetadata: {
                    domain: "concurrency",
                    rationale: "Prevent lost updates",
                    simId: "sim:rec-1",
                    unknownExtra: "keep-on-overlay",
                  },
                },
              );
              return Effect.succeed({ content, result: "sim-001" });
            },
          }).pipe(Effect.provide(overlayCallerLayer), Effect.forkChild());

          yield* Deferred.await(holderEntered);

          // Caller 2 (MCP ec_lesson_add) deduplicates the seed rule concurrently; must queue on the SAME lock.
          const toolkitFiber = yield* callLessonTool("ec_lesson_add", {
            text: sharedText,
            roles: ["reviewer", "coder"],
            paths: ["apps/server", "packages/contracts"],
            severity: "high",
          }).pipe(Effect.provide(toolkitCallerLayer), Effect.forkChild());

          yield* Deferred.await(waiterQueued);
          yield* Deferred.succeed(releaseHolder, undefined);

          const [overlayRes, toolkitRes] = yield* Effect.all([
            Fiber.join(overlayFiber),
            Fiber.join(toolkitFiber),
          ]);
          expect(overlayRes.result).toBe("sim-001");
          expect(toolkitRes).toMatchObject({
            deduplicated: true,
            lesson: {
              id: sharedId,
              occurrences: 2,
              roles: ["coder", "reviewer"],
              paths: ["apps/server", "packages/contracts"],
              severity: "high",
            },
          });

          // Both writes landed cleanly with zero lost updates and all unknown/SIM metadata preserved.
          const overlaySnapshot = yield* readProjectLessonOverlay({
            overlayPath: overlayRes.overlayPath,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          });
          expect(overlaySnapshot.document.lessons.map((item) => item.entry.id)).toEqual([
            "sim-001",
            sharedId,
          ]);
          expect(overlaySnapshot.document.lessons[0]?.extraMetadata).toEqual({
            domain: "concurrency",
            rationale: "Prevent lost updates",
            simId: "sim:rec-1",
            unknownExtra: "keep-on-overlay",
          });
          expect(overlaySnapshot.document.lessons[1]?.extraMetadata).toEqual({
            domain: "testing",
            rootCause: "Unverified edits broke CI",
            customVendorKey: "preserve-me",
            injectionPolicy: { status: "candidate" },
          });

          // Seed file on disk was never modified.
          expect(yield* fs.readFileString(seedPath)).toBe(`${initialSeed}\n`);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("handles independent seed changes cleanly without clobbering seed or overlay", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-seed-" }),
        );
        const stateDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-seed-state-" }),
        );
        const seedPath = path.join(root, ".agents", "lessons.md");
        yield* fs.makeDirectory(path.dirname(seedPath), { recursive: true });
        yield* fs.writeFileString(
          seedPath,
          [
            "## 2026-11-20",
            "",
            "- a1b2c3d4 Overridden seed lesson",
            "- b2c3d4e5 Original seed lesson",
          ].join("\n") + "\n",
        );

        const storeLayer = makeProjectStoreLayer(() =>
          Effect.succeed([makeRegistration(PROJECT_ID, root)]),
        );
        const target = (yield* resolveRegisteredProjectLessonOverlay({
          selectedRoot: root,
          stateDir,
          authorizedProjectId: PROJECT_ID,
        }).pipe(Effect.provide(storeLayer)))!;

        // Override a1b2c3d4 in the private overlay.
        yield* mutateProjectLessonOverlay({
          selectedRoot: root,
          stateDir,
          authorizedProjectId: PROJECT_ID,
          mutate: ({ snapshot }) =>
            Effect.succeed({
              content: applyLessonUpsert(
                snapshot.stored,
                {
                  id: "a1b2c3d4",
                  date: "2026-11-20",
                  text: "Overridden seed lesson with refined overlay guidance",
                  updatedAt: PINNED_ISO,
                  occurrences: 2,
                  severity: "high",
                },
                { extraMetadata: { domain: "review" } },
              ),
              result: undefined,
            }),
        }).pipe(Effect.provide(storeLayer));

        const beforeSeedChange = yield* readProjectLessonsSnapshot({
          stateDir,
          authorizedProjectId: PROJECT_ID,
          workspaceRoot: root,
          overlayPath: target.overlayPath,
        });
        expect(beforeSeedChange.lessons.map((lesson) => [lesson.id, lesson.text])).toEqual([
          ["a1b2c3d4", "Overridden seed lesson with refined overlay guidance"],
          ["b2c3d4e5", "Original seed lesson"],
        ]);

        // Independent external change to .agents/lessons.md (e.g., git pull).
        const updatedSeed =
          [
            "## 2026-11-20",
            "",
            "- a1b2c3d4 Overridden seed lesson",
            "- b2c3d4e5 Updated seed lesson from upstream",
            "- [seed-new] Brand new upstream seed lesson",
          ].join("\n") + "\n";
        yield* fs.writeFileString(seedPath, updatedSeed);

        const afterSeedChange = yield* readProjectLessonsSnapshot({
          stateDir,
          authorizedProjectId: PROJECT_ID,
          workspaceRoot: root,
          overlayPath: target.overlayPath,
        });
        expect(afterSeedChange.seed.contentHash).not.toBe(beforeSeedChange.seed.contentHash);
        expect(afterSeedChange.overlay.contentHash).toBe(beforeSeedChange.overlay.contentHash);
        expect(afterSeedChange.lessons.map((lesson) => [lesson.id, lesson.text])).toEqual([
          ["a1b2c3d4", "Overridden seed lesson with refined overlay guidance"],
          ["b2c3d4e5", "Updated seed lesson from upstream"],
          ["seed-new", "Brand new upstream seed lesson"],
        ]);

        // Writing another overlay lesson after the independent seed change succeeds and leaves the updated seed intact.
        yield* mutateProjectLessonOverlay({
          selectedRoot: root,
          stateDir,
          authorizedProjectId: PROJECT_ID,
          expectedContentHash: beforeSeedChange.overlay.contentHash,
          mutate: ({ snapshot }) =>
            Effect.succeed({
              content: applyLessonInsert(snapshot.stored.lines, {
                id: "c3d4e5f6",
                date: "2026-11-27",
                text: "Private overlay addition after seed update",
                updatedAt: PINNED_ISO,
                occurrences: 1,
              }),
              result: undefined,
            }),
        }).pipe(Effect.provide(storeLayer));

        expect(yield* fs.readFileString(seedPath)).toBe(updatedSeed);
        const finalSnapshot = yield* readProjectLessonsSnapshot({
          stateDir,
          authorizedProjectId: PROJECT_ID,
          workspaceRoot: root,
          overlayPath: target.overlayPath,
        });
        expect(finalSnapshot.lessons.map((lesson) => lesson.id)).toEqual([
          "a1b2c3d4",
          "b2c3d4e5",
          "seed-new",
          "c3d4e5f6",
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["before write", "after write"] as const)(
    "preserves a substituted staging entry %s",
    (timing) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const overlayPath = computeRegisteredProjectLessonOverlayPath(stateDir, PROJECT_ID, path);
          const input = { overlayPath, stateDir, authorizedProjectId: PROJECT_ID };
          yield* writeProjectLessonOverlay({ ...input, content: "Original" });
          const owned = path.join(stateDir, "opened-file");
          const external = path.join(stateDir, "external-file");
          yield* fs.writeFileString(external, "Other content");
          let stagedPath = "";
          const simulatedFs = FileSystem.FileSystem.of({
            ...fs,
            open: (name, options) =>
              Effect.gen(function* () {
                stagedPath = name;
                const handle = yield* fs.open(owned, options);
                const substitute = fs.link(external, name);
                if (timing === "before write") yield* substitute;
                return new Proxy(handle, {
                  get(target, key) {
                    if (key === "writeAll" && timing === "after write") {
                      return (bytes: Uint8Array) =>
                        target.writeAll(bytes).pipe(Effect.tap(() => substitute));
                    }
                    return Reflect.get(target, key, target);
                  },
                });
              }),
          });
          const outcome = yield* Effect.result(
            writeProjectLessonOverlay({ ...input, content: "Revision" }).pipe(
              Effect.provideService(FileSystem.FileSystem, simulatedFs),
            ),
          );
          expect(Result.isFailure(outcome) && isOverlayAccessError(outcome.failure)).toBe(true);
          expect(yield* fs.readFileString(owned)).toBe("Revision");
          expect(yield* fs.readFileString(stagedPath)).toBe("Other content");
          expect(yield* fs.readFileString(external)).toBe("Other content");
          expect(yield* fs.readFileString(overlayPath)).toBe("Original");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("recomputes seed-only deduplication after a seed correction at the mutation gate", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const stateDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const seed = path.join(root, ".agents", "lessons.md");
        const text = "Keep this lesson current";
        const original = `## 2026-11-20\n\n- aaaaaaaa ${text}\n`;
        const correction =
          original + '  <!-- ec_lesson: {"occurrences":4,"domain":"testing"} -->\n';
        yield* fs.makeDirectory(path.dirname(seed));
        yield* fs.writeFileString(seed, original);
        const result = yield* callLessonTool("ec_lesson_add", { text }).pipe(
          Effect.provide(
            makeLessonToolkitLayer({
              workspaceRoot: root,
              stateDir,
              mutationGate: fs.writeFileString(seed, correction).pipe(Effect.orDie),
            }),
          ),
        );
        expect(result).toMatchObject({
          deduplicated: true,
          lesson: { id: "aaaaaaaa", occurrences: 5 },
        });
        const fresh = yield* readProjectLessonsSnapshot({
          workspaceRoot: root,
          stateDir,
          authorizedProjectId: PROJECT_ID,
          overlayPath: computeRegisteredProjectLessonOverlayPath(stateDir, PROJECT_ID, path),
        });
        expect(fresh.merged.map((item) => [item.entry.occurrences, item.extraMetadata])).toEqual([
          [5, { domain: "testing" }],
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([true, false])(
    "rejects repeated seed changes with explicit precondition %s",
    (explicit) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const stateDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const seed = path.join(root, ".agents", "lessons.md");
          yield* fs.makeDirectory(path.dirname(seed));
          let attempts = 0;
          const outcome = yield* Effect.result(
            mutateProjectLessonOverlay({
              selectedRoot: root,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              ...(explicit ? { expectedContentHash: computeProjectLessonContentHash(null) } : {}),
              mutate: () => Effect.succeed({ content: "Stale", result: undefined }),
            }).pipe(
              Effect.provide(
                makeProjectStoreLayer(() => Effect.succeed([makeRegistration(PROJECT_ID, root)])),
              ),
              Effect.provideService(
                LessonMutationGate,
                Effect.suspend(() => fs.writeFileString(seed, String(++attempts))).pipe(
                  Effect.orDie,
                ),
              ),
            ),
          );
          expect(Result.isFailure(outcome) && isOverlayConflictError(outcome.failure)).toBe(true);
          expect(attempts).toBe(explicit ? 1 : 3);
          expect(
            yield* fs.exists(computeRegisteredProjectLessonOverlayPath(stateDir, PROJECT_ID, path)),
          ).toBe(false);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("restores nested paragraph containers with bounded push arguments", () => {
    const document = [
      "> - ".repeat(32) + "example <!--",
      "",
      "## 2026-11-27",
      "- aaaaaaaa Visible",
    ].join("\n");
    const push = Array.prototype.push;
    let maxFrameArguments = 0;
    function measurePush(this: unknown[], ...items: unknown[]) {
      const first = items[0];
      if (first && typeof first === "object" && "blockquoteDepth" in first) {
        maxFrameArguments = Math.max(maxFrameArguments, items.length);
      }
      return push.apply(this, items);
    }
    Reflect.set(Array.prototype, "push", measurePush);
    try {
      expect(parseLessonsDocument(document).lessons.map((lesson) => lesson.entry.id)).toEqual([
        "aaaaaaaa",
      ]);
    } finally {
      Reflect.set(Array.prototype, "push", push);
    }
    expect(maxFrameArguments).toBe(1);
  });

  it.each([
    ["document", "opening containers"],
    ["comment lookahead", "opening containers"],
    ["document", "consecutive empty lines"],
    ["comment lookahead", "consecutive empty lines"],
  ])("bounds frame visits in %s for %s", (scanner, scenario) => {
    const depth = 256;
    const blanks = scenario === "consecutive empty lines" ? "\n".repeat(depth) : "";
    const markers = blanks ? ["- "] : ["> ", "- ", "> - "];
    const documents = markers.map((marker) => {
      const nested = marker.repeat(depth) + "example" + blanks;
      const body = scanner === "document" ? nested : `Opening <!--\n${nested}\n-->`;
      return [body, "## 2026-11-27", "- aaaaaaaa First", "- bbbbbbbb Second"].join("\n");
    });
    const push = Array.prototype.push;
    let visits = 0;
    function countFrameReads(this: unknown[], ...items: unknown[]) {
      for (const item of items) {
        if (item && typeof item === "object" && "startLine" in item && "kind" in item) {
          const kind = item.kind;
          if (kind === "blockquote" || kind === "list_item") {
            Object.defineProperty(item, "kind", {
              configurable: true,
              enumerable: true,
              get() {
                visits++;
                return kind;
              },
            });
          }
        }
      }
      return push.apply(this, items);
    }
    // Vitest records spy calls with push, so install this synchronous counter directly.
    Reflect.set(Array.prototype, "push", countFrameReads);
    try {
      for (const document of documents) {
        const ids = parseLessonsDocument(document).lessons.map((lesson) => lesson.entry.id);
        expect(ids).toEqual(["aaaaaaaa", "bbbbbbbb"]);
      }
    } finally {
      Reflect.set(Array.prototype, "push", push);
    }
    expect(visits).toBeGreaterThan(depth);
    expect(visits).toBeLessThan(depth * 64);
  });

  it.each([
    ["document", "continuation"],
    ["document", "blank"],
    ["comment lookahead", "continuation"],
    ["comment lookahead", "blank"],
  ])("bounds indentation inspections for %s scanning a nested %s", (scanner, kind) => {
    const depth = 96;
    // Each tab spans the boundary between two list frames.
    const indent = " \t".repeat(depth / 2);
    const line = indent + (kind === "blank" ? "" : "continued");
    const nested = ["- ".repeat(depth) + "leaf", line];
    const body = scanner === "document" ? nested : ["Opening <!--", ...nested, "-->"];
    const document = [...body, "## 2026-11-27", "- aaaaaaaa First"].join("\n");
    const charAt = String.prototype.charAt;
    let inspections = 0;
    const probe = vi.spyOn(String.prototype, "charAt").mockImplementation(function (
      this: string,
      index: number,
    ) {
      if (this === line && index < indent.length) inspections++;
      return charAt.call(this, index);
    });
    try {
      expect(parseLessonsDocument(document).lessons.map(({ entry }) => entry.id)).toEqual([
        "aaaaaaaa",
      ]);
    } finally {
      probe.mockRestore();
    }
    expect(inspections).toBeGreaterThanOrEqual(indent.length);
    expect(inspections).toBeLessThanOrEqual(indent.length * 8);
  });

  it("bounds thematic-break probes across nested list markers", () => {
    const nested = "- ".repeat(256) + "leaf";
    let inspected = 0;
    const test = RegExp.prototype.test;
    const probe = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (
      this: RegExp,
      input: string,
    ) {
      if (input.startsWith("- - - ")) inspected += input.length;
      return test.call(this, input);
    });
    try {
      parseLessonsDocument(nested);
    } finally {
      probe.mockRestore();
    }
    expect(inspected).toBeLessThan(nested.length * 8);
  });

  it.each(["#", "### Notes", " ##"])("ends the dated lesson section at %j", (heading) => {
    const date = "2026-11-27";
    const tail = [heading, "- Ordinary note", "## 2026-11-28", "- bbbbbbbb Later"].join("\n");
    const original = `## ${date}\n- aaaaaaaa First\n${tail}`;
    const parsed = parseLessonsDocument(original, true);
    expect(parsed.lessons.map(({ entry }) => [entry.text, entry.date])).toEqual([
      ["First", date],
      ["Later", "2026-11-28"],
    ]);
    const inserted = applyLessonInsert(parsed, { date, id: "cccccccc", text: "Added" });
    expect(inserted).toContain(`- cccccccc Added\n${tail}`);
    expect(applyLessonRemove(parsed, parsed.lessons[0]!)).toBe(tail);
  });

  it.effect("adds a lesson matching an ordinary seed note after an empty heading", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const stateDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const seed = path.join(workspaceRoot, ".agents", "lessons.md");
        const text = "Keep this lesson current";
        const original = `## 2026-11-20\n- aaaaaaaa First\n#\n- ${text}\n`;
        yield* fs.makeDirectory(path.dirname(seed));
        yield* fs.writeFileString(seed, original);
        const result = yield* callLessonTool("ec_lesson_add", { text }).pipe(
          Effect.provide(makeLessonToolkitLayer({ workspaceRoot, stateDir })),
        );
        expect(result).toMatchObject({ deduplicated: false, lesson: { text, occurrences: 1 } });
        expect(yield* fs.readFileString(seed)).toBe(original);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.each(["", "-->"])(
    "bounds delimiter inspections across sibling openers with trailing %j",
    (trailing) => {
      const ids = Array.from({ length: 4096 }, (_, index) => index.toString(16).padStart(8, "0"));
      const doc = ["## 2026-11-27", ...ids.map((id) => `- ${id} Rule <!--`), trailing].join("\n");
      const startsWith = String.prototype.startsWith;
      let inspections = 0;
      const probe = vi.spyOn(String.prototype, "startsWith").mockImplementation(function (
        this: string,
        search,
        position,
      ) {
        if (search === "<!--" && ++inspections > ids.length * 64)
          throw new Error("Exceeded linear delimiter inspection budget");
        return startsWith.call(this, search, position);
      });
      try {
        const parsed = parseLessonsDocument(doc);
        expect(parsed.lessons.map((item) => [item.entry.id, item.entry.text])).toEqual(
          ids.map((id) => [id, "Rule"]),
        );
      } finally {
        probe.mockRestore();
      }
    },
  );

  it.effect.each([
    { operation: "create temp", inode: "changed" },
    { operation: "remove", inode: "changed" },
    { operation: "retry rename", inode: "changed" },
    { operation: "remove", inode: "absent" },
    { operation: "retry rename", inode: "zero" },
  ] as const)(
    "rejects a directory identity change before $operation ($inode inode)",
    ({ operation, inode }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const overlayPath = computeRegisteredProjectLessonOverlayPath(stateDir, PROJECT_ID, path);
          const dir = path.dirname(overlayPath);
          const input = { stateDir, authorizedProjectId: PROJECT_ID, overlayPath };
          const initial = yield* writeProjectLessonOverlay({ ...input, content: "Original" });
          const locked = yield* Deferred.make<void>();
          let identityChanged = false;
          let readsAfterChange = 0;
          const guardedFs = FileSystem.FileSystem.of({
            ...fs,
            stat: (name) =>
              fs.stat(name).pipe(
                Effect.map((info) => {
                  if (path.relative(dir, name) !== "" || !identityChanged) return info;
                  if (inode === "absent") return { ...info, ino: Option.none<bigint>() };
                  if (inode === "zero") return { ...info, ino: Option.some(0n) };
                  return { ...info, ino: Option.some(Option.getOrElse(info.ino, () => 0n) + 1n) };
                }),
              ),
            readFile: (name) =>
              fs.readFile(name).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (identityChanged) readsAfterChange++;
                    if (operation !== "retry rename") identityChanged = true;
                  }),
                ),
              ),
            rename: (from, to) => {
              if (operation !== "retry rename" || identityChanged) return fs.rename(from, to);
              return Deferred.succeed(locked, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: to,
                      cause: Object.assign(new Error("EBUSY"), { code: "EBUSY" }),
                    }),
                  ),
                ),
              );
            },
          });
          const fiber = yield* writeProjectLessonOverlay({
            ...input,
            expectedContentHash: initial.contentHash,
            content: operation === "remove" ? "" : "Revision",
          }).pipe(
            Effect.result,
            Effect.provideService(FileSystem.FileSystem, guardedFs),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.forkChild(),
          );
          if (operation === "retry rename") {
            yield* Deferred.await(locked);
            identityChanged = true;
            yield* TestClock.adjust(Duration.millis(200));
          }
          const outcome = yield* Fiber.join(fiber);
          expect(Result.isFailure(outcome) && isOverlayAccessError(outcome.failure)).toBe(true);
          expect(readsAfterChange).toBe(0);
          expect(yield* fs.readFileString(overlayPath)).toBe("Original");
          const entries = yield* fs.readDirectory(dir);
          if (operation === "retry rename") {
            expect(entries.filter((entry) => entry.startsWith(".lessons.md."))).toHaveLength(1);
          } else {
            expect(entries).toEqual(["lessons.md"]);
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retries transient Windows rename locks and cleans up temp files on failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-win-" }),
        );
        const stateDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-win-state-" }),
        );
        const storeLayer = makeProjectStoreLayer(() =>
          Effect.succeed([makeRegistration(PROJECT_ID, root)]),
        );
        const target = (yield* resolveRegisteredProjectLessonOverlay({
          selectedRoot: root,
          stateDir,
          authorizedProjectId: PROJECT_ID,
        }).pipe(Effect.provide(storeLayer)))!;

        const retrySignals = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
        let transientLockIndex = 0;
        const flakyWinFs = FileSystem.FileSystem.of({
          ...fs,
          rename: (oldPath, newPath) => {
            if (transientLockIndex < retrySignals.length && oldPath.includes(".lessons.md.")) {
              const signal = retrySignals[transientLockIndex]!;
              transientLockIndex += 1;
              return Deferred.succeed(signal, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: newPath,
                      cause: Object.assign(new Error("EBUSY, simulated Windows lock"), {
                        code: "EBUSY",
                      }),
                    }),
                  ),
                ),
              );
            }
            return fs.rename(oldPath, newPath);
          },
        });

        const winLayer = Layer.mergeAll(
          Layer.succeed(FileSystem.FileSystem, flakyWinFs),
          Layer.succeed(HostProcess.Platform, "win32"),
        );

        const content = applyLessonInsert([], {
          id: "a1b2c3d4",
          date: "2026-11-27",
          text: "Recovered after transient Windows lock",
          updatedAt: PINNED_ISO,
          occurrences: 1,
        });
        const writeFiber = yield* writeProjectLessonOverlay({
          overlayPath: target.overlayPath,
          stateDir,
          authorizedProjectId: PROJECT_ID,
          content,
        }).pipe(Effect.provide(winLayer), Effect.forkChild());

        for (const signal of retrySignals) {
          yield* Deferred.await(signal);
          yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.millis(200));
        }
        const written = yield* Fiber.join(writeFiber);
        expect(written.exists).toBe(true);
        expect(transientLockIndex).toBe(2);
        expect(yield* fs.readDirectory(path.dirname(target.overlayPath))).toEqual(["lessons.md"]);

        // Permanent rename failure cleans up temp file and preserves prior committed overlay.
        const permanentFailFs = FileSystem.FileSystem.of({
          ...fs,
          rename: (oldPath, newPath) => {
            if (oldPath.includes(".lessons.md.")) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: newPath,
                  cause: Object.assign(new Error("EIO, permanent failure"), { code: "EIO" }),
                }),
              );
            }
            return fs.rename(oldPath, newPath);
          },
        });
        const failed = yield* Effect.result(
          writeProjectLessonOverlay({
            overlayPath: target.overlayPath,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            expectedContentHash: written.contentHash,
            content: "## 2026-11-27\n\n- deadbeef Should not replace",
          }).pipe(Effect.provideService(FileSystem.FileSystem, permanentFailFs)),
        );
        expect(Result.isFailure(failed)).toBe(true);
        expect(yield* fs.readDirectory(path.dirname(target.overlayPath))).toEqual(["lessons.md"]);
        expect(yield* fs.readFileString(target.overlayPath)).toBe(content);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes concurrent public writeProjectLessonOverlay calls with the same hash so one succeeds and one conflicts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-pub-race-" }),
          );
          const path = yield* Path.Path;
          const ancestor = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-pub-race-state-" }),
          );
          const stateDir = path.join(ancestor, "state");
          yield* fs.makeDirectory(stateDir);
          const restrictedFs = FileSystem.make({
            ...fs,
            readDirectory: (dir) =>
              dir === ancestor
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "readDirectory",
                      pathOrDescriptor: dir,
                    }),
                  )
                : fs.readDirectory(dir),
          });
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const target = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          const absentHash = computeProjectLessonContentHash(null);
          const firstDraft = "## 2026-11-27\n\n- a1b2c3d4 First draft";
          const secondDraft = "## 2026-11-27\n\n- b2c3d4e5 Second draft";

          const [firstOutcome, secondOutcome] = yield* Effect.all(
            [
              Effect.result(
                writeProjectLessonOverlay({
                  overlayPath: target.overlayPath,
                  stateDir,
                  authorizedProjectId: PROJECT_ID,
                  expectedContentHash: absentHash,
                  content: firstDraft,
                }),
              ),
              Effect.result(
                writeProjectLessonOverlay({
                  overlayPath: target.overlayPath,
                  stateDir,
                  authorizedProjectId: PROJECT_ID,
                  expectedContentHash: absentHash,
                  content: secondDraft,
                }),
              ),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.provideService(FileSystem.FileSystem, restrictedFs));

          const outcomes = [firstOutcome, secondOutcome];
          const successes = outcomes.filter(Result.isSuccess);
          const failures = outcomes.filter(Result.isFailure);
          expect(successes).toHaveLength(1);
          expect(failures).toHaveLength(1);
          expect(isOverlayConflictError(failures[0]!.failure)).toBe(true);

          const winnerContent = Result.isSuccess(firstOutcome) ? firstDraft : secondDraft;
          expect(yield* fs.readFileString(target.overlayPath)).toBe(winnerContent);
          const write = (content: string, fileSystem = restrictedFs) =>
            writeProjectLessonOverlay({
              overlayPath: target.overlayPath,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              content,
            }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
          const started = yield* Deferred.make<void>();
          const removed = yield* Deferred.make<void>();
          const queued = yield* Deferred.make<void>();
          const writerFs = FileSystem.make({
            ...restrictedFs,
            realPath: (name) =>
              restrictedFs
                .realPath(name)
                .pipe(
                  Effect.tap(() =>
                    Deferred.succeed(started, undefined).pipe(
                      Effect.andThen(Deferred.await(removed)),
                    ),
                  ),
                ),
          });
          const writer = yield* withProjectLessonOverlayLock(
            target.overlayPath,
            Effect.gen(function* () {
              const waiting = yield* write("edited", writerFs).pipe(
                Effect.provideService(
                  LessonMutationQueue,
                  Deferred.succeed(queued, undefined).pipe(Effect.asVoid),
                ),
                Effect.forkChild(),
              );
              yield* Deferred.await(started);
              yield* write("");
              yield* Deferred.succeed(removed, undefined);
              yield* Effect.raceFirst(Deferred.await(queued), Fiber.join(waiting));
              expect(yield* Deferred.isDone(queued)).toBe(true);
              return waiting;
            }),
          ).pipe(Effect.provideService(FileSystem.FileSystem, restrictedFs));
          yield* Fiber.join(writer);
          expect(yield* fs.readFileString(target.overlayPath)).toBe("edited");
          yield* write("");
          expect(yield* fs.exists(target.overlayPath)).toBe(false);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rechecks expectedContentHash before retrying a delayed Windows rename replacement",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-win-recheck-" }),
          );
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-win-recheck-state-" }),
          );
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const target = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          const initial = yield* writeProjectLessonOverlay({
            overlayPath: target.overlayPath,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            content: "## 2026-11-27\n\n- a1b2c3d4 Initial rule",
          });

          const renameLocked = yield* Deferred.make<void>();
          let lockedOnce = false;
          const flakyWinFs = FileSystem.FileSystem.of({
            ...fs,
            rename: (oldPath, newPath) => {
              if (!lockedOnce && oldPath.includes(".lessons.md.")) {
                lockedOnce = true;
                return Deferred.succeed(renameLocked, undefined).pipe(
                  Effect.andThen(
                    Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "rename",
                        pathOrDescriptor: newPath,
                        cause: Object.assign(new Error("EBUSY, simulated Windows lock"), {
                          code: "EBUSY",
                        }),
                      }),
                    ),
                  ),
                );
              }
              return fs.rename(oldPath, newPath);
            },
          });

          const winLayer = Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, flakyWinFs),
            Layer.succeed(HostProcess.Platform, "win32"),
          );

          const writeFiber = yield* writeProjectLessonOverlay({
            overlayPath: target.overlayPath,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            expectedContentHash: initial.contentHash,
            content: "## 2026-11-27\n\n- b2c3d4e5 Stale retry draft",
          }).pipe(Effect.result, Effect.provide(winLayer), Effect.forkChild());

          yield* Deferred.await(renameLocked);
          const externalEdit = "## 2026-11-27\n\n- c3d4e5f6 Concurrent external edit during lock\n";
          yield* fs.writeFileString(target.overlayPath, externalEdit);
          yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.millis(200));

          const outcome = yield* Fiber.join(writeFiber);
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome)) {
            expect(isOverlayConflictError(outcome.failure)).toBe(true);
          }
          expect(yield* fs.readFileString(target.overlayPath)).toBe(externalEdit);
          expect(yield* fs.readDirectory(path.dirname(target.overlayPath))).toEqual(["lessons.md"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "rejects outside-workspace, path-confusion, and symlink/junction seed paths in both overlay and toolkit callers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parent = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-seed-guard-" }),
          );
          const root = path.join(parent, "ws");
          const siblingPrefixRoot = path.join(parent, "ws-evil");
          const outsideDir = path.join(parent, "outside");
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-seed-guard-state-" }),
          );
          yield* fs.makeDirectory(root, { recursive: true });
          yield* fs.makeDirectory(path.join(siblingPrefixRoot, ".agents"), { recursive: true });
          yield* fs.makeDirectory(outsideDir, { recursive: true });

          const outsideSeed = path.join(outsideDir, "lessons.md");
          const siblingSeed = path.join(siblingPrefixRoot, ".agents", "lessons.md");
          const secretText = "SECRET_OUTSIDE_LESSON_MUST_NOT_LEAK";
          yield* fs.writeFileString(outsideSeed, `## 2026-11-20\n\n- a1b2c3d4 ${secretText}\n`);
          yield* fs.writeFileString(siblingSeed, `## 2026-11-20\n\n- b2c3d4e5 ${secretText}\n`);

          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );

          // Caller-supplied outside-workspace seedPath, sibling-prefix path-confusion, traversal, and non-seed files must fail closed.
          const inWorkspaceNonSeed = path.join(root, "README.md");
          yield* fs.writeFileString(
            inWorkspaceNonSeed,
            `## 2026-11-20\n\n- c3d4e5f6 ${secretText}\n`,
          );
          const traversalSeed = path.join(root, ".agents", "..", "..", "outside", "lessons.md");
          for (const badSeedPath of [outsideSeed, siblingSeed, traversalSeed, inWorkspaceNonSeed]) {
            let sawSecret = false;
            const outcome = yield* Effect.result(
              mutateProjectLessonOverlay({
                selectedRoot: root,
                stateDir,
                authorizedProjectId: PROJECT_ID,
                seedPath: badSeedPath,
                mutate: ({ snapshot }) => {
                  if (snapshot.seed.raw.includes(secretText)) sawSecret = true;
                  return Effect.succeed({ content: null, result: undefined });
                },
              }).pipe(Effect.provide(storeLayer)),
            );
            expect(sawSecret).toBe(false);
            expect(Result.isFailure(outcome)).toBe(true);
            if (Result.isFailure(outcome)) {
              expect(isOverlayAccessError(outcome.failure)).toBe(true);
            }

            const directSnapshot = yield* Effect.result(
              readProjectLessonsSnapshot({
                stateDir,
                authorizedProjectId: PROJECT_ID,
                workspaceRoot: root,
                seedPath: badSeedPath,
                overlayPath: undefined,
              }),
            );
            expect(Result.isFailure(directSnapshot)).toBe(true);
            if (Result.isFailure(directSnapshot)) {
              expect(isOverlayAccessError(directSnapshot.failure)).toBe(true);
            }
          }

          // Directory junction (Windows) or symlink (POSIX) at <root>/.agents pointing outside must fail closed
          // for BOTH mutateProjectLessonOverlay and ec_lesson_read.
          const agentsLink = path.join(root, ".agents");
          yield* createDirectoryLink(outsideDir, agentsLink);

          let sawLinkedSecret = false;
          const linkedMutate = yield* Effect.result(
            mutateProjectLessonOverlay({
              selectedRoot: root,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              mutate: ({ snapshot }) => {
                if (snapshot.seed.raw.includes(secretText)) sawLinkedSecret = true;
                return Effect.succeed({ content: null, result: undefined });
              },
            }).pipe(Effect.provide(storeLayer)),
          );
          expect(sawLinkedSecret).toBe(false);
          expect(Result.isFailure(linkedMutate)).toBe(true);
          if (Result.isFailure(linkedMutate)) {
            expect(isOverlayAccessError(linkedMutate.failure)).toBe(true);
          }

          const toolkitLayer = makeLessonToolkitLayer({ stateDir, workspaceRoot: root });
          const linkedRead = yield* Effect.result(
            callLessonTool("ec_lesson_read", {}).pipe(Effect.provide(toolkitLayer)),
          );
          expect(Result.isFailure(linkedRead)).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "serializes concurrent write and mutate calls addressing the same physical overlay via a directory junction/symlink alias",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parent = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-alias-lock-" }),
          );
          const root = path.join(parent, "ws");
          const stateDirReal = path.join(parent, "state-real");
          const stateDirAlias = path.join(parent, "state-alias");
          yield* fs.makeDirectory(root, { recursive: true });
          yield* fs.makeDirectory(stateDirReal, { recursive: true });
          yield* createDirectoryLink(stateDirReal, stateDirAlias);

          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const realTarget = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir: stateDirReal,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;
          const aliasTarget = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir: stateDirAlias,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;
          expect(aliasTarget.overlayPath).not.toBe(realTarget.overlayPath);

          // Case 1: Two concurrent public writes against the same absent physical file via real vs alias stateDir.
          const absentHash = computeProjectLessonContentHash(null);
          const draftA = "## 2026-11-27\n\n- a1b2c3d4 Real state dir draft";
          const draftB = "## 2026-11-27\n\n- b2c3d4e5 Alias state dir draft";
          const [outcomeA, outcomeB] = yield* Effect.all(
            [
              Effect.result(
                writeProjectLessonOverlay({
                  overlayPath: realTarget.overlayPath,
                  stateDir: stateDirReal,
                  authorizedProjectId: PROJECT_ID,
                  expectedContentHash: absentHash,
                  content: draftA,
                }),
              ),
              Effect.result(
                writeProjectLessonOverlay({
                  overlayPath: aliasTarget.overlayPath,
                  stateDir: stateDirAlias,
                  authorizedProjectId: PROJECT_ID,
                  expectedContentHash: absentHash,
                  content: draftB,
                }),
              ),
            ],
            { concurrency: "unbounded" },
          );

          const outcomes = [outcomeA, outcomeB];
          expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
          expect(outcomes.filter(Result.isFailure)).toHaveLength(1);
          const loser = outcomes.find(Result.isFailure)!;
          expect(isOverlayConflictError(loser.failure)).toBe(true);
          const winner = outcomes.find(Result.isSuccess)!.success;

          // Case 2: mutateProjectLessonOverlay via stateDirReal and writeProjectLessonOverlay via stateDirAlias share one lock.
          const holderEntered = yield* Deferred.make<void>();
          const waiterQueued = yield* Deferred.make<void>();
          const releaseHolder = yield* Deferred.make<void>();

          const mutateLayer = Layer.mergeAll(
            storeLayer,
            Layer.succeed(
              LessonMutationGate,
              Deferred.succeed(holderEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHolder)),
              ),
            ),
          );
          const aliasWriteLayer = Layer.succeed(
            LessonMutationQueue,
            Deferred.succeed(waiterQueued, undefined).pipe(Effect.asVoid),
          );

          const mutateFiber = yield* mutateProjectLessonOverlay({
            selectedRoot: root,
            stateDir: stateDirReal,
            authorizedProjectId: PROJECT_ID,
            mutate: ({ snapshot }) =>
              Effect.succeed({
                content: applyLessonInsert(snapshot.stored, {
                  id: "c3d4e5f6",
                  date: "2026-11-27",
                  text: "Mutated via real state dir",
                }),
                result: "mutated",
              }),
          }).pipe(Effect.provide(mutateLayer), Effect.forkChild());

          yield* Deferred.await(holderEntered);

          const aliasWriteFiber = yield* writeProjectLessonOverlay({
            overlayPath: aliasTarget.overlayPath,
            stateDir: stateDirAlias,
            authorizedProjectId: PROJECT_ID,
            expectedContentHash: winner.contentHash,
            content: "## 2026-11-27\n\n- deadbeef Stale alias write",
          }).pipe(Effect.result, Effect.provide(aliasWriteLayer), Effect.forkChild());

          yield* Deferred.await(waiterQueued);
          yield* Deferred.succeed(releaseHolder, undefined);

          const mutateResult = yield* Fiber.join(mutateFiber);
          const aliasWriteOutcome = yield* Fiber.join(aliasWriteFiber);
          expect(mutateResult.result).toBe("mutated");
          expect(Result.isFailure(aliasWriteOutcome)).toBe(true);
          if (Result.isFailure(aliasWriteOutcome)) {
            expect(isOverlayConflictError(aliasWriteOutcome.failure)).toBe(true);
          }
          expect(yield* fs.readFileString(realTarget.overlayPath)).toContain(
            "Mutated via real state dir",
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rechecks expectedContentHash after temp-file staging immediately before the first rename on every platform",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-stage-race-" }),
          );
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-stage-race-state-" }),
          );
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const target = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          for (const platform of ["linux", "win32"] as const) {
            const baseline = yield* writeProjectLessonOverlay({
              overlayPath: target.overlayPath,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              content: `## 2026-11-27\n\n- a1b2c3d4 Baseline for ${platform}`,
            });
            const foreignEdit = `## 2026-11-27\n\n- f00dbabe Foreign edit during staging on ${platform}\n`;
            let injectedForeignEdit = false;

            const racingFs = FileSystem.FileSystem.of({
              ...fs,
              open: (filePath, options) =>
                fs.open(filePath, options).pipe(
                  Effect.tap(() =>
                    Effect.addFinalizer(() =>
                      Effect.gen(function* () {
                        if (!injectedForeignEdit && filePath.includes(".lessons.md.")) {
                          injectedForeignEdit = true;
                          yield* fs
                            .writeFileString(target.overlayPath, foreignEdit)
                            .pipe(Effect.orDie);
                        }
                      }),
                    ),
                  ),
                ),
            });

            const platformLayer = Layer.mergeAll(
              Layer.succeed(FileSystem.FileSystem, racingFs),
              Layer.succeed(HostProcess.Platform, platform),
            );

            const outcome = yield* Effect.result(
              writeProjectLessonOverlay({
                overlayPath: target.overlayPath,
                stateDir,
                authorizedProjectId: PROJECT_ID,
                expectedContentHash: baseline.contentHash,
                content: `## 2026-11-27\n\n- deadbeef Must not overwrite ${platform}`,
              }).pipe(Effect.provide(platformLayer)),
            );

            expect(injectedForeignEdit).toBe(true);
            expect(Result.isFailure(outcome)).toBe(true);
            if (Result.isFailure(outcome)) {
              expect(isOverlayConflictError(outcome.failure)).toBe(true);
            }
            expect(yield* fs.readFileString(target.overlayPath)).toBe(foreignEdit);
            expect(yield* fs.readDirectory(path.dirname(target.overlayPath))).toEqual([
              "lessons.md",
            ]);
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects inconsistent canonical spelling below a case-sensitive directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = "/state";
      const target = computeRegisteredProjectLessonOverlayPath(stateDir, PROJECT_ID, path);
      const sibling = path.join(path.dirname(target), "LESSONS.MD");
      const info = yield* fs.stat(yield* fs.makeTempDirectoryScoped());
      const notFound = (method: string, name: string) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method,
            pathOrDescriptor: name,
          }),
        );
      const content = new Map([[sibling, "original"]]);
      let siblingReads = 0;
      const parents = new Set([stateDir, "/"]);
      for (let dir = path.dirname(target); dir !== stateDir; dir = path.dirname(dir)) {
        parents.add(dir);
      }
      const paths = [...parents, sibling];
      const canonical = (name: string) =>
        name === target
          ? sibling
          : name === "/state/PROJECT-LESSONS"
            ? "/state/project-lessons"
            : name;
      const fixture = FileSystem.makeNoop({
        realPath: (name) =>
          paths.includes(canonical(name))
            ? Effect.succeed(canonical(name))
            : notFound("realPath", name),
        stat: (name) => {
          const index = paths.indexOf(canonical(name));
          return index < 0
            ? notFound("stat", name)
            : Effect.succeed({
                ...info,
                ino: Option.some(BigInt(index + 1)),
                type: canonical(name) === sibling ? "File" : "Directory",
              });
        },
        readDirectory: (dir) =>
          Effect.succeed(
            [...paths, target]
              .filter((p) => p !== dir && path.dirname(p) === dir)
              .map((p) => path.basename(p)),
          ),
        readLink: (name) => notFound("readLink", name),
        readFile: (name) => {
          if (canonical(name) !== sibling) return notFound("readFile", name);
          siblingReads += 1;
          return Effect.succeed(new TextEncoder().encode(content.get(sibling)));
        },
        remove: (name) =>
          Effect.sync(() => {
            content.delete(canonical(name));
          }),
      });
      const outcome = yield* Effect.result(
        writeProjectLessonOverlay({
          stateDir,
          overlayPath: target,
          authorizedProjectId: PROJECT_ID,
          content: "",
        }).pipe(Effect.provideService(FileSystem.FileSystem, fixture)),
      );
      expect(Result.isFailure(outcome) && isOverlayAccessError(outcome.failure)).toBe(true);
      const context = { workspaceRoot: stateDir, stateDir, authorizedProjectId: PROJECT_ID };
      const snapshot = yield* Effect.result(
        readProjectLessonsSnapshot({ ...context, overlayPath: target }).pipe(
          Effect.provideService(FileSystem.FileSystem, fixture),
        ),
      );
      expect.soft(Result.isFailure(snapshot) && isOverlayAccessError(snapshot.failure)).toBe(true);
      let callbackCalled = false;
      const toolkit = makeLessonToolkitLayer({ ...context, fileSystem: fixture });
      const mutation = yield* Effect.result(
        mutateProjectLessonOverlay({
          ...context,
          selectedRoot: stateDir,
          mutate: () => {
            callbackCalled = true;
            return Effect.succeed({ content: null, result: undefined });
          },
        }).pipe(Effect.provide(toolkit)),
      );
      expect.soft(Result.isFailure(mutation) && isOverlayAccessError(mutation.failure)).toBe(true);
      expect.soft(callbackCalled).toBe(false);
      for (const name of ["ec_lesson_read", "ec_lesson_search"] as const) {
        const response = yield* Effect.result(
          callLessonTool(name, name === "ec_lesson_search" ? { query: "original" } : {}).pipe(
            Effect.provide(toolkit),
          ),
        );
        expect.soft(response).toMatchObject({
          _tag: "Failure",
          failure: {
            code: "invalid_request",
            message: expect.stringContaining("registered directory"),
          },
        });
      }
      expect(siblingReads).toBe(0);
      expect(content.get(sibling)).toBe("original");
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodePath.layerPosix))),
  );

  it.effect(
    "enforces POSIX case sensitivity and treats literal backslashes as filename characters on POSIX",
    () =>
      Effect.gen(function* () {
        const makePosixFs = (realMap: ReadonlyMap<string, string>) => {
          const notFound = (p: string) =>
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "realPath",
              pathOrDescriptor: p,
              cause: new Error(`ENOENT: ${p}`),
            });
          return FileSystem.makeNoop({
            realPath: (p) => {
              const resolved = realMap.get(p);
              return resolved !== undefined ? Effect.succeed(resolved) : Effect.fail(notFound(p));
            },
            readLink: (p) => Effect.fail(notFound(p)),
            exists: (p) => Effect.succeed(realMap.has(p)),
          });
        };

        const realPaths = new Map<string, string>([
          ["/tmp", "/tmp"],
          ["/tmp/WS", "/tmp/WS"],
          ["/tmp/WS/.agents", "/tmp/WS/.agents"],
          ["/tmp/WS/.agents/lessons.md", "/tmp/WS/.agents/lessons.md"],
          ["/tmp/ws", "/tmp/ws"],
          ["/tmp/ws/.agents", "/tmp/ws/.agents"],
          ["/tmp/ws/.agents/lessons.md", "/tmp/ws/.agents/lessons.md"],
          ["/tmp/ws\\evil", "/tmp/ws\\evil"],
          ["/tmp/ws\\evil/.agents", "/tmp/ws\\evil/.agents"],
          ["/tmp/ws\\evil/.agents/lessons.md", "/tmp/ws\\evil/.agents/lessons.md"],
          ["/tmp/ws\\dir", "/tmp/ws\\dir"],
          ["/tmp/ws\\dir/.agents", "/tmp/ws\\dir/.agents"],
          ["/tmp/ws\\dir/.agents/lessons.md", "/tmp/ws\\dir/.agents/lessons.md"],
          ["/tmp/ws/dir", "/tmp/ws/dir"],
          ["/tmp/ws/dir/.agents", "/tmp/ws/dir/.agents"],
          ["/tmp/ws/dir/.agents/lessons.md", "/tmp/ws/dir/.agents/lessons.md"],
        ]);
        // Symlink inside /tmp/WS pointing to a sibling whose name starts with lowercase "ws\" (triggers Windows-mode confusion if "\" switches containment rules).
        const redirectedRealPaths = new Map<string, string>([
          ["/tmp", "/tmp"],
          ["/tmp/WS", "/tmp/WS"],
          ["/tmp/WS/.agents", "/tmp/ws\\evil"],
          ["/tmp/WS/.agents/lessons.md", "/tmp/ws\\evil/lessons.md"],
          ["/tmp/ws", "/tmp/ws"],
          ["/tmp/ws/.agents", "/tmp/ws\\evil"],
          ["/tmp/ws/.agents/lessons.md", "/tmp/ws\\evil/lessons.md"],
          ["/tmp/ws\\evil", "/tmp/ws\\evil"],
          ["/tmp/ws\\evil/lessons.md", "/tmp/ws\\evil/lessons.md"],
        ]);
        const posixLayer = Layer.mergeAll(
          NodePath.layerPosix,
          Layer.succeed(FileSystem.FileSystem, makePosixFs(realPaths)),
        );
        const redirectedPosixLayer = Layer.mergeAll(
          NodePath.layerPosix,
          Layer.succeed(FileSystem.FileSystem, makePosixFs(redirectedRealPaths)),
        );

        // Case-distinct POSIX sibling must fail closed.
        const caseSibling = yield* Effect.result(
          resolveProjectLessonSeedPath("/tmp/WS", "/tmp/ws/.agents/lessons.md").pipe(
            Effect.provide(posixLayer),
          ),
        );
        expect(Result.isFailure(caseSibling)).toBe(true);
        if (Result.isFailure(caseSibling)) {
          expect(isOverlayAccessError(caseSibling.failure)).toBe(true);
        }

        // Literal backslash sibling (/tmp/ws\evil) must NOT compare as child of /tmp/ws or /tmp/WS.
        const backslashSibling = yield* Effect.result(
          resolveProjectLessonSeedPath("/tmp/ws", "/tmp/ws\\evil/.agents/lessons.md").pipe(
            Effect.provide(posixLayer),
          ),
        );
        expect(Result.isFailure(backslashSibling)).toBe(true);
        if (Result.isFailure(backslashSibling)) {
          expect(isOverlayAccessError(backslashSibling.failure)).toBe(true);
        }

        const backslashCaseSibling = yield* Effect.result(
          resolveProjectLessonSeedPath("/tmp/WS", "/tmp/ws\\evil/.agents/lessons.md").pipe(
            Effect.provide(posixLayer),
          ),
        );
        expect(Result.isFailure(backslashCaseSibling)).toBe(true);
        if (Result.isFailure(backslashCaseSibling)) {
          expect(isOverlayAccessError(backslashCaseSibling.failure)).toBe(true);
        }

        // Symlink at /tmp/WS/.agents -> /tmp/ws\evil and /tmp/ws/.agents -> /tmp/ws\evil must both fail closed.
        const caseRedirected = yield* Effect.result(
          resolveProjectLessonSeedPath("/tmp/WS").pipe(Effect.provide(redirectedPosixLayer)),
        );
        expect(Result.isFailure(caseRedirected)).toBe(true);
        if (Result.isFailure(caseRedirected)) {
          expect(isOverlayAccessError(caseRedirected.failure)).toBe(true);
        }

        const sameCaseRedirected = yield* Effect.result(
          resolveProjectLessonSeedPath("/tmp/ws").pipe(Effect.provide(redirectedPosixLayer)),
        );
        expect(Result.isFailure(sameCaseRedirected)).toBe(true);
        if (Result.isFailure(sameCaseRedirected)) {
          expect(isOverlayAccessError(sameCaseRedirected.failure)).toBe(true);
        }

        // Legitimate POSIX workspace directory containing a literal backslash accepts its own seed,
        // while rejecting the distinct slash-separated path /tmp/ws/dir/.agents/lessons.md.
        const validBackslashRoot = yield* resolveProjectLessonSeedPath("/tmp/ws\\dir").pipe(
          Effect.provide(posixLayer),
        );
        expect(validBackslashRoot.seedPath).toBe("/tmp/ws\\dir/.agents/lessons.md");
        expect(validBackslashRoot.relative).toBe(".agents/lessons.md");

        const distinctSlashSibling = yield* Effect.result(
          resolveProjectLessonSeedPath("/tmp/ws\\dir", "/tmp/ws/dir/.agents/lessons.md").pipe(
            Effect.provide(posixLayer),
          ),
        );
        expect(Result.isFailure(distinctSlashSibling)).toBe(true);
        if (Result.isFailure(distinctSlashSibling)) {
          expect(isOverlayAccessError(distinctSlashSibling.failure)).toBe(true);
        }
      }),
  );

  it("ignores headings and lesson bullets inside top-level multiline HTML comments and fenced code blocks", () => {
    const doc = [
      "## 2026-11-27",
      "",
      "<!--",
      "## 2026-11-28",
      "- deadbeef Commented out lesson",
      '  <!-- ec_lesson: {"domain":"comment"} -->',
      "-->",
      "",
      "```markdown",
      "## 2026-11-29",
      "- cafebabe Fenced backtick lesson",
      "```",
      "",
      "~~~md",
      "## 2026-11-30",
      "- feedface Fenced tilde lesson",
      "~~~",
      "",
      "- a1b2c3d4 Real lesson under original date",
      "",
    ].join("\n");

    const parsedStored = parseLessonsDocument(doc, false);
    expect(parsedStored.lessons.map((l) => [l.entry.id, l.entry.date])).toEqual([
      ["a1b2c3d4", "2026-11-27"],
    ]);

    const parsedSeed = parseLessonsDocument(doc, true);
    expect(parsedSeed.lessons.map((l) => [l.entry.id, l.entry.date])).toEqual([
      ["a1b2c3d4", "2026-11-27"],
    ]);

    // Upserting deadbeef inserts a new real bullet instead of rewriting the commented bullet.
    const upserted = applyLessonUpsert(parsedStored, {
      id: "deadbeef",
      date: "2026-11-27",
      text: "Real new deadbeef lesson",
    });
    expect(upserted).toContain("<!--\n## 2026-11-28\n- deadbeef Commented out lesson\n");
    expect(upserted).toContain(
      "- a1b2c3d4 Real lesson under original date\n- deadbeef Real new deadbeef lesson\n",
    );

    // Inserting under 2026-11-28 creates a real heading rather than inserting inside the HTML comment.
    const inserted28 = applyLessonInsert(parsedStored, {
      id: "12345678",
      date: "2026-11-28",
      text: "Real lesson on 2026-11-28",
    });
    expect(inserted28).toContain("<!--\n## 2026-11-28\n- deadbeef Commented out lesson\n");
    expect(inserted28.endsWith("## 2026-11-28\n\n- 12345678 Real lesson on 2026-11-28\n")).toBe(
      true,
    );
  });

  it("preserves nested bullet metadata ownership across parse, update, and removal", () => {
    const doc = [
      "## 2026-11-27",
      "",
      "- a1b2c3d4 Parent without own metadata",
      "  - Nested subitem",
      '    <!-- ec_lesson: {"privateNote":"belongs to subitem"} -->',
      "- b2c3d4e5 Parent with own metadata",
      '  <!-- ec_lesson: {"domain":"parent"} -->',
      "  - Second nested subitem",
      '    <!-- ec_lesson: {"privateNote":"belongs to second subitem"} -->',
      "- deadbeef Trailing sibling",
      "",
    ].join("\n");

    const parsed = parseLessonsDocument(doc, false);
    expect(parsed.lessons).toHaveLength(3);
    expect(parsed.lessons[0]?.rawMetadata).toBeUndefined();
    expect(parsed.lessons[1]?.rawMetadata).toEqual({ domain: "parent" });

    // Updating the first parent inserts its metadata at parent indentation and leaves nested metadata untouched.
    const updatedFirst = applyLessonUpdate(
      parsed,
      parsed.lessons[0]!,
      {
        ...parsed.lessons[0]!.entry,
        text: "Updated parent without prior metadata",
      },
      {
        updateBulletLine: true,
        extraMetadata: { domain: "testing" },
      },
    );
    expect(updatedFirst).toContain(
      [
        "- a1b2c3d4 Updated parent without prior metadata",
        '  <!-- ec_lesson: {"domain":"testing"} -->',
        "  - Nested subitem",
        '    <!-- ec_lesson: {"privateNote":"belongs to subitem"} -->',
      ].join("\n"),
    );

    const reparsedFirst = parseLessonsDocument(updatedFirst, false);
    expect(reparsedFirst.lessons[0]?.rawMetadata).toEqual({ domain: "testing" });

    // Removing the first parent deletes only parent bullet and parent metadata, leaving nested bullet + its metadata intact.
    const removedFirst = applyLessonRemove(reparsedFirst, reparsedFirst.lessons[0]!);
    expect(removedFirst).not.toContain("Updated parent without prior metadata");
    expect(removedFirst).not.toContain('"domain":"testing"');
    expect(removedFirst).toContain(
      '  - Nested subitem\n    <!-- ec_lesson: {"privateNote":"belongs to subitem"} -->\n',
    );

    // Removing the second parent also leaves its nested bullet + metadata intact.
    const reparsedAfterFirstRemove = parseLessonsDocument(removedFirst, false);
    const secondParent = reparsedAfterFirstRemove.lessons.find((l) => l.entry.id === "b2c3d4e5")!;
    const removedSecond = applyLessonRemove(reparsedAfterFirstRemove, secondParent);
    expect(removedSecond).not.toContain("Parent with own metadata");
    expect(removedSecond).not.toContain('"domain":"parent"');
    expect(removedSecond).toContain(
      '  - Second nested subitem\n    <!-- ec_lesson: {"privateNote":"belongs to second subitem"} -->\n',
    );
  });

  it("preserves original CRLF/LF delimiters, surrounding blank lines, and final newline byte-for-byte outside target ranges", () => {
    const prefix =
      "\r\n# Project Notes\r\n\r\n## 2026-11-26\r\n\r\n- 11111111 Earlier CRLF lesson\r\n\r\n## 2026-11-27\r\n\r\n";
    const targetBlock = '- a1b2c3d4 Target lesson\r\n  <!-- ec_lesson: {"domain":"old"} -->\r\n';
    const suffixWithFinalCrlf =
      '\r\n- deadbeef Mixed LF sibling\n  <!-- ec_lesson: {"domain":"keep"} -->\r\n\r\n';
    const fullWithFinal = `${prefix}${targetBlock}${suffixWithFinalCrlf}`;

    const parsedWithFinal = parseLessonsDocument(fullWithFinal, false);
    const target = parsedWithFinal.lessons.find((l) => l.entry.id === "a1b2c3d4")!;

    // Update target metadata -> exact byte equality before and after target range, including CRLF and trailing blanks.
    const updated = applyLessonUpdate(parsedWithFinal.lines, target, target.entry, {
      extraMetadata: { domain: "new" },
    });
    expect(updated).toBe(
      `${prefix}- a1b2c3d4 Target lesson\r\n  <!-- ec_lesson: {"domain":"new"} -->\r\n${suffixWithFinalCrlf}`,
    );

    // Remove target -> exact byte equality of prefix + suffix (does NOT strip leading/trailing/surrounding blank lines or CRLF).
    const removed = applyLessonRemove(parsedWithFinal.lines, target);
    expect(removed).toBe(`${prefix}${suffixWithFinalCrlf}`);

    // Without final newline: updating and removing preserve absence of final newline and unrelated CRLF.
    const suffixNoFinal = "\r\n- deadbeef Last line without newline";
    const fullNoFinal = `${prefix}${targetBlock}${suffixNoFinal}`;
    const parsedNoFinal = parseLessonsDocument(fullNoFinal, false);
    const targetNoFinal = parsedNoFinal.lessons.find((l) => l.entry.id === "a1b2c3d4")!;
    const updatedNoFinal = applyLessonUpdate(
      parsedNoFinal.lines,
      targetNoFinal,
      targetNoFinal.entry,
      {
        extraMetadata: { domain: "updated" },
      },
    );
    expect(updatedNoFinal).toBe(
      `${prefix}- a1b2c3d4 Target lesson\r\n  <!-- ec_lesson: {"domain":"updated"} -->\r\n${suffixNoFinal}`,
    );
    expect(applyLessonRemove(parsedNoFinal.lines, targetNoFinal)).toBe(`${prefix}${suffixNoFinal}`);

    // Inserting into an existing CRLF section preserves all untouched bytes and uses CRLF for inserted lines.
    const insertedExisting = applyLessonInsert(parsedWithFinal.lines, {
      id: "22222222",
      date: "2026-11-26",
      text: "Inserted into CRLF section",
    });
    expect(insertedExisting).toBe(
      "\r\n# Project Notes\r\n\r\n## 2026-11-26\r\n\r\n- 11111111 Earlier CRLF lesson\r\n- 22222222 Inserted into CRLF section\r\n\r\n## 2026-11-27\r\n\r\n" +
        targetBlock +
        suffixWithFinalCrlf,
    );

    // Removing the sole lesson of a middle dated section leaves adjacent sections and their separator intact.
    const sectionA = "# Notes\r\n\r\n## 2026-11-26\r\n\r\n- 11111111 Keep A\r\n\r\n";
    const sectionB = "## 2026-11-27\r\n\r\n- a1b2c3d4 Sole lesson in B\r\n\r\n";
    const sectionC = "## 2026-11-28\r\n\r\n- 33333333 Keep C\r\n";
    const parsedMulti = parseLessonsDocument(`${sectionA}${sectionB}${sectionC}`, false);
    const soleB = parsedMulti.lessons.find((l) => l.entry.id === "a1b2c3d4")!;
    expect(applyLessonRemove(parsedMulti.lines, soleB)).toBe(`${sectionA}${sectionC}`);
  });

  it("matches standard UTF-8 SHA-256 digests without Node builtin imports", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
    expect(lessonIdForText("abc")).toBe("ba7816bf");
  });

  it("ignores multiline HTML comments opened inline after prose while respecting code spans and fences", () => {
    const doc = [
      "## 2026-11-27",
      "",
      "Ordinary prose before <!--",
      "## 2026-11-28",
      "- deadbeef Hidden inside inline multiline comment",
      '  <!-- ec_lesson: {"domain":"hidden"} -->',
      "-->",
      "Mention `<!--` and `` `<!--` `` in code spans without starting a comment.",
      "```html",
      "<!-- unclosed comment inside a fenced block",
      "```",
      "- a1b2c3d4 Visible lesson after inline comment",
      "",
    ].join("\n");

    const parsedStored = parseLessonsDocument(doc, false);
    expect(parsedStored.lessons.map((l) => [l.entry.id, l.entry.date])).toEqual([
      ["a1b2c3d4", "2026-11-27"],
    ]);
    const parsedSeed = parseLessonsDocument(doc, true);
    expect(parsedSeed.lessons.map((l) => [l.entry.id, l.entry.date])).toEqual([
      ["a1b2c3d4", "2026-11-27"],
    ]);

    const upserted = applyLessonUpsert(parsedStored, {
      id: "deadbeef",
      date: "2026-11-27",
      text: "Real new deadbeef lesson",
    });
    expect(upserted).toContain(
      "Ordinary prose before <!--\n## 2026-11-28\n- deadbeef Hidden inside inline multiline comment\n",
    );
    const reparsed = parseLessonsDocument(upserted, false);
    expect(reparsed.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
      ["a1b2c3d4", "Visible lesson after inline comment"],
      ["deadbeef", "Real new deadbeef lesson"],
    ]);
  });

  it("inserts before unclosed terminal fences or HTML comments so inserted lessons always reparse", () => {
    const unclosedFenceDoc = [
      "## 2026-11-27",
      "",
      "- a1b2c3d4 Original lesson",
      "",
      "```markdown",
      "unclosed terminal fence body",
    ].join("\n");

    const sameDateFence = applyLessonUpsert(parseLessonsDocument(unclosedFenceDoc, false), {
      id: "b2c3d4e5",
      date: "2026-11-27",
      text: "Inserted before unclosed fence",
    });
    const reparsedSameDateFence = parseLessonsDocument(sameDateFence, false);
    expect(reparsedSameDateFence.lessons.map((l) => [l.entry.id, l.entry.date])).toEqual([
      ["a1b2c3d4", "2026-11-27"],
      ["b2c3d4e5", "2026-11-27"],
    ]);
    expect(sameDateFence).toContain("```markdown\nunclosed terminal fence body");

    const newDateFence = applyLessonUpsert(parseLessonsDocument(unclosedFenceDoc, false), {
      id: "c3d4e5f6",
      date: "2026-11-28",
      text: "New date inserted before unclosed fence",
    });
    const reparsedNewDateFence = parseLessonsDocument(newDateFence, false);
    expect(reparsedNewDateFence.lessons.map((l) => [l.entry.id, l.entry.date])).toEqual([
      ["a1b2c3d4", "2026-11-27"],
      ["c3d4e5f6", "2026-11-28"],
    ]);
    expect(newDateFence).toContain("```markdown\nunclosed terminal fence body");

    const unclosedCommentDoc = [
      "## 2026-11-27",
      "",
      "- a1b2c3d4 Original before unclosed comment",
      "",
      "<!-- unclosed terminal comment",
    ].join("\n");

    const sameDateComment = applyLessonUpsert(parseLessonsDocument(unclosedCommentDoc, false), {
      id: "d4e5f607",
      date: "2026-11-27",
      text: "Inserted before unclosed comment",
    });
    expect(
      parseLessonsDocument(sameDateComment, false).lessons.map((l) => [l.entry.id, l.entry.date]),
    ).toEqual([
      ["a1b2c3d4", "2026-11-27"],
      ["d4e5f607", "2026-11-27"],
    ]);
    expect(sameDateComment).toContain("<!-- unclosed terminal comment");
  });

  it("collects dedented parent metadata after nested child metadata across parse, update, and removal", () => {
    const doc = [
      "## 2026-11-27",
      "",
      "- a1b2c3d4 Parent with child then parent metadata",
      "  - Nested subitem",
      '    <!-- ec_lesson: {"privateNote":"belongs to subitem"} -->',
      '  <!-- ec_lesson: {"domain":"old-parent"} -->',
      "- deadbeef Trailing sibling",
      "",
    ].join("\n");

    const parsed = parseLessonsDocument(doc, false);
    expect(parsed.lessons).toHaveLength(2);
    expect(parsed.lessons[0]?.rawMetadata).toEqual({ domain: "old-parent" });

    const upserted = applyLessonUpsert(
      parsed,
      {
        ...parsed.lessons[0]!.entry,
        text: "Updated parent after child metadata",
      },
      {
        extraMetadata: { domain: "new-parent" },
      },
    );
    expect(upserted).not.toContain('"domain":"old-parent"');
    expect(upserted).toContain('"domain":"new-parent"');
    expect(upserted).toContain(
      '  - Nested subitem\n    <!-- ec_lesson: {"privateNote":"belongs to subitem"} -->\n',
    );
    const reparsed = parseLessonsDocument(upserted, false);
    expect(reparsed.lessons[0]?.rawMetadata).toEqual({ domain: "new-parent" });
    expect(upserted.match(/ec_lesson:/g)?.length).toBe(2);

    const removed = applyLessonRemove(reparsed, reparsed.lessons[0]!);
    expect(removed).not.toContain("Updated parent after child metadata");
    expect(removed).not.toContain('"domain":"new-parent"');
    expect(removed).toContain(
      '  - Nested subitem\n    <!-- ec_lesson: {"privateNote":"belongs to subitem"} -->\n',
    );
    expect(removed).toContain("- deadbeef Trailing sibling\n");
  });

  it.effect(
    "writes exact document bytes to disk without appending trailing newlines on write and mutate",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-exact-bytes-root-" }),
          );
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-exact-bytes-state-" }),
          );
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const target = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          const requested = "## 2026-11-27\r\n- deadbeef first\n\nUnrelated footer";
          const written = yield* writeProjectLessonOverlay({
            overlayPath: target.overlayPath,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            content: requested,
          });
          const onDisk = yield* fs.readFileString(target.overlayPath);
          expect(onDisk).toBe(requested);
          expect(written.contentHash).toBe(computeProjectLessonContentHash(onDisk));

          yield* mutateProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            mutate: ({ snapshot }) => {
              const targetLesson = snapshot.stored.lessons[0]!;
              return Effect.succeed({
                content: applyLessonUpdate(snapshot.stored, targetLesson, targetLesson.entry, {
                  extraMetadata: { domain: "coding" },
                }),
                result: "updated",
              });
            },
          }).pipe(Effect.provide(storeLayer));

          const afterMutate = yield* fs.readFileString(target.overlayPath);
          expect(afterMutate).toBe(
            '## 2026-11-27\r\n- deadbeef first\n  <!-- ec_lesson: {"domain":"coding"} -->\n\nUnrelated footer',
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "separates physically distinct Unicode paths while aliasing real filesystem aliases on lock, seed, and private target boundaries",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const base = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-unicode-id-" }),
          );

          const dirK = path.join(base, "K");
          const dirKelvin = path.join(base, "\u212A");
          const dirAlias = path.join(base, "K-alias");
          yield* fs.makeDirectory(path.join(dirK, ".agents"), { recursive: true });
          yield* fs.makeDirectory(path.join(dirKelvin, ".agents"), { recursive: true });
          yield* createDirectoryLink(dirK, dirAlias);

          const fileK = path.join(dirK, ".agents", "lessons.md");
          const fileKelvin = path.join(dirKelvin, ".agents", "lessons.md");
          yield* fs.writeFileString(fileK, "## 2026-11-27\n\n- 11111111 From K\n");
          yield* fs.writeFileString(fileKelvin, "## 2026-11-27\n\n- 22222222 From Kelvin\n");

          const statK = yield* fs.stat(fileK);
          const statKelvin = yield* fs.stat(fileKelvin);
          const physicallyDistinct =
            statK.dev !== statKelvin.dev ||
            Option.getOrUndefined(statK.ino) !== Option.getOrUndefined(statKelvin.ino);
          expect(physicallyDistinct).toBe(true);

          // Containment boundary: Kelvin directory must never match K workspace root.
          const kelvinSeedIntoK = yield* Effect.result(
            resolveProjectLessonSeedPath(dirK, fileKelvin),
          );
          expect(Result.isFailure(kelvinSeedIntoK)).toBe(true);
          if (Result.isFailure(kelvinSeedIntoK)) {
            expect(isOverlayAccessError(kelvinSeedIntoK.failure)).toBe(true);
          }

          // Real directory alias pointing to K must resolve inside K.
          const aliasSeedIntoK = yield* resolveProjectLessonSeedPath(
            dirK,
            path.join(dirAlias, ".agents", "lessons.md"),
          );
          expect(aliasSeedIntoK.relative).toBe(".agents/lessons.md");

          // Private overlay write boundary: Kelvin stateDir must never pass as K stateDir.
          const expectedUnderKelvin = computeRegisteredProjectLessonOverlayPath(
            dirKelvin,
            PROJECT_ID,
            path,
          );
          const kelvinOverlayIntoK = yield* Effect.result(
            writeProjectLessonOverlay({
              overlayPath: expectedUnderKelvin,
              stateDir: dirK,
              authorizedProjectId: PROJECT_ID,
              content: "## 2026-11-27\n\n- deadbeef Must fail closed\n",
            }),
          );
          expect(Result.isFailure(kelvinOverlayIntoK)).toBe(true);
          if (Result.isFailure(kelvinOverlayIntoK)) {
            expect(isOverlayAccessError(kelvinOverlayIntoK.failure)).toBe(true);
          }

          // Lock key boundary: holding lock on K must NOT queue Kelvin, while holding lock on K MUST queue K-alias.
          const holderEntered = yield* Deferred.make<void>();
          const releaseHolder = yield* Deferred.make<void>();
          const aliasQueued = yield* Deferred.make<void>();
          let kelvinQueued = false;

          const holderFiber = yield* withProjectLessonOverlayLock(
            fileK,
            Deferred.succeed(holderEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseHolder)),
            ),
          ).pipe(Effect.forkChild());

          yield* Deferred.await(holderEntered);

          // Distinct Unicode file Kelvin must acquire immediately without queueing behind K.
          yield* withProjectLessonOverlayLock(fileKelvin, Effect.void).pipe(
            Effect.provideService(
              LessonMutationQueue,
              Effect.sync(() => {
                kelvinQueued = true;
              }).pipe(Effect.andThen(Effect.die("distinct Unicode target must not queue"))),
            ),
          );
          expect(kelvinQueued).toBe(false);

          // Real alias to K must queue behind K until released.
          const aliasFiber = yield* withProjectLessonOverlayLock(
            path.join(dirAlias, ".agents", "lessons.md"),
            Effect.succeed("alias-done"),
          ).pipe(
            Effect.provideService(
              LessonMutationQueue,
              Deferred.succeed(aliasQueued, undefined).pipe(Effect.asVoid),
            ),
            Effect.forkChild(),
          );
          yield* Deferred.await(aliasQueued);
          yield* Deferred.succeed(releaseHolder, undefined);
          yield* Fiber.join(holderFiber);
          expect(yield* Fiber.join(aliasFiber)).toBe("alias-done");

          // Non-existent missing suffixes: K vs Kelvin remain distinct, while real case-aliases on case-insensitive volumes serialize.
          const missingK = path.join(base, "missing-K", "lessons.md");
          const missingKelvin = path.join(base, "missing-\u212A", "lessons.md");
          const missingHolderEntered = yield* Deferred.make<void>();
          const releaseMissingHolder = yield* Deferred.make<void>();
          let missingKelvinQueued = false;

          const missingHolder = yield* withProjectLessonOverlayLock(
            missingK,
            Deferred.succeed(missingHolderEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseMissingHolder)),
            ),
          ).pipe(Effect.forkChild());

          yield* Deferred.await(missingHolderEntered);
          yield* withProjectLessonOverlayLock(missingKelvin, Effect.void).pipe(
            Effect.provideService(
              LessonMutationQueue,
              Effect.sync(() => {
                missingKelvinQueued = true;
              }).pipe(Effect.andThen(Effect.die("distinct missing Unicode suffix must not queue"))),
            ),
          );
          expect(missingKelvinQueued).toBe(false);
          yield* Deferred.succeed(releaseMissingHolder, undefined);
          yield* Fiber.join(missingHolder);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "re-enters same-fiber overlay lock immediately without deadlocking while keeping outer lock held against other fibers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-reentrant-root-" }),
          );
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-reentrant-state-" }),
          );
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const target = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          const innerDone = yield* Deferred.make<void, ProjectLessonOverlayError>();
          const outerCanExit = yield* Deferred.make<void>();
          const secondFiberQueued = yield* Deferred.make<void>();
          const childFiberQueued = yield* Deferred.make<void>();
          let secondFiberRanWhileOuterHeld = false;
          let outerReleased = false;

          const outerFiber = yield* withProjectLessonOverlayLock(
            target.overlayPath,
            Effect.gen(function* () {
              // Nested public writer on the owning fiber must re-enter without hitting the waiter queue.
              let innerQueued = false;
              const written = yield* writeProjectLessonOverlay({
                overlayPath: target.overlayPath,
                stateDir,
                authorizedProjectId: PROJECT_ID,
                content: "## 2026-11-27\n\n- a1b2c3d4 Written inside outer lock\n",
              }).pipe(
                Effect.provideService(
                  LessonMutationQueue,
                  Effect.sync(() => {
                    innerQueued = true;
                  }).pipe(Effect.andThen(Effect.die("reentrant writer must not queue"))),
                ),
              );
              expect(innerQueued).toBe(false);
              expect(written.exists).toBe(true);

              // Forked child fiber is a distinct owner and must still wait for the parent lock to release.
              const childFiber = yield* withProjectLessonOverlayLock(
                target.overlayPath,
                Effect.sync(() => outerReleased),
              ).pipe(
                Effect.provideService(
                  LessonMutationQueue,
                  Deferred.succeed(childFiberQueued, undefined).pipe(Effect.asVoid),
                ),
                Effect.forkChild(),
              );
              yield* Deferred.await(childFiberQueued);

              yield* Deferred.succeed(innerDone, undefined);
              yield* Deferred.await(outerCanExit);
              outerReleased = true;
              return childFiber;
            }),
          ).pipe(
            Effect.onExit((exit) =>
              exit._tag === "Failure"
                ? Deferred.done(innerDone, exit).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Effect.forkChild(),
          );

          yield* Deferred.await(innerDone);

          // A separate fiber must remain queued even after the inner nested write completed.
          const secondFiber = yield* writeProjectLessonOverlay({
            overlayPath: target.overlayPath,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            content: "## 2026-11-27\n\n- b2c3d4e5 Written after outer lock release\n",
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (!outerReleased) secondFiberRanWhileOuterHeld = true;
              }),
            ),
            Effect.provideService(
              LessonMutationQueue,
              Deferred.succeed(secondFiberQueued, undefined).pipe(Effect.asVoid),
            ),
            Effect.forkChild(),
          );

          yield* Deferred.await(secondFiberQueued);
          yield* Deferred.succeed(outerCanExit, undefined);

          const childFiber = yield* Fiber.join(outerFiber);
          expect(yield* Fiber.join(childFiber)).toBe(true);
          const secondResult = yield* Fiber.join(secondFiber);
          expect(secondFiberRanWhileOuterHeld).toBe(false);
          expect(secondResult.exists).toBe(true);
          expect(yield* fs.readFileString(target.overlayPath)).toContain(
            "Written after outer lock release",
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("preserves multiline HTML comment openers on bullet lines across revise, metadata edit, and remove", () => {
    const doc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa First lesson <!--",
      "- deadbeef Hidden inside comment",
      "-->",
      "- 11111111 Second lesson",
      "",
    ].join("\n");

    const parsed = parseLessonsDocument(doc, false);
    expect(parsed.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa", "11111111"]);

    const upserted = applyLessonUpsert(parsed, {
      id: "aaaaaaaa",
      date: "2026-11-27",
      text: "Revised first lesson",
    });
    const reparsedUpsert = parseLessonsDocument(upserted, false);
    expect(reparsedUpsert.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa", "11111111"]);
    expect(reparsedUpsert.lessons[0]?.entry.text).toBe("Revised first lesson");
    expect(upserted).toContain("- deadbeef Hidden inside comment");

    const upsertedWithMeta = applyLessonUpsert(
      parsed,
      {
        id: "aaaaaaaa",
        date: "2026-11-27",
        text: "Revised first lesson with meta",
      },
      { extraMetadata: { domain: "coding" } },
    );
    const reparsedUpsertMeta = parseLessonsDocument(upsertedWithMeta, false);
    expect(reparsedUpsertMeta.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa", "11111111"]);
    expect(reparsedUpsertMeta.lessons[0]?.rawMetadata?.domain).toBe("coding");

    const metaOnly = applyLessonUpdate(parsed, parsed.lessons[0]!, parsed.lessons[0]!.entry, {
      extraMetadata: { domain: "review" },
    });
    const reparsedMetaOnly = parseLessonsDocument(metaOnly, false);
    expect(reparsedMetaOnly.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa", "11111111"]);
    expect(reparsedMetaOnly.lessons[0]?.rawMetadata?.domain).toBe("review");

    const removed = applyLessonRemove(parsed, parsed.lessons[0]!);
    const reparsedRemove = parseLessonsDocument(removed, false);
    expect(reparsedRemove.lessons.map((l) => l.entry.id)).toEqual(["11111111"]);
    expect(removed).toContain("- deadbeef Hidden inside comment");

    const continuationOpenerDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Multi line",
      "  continuation <!-- hidden detail",
      "- deadbeef Hidden after continuation",
      "-->",
      "- 11111111 Trailing visible",
      "",
    ].join("\n");
    const parsedCont = parseLessonsDocument(continuationOpenerDoc, false);
    expect(parsedCont.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa", "11111111"]);
    expect(
      parseLessonsDocument(
        applyLessonUpsert(parsedCont, {
          id: "aaaaaaaa",
          date: "2026-11-27",
          text: "Revised continuation lesson",
        }),
        false,
      ).lessons.map((l) => l.entry.id),
    ).toEqual(["aaaaaaaa", "11111111"]);
    expect(
      parseLessonsDocument(
        applyLessonRemove(parsedCont, parsedCont.lessons[0]!),
        false,
      ).lessons.map((l) => l.entry.id),
    ).toEqual(["11111111"]);
  });

  it.each([
    ...[0, 1, 2, 3].map((count) => {
      const replacement = "Revised" + "\\".repeat(count);
      return {
        name: count + " backslashes before an adjacent comment",
        original: "Old",
        replacement,
        expected: replacement + (count % 2 === 1 ? " " : ""),
      };
    }),
    {
      name: "unmatched backtick before an adjacent comment",
      original: "Old",
      replacement: "Revised`",
      expected: "Revised`\n",
      note: "note`",
    },
    {
      name: "unmatched backtick before a multiline comment",
      original: "Old",
      replacement: "Revised`",
      expected: "Revised`\n",
      note: "note\n  ends with `",
    },
    {
      name: "unchanged interior continuation with mixed line endings",
      original: "First\r\n  keep   middle\n  Last",
      replacement: "New keep middle End",
      expected: "New\r\n  keep   middle\n  End",
    },
    {
      name: "overlap from a deleted shorter continuation",
      original: "First\r\n  middle\n  keep   middle\n  Last",
      replacement: "New keep middle End",
      expected: "New\r\n  keep   middle\n  End",
    },
    ...[
      { name: "a long bullet prefix", prefix: "x".repeat(2_048), lines: [] },
      {
        name: "many continuation words and lines",
        prefix: "",
        lines: Array.from({ length: 128 }, (_, index) => `authored   line${index}`),
      },
    ].map(({ name, prefix, lines }) => {
      const authored = lines.map((line) => `\n  ${line}`).join("");
      const normalized = lines.map((line) => " " + line.replaceAll("   ", " ")).join("");
      return {
        name: `overlap with ${name}`,
        original: `${prefix}First\r\n  middle\n  keep   middle${authored}\n  Last`,
        replacement: `${prefix}New keep middle${normalized} End`,
        expected: `${prefix}New\r\n  keep   middle${authored}\n  End`,
      };
    }),
    {
      name: "overlap before repeated longer continuations",
      original: "First\r\n  middle\n  keep   middle\r\n  keep  middle\n  Last",
      replacement: "New keep middle Added keep middle End",
      expected: "New\r\n  keep   middle\r\n  Added\r\n  keep  middle\n  End",
    },
    {
      name: "overlap with an independent occurrence of the shorter continuation",
      original: "First\r\n  middle\n  keep   middle\r\n  Last",
      replacement: "New middle Added keep middle End",
      expected: "New\r\n  middle\n  Added\n  keep   middle\r\n  End",
    },
    {
      name: "overlap from a deleted shorter suffix",
      original: "First\r\n  keep   middle\n  middle",
      replacement: "New keep middle",
      expected: "New\r\n  keep   middle",
    },
    ...[
      ["First Added", "Last"],
      ["First Added", "End"],
      ["New", "Added Last", "Added\n  Last"],
      ["New", "Last Added"],
      ["First Added", "Added End"],
    ].map(([before, after, tail = after]) => ({
      name: `insertion around an interior continuation (${before} / ${after})`,
      original: "First\r\n  keep   middle\n  Last",
      replacement: `${before} keep middle ${after}`,
      expected: `${before}\r\n  keep   middle\n  ${tail}`,
    })),
    {
      name: "insertion after a matching bullet that repeats the continuation",
      original: "Say keep  middle\r\n  keep   middle\n  Last",
      replacement: "Say keep middle Added keep middle End",
      expected: "Say keep  middle Added\r\n  keep   middle\n  End",
    },
    {
      name: "insertion between adjacent retained interior continuations",
      original: "First\r\n  keep   one\n  keep   two\r\n  Last",
      replacement: "First keep one Added keep two End",
      expected: "First\r\n  keep   one\n  Added\n  keep   two\r\n  End",
    },
    {
      name: "insertion after a continuation promoted to the bullet",
      original: "First\r\n  keep   one\n  keep   two\r\n  Last",
      replacement: "keep one Added keep two End",
      expected: "keep   one\n  Added\n  keep   two\r\n  End",
    },
    {
      name: "trailing deletion after a retained interior continuation",
      original: "First\r\n  keep   middle\n  Last",
      replacement: "New keep middle",
      expected: "New\r\n  keep   middle",
    },
    {
      name: "leading deletion before a retained interior continuation",
      original: "First\r\n  keep   middle\n  Last",
      replacement: "keep middle End",
      expected: "keep   middle\n  End",
    },
    {
      name: "pure deletion between an unchanged bullet and continuation",
      original: "First\r\n  drop this\n  keep   last ",
      replacement: "First keep last",
      expected: "First\r\n  keep   last ",
    },
    {
      name: "multiple retained interior continuations around edits and deletions",
      original:
        "First\r\n  keep   one\n  Change\r\n  keep   two\n  Drop\r\n  keep   three\n  Last ",
      replacement: "New keep one Edit keep two keep three",
      expected: "New\r\n  keep   one\n  Edit\r\n  keep   two\n  keep   three ",
    },
    {
      name: "pure trailing deletion when the bullet is the only retained line",
      original: "First   detail\r\n  Drop ",
      replacement: "First detail",
      expected: "First detail ",
    },
    {
      name: "unchanged interior continuation before numeric prose",
      original: "First\r\n  keep   middle\n  Last",
      replacement: "New keep middle 42",
      expected: "New\r\n  keep   middle\n  42",
    },
    {
      name: "ordered-looking prose that does not interrupt a paragraph",
      original: "First\r\n  last ",
      replacement: "First 2. revised",
      expected: "First\r\n  2. revised ",
    },
    {
      name: "an ordered list marker that interrupts a paragraph",
      original: "First\r\n  last ",
      replacement: "First 1. revised",
      expected: "First 1. revised ",
    },
    {
      name: "existing comment separator",
      original: "Old  ",
      replacement: "Revised\\",
      expected: "Revised\\  ",
    },
    {
      name: "unchanged continuation with mixed line endings",
      original: "First\r\n  detail ",
      replacement: "Revised detail",
      expected: "Revised\r\n  detail ",
    },
    {
      name: "two unchanged continuations",
      original: "First\r\n  more  prose\n  detail ",
      replacement: "Revised more prose detail",
      expected: "Revised\r\n  more  prose\n  detail ",
    },
    {
      name: "partial edit inside a continuation",
      original: "First\r\n  keep   old   ending\n  detail ",
      replacement: "First keep revised ending detail",
      expected: "First\r\n  keep   revised   ending\n  detail ",
    },
    {
      name: "backslash before a comment on an edited continuation",
      original: "First\r\n  last",
      replacement: "First revised\\",
      expected: "First\r\n  revised\\ ",
    },
    {
      name: "literal Markdown list marker in the replacement",
      original: "First\r\n  last ",
      replacement: "First - revised",
      expected: "First - revised ",
    },
    {
      name: "complete multiline replacement",
      original: "First\r\n  detail ",
      replacement: "Revised only",
      expected: "Revised only ",
    },
  ])("preserves the active comment and source spans for $name", (fixture) => {
    const { original, replacement, expected } = fixture;
    const prefix = "## 2026-11-27\n\n- aaaaaaaa ";
    const note = "note" in fixture ? fixture.note : "note";
    const suffix = `<!-- ${note}\n- deadbeef Hidden\n-->\r\n- 11111111 Visible`;
    const parsed = parseLessonsDocument(prefix + original + suffix, false);
    const output = applyLessonUpsert(parsed, {
      id: "aaaaaaaa",
      date: "2026-11-27",
      text: replacement,
    });
    const { lessons } = parseLessonsDocument(output, false);
    expect.soft(output).toBe(prefix + expected + suffix);
    expect.soft(lessons[0]?.entry.text).toBe(replacement);
    expect(lessons.map(({ entry }) => entry.id)).toEqual(["aaaaaaaa", "11111111"]);
  });

  it("applies enclosing block indentation rules when closing top-level and nested fenced code blocks", () => {
    const topFenceDoc = [
      "## 2026-11-27",
      "",
      "```markdown",
      "    ```",
      "- deadbeef Hidden inside fence",
      "```",
      "- 11111111 Visible after fence",
      "",
    ].join("\n");

    expect(parseLessonsDocument(topFenceDoc, false).lessons.map((l) => l.entry.id)).toEqual([
      "11111111",
    ]);
    expect(parseLessonsDocument(topFenceDoc, true).lessons.map((l) => l.entry.id)).toEqual([
      "11111111",
    ]);

    const threeSpaceCloseDoc = [
      "## 2026-11-27",
      "",
      "```markdown",
      "    ```",
      "- deadbeef Hidden before real close",
      "   ```",
      "- 22222222 Visible after three-space close",
      "",
    ].join("\n");
    expect(parseLessonsDocument(threeSpaceCloseDoc, false).lessons.map((l) => l.entry.id)).toEqual([
      "22222222",
    ]);

    const bulletFenceDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Lesson with nested fence",
      "  ```markdown",
      "      ```",
      '  <!-- ec_lesson: {"domain":"inside-fence"} -->',
      "  ```",
      '  <!-- ec_lesson: {"domain":"real-meta"} -->',
      "- 33333333 Visible after bullet fence",
      "",
    ].join("\n");
    const parsedBulletFence = parseLessonsDocument(bulletFenceDoc, false);
    expect(parsedBulletFence.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa", "33333333"]);
    expect(parsedBulletFence.lessons[0]?.rawMetadata).toEqual({ domain: "real-meta" });
  });

  it("resolves valid multiline code spans containing literal HTML comment openers before scanning comments", () => {
    const doc = [
      "## 2026-11-27",
      "",
      "Mention `multiline code span",
      "containing literal <!-- marker",
      "before closing`",
      "- 11111111 Visible after single-tick multiline code span",
      "",
      "See ``double tick with ` inside",
      "and literal <!-- token",
      "closed here``",
      "- 22222222 Visible after double-tick multiline code span",
      "",
      "- 33333333 Bullet with `multiline",
      "  prose <!-- literal",
      "  code span`",
      "- 44444444 Visible after bullet multiline code span",
      "",
      "Unclosed `tick still allows <!--",
      "- deadbeef Hidden inside real comment",
      "-->",
      "- 55555555 Visible after real comment",
      "",
    ].join("\n");

    expect(parseLessonsDocument(doc, false).lessons.map((l) => l.entry.id)).toEqual([
      "11111111",
      "22222222",
      "33333333",
      "44444444",
      "55555555",
    ]);
    expect(parseLessonsDocument(doc, true).lessons.map((l) => l.entry.id)).toEqual([
      "11111111",
      "22222222",
      "33333333",
      "44444444",
      "55555555",
    ]);
  });

  it.effect(
    "preserves UTF-8 BOM bytes across metadata-only edits and detects BOM-only disk edits in conflict checks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-bom-root-" }),
          );
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-bom-state-" }),
          );
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const target = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          const body = "## 2026-11-27\n\n- aaaaaaaa Lesson with BOM\n";
          const encoder = new TextEncoder();
          const bodyBytes = encoder.encode(body);
          const bomBytes = new Uint8Array(3 + bodyBytes.length);
          bomBytes.set([0xef, 0xbb, 0xbf], 0);
          bomBytes.set(bodyBytes, 3);

          yield* fs.makeDirectory(path.dirname(target.overlayPath), { recursive: true });
          yield* fs.writeFile(target.overlayPath, bomBytes);

          const snapWithBom = yield* readProjectLessonsSnapshot({
            stateDir,
            authorizedProjectId: PROJECT_ID,
            workspaceRoot: root,
            overlayPath: target.overlayPath,
          });
          expect(snapWithBom.stored.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa"]);

          // Removing only the 3 BOM bytes must change the content hash and fail conflict check.
          yield* fs.writeFile(target.overlayPath, bodyBytes);
          const snapWithoutBom = yield* readProjectLessonsSnapshot({
            stateDir,
            authorizedProjectId: PROJECT_ID,
            workspaceRoot: root,
            overlayPath: target.overlayPath,
          });
          expect(snapWithoutBom.overlay.contentHash).not.toBe(snapWithBom.overlay.contentHash);

          const conflictOutcome = yield* Effect.result(
            writeProjectLessonOverlay({
              overlayPath: target.overlayPath,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              expectedContentHash: snapWithBom.overlay.contentHash,
              content: body,
            }),
          );
          expect(Result.isFailure(conflictOutcome)).toBe(true);
          if (Result.isFailure(conflictOutcome)) {
            expect(isOverlayConflictError(conflictOutcome.failure)).toBe(true);
          }

          // Restore BOM bytes and run a metadata-only mutation; resulting disk bytes must retain EF BB BF.
          yield* fs.writeFile(target.overlayPath, bomBytes);
          yield* mutateProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            mutate: ({ snapshot }) => {
              const lesson = snapshot.stored.lessons[0]!;
              return Effect.succeed({
                content: applyLessonUpdate(snapshot.stored, lesson, lesson.entry, {
                  extraMetadata: { domain: "coding" },
                }),
                result: "meta-updated",
              });
            },
          }).pipe(Effect.provide(storeLayer));

          const afterBytes = yield* fs.readFile(target.overlayPath);
          expect(Array.from(afterBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
          expect(Array.from(afterBytes.slice(3, 6))).toEqual([0x23, 0x23, 0x20]);

          const afterSnap = yield* readProjectLessonsSnapshot({
            stateDir,
            authorizedProjectId: PROJECT_ID,
            workspaceRoot: root,
            overlayPath: target.overlayPath,
          });
          expect(afterSnap.stored.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa"]);
          expect(afterSnap.stored.lessons[0]?.rawMetadata).toEqual({ domain: "coding" });
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "derives lock keys from filesystem-resolved directory entries so U+023F and U+2C7E stay distinct while real aliases serialize and stay stable across atomic replacement",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const base = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-unicode-swash-" }),
          );

          const realDir = path.join(base, "real");
          const aliasDir = path.join(base, "alias");
          yield* fs.makeDirectory(realDir, { recursive: true });
          yield* createDirectoryLink(realDir, aliasDir);

          const fileLowerSwash = path.join(realDir, "lessons-\u023f.md");
          const fileUpperSwash = path.join(realDir, "lessons-\u2c7e.md");
          yield* fs.writeFileString(fileLowerSwash, "## 2026-11-27\n\n- 11111111 Lower swash\n");
          yield* fs.writeFileString(fileUpperSwash, "## 2026-11-27\n\n- 22222222 Upper swash\n");

          const statLower = yield* fs.stat(fileLowerSwash);
          const statUpper = yield* fs.stat(fileUpperSwash);
          const distinctIdentities =
            statLower.dev !== statUpper.dev ||
            Option.getOrUndefined(statLower.ino) !== Option.getOrUndefined(statUpper.ino);
          expect(distinctIdentities).toBe(true);

          const holderEntered = yield* Deferred.make<void>();
          const releaseHolder = yield* Deferred.make<void>();
          const aliasQueued = yield* Deferred.make<void>();
          let upperSwashQueued = false;

          const holderFiber = yield* withProjectLessonOverlayLock(
            fileLowerSwash,
            Deferred.succeed(holderEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseHolder)),
            ),
          ).pipe(Effect.forkChild());

          yield* Deferred.await(holderEntered);

          // Physically distinct U+2C7E file must NOT queue behind U+023F.
          yield* withProjectLessonOverlayLock(fileUpperSwash, Effect.void).pipe(
            Effect.provideService(
              LessonMutationQueue,
              Effect.sync(() => {
                upperSwashQueued = true;
              }).pipe(Effect.andThen(Effect.die("distinct U+2C7E physical file must not queue"))),
            ),
          );
          expect(upperSwashQueued).toBe(false);

          // Real directory junction/symlink alias to U+023F MUST queue behind it.
          const aliasFiber = yield* withProjectLessonOverlayLock(
            path.join(aliasDir, "lessons-\u023f.md"),
            Effect.succeed("alias-serialized"),
          ).pipe(
            Effect.provideService(
              LessonMutationQueue,
              Deferred.succeed(aliasQueued, undefined).pipe(Effect.asVoid),
            ),
            Effect.forkChild(),
          );
          yield* Deferred.await(aliasQueued);

          // On case-insensitive volumes, an ASCII case alias of the same U+023F file MUST also queue.
          const asciiCaseAlias = path.join(realDir, "LESSONS-\u023f.md");
          const statAlias = yield* fs.stat(asciiCaseAlias).pipe(Effect.option);
          const isSameCaseAlias =
            Option.isSome(statAlias) &&
            statAlias.value.dev === statLower.dev &&
            Option.getOrUndefined(statAlias.value.ino) === Option.getOrUndefined(statLower.ino);
          let caseAliasFiber:
            | Fiber.Fiber<string, ProjectLessonOverlayAccessError | ProjectLessonOverlayIoError>
            | undefined;
          if (isSameCaseAlias) {
            const caseAliasQueued = yield* Deferred.make<void>();
            caseAliasFiber = yield* withProjectLessonOverlayLock(
              asciiCaseAlias,
              Effect.succeed("case-alias-serialized"),
            ).pipe(
              Effect.provideService(
                LessonMutationQueue,
                Deferred.succeed(caseAliasQueued, undefined).pipe(Effect.asVoid),
              ),
              Effect.forkChild(),
            );
            yield* Deferred.await(caseAliasQueued);
          }

          yield* Deferred.succeed(releaseHolder, undefined);
          yield* Fiber.join(holderFiber);
          expect(yield* Fiber.join(aliasFiber)).toBe("alias-serialized");
          if (caseAliasFiber !== undefined) {
            expect(yield* Fiber.join(caseAliasFiber)).toBe("case-alias-serialized");
          }

          // Destination lock key must remain stable across atomic replacement on a real registered overlay.
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-swash-stable-root-" }),
          );
          const stateReal = path.join(base, "state-\u023f");
          const stateAlias = path.join(base, "state-alias");
          yield* fs.makeDirectory(stateReal, { recursive: true });
          yield* createDirectoryLink(stateReal, stateAlias);
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const targetReal = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir: stateReal,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;
          const targetAlias = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir: stateAlias,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          const firstWrite = yield* writeProjectLessonOverlay({
            overlayPath: targetReal.overlayPath,
            stateDir: stateReal,
            authorizedProjectId: PROJECT_ID,
            content: "## 2026-11-27\n\n- 11111111 First write\n",
          });
          const secondWrite = yield* writeProjectLessonOverlay({
            overlayPath: targetAlias.overlayPath,
            stateDir: stateAlias,
            authorizedProjectId: PROJECT_ID,
            expectedContentHash: firstWrite.contentHash,
            content: "## 2026-11-27\n\n- 22222222 Second atomic replacement\n",
          });
          expect(secondWrite.exists).toBe(true);
          expect(yield* fs.readFileString(targetReal.overlayPath)).toContain(
            "Second atomic replacement",
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "round-trips literal HTML comment openers in authored lesson text across atomic write and reread without hiding following lessons",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-literal-opener-root-" }),
          );
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-literal-opener-state-" }),
          );
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const target = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          const initial = [
            "## 2026-11-27",
            "",
            "- aaaaaaaa Original first lesson",
            "- bbbbbbbb Following sibling lesson",
            "",
          ].join("\n");
          yield* writeProjectLessonOverlay({
            overlayPath: target.overlayPath,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            content: initial,
          });

          const revisedText = "Remember to close <!--";
          yield* mutateProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            mutate: ({ snapshot }) =>
              Effect.succeed({
                content: applyLessonUpsert(snapshot.stored, {
                  id: "aaaaaaaa",
                  date: "2026-11-27",
                  text: revisedText,
                }),
                result: "revised-plain",
              }),
          }).pipe(Effect.provide(storeLayer));

          const rereadPlain = yield* readProjectLessonsSnapshot({
            stateDir,
            authorizedProjectId: PROJECT_ID,
            workspaceRoot: root,
            overlayPath: target.overlayPath,
          });
          expect(rereadPlain.stored.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
            ["aaaaaaaa", revisedText],
            ["bbbbbbbb", "Following sibling lesson"],
          ]);

          yield* mutateProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
            mutate: ({ snapshot }) =>
              Effect.succeed({
                content: applyLessonUpsert(
                  snapshot.stored,
                  {
                    id: "aaaaaaaa",
                    date: "2026-11-27",
                    text: revisedText,
                  },
                  { extraMetadata: { domain: "coding" } },
                ),
                result: "revised",
              }),
          }).pipe(Effect.provide(storeLayer));

          const reread = yield* readProjectLessonsSnapshot({
            stateDir,
            authorizedProjectId: PROJECT_ID,
            workspaceRoot: root,
            overlayPath: target.overlayPath,
          });
          expect(reread.stored.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
            ["aaaaaaaa", revisedText],
            ["bbbbbbbb", "Following sibling lesson"],
          ]);
          expect(reread.stored.lessons[0]?.rawMetadata).toEqual({ domain: "coding" });

          const cases = [
            "Remember to close <!--",
            "<!--",
            "Use <!-- tag --> and trailing <!--",
            "Literal <\\!-- and <\\\\!-- stay exact",
            "Literal \\<!-- and \\\\<!-- stay exact",
            "Code span `<!--` plus raw <!-- and unclosed `tick <!--",
            "Escaped tick \\`<!-- and backslash in code `foo\\` <!--",
            "Keep `<!--` and `` `<!--` `` untouched alongside <!--",
            "Preserve --> closing marker and <!--> and <!--->",
          ];
          for (const sample of cases) {
            const doc = [
              "## 2026-11-27",
              "",
              formatLessonBulletLine("aaaaaaaa", sample),
              '  <!-- ec_lesson: {"domain":"testing"} -->',
              "- bbbbbbbb Next lesson survives",
              "",
            ].join("\n");
            const reparsed = parseLessonsDocument(doc, false);
            expect(reparsed.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
              ["aaaaaaaa", normalizeLessonText(sample)],
              ["bbbbbbbb", "Next lesson survives"],
            ]);
            expect(reparsed.lessons[0]?.rawMetadata).toEqual({ domain: "testing" });
          }

          // Full handler stack: ec_lesson_add writes literal <!--, ec_lesson_read reads it back, and re-adding deduplicates.
          const toolkitLayer = makeLessonToolkitLayer({ stateDir, workspaceRoot: root });
          const added = yield* callLessonTool("ec_lesson_add", {
            text: "Always close <!-- before moving on",
          }).pipe(Effect.provide(toolkitLayer));
          const addedLesson = added?.lesson as { readonly id: string; readonly text: string };
          expect(addedLesson.text).toBe("Always close <!-- before moving on");
          const readBack = yield* callLessonTool("ec_lesson_read", { includeAll: true }).pipe(
            Effect.provide(toolkitLayer),
          );
          const readLessons = readBack?.lessons as ReadonlyArray<{
            readonly id: string;
            readonly text: string;
          }>;
          expect(readLessons.some((l) => l.text === "Always close <!-- before moving on")).toBe(
            true,
          );
          expect(readLessons.some((l) => l.id === "bbbbbbbb")).toBe(true);
          const deduped = yield* callLessonTool("ec_lesson_add", {
            text: "Always close <!-- before moving on",
          }).pipe(Effect.provide(toolkitLayer));
          expect(deduped?.deduplicated).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("retains enclosing list indentation across blank lines so tight and loose nested fences end on dedent", () => {
    const looseDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Lesson with loose nested fence",
      "",
      "  ~~~",
      "  - deadbeef Hidden inside loose fence",
      "",
      "  - cafebabe Still hidden inside loose fence",
      "- bbbbbbbb Visible after loose fence dedent",
      "",
    ].join("\n");
    expect(parseLessonsDocument(looseDoc, false).lessons.map((l) => l.entry.id)).toEqual([
      "aaaaaaaa",
      "bbbbbbbb",
    ]);
    expect(parseLessonsDocument(looseDoc, true).lessons.map((l) => l.entry.id)).toEqual([
      "aaaaaaaa",
      "bbbbbbbb",
    ]);

    const tightDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Lesson with tight nested fence",
      "  ~~~",
      "  - deadbeef Hidden inside tight fence",
      "- bbbbbbbb Visible after tight fence dedent",
      "",
    ].join("\n");
    expect(parseLessonsDocument(tightDoc, false).lessons.map((l) => l.entry.id)).toEqual([
      "aaaaaaaa",
      "bbbbbbbb",
    ]);
    expect(parseLessonsDocument(tightDoc, true).lessons.map((l) => l.entry.id)).toEqual([
      "aaaaaaaa",
      "bbbbbbbb",
    ]);

    const deeplyNestedLooseDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Outer lesson",
      "",
      "  - Nested subitem",
      "",
      "    ```markdown",
      "    - deadbeef Hidden inside deeply nested loose fence",
      "- bbbbbbbb Visible after multi-level dedent",
      "",
    ].join("\n");
    expect(
      parseLessonsDocument(deeplyNestedLooseDoc, false).lessons.map((l) => l.entry.id),
    ).toEqual(["aaaaaaaa", "bbbbbbbb"]);

    // Inserting at EOF after an unclosed nested fence dedents out of the list item cleanly.
    const terminalNestedFenceDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Lesson with trailing unclosed nested fence",
      "",
      "  ~~~",
      "  unclosed nested body",
      "",
    ].join("\n");
    const inserted = applyLessonInsert(parseLessonsDocument(terminalNestedFenceDoc, false), {
      id: "bbbbbbbb",
      date: "2026-11-27",
      text: "Inserted after nested fence",
    });
    expect(parseLessonsDocument(inserted, false).lessons.map((l) => l.entry.id)).toEqual([
      "aaaaaaaa",
      "bbbbbbbb",
    ]);
  });

  it("recognizes list-relative and top-level indented code before scanning for HTML comments", () => {
    const looseListIndentedCodeDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Lesson with indented code block",
      "",
      "      <!-- literal inside list indented code",
      "      - deadbeef Fake lesson inside list indented code",
      "- bbbbbbbb Visible after list indented code",
      "",
    ].join("\n");
    expect(
      parseLessonsDocument(looseListIndentedCodeDoc, false).lessons.map((l) => l.entry.id),
    ).toEqual(["aaaaaaaa", "bbbbbbbb"]);
    expect(
      parseLessonsDocument(looseListIndentedCodeDoc, true).lessons.map((l) => l.entry.id),
    ).toEqual(["aaaaaaaa", "bbbbbbbb"]);

    const afterMetaIndentedCodeDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Lesson with metadata then indented code",
      '  <!-- ec_lesson: {"domain":"coding"} -->',
      "      <!-- literal after metadata",
      "- bbbbbbbb Visible after metadata indented code",
      "",
    ].join("\n");
    const parsedAfterMeta = parseLessonsDocument(afterMetaIndentedCodeDoc, false);
    expect(parsedAfterMeta.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa", "bbbbbbbb"]);
    expect(parsedAfterMeta.lessons[0]?.rawMetadata).toEqual({ domain: "coding" });

    const topLevelIndentedCodeDoc = [
      "## 2026-11-27",
      "",
      "    <!-- literal inside top-level indented code",
      "    - deadbeef Fake lesson inside top-level indented code",
      "",
      "- bbbbbbbb Visible after top-level indented code",
      "",
    ].join("\n");
    expect(
      parseLessonsDocument(topLevelIndentedCodeDoc, false).lessons.map((l) => l.entry.id),
    ).toEqual(["bbbbbbbb"]);

    const nestedListIndentedCodeDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Parent lesson",
      "",
      "  - Nested subitem",
      "",
      "        <!-- literal inside nested subitem indented code",
      "- bbbbbbbb Visible after nested indented code",
      "",
    ].join("\n");
    expect(
      parseLessonsDocument(nestedListIndentedCodeDoc, false).lessons.map((l) => l.entry.id),
    ).toEqual(["aaaaaaaa", "bbbbbbbb"]);

    // 4-space comment inside a 2-space list item is within baseIndent + 3 (5) so it remains a real HTML comment.
    const realIndentedCommentDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Parent lesson",
      "",
      "    <!--",
      "    - deadbeef Hidden inside real 4-space comment",
      "    -->",
      "- bbbbbbbb Visible after closed 4-space comment",
      "",
    ].join("\n");
    expect(
      parseLessonsDocument(realIndentedCommentDoc, false).lessons.map((l) => l.entry.id),
    ).toEqual(["aaaaaaaa", "bbbbbbbb"]);
  });

  it.effect(
    "rejects malformed UTF-8 overlay and seed files before mutation while keeping disk bytes identical",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-malformed-utf8-root-" }),
          );
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-malformed-utf8-state-" }),
          );
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const target = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          const encoder = new TextEncoder();
          const bodyBytes = encoder.encode("\n## 2026-11-27\n\n- aaaaaaaa Lesson after bad byte\n");
          const malformedOverlayBytes = new Uint8Array(1 + bodyBytes.length);
          malformedOverlayBytes[0] = 0xff;
          malformedOverlayBytes.set(bodyBytes, 1);

          yield* fs.makeDirectory(path.dirname(target.overlayPath), { recursive: true });
          yield* fs.writeFile(target.overlayPath, malformedOverlayBytes);

          const readOverlayOutcome = yield* Effect.result(
            readProjectLessonOverlay({
              overlayPath: target.overlayPath,
              stateDir,
              authorizedProjectId: PROJECT_ID,
            }),
          );
          expect(Result.isFailure(readOverlayOutcome)).toBe(true);
          if (Result.isFailure(readOverlayOutcome)) {
            expect(isOverlayIoError(readOverlayOutcome.failure)).toBe(true);
          }

          let mutateCalled = false;
          const mutateOutcome = yield* Effect.result(
            mutateProjectLessonOverlay({
              selectedRoot: root,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              mutate: ({ snapshot }) => {
                mutateCalled = true;
                return Effect.succeed({
                  content: applyLessonUpsert(snapshot.stored, {
                    id: "aaaaaaaa",
                    date: "2026-11-27",
                    text: "Should never write",
                  }),
                  result: "mutated",
                });
              },
            }).pipe(Effect.provide(storeLayer)),
          );
          expect(mutateCalled).toBe(false);
          expect(Result.isFailure(mutateOutcome)).toBe(true);
          if (Result.isFailure(mutateOutcome)) {
            expect(isOverlayIoError(mutateOutcome.failure)).toBe(true);
          }

          // Original file on disk must remain byte-for-byte identical (0xFF preserved, not EF BF BD).
          const afterOverlayBytes = yield* fs.readFile(target.overlayPath);
          expect(Array.from(afterOverlayBytes)).toEqual(Array.from(malformedOverlayBytes));

          // Truncated UTF-8 sequence in seed file also rejects cleanly before reading/mutating.
          yield* fs.remove(target.overlayPath, { force: true });
          const seedDir = path.join(root, ".agents");
          const seedFile = path.join(seedDir, "lessons.md");
          const truncatedSeedBytes = new Uint8Array([0xc2, 0x0a, ...bodyBytes]);
          yield* fs.makeDirectory(seedDir, { recursive: true });
          yield* fs.writeFile(seedFile, truncatedSeedBytes);

          const snapshotOutcome = yield* Effect.result(
            readProjectLessonsSnapshot({
              stateDir,
              authorizedProjectId: PROJECT_ID,
              workspaceRoot: root,
              overlayPath: target.overlayPath,
            }),
          );
          expect(Result.isFailure(snapshotOutcome)).toBe(true);
          if (Result.isFailure(snapshotOutcome)) {
            expect(isOverlayIoError(snapshotOutcome.failure)).toBe(true);
          }
          expect(Array.from(yield* fs.readFile(seedFile))).toEqual(Array.from(truncatedSeedBytes));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "requires filesystem/path services for physical lock identity and propagates lock key resolution errors",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-lock-services-" }),
          );
          const file = path.join(dir, "lessons.md");
          yield* fs.writeFileString(file, "## 2026-11-27\n\n- aaaaaaaa Locked\n");

          const holderEntered = yield* Deferred.make<void>();
          const releaseHolder = yield* Deferred.make<void>();
          const holderFiber = yield* withProjectLessonOverlayLock(
            file,
            Deferred.succeed(holderEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseHolder)),
              Effect.as("holder"),
            ),
          ).pipe(Effect.forkChild());
          yield* Deferred.await(holderEntered);

          // Compile-time check: withProjectLessonOverlayLock must require both FileSystem and Path.
          type LockRequirements = Effect.Services<
            ReturnType<typeof withProjectLessonOverlayLock<void, never, never>>
          >;
          const requiresBothServices: [FileSystem.FileSystem | Path.Path] extends [LockRequirements]
            ? [LockRequirements] extends [FileSystem.FileSystem | Path.Path]
              ? true
              : never
            : never = true;
          expect(requiresBothServices).toBe(true);

          // A second fiber using an independent NodeServices.layer instance for the exact same
          // absolute path must derive the same physical lock key and queue behind the holder.
          const secondQueued = yield* Deferred.make<void>();
          let secondEnteredWhileHeld = false;
          const secondFiber = yield* withProjectLessonOverlayLock(
            file,
            Effect.sync(() => {
              secondEnteredWhileHeld = true;
              return "second";
            }),
          ).pipe(
            Effect.provideService(
              LessonMutationQueue,
              Deferred.succeed(secondQueued, undefined).pipe(Effect.asVoid),
            ),
            Effect.provide(NodeServices.layer),
            Effect.forkChild(),
          );
          yield* Deferred.await(secondQueued);
          expect(secondEnteredWhileHeld).toBe(false);

          // Key-resolution failures (unreadable links / invalid paths) must propagate
          // ProjectLessonOverlayAccessError instead of falling back to an uncanonicalized string key.
          let failedFsEntered = false;
          const failingFs = FileSystem.makeNoop({
            realPath: () =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "realPath",
                }),
              ),
            readLink: () =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readLink",
                }),
              ),
          });
          const failingFsOutcome = yield* Effect.result(
            withProjectLessonOverlayLock(
              file,
              Effect.sync(() => {
                failedFsEntered = true;
              }),
            ).pipe(Effect.provideService(FileSystem.FileSystem, failingFs)),
          );
          expect(failedFsEntered).toBe(false);
          expect(Result.isFailure(failingFsOutcome)).toBe(true);
          if (Result.isFailure(failingFsOutcome)) {
            expect(isOverlayAccessError(failingFsOutcome.failure)).toBe(true);
          }

          const emptyOutcome = yield* Effect.result(withProjectLessonOverlayLock("", Effect.void));
          expect(Result.isFailure(emptyOutcome)).toBe(true);
          if (Result.isFailure(emptyOutcome)) {
            expect(isOverlayAccessError(emptyOutcome.failure)).toBe(true);
          }
          const nulOutcome = yield* Effect.result(
            withProjectLessonOverlayLock(`${file}\0bad`, Effect.void),
          );
          expect(Result.isFailure(nulOutcome)).toBe(true);
          if (Result.isFailure(nulOutcome)) {
            expect(isOverlayAccessError(nulOutcome.failure)).toBe(true);
          }

          yield* Deferred.succeed(releaseHolder, undefined);
          expect(yield* Fiber.join(holderFiber)).toBe("holder");
          expect(yield* Fiber.join(secondFiber)).toBe("second");
          expect(secondEnteredWhileHeld).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("excludes list-relative indented code metadata examples from parsing, updates, and removal", () => {
    const doc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Before",
      '  <!-- ec_lesson: {"domain":"coding","severity":"low"} -->',
      '      <!-- ec_lesson: {"domain":"example","severity":"high"} -->',
      "",
      "- bbbbbbbb Visible",
      "",
    ].join("\n");

    const parsed = parseLessonsDocument(doc, false);
    expect(parsed.lessons.map((l) => [l.entry.id, l.entry.text, l.rawMetadata ?? null])).toEqual([
      ["aaaaaaaa", "Before", { domain: "coding", severity: "low" }],
      ["bbbbbbbb", "Visible", null],
    ]);

    const updated = applyLessonUpdate(
      parsed,
      parsed.lessons[0]!,
      { ...parsed.lessons[0]!.entry, text: "After update", severity: "medium" },
      { updateBulletLine: true, extraMetadata: { domain: "coding" } },
    );
    expect(updated).toContain('      <!-- ec_lesson: {"domain":"example","severity":"high"} -->');
    const reparsedAfterUpdate = parseLessonsDocument(updated, false);
    expect(
      reparsedAfterUpdate.lessons.map((l) => [l.entry.id, l.entry.text, l.rawMetadata ?? null]),
    ).toEqual([
      ["aaaaaaaa", "After update", { severity: "medium", domain: "coding" }],
      ["bbbbbbbb", "Visible", null],
    ]);

    const removed = applyLessonRemove(parsed, parsed.lessons[0]!);
    expect(removed).toContain('      <!-- ec_lesson: {"domain":"example","severity":"high"} -->');
    expect(removed).not.toContain("- aaaaaaaa Before");
    expect(removed).not.toContain('"domain":"coding"');
    const reparsedAfterRemove = parseLessonsDocument(removed, false);
    expect(
      reparsedAfterRemove.lessons.map((l) => [l.entry.id, l.entry.text, l.rawMetadata ?? null]),
    ).toEqual([["bbbbbbbb", "Visible", null]]);

    // Wider bullet content indent (4 cols): 7 spaces (4+3) is metadata, 8 spaces (4+4) is indented code.
    const wideBulletDoc = [
      "## 2026-11-27",
      "",
      "-   aaaaaaaa Wide bullet",
      '       <!-- ec_lesson: {"domain":"real"} -->',
      '        <!-- ec_lesson: {"domain":"indented-code"} -->',
      "- bbbbbbbb Sibling",
      "",
    ].join("\n");
    const parsedWide = parseLessonsDocument(wideBulletDoc, false);
    expect(parsedWide.lessons[0]?.rawMetadata).toEqual({ domain: "real" });
    const removedWide = applyLessonRemove(parsedWide, parsedWide.lessons[0]!);
    expect(removedWide).toContain('        <!-- ec_lesson: {"domain":"indented-code"} -->');
  });

  it.effect(
    "rejects direct writeProjectLessonOverlay replacement and deletion on malformed UTF-8 bytes with or without expectedContentHash",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-direct-malformed-root-" }),
          );
          const stateDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-direct-malformed-state-" }),
          );
          const storeLayer = makeProjectStoreLayer(() =>
            Effect.succeed([makeRegistration(PROJECT_ID, root)]),
          );
          const target = (yield* resolveRegisteredProjectLessonOverlay({
            selectedRoot: root,
            stateDir,
            authorizedProjectId: PROJECT_ID,
          }).pipe(Effect.provide(storeLayer)))!;

          const malformedBytes = new Uint8Array([0xff, 0xfe]);
          yield* fs.makeDirectory(path.dirname(target.overlayPath), { recursive: true });
          yield* fs.writeFile(target.overlayPath, malformedBytes);

          // Direct replacement without expectedContentHash must fail and preserve exact bytes.
          const replaceNoHash = yield* Effect.result(
            writeProjectLessonOverlay({
              overlayPath: target.overlayPath,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              content: "## 2026-11-27\n\n- aaaaaaaa Replacement\n",
            }),
          );
          expect(Result.isFailure(replaceNoHash)).toBe(true);
          if (Result.isFailure(replaceNoHash)) {
            expect(isOverlayIoError(replaceNoHash.failure)).toBe(true);
          }
          expect(Array.from(yield* fs.readFile(target.overlayPath))).toEqual([0xff, 0xfe]);

          // Direct deletion (empty content) without expectedContentHash must also fail and preserve exact bytes.
          const deleteNoHash = yield* Effect.result(
            writeProjectLessonOverlay({
              overlayPath: target.overlayPath,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              content: "",
            }),
          );
          expect(Result.isFailure(deleteNoHash)).toBe(true);
          if (Result.isFailure(deleteNoHash)) {
            expect(isOverlayIoError(deleteNoHash.failure)).toBe(true);
          }
          expect(Array.from(yield* fs.readFile(target.overlayPath))).toEqual([0xff, 0xfe]);

          // Direct replacement WITH matching hash of malformed bytes must also reject and preserve exact bytes.
          const replaceWithHash = yield* Effect.result(
            writeProjectLessonOverlay({
              overlayPath: target.overlayPath,
              stateDir,
              authorizedProjectId: PROJECT_ID,
              expectedContentHash: computeProjectLessonContentHash(malformedBytes),
              content: "## 2026-11-27\n\n- aaaaaaaa Replacement with hash\n",
            }),
          );
          expect(Result.isFailure(replaceWithHash)).toBe(true);
          if (Result.isFailure(replaceWithHash)) {
            expect(isOverlayIoError(replaceWithHash.failure)).toBe(true);
          }
          expect(Array.from(yield* fs.readFile(target.overlayPath))).toEqual([0xff, 0xfe]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("recognizes fence openers on container-marker lines (list items, blockquotes, nested containers) before inline comment scanning", () => {
    const listMarkerFenceDoc = [
      "## 2026-11-27",
      "",
      "- ~~~",
      "  <!-- example",
      "  ~~~",
      "- bbbbbbbb Visible",
      "",
    ].join("\n");
    expect(parseLessonsDocument(listMarkerFenceDoc, false).lessons.map((l) => l.entry.id)).toEqual([
      "bbbbbbbb",
    ]);
    expect(parseLessonsDocument(listMarkerFenceDoc, true).lessons.map((l) => l.entry.id)).toEqual([
      "bbbbbbbb",
    ]);

    const blockquoteFenceDoc = [
      "## 2026-11-27",
      "",
      "> ~~~",
      "> <!-- example",
      "> ~~~",
      "- bbbbbbbb Visible",
      "",
    ].join("\n");
    expect(parseLessonsDocument(blockquoteFenceDoc, false).lessons.map((l) => l.entry.id)).toEqual([
      "bbbbbbbb",
    ]);
    expect(parseLessonsDocument(blockquoteFenceDoc, true).lessons.map((l) => l.entry.id)).toEqual([
      "bbbbbbbb",
    ]);

    const unclosedBlockquoteFenceDoc = [
      "## 2026-11-27",
      "",
      "> ~~~",
      "> <!-- example",
      "- bbbbbbbb Visible",
      "",
    ].join("\n");
    expect(
      parseLessonsDocument(unclosedBlockquoteFenceDoc, false).lessons.map((l) => l.entry.id),
    ).toEqual(["bbbbbbbb"]);

    const nestedContainerFenceDoc = [
      "## 2026-11-27",
      "",
      "> - ~~~",
      ">   <!-- example",
      ">   ~~~",
      "- aaaaaaaa Parent lesson",
      "  > ```",
      "  > <!-- blockquoted fence inside list item",
      "  > ```",
      "1. ~~~",
      "   <!-- ordered list marker fence",
      "   ~~~",
      "- bbbbbbbb Visible",
      "",
    ].join("\n");
    const parsedNested = parseLessonsDocument(nestedContainerFenceDoc, false);
    expect(parsedNested.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
      ["aaaaaaaa", "Parent lesson"],
      ["bbbbbbbb", "Visible"],
    ]);
    const removedParent = applyLessonRemove(parsedNested, parsedNested.lessons[0]!);
    expect(removedParent).toContain("  > <!-- blockquoted fence inside list item");
    expect(parseLessonsDocument(removedParent, false).lessons.map((l) => l.entry.id)).toEqual([
      "bbbbbbbb",
    ]);
  });

  it("preserves legacy literal backslash-comment sequences and seed IDs while unambiguously round-tripping versioned writes", () => {
    const legacyStoredDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa print <\\!-- literally",
      "- bbbbbbbb Visible",
      "",
    ].join("\n");
    expect(
      parseLessonsDocument(legacyStoredDoc, false).lessons.map((l) => [l.entry.id, l.entry.text]),
    ).toEqual([
      ["aaaaaaaa", "print <\\!-- literally"],
      ["bbbbbbbb", "Visible"],
    ]);

    const legacySeedDoc = ["## 2026-11-27", "", "- print <\\!-- literally", ""].join("\n");
    const parsedSeed = parseLessonsDocument(legacySeedDoc, true);
    expect(parsedSeed.lessons).toHaveLength(1);
    expect(parsedSeed.lessons[0]?.entry.text).toBe("print <\\!-- literally");
    expect(parsedSeed.lessons[0]?.entry.id).toBe(lessonIdForText("print <\\!-- literally"));

    // Newly written literal backslash sequence stays verbatim without reinterpretation,
    // while newly authored comment openers and combined literal+opener sequences round-trip via versioned encoding.
    const roundTripSamples = [
      "print <\\!-- literally",
      "Remember to close <!--",
      "Literal <\\!-- alongside real <!--",
      "<!-- ec_text:v1 --> literal prefix",
      "Literal \\<!-- and \\\\<!-- stay exact",
      "Keep `<!--` and raw <!--",
    ];
    for (const sample of roundTripSamples) {
      const inserted = applyLessonInsert(
        parseLessonsDocument("## 2026-11-27\n\n- bbbbbbbb Visible\n", false),
        { id: "aaaaaaaa", date: "2026-11-27", text: sample },
      );
      const parsed = parseLessonsDocument(inserted, false);
      expect(parsed.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
        ["bbbbbbbb", "Visible"],
        ["aaaaaaaa", sample],
      ]);
    }
  });

  it.effect(
    "propagates filesystem stat identity errors before entering the overlay lock critical section",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-lock-stat-err-" }),
          );
          const file = path.join(dir, "lessons.md");
          yield* fs.writeFileString(file, "## 2026-11-27\n\n- aaaaaaaa Locked\n");

          const holderEntered = yield* Deferred.make<void>();
          const releaseHolder = yield* Deferred.make<void>();
          const holderFiber = yield* withProjectLessonOverlayLock(
            file,
            Deferred.succeed(holderEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseHolder)),
              Effect.as("holder"),
            ),
          ).pipe(Effect.forkChild());
          yield* Deferred.await(holderEntered);

          const statDeniedFs = FileSystem.make({
            ...fs,
            stat: (targetPath) =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "stat",
                  pathOrDescriptor: targetPath,
                }),
              ),
          });
          let secondEntered = false;
          const secondFiber = yield* Effect.result(
            withProjectLessonOverlayLock(
              file,
              Effect.sync(() => {
                secondEntered = true;
                return "entered while owner held lock";
              }),
            ).pipe(Effect.provideService(FileSystem.FileSystem, statDeniedFs)),
          ).pipe(Effect.forkChild());

          const secondOutcome = yield* Fiber.join(secondFiber);
          expect(secondEntered).toBe(false);
          expect(Result.isFailure(secondOutcome)).toBe(true);
          if (Result.isFailure(secondOutcome)) {
            expect(isOverlayIoError(secondOutcome.failure)).toBe(true);
          }

          yield* Deferred.succeed(releaseHolder, undefined);
          expect(yield* Fiber.join(holderFiber)).toBe("holder");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("tracks raw HTML blocks so <pre> metadata examples are excluded from parsing and preserved byte-for-byte on removal", () => {
    const preExampleBlock = [
      "  <pre>",
      '  <!-- ec_lesson: {"domain":"example"} -->',
      "  </pre>",
    ].join("\n");
    const doc = [
      "## 2026-11-27",
      "",
      "- deadbeef Parent",
      '  <!-- ec_lesson: {"domain":"real"} -->',
      preExampleBlock,
      "- cafe1234 Sibling",
      "",
    ].join("\n");

    const parsed = parseLessonsDocument(doc, false);
    expect(parsed.lessons.map((l) => [l.entry.id, l.rawMetadata ?? null])).toEqual([
      ["deadbeef", { domain: "real" }],
      ["cafe1234", null],
    ]);

    const updated = applyLessonUpdate(
      parsed,
      parsed.lessons[0]!,
      { ...parsed.lessons[0]!.entry, text: "Updated parent" },
      { updateBulletLine: true, extraMetadata: { domain: "updated" } },
    );
    expect(updated).toContain(preExampleBlock);
    expect(parseLessonsDocument(updated, false).lessons[0]?.rawMetadata).toEqual({
      domain: "updated",
    });

    const removed = applyLessonRemove(parsed, parsed.lessons[0]!);
    expect(removed).toBe(
      ["## 2026-11-27", "", preExampleBlock, "- cafe1234 Sibling", ""].join("\n"),
    );
    expect(parseLessonsDocument(removed, false).lessons.map((l) => l.entry.id)).toEqual([
      "cafe1234",
    ]);

    // Raw HTML <pre> containing blank lines and metadata after </pre> still tracks boundaries accurately.
    const preWithBlankAndTrailingMeta = [
      "## 2026-11-27",
      "",
      "- deadbeef Parent",
      "  <pre>",
      '  <!-- ec_lesson: {"domain":"example-1"} -->',
      "",
      '  <!-- ec_lesson: {"domain":"example-2"} -->',
      "  </pre>",
      '  <!-- ec_lesson: {"domain":"real-after-pre"} -->',
      "- cafe1234 Sibling",
      "",
    ].join("\n");
    const parsedAfterPre = parseLessonsDocument(preWithBlankAndTrailingMeta, false);
    expect(parsedAfterPre.lessons.map((l) => [l.entry.id, l.rawMetadata ?? null])).toEqual([
      ["deadbeef", { domain: "real-after-pre" }],
      ["cafe1234", null],
    ]);
    const removedAfterPre = applyLessonRemove(parsedAfterPre, parsedAfterPre.lessons[0]!);
    expect(removedAfterPre).toContain(
      [
        "  <pre>",
        '  <!-- ec_lesson: {"domain":"example-1"} -->',
        "",
        '  <!-- ec_lesson: {"domain":"example-2"} -->',
        "  </pre>",
      ].join("\n"),
    );
    expect(removedAfterPre).not.toContain('"domain":"real-after-pre"');
  });

  it("binds block comments to their opening containers so an unclosed blockquote comment does not hide following siblings", () => {
    const doc = [
      "## 2026-11-27",
      "",
      "- deadbeef Parent",
      "  > <!-- open inside quotation",
      "- cafe1234 Next lesson",
      "",
    ].join("\n");

    const parsed = parseLessonsDocument(doc, false);
    expect(parsed.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
      ["deadbeef", "Parent"],
      ["cafe1234", "Next lesson"],
    ]);
    expect(parseLessonsDocument(doc, true).lessons.map((l) => l.entry.id)).toEqual([
      "deadbeef",
      "cafe1234",
    ]);

    const updatedSibling = applyLessonUpsert(
      parsed,
      { id: "cafe1234", date: "2026-11-27", text: "Edited next lesson" },
      { extraMetadata: { domain: "testing" } },
    );
    const reparsedSibling = parseLessonsDocument(updatedSibling, false);
    expect(reparsedSibling.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
      ["deadbeef", "Parent"],
      ["cafe1234", "Edited next lesson"],
    ]);
    expect(reparsedSibling.lessons[1]?.rawMetadata).toEqual({ domain: "testing" });

    // Dedenting out of a blockquote back into the same list item also closes the blockquote comment.
    const parentMetaAfterQuoteDoc = [
      "## 2026-11-27",
      "",
      "- deadbeef Parent",
      "  > <!-- open inside quotation",
      '  <!-- ec_lesson: {"domain":"parent"} -->',
      "- cafe1234 Next lesson",
      "",
    ].join("\n");
    const parsedParentMeta = parseLessonsDocument(parentMetaAfterQuoteDoc, false);
    expect(parsedParentMeta.lessons.map((l) => [l.entry.id, l.rawMetadata ?? null])).toEqual([
      ["deadbeef", { domain: "parent" }],
      ["cafe1234", null],
    ]);

    // Unclosed block comment directly inside a list item also ends on dedent to a sibling.
    const listBlockCommentDoc = [
      "## 2026-11-27",
      "",
      "- deadbeef Parent",
      "  <!-- unclosed block comment in list item",
      "- cafe1234 Next lesson",
      "",
    ].join("\n");
    expect(parseLessonsDocument(listBlockCommentDoc, false).lessons.map((l) => l.entry.id)).toEqual(
      ["deadbeef", "cafe1234"],
    );
  });

  it("scans metadata across blank lines within the same list item across parse, update, and removal while preserving surrounding whitespace", () => {
    const doc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Before",
      "",
      "- deadbeef Parent",
      "",
      '  <!-- ec_lesson: {"severity":"high"} -->',
      "",
      "- cafe1234 Sibling",
      "",
    ].join("\n");

    const parsed = parseLessonsDocument(doc, false);
    expect(parsed.lessons.map((l) => [l.entry.id, l.entry.text, l.rawMetadata ?? null])).toEqual([
      ["aaaaaaaa", "Before", null],
      ["deadbeef", "Parent", { severity: "high" }],
      ["cafe1234", "Sibling", null],
    ]);

    const updated = applyLessonUpdate(
      parsed,
      parsed.lessons[1]!,
      { ...parsed.lessons[1]!.entry, severity: "low" },
      { extraMetadata: { domain: "coding" } },
    );
    expect(updated).toBe(
      [
        "## 2026-11-27",
        "",
        "- aaaaaaaa Before",
        "",
        "- deadbeef Parent",
        "",
        '  <!-- ec_lesson: {"severity":"low","domain":"coding"} -->',
        "",
        "- cafe1234 Sibling",
        "",
      ].join("\n"),
    );

    const removed = applyLessonRemove(parsed, parsed.lessons[1]!);
    expect(removed).toBe(
      ["## 2026-11-27", "", "- aaaaaaaa Before", "", "", "- cafe1234 Sibling", ""].join("\n"),
    );
    expect(parseLessonsDocument(removed, false).lessons.map((l) => l.entry.id)).toEqual([
      "aaaaaaaa",
      "cafe1234",
    ]);

    // Removing the sole lesson with a blank line before its metadata drops the empty dated section.
    const soleDoc = [
      "## 2026-11-27",
      "",
      "- deadbeef Only lesson",
      "",
      '  <!-- ec_lesson: {"severity":"high"} -->',
      "",
    ].join("\n");
    const parsedSole = parseLessonsDocument(soleDoc, false);
    expect(parsedSole.lessons[0]?.rawMetadata).toEqual({ severity: "high" });
    expect(applyLessonRemove(parsedSole, parsedSole.lessons[0]!)).toBe("");
  });

  it("keeps legacy stored and ID-less seed bullets containing literal ec_text markers intact without collision", () => {
    const literalText = "<!-- ec_text:v1 --> keep <\\!-- literally";

    const legacyStoredDoc = [
      "## 2026-11-27",
      "",
      `- aaaaaaaa ${literalText}`,
      "- bbbbbbbb Sibling",
      "",
    ].join("\n");
    const parsedStored = parseLessonsDocument(legacyStoredDoc, false);
    expect(parsedStored.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
      ["aaaaaaaa", literalText],
      ["bbbbbbbb", "Sibling"],
    ]);

    const legacySeedDoc = [
      "## 2026-11-27",
      "",
      `- ${literalText}`,
      "- Plain seed sibling",
      "",
    ].join("\n");
    const parsedSeed = parseLessonsDocument(legacySeedDoc, true);
    expect(parsedSeed.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
      [lessonIdForText(literalText), literalText],
      [lessonIdForText("Plain seed sibling"), "Plain seed sibling"],
    ]);

    // ID-less seed bullet starting with our stored v1 header syntax also remains literal in seed mode.
    const seedHeaderLikeText = "[aaaaaaaa ec:v1] keep <\\!-- literally";
    const seedHeaderLikeDoc = ["## 2026-11-27", "", `- ${seedHeaderLikeText}`, ""].join("\n");
    const parsedSeedHeaderLike = parseLessonsDocument(seedHeaderLikeDoc, true);
    expect(parsedSeedHeaderLike.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
      [lessonIdForText(seedHeaderLikeText), seedHeaderLikeText],
    ]);

    // Newly authored stored bullet with literal ec_text marker or v1-like text round-trips cleanly.
    for (const sample of [literalText, seedHeaderLikeText]) {
      const inserted = applyLessonInsert(
        parseLessonsDocument("## 2026-11-27\n\n- bbbbbbbb Visible\n", false),
        { id: "aaaaaaaa", date: "2026-11-27", text: sample },
      );
      const reparsed = parseLessonsDocument(inserted, false);
      expect(reparsed.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
        ["bbbbbbbb", "Visible"],
        ["aaaaaaaa", sample],
      ]);
    }
  });

  it.effect(
    "propagates selective directory-entry stat PermissionDenied errors before queueing or entering the lock",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-selective-stat-err-" }),
          );
          yield* fs.writeFileString(path.join(dir, "alpha.txt"), "a");
          yield* fs.writeFileString(path.join(dir, "beta.txt"), "b");
          const overlayFile = path.join(dir, "missing-dir", "lessons.md");

          const holderEntered = yield* Deferred.make<void>();
          const releaseHolder = yield* Deferred.make<void>();
          const holderFiber = yield* withProjectLessonOverlayLock(
            overlayFile,
            Deferred.succeed(holderEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseHolder)),
              Effect.as("holder"),
            ),
          ).pipe(Effect.forkChild());
          yield* Deferred.await(holderEntered);

          let deniedCount = 0;
          let queued = false;
          let secondEntered = false;
          const selectiveStatFs = FileSystem.make({
            ...fs,
            stat: (targetPath) => {
              if (path.dirname(targetPath) === dir && deniedCount === 0) {
                deniedCount += 1;
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: targetPath,
                  }),
                );
              }
              return fs.stat(targetPath);
            },
          });

          const secondFiber = yield* Effect.result(
            withProjectLessonOverlayLock(
              overlayFile,
              Effect.sync(() => {
                secondEntered = true;
                return "entered";
              }),
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, selectiveStatFs),
              Effect.provideService(
                LessonMutationQueue,
                Effect.sync(() => {
                  queued = true;
                }).pipe(Effect.andThen(Deferred.succeed(releaseHolder, undefined)), Effect.asVoid),
              ),
            ),
          ).pipe(Effect.forkChild());

          const secondOutcome = yield* Fiber.join(secondFiber);
          expect(deniedCount).toBe(1);
          expect(queued).toBe(false);
          expect(secondEntered).toBe(false);
          expect(Result.isFailure(secondOutcome)).toBe(true);
          if (Result.isFailure(secondOutcome)) {
            expect(isOverlayIoError(secondOutcome.failure)).toBe(true);
          }

          yield* Deferred.succeed(releaseHolder, undefined);
          expect(yield* Fiber.join(holderFiber)).toBe("holder");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "propagates unexpected readLink I/O errors during missing-overlay ancestor walks instead of continuing",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ec-ov-readlink-io-err-" }),
          );
          const missingOverlay = path.join(dir, "absent", "lessons.md");

          let readLinkCalls = 0;
          let entered = false;
          const failingReadLinkFs = FileSystem.make({
            ...fs,
            readLink: (targetPath) => {
              readLinkCalls += 1;
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "readLink",
                  pathOrDescriptor: targetPath,
                }),
              );
            },
          });

          const outcome = yield* Effect.result(
            withProjectLessonOverlayLock(
              missingOverlay,
              Effect.sync(() => {
                entered = true;
                return "entered";
              }),
            ).pipe(Effect.provideService(FileSystem.FileSystem, failingReadLinkFs)),
          );

          expect(readLinkCalls).toBeGreaterThanOrEqual(1);
          expect(entered).toBe(false);
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome)) {
            expect(isOverlayIoError(outcome.failure)).toBe(true);
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("terminates trailing HTML blocks with a blank line when inserting into a dated section", () => {
    const noTrailingBlank = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Old lesson",
      "",
      "<div>",
      "note",
      "</div>",
      "",
    ].join("\n");
    const insertedNoBlank = applyLessonInsert(parseLessonsDocument(noTrailingBlank, false), {
      id: "bbbbbbbb",
      date: "2026-11-27",
      text: "New lesson after div",
    });
    expect(
      parseLessonsDocument(insertedNoBlank, false).lessons.map((l) => [l.entry.id, l.entry.date]),
    ).toEqual([
      ["aaaaaaaa", "2026-11-27"],
      ["bbbbbbbb", "2026-11-27"],
    ]);

    const withTrailingBlank = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Old lesson",
      "",
      "<div>",
      "note",
      "</div>",
      "",
      "",
    ].join("\n");
    const insertedWithBlank = applyLessonInsert(parseLessonsDocument(withTrailingBlank, false), {
      id: "bbbbbbbb",
      date: "2026-11-27",
      text: "New lesson after blank-terminated div",
    });
    expect(
      parseLessonsDocument(insertedWithBlank, false).lessons.map((l) => [l.entry.id, l.entry.date]),
    ).toEqual([
      ["aaaaaaaa", "2026-11-27"],
      ["bbbbbbbb", "2026-11-27"],
    ]);

    const beforeNextHeading = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Old lesson",
      "",
      "<div>",
      "note",
      "</div>",
      "",
      "## 2026-11-28",
      "",
      "- cccccccc Next day lesson",
      "",
    ].join("\n");
    const insertedBeforeNext = applyLessonInsert(parseLessonsDocument(beforeNextHeading, false), {
      id: "bbbbbbbb",
      date: "2026-11-27",
      text: "Inserted before next heading",
    });
    expect(
      parseLessonsDocument(insertedBeforeNext, false).lessons.map((l) => [
        l.entry.id,
        l.entry.date,
      ]),
    ).toEqual([
      ["aaaaaaaa", "2026-11-27"],
      ["bbbbbbbb", "2026-11-27"],
      ["cccccccc", "2026-11-28"],
    ]);

    const type7NoBlank = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Old lesson",
      "",
      "<custom-note>",
      "body",
      "</custom-note>",
    ].join("\n");
    const insertedAfterType7 = applyLessonInsert(parseLessonsDocument(type7NoBlank, false), {
      id: "dddddddd",
      date: "2026-11-27",
      text: "Inserted after custom HTML block",
    });
    expect(
      parseLessonsDocument(insertedAfterType7, false).lessons.map((l) => [
        l.entry.id,
        l.entry.date,
      ]),
    ).toEqual([
      ["aaaaaaaa", "2026-11-27"],
      ["dddddddd", "2026-11-27"],
    ]);
  });

  it("updates and removes flush-left metadata after a container-bounded comment continuation", () => {
    const metadata = '<!-- ec_lesson: {"domain":"review","futureKey":"keep"} -->';
    const source = [
      "## 2026-11-27",
      "- aaaaaaaa First lesson <!-- unclosed",
      "  continued comment",
      metadata,
      "- bbbbbbbb Next lesson",
    ].join("\n");
    const document = parseLessonsDocument(source, false);
    const first = document.lessons[0]!;
    expect(first.rawMetadata).toEqual({ domain: "review", futureKey: "keep" });

    const updated = applyLessonUpdate(document, first, first.entry, {
      extraMetadata: { ...first.extraMetadata, domain: "testing" },
    });
    const reparsed = parseLessonsDocument(updated, false);
    expect(reparsed.lessons[0]?.rawMetadata).toEqual({ domain: "testing", futureKey: "keep" });
    expect(reparsed.lessons[1]?.entry.id).toBe("bbbbbbbb");
    expect(updated).toBe(source.replace('"review"', '"testing"'));

    const removed = applyLessonRemove(document, first);
    expect(removed).not.toContain(metadata);
    expect(removed).toContain("<!-- unclosed\n  continued comment\n-->\n");
    expect(parseLessonsDocument(removed, false).lessons.map((lesson) => lesson.entry.id)).toEqual([
      "bbbbbbbb",
    ]);
  });

  it("bounds unterminated inline comments inside list items to their opening container while preserving closed comments", () => {
    const unterminatedContDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa First lesson",
      "  prose <!-- unclosed",
      "- bbbbbbbb Second sibling",
      '  <!-- ec_lesson: {"domain":"coding"} -->',
      "- cccccccc Third sibling",
      "",
    ].join("\n");

    const parsedStored = parseLessonsDocument(unterminatedContDoc, false);
    expect(parsedStored.lessons.map((l) => [l.entry.id, l.rawMetadata ?? null])).toEqual([
      ["aaaaaaaa", null],
      ["bbbbbbbb", { domain: "coding" }],
      ["cccccccc", null],
    ]);
    expect(parseLessonsDocument(unterminatedContDoc, true).lessons.map((l) => l.entry.id)).toEqual([
      "aaaaaaaa",
      "bbbbbbbb",
      "cccccccc",
    ]);

    const metaUpdatedFirst = applyLessonUpdate(
      parsedStored,
      parsedStored.lessons[0]!,
      parsedStored.lessons[0]!.entry,
      { extraMetadata: { domain: "review" } },
    );
    expect(
      parseLessonsDocument(metaUpdatedFirst, false).lessons.map((l) => [
        l.entry.id,
        l.rawMetadata ?? null,
      ]),
    ).toEqual([
      ["aaaaaaaa", { domain: "review" }],
      ["bbbbbbbb", { domain: "coding" }],
      ["cccccccc", null],
    ]);

    const removedFirst = applyLessonRemove(parsedStored, parsedStored.lessons[0]!);
    expect(parseLessonsDocument(removedFirst, false).lessons.map((l) => l.entry.id)).toEqual([
      "bbbbbbbb",
      "cccccccc",
    ]);

    const withIndentedHiddenAndFenceDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa First with hidden body",
      "  prose <!-- unclosed",
      "  - deadbeef Hidden inside item comment",
      "- bbbbbbbb Visible sibling",
      "```txt",
      "a --> b",
      "```",
      "- cccccccc Visible after fence",
      "",
    ].join("\n");
    const parsedHidden = parseLessonsDocument(withIndentedHiddenAndFenceDoc, false);
    expect(parsedHidden.lessons.map((l) => l.entry.id)).toEqual([
      "aaaaaaaa",
      "bbbbbbbb",
      "cccccccc",
    ]);
    const removedHidden = applyLessonRemove(parsedHidden, parsedHidden.lessons[0]!);
    expect(parseLessonsDocument(removedHidden, false).lessons.map((l) => l.entry.id)).toEqual([
      "bbbbbbbb",
      "cccccccc",
    ]);
    expect(removedHidden).toContain("- deadbeef Hidden inside item comment");

    const unterminatedThenLaterClosedDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa Unterminated opener",
      "  prose <!-- unclosed",
      "- bbbbbbbb Visible between comments",
      "- dddddddd Explicitly closed opener <!--",
      "- deadbeef Hidden inside closed comment",
      "-->",
      "- eeeeeeee Visible after closed comment",
      "",
    ].join("\n");
    expect(
      parseLessonsDocument(unterminatedThenLaterClosedDoc, false).lessons.map((l) => l.entry.id),
    ).toEqual(["aaaaaaaa", "bbbbbbbb", "dddddddd", "eeeeeeee"]);
  });

  it("recognizes legacy ID-less seed bullets starting with Markdown constructs while keeping nested examples opaque", () => {
    const seedDoc = [
      "## 2026-11-27",
      "",
      "- # Pin dependencies",
      "- > Keep this literal",
      "- Outer lesson with opaque examples",
      "  - # Nested heading bullet stays opaque",
      "  - > Nested quote bullet stays opaque",
      "> - # Blockquoted heading bullet stays opaque",
      "> - > Blockquoted quote bullet stays opaque",
      "```md",
      "- # Fenced heading bullet stays opaque",
      "- > Fenced quote bullet stays opaque",
      "```",
      "- ~~~",
      "  - # List-fenced heading stays opaque",
      "  ~~~",
      "",
    ].join("\n");

    const parsedSeed = parseLessonsDocument(seedDoc, true);
    expect(parsedSeed.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
      ["91b6b6ff", "# Pin dependencies"],
      ["311ca387", "> Keep this literal"],
      [lessonIdForText("Outer lesson with opaque examples"), "Outer lesson with opaque examples"],
    ]);
  });

  it("preserves trailing spaces on legacy stored bullets while normalizing authored writes at the write boundary", () => {
    const storedDoc = [
      "## 2026-11-27",
      "",
      "- aaaaaaaa keep padding  ",
      "- [legacy-1] keep bracket padding  ",
      "",
    ].join("\n");

    const parsed = parseLessonsDocument(storedDoc, false);
    expect(parsed.lessons.map((l) => [l.entry.id, l.entry.text])).toEqual([
      ["aaaaaaaa", "keep padding  "],
      ["legacy-1", "keep bracket padding  "],
    ]);

    // Metadata-only update leaves legacy bullet bytes and captured padding intact.
    const metaUpdated = applyLessonUpdate(parsed, parsed.lessons[0]!, parsed.lessons[0]!.entry, {
      extraMetadata: { domain: "coding" },
    });
    expect(parseLessonsDocument(metaUpdated, false).lessons[0]?.entry.text).toBe("keep padding  ");

    // Newly authored input still normalizes at the write boundary.
    const inserted = applyLessonInsert(parsed, {
      id: "bbbbbbbb",
      date: "2026-11-27",
      text: "  authored   with   padding  ",
    });
    expect(
      parseLessonsDocument(inserted, false).lessons.map((l) => [l.entry.id, l.entry.text]),
    ).toEqual([
      ["aaaaaaaa", "keep padding  "],
      ["legacy-1", "keep bracket padding  "],
      ["bbbbbbbb", "authored with padding"],
    ]);
  });

  it("keeps sibling lessons visible across parse, update, and remove when a later item has a 0- to 5-space indented fence containing -->", () => {
    for (const indent of [0, 2, 3, 4, 5] as const) {
      const pad = " ".repeat(indent);
      const doc = [
        "## 2026-11-27",
        "",
        "- aaaaaaaa First with unterminated comment",
        "  prose <!-- unclosed",
        "  - deadbeef Hidden inside first item",
        "- bbbbbbbb Visible sibling with indented fence",
        `${pad}\`\`\`txt`,
        `${pad}a --> b`,
        `${pad}\`\`\``,
        "- cccccccc Visible after sibling",
        "",
      ].join("\n");

      const parsed = parseLessonsDocument(doc, false);
      expect(parsed.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa", "bbbbbbbb", "cccccccc"]);

      const updated = applyLessonUpdate(parsed, parsed.lessons[0]!, parsed.lessons[0]!.entry, {
        extraMetadata: { domain: "review" },
      });
      expect(updated).toBe(
        doc.replace(
          "- bbbbbbbb Visible sibling with indented fence",
          '<!-- ec_lesson: {"domain":"review"} -->\n- bbbbbbbb Visible sibling with indented fence',
        ),
      );
      const reparsedAfterUpdate = parseLessonsDocument(updated, false);
      expect(reparsedAfterUpdate.lessons.map((l) => [l.entry.id, l.rawMetadata ?? null])).toEqual([
        ["aaaaaaaa", { domain: "review" }],
        ["bbbbbbbb", null],
        ["cccccccc", null],
      ]);

      const removed = applyLessonRemove(parsed, parsed.lessons[0]!);
      expect(removed).toBe(
        [
          "## 2026-11-27",
          "",
          "<!-- unclosed",
          "  - deadbeef Hidden inside first item",
          "-->",
          "- bbbbbbbb Visible sibling with indented fence",
          `${pad}\`\`\`txt`,
          `${pad}a --> b`,
          `${pad}\`\`\``,
          "- cccccccc Visible after sibling",
          "",
        ].join("\n"),
      );
      expect(parseLessonsDocument(removed, false).lessons.map((l) => l.entry.id)).toEqual([
        "bbbbbbbb",
        "cccccccc",
      ]);
    }
  });

  it("closes explicitly closed multiline comments at the real closer past fenced --> across parse, update, and remove", () => {
    const cases = [
      {
        label: "top-level fence inside closed multiline comment",
        fencePad: "",
      },
      {
        label: "list-item-indented fence inside closed multiline comment",
        fencePad: "  ",
      },
    ] as const;

    for (const { fencePad } of cases) {
      const doc = [
        "## 2026-11-27",
        "",
        "- aaaaaaaa Explicitly closed opener <!--",
        `${fencePad}\`\`\`txt`,
        `${fencePad}-->`,
        `${fencePad}\`\`\``,
        "- deadbeef Hidden inside closed comment",
        "-->",
        "- bbbbbbbb Visible after closed comment",
        "",
      ].join("\n");

      const parsed = parseLessonsDocument(doc, false);
      expect(parsed.lessons.map((l) => l.entry.id)).toEqual(["aaaaaaaa", "bbbbbbbb"]);

      const updated = applyLessonUpdate(parsed, parsed.lessons[0]!, parsed.lessons[0]!.entry, {
        extraMetadata: { domain: "testing" },
      });
      expect(updated).toBe(
        doc.replace(
          "- bbbbbbbb Visible after closed comment",
          '  <!-- ec_lesson: {"domain":"testing"} -->\n- bbbbbbbb Visible after closed comment',
        ),
      );
      const reparsedAfterUpdate = parseLessonsDocument(updated, false);
      expect(reparsedAfterUpdate.lessons.map((l) => [l.entry.id, l.rawMetadata ?? null])).toEqual([
        ["aaaaaaaa", { domain: "testing" }],
        ["bbbbbbbb", null],
      ]);

      const removed = applyLessonRemove(parsed, parsed.lessons[0]!);
      expect(removed).toBe(
        [
          "## 2026-11-27",
          "",
          "<!--",
          `${fencePad}\`\`\`txt`,
          `${fencePad}-->`,
          `${fencePad}\`\`\``,
          "- deadbeef Hidden inside closed comment",
          "-->",
          "- bbbbbbbb Visible after closed comment",
          "",
        ].join("\n"),
      );
      expect(parseLessonsDocument(removed, false).lessons.map((l) => l.entry.id)).toEqual([
        "bbbbbbbb",
      ]);
    }
  });

  it.effect(
    "resolves Windows Unicode case aliases by filesystem identity while keeping distinct Unicode roots unique",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "sim-unicode-root-" });
        const upperDir = path.join(tempRoot, "É-repo");
        const lowerDir = path.join(tempRoot, "é-repo");
        yield* fs.makeDirectory(upperDir, { recursive: true });
        const upperStat = yield* fs.stat(upperDir);
        const lowerStatOpt = yield* fs.stat(lowerDir).pipe(Effect.option);
        const stateDir = path.join(tempRoot, "state");

        // 1. On a real case-insensitive filesystem (e.g. Windows NTFS), É-repo and é-repo share physical identity.
        if (
          Option.isSome(lowerStatOpt) &&
          Option.isSome(upperStat.ino) &&
          Option.isSome(lowerStatOpt.value.ino) &&
          upperStat.dev === lowerStatOpt.value.dev &&
          upperStat.ino.value === lowerStatOpt.value.ino.value
        ) {
          const aliasResolved = yield* resolveRegisteredProjectLessonPath(
            upperDir,
            stateDir,
            PROJECT_ID,
          ).pipe(
            Effect.provide(
              makeProjectStoreLayer(() =>
                Effect.succeed([
                  makeRegistration(PROJECT_ID, upperDir),
                  makeRegistration(OTHER_PROJECT_ID, lowerDir),
                ]),
              ),
            ),
          );
          expect(aliasResolved).toBeUndefined();
        }

        // 2. Mocked Windows FileSystem: É vs é resolving to the SAME physical directory ({ dev, ino }) -> ambiguous (undefined).
        const makeMockFs = (
          entries: ReadonlyMap<
            string,
            {
              readonly dev: bigint;
              readonly ino?: bigint | undefined;
              readonly realPath?: string | undefined;
            }
          >,
          failPaths?: ReadonlySet<string>,
        ): FileSystem.FileSystem =>
          ({
            stat: (target: string) => {
              if (failPaths?.has(target)) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: target,
                    description: "EACCES",
                  }),
                );
              }
              const hit = entries.get(target);
              if (hit === undefined) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: target,
                    description: "ENOENT",
                  }),
                );
              }
              return Effect.succeed({
                type: "Directory",
                mtime: Option.none(),
                atime: Option.none(),
                birthtime: Option.none(),
                dev: hit.dev,
                ino: hit.ino === undefined ? Option.none() : Option.some(hit.ino),
                mode: 0o755,
                nlink: Option.some(1n),
                uid: Option.none(),
                gid: Option.none(),
                rdev: Option.none(),
                size: upperStat.size,
                blksize: Option.none(),
                blocks: Option.none(),
              } satisfies FileSystem.File.Info);
            },
            realPath: (target: string) => {
              if (failPaths?.has(target)) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "realPath",
                    pathOrDescriptor: target,
                    description: "EACCES",
                  }),
                );
              }
              const hit = entries.get(target);
              if (hit === undefined) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "realPath",
                    pathOrDescriptor: target,
                    description: "ENOENT",
                  }),
                );
              }
              return Effect.succeed(hit.realPath ?? target);
            },
          }) as unknown as FileSystem.FileSystem;

        const winUpper = "C:\\Work\\É-repo";
        const winLower = "C:\\Work\\é-repo";
        const winStore = makeProjectStoreLayer(() =>
          Effect.succeed([
            makeRegistration(PROJECT_ID, winUpper),
            makeRegistration(OTHER_PROJECT_ID, winLower),
          ]),
        );

        const sameInodeAlias = yield* resolveRegisteredProjectLessonPath(
          winUpper,
          "C:\\State",
          PROJECT_ID,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodePath.layerWin32,
              winStore,
              Layer.succeed(
                FileSystem.FileSystem,
                makeMockFs(
                  new Map([
                    [winUpper, { dev: 7n, ino: 42n }],
                    [winLower, { dev: 7n, ino: 42n }],
                  ]),
                ),
              ),
            ),
          ),
        );
        expect(sameInodeAlias).toBeUndefined();

        // 3. Physically distinct Unicode directories (É vs é with distinct { dev, ino }) -> resolves unambiguously.
        const distinctInodes = yield* resolveRegisteredProjectLessonPath(
          winUpper,
          "C:\\State",
          PROJECT_ID,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodePath.layerWin32,
              winStore,
              Layer.succeed(
                FileSystem.FileSystem,
                makeMockFs(
                  new Map([
                    [winUpper, { dev: 7n, ino: 42n }],
                    [winLower, { dev: 7n, ino: 99n }],
                  ]),
                ),
              ),
            ),
          ),
        );
        expect(distinctInodes).toMatch(
          /^C:\\State\\project-lessons\\registered-v1\\[a-f0-9]{64}\\lessons\.md$/,
        );

        // 3b. Unavailable or zero inodes fall back to realPath while preserving filesystem-resolved spelling.
        for (const unavailableIno of [undefined, 0n] as const) {
          const distinctRealPaths = yield* resolveRegisteredProjectLessonPath(
            winUpper,
            "C:\\State",
            PROJECT_ID,
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodePath.layerWin32,
                winStore,
                Layer.succeed(
                  FileSystem.FileSystem,
                  makeMockFs(
                    new Map([
                      [winUpper, { dev: 7n, ino: unavailableIno, realPath: winUpper }],
                      [winLower, { dev: 7n, ino: unavailableIno, realPath: winLower }],
                    ]),
                  ),
                ),
              ),
            ),
          );
          expect(distinctRealPaths).toMatch(
            /^C:\\State\\project-lessons\\registered-v1\\[a-f0-9]{64}\\lessons\.md$/,
          );

          const aliasRealPaths = yield* resolveRegisteredProjectLessonPath(
            winUpper,
            "C:\\State",
            PROJECT_ID,
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodePath.layerWin32,
                winStore,
                Layer.succeed(
                  FileSystem.FileSystem,
                  makeMockFs(
                    new Map([
                      [winUpper, { dev: 7n, ino: unavailableIno, realPath: winUpper }],
                      [winLower, { dev: 7n, ino: unavailableIno, realPath: winUpper }],
                    ]),
                  ),
                ),
              ),
            ),
          );
          expect(aliasRealPaths).toBeUndefined();
        }

        const canonicalRoot = "C:\\Work\\repo";
        for (const selectedIno of [0n, 42n]) {
          const resolved = yield* resolveRegisteredProjectLessonPath(
            winUpper,
            "C:\\State",
            PROJECT_ID,
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodePath.layerWin32,
                winStore,
                Layer.succeed(
                  FileSystem.FileSystem,
                  makeMockFs(
                    new Map([
                      [winUpper, { dev: 7n, ino: selectedIno, realPath: canonicalRoot }],
                      [winLower, { dev: 7n, ino: 0n, realPath: canonicalRoot + "\u00a0" }],
                    ]),
                  ),
                ),
              ),
            ),
          );
          expect.soft(resolved).toBe(distinctInodes);
        }

        const spacedRoot = canonicalRoot + "\u00a0";
        const registrations = [
          makeRegistration(PROJECT_ID, canonicalRoot),
          makeRegistration(OTHER_PROJECT_ID, spacedRoot),
        ];
        for (const ino of [undefined, 0n, 42n]) {
          const fileSystem = makeMockFs(
            new Map([
              [canonicalRoot, { dev: 7n, ino }],
              [spacedRoot, { dev: 7n, ino: ino === undefined ? undefined : 0n }],
            ]),
          );
          for (const { workspaceRoot, projectId } of registrations) {
            const resolved = yield* resolveRegisteredProjectLessonPath(
              workspaceRoot,
              "C:\\State",
              projectId,
            ).pipe(
              Effect.provide(
                Layer.mergeAll(
                  NodePath.layerWin32,
                  makeProjectStoreLayer(() => Effect.succeed(registrations)),
                  Layer.succeed(FileSystem.FileSystem, fileSystem),
                ),
              ),
            );
            expect
              .soft(resolved)
              .toBe(
                `C:\\State\\project-lessons\\registered-v1\\${sha256Hex(projectId)}\\lessons.md`,
              );
          }
        }

        // 3c. Mixed inode + realPath comparison also preserves filesystem-resolved spelling.
        const mixedDistinct = yield* resolveRegisteredProjectLessonPath(
          winUpper,
          "C:\\State",
          PROJECT_ID,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodePath.layerWin32,
              winStore,
              Layer.succeed(
                FileSystem.FileSystem,
                makeMockFs(
                  new Map([
                    [winUpper, { dev: 7n, ino: 42n, realPath: winUpper }],
                    [winLower, { dev: 7n, ino: 0n, realPath: winLower }],
                  ]),
                ),
              ),
            ),
          ),
        );
        expect(mixedDistinct).toMatch(
          /^C:\\State\\project-lessons\\registered-v1\\[a-f0-9]{64}\\lessons\.md$/,
        );

        const mixedAlias = yield* resolveRegisteredProjectLessonPath(
          winUpper,
          "C:\\State",
          PROJECT_ID,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodePath.layerWin32,
              winStore,
              Layer.succeed(
                FileSystem.FileSystem,
                makeMockFs(
                  new Map([
                    [winUpper, { dev: 7n, ino: 42n, realPath: winUpper }],
                    [winLower, { dev: 7n, ino: 0n, realPath: winUpper }],
                  ]),
                ),
              ),
            ),
          ),
        );
        expect(mixedAlias).toBeUndefined();

        // 4. Unexpected stat failure fails closed (undefined).
        const statFailure = yield* resolveRegisteredProjectLessonPath(
          winUpper,
          "C:\\State",
          PROJECT_ID,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodePath.layerWin32,
              winStore,
              Layer.succeed(
                FileSystem.FileSystem,
                makeMockFs(new Map([[winUpper, { dev: 7n, ino: 42n }]]), new Set([winLower])),
              ),
            ),
          ),
        );
        expect(statFailure).toBeUndefined();

        // 5. Missing directories reuse normalizeProjectPathForComparison on Windows.
        const absentUnicodeAlias = yield* resolveRegisteredProjectLessonPath(
          winUpper,
          "C:\\State",
          PROJECT_ID,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodePath.layerWin32,
              winStore,
              Layer.succeed(FileSystem.FileSystem, makeMockFs(new Map())),
            ),
          ),
        );
        expect(absentUnicodeAlias).toBeUndefined();

        const absentEszettStore = makeProjectStoreLayer(() =>
          Effect.succeed([
            makeRegistration(PROJECT_ID, "C:\\Work\\Straße"),
            makeRegistration(OTHER_PROJECT_ID, "C:\\Work\\STRASSE"),
          ]),
        );
        const absentEszettDistinct = yield* resolveRegisteredProjectLessonPath(
          "C:\\Work\\Straße",
          "C:\\State",
          PROJECT_ID,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodePath.layerWin32,
              absentEszettStore,
              Layer.succeed(FileSystem.FileSystem, makeMockFs(new Map())),
            ),
          ),
        );
        expect(absentEszettDistinct).toMatch(
          /^C:\\State\\project-lessons\\registered-v1\\[a-f0-9]{64}\\lessons\.md$/,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses base Windows path comparison without FileSystem so Straße and STRASSE stay distinct while case aliases still match",
    () =>
      Effect.gen(function* () {
        expect(Option.isNone(yield* Effect.serviceOption(FileSystem.FileSystem))).toBe(true);

        const eszettStore = makeProjectStoreLayer(() =>
          Effect.succeed([
            makeRegistration(PROJECT_ID, "C:\\Work\\Straße"),
            makeRegistration(OTHER_PROJECT_ID, "C:\\Work\\STRASSE"),
          ]),
        );
        const eszettResolved = yield* resolveRegisteredProjectLessonPath(
          "C:\\Work\\Straße",
          "C:\\State",
          PROJECT_ID,
        ).pipe(Effect.provide(eszettStore));
        expect(eszettResolved).toMatch(
          /^C:\\State\\project-lessons\\registered-v1\\[a-f0-9]{64}\\lessons\.md$/,
        );

        const duplicateCaseStore = makeProjectStoreLayer(() =>
          Effect.succeed([
            makeRegistration(PROJECT_ID, "C:\\Work"),
            makeRegistration(OTHER_PROJECT_ID, "c:\\work"),
          ]),
        );
        const duplicateCaseResolved = yield* resolveRegisteredProjectLessonPath(
          "C:\\Work",
          "C:\\State",
          PROJECT_ID,
        ).pipe(Effect.provide(duplicateCaseStore));
        expect(duplicateCaseResolved).toBeUndefined();

        const singleCaseStore = makeProjectStoreLayer(() =>
          Effect.succeed([makeRegistration(PROJECT_ID, "C:\\Work")]),
        );
        const singleCaseResolved = yield* resolveRegisteredProjectLessonPath(
          "c:/Work/",
          "C:\\State",
          PROJECT_ID,
        ).pipe(Effect.provide(singleCaseStore));
        expect(singleCaseResolved).toMatch(
          /^C:\\State\\project-lessons\\registered-v1\\[a-f0-9]{64}\\lessons\.md$/,
        );
      }).pipe(Effect.provide(NodePath.layerWin32)),
  );

  it("round-trips optional injectionPolicy metadata and omits invalid policies without conflating ledger status or source provider", () => {
    const validDoc = [
      "## 2026-12-01",
      "",
      "- [deadbeef] Scoped policy lesson",
      '  <!-- ec_lesson: {"updatedAt":"2026-12-01T00:00:00.000Z","occurrences":2,"status":"revised","revision":3,"providerInstanceId":"claude","roles":["coder"],"paths":["apps/server/src/ws.ts"],"domain":"coding","injectionPolicy":{"status":"graduated","providers":["codex"," codex "],"evidence":["test:ws.test.ts"],"lastVerified":"2026-12-01","verifiedRevision":3}} -->',
      "- [11112222] Invalid policy lesson",
      '  <!-- ec_lesson: {"updatedAt":"2026-12-01T00:00:00.000Z","occurrences":1,"injectionPolicy":{"status":"active","lastVerified":"2026-02-30","verifiedRevision":1}} -->',
      "- [33334444] Non-positive verifiedRevision lesson",
      '  <!-- ec_lesson: {"updatedAt":"2026-12-01T00:00:00.000Z","occurrences":1,"injectionPolicy":{"status":"active","verifiedRevision":0}} -->',
      "- [55556666] Invalid status lesson",
      '  <!-- ec_lesson: {"updatedAt":"2026-12-01T00:00:00.000Z","occurrences":1,"injectionPolicy":{"status":"retired"}} -->',
      "- [77778888] Blank provider lesson",
      '  <!-- ec_lesson: {"updatedAt":"2026-12-01T00:00:00.000Z","occurrences":1,"injectionPolicy":{"status":"active","providers":["  "]}} -->',
    ].join("\n");

    const parsed = parseLessonsDocument(validDoc, false);
    expect(parseLessonSimMetadata(parsed.lessons[0]?.rawMetadata)).toEqual({
      status: "revised",
      revision: 3,
      providerInstanceId: "claude",
      domain: "coding",
      injectionPolicy: {
        status: "graduated",
        providers: ["codex"],
        evidence: ["test:ws.test.ts"],
        lastVerified: "2026-12-01",
        verifiedRevision: 3,
      },
    });
    expect(parsed.lessons[1]?.extraMetadata?.injectionPolicy).toEqual({
      status: "active",
      lastVerified: "2026-02-30",
      verifiedRevision: 1,
    });
    expect(parseLessonSimMetadata(parsed.lessons[1]?.rawMetadata)).toEqual({});
    expect(parseLessonSimMetadata(parsed.lessons[2]?.rawMetadata)).toEqual({});
    expect(parseLessonSimMetadata(parsed.lessons[3]?.rawMetadata)).toEqual({});
    expect(parseLessonSimMetadata(parsed.lessons[4]?.rawMetadata)).toEqual({});

    const updated = applyLessonUpdate(parsed.lines, parsed.lessons[0]!, {
      ...parsed.lessons[0]!.entry,
      updatedAt: PINNED_ISO,
      occurrences: 4,
    });
    const reparsed = parseLessonsDocument(updated, false);
    expect(parseLessonSimMetadata(reparsed.lessons[0]?.rawMetadata)).toEqual({
      status: "revised",
      revision: 3,
      providerInstanceId: "claude",
      domain: "coding",
      injectionPolicy: {
        status: "graduated",
        providers: ["codex"],
        evidence: ["test:ws.test.ts"],
        lastVerified: "2026-12-01",
        verifiedRevision: 3,
      },
    });
  });
});
