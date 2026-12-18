import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, RunId, simLegacyRecordKey, ThreadId } from "@egresscode/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { computeProjectLessonContentHash } from "./projectLessonOverlay.ts";
import { resolveRegisteredProjectLessonPath } from "./projectLessonStorage.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Repository from "../persistence/SimMemoryRepository.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Sim from "../simMemory/SimMemoryService.ts";
import { teamScratchpadScope } from "../teamScratchpadStore.ts";
import {
  createDelegatedRootContextLoader,
  DELEGATED_ROOT_CONTEXT_MAX_BYTES,
  DELEGATED_ROOT_TRUNCATION_MARKER,
  filterSelectedSimMemoryForBoundedContext,
  inferSimMemoryDomain,
  loadPreinjectedRootContextWithSelection,
  selectSimMemoryContext,
  utf8ByteLength,
  type SimMemoryContextSelectionInput,
} from "./delegatedRootContext.ts";

type Lesson = SimMemoryContextSelectionInput["lessons"][number];

const signals = (text: string): Lesson["signals"] => ({
  paths: new Set(),
  directories: new Set(),
  filenames: new Set(),
  identifiers: new Set(text.toLowerCase().split(/\W+/).filter(Boolean)),
  keywords: new Set(text.toLowerCase().split(/\W+/).filter(Boolean)),
});

const lesson = (
  id: string,
  text: string,
  extraMetadata?: Record<string, unknown>,
  overrides?: Partial<Lesson>,
): Lesson => ({
  id,
  date: "2026-01-01",
  text,
  updatedAt: "2026-01-01T00:00:00.000Z",
  occurrences: 1,
  updatedAtMs: Date.parse("2026-01-01T00:00:00.000Z"),
  index: 0,
  signals: signals(text),
  ...(extraMetadata === undefined ? {} : { extraMetadata }),
  ...overrides,
});

const input = (lessons: readonly Lesson[], maxBytes = 3_072): SimMemoryContextSelectionInput => ({
  lessons,
  taskSignals: signals("fix server websocket retry"),
  taskPaths: new Set(["apps/server/src/ws.ts"]),
  role: "coder",
  model: "gpt-5.4",
  domain: "coding",
  maxBytes,
});

const projectA = ProjectId.make("first");
const projectB = ProjectId.make("second");
const operator = {
  canRead: true,
  canOperate: true,
  canManageGlobal: true,
  projectIds: [projectA, projectB],
};

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const projects = yield* Effect.forEach([projectA, projectB], (projectId) =>
    Effect.gen(function* () {
      const workspaceRoot = path.join(stateDir, projectId);
      yield* fs.makeDirectory(path.join(workspaceRoot, ".agents"), { recursive: true });
      return { projectId, workspaceRoot } as ProjectStore.ProjectRow;
    }),
  );
  const base = Layer.mergeAll(
    Layer.succeed(ServerConfig.ServerConfig, { stateDir } as ServerConfig.ServerConfig["Service"]),
    Layer.succeed(ProjectStore.ProjectStoreV2, {
      get: (id) =>
        Effect.succeed(Option.fromUndefinedOr(projects.find((row) => row.projectId === id))),
      list: (options) =>
        Effect.succeed(
          projects.filter((row) => options?.projectIds?.includes(row.projectId) ?? true),
        ),
      apply: () => Effect.die("Unexpected project apply"),
      findActiveByWorkspaceRoot: () => Effect.die("Unexpected project root lookup"),
      getShell: () => Effect.die("Unexpected project shell lookup"),
      listShells: () => Effect.die("Unexpected project shell list"),
    }),
    Repository.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
    NodeServices.layer,
  );
  const layer = Sim.layer.pipe(Layer.provideMerge(base));
  return { fs, path, root: path.join(stateDir, projectA), layer };
});

