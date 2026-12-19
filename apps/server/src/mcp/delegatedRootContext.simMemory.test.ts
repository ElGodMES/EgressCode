import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  SIM_MEMORY_MODE_ENV,
  simLegacyRecordKey,
  ThreadId,
} from "@egresscode/contracts";
import { it as effectIt } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";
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

  it("enforces strict pre-score role, path, domain, provider, policy lifecycle, validity, and verifiedRevision without irrelevant fallback", () => {
    const lessons = [
      lesson(
        "ok-path-no-policy",
        "websocket path scoped legacy",
        {
          simId: "sim-ok-path",
          revision: 1,
          status: "active",
        },
        { roles: ["coder"], paths: ["apps/server/src/ws.ts"] },
      ),
      lesson(
        "ok-domain-no-policy",
        "websocket domain scoped legacy",
        {
          simId: "sim-ok-domain",
          revision: 1,
          status: "active",
          domain: "coding",
        },
        { roles: ["coder"] },
      ),
      lesson(
        "ok-policy-provider",
        "websocket active policy matching provider",
        {
          simId: "sim-ok-policy",
          revision: 2,
          status: "revised",
          providerInstanceId: "claude-origin",
          injectionPolicy: {
            status: "active",
            providers: ["codex-runner"],
            evidence: ["secret-evidence-token"],
            lastVerified: "2026-12-01",
            verifiedRevision: 2,
          },
        },
        { roles: ["coder"], paths: ["apps/server/src/ws.ts"] },
      ),
      lesson(
        "reject-role",
        "websocket reviewer only",
        {
          simId: "sim-role",
          revision: 1,
          status: "active",
        },
        { roles: ["reviewer"], paths: ["apps/server/src/ws.ts"] },
      ),
      lesson(
        "reject-path-mismatch",
        "websocket wrong file",
        {
          simId: "sim-path-mismatch",
          revision: 1,
          status: "active",
        },
        { roles: ["coder"], paths: ["apps/web/src/App.tsx"] },
      ),
      lesson(
        "reject-domain-conflict-with-path",
        "websocket ui domain conflict",
        {
          simId: "sim-domain-conflict",
          revision: 1,
          status: "active",
          domain: "ui",
        },
        { roles: ["coder"], paths: ["apps/server/src/ws.ts"] },
      ),
      lesson(
        "reject-general-domain",
        "websocket general unscoped",
        {
          simId: "sim-general",
          revision: 1,
          status: "active",
          domain: "general",
        },
        { roles: ["coder"] },
      ),
      lesson(
        "reject-unscoped",
        "websocket completely unscoped high",
        {
          simId: "sim-unscoped",
          revision: 1,
          status: "active",
        },
        { roles: ["coder"], severity: "high" },
      ),
      lesson(
        "reject-provider-mismatch",
        "websocket restricted wrong provider",
        {
          simId: "sim-provider-mismatch",
          revision: 1,
          status: "active",
          injectionPolicy: { status: "active", providers: ["claude-only"] },
        },
        { roles: ["coder"], paths: ["apps/server/src/ws.ts"] },
      ),
      lesson(
        "reject-graduated",
        "websocket graduated policy",
        {
          simId: "sim-graduated",
          revision: 1,
          status: "active",
          injectionPolicy: { status: "graduated" },
        },
        { roles: ["coder"], paths: ["apps/server/src/ws.ts"] },
      ),
      lesson(
        "reject-archived",
        "websocket archived policy",
        {
          simId: "sim-archived",
          revision: 1,
          status: "active",
          injectionPolicy: { status: "archived" },
        },
        { roles: ["coder"], paths: ["apps/server/src/ws.ts"] },
      ),
      lesson(
        "reject-invalid-policy",
        "websocket invalid policy",
        {
          simId: "sim-invalid-policy",
          revision: 1,
          status: "active",
          injectionPolicy: { status: "active", verifiedRevision: 0 },
        },
        { roles: ["coder"], paths: ["apps/server/src/ws.ts"] },
      ),
      lesson(
        "reject-stale-rev",
        "websocket stale verified revision",
        {
          simId: "sim-stale-rev",
          revision: 3,
          status: "revised",
          injectionPolicy: { status: "active", verifiedRevision: 2 },
        },
        { roles: ["coder"], paths: ["apps/server/src/ws.ts"] },
      ),
    ];

    const strictResult = selectSimMemoryContext({
      ...input(lessons),
      providerInstanceId: ProviderInstanceId.make("codex-runner"),
      mode: "strict",
    });

    expect(strictResult.selected.map((item) => item.id).toSorted()).toEqual([
      "sim-ok-domain",
      "sim-ok-path",
      "sim-ok-policy",
    ]);
    expect(strictResult.text).not.toContain("injectionPolicy");
    expect(strictResult.text).not.toContain("secret-evidence-token");
    expect(strictResult.text).not.toContain("codex-runner");
    expect(strictResult.text).not.toContain("claude-origin");

    const missingProvider = selectSimMemoryContext({
      ...input(lessons),
      providerInstanceId: undefined,
      mode: "strict",
    });
    expect(missingProvider.selected.map((item) => item.id).toSorted()).toEqual([
      "sim-ok-domain",
      "sim-ok-path",
    ]);

    const missingTaskPaths = selectSimMemoryContext({
      ...input([lessons[0]!]),
      taskPaths: new Set(),
      mode: "strict",
    });
    expect(missingTaskPaths.selected).toEqual([]);
    expect(missingTaskPaths.text).toBe("");

    const regressedLesson = lesson("neg-score", "unrelated xyz", {
      simId: "sim-neg",
      revision: 1,
      status: "active",
      domain: "coding",
      modelStats: [{ model: "gpt-5.4", transferStatus: "regressed" }],
    });
    const emptyIrrelevant = selectSimMemoryContext({
      ...input([regressedLesson]),
      taskSignals: signals("websocket"),
      mode: "strict",
    });
    expect(emptyIrrelevant.selected).toEqual([]);
    expect(emptyIrrelevant.text).toBe("");
    const legacyFallback = selectSimMemoryContext({
      ...input([regressedLesson]),
      taskSignals: signals("websocket"),
      mode: "legacy",
    });
    expect(legacyFallback.selected).toEqual([{ id: "sim-neg", revision: 1 }]);
  });
});

