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
import { mutateTeamChecklist, teamScratchpadScope } from "../teamScratchpadStore.ts";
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

effectIt.live(
  "uses explicit taskFiles or trusted active coder assignedItem.files with prompt paths only for strict and shadow evaluation",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, layer } = yield* fixture;
      const foreignRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-foreign-" });
      const fallbackRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-fallback-" });
      const targetRel = "apps/server/src/mcp/toolkits/lesson/handlers.ts";
      const promptRel = "apps/server/src/ws.ts";
      const siblingRel = "apps/web/src/sibling-secret.tsx";
      const foreignRel = "apps/web/src/foreign-secret.tsx";
      const fallbackRel = "apps/server/src/fallback-target.ts";
      yield* fs.writeFileString(
        path.join(root, ".agents", "lessons.md"),
        [
          "## 2026-12-05",
          "- [hand1111] unique-handler-strict-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${targetRel}"]} -->`,
          "## 2026-12-04",
          "- [ws222222] unique-prompt-ws-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${promptRel}"]} -->`,
          "## 2026-12-03",
          "- [sib33333] unique-sibling-strict-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${siblingRel}"]} -->`,
          "## 2026-12-02",
          "- [for44444] unique-foreign-strict-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${foreignRel}"]} -->`,
          "## 2026-12-01",
          "- [fal55555] unique-fallback-strict-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${fallbackRel}"]} -->`,
          "",
        ].join("\n"),
      );

      const targetSpanNames = [
        "DelegatedRootContext.loadPreinjectedRootContextWithSelection",
        "DelegatedRootContext.loadWithSelection",
      ] as const;
      const forbiddenInShadow = [
        "unique-handler-strict-advice",
        "unique-prompt-ws-advice",
        "unique-sibling-strict-advice",
        "unique-foreign-strict-advice",
        "unique-fallback-strict-advice",
        targetRel,
        promptRel,
        siblingRel,
        foreignRel,
        fallbackRel,
        "hand1111",
        "ws222222",
        "sib33333",
        "for44444",
        "fal55555",
        root,
        foreignRoot,
        fallbackRoot,
      ] as const;

      yield* Effect.gen(function* () {
        const teamScope = yield* teamScratchpadScope(ThreadId.make("thread:sim-strict-taskfiles"));
        yield* mutateTeamChecklist(teamScope, {
          action: "set",
          items: [
            {
              id: "item-active",
              text: "Check assigned handler",
              status: "in_progress",
              owner: "coder",
              root,
              files: [targetRel],
            },
            {
              id: "item-sibling",
              text: "Sibling work",
              status: "in_progress",
              owner: "coder",
              root,
              files: [siblingRel],
            },
            {
              id: "item-foreign",
              text: "Foreign root work",
              status: "in_progress",
              owner: "coder",
              root: `${root}-sibling`,
              files: [foreignRel],
            },
          ],
        });

        const loader = createDelegatedRootContextLoader();
        const runCase = (
          request: Omit<
            Parameters<typeof loadPreinjectedRootContextWithSelection>[1],
            "root" | "projectId"
          > & { readonly root?: string },
          env: Readonly<Record<string, string>>,
        ) =>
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
            const selection = yield* loadPreinjectedRootContextWithSelection(loader, {
              ...request,
              root: request.root ?? root,
              projectId: projectA,
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
                  Logger.layer([captureLogger], { mergeWithExisting: false }),
                ),
              ),
              Effect.provideService(Tracer.Tracer, tracer),
            );
            const checklistReads = spans.filter(
              (span) => span.name === "TeamScratchpadStore.readTeamChecklist",
            ).length;
            return { selection, logs, spans, checklistReads };
          });

        const expectShadowCounts = (
          run: {
            readonly logs: ReadonlyArray<unknown>;
            readonly spans: ReadonlyArray<Tracer.NativeSpan>;
          },
          expected: {
            readonly taskPathCount: number;
            readonly strictKeptCount: number;
            readonly pathMissing?: number;
            readonly roleMismatch?: number;
          },
        ) => {
          expect(run.logs).toHaveLength(1);
          const serialized = JSON.stringify(run.logs[0]);
          for (const forbidden of forbiddenInShadow) {
            expect(serialized).not.toContain(forbidden);
          }
          const report = Array.isArray(run.logs[0])
            ? (run.logs[0][1] as {
                readonly taskPathCount?: number;
                readonly strictKeptCount?: number;
                readonly filteredByReason?: Record<string, number>;
              })
            : undefined;
          expect(report?.taskPathCount).toBe(expected.taskPathCount);
          expect(report?.strictKeptCount).toBe(expected.strictKeptCount);
          if (expected.pathMissing !== undefined) {
            expect(report?.filteredByReason?.path_missing).toBe(expected.pathMissing);
          } else {
            expect(report?.filteredByReason?.path_missing).toBeUndefined();
          }
          if (expected.roleMismatch !== undefined) {
            expect(report?.filteredByReason?.role_mismatch).toBe(expected.roleMismatch);
          }
          for (const spanName of targetSpanNames) {
            const span = run.spans.find((candidate) => candidate.name === spanName);
            expect(span).toBeDefined();
            expect(span?.attributes.get("simMemoryMode")).toBe("shadow");
            expect(span?.attributes.get("simMemoryTaskPathCount")).toBe(expected.taskPathCount);
            expect(span?.attributes.get("simMemoryStrictKeptCount")).toBe(expected.strictKeptCount);
          }
          for (const span of run.spans) {
            for (const value of span.attributes.values()) {
              for (const forbidden of forbiddenInShadow) {
                expect(String(value)).not.toContain(forbidden);
              }
            }
          }
        };

        // 1. Explicit taskFiles when task names no file (strict matches, legacy/shadow unchanged).
        const bareReq = {
          task: "Check the assigned file",
          role: "coder",
          domain: "coding",
        } as const;
        const legacyWithoutFiles = yield* runCase(bareReq, { [SIM_MEMORY_MODE_ENV]: "legacy" });
        const legacyWithFiles = yield* runCase(
          { ...bareReq, taskFiles: [targetRel] },
          { [SIM_MEMORY_MODE_ENV]: "legacy" },
        );
        const shadowWithFiles = yield* runCase({ ...bareReq, taskFiles: [targetRel] }, {});
        const strictWithFiles = yield* runCase(
          { ...bareReq, taskFiles: [targetRel] },
          { [SIM_MEMORY_MODE_ENV]: "strict" },
        );

        expect(legacyWithFiles.selection.text).toBe(legacyWithoutFiles.selection.text);
        expect(legacyWithFiles.selection.selectedSimMemory).toEqual(
          legacyWithoutFiles.selection.selectedSimMemory,
        );
        expect(shadowWithFiles.selection.text).toBe(legacyWithoutFiles.selection.text);
        expect(shadowWithFiles.selection.selectedSimMemory).toEqual(
          legacyWithoutFiles.selection.selectedSimMemory,
        );
        expect(shadowWithFiles.selection.selectedSimMemorySpans).toEqual(
          legacyWithoutFiles.selection.selectedSimMemorySpans,
        );
        expect(shadowWithFiles.selection.preinjectedLessons).toEqual(
          legacyWithoutFiles.selection.preinjectedLessons,
        );
        expect(strictWithFiles.selection.selectedSimMemory).toEqual([
          { recordId: simLegacyRecordKey(projectA, "hand1111"), revision: 1 },
        ]);
        expectShadowCounts(shadowWithFiles, { taskPathCount: 2, strictKeptCount: 1 });

        // 2. Trusted active coder assignedItem.files when taskFiles is omitted, reusing one checklist read.
        const assignedReq = {
          ...bareReq,
          teamScope,
          delegatedRole: "coder",
          activeChecklistItemId: "item-active",
        } as const;
        const legacyAssigned = yield* runCase(assignedReq, { [SIM_MEMORY_MODE_ENV]: "legacy" });
        const shadowAssigned = yield* runCase(assignedReq, {});
        const strictAssigned = yield* runCase(assignedReq, { [SIM_MEMORY_MODE_ENV]: "strict" });
        expect(strictAssigned.checklistReads).toBe(1);
        expect(shadowAssigned.checklistReads).toBe(1);
        expect(shadowAssigned.selection.text).toBe(legacyAssigned.selection.text);
        expect(shadowAssigned.selection.selectedSimMemory).toEqual(
          legacyAssigned.selection.selectedSimMemory,
        );
        expect(strictAssigned.selection.selectedSimMemory).toEqual([
          { recordId: simLegacyRecordKey(projectA, "hand1111"), revision: 1 },
        ]);
        expectShadowCounts(shadowAssigned, { taskPathCount: 2, strictKeptCount: 1 });

        // Explicit empty taskFiles overrides assignedItem.files.
        const strictEmptyOverride = yield* runCase(
          { ...assignedReq, taskFiles: [] },
          { [SIM_MEMORY_MODE_ENV]: "strict" },
        );
        const shadowEmptyOverride = yield* runCase({ ...assignedReq, taskFiles: [] }, {});
        expect(strictEmptyOverride.selection.selectedSimMemory).toEqual([]);
        expectShadowCounts(shadowEmptyOverride, {
          taskPathCount: 0,
          strictKeptCount: 0,
          pathMissing: 5,
        });

        // 3. Combined prompt path + explicit taskFiles (strict keeps both; legacy/shadow keep prompt-only).
        const combinedReq = {
          task: `fix ${promptRel} retry handling`,
          role: "coder",
          domain: "coding",
          taskFiles: [targetRel],
        } as const;
        const legacyPromptOnly = yield* runCase(
          { task: combinedReq.task, role: "coder", domain: "coding" },
          { [SIM_MEMORY_MODE_ENV]: "legacy" },
        );
        const shadowCombined = yield* runCase(combinedReq, {});
        const strictCombined = yield* runCase(combinedReq, { [SIM_MEMORY_MODE_ENV]: "strict" });
        expect(shadowCombined.selection.text).toBe(legacyPromptOnly.selection.text);
        expect(shadowCombined.selection.selectedSimMemory).toEqual(
          legacyPromptOnly.selection.selectedSimMemory,
        );
        expect(shadowCombined.selection.selectedSimMemory[0]).toEqual({
          recordId: simLegacyRecordKey(projectA, "ws222222"),
          revision: 1,
        });
        expect(
          strictCombined.selection.selectedSimMemory.map((ref) => ref.recordId).toSorted(),
        ).toEqual(
          [
            simLegacyRecordKey(projectA, "hand1111"),
            simLegacyRecordKey(projectA, "ws222222"),
          ].toSorted(),
        );
        expectShadowCounts(shadowCombined, { taskPathCount: 4, strictKeptCount: 2 });

        // 4. Relative separators and in-root absolute paths normalize cleanly.
        const winAbs = path.join(root, ...targetRel.split("/"));
        const variantFiles = [
          targetRel.replaceAll("/", "\\"),
          `./${targetRel.replaceAll("/", "\\")}`.replace("src\\", "src/"),
          winAbs,
          winAbs.replaceAll("\\", "/"),
          ...(path.sep === "\\" ? [winAbs.toUpperCase()] : []),
        ];
        for (const candidate of variantFiles) {
          const strictVariant = yield* runCase(
            { ...bareReq, taskFiles: [candidate] },
            { [SIM_MEMORY_MODE_ENV]: "strict" },
          );
          const shadowVariant = yield* runCase({ ...bareReq, taskFiles: [candidate] }, {});
          expect(strictVariant.selection.selectedSimMemory).toEqual([
            { recordId: simLegacyRecordKey(projectA, "hand1111"), revision: 1 },
          ]);
          expectShadowCounts(shadowVariant, { taskPathCount: 2, strictKeptCount: 1 });
        }

        // 5. Foreign, outside, sibling-prefix, traversal, URL, drive-relative, drive-rooted, home, and UNC paths are rejected.
        const rejectedFiles = [
          "../outside/handlers.ts",
          "apps/../../outside/handlers.ts",
          "apps/server/../server/src/mcp/toolkits/lesson/handlers.ts",
          `${root}${path.sep}apps${path.sep}..${path.sep}apps${path.sep}${targetRel.replaceAll("/", path.sep)}`,
          path.join(foreignRoot, ...targetRel.split("/")),
          `${root}-sibling/${targetRel}`,
          "Z:\\other-drive\\apps\\server\\src\\mcp\\toolkits\\lesson\\handlers.ts",
          "C:apps/server/src/mcp/toolkits/lesson/handlers.ts",
          "\\apps\\server\\src\\mcp\\toolkits\\lesson\\handlers.ts",
          "\\\\evil\\share\\apps\\server\\src\\mcp\\toolkits\\lesson\\handlers.ts",
          "~/apps/server/src/mcp/toolkits/lesson/handlers.ts",
          `file:///${targetRel}`,
          "/foreign/root/apps/server/src/mcp/toolkits/lesson/handlers.ts",
          ".",
          "apps",
        ];
        const strictRejected = yield* runCase(
          { ...bareReq, taskFiles: rejectedFiles },
          { [SIM_MEMORY_MODE_ENV]: "strict" },
        );
        const shadowRejected = yield* runCase({ ...bareReq, taskFiles: rejectedFiles }, {});
        expect(strictRejected.selection.selectedSimMemory).toEqual([]);
        expect(strictRejected.selection.text ?? "").not.toContain("unique-handler-strict-advice");
        expectShadowCounts(shadowRejected, {
          taskPathCount: 0,
          strictKeptCount: 0,
          pathMissing: 5,
        });

        // 6. Non-coder, omitPeerNotes, foreign item, missing activeId, and solo never inherit assignedItem.files.
        for (const [req, expectedReason] of [
          [{ ...assignedReq, role: "reviewer", delegatedRole: "reviewer" }, "role_mismatch"],
          [{ ...assignedReq, role: "planner", delegatedRole: "planner" }, "role_mismatch"],
          [{ ...assignedReq, omitPeerNotes: true }, "path_missing"],
          [{ ...assignedReq, activeChecklistItemId: "item-foreign" }, "path_missing"],
          [{ ...assignedReq, activeChecklistItemId: undefined }, "path_missing"],
        ] as const) {
          const strictDenied = yield* runCase(req, { [SIM_MEMORY_MODE_ENV]: "strict" });
          const shadowDenied = yield* runCase(req, {});
          expect(strictDenied.selection.selectedSimMemory).toEqual([]);
          expectShadowCounts(shadowDenied, {
            taskPathCount: 0,
            strictKeptCount: 0,
            ...(expectedReason === "role_mismatch" ? { roleMismatch: 5 } : { pathMissing: 5 }),
          });
        }

        // Solo performs zero checklist reads and ignores fallbackRoot for explicit taskFiles.
        const fallbackAbs = path.join(fallbackRoot, ...fallbackRel.split("/"));
        const nonSoloFallback = yield* runCase(
          { ...bareReq, fallbackRoot, taskFiles: [fallbackAbs] },
          { [SIM_MEMORY_MODE_ENV]: "strict" },
        );
        expect(nonSoloFallback.selection.selectedSimMemory).toEqual([
          { recordId: simLegacyRecordKey(projectA, "fal55555"), revision: 1 },
        ]);
        const soloRun = yield* runCase(
          {
            ...assignedReq,
            fallbackRoot,
            solo: true,
            taskFiles: [fallbackAbs],
          },
          { [SIM_MEMORY_MODE_ENV]: "strict" },
        );
        expect(soloRun.checklistReads).toBe(0);
        expect(soloRun.selection.selectedSimMemory).toEqual([]);
        const soloAssignedOnly = yield* runCase(
          { ...assignedReq, solo: true },
          { [SIM_MEMORY_MODE_ENV]: "strict" },
        );
        expect(soloAssignedOnly.checklistReads).toBe(0);
        expect(soloAssignedOnly.selection.selectedSimMemory).toEqual([]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.live(
  "accepts structured workspace-relative and in-root taskFiles containing $, spaces, and brackets",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, layer } = yield* fixture;
      const foreignRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-struct-foreign-" });
      const dollarRel = "apps/web/src/routes/_chat.$environmentId.$threadId.tsx";
      const spaceRel = "apps/web/src/my routes/chat view.tsx";
      const bracketRel = "apps/web/src/routes/[environmentId]/[threadId].tsx";
      const simpleRel = "apps/web/src/routes/simple.tsx";
      yield* fs.writeFileString(
        path.join(root, ".agents", "lessons.md"),
        [
          "## 2026-12-05",
          "- [dlar1111] unique-dollar-route-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${dollarRel}"]} -->`,
          "## 2026-12-04",
          "- [spac2222] unique-space-route-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${spaceRel}"]} -->`,
          "## 2026-12-03",
          "- [brkt3333] unique-bracket-route-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${bracketRel}"]} -->`,
          "## 2026-12-02",
          "- [simp4444] unique-simple-route-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${simpleRel}"]} -->`,
          "",
        ].join("\n"),
      );

      const forbiddenInShadow = [
        "unique-dollar-route-advice",
        "unique-space-route-advice",
        "unique-bracket-route-advice",
        "unique-simple-route-advice",
        dollarRel,
        spaceRel,
        bracketRel,
        simpleRel,
        "dlar1111",
        "spac2222",
        "brkt3333",
        "simp4444",
        root,
        foreignRoot,
      ] as const;
      const targetSpanNames = [
        "DelegatedRootContext.loadPreinjectedRootContextWithSelection",
        "DelegatedRootContext.loadWithSelection",
      ] as const;

      yield* Effect.gen(function* () {
        const loader = createDelegatedRootContextLoader();
        const bareReq = {
          task: "Check the assigned route file",
          role: "coder",
          domain: "coding",
          root,
          projectId: projectA,
        } as const;
        const runCase = (taskFiles: ReadonlyArray<string>, env: Readonly<Record<string, string>>) =>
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
            const selection = yield* loadPreinjectedRootContextWithSelection(loader, {
              ...bareReq,
              taskFiles,
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
                  Logger.layer([captureLogger], { mergeWithExisting: false }),
                ),
              ),
              Effect.provideService(Tracer.Tracer, tracer),
            );
            return { selection, logs, spans };
          });

        const expectShadowCounts = (
          run: {
            readonly logs: ReadonlyArray<unknown>;
            readonly spans: ReadonlyArray<Tracer.NativeSpan>;
          },
          expected: {
            readonly taskPathCount: number;
            readonly strictKeptCount: number;
            readonly pathMissing?: number;
          },
        ) => {
          expect(run.logs).toHaveLength(1);
          const serialized = JSON.stringify(run.logs[0]);
          for (const forbidden of forbiddenInShadow) {
            expect(serialized).not.toContain(forbidden);
          }
          const report = Array.isArray(run.logs[0])
            ? (run.logs[0][1] as {
                readonly taskPathCount?: number;
                readonly strictKeptCount?: number;
                readonly filteredByReason?: Record<string, number>;
              })
            : undefined;
          expect(report?.taskPathCount).toBe(expected.taskPathCount);
          expect(report?.strictKeptCount).toBe(expected.strictKeptCount);
          if (expected.pathMissing !== undefined) {
            expect(report?.filteredByReason?.path_missing).toBe(expected.pathMissing);
          } else {
            expect(report?.filteredByReason?.path_missing).toBeUndefined();
          }
          for (const spanName of targetSpanNames) {
            const span = run.spans.find((candidate) => candidate.name === spanName);
            expect(span).toBeDefined();
            expect(span?.attributes.get("simMemoryMode")).toBe("shadow");
            expect(span?.attributes.get("simMemoryTaskPathCount")).toBe(expected.taskPathCount);
            expect(span?.attributes.get("simMemoryStrictKeptCount")).toBe(expected.strictKeptCount);
          }
          for (const span of run.spans) {
            for (const value of span.attributes.values()) {
              for (const forbidden of forbiddenInShadow) {
                expect(String(value)).not.toContain(forbidden);
              }
            }
          }
        };

        const legacyBaseline = yield* runCase([], { [SIM_MEMORY_MODE_ENV]: "legacy" });
        const dollarShadow = yield* runCase([dollarRel], {});
        expect(dollarShadow.selection.text).toBe(legacyBaseline.selection.text);
        expect(dollarShadow.selection.selectedSimMemory).toEqual(
          legacyBaseline.selection.selectedSimMemory,
        );
        expect(dollarShadow.selection.selectedSimMemorySpans).toEqual(
          legacyBaseline.selection.selectedSimMemorySpans,
        );
        expect(dollarShadow.selection.preinjectedLessons).toEqual(
          legacyBaseline.selection.preinjectedLessons,
        );
        expectShadowCounts(dollarShadow, { taskPathCount: 1, strictKeptCount: 1 });

        for (const [rel, lessonId, taskPathCount] of [
          [dollarRel, "dlar1111", 1],
          [spaceRel, "spac2222", 1],
          [bracketRel, "brkt3333", 1],
          [simpleRel, "simp4444", 2],
        ] as const) {
          for (const candidate of [
            rel,
            rel.replaceAll("/", "\\"),
            path.join(root, ...rel.split("/")),
          ]) {
            const strictRun = yield* runCase([candidate], { [SIM_MEMORY_MODE_ENV]: "strict" });
            const shadowRun = yield* runCase([candidate], {});
            expect(strictRun.selection.selectedSimMemory).toEqual([
              { recordId: simLegacyRecordKey(projectA, lessonId), revision: 1 },
            ]);
            expectShadowCounts(shadowRun, { taskPathCount, strictKeptCount: 1 });
          }
        }

        const rejectedFiles = [
          `\\${dollarRel.replaceAll("/", "\\")}`,
          path.join(foreignRoot, ...dollarRel.split("/")),
          `${root}-sibling/${dollarRel}`,
          "apps/web/src/../src/routes/_chat.$environmentId.$threadId.tsx",
          "../outside/_chat.$environmentId.$threadId.tsx",
          "apps/web/src/routes/_chat.$environmentId.\u0000$threadId.tsx",
          "apps/web/src/routes/chat\nview.tsx",
          "apps/web/src/routes/chat\tview.tsx",
          `apps/web/src/${"a".repeat(230)}.tsx`,
          `file:///${dollarRel}`,
          `~/${dollarRel}`,
          `C:${dollarRel}`,
          `\\\\evil\\share\\${dollarRel.replaceAll("/", "\\")}`,
          "./ C:/evil.ts",
          "apps",
          "routes",
        ];
        const strictRejected = yield* runCase(rejectedFiles, { [SIM_MEMORY_MODE_ENV]: "strict" });
        const shadowRejected = yield* runCase(rejectedFiles, {});
        expect(strictRejected.selection.selectedSimMemory).toEqual([]);
        expectShadowCounts(shadowRejected, {
          taskPathCount: 0,
          strictKeptCount: 0,
          pathMissing: 4,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.live(
  "matches structured workspace-root filenames with spaces, $, and brackets for relative and in-root absolute taskFiles",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, layer } = yield* fixture;
      const foreignRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-sim-root-foreign-" });
      const dollarRootFile = "_chat.$threadId.tsx";
      const spaceRootFile = "chat view.tsx";
      const bracketRootFile = "[threadId].tsx";
      const simpleRootFile = "simple.tsx";
      yield* fs.writeFileString(
        path.join(root, ".agents", "lessons.md"),
        [
          "## 2026-12-05",
          "- [rdlr1111] unique-root-dollar-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${dollarRootFile}"]} -->`,
          "## 2026-12-04",
          "- [rspc2222] unique-root-space-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${spaceRootFile}"]} -->`,
          "## 2026-12-03",
          "- [rbrk3333] unique-root-bracket-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${bracketRootFile}"]} -->`,
          "## 2026-12-02",
          "- [rsmp4444] unique-root-simple-advice",
          `  <!-- ec_lesson: {"domain":"coding","roles":["coder"],"paths":["${simpleRootFile}"]} -->`,
          "",
        ].join("\n"),
      );

      const forbiddenInShadow = [
        "unique-root-dollar-advice",
        "unique-root-space-advice",
        "unique-root-bracket-advice",
        "unique-root-simple-advice",
        dollarRootFile,
        spaceRootFile,
        bracketRootFile,
        simpleRootFile,
        "rdlr1111",
        "rspc2222",
        "rbrk3333",
        "rsmp4444",
        root,
        foreignRoot,
      ] as const;
      const targetSpanNames = [
        "DelegatedRootContext.loadPreinjectedRootContextWithSelection",
        "DelegatedRootContext.loadWithSelection",
      ] as const;

      yield* Effect.gen(function* () {
        const loader = createDelegatedRootContextLoader();
        const bareReq = {
          task: "Check the assigned route file",
          role: "coder",
          domain: "coding",
          root,
          projectId: projectA,
        } as const;
        const runCase = (taskFiles: ReadonlyArray<string>, env: Readonly<Record<string, string>>) =>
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
            const selection = yield* loadPreinjectedRootContextWithSelection(loader, {
              ...bareReq,
              taskFiles,
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
                  Logger.layer([captureLogger], { mergeWithExisting: false }),
                ),
              ),
              Effect.provideService(Tracer.Tracer, tracer),
            );
            return { selection, logs, spans };
          });

        const expectShadowCounts = (
          run: {
            readonly logs: ReadonlyArray<unknown>;
            readonly spans: ReadonlyArray<Tracer.NativeSpan>;
          },
          expected: {
            readonly taskPathCount: number;
            readonly strictKeptCount: number;
            readonly pathMissing?: number;
          },
        ) => {
          expect(run.logs).toHaveLength(1);
          const serialized = JSON.stringify(run.logs[0]);
          for (const forbidden of forbiddenInShadow) {
            expect(serialized).not.toContain(forbidden);
          }
          const report = Array.isArray(run.logs[0])
            ? (run.logs[0][1] as {
                readonly taskPathCount?: number;
                readonly strictKeptCount?: number;
                readonly filteredByReason?: Record<string, number>;
              })
            : undefined;
          expect(report?.taskPathCount).toBe(expected.taskPathCount);
          expect(report?.strictKeptCount).toBe(expected.strictKeptCount);
          if (expected.pathMissing !== undefined) {
            expect(report?.filteredByReason?.path_missing).toBe(expected.pathMissing);
          } else {
            expect(report?.filteredByReason?.path_missing).toBeUndefined();
          }
          for (const spanName of targetSpanNames) {
            const span = run.spans.find((candidate) => candidate.name === spanName);
            expect(span).toBeDefined();
            expect(span?.attributes.get("simMemoryMode")).toBe("shadow");
            expect(span?.attributes.get("simMemoryTaskPathCount")).toBe(expected.taskPathCount);
            expect(span?.attributes.get("simMemoryStrictKeptCount")).toBe(expected.strictKeptCount);
          }
          for (const span of run.spans) {
            for (const value of span.attributes.values()) {
              for (const forbidden of forbiddenInShadow) {
                expect(String(value)).not.toContain(forbidden);
              }
            }
          }
        };

        const legacyBaseline = yield* runCase([], { [SIM_MEMORY_MODE_ENV]: "legacy" });
        for (const [rel, lessonId] of [
          [dollarRootFile, "rdlr1111"],
          [spaceRootFile, "rspc2222"],
          [bracketRootFile, "rbrk3333"],
          [simpleRootFile, "rsmp4444"],
        ] as const) {
          for (const candidate of [rel, path.join(root, rel)]) {
            const strictRun = yield* runCase([candidate], { [SIM_MEMORY_MODE_ENV]: "strict" });
            const shadowRun = yield* runCase([candidate], {});
            expect(shadowRun.selection.text).toBe(legacyBaseline.selection.text);
            expect(shadowRun.selection.selectedSimMemory).toEqual(
              legacyBaseline.selection.selectedSimMemory,
            );
            expect(shadowRun.selection.selectedSimMemorySpans).toEqual(
              legacyBaseline.selection.selectedSimMemorySpans,
            );
            expect(shadowRun.selection.preinjectedLessons).toEqual(
              legacyBaseline.selection.preinjectedLessons,
            );
            expect(strictRun.selection.selectedSimMemory).toEqual([
              { recordId: simLegacyRecordKey(projectA, lessonId), revision: 1 },
            ]);
            expectShadowCounts(shadowRun, { taskPathCount: 1, strictKeptCount: 1 });
          }
        }

        const rejectedRootFiles = [
          "apps",
          "routes",
          ".tsx",
          "..tsx",
          " .tsx",
          `\\${dollarRootFile}`,
          `\\${spaceRootFile}`,
          `\\${bracketRootFile}`,
          `/${spaceRootFile}`,
          path.join(foreignRoot, spaceRootFile),
          `${root}-sibling/${spaceRootFile}`,
          `../${spaceRootFile}`,
          `file:///${spaceRootFile}`,
          `~/${spaceRootFile}`,
          `C:${spaceRootFile}`,
          `\\\\evil\\share\\${spaceRootFile}`,
          "chat\nview.tsx",
          "chat\tview.tsx",
          "chat\u0000view.tsx",
        ];
        const strictRejected = yield* runCase(rejectedRootFiles, {
          [SIM_MEMORY_MODE_ENV]: "strict",
        });
        const shadowRejected = yield* runCase(rejectedRootFiles, {});
        expect(strictRejected.selection.selectedSimMemory).toEqual([]);
        expectShadowCounts(shadowRejected, {
          taskPathCount: 0,
          strictKeptCount: 0,
          pathMissing: 4,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