effectIt.live(
  "loads canonical legacy revisions, project overlays, and globals within the authorized root",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, layer } = yield* fixture;
      yield* fs.writeFileString(
        path.join(root, ".agents", "lessons.md"),
        '## 2026-01-01\n\n- [deadbeef] websocket seed advice\n- [11111111] websocket suppressed advice\n  <!-- ec_lesson: {"suppressed":true} -->\n',
      );
      yield* Effect.gen(function* () {
        const sim = yield* Sim.SimMemoryService;
        const legacyId = simLegacyRecordKey(projectA, "deadbeef");
        const seed = yield* sim.revise(operator, {
          requestId: "edit-legacy",
          id: legacyId,
          expectedRevision: 1,
          mode: "update_in_place",
          fields: { text: "websocket corrected advice" },
        });
        const shared = yield* sim.create(operator, {
          requestId: "shared",
          scope: "global",
          fields: { text: "websocket shared advice" },
        });
        const overlay = yield* sim.create(operator, {
          requestId: "first",
          scope: "project",
          projectId: projectA,
          fields: { text: "websocket overlay advice" },
        });
        yield* sim.create(operator, {
          requestId: "second",
          scope: "project",
          projectId: projectB,
          fields: { text: "websocket private second advice" },
        });
        const successor = yield* sim.revise(operator, {
          requestId: "supersede",
          id: overlay.id,
          expectedRevision: overlay.revision,
          mode: "supersede",
          fields: { text: "websocket replacement advice" },
        });
        yield* sim.setStatus(operator, {
          requestId: "retire",
          id: successor.id,
          expectedRevision: successor.revision,
          status: "retired",
        });
        const activeOverlay = yield* sim.create(operator, {
          requestId: "active-overlay",
          scope: "project",
          projectId: projectA,
          fields: { text: "websocket active advice" },
        });
        const loader = createDelegatedRootContextLoader();
        const request = { root, task: "websocket", projectId: projectA };
        const selected = yield* loader.loadWithSelection(request);
        const seedBytes = yield* fs.readFile(path.join(root, ".agents", "lessons.md"));
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const overlayPath = yield* resolveRegisteredProjectLessonPath(root, stateDir, projectA);
        expect(overlayPath).toBeDefined();
        const overlayBytes = yield* fs.readFile(overlayPath!);
        expect(selected.preinjectedLessons).toMatchObject({
          signature: `${computeProjectLessonContentHash(seedBytes)}:${computeProjectLessonContentHash(overlayBytes)}`,
          lessonCount: 3,
        });
        expect(seed.revision).toBe(2);
        expect(selected.selectedSimMemory).toHaveLength(3);
        expect(selected.selectedSimMemory).toEqual(
          expect.arrayContaining([
            { recordId: legacyId, revision: seed.revision },
            { recordId: shared.id, revision: shared.revision },
            { recordId: activeOverlay.id, revision: activeOverlay.revision },
          ]),
        );
        expect(selected.text).toContain("websocket corrected advice");
        expect(selected.text).not.toMatch(
          /seed advice|suppressed advice|private second|overlay advice|replacement advice/,
        );

        const mismatched = yield* loadPreinjectedRootContextWithSelection(loader, {
          ...request,
          lessonRootBinding: { root: path.join(root, "different"), projectId: projectA },
        });
        expect(mismatched.selectedSimMemory).toEqual([
          { recordId: shared.id, revision: shared.revision },
        ]);
        expect(mismatched.text).not.toMatch(/corrected advice|private second|active advice/);

        const raced = yield* loader.loadWithSelection(request).pipe(
          Effect.provideService(Sim.SimMemoryService, {
            ...sim,
            list: (caller, input) =>
              sim.list(caller, input).pipe(
                Effect.tap(() =>
                  sim.revise(operator, {
                    requestId: "race-overlay",
                    id: activeOverlay.id,
                    expectedRevision: activeOverlay.revision,
                    mode: "update_in_place",
                    fields: { text: "websocket refreshed advice" },
                  }),
                ),
              ),
          }),
        );
        expect(raced.text).toContain("websocket active advice");
        expect(raced.preinjectedLessons).toBeUndefined();
        const refreshed = yield* loader.loadWithSelection(request);
        expect(refreshed.preinjectedLessons?.block).toContain("websocket refreshed advice");
        expect(refreshed.preinjectedLessons?.signature).not.toBe(
          selected.preinjectedLessons?.signature,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.live(
  "does not attach preinjectedLessons when SIM renders registered checkout lessons for a different bound worktree",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, layer } = yield* fixture;
      const worktreeRoot = path.join(path.dirname(root), "first-worktree");
      yield* fs.makeDirectory(path.join(worktreeRoot, ".agents"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, ".agents", "lessons.md"),
        "## 2026-01-01\n\n- [aaaaaaaa] registered checkout websocket advice\n",
      );
      yield* fs.writeFileString(
        path.join(worktreeRoot, ".agents", "lessons.md"),
        "## 2026-01-01\n\n- [bbbbbbbb] worktree only websocket advice\n",
      );
      yield* Effect.gen(function* () {
        const loader = createDelegatedRootContextLoader();
        const worktreeSelected = yield* loader.loadWithSelection({
          root: worktreeRoot,
          task: "websocket",
          projectId: projectA,
          lessonRootBinding: { root: worktreeRoot, projectId: projectA },
        });
        expect(worktreeSelected.text).toContain("registered checkout websocket advice");
        expect(worktreeSelected.text).not.toContain("worktree only websocket advice");
        expect(worktreeSelected.preinjectedLessons).toBeUndefined();

        const registeredSelected = yield* loader.loadWithSelection({
          root,
          task: "websocket",
          projectId: projectA,
        });
        expect(registeredSelected.preinjectedLessons).toBeDefined();
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.live(
  "uses the target model's transfer evidence and tracks complete rendered bullets",
  () =>
    Effect.gen(function* () {
      const { root, path, layer } = yield* fixture;
      yield* Effect.gen(function* () {
        const sim = yield* Sim.SimMemoryService;
        const regressed = yield* sim.create(operator, {
          requestId: "regressed",
          scope: "global",
          fields: { text: "websocket " + "甲".repeat(440), domain: "coding", model: "target" },
        });
        const fitting = yield* sim.create(operator, {
          requestId: "fitting",
          scope: "global",
          fields: {
            text: "websocket <fit> " + "乙".repeat(440),
            domain: "coding",
            model: "target",
          },
        });
        const next = yield* sim.create(operator, {
          requestId: "next",
          scope: "global",
          fields: { text: "websocket " + "丙".repeat(440), domain: "ui", model: "target" },
        });
        yield* sim.create(operator, {
          requestId: "oversize",
          scope: "global",
          fields: { text: "websocket " + "丁".repeat(440), domain: "ui" },
        });
        for (const [model, result] of [
          ["other", "pass"],
          ["target", "fail"],
        ] as const) {
          const run = { threadId: ThreadId.make("thread"), runId: RunId.make(model), model };
          yield* sim.recordInjection(run, [regressed.id]).pipe(
            Effect.provideService(Sim.SimMemoryAcceptedSelection, {
              run,
              records: [{ recordId: regressed.id, revision: regressed.revision }],
            }),
          );
          yield* sim.recordRunOutcome(run, {
            key: model,
            source: "verify",
            result,
            summary: "Scoped test",
            at: "2026-01-01T00:00:00.000Z",
          });
        }

        const loader = createDelegatedRootContextLoader();
        const request = { root, task: "websocket", role: "coder", model: "target" } as const;
        const selected = yield* loadPreinjectedRootContextWithSelection(loader, request);
        expect(selected.selectedSimMemory).toHaveLength(2);
        expect(selected.selectedSimMemory[0]).toEqual({
          recordId: fitting.id,
          revision: fitting.revision,
        });
        expect(selected.selectedSimMemory).not.toContainEqual({
          recordId: regressed.id,
          revision: regressed.revision,
        });
        const full = selected.text!;
        const [first, second] = selected.selectedSimMemorySpans!;
        expect(full.slice(first!.startOffset, first!.endOffset)).toContain("websocket &lt;fit&gt;");
        expect(selected.selectedSimMemory[1]).toEqual({
          recordId: next.id,
          revision: next.revision,
        });
        expect(full).not.toMatch(/[甲丁]/);
        const bounded =
          full.slice(0, second!.startOffset + 5) +
          "\n[...truncated workspace context...]\n</preinjected_workspace_context>";
        expect(
          filterSelectedSimMemoryForBoundedContext(full, bounded, selected.selectedSimMemorySpans),
        ).toEqual(selected.selectedSimMemory.slice(0, 1));
        expect(
          filterSelectedSimMemoryForBoundedContext(full, full, selected.selectedSimMemorySpans),
        ).toEqual(selected.selectedSimMemory);
        expect(
          filterSelectedSimMemoryForBoundedContext(
            full,
            undefined,
            selected.selectedSimMemorySpans,
          ),
        ).toEqual([]);

        const paddedRoot = root + `${path.sep}.`.repeat(4_200);
        const outer = yield* loader.loadWithSelection({ ...request, root: paddedRoot });
        expect(utf8ByteLength(outer.text!)).toBeLessThanOrEqual(DELEGATED_ROOT_CONTEXT_MAX_BYTES);
        expect(outer.text).toContain(DELEGATED_ROOT_TRUNCATION_MARKER);
        expect(outer.text).not.toContain("丙");
        expect(outer.selectedSimMemory).toEqual(selected.selectedSimMemory.slice(0, 1));
        expect(
          outer.selectedSimMemorySpans?.map(({ startOffset, endOffset }) =>
            outer.text?.slice(startOffset, endOffset),
          ),
        ).toEqual([full.slice(first!.startOffset, first!.endOffset)]);

        const teamScope = yield* teamScratchpadScope(ThreadId.make("team"));
        const wrapped = yield* loadPreinjectedRootContextWithSelection(loader, {
          ...request,
          teamScope,
        });
        expect(wrapped.text).toContain("<preinjected_team_state");
        expect(wrapped.contextPreinjectionStatus).toBe("partial");
        expect(
          wrapped.selectedSimMemorySpans?.map(({ startOffset, endOffset }) =>
            wrapped.text?.slice(startOffset, endOffset),
          ),
        ).toEqual(
          selected.selectedSimMemorySpans?.map(({ startOffset, endOffset }) =>
            full.slice(startOffset, endOffset),
          ),
        );

        const tightWrappedCap = utf8ByteLength(full.slice(0, first!.endOffset + 80)) + 200;
        const tightWrapped = yield* loadPreinjectedRootContextWithSelection(loader, {
          ...request,
          teamScope,
          inlineMaxBytes: tightWrappedCap,
        });
        expect(tightWrapped.contextPreinjectionStatus).toBe("partial");
        expect(tightWrapped.inlineMaxBytes).toBe(tightWrappedCap);
        expect(tightWrapped.text).toBeDefined();
        expect(utf8ByteLength(tightWrapped.text!)).toBeLessThanOrEqual(tightWrappedCap);
        expect(tightWrapped.selectedSimMemory.length).toBeLessThanOrEqual(
          selected.selectedSimMemory.length,
        );
        for (const span of tightWrapped.selectedSimMemorySpans ?? []) {
          expect(tightWrapped.text?.slice(span.startOffset, span.endOffset)).toContain("websocket");
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("does not guess a domain for mixed or generic work without a specialist role", () => {
  expect(inferSimMemoryDomain({ task: "Update OrchestratorMcpService.ts" })).toBeUndefined();
  expect(
    inferSimMemoryDomain({
      task: "Update both files",
      taskPaths: new Set(["apps/web/src/chat.tsx", "scripts/deploy.ts"]),
    }),
  ).toBeUndefined();
  expect(
    inferSimMemoryDomain({
      role: "coder",
      task: "Update coverage",
      taskPaths: new Set(["apps/web/src/chat.browser.test.tsx", "apps/web/test/render.tsx"]),
    }),
  ).toBe("testing");
});

describe("selectSimMemoryContext", () => {
  it("filters inactive SIM records and ranks model, domain, role, path, and transfer evidence", () => {
    const weak = lesson("weak", "generic retry advice", {
      simId: "sim-weak",
      revision: 1,
      status: "active",
      scope: "global",
      domain: "ui",
      model: "other-model",
      roles: ["coder"],
    });
    const strong = lesson("strong", "server websocket retry cause", {
      simId: "sim-strong",
      revision: 3,
      status: "revised",
      scope: "project",
      domain: "coding",
      model: "gpt-5.4",
      roles: ["coder"],
      paths: ["apps/server/src/ws.ts"],
      modelStats: [{ transferStatus: "confirmed" }],
    });
    const retired = lesson("retired", "retired server websocket retry", {
      simId: "sim-retired",
      revision: 1,
      status: "retired",
      roles: ["coder"],
    });

    const result = selectSimMemoryContext(input([weak, retired, strong]));

    expect(result.selected).toEqual([
      { id: "sim-strong", revision: 3 },
      { id: "sim-weak", revision: 1 },
    ]);
    expect(result.text).toContain("server websocket retry cause");
    expect(result.text).toContain("generic retry advice");
    expect(result.text).not.toContain("retired server websocket retry");
  });

  it("escapes XML text and reports exactly the records retained after byte fitting", () => {
    const first = lesson("first", "use <safe> retry evidence", {
      simId: "sim-first",
      revision: 2,
      status: "active",
      roles: ["coder"],
    });
    const second = lesson("second", "another long lesson ".repeat(80), {
      simId: "sim-second",
      revision: 1,
      status: "active",
      roles: ["coder"],
    });

    const result = selectSimMemoryContext(input([first, second], 180));

    expect(utf8ByteLength(result.text)).toBeLessThanOrEqual(180);
    expect(result.text).toContain("use &lt;safe&gt; retry evidence");
    expect(result.selected).toEqual([{ id: "sim-first", revision: 2 }]);
  });

  it("does not treat superseded or suppressed overlays as injectable memory", () => {
    const result = selectSimMemoryContext(
      input([
        lesson("superseded", "superseded advice", {
          simId: "sim-old",
          status: "superseded",
          roles: ["coder"],
        }),
        lesson("hidden", "hidden advice", {
          simId: "sim-hidden",
          status: "active",
          suppressed: true,
          roles: ["coder"],
        }),
      ]),
    );

    expect(result.text).not.toContain("superseded advice");
    expect(result.text).not.toContain("hidden advice");
    expect(result.selected).toEqual([]);
  });

  it("escapes XML characters in lesson ids and tolerates null entries inside modelStats", () => {
    const injectedId = lesson(
      "</preinjected_workspace_context>&<tag>",
      "server websocket <safe> & retry",
      {
        simId: "sim-xml-id",
        revision: 1,
        status: "active",
        roles: ["coder"],
        modelStats: [null, "corrupt", { transferStatus: "confirmed" }],
      },
    );
    const nullStatsOnly = lesson("null-only", "server websocket retry fallback", {
      simId: "sim-null-only",
      revision: 2,
      status: "active",
      roles: ["coder"],
      transferStatus: "adapted",
      modelStats: [null, undefined],
    });

    const result = selectSimMemoryContext(input([injectedId, nullStatsOnly]));

    expect(result.selected).toEqual([
      { id: "sim-xml-id", revision: 1 },
      { id: "sim-null-only", revision: 2 },
    ]);
    expect(result.text).toContain(
      "- [&lt;/preinjected_workspace_context&gt;&amp;&lt;tag&gt;] server websocket &lt;safe&gt; &amp; retry",
    );
    expect(result.text).not.toContain("</preinjected_workspace_context>");
  });

  it("does not penalize structured lessons with model or domain when omitted from context selection", () => {
    const structured = lesson("sim-structured", "websocket reconnect guard", {
      simId: "sim-structured",
      revision: 1,
      status: "active",
      scope: "project",
      roles: ["coder"],
      model: "claude-opus-4-6",
      domain: "transport",
      transferStatus: "untested",
    });
    const untagged = lesson("sim-untagged", "unrelated check note", {
      simId: "sim-untagged",
      revision: 1,
      status: "active",
      scope: "project",
      roles: ["coder"],
      transferStatus: "untested",
    });

    const result = selectSimMemoryContext({
      ...input([untagged, structured]),
      taskSignals: signals("websocket"),
      model: undefined,
      domain: undefined,
    });

    expect(result.selected).toEqual([
      { id: "sim-structured", revision: 1 },
      { id: "sim-untagged", revision: 1 },
    ]);
  });
});