effectIt.live(
  "defaults ECCODE_SIM_MEMORY_MODE to shadow with exact legacy output and sanitized structured log, while supporting legacy and strict",
  () =>
    Effect.gen(function* () {
      const { root, layer } = yield* fixture;
      yield* Effect.gen(function* () {
        const sim = yield* Sim.SimMemoryService;
        const repo = yield* Repository.SimMemoryRepository;
        const matchingCandidate = yield* sim.create(operator, {
          requestId: "mode-matching",
          scope: "project",
          projectId: projectA,
          fields: {
            text: "websocket keep-me-strict unique-keep-text",
            roles: ["coder"],
            paths: ["apps/server/src/ws.ts"],
            domain: "coding",
            providerInstanceId: ProviderInstanceId.make("source-origin-secret"),
            injectionPolicy: {
              status: "candidate",
              providers: ["target-runner-secret"],
            },
          },
        });
        yield* sim.recordObservation(operator, {
          requestId: "evidence-must-not-leak-base",
          id: matchingCandidate.id,
          model: "gpt-5.4",
          providerInstanceId: ProviderInstanceId.make("target-runner-secret"),
          result: "fail",
          summary: "[case=ws-retry exit=1] evidence-must-not-leak websocket retry test exited 1",
        });
        const baseObs = (yield* repo.listOutcomes({
          recordId: matchingCandidate.id,
          revision: matchingCandidate.revision,
        }))[0]!;
        yield* sim.recordObservation(operator, {
          requestId: "evidence-must-not-leak-probe",
          id: matchingCandidate.id,
          model: "gpt-5.4",
          providerInstanceId: ProviderInstanceId.make("target-runner-secret"),
          result: "pass",
          summary: "[case=ws-retry exit=0] evidence-must-not-leak websocket retry test exited 0",
        });
        const probeObs = (yield* repo.listOutcomes({
          recordId: matchingCandidate.id,
          revision: matchingCandidate.revision,
        })).find((row) => row.result === "pass")!;
        yield* repo.recordOutcome({
          recordId: probeObs.recordId,
          revision: probeObs.revision,
          model: probeObs.model,
          ...(probeObs.providerInstanceId === undefined
            ? {}
            : { providerInstanceId: probeObs.providerInstanceId }),
          evidenceKey: probeObs.evidenceKey,
          source: probeObs.source,
          result: probeObs.result,
          summary: probeObs.summary,
          observedAt: DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(baseObs.observedAt), { seconds: 1 }),
          ),
        });
        const matching = yield* sim.revise(operator, {
          requestId: "mode-matching-promote",
          id: matchingCandidate.id,
          expectedRevision: matchingCandidate.revision,
          mode: "update_in_place",
          fields: { text: matchingCandidate.text },
          promoteWith: {
            baselineRequestId: "evidence-must-not-leak-base",
            probeRequestId: "evidence-must-not-leak-probe",
          },
        });
        const filtered = yield* sim.create(operator, {
          requestId: "mode-filtered",
          scope: "project",
          projectId: projectA,
          fields: {
            text: "websocket drop-me-strict unique-drop-text",
            roles: ["coder"],
            paths: ["apps/web/src/unmatched-secret.tsx"],
            domain: "ui",
          },
        });

        const loader = createDelegatedRootContextLoader();
        const request = {
          root,
          task: "fix apps/server/src/ws.ts websocket retry",
          projectId: projectA,
          role: "coder",
          domain: "coding",
          providerInstanceId: ProviderInstanceId.make("target-runner-secret"),
        } as const;

        const runWithMode = (env: Readonly<Record<string, string>>) =>
          Effect.gen(function* () {
            const logs: Array<unknown> = [];
            const spans: Array<Tracer.NativeSpan> = [];
            const captureLogger = Logger.make(({ message }) => {
              logs.push(message);
            });
            const tracer = Tracer.make({
              span: (options) => {
                const span = new Tracer.NativeSpan(options);
                spans.push(span);
                return span;
              },
            });
            const selection = yield* loadPreinjectedRootContextWithSelection(loader, request).pipe(
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
              Effect.provide(Logger.layer([captureLogger], { mergeWithExisting: false })),
              Effect.provideService(Tracer.Tracer, tracer),
            );
            return { selection, logs, spans };
          });

        const legacyRun = yield* runWithMode({ [SIM_MEMORY_MODE_ENV]: "legacy" });
        const defaultShadowRun = yield* runWithMode({});
        const invalidShadowRun = yield* runWithMode({ [SIM_MEMORY_MODE_ENV]: "bogus-mode" });
        const strictRun = yield* runWithMode({ [SIM_MEMORY_MODE_ENV]: "strict" });

        expect(legacyRun.logs).toEqual([]);
        expect(strictRun.logs).toEqual([]);

        expect(defaultShadowRun.selection.text).toBe(legacyRun.selection.text);
        expect(defaultShadowRun.selection.selectedSimMemory).toEqual(
          legacyRun.selection.selectedSimMemory,
        );
        expect(defaultShadowRun.selection.selectedSimMemorySpans).toEqual(
          legacyRun.selection.selectedSimMemorySpans,
        );
        expect(defaultShadowRun.selection.preinjectedLessons).toEqual(
          legacyRun.selection.preinjectedLessons,
        );
        expect(invalidShadowRun.selection.text).toBe(legacyRun.selection.text);

        expect(defaultShadowRun.selection.text).not.toContain("injectionPolicy");
        expect(defaultShadowRun.selection.text).not.toContain("evidence-must-not-leak");
        expect(defaultShadowRun.selection.text).toContain("unique-drop-text");

        expect(strictRun.selection.text).toContain("unique-keep-text");
        expect(strictRun.selection.text).not.toContain("unique-drop-text");
        expect(strictRun.selection.text).not.toContain("evidence-must-not-leak");
        expect(strictRun.selection.selectedSimMemory).toEqual([
          { recordId: matching.id, revision: matching.revision },
        ]);
        expect(strictRun.selection.selectedSimMemory).not.toContainEqual({
          recordId: filtered.id,
          revision: filtered.revision,
        });

        expect(defaultShadowRun.logs).toHaveLength(1);
        expect(invalidShadowRun.logs).toHaveLength(1);
        const rawEvent = defaultShadowRun.logs[0];
        const serialized = JSON.stringify(rawEvent);
        expect(serialized).toContain("sim_memory.shadow_selection");
        expect(serialized).not.toContain("unique-keep-text");
        expect(serialized).not.toContain("unique-drop-text");
        expect(serialized).not.toContain("evidence-must-not-leak");
        expect(serialized).not.toContain("apps/server/src/ws.ts");
        expect(serialized).not.toContain("unmatched-secret.tsx");
        expect(serialized).not.toContain("target-runner-secret");
        expect(serialized).not.toContain("source-origin-secret");
        expect(serialized).not.toContain(matching.id);
        expect(serialized).not.toContain(filtered.id);
        expect(serialized).not.toContain(projectA);

        const shadowSpanKeys = [
          "simMemoryMode",
          "simMemoryTotalCount",
          "simMemoryLegacyKeptCount",
          "simMemoryStrictKeptCount",
          "simMemoryFilteredCount",
          "simMemoryFilteredByReason",
          "simMemoryExactSetMatch",
          "simMemoryHasRole",
          "simMemoryHasDomain",
          "simMemoryHasProviderInstanceId",
          "simMemoryTaskPathCount",
        ] as const;
        const targetSpanNames = [
          "DelegatedRootContext.loadPreinjectedRootContextWithSelection",
          "DelegatedRootContext.loadWithSelection",
        ] as const;
        const forbiddenSubstrings = [
          "unique-keep-text",
          "unique-drop-text",
          "evidence-must-not-leak",
          "apps/server/src/ws.ts",
          "unmatched-secret.tsx",
          "target-runner-secret",
          "source-origin-secret",
          matching.id,
          filtered.id,
          projectA,
          root,
        ] as const;
        const loggedReport = Array.isArray(rawEvent)
          ? (rawEvent[1] as
              | {
                  readonly filteredByReason?: Record<string, number>;
                  readonly taskPathCount?: number;
                }
              | undefined)
          : undefined;
        expect(loggedReport?.filteredByReason).toBeDefined();
        expect(loggedReport?.taskPathCount).toBe(2);

        for (const shadowRun of [defaultShadowRun, invalidShadowRun]) {
          for (const spanName of targetSpanNames) {
            const span = shadowRun.spans.find((candidate) => candidate.name === spanName);
            expect(span).toBeDefined();
            expect(span?.attributes.get("simMemoryMode")).toBe("shadow");
            expect(span?.attributes.get("simMemoryTotalCount")).toBe(2);
            expect(span?.attributes.get("simMemoryLegacyKeptCount")).toBe(2);
            expect(span?.attributes.get("simMemoryStrictKeptCount")).toBe(1);
            expect(span?.attributes.get("simMemoryFilteredCount")).toBe(1);
            const rawReasons = span?.attributes.get("simMemoryFilteredByReason");
            expect(typeof rawReasons).toBe("string");
            expect(JSON.parse(String(rawReasons))).toEqual(loggedReport?.filteredByReason);
            expect(span?.attributes.get("simMemoryExactSetMatch")).toBe(false);
            expect(span?.attributes.get("simMemoryHasRole")).toBe(true);
            expect(span?.attributes.get("simMemoryHasDomain")).toBe(true);
            expect(span?.attributes.get("simMemoryHasProviderInstanceId")).toBe(true);
            expect(span?.attributes.get("simMemoryTaskPathCount")).toBe(2);
          }
          for (const span of shadowRun.spans) {
            for (const value of span.attributes.values()) {
              for (const forbidden of forbiddenSubstrings) {
                expect(String(value)).not.toContain(forbidden);
              }
            }
          }
        }

        for (const nonShadowRun of [legacyRun, strictRun]) {
          for (const spanName of targetSpanNames) {
            const span = nonShadowRun.spans.find((candidate) => candidate.name === spanName);
            expect(span).toBeDefined();
            for (const key of shadowSpanKeys) {
              expect(span?.attributes.has(key)).toBe(false);
            }
          }
        }

        yield* Effect.logInfo(`[shadow-event-sample] ${serialized}`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.live(
  "rejects role-restricted lessons on solo/unknown-role turns only in strict mode while preserving legacy and shadow output",
  () =>
    Effect.gen(function* () {
      const { root, layer } = yield* fixture;
      yield* Effect.gen(function* () {
        const sim = yield* Sim.SimMemoryService;
        const reviewerOnly = yield* sim.create(operator, {
          requestId: "solo-reviewer-only",
          scope: "project",
          projectId: projectA,
          fields: {
            text: "websocket reviewer-only-solo-text",
            roles: ["reviewer"],
            paths: ["apps/server/src/ws.ts"],
            domain: "coding",
          },
        });
        const unrestrictedCandidate = yield* sim.create(operator, {
          requestId: "solo-unrestricted",
          scope: "project",
          projectId: projectA,
          fields: {
            text: "websocket unrestricted-solo-text",
            paths: ["apps/server/src/ws.ts"],
            domain: "coding",
          },
        });
        const repo = yield* Repository.SimMemoryRepository;
        yield* sim.recordObservation(operator, {
          requestId: "solo-unrestricted-base",
          id: unrestrictedCandidate.id,
          model: "gpt-5.4",
          providerInstanceId: ProviderInstanceId.make("codex"),
          result: "fail",
          summary: "[case=solo-ws-retry exit=1] solo unrestricted websocket retry exited 1",
        });
        const soloBase = (yield* repo.listOutcomes({
          recordId: unrestrictedCandidate.id,
          revision: unrestrictedCandidate.revision,
        }))[0]!;
        yield* sim.recordObservation(operator, {
          requestId: "solo-unrestricted-probe",
          id: unrestrictedCandidate.id,
          model: "gpt-5.4",
          providerInstanceId: ProviderInstanceId.make("codex"),
          result: "pass",
          summary: "[case=solo-ws-retry exit=0] solo unrestricted websocket retry exited 0",
        });
        const soloProbe = (yield* repo.listOutcomes({
          recordId: unrestrictedCandidate.id,
          revision: unrestrictedCandidate.revision,
        })).find((row) => row.result === "pass")!;
        yield* repo.recordOutcome({
          recordId: soloProbe.recordId,
          revision: soloProbe.revision,
          model: soloProbe.model,
          ...(soloProbe.providerInstanceId === undefined
            ? {}
            : { providerInstanceId: soloProbe.providerInstanceId }),
          evidenceKey: soloProbe.evidenceKey,
          source: soloProbe.source,
          result: soloProbe.result,
          summary: soloProbe.summary,
          observedAt: DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(soloBase.observedAt), { seconds: 1 }),
          ),
        });
        const unrestricted = yield* sim.revise(operator, {
          requestId: "solo-unrestricted-promote",
          id: unrestrictedCandidate.id,
          expectedRevision: unrestrictedCandidate.revision,
          mode: "update_in_place",
          fields: { text: unrestrictedCandidate.text },
          promoteWith: {
            baselineRequestId: "solo-unrestricted-base",
            probeRequestId: "solo-unrestricted-probe",
          },
        });

        const loader = createDelegatedRootContextLoader();
        const request = {
          root,
          task: "fix apps/server/src/ws.ts websocket retry",
          projectId: projectA,
          lessonRootBinding: { root, projectId: projectA },
          solo: true,
          domain: "coding",
        } as const;

        const runWithMode = (env: Readonly<Record<string, string>>) =>
          Effect.gen(function* () {
            const logs: Array<unknown> = [];
            const captureLogger = Logger.make(({ message }) => {
              logs.push(message);
            });
            const selection = yield* loadPreinjectedRootContextWithSelection(loader, request).pipe(
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
              Effect.provide(Logger.layer([captureLogger], { mergeWithExisting: false })),
            );
            return { selection, logs };
          });

        const legacyRun = yield* runWithMode({ [SIM_MEMORY_MODE_ENV]: "legacy" });
        const shadowRun = yield* runWithMode({});
        const strictRun = yield* runWithMode({ [SIM_MEMORY_MODE_ENV]: "strict" });

        expect(legacyRun.selection.text).toContain("reviewer-only-solo-text");
        expect(legacyRun.selection.text).toContain("unrestricted-solo-text");
        expect(shadowRun.selection.text).toBe(legacyRun.selection.text);
        expect(shadowRun.selection.selectedSimMemory).toEqual(
          legacyRun.selection.selectedSimMemory,
        );

        expect(strictRun.selection.text).not.toContain("reviewer-only-solo-text");
        expect(strictRun.selection.text).toContain("unrestricted-solo-text");
        expect(strictRun.selection.selectedSimMemory).toEqual([
          { recordId: unrestricted.id, revision: unrestricted.revision },
        ]);
        expect(strictRun.selection.selectedSimMemory).not.toContainEqual({
          recordId: reviewerOnly.id,
          revision: reviewerOnly.revision,
        });

        expect(shadowRun.logs).toHaveLength(1);
        const serialized = JSON.stringify(shadowRun.logs[0]);
        expect(serialized).toContain('"hasRole":false');
        expect(serialized).toContain('"role_mismatch":1');
        expect(serialized).not.toContain("reviewer-only-solo-text");
        expect(serialized).not.toContain(reviewerOnly.id);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.live(
  "keeps malformed Markdown injectionPolicy lessons in legacy and shadow via ledger listing while excluding them as invalid_policy in strict",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, layer } = yield* fixture;
      yield* fs.writeFileString(
        path.join(root, ".agents", "lessons.md"),
        [
          "## 2026-12-01",
          "",
          "- [good1111] websocket valid-policy-lesson",
          '  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["apps/server/src/ws.ts"]} -->',
          "- [bad22222] websocket malformed-policy-lesson",
          '  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["apps/server/src/ws.ts"],"injectionPolicy":{"status":"bogus-status-raw","evidence":["secret-bad-policy-evidence"]}} -->',
          "",
        ].join("\n"),
      );
      yield* Effect.gen(function* () {
        const loader = createDelegatedRootContextLoader();
        const request = {
          root,
          task: "fix apps/server/src/ws.ts websocket retry",
          projectId: projectA,
          role: "coder",
          domain: "coding",
        } as const;

        const runWithMode = (env: Readonly<Record<string, string>>) =>
          Effect.gen(function* () {
            const logs: Array<unknown> = [];
            const captureLogger = Logger.make(({ message }) => {
              logs.push(message);
            });
            const selection = yield* loadPreinjectedRootContextWithSelection(loader, request).pipe(
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
              Effect.provide(Logger.layer([captureLogger], { mergeWithExisting: false })),
            );
            return { selection, logs };
          });

        const legacyRun = yield* runWithMode({ [SIM_MEMORY_MODE_ENV]: "legacy" });
        const shadowRun = yield* runWithMode({});
        const strictRun = yield* runWithMode({ [SIM_MEMORY_MODE_ENV]: "strict" });

        expect(legacyRun.selection.text).toContain("valid-policy-lesson");
        expect(legacyRun.selection.text).toContain("malformed-policy-lesson");
        expect(legacyRun.selection.text).not.toContain("bogus-status-raw");
        expect(legacyRun.selection.text).not.toContain("secret-bad-policy-evidence");
        expect(shadowRun.selection.text).toBe(legacyRun.selection.text);
        expect(shadowRun.selection.selectedSimMemory).toEqual(
          legacyRun.selection.selectedSimMemory,
        );
        expect(shadowRun.selection.selectedSimMemorySpans).toEqual(
          legacyRun.selection.selectedSimMemorySpans,
        );
        expect(shadowRun.selection.preinjectedLessons).toEqual(
          legacyRun.selection.preinjectedLessons,
        );

        expect(strictRun.selection.text).toContain("valid-policy-lesson");
        expect(strictRun.selection.text).not.toContain("malformed-policy-lesson");
        expect(strictRun.selection.selectedSimMemory).toEqual([
          { recordId: simLegacyRecordKey(projectA, "good1111"), revision: 1 },
        ]);

        expect(shadowRun.logs).toHaveLength(1);
        const serialized = JSON.stringify(shadowRun.logs[0]);
        expect(serialized).toContain('"invalid_policy":1');
        expect(serialized).not.toContain("bogus-status-raw");
        expect(serialized).not.toContain("secret-bad-policy-evidence");
        expect(serialized).not.toContain("malformed-policy-lesson");
        expect(serialized).not.toContain("bad22222");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.live(
  "excludes candidate lessons before strict scoring while counting candidate_policy in shadow and preserving legacy/shadow delivery",
  () =>
    Effect.gen(function* () {
      const { root, layer } = yield* fixture;
      yield* Effect.gen(function* () {
        const sim = yield* Sim.SimMemoryService;
        const candidate = yield* sim.create(operator, {
          requestId: "candidate-strict-check",
          scope: "project",
          projectId: projectA,
          fields: {
            text: "websocket candidate-only-text",
            roles: ["coder"],
            paths: ["apps/server/src/ws.ts"],
            domain: "coding",
          },
        });
        expect(candidate.injectionPolicy).toEqual({ status: "candidate" });

        const loader = createDelegatedRootContextLoader();
        const request = {
          root,
          task: "fix apps/server/src/ws.ts websocket retry",
          projectId: projectA,
          role: "coder",
          domain: "coding",
        } as const;

        const runWithMode = (env: Readonly<Record<string, string>>) =>
          Effect.gen(function* () {
            const logs: Array<unknown> = [];
            const captureLogger = Logger.make(({ message }) => {
              logs.push(message);
            });
            const selection = yield* loadPreinjectedRootContextWithSelection(loader, request).pipe(
              Effect.provide(
                Layer.mergeAll(
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
                  Logger.layer([captureLogger], { mergeWithExisting: false }),
                ),
              ),
            );
            return { selection, logs };
          });

        const legacyRun = yield* runWithMode({ [SIM_MEMORY_MODE_ENV]: "legacy" });
        const shadowRun = yield* runWithMode({});
        const strictRun = yield* runWithMode({ [SIM_MEMORY_MODE_ENV]: "strict" });

        expect(legacyRun.selection.text).toContain("candidate-only-text");
        expect(shadowRun.selection.text).toBe(legacyRun.selection.text);
        expect(strictRun.selection.text).not.toContain("candidate-only-text");
        expect(strictRun.selection.selectedSimMemory).toEqual([]);

        const serialized = JSON.stringify(shadowRun.logs[0]);
        expect(serialized).toContain('"candidate_policy":1');
        expect(serialized).not.toContain("candidate-only-text");
        expect(serialized).not.toContain(candidate.id);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
