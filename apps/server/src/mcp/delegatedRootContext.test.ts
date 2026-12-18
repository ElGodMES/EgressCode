import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Tracer from "effect/Tracer";

import {
  boundRunWorkspaceRoot,
  buildOrchestratorToolSignaturesSection,
  buildRoleToolSignaturesSection,
  consumePersistedPendingPreinjectedLessonSeed,
  createDelegatedRootContextLoader,
  DELEGATED_ROOT_AGENTS_MAX_BYTES,
  DELEGATED_ROOT_CONTEXT_MAX_BYTES,
  DELEGATED_ROOT_LESSONS_MAX_BYTES,
  DELEGATED_ROOT_LESSONS_MAX_ENTRIES,
  DELEGATED_ROOT_SKILL_DESCRIPTION_MAX_BYTES,
  DELEGATED_ROOT_SKILL_EXCERPT_MAX_BYTES,
  DELEGATED_ROOT_TRUNCATION_MARKER,
  loadPreinjectedRootContext,
  loadPreinjectedRootContextWithSelection,
  ORCHESTRATOR_PREINJECTED_TOOL_NAMES,
  peekPendingPreinjectedLessonSeed,
  persistPendingPreinjectedLessonSeed,
  persistPendingPreinjectedLessonSeedHandle,
  readPendingPreinjectedLessonSeed,
  rekeyPendingPreinjectedLessonSeed,
  rememberPendingPreinjectedLessonSeed,
  resolveWorkspaceTargetRoot,
  selectWorkspaceRoot,
  sliceMarkdownByHeadings,
  takePendingPreinjectedLessonSeed,
  utf8ByteLength,
} from "./delegatedRootContext.ts";
import { NodeId, ProjectId, ThreadId } from "@egresscode/contracts";
import * as ServerConfig from "../config.ts";
import * as ExecutionTelemetryMonitor from "../orchestration-v2/ExecutionTelemetryMonitor.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { resolveRegisteredProjectLessonPath } from "./projectLessonStorage.ts";
import {
  mutateTeamChecklist,
  mutateTeamScratchpad,
  recordTeamCompletionReceipt,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";

describe("boundRunWorkspaceRoot", () => {
  it("returns the earliest bound run's root and treats an unusable bound root as a stop", () => {
    expect(boundRunWorkspaceRoot([])).toBeUndefined();
    expect(
      boundRunWorkspaceRoot([
        { ordinal: 1, workspacePreparation: { type: "root", root: "/bound" } },
      ]),
    ).toBe("/bound");
    expect(
      boundRunWorkspaceRoot([
        { ordinal: 1, workspacePreparation: { type: "worktree", baseRef: "sha" } },
        { ordinal: 2, workspacePreparation: { type: "root", root: "/bound" } },
        { ordinal: 3, workspacePreparation: { type: "root", root: "/other" } },
      ]),
    ).toBe("/bound");
    expect(
      boundRunWorkspaceRoot([
        { ordinal: 1, workspacePreparation: { type: "root", root: "relative/root" } },
        { ordinal: 2, workspacePreparation: { type: "root", root: "/bound" } },
      ]),
    ).toBeNull();
    expect(
      boundRunWorkspaceRoot([{ ordinal: 1, workspacePreparation: { type: "root" } }]),
    ).toBeNull();
  });
});

describe("resolveWorkspaceTargetRoot", () => {
  it("keeps the first selected candidate's literal spelling through routing comparisons", () => {
    const literal = "/repo\\dir ";
    const task = "Check the workspace";
    for (const roots of [
      { worktreeRoot: literal, boundRoot: literal.trim() },
      { boundRoot: literal, projectRoot: literal.trim() },
      { projectRoot: literal, additionalRoots: [literal.trim()] },
      { pinnedRoot: literal, projectRoot: literal.trim() },
      { homeRoot: literal },
    ]) {
      expect(selectWorkspaceRoot({ task, ...roots })).toBe(literal);
      expect(resolveWorkspaceTargetRoot({ task, ...roots })).toBe(literal.trim());
    }
    expect(
      selectWorkspaceRoot({
        task: "Check /extra",
        projectRoot: "/repo",
        additionalRoots: ["/extra ", "/extra"],
      }),
    ).toBe("/extra ");
  });
  it("prefers the worktree by default and falls back to the project", () => {
    expect(
      resolveWorkspaceTargetRoot({
        task: "Inspect src",
        worktreeRoot: " /work ",
        projectRoot: "/repo",
      }),
    ).toBe("/work");
    expect(resolveWorkspaceTargetRoot({ task: "Inspect src", projectRoot: " /repo " })).toBe(
      "/repo",
    );
    expect(
      resolveWorkspaceTargetRoot({ task: "Inspect /extra", additionalRoots: ["/extra"] }),
    ).toBeUndefined();
  });

  it("selects the earliest allowed mention and prefers the more specific root at that position", () => {
    const roots = { worktreeRoot: "/work", projectRoot: "/repo", additionalRoots: ["/repo/extra"] };
    expect(
      resolveWorkspaceTargetRoot({ ...roots, task: "Compare /repo/extra/src and /work" }),
    ).toBe("/repo/extra");
    expect(
      resolveWorkspaceTargetRoot({ ...roots, task: "Compare /repo and /repo/extra/src" }),
    ).toBe("/repo");
  });

  it("normalizes Windows allowlist entries and ignores disallowed or relative paths", () => {
    const roots = {
      projectRoot: "C:\\Repo",
      additionalRoots: [" C:\\Program Files\\Extra\\ ", "c:/program files/extra", "relative/root"],
    };
    expect(
      resolveWorkspaceTargetRoot({ ...roots, task: 'Inspect "c:/program files/extra/src"' }),
    ).toBe("C:\\Program Files\\Extra\\");
    expect(
      resolveWorkspaceTargetRoot({ ...roots, task: "Ignore C:/Repo-other and relative/root" }),
    ).toBe("C:\\Repo");
  });

  it("never lets a task-text root mention override a pinned active worktree root", () => {
    const roots = {
      pinnedRoot: "/work",
      projectRoot: "/repo",
      additionalRoots: ["/repo/extra"],
      homeRoot: "/home/dev",
    };
    expect(
      resolveWorkspaceTargetRoot({ ...roots, task: "Compare /repo and /repo/extra/src" }),
    ).toBe("/work");
    expect(resolveWorkspaceTargetRoot({ task: "Inspect /repo", pinnedRoot: " /work " })).toBe(
      "/work",
    );
    expect(
      resolveWorkspaceTargetRoot({ task: "Inspect src", pinnedRoot: "relative/work" }),
    ).toBeUndefined();
  });

  it("prefers the bound effective root over the project root and keeps explicit additional-root overrides", () => {
    expect(
      resolveWorkspaceTargetRoot({
        task: "Inspect src",
        boundRoot: "/bound",
        projectRoot: "/repo",
      }),
    ).toBe("/bound");
    expect(
      resolveWorkspaceTargetRoot({
        task: "Audit /extra",
        boundRoot: "/bound",
        projectRoot: "/repo",
        additionalRoots: ["/extra"],
      }),
    ).toBe("/extra");
  });

  it("uses home only when no workspace root is attached and never lets it override an attached non-home root", () => {
    expect(resolveWorkspaceTargetRoot({ task: "Inspect src", homeRoot: "/home/dev" })).toBe(
      "/home/dev",
    );
    expect(
      resolveWorkspaceTargetRoot({
        task: "Inspect src",
        homeRoot: "/home/dev",
        allowHomeFallback: false,
      }),
    ).toBeUndefined();
    expect(resolveWorkspaceTargetRoot({ task: "Inspect src" })).toBeUndefined();
    expect(
      resolveWorkspaceTargetRoot({
        task: "Inspect src",
        homeRoot: "/home/dev",
        projectRoot: "/repo",
      }),
    ).toBe("/repo");
    expect(
      resolveWorkspaceTargetRoot({
        task: "Inspect /home/dev/.ec/config",
        homeRoot: "/home/dev",
        projectRoot: "/repo",
        additionalRoots: ["/home/dev", "/extra"],
      }),
    ).toBe("/repo");
    expect(
      resolveWorkspaceTargetRoot({
        task: "Inspect /home/dev/.ec/config and /extra/src",
        homeRoot: "/home/dev",
        projectRoot: "/repo",
        additionalRoots: ["/home/dev", "/extra"],
      }),
    ).toBe("/extra");
    expect(
      resolveWorkspaceTargetRoot({
        task: "Inspect /home/dev/.ec/config",
        homeRoot: "/home/dev",
        boundRoot: "/bound",
        projectRoot: "/home/dev",
      }),
    ).toBe("/bound");
    expect(
      resolveWorkspaceTargetRoot({
        task: "Inspect src",
        homeRoot: "/home/dev",
        additionalRoots: ["/extra"],
      }),
    ).toBe("/home/dev");
    expect(
      resolveWorkspaceTargetRoot({
        task: "Audit /extra",
        homeRoot: "/home/dev",
        additionalRoots: ["/extra"],
      }),
    ).toBe("/extra");
  });
});

const configuredRootContextLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "ec-root-context-state-",
}).pipe(Layer.provideMerge(NodeServices.layer));

describe("delegatedRootContext", () => {
  it.effect("fits the repository's core operational guidance in the AGENTS.md excerpt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repository = path.resolve(import.meta.dirname, "../../../..");
        const agents = (yield* fs.readFileString(path.join(repository, "AGENTS.md"))).replace(
          /\r\n/g,
          "\n",
        );
        const operationalGuidance = agents
          .split("\n## Dev Servers & Isolated State\n")[0]!
          .trimEnd();
        expect(utf8ByteLength(operationalGuidance)).toBeLessThan(DELEGATED_ROOT_AGENTS_MAX_BYTES);
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-repository-" });
        yield* fs.writeFileString(path.join(root, "AGENTS.md"), agents);
        const context = yield* createDelegatedRootContextLoader().load({
          root,
          task: "Verify workspace",
        });
        expect(context).toContain(`### AGENTS.md\n${operationalGuidance}\n`);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prioritizes operational headings and reports omitted source ranges", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-outline-" });
        const file = path.join(root, "AGENTS.md");
        const source = [
          "# Guide",
          "",
          "## Product Story",
          "```bash",
          "# bash comment",
          "## Fake Rules",
          "```",
          ...Array.from({ length: 41 }, () => "Narrative ".repeat(22)),
          "## Taste",
          "~~~md",
          "## Fake Commands",
          "~~~",
          ...Array.from({ length: 30 }, () => "Craft ".repeat(38)),
          "## Commands",
          "Run the package command.",
          "## Architecture",
          "Keep the server authoritative.",
          "## Testing",
          "Drain the worker.",
          "## Rules",
          "Keep changes scoped.",
          "",
        ].join("\r\n");
        yield* fs.writeFileString(file, source);
        const loader = createDelegatedRootContextLoader();
        const rendered = (yield* loader.load({ root, task: "Update this workspace" }))!;
        const [body, toc] = rendered.split(DELEGATED_ROOT_TRUNCATION_MARKER);
        expect(body).toContain(
          "## Commands\nRun the package command.\n## Architecture\nKeep the server authoritative.\n" +
            "## Testing\nDrain the worker.\n## Rules\nKeep changes scoped.",
        );
        expect(body).not.toContain("## Product Story");
        expect(body).not.toContain("## Taste");
        expect(toc).toContain("- ## Product Story (L3-48)\n- ## Taste (L49-82)");
        expect(toc).not.toContain("Fake");

        const shortSource = "# Guide\n\n## Commands\n~~~md\n## Fake Rules\n~~~\n";
        yield* fs.writeFileString(file, shortSource);
        expect(yield* loader.load({ root, task: "Update this workspace" })).toContain(
          `### AGENTS.md\n${shortSource}\n</preinjected_workspace_context>`,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the near-cap operational core and points to omitted guidance", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-core-" });
        const core = [
          "# Guide",
          "## Commands",
          ...Array.from({ length: 49 }, () => `- ${"é".repeat(55)}`),
          "## Coding conventions",
          "```ts",
          "const lastRule = true;",
          "```",
        ].join("\n");
        yield* fs.writeFileString(
          path.join(root, "AGENTS.md"),
          [
            core,
            "## Product story",
            "Narrative ".repeat(100),
            ...Array.from(
              { length: 12 },
              (_, index) => `## Appendix with background narrative ${index}\nNotes.`,
            ),
          ].join("\n"),
        );

        const context = (yield* createDelegatedRootContextLoader().load({ root, task: "Update" }))!;
        const guidance = context
          .split("### AGENTS.md\n")[1]!
          .split("\n</preinjected_workspace_context>")[0]!;
        expect(guidance.startsWith(`${core}\n`)).toBe(true);
        expect(guidance).toContain(DELEGATED_ROOT_TRUNCATION_MARKER);
        expect(guidance).toContain("- ## Product story (L56-57)");
        expect(utf8ByteLength(guidance)).toBeLessThanOrEqual(DELEGATED_ROOT_AGENTS_MAX_BYTES);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("selects nested subsections and retains complete lines of oversized rules", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-partial-" });
        const file = path.join(root, "AGENTS.md");
        const longLine = "é".repeat(DELEGATED_ROOT_AGENTS_MAX_BYTES);
        yield* fs.writeFileString(
          file,
          `# Guide\n## Rules\n### Large subsection\n${longLine}\n### Small subsection\nKeep this.\n`,
        );
        const loader = createDelegatedRootContextLoader();
        const nested = (yield* loader.load({ root, task: "Update this workspace" }))!;
        expect(nested).toContain("## Rules\n### Small subsection\nKeep this.");
        expect(nested).toContain("- ### Large subsection (L3-4)");

        yield* fs.writeFileString(
          file,
          `# Guide\n## Rules\nKeep this first rule.\n${longLine}\nKeep reading here.\n`,
        );
        const partial = (yield* loader.load({ root, task: "Update this workspace" }))!;
        expect(partial).toContain("## Rules\nKeep this first rule.");
        expect(partial).toContain("- ## Rules (L4-5)");
        expect(partial).not.toContain("Keep reading here.");
        expect(
          utf8ByteLength(partial.split("### AGENTS.md\n")[1]!.split("\n</")[0]!),
        ).toBeLessThanOrEqual(DELEGATED_ROOT_AGENTS_MAX_BYTES);

        yield* fs.writeFileString(
          file,
          `# Guide\n## Rules\n### Nested rules\nKeep this nested rule.\n${longLine}\n`,
        );
        const nestedPartial = yield* loader.load({ root, task: "Update this workspace" });
        expect(nestedPartial).toContain("## Rules\n### Nested rules\nKeep this nested rule.");
        expect(nestedPartial).toContain("- ### Nested rules (L5-5)");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the plain prefix when an oversized guide has only H3 headings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const prefix = "# Guide\n### Rules\nKeep this line.\n```md\n## Fenced heading\n```\n";
      yield* fs.writeFileString(
        path.join(root, "AGENTS.md"),
        `${prefix}${"x".repeat(DELEGATED_ROOT_AGENTS_MAX_BYTES)}\n### Later\nOmit this.`,
      );
      const rendered = yield* createDelegatedRootContextLoader().load({ root, task: "Update it" });
      expect(rendered).toContain(prefix);
      expect(rendered).toContain(DELEGATED_ROOT_TRUNCATION_MARKER);
      expect(rendered).not.toContain("Omitted AGENTS.md sections");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps legacy seeds and withholds lessons when a proven root lacks overlay services",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const skillDir = path.join(root, ".agents", "skills", "alpha");
        yield* fs.makeDirectory(skillDir, { recursive: true });
        yield* fs.writeFileString(path.join(root, "AGENTS.md"), "# Workspace guide");
        yield* fs.writeFileString(path.join(skillDir, "SKILL.md"), "# Alpha skill");
        const lesson = "Validate workspace paths before sharing cached lesson guidance.";
        yield* fs.writeFileString(
          path.join(root, ".agents", "lessons.md"),
          `## 2026-11-18\n- ${lesson}`,
        );
        const loader = createDelegatedRootContextLoader();
        const input = { root, task: "Validate workspace paths", role: "reviewer" } as const;
        const legacy = yield* loader.load(input);
        expect(legacy).toContain(lesson);
        const projectId = ProjectId.make("root-context-test");
        const proven = loader.load({ ...input, lessonRootBinding: { root, projectId } });
        const unconfigured = yield* proven;
        const unavailable = yield* proven.pipe(
          Effect.provide(ServerConfig.layerTest(root, { prefix: "ec-root-ctx-config-" })),
        );
        expect(unavailable).not.toContain(lesson);
        expect(unconfigured).toContain("# Workspace guide");
        expect(unconfigured).toContain("alpha (.agents/skills/alpha/SKILL.md)");
        expect(unconfigured).not.toContain(lesson);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keys cached POSIX seeds by literal case, whitespace and backslashes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const physical = yield* fs.makeTempFileScoped();
      yield* fs.writeFileString(physical, "stamp");
      const roots = ["/Repo", "/repo", "/repo ", "/repo\\dir", "/repo/dir"];
      const seeds = new Map(
        roots.map((root, index) => [
          root + "/.agents/lessons.md",
          "## 2026-11-18\n- Check workspace seed number " + index,
        ]),
      );
      const virtual = FileSystem.FileSystem.of({
        ...fs,
        stat: (target) => fs.stat(seeds.has(target) ? physical : physical + ".missing"),
        readDirectory: () => Effect.succeed([]),
        readFileString: (target) => Effect.succeed(seeds.get(target) ?? ""),
      });
      const loader = createDelegatedRootContextLoader();
      for (const [index, root] of roots.entries()) {
        const prompt = yield* loader
          .load({ root, task: "Check workspace seed" })
          .pipe(
            Effect.provideService(FileSystem.FileSystem, virtual),
            Effect.provide(NodePath.layerPosix),
          );
        expect(prompt).toContain("Check workspace seed number " + index);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("normalizes startup lesson roles without changing the snapshot signature", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const seedDir = path.join(root, ".agents");
      yield* fs.makeDirectory(seedDir);
      const roles = [
        ["implementation", "coder"],
        ["review", "reviewer"],
        ["design", "designer"],
      ] as const;
      yield* fs.writeFileString(
        path.join(seedDir, "lessons.md"),
        [
          "## 2026-11-18",
          ...roles.map(
            ([alias, role]) =>
              `- [${alias}] Validate ${role} guidance.\n  <!-- ec_lesson: {"roles":["${role}"]} -->`,
          ),
        ].join("\n"),
      );
      const projectId = ProjectId.make("lesson-role-test");
      const registry = Layer.mock(ProjectStore.ProjectStoreV2)({
        list: () => Effect.succeed([{ projectId, workspaceRoot: root } as ProjectStore.ProjectRow]),
      });
      const loader = createDelegatedRootContextLoader();
      const select = (role: string | undefined, task = "Validate guidance") =>
        loader
          .loadWithSelection({ root, task, role, lessonRootBinding: { root, projectId } })
          .pipe(Effect.provide(registry));
      for (const [alias, role] of roles) {
        const canonical = yield* select(role);
        expect(canonical.preinjectedLessons).toEqual(
          expect.objectContaining({ role, lessonCount: 1, signature: expect.any(String) }),
        );
        expect((yield* select(alias)).preinjectedLessons).toEqual(canonical.preinjectedLessons);
      }
      const inferred = yield* select("custom", "Act as the review sub-agent for this task.");
      expect(inferred.preinjectedLessons).toEqual((yield* select("reviewer")).preinjectedLessons);
    }).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect("retains the bound lesson signature only when fallback does not change lessons", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const fallbackRoot = yield* fs.makeTempDirectoryScoped();
      const lesson = "## 2026-11-18\n- [deadbeef] Validate workspace paths.\n";
      for (const dir of [root, fallbackRoot]) {
        yield* fs.makeDirectory(path.join(dir, ".agents"));
        yield* fs.writeFileString(path.join(dir, ".agents", "lessons.md"), lesson);
      }
      const projectId = ProjectId.make("lesson-fallback-test");
      const registry = Layer.mock(ProjectStore.ProjectStoreV2)({
        list: () => Effect.succeed([{ projectId, workspaceRoot: root } as ProjectStore.ProjectRow]),
      });
      const select = (fallbackRoot?: string) =>
        createDelegatedRootContextLoader()
          .loadWithSelection({
            root,
            fallbackRoot,
            task: "Validate workspace paths",
            role: "coder",
            lessonRootBinding: { root, projectId },
          })
          .pipe(Effect.provide(registry));
      const bound = yield* select();
      expect(bound.preinjectedLessons).toBeDefined();
      expect((yield* select(fallbackRoot)).preinjectedLessons).toEqual(bound.preinjectedLessons);
      yield* fs.writeFileString(
        path.join(fallbackRoot, ".agents", "lessons.md"),
        lesson + "- [cafebabe] Validate workspace paths before opening files.\n",
      );
      const changed = yield* select(fallbackRoot);
      expect(changed.text).toContain("before opening files");
      expect(changed.preinjectedLessons).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect("ties startup lesson signatures to the rendered overlay during a write", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const root = yield* fs.makeTempDirectoryScoped();
      const projectId = ProjectId.make("overlay-race");
      const registry = Layer.mock(ProjectStore.ProjectStoreV2)({
        list: () => Effect.succeed([{ projectId, workspaceRoot: root } as ProjectStore.ProjectRow]),
      });
      const overlayPath = (yield* resolveRegisteredProjectLessonPath(
        root,
        stateDir,
        projectId,
      ).pipe(Effect.provide(registry)))!;
      yield* fs.makeDirectory(path.dirname(overlayPath), { recursive: true });
      const before = "Validate workspace paths using the earlier procedure.";
      const after = "Validate workspace paths using the updated procedure.";
      const markdown = (text: string) => `## 2026-11-18\n- [deadbeef] ${text}\n`;
      yield* fs.writeFileString(overlayPath, markdown(before));
      const select = createDelegatedRootContextLoader()
        .loadWithSelection({
          root,
          task: "Validate workspace paths",
          role: "coder",
          lessonRootBinding: { root, projectId },
        })
        .pipe(Effect.provide(registry));
      const initial = yield* select;
      expect(initial.preinjectedLessons?.block).toContain(before);
      const editAfterRead = (target: string) =>
        target === overlayPath ? fs.writeFileString(overlayPath, markdown(after)) : Effect.void;
      const raced = yield* select.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFile: (target) => fs.readFile(target).pipe(Effect.tap(() => editAfterRead(target))),
          readFileString: (target, encoding) =>
            fs.readFileString(target, encoding).pipe(Effect.tap(() => editAfterRead(target))),
        }),
      );
      expect(raced.text).toContain(before);
      expect(raced.preinjectedLessons?.signature).toBe(initial.preinjectedLessons?.signature);
      const latest = yield* select;
      expect(latest.preinjectedLessons?.block).toContain(after);
      expect(latest.preinjectedLessons?.signature).not.toBe(raced.preinjectedLessons?.signature);
    }).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect("resolves lesson overlay IDs before deduplicating cached seed text", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const root = yield* fs.makeTempDirectoryScoped();
      const seedDir = path.join(root, ".agents");
      yield* fs.makeDirectory(seedDir);
      const revised = "Validate workspace paths before sharing revised guidance.";
      const earlier = "Validate workspace paths before sharing earlier guidance.";
      yield* fs.writeFileString(
        path.join(seedDir, "lessons.md"),
        `- Undated workspace guidance.\n## 2026-11-18\n- [11111111] ${revised}\n- [22222222] ${revised}\n`,
      );
      const loader = createDelegatedRootContextLoader();
      const input = { root, task: "Validate workspace paths", role: "reviewer" } as const;
      const seedOnly = yield* loader.load(input);
      expect(seedOnly).toContain(`- [11111111] ${revised}`);
      expect(seedOnly).not.toContain("[22222222]");
      expect(seedOnly).not.toContain("Undated workspace guidance.");

      const projectId = ProjectId.make("root-context-test");
      const registry = Layer.mock(ProjectStore.ProjectStoreV2)({
        list: () => Effect.succeed([{ projectId, workspaceRoot: root } as ProjectStore.ProjectRow]),
      });
      const binding = { projectId, root };
      const overlayPath = (yield* resolveRegisteredProjectLessonPath(
        root,
        config.stateDir,
        projectId,
      ).pipe(Effect.provide(registry)))!;
      yield* fs.makeDirectory(path.dirname(overlayPath), { recursive: true });
      yield* fs.writeFileString(
        overlayPath,
        `## 2026-11-18\n- [11111111] ${earlier}\n  <!-- ec_lesson: {"roles":["reviewer"]} -->\n`,
      );
      const legacy = yield* loader.load(input).pipe(Effect.provide(registry));
      expect(legacy).not.toContain(earlier);
      const reviewer = yield* loader
        .load({ ...input, lessonRootBinding: binding })
        .pipe(Effect.provide(registry));
      expect(reviewer).toContain(`- [11111111] ${earlier}`);
      expect(reviewer).toContain(`- [22222222] ${revised}`);

      const coder = yield* loader
        .load({ ...input, lessonRootBinding: binding, role: "coder" })
        .pipe(Effect.provide(registry));
      expect(coder).not.toContain(earlier);
      expect(coder).toContain(`- [22222222] ${revised}`);
      const stamp = (yield* fs.stat(overlayPath)).mtime;
      const changed = earlier.replace("earlier", "current");
      yield* fs.writeFileString(
        overlayPath,
        (yield* fs.readFileString(overlayPath)).replace(earlier, changed),
      );
      if (Option.isSome(stamp)) yield* fs.utimes(overlayPath, stamp.value, stamp.value);
      const refreshed = yield* loader
        .load({ ...input, lessonRootBinding: binding })
        .pipe(Effect.provide(registry));
      expect(refreshed).toContain(changed);
      expect(refreshed).not.toContain(earlier);
      const fallbackRoot = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(fallbackRoot, ".agents", "skills", "alpha"), {
        recursive: true,
      });
      yield* fs.writeFileString(path.join(fallbackRoot, "AGENTS.md"), "# Fallback instructions");
      yield* fs.writeFileString(
        path.join(fallbackRoot, ".agents", "skills", "alpha", "SKILL.md"),
        "# Alpha",
      );
      yield* fs.writeFileString(
        path.join(fallbackRoot, ".agents", "lessons.md"),
        "## 2026-11-18\n- Validate workspace paths in fallback seeds.",
      );
      const isolated = yield* loader
        .load({ ...input, root: fallbackRoot, fallbackRoot: root, lessonRootBinding: binding })
        .pipe(Effect.provide(registry));
      expect(isolated).toContain(revised);
      expect(isolated).not.toContain(changed);
      const combined = loader.load({ ...input, fallbackRoot, lessonRootBinding: binding });
      const primaryRow = { projectId, workspaceRoot: root } as ProjectStore.ProjectRow;
      const foreign = {
        ...primaryRow,
        projectId: ProjectId.make("fallback-context-test"),
        workspaceRoot: fallbackRoot,
      };
      const storeRows = (rows: ReadonlyArray<ProjectStore.ProjectRow>) =>
        Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([...rows]) });
      const both = storeRows([primaryRow, foreign]);
      const foreignPath = (yield* resolveRegisteredProjectLessonPath(
        fallbackRoot,
        config.stateDir,
        foreign.projectId,
      ).pipe(Effect.provide(both)))!;
      yield* fs.makeDirectory(path.dirname(foreignPath), { recursive: true });
      yield* fs.writeFileString(
        foreignPath,
        "## 2026-11-18\n- [foreign] Validate workspace paths in foreign overlay.",
      );
      const selected = yield* combined.pipe(Effect.provide(both));
      expect(selected).toContain(changed);
      expect(selected).not.toContain("foreign overlay");
      const duplicate = { ...foreign, workspaceRoot: root };
      for (const rows of [[primaryRow, duplicate], [duplicate, primaryRow], [foreign]]) {
        const ambiguous = yield* combined.pipe(Effect.provide(storeRows(rows)));
        expect(ambiguous).toContain(revised);
        expect(ambiguous).not.toContain(changed);
        expect(ambiguous).not.toContain("foreign overlay");
      }
      const primarySeed = path.join(seedDir, "lessons.md");
      const missingPath = path.join(root, "missing-seed");
      for (const seed of [primarySeed, path.join(fallbackRoot, ".agents", "lessons.md")]) {
        const retryLoader = createDelegatedRootContextLoader();
        const retry = retryLoader
          .load({ ...input, fallbackRoot, lessonRootBinding: binding })
          .pipe(Effect.provide(registry));
        const failedRead = yield* retry.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (target, encoding) =>
              fs.readFileString(target === seed ? missingPath : target, encoding),
          }),
        );
        const recovered = yield* retry;
        expect.soft(recovered).toContain(revised);
        expect.soft(recovered).toContain("Validate workspace paths in fallback seeds.");
        const failedStat = yield* retry.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) => (target === seed ? Effect.die("stat unavailable") : fs.stat(target)),
          }),
        );
        for (const failed of [failedRead, failedStat]) {
          expect(failed).toContain("# Fallback instructions");
          expect(failed).toContain("alpha (.agents/skills/alpha/SKILL.md)");
          expect.soft(failed).not.toContain("### Lessons");
        }
        expect(yield* retry).toContain(changed);
      }
      const missingPrimary = yield* combined.pipe(
        Effect.provide(registry),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (target) => fs.stat(target === primarySeed ? missingPath : target),
        }),
      );
      expect(missingPrimary).toContain(changed);
      expect(missingPrimary).toContain("Validate workspace paths in fallback seeds.");
      const failedLookup = yield* combined.pipe(
        Effect.provide(
          Layer.mock(ProjectStore.ProjectStoreV2)({
            list: () => Effect.die(new Error("registry unavailable")),
          }),
        ),
      );
      yield* fs.remove(overlayPath);
      yield* fs.makeDirectory(overlayPath);
      const failedRead = yield* combined.pipe(Effect.provide(registry));
      for (const failed of [failedLookup, failedRead]) {
        expect(failed).toContain("# Fallback instructions");
        expect(failed).toContain("alpha (.agents/skills/alpha/SKILL.md)");
        expect(failed).not.toContain("### Lessons");
      }
      yield* fs.remove(overlayPath, { recursive: true });
      const recovered = yield* combined.pipe(Effect.provide(registry));
      expect(recovered).toContain(revised);
      expect(recovered).toContain("Validate workspace paths in fallback seeds.");
    }).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect(
    "returns undefined when root docs are absent and catches unexpected filesystem errors",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const emptyRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-empty-" });
          const loader = createDelegatedRootContextLoader();

          const missing = yield* loader.load({
            root: emptyRoot,
            task: "Inspect OrchestratorMcpService.ts",
          });
          expect(missing).toBeUndefined();

          const brokenFs = FileSystem.FileSystem.of({
            ...fs,
            stat: () => Effect.die(new Error("unexpected stat defect")),
            readFileString: () => Effect.die(new Error("unexpected read defect")),
            readDirectory: () => Effect.die(new Error("unexpected readdir defect")),
          });
          const survived = yield* loader
            .load({ root: emptyRoot, task: "Inspect OrchestratorMcpService.ts" })
            .pipe(Effect.provideService(FileSystem.FileSystem, brokenFs));
          expect(survived).toBeUndefined();
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "truncates large AGENTS.md on a clean line boundary within UTF-8 budgets and caps total context at 10 KiB",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-agents-" });

          const lines = Array.from(
            { length: 220 },
            (_, idx) =>
              `Rule ${String(idx + 1).padStart(3, "0")}: Keep orchestration pure (αβγ-${idx}).`,
          );
          yield* fs.writeFileString(path.join(root, "AGENTS.md"), `${lines.join("\n")}\n`);

          const skillsDir = path.join(root, ".agents", "skills", "browser-preview");
          yield* fs.makeDirectory(skillsDir, { recursive: true });
          const largeSkillBody = Array.from(
            { length: 120 },
            (_, idx) => `Step ${idx + 1}: Verify browser preview snapshot locator ${idx + 1}.`,
          ).join("\n");
          yield* fs.writeFileString(
            path.join(skillsDir, "SKILL.md"),
            [
              "---",
              "name: browser-preview",
              "description: Automate browser preview verification and pairing recovery.",
              "---",
              "",
              largeSkillBody,
            ].join("\n"),
          );

          const manyLessons = Array.from(
            { length: 24 },
            (_, idx) =>
              `- [id${String(idx + 1).padStart(2, "0")}] In apps/server/src/mcp/OrchestratorMcpService.ts, guard invariant ${idx + 1} with deterministic TestClock checks and explicit CommandId handling.`,
          ).join("\n");
          yield* fs.writeFileString(path.join(root, ".agents", "lessons.md"), `${manyLessons}\n`);

          const loader = createDelegatedRootContextLoader();
          const rendered = yield* loader.load({
            root,
            task: "Run browser-preview checks for apps/server/src/mcp/OrchestratorMcpService.ts",
          });

          expect(rendered).toBeDefined();
          expect(rendered!.startsWith(`<preinjected_workspace_context root="${root}">\n`)).toBe(
            true,
          );
          expect(rendered!.endsWith("\n</preinjected_workspace_context>")).toBe(true);
          expect(utf8ByteLength(rendered!)).toBeLessThanOrEqual(DELEGATED_ROOT_CONTEXT_MAX_BYTES);
          expect(rendered).toContain(DELEGATED_ROOT_TRUNCATION_MARKER);

          const agentsOnlyRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-root-ctx-agents-only-",
          });
          yield* fs.writeFileString(
            path.join(agentsOnlyRoot, "AGENTS.md"),
            `${lines.join("\n")}\n`,
          );
          const agentsOnly = yield* loader.load({
            root: agentsOnlyRoot,
            task: "Check general architecture",
          });
          expect(agentsOnly).toBeDefined();
          const agentsInner = agentsOnly!
            .replace(/^<preinjected_workspace_context[^>]*>\n### AGENTS\.md\n/, "")
            .replace(/\n<\/preinjected_workspace_context>$/, "");
          expect(utf8ByteLength(agentsInner)).toBeLessThanOrEqual(DELEGATED_ROOT_AGENTS_MAX_BYTES);
          expect(agentsInner.endsWith(`\n${DELEGATED_ROOT_TRUNCATION_MARKER}`)).toBe(true);
          const beforeMarker = agentsInner.slice(
            0,
            agentsInner.length - DELEGATED_ROOT_TRUNCATION_MARKER.length - 1,
          );
          const lastKeptLine = beforeMarker.split("\n").at(-1) ?? "";
          expect(lastKeptLine).toMatch(/^Rule \d{3}: Keep orchestration pure \(αβγ-\d+\)\.$/);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "protects applicable high-severity lessons under the context budget and filters by delegated role",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-scopes-" });
          yield* fs.makeDirectory(path.join(root, ".agents"), { recursive: true });
          const matching = "Dispatch invariants to preserve on every registry refresh.";
          const lower = Array.from(
            { length: 24 },
            (_, index) =>
              `- [filler-${index}] ${matching.repeat(5)} (${index})\n  <!-- ec_lesson: {"severity":"medium"} -->`,
          );
          yield* fs.writeFileString(
            path.join(root, ".agents", "lessons.md"),
            [
              "## 2026-11-18",
              "- [coder-global] Preserve durable queue order.",
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"high"} -->',
              "- [coder-path] Keep a durable reservation.",
              '  <!-- ec_lesson: {"roles":["coder"],"paths":["apps/server/**/registry.ts"],"severity":"high"} -->',
              "- [inspector-path] Read the active admission state.",
              '  <!-- ec_lesson: {"roles":["inspector"],"paths":["apps/server"],"severity":"high"} -->',
              "- [lead-global] Coordinate independent work.",
              '  <!-- ec_lesson: {"roles":["orchestrator"],"severity":"high"} -->',
              "## 2026-11-22",
              `- [unrelated-high] ${matching}`,
              '  <!-- ec_lesson: {"paths":["apps/mobile"],"severity":"high"} -->',
              `- [coder-low] ${matching} Recheck the registry limits.`,
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"low"} -->',
              ...lower,
            ].join("\n"),
          );
          const loader = createDelegatedRootContextLoader();
          const task = `${matching} Update ${path.join(root, "apps/server/src/registry.ts")}.`;
          const coder = yield* loader.load({
            root,
            task: `Act as the implementation sub-agent for this task.\n${task}`,
          });
          expect(coder).toContain("[coder-global]");
          expect(coder).toContain("[coder-path]");
          expect(coder!.indexOf("[coder-path]")).toBeLessThan(coder!.indexOf("[coder-global]"));
          expect(coder).toContain("[filler-23]");
          expect(coder).not.toContain("[inspector-path]");
          expect(coder).not.toContain("[unrelated-high]");
          expect(coder).not.toContain("[coder-low]");
          expect(coder).not.toContain("[lead-global]");
          const orchestrator = yield* loader.load({
            root,
            task: `Act as the implementation sub-agent for this task.\n${task}`,
            role: "orchestrator",
          });
          expect(orchestrator).toContain("[lead-global]");
          expect(orchestrator).not.toContain("[coder-global]");
          expect(orchestrator).not.toContain("[inspector-path]");
          const inspector = yield* loader.load({
            root,
            task: `[[egresscode:leaf-inspector:v1]]\n${task}`,
          });
          expect(inspector).toContain("[inspector-path]");
          expect(inspector).not.toContain("[coder-path]");
          expect(inspector).not.toContain("[coder-global]");

          const budgetEdgeRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-root-ctx-oversized-",
          });
          yield* fs.makeDirectory(path.join(budgetEdgeRoot, ".agents"), { recursive: true });
          const block1400 = "X".repeat(1_420);
          const block500 = "Y".repeat(500);
          yield* fs.writeFileString(
            path.join(budgetEdgeRoot, ".agents", "lessons.md"),
            [
              "## 2026-11-22",
              `- [high-1] ${block1400}`,
              '  <!-- ec_lesson: {"roles":["coder"],"paths":["apps/server/**/registry.ts"],"severity":"high","updatedAt":"2026-11-22T04:00:00.000Z"} -->',
              `- [high-2] ${"Z".repeat(block1400.length)}`,
              '  <!-- ec_lesson: {"roles":["coder"],"paths":["apps/server/**/registry.ts"],"severity":"high","updatedAt":"2026-11-22T03:00:00.000Z"} -->',
              `- [oversized-high] ${block500}`,
              '  <!-- ec_lesson: {"roles":["coder"],"paths":["apps/server/**/registry.ts"],"severity":"high","updatedAt":"2026-11-22T02:00:00.000Z"} -->',
              "- [compact-high] Keep SynchronizedRef slot releases atomic.",
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"high","updatedAt":"2026-11-22T01:00:00.000Z"} -->',
            ].join("\n"),
          );
          const budgetEdge = yield* loader.load({
            root: budgetEdgeRoot,
            task: `Act as the implementation sub-agent for this task.\nUpdate ${path.join(budgetEdgeRoot, "apps/server/src/registry.ts")}.`,
          });
          expect(budgetEdge).toContain("[high-1]");
          expect(budgetEdge).toContain("[high-2]");
          expect(budgetEdge).toContain("[compact-high]");
          expect(budgetEdge).not.toContain("[oversized-high]");
        }),
      ).pipe(Effect.provide(configuredRootContextLayer)),
  );

  it.effect(
    "ranks .agents/lessons.md by path and symbol overlap, filters unrelated lessons, breaks ties by newest, and notes X of Y",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-lessons-" });
          yield* fs.makeDirectory(path.join(root, ".agents"), { recursive: true });

          const lessonsContent = [
            "## 2026-11-18",
            "",
            "- 11111111 In packages/shared/src/shell.ts, pass extendEnv: false to resolveSpawnCommand when sanitizing env.",
            '  <!-- ec_lesson: {"updatedAt":"2026-11-18T10:00:00.000Z","occurrences":1} -->',
            "- [older-tie] When touching OrchestratorMcpService.ts, verify command ids stay stable.",
            "",
            "## 2026-11-21",
            "",
            "- 22222222 In apps/mobile/src/MetroLauncher.ts, append disableFab=1 when taking screenshots.",
            '  <!-- ec_lesson: {"updatedAt":"2026-11-21T12:00:00.000Z","occurrences":1} -->',
            "- [newer-tie] When touching OrchestratorMcpService.ts, preserve leaf Inspector slot reservations.",
            "- Plain bullet: SynchronizedRef.modifyEffect in apps/server/src/mcp/OrchestratorMcpService.ts returns result directly.",
          ].join("\n");
          yield* fs.writeFileString(path.join(root, ".agents", "lessons.md"), lessonsContent);

          const loader = createDelegatedRootContextLoader();
          const rendered = yield* loader.load({
            root,
            task: "Update SynchronizedRef.modifyEffect and timeoutMs in apps/server/src/mcp/OrchestratorMcpService.ts",
          });

          expect(rendered).toBeDefined();
          expect(rendered).toContain("showing 3 top-ranked of 5 total");
          expect(rendered).toContain("SynchronizedRef.modifyEffect");
          expect(rendered).toContain("[newer-tie]");
          expect(rendered).toContain("[older-tie]");
          expect(rendered).not.toContain("MetroLauncher.ts");
          expect(rendered).not.toContain("resolveSpawnCommand");
          expect(rendered).not.toContain("<!-- ec_lesson:");

          const pathAndSymbolIdx = rendered!.indexOf("SynchronizedRef.modifyEffect");
          const newerTieIdx = rendered!.indexOf("[newer-tie]");
          const olderTieIdx = rendered!.indexOf("[older-tie]");
          expect(pathAndSymbolIdx).toBeLessThan(newerTieIdx);
          expect(newerTieIdx).toBeLessThan(olderTieIdx);

          const manyRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-root-ctx-lessons-cap-",
          });
          yield* fs.makeDirectory(path.join(manyRoot, ".agents"), { recursive: true });
          const twentyMatching =
            "## 2026-11-18\n" +
            Array.from(
              { length: 20 },
              (_, idx) =>
                `- [m${String(idx + 1).padStart(2, "0")}] Lesson ${idx + 1} for apps/server/src/mcp/delegatedTaskModes.ts.`,
            ).join("\n");
          yield* fs.writeFileString(path.join(manyRoot, ".agents", "lessons.md"), twentyMatching);

          const capped = yield* loader.load({
            root: manyRoot,
            task: "Edit apps/server/src/mcp/delegatedTaskModes.ts",
          });
          expect(capped).toBeDefined();
          expect(capped).toContain(
            `showing ${DELEGATED_ROOT_LESSONS_MAX_ENTRIES} top-ranked of 20 total`,
          );
          expect(capped).toContain("[m20]");
          expect(capped).not.toContain("[m05]");
          const lessonsSection = capped!
            .slice(capped!.indexOf("### Lessons"))
            .replace(/\n<\/preinjected_workspace_context>$/, "");
          expect(utf8ByteLength(lessonsSection)).toBeLessThanOrEqual(
            DELEGATED_ROOT_LESSONS_MAX_BYTES,
          );
        }),
      ).pipe(Effect.provide(configuredRootContextLayer)),
  );

  it.effect(
    "always renders compact skill index and includes bounded SKILL.md excerpt only when task matches skill name or domain terms",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-skills-" });

          const webSkillDir = path.join(root, ".agents", "skills", "test-ec-app");
          const mobileSkillDir = path.join(root, ".agents", "skills", "test-ec-mobile");
          yield* fs.makeDirectory(webSkillDir, { recursive: true });
          yield* fs.makeDirectory(mobileSkillDir, { recursive: true });

          const longWebBody = [
            "# Browser Verification Workflow",
            ...Array.from(
              { length: 80 },
              (_, idx) =>
                `Browser step ${idx + 1}: Use preview_snapshot locator assertion ${idx + 1}.`,
            ),
          ].join("\n");

          yield* fs.writeFileString(
            path.join(webSkillDir, "SKILL.md"),
            [
              "---",
              "name: test-ec-app",
              "description: >",
              "  Verify web and desktop UI through Browser preview_snapshot and pairing recovery.",
              "  Use test-ec-mobile for native Android or iOS Metro checks.",
              "---",
              "",
              longWebBody,
            ].join("\n"),
          );
          yield* fs.writeFileString(
            path.join(mobileSkillDir, "SKILL.md"),
            [
              "---",
              "name: test-ec-mobile",
              "description: Verify native iOS and Android client builds with Metro and AgentDevice.",
              "---",
              "",
              "# Mobile Verification Workflow",
              "Call device_open and launch Metro.",
            ].join("\n"),
          );

          const loader = createDelegatedRootContextLoader();

          const unrelatedTask = yield* loader.load({
            root,
            task: "Fix SQLite projection query in ProjectionStore.ts",
          });
          expect(unrelatedTask).toBeDefined();
          expect(unrelatedTask).toContain(
            "- test-ec-app (.agents/skills/test-ec-app/SKILL.md): Verify web and desktop UI",
          );
          expect(unrelatedTask).toContain(
            "- test-ec-mobile (.agents/skills/test-ec-mobile/SKILL.md): Verify native iOS and Android",
          );
          expect(unrelatedTask).not.toContain("#### Skill Excerpt:");
          expect(unrelatedTask).not.toContain("Browser Verification Workflow");
          expect(unrelatedTask).not.toContain("Mobile Verification Workflow");

          const weakDomainMatch = yield* loader.load({
            root,
            task: "Android Metro",
          });
          expect(weakDomainMatch).toContain(
            "- test-ec-mobile (.agents/skills/test-ec-mobile/SKILL.md)",
          );
          expect(weakDomainMatch).not.toContain("#### Skill Excerpt:");

          const domainMatchedMobile = yield* loader.load({
            root,
            task: "Verify Android client with Metro and AgentDevice",
          });
          expect(domainMatchedMobile).toContain("#### Skill Excerpt: test-ec-mobile");
          expect(domainMatchedMobile).toContain("Mobile Verification Workflow");
          expect(domainMatchedMobile).not.toContain("#### Skill Excerpt: test-ec-app");

          const explicitWebMatch = yield* loader.load({
            root,
            task: "Run test-ec-app against the local server",
          });
          expect(explicitWebMatch).toContain("#### Skill Excerpt: test-ec-app");
          expect(explicitWebMatch).toContain("Browser Verification Workflow");
          const excerptStart = explicitWebMatch!.indexOf("Browser Verification Workflow");
          const excerptText = explicitWebMatch!
            .slice(excerptStart)
            .replace(/\n<\/preinjected_workspace_context>$/, "");
          expect(utf8ByteLength(excerptText)).toBeLessThanOrEqual(
            DELEGATED_ROOT_SKILL_EXCERPT_MAX_BYTES,
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps explicitly requested skills ahead of a crowded catalog and preserves root rules",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(
          path.join(root, "AGENTS.md"),
          "Run the parser suite before merging.",
        );
        for (const name of [...Array.from({ length: 24 }, (_, i) => `aaa-${i}`), "z-parser"]) {
          const dir = path.join(root, ".agents", "skills", name);
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(
            path.join(dir, "SKILL.md"),
            [
              "---",
              `name: ${name}`,
              `description: ${"Optional documentation ".repeat(8)}`,
              "---",
              name === "z-parser" ? "Keep the scanner incremental." : "Unrelated procedure.",
            ].join("\n"),
          );
        }
        const context = yield* createDelegatedRootContextLoader().load({
          root,
          task: "Use z-parser for this fix.",
          role: "coder",
        });
        expect(context).toContain("Keep the scanner incremental.");
        expect(context).toContain("Run the parser suite before merging.");
        expect(context).not.toContain("Unrelated procedure.");
        expect(utf8ByteLength(context!)).toBeLessThan(2_048);
      }).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect(
    "keeps underscore-joined tool identifiers as single tokens when scoring skill excerpts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-toolstems-" });

          const mobileSkillDir = path.join(root, ".agents", "skills", "test-ec-mobile");
          yield* fs.makeDirectory(mobileSkillDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(mobileSkillDir, "SKILL.md"),
            [
              "---",
              "name: test-ec-mobile",
              "description: Verify native iOS and Android client builds through the Device panel and Metro launch with AgentDevice.",
              "---",
              "",
              "# Mobile Verification Workflow",
              "Call device_open and launch Metro.",
            ].join("\n"),
          );

          const loader = createDelegatedRootContextLoader();

          const backendTask = yield* loader.load({
            root,
            task: "Replay `device_open` and `ec_thread_launch` on Android",
          });
          expect(backendTask).toBeDefined();
          expect(backendTask).toContain(
            "- test-ec-mobile (.agents/skills/test-ec-mobile/SKILL.md)",
          );
          expect(backendTask).not.toContain("#### Skill Excerpt:");
          expect(backendTask).not.toContain("Mobile Verification Workflow");

          const mobileTask = yield* loader.load({
            root,
            task: "Verify Android client with Metro and AgentDevice",
          });
          expect(mobileTask).toContain("#### Skill Excerpt: test-ec-mobile");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses cached root docs when (mtime, size) match and invalidates immediately when files change",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* baseFs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-cache-" });

          const agentsFile = path.join(root, "AGENTS.md");
          const lessonsFile = path.join(root, ".agents", "lessons.md");
          const skillFile = path.join(root, ".agents", "skills", "alpha", "SKILL.md");
          yield* baseFs.makeDirectory(path.dirname(skillFile), { recursive: true });
          yield* baseFs.writeFileString(agentsFile, "# Initial Agents Guide\n");
          yield* baseFs.writeFileString(
            lessonsFile,
            "## 2026-11-18\n- [a1] Initial lesson on FooService.ts.\n",
          );
          yield* baseFs.writeFileString(
            skillFile,
            "---\nname: alpha\ndescription: Initial alpha skill.\n---\nAlpha v1 body.\n",
          );

          let readCount = 0;
          let mtimeBumpMs = 0;
          const instrumentedFs = FileSystem.FileSystem.of({
            ...baseFs,
            stat: (target) =>
              baseFs.stat(target).pipe(
                Effect.map((info) =>
                  mtimeBumpMs === 0
                    ? info
                    : {
                        ...info,
                        mtime: Option.map(info.mtime, (date) =>
                          DateTime.toDateUtc(DateTime.makeUnsafe(date.getTime() + mtimeBumpMs)),
                        ),
                      },
                ),
              ),
            readFileString: (target, encoding) =>
              Effect.sync(() => {
                if ([agentsFile, lessonsFile, skillFile].includes(target)) readCount += 1;
              }).pipe(Effect.andThen(baseFs.readFileString(target, encoding))),
          });

          const layer = Layer.merge(
            Layer.succeed(FileSystem.FileSystem, instrumentedFs),
            Layer.succeed(Path.Path, path),
          );

          const loader = createDelegatedRootContextLoader();

          const first = yield* loader
            .load({ root, task: "Check FooService.ts" })
            .pipe(Effect.provide(layer));
          expect(first).toContain("# Initial Agents Guide");
          expect(first).toContain("Initial lesson on FooService.ts.");
          expect(first).toContain("Initial alpha skill.");
          expect(readCount).toBe(3);

          const trailingSepRoot = path.sep === "/" ? root : `${root}${path.sep}`;
          const second = yield* loader
            .load({ root: trailingSepRoot, task: "Run alpha skill on FooService.ts" })
            .pipe(Effect.provide(layer));
          expect(readCount).toBe(3);
          expect(second).toContain("Alpha v1 body.");

          // Size change on AGENTS.md invalidates only AGENTS.md without re-reading unchanged files.
          yield* baseFs.writeFileString(
            agentsFile,
            "# Updated Agents Guide With Extra Rules\nAlways run typecheck.\n",
          );
          const afterAgentsSizeUpdate = yield* loader
            .load({ root, task: "Check FooService.ts" })
            .pipe(Effect.provide(layer));
          expect(readCount).toBe(4);
          expect(afterAgentsSizeUpdate).toContain("# Updated Agents Guide With Extra Rules");

          // Same-size edit with bumped mtime invalidates cached entries immediately.
          yield* baseFs.writeFileString(
            lessonsFile,
            "## 2026-11-18\n- [b2] Revised lesson on FooService.ts.\n",
          );
          mtimeBumpMs = 1_000;
          const afterMtimeUpdate = yield* loader
            .load({ root, task: "Check FooService.ts" })
            .pipe(Effect.provide(layer));
          expect(afterMtimeUpdate).toContain("[b2] Revised lesson on FooService.ts.");
          expect(afterMtimeUpdate).not.toContain("[a1]");
        }),
      ).pipe(Effect.provide(configuredRootContextLayer)),
  );

  it.effect(
    "injects compact eccode tool signatures for orchestrator Turn 1 only and stays within the 10 KiB cap",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-orch-sigs-" });
          const skillsDir = path.join(root, ".agents", "skills", "browser-preview");
          yield* fs.makeDirectory(skillsDir, { recursive: true });
          const largeAgents = Array.from(
            { length: 220 },
            (_, idx) => `Rule ${String(idx + 1).padStart(3, "0")}: Keep orchestration pure.`,
          ).join("\n");
          yield* fs.writeFileString(path.join(root, "AGENTS.md"), `${largeAgents}\n`);
          const largeLessons = Array.from(
            { length: 24 },
            (_, idx) =>
              `- [orch${String(idx + 1).padStart(2, "0")}] Orchestrator invariant ${idx + 1} for apps/server/src/mcp/delegatedRootContext.ts.`,
          ).join("\n");
          yield* fs.writeFileString(path.join(root, ".agents", "lessons.md"), `${largeLessons}\n`);
          yield* fs.writeFileString(
            path.join(skillsDir, "SKILL.md"),
            "---\nname: browser-preview\ndescription: Browser verification workflow.\n---\nStep 1.\n",
          );

          const loader = createDelegatedRootContextLoader();
          const orchestrator = yield* loader.load({
            root,
            task: "Coordinate apps/server/src/mcp/delegatedRootContext.ts",
            role: "orchestrator",
          });
          expect(orchestrator).toBeDefined();
          expect(utf8ByteLength(orchestrator!)).toBeLessThanOrEqual(
            DELEGATED_ROOT_CONTEXT_MAX_BYTES,
          );
          const expectedSignatures = buildOrchestratorToolSignaturesSection();
          expect(orchestrator).toContain(expectedSignatures);
          expect(orchestrator).not.toContain("### Native -> eccode Tool Map");
          expect(orchestrator).not.toContain("`eccode.ec_diff` (paths)");
          for (const toolName of ORCHESTRATOR_PREINJECTED_TOOL_NAMES) {
            expect(orchestrator).toContain(`- \`${toolName}(`);
          }
          expect(orchestrator).toContain("delegate_task(task:string,");
          expect(orchestrator).toContain("clientRequestId?:string");
          expect(orchestrator).toContain(
            'ec_verify(mode:"test"|"typecheck"|"lint"|"check_changed",',
          );
          const ecDiffLine = orchestrator!
            .split("\n")
            .find((line) => line.startsWith("- `ec_diff("));
          expect(ecDiffLine).toBeDefined();
          expect(ecDiffLine).toContain("baseRef?:string");
          expect(ecDiffLine).not.toContain("baseSha");

          // Compact role-scoped signatures derived from advertised schemas for all four roles + solo + narrower Inspector.
          const soloSigs = buildRoleToolSignaturesSection("orchestrator", { solo: true });
          expect(soloSigs).toContain("### eccode Tool Signatures");
          expect(soloSigs).toContain("- `ec_ws_read(");
          expect(soloSigs).toContain("- `ec_ws_replace(");
          expect(soloSigs).toContain("- `ec_verify(");
          expect(soloSigs).not.toContain("- `delegate_task(");

          for (const roleCase of [
            {
              task: "Act as the implementation sub-agent for this task.\nUpdate delegatedRootContext.ts",
              role: "coder" as const,
              mustContain: ["- `ec_ws_read(", "- `ec_ws_replace(", "- `ec_diff(", "- `ec_verify("],
              mustOmit: ["- `delegate_task(", "### Native -> eccode Tool Map"],
            },
            {
              task: "[[egresscode:leaf-inspector:v1]]\nInspect delegatedRootContext.ts",
              role: "inspector" as const,
              mustContain: ["- `ec_ws_map(", "- `ec_ws_read(", "- `ec_ws_recent("],
              mustOmit: [
                "- `delegate_task(",
                "- `ec_ws_replace(",
                "- `ec_diff(",
                "- `ec_verify(",
                "- `ec_build_hint(",
                "### Native -> eccode Tool Map",
              ],
            },
            {
              task: "Act as the review sub-agent for this task.\nReview delegatedRootContext.ts",
              role: "reviewer" as const,
              mustContain: ["- `ec_ws_read(", "- `ec_diff(", "- `ec_verify(", "- `ec_verify_diff("],
              mustOmit: [
                "- `delegate_task(",
                "- `ec_ws_replace(",
                "- `ec_scratchpad(",
                "### Native -> eccode Tool Map",
              ],
            },
            {
              task: "[[egresscode:planner:v1]]\nPlan delegatedRootContext.ts",
              role: "planner" as const,
              mustContain: [
                "- `ec_ws_map(",
                "- `ec_ws_read(",
                "- `ec_checklist(",
                "- `delegate_task(",
              ],
              mustOmit: [
                "- `ec_ws_replace(",
                "- `ec_verify(",
                "- `ec_verify_diff(",
                "### Native -> eccode Tool Map",
              ],
            },
          ]) {
            const rendered = yield* loader.load({
              root,
              task: roleCase.task,
              role: roleCase.role,
            });
            expect(rendered).toBeDefined();
            expect(utf8ByteLength(rendered!)).toBeLessThanOrEqual(DELEGATED_ROOT_CONTEXT_MAX_BYTES);
            expect(rendered).toContain("### eccode Tool Signatures");
            for (const token of roleCase.mustContain) {
              expect(rendered, `${roleCase.role} missing ${token}`).toContain(token);
            }
            for (const token of roleCase.mustOmit) {
              expect(rendered, `${roleCase.role} unexpected ${token}`).not.toContain(token);
            }
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "loads coder-scoped worktree root context when present and returns undefined for an empty worktree root",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const populatedWorktree = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-root-ctx-wt-populated-",
          });
          const emptyWorktree = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-root-ctx-wt-empty-",
          });
          const skillDir = path.join(populatedWorktree, ".agents", "skills", "verify-slice");
          yield* fs.makeDirectory(skillDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(populatedWorktree, "AGENTS.md"),
            "# Worktree Guide\nRun targeted tests before finishing.\n",
          );
          yield* fs.writeFileString(
            path.join(skillDir, "SKILL.md"),
            "---\nname: verify-slice\ndescription: Verify a coder slice.\n---\nRun ec_verify.\n",
          );
          yield* fs.writeFileString(
            path.join(populatedWorktree, ".agents", "lessons.md"),
            [
              "## 2026-11-23",
              "- [c0d31111] Coder worktree rule for ProviderTurnStartService.ts.",
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"high"} -->',
              "- [r3v22222] Reviewer-only audit rule for ProviderTurnStartService.ts.",
              '  <!-- ec_lesson: {"roles":["reviewer"],"severity":"high"} -->',
            ].join("\n"),
          );

          const loader = createDelegatedRootContextLoader();
          const populated = yield* loader.load({
            root: populatedWorktree,
            task: "Update ProviderTurnStartService.ts using verify-slice.",
            role: "coder",
          });
          expect(populated).toBeDefined();
          expect(populated).toContain(
            `<preinjected_workspace_context root="${populatedWorktree}">`,
          );
          expect(populated).toContain("# Worktree Guide");
          expect(populated).toContain("verify-slice");
          expect(populated).toContain("Coder worktree rule for ProviderTurnStartService.ts.");
          expect(populated).not.toContain(
            "Reviewer-only audit rule for ProviderTurnStartService.ts.",
          );

          const empty = yield* loader.load({
            root: emptyWorktree,
            task: "Implement feature in an empty worktree.",
            role: "coder",
          });
          expect(empty).toContain("### eccode Tool Signatures");
          expect(empty).toContain("- `ec_ws_replace(");
          expect(empty).not.toContain("### AGENTS.md");
          expect(empty).not.toContain("- `delegate_task(");

          const emptyUnroled = yield* loader.load({
            root: emptyWorktree,
            task: "Implement feature in an empty worktree.",
          });
          expect(emptyUnroled).toBeUndefined();
        }),
      ).pipe(Effect.provide(configuredRootContextLayer)),
  );

  it.effect(
    "inherits missing AGENTS.md, skills, and deduped uncommitted lessons from fallbackRoot while emitting root as the worktree path",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseRepo = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-root-ctx-fallback-base-",
          });
          const worktree = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-root-ctx-fallback-wt-",
          });
          const emptyWorktree = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-root-ctx-fallback-empty-wt-",
          });
          const emptyBase = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-root-ctx-fallback-empty-base-",
          });

          // Base repo has AGENTS.md, two skills, and committed + uncommitted lessons.
          yield* fs.writeFileString(
            path.join(baseRepo, "AGENTS.md"),
            "# Base Repo Rules\nAlways run ec_verify.\n",
          );
          yield* fs.makeDirectory(path.join(baseRepo, ".agents", "skills", "committed-skill"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(baseRepo, ".agents", "skills", "committed-skill", "SKILL.md"),
            "---\nname: committed-skill\ndescription: Base version of committed skill.\n---\nBase instructions.\n",
          );
          yield* fs.makeDirectory(path.join(baseRepo, ".agents", "skills", "untracked-skill"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(baseRepo, ".agents", "skills", "untracked-skill", "SKILL.md"),
            "---\nname: untracked-skill\ndescription: Uncommitted base skill for worktree verification.\n---\nRun untracked check.\n",
          );
          yield* fs.writeFileString(
            path.join(baseRepo, ".agents", "lessons.md"),
            [
              "## 2026-11-23",
              "- [c0000001] Base version of committed lesson.",
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"high"} -->',
              "- Shared un-id lesson text.",
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"high"} -->',
              "- [b0000002] Uncommitted base coder lesson.",
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"high"} -->',
              "- [r0000003] Uncommitted reviewer-only lesson.",
              '  <!-- ec_lesson: {"roles":["reviewer"],"severity":"high"} -->',
            ].join("\n"),
          );

          // Worktree lacks AGENTS.md and untracked-skill, overrides committed-skill and [c0000001].
          yield* fs.makeDirectory(path.join(worktree, ".agents", "skills", "committed-skill"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(worktree, ".agents", "skills", "committed-skill", "SKILL.md"),
            "---\nname: committed-skill\ndescription: Worktree override of committed skill.\n---\nWorktree instructions.\n",
          );
          yield* fs.writeFileString(
            path.join(worktree, ".agents", "lessons.md"),
            [
              "## 2026-11-23",
              "- [c0000001] Worktree override of committed lesson.",
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"high"} -->',
              "- Shared un-id lesson text.",
              '  <!-- ec_lesson: {"roles":["coder"],"severity":"high"} -->',
            ].join("\n"),
          );

          const loader = createDelegatedRootContextLoader();
          const inherited = yield* loader.load({
            root: worktree,
            fallbackRoot: baseRepo,
            task: "Apply untracked-skill and committed-skill.",
            role: "coder",
          });
          expect(inherited).toBeDefined();
          expect(
            inherited!.startsWith(`<preinjected_workspace_context root="${worktree}">\n`),
          ).toBe(true);
          expect(inherited).toContain("# Base Repo Rules");
          expect(inherited).toContain("Worktree override of committed skill.");
          expect(inherited).not.toContain("Base version of committed skill.");
          expect(inherited).toContain("untracked-skill");
          expect(inherited).toContain("Uncommitted base skill for worktree verification.");
          expect(inherited).toContain("Worktree override of committed lesson.");
          expect(inherited).not.toContain("Base version of committed lesson.");
          expect(inherited).toContain("Uncommitted base coder lesson.");
          expect(inherited).not.toContain("Uncommitted reviewer-only lesson.");
          expect(inherited!.split("Shared un-id lesson text.").length - 1).toBe(1);

          // Worktree's own AGENTS.md wins over fallbackRoot's AGENTS.md when present.
          yield* fs.writeFileString(
            path.join(worktree, "AGENTS.md"),
            "# Worktree Specific Rules\nPrefer worktree instructions.\n",
          );
          const overriddenAgents = yield* loader.load({
            root: worktree,
            fallbackRoot: baseRepo,
            task: "Implement feature.",
            role: "coder",
          });
          expect(overriddenAgents).toContain("# Worktree Specific Rules");
          expect(overriddenAgents).not.toContain("# Base Repo Rules");

          // Both roots empty still deliver role signatures for explicit roles when byte budget fits,
          // and return undefined when no role/solo lane applies or when budget is too small.
          const bothEmpty = yield* loader.load({
            root: emptyWorktree,
            fallbackRoot: emptyBase,
            task: "Implement feature.",
            role: "coder",
          });
          expect(bothEmpty).toContain("### eccode Tool Signatures");
          expect(bothEmpty).toContain("- `ec_ws_replace(");
          expect(bothEmpty).not.toContain("### AGENTS.md");

          const bothEmptyUnroled = yield* loader.load({
            root: emptyWorktree,
            fallbackRoot: emptyBase,
            task: "Implement feature.",
          });
          expect(bothEmptyUnroled).toBeUndefined();

          // Production solo shape (solo: true with no role) and all four roles deliver signatures
          // in doc-free roots and under sub-10 KiB ceilings whenever actual byte cost fits.
          for (const entry of [
            {
              label: "production-solo",
              input: { root: emptyWorktree, task: "Fix queue.", solo: true, maxBytes: 2_048 },
              mustContain: ["- `ec_ws_read(", "- `ec_ws_replace(", "- `ec_verify("],
              mustOmit: ["- `delegate_task("],
            },
            {
              label: "orchestrator-doc-free",
              input: {
                root: emptyWorktree,
                task: "Lead work.",
                role: "orchestrator",
                maxBytes: 4_096,
              },
              mustContain: ["- `delegate_task(", "- `ec_checklist("],
              mustOmit: [],
            },
            {
              label: "planner-doc-free",
              input: { root: emptyWorktree, task: "Plan work.", role: "planner", maxBytes: 4_096 },
              mustContain: ["- `ec_ws_map(", "- `ec_checklist(", "- `delegate_task("],
              mustOmit: ["- `ec_ws_replace("],
            },
            {
              label: "coder-doc-free",
              input: { root: emptyWorktree, task: "Code fix.", role: "coder", maxBytes: 2_048 },
              mustContain: ["- `ec_ws_read(", "- `ec_ws_replace(", "- `ec_verify("],
              mustOmit: ["- `delegate_task("],
            },
            {
              label: "reviewer-doc-free",
              input: {
                root: emptyWorktree,
                task: "Review diff.",
                role: "reviewer",
                maxBytes: 2_048,
              },
              mustContain: ["- `ec_diff(", "- `ec_verify(", "- `ec_verify_diff("],
              mustOmit: ["- `ec_ws_replace(", "- `delegate_task("],
            },
          ]) {
            const loaded = yield* loader.load(entry.input);
            expect(loaded, entry.label).toBeDefined();
            expect(utf8ByteLength(loaded!), entry.label).toBeLessThanOrEqual(entry.input.maxBytes);
            expect(loaded, entry.label).toContain("### eccode Tool Signatures");
            for (const token of entry.mustContain) {
              expect(loaded, `${entry.label} missing ${token}`).toContain(token);
            }
            for (const token of entry.mustOmit) {
              expect(loaded, `${entry.label} unexpected ${token}`).not.toContain(token);
            }
          }

          const soloTooTight = yield* loader.load({
            root: emptyWorktree,
            task: "Fix queue.",
            solo: true,
            maxBytes: 200,
          });
          expect(soloTooTight).toBeUndefined();
        }),
      ).pipe(Effect.provide(configuredRootContextLayer)),
  );

  it.effect("injects a single assignment and its prerequisites ahead of unrelated work", () =>
    Effect.gen(function* () {
      const teamScope = yield* teamScratchpadScope(ThreadId.make("thread:focused"));
      const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      yield* mutateTeamChecklist(teamScope, {
        action: "set",
        items: [
          ...Array.from({ length: 25 }, (_, i) => ({
            id: `old-${i}`,
            text: "Historical work ".repeat(14),
            status: "completed" as const,
          })),
          { id: "spec", text: "Agree on syntax", status: "completed" },
          {
            id: "parse",
            text: "Build parser",
            dependsOn: ["spec"],
            files: ["src/parse.ts"],
            verifyCmd: "vp test run parse.test.ts",
            acceptanceCriteria: "Accept empty strings",
          },
        ],
      });
      for (const [checklistItemId, note] of [
        ["spec", "The grammar requires a terminator."],
        ["parse", "Look for the lexer."],
        ["old-0", "Unrelated Build parser src/parse.ts " + "x".repeat(5_000)],
      ] as const) {
        yield* mutateTeamScratchpad(teamScope, {
          action: "append",
          kind: "handoff",
          checklistItemId,
          note,
        });
      }
      const ctx = yield* loadPreinjectedRootContext(createDelegatedRootContextLoader(), {
        root,
        teamScope,
        role: "coder",
        activeChecklistItemId: "parse",
        task: "Build parser",
      });
      expect(ctx?.split("Accept empty strings")).toHaveLength(2);
      expect(ctx).toContain("Agree on syntax");
      expect(ctx).toContain("The grammar requires a terminator.");
      expect(ctx).toContain("Look for the lexer.");
      expect(ctx).not.toContain("Unrelated Build parser");
      expect(ctx).not.toContain("Historical work");
      expect(utf8ByteLength(ctx!)).toBeLessThan(2_048);
      for (let i = 0; i < 6; i++) {
        yield* mutateTeamScratchpad(teamScope, {
          action: "append",
          checklistItemId: "parse",
          note: `Build parser update ${i} ${"🧪".repeat(250)}`,
        });
      }
      const crowded = yield* loadPreinjectedRootContext(createDelegatedRootContextLoader(), {
        root,
        teamScope,
        role: "coder",
        activeChecklistItemId: "parse",
        task: "Build parser",
      });
      expect(crowded).toContain("Build parser update");
      expect(crowded).toContain("The grammar requires a terminator.");
      expect(crowded).not.toContain("\uFFFD");
      const review = yield* loadPreinjectedRootContext(createDelegatedRootContextLoader(), {
        root,
        teamScope,
        role: "review",
        activeChecklistItemId: "parse",
        task: "Check parser",
      });
      expect(review).toContain("Accept empty strings");
      expect(review).not.toContain("Historical work");
      expect(review).not.toContain("The grammar requires a terminator.");
    }).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect("keeps every active reviewer checklist path at the exact byte boundary", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const teamScope = yield* teamScratchpadScope(ThreadId.make("thread:checklist-boundary"));
      const prefix = "- [in_progress] active Check the files | files=[";
      const suffix = "]; [...more item details via ec_checklist]";
      const files = Array.from(
        { length: 27 },
        (_, index) => `src/${"nested/".repeat(19)}${index}.ts`,
      );
      files.push("a");
      files[0] = "x".repeat(4_096 - utf8ByteLength(prefix + files.join(", ") + suffix)) + files[0];
      yield* mutateTeamChecklist(teamScope, {
        action: "set",
        items: [
          {
            id: "active",
            text: "Check the files",
            status: "in_progress",
            files,
            verifyCmd: "v".repeat(2_000),
          },
        ],
      });
      const context = yield* loadPreinjectedRootContext(createDelegatedRootContextLoader(), {
        root,
        teamScope,
        role: "reviewer",
        activeChecklistItemId: "active",
        task: "Check the files",
      });
      expect(context?.match(/- \[in_progress\][^\n]*/)?.[0]).toBe(
        prefix + files.join(", ") + suffix,
      );
    }).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect("keeps the active duplicate lesson in an unbound workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, ".agents"));
      yield* fs.writeFileString(
        path.join(root, ".agents", "lessons.md"),
        [
          "## 2026-11-18",
          "- [11111111] Keep the build deterministic.",
          '  <!-- ec_lesson: {"status":"retired"} -->',
          "- [22222222] Keep the build deterministic.",
          '  <!-- ec_lesson: {"status":"active"} -->',
          "",
        ].join("\n"),
      );
      const context = yield* createDelegatedRootContextLoader().load({
        root,
        role: "coder",
        task: "Keep the build deterministic.",
      });
      expect(context).toContain("[22222222] Keep the build deterministic.");
      expect(context).not.toContain("[11111111]");
    }).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect.each(["ample", "tight", "long details"] as const)(
    "renders active checklist files within the byte budget (%s)",
    (budget) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const teamScope = yield* teamScratchpadScope(ThreadId.make("thread:checklist-files"));
        const files = Array.from(
          { length: budget === "long details" ? 1 : budget === "ample" ? 10 : 30 },
          (_, index) => `src/${budget === "tight" ? "nested/".repeat(24) : ""}file-${index}.ts`,
        );
        yield* mutateTeamChecklist(teamScope, {
          action: "set",
          items: [
            {
              id: "active",
              text: "Check the files",
              status: "in_progress",
              files,
              ...(budget === "long details"
                ? { verifyCmd: "v".repeat(2_000), acceptanceCriteria: "a".repeat(4_000) }
                : {}),
            },
          ],
        });
        const context = yield* loadPreinjectedRootContext(createDelegatedRootContextLoader(), {
          root,
          teamScope,
          role: "coder",
          activeChecklistItemId: "active",
          task: "Check the files",
        });
        const owned = context?.match(/- Owned paths: ([^\n]+)/)?.[1];
        expect(owned).toContain(files[0]);
        if (budget === "tight") {
          const count = files.filter((file) => owned?.includes(file)).length;
          expect(owned).toContain(`(+${files.length - count} more)`);
        } else {
          expect(owned).toBe(files.join(", "));
        }
        const review = yield* loadPreinjectedRootContext(createDelegatedRootContextLoader(), {
          root,
          teamScope,
          role: "reviewer",
          activeChecklistItemId: "active",
          task: "Check the files",
        });
        const list = review?.match(/files=\[([^\]\n]*)\]/)?.[1];
        expect(list).toContain(files[0]);
        if (budget !== "tight") {
          expect(list).toBe(files.join(", "));
          if (budget === "long details") {
            expect(context).toContain("- Expected check:");
            expect(context).toContain("[...more item details via ec_checklist]");
            expect(context).not.toContain("vvvv...");
            expect(review).toContain("verifyCmd=");
            expect(review).toContain("[...more item details via ec_checklist]");
            expect(
              utf8ByteLength(review!.match(/- \[in_progress\][^\n]*/)?.[0] ?? ""),
            ).toBeLessThanOrEqual(4_096);
          }
        } else {
          const kept = files.filter((file) => list?.includes(file)).length;
          expect(kept).toBeGreaterThan(0);
          expect(kept).toBeLessThan(files.length);
          expect(list).toContain(`(+${files.length - kept} more)`);
          expect(utf8ByteLength(list!)).toBeLessThanOrEqual(4_096);
        }
      }).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect(
    "presents only the explicitly assigned Coder item scope first and isolates sibling in-progress items",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-coder-scope-" });
          const teamScope = yield* teamScratchpadScope(ThreadId.make("thread:coder-sibling-iso"));
          yield* mutateTeamChecklist(teamScope, {
            action: "set",
            items: [
              {
                id: "coder-a",
                text: "Implement alpha route",
                status: "in_progress",
                owner: "Coder",
                files: ["src/alpha.ts"],
                acceptanceCriteria: "Handle alpha edge case",
                verifyCmd: "vp test run src/alpha.test.ts",
              },
              {
                id: "coder-b",
                text: "Implement beta route",
                status: "in_progress",
                owner: "Coder",
                files: ["src/beta.ts"],
                acceptanceCriteria: "SECRET_SIBLING_ACCEPTANCE",
                verifyCmd: "vp test run src/beta.test.ts",
              },
            ],
          });
          yield* mutateTeamScratchpad(teamScope, {
            action: "append",
            author: "Planner",
            heading: "Beta spec",
            kind: "verified_fact",
            verified: true,
            root,
            files: ["src/beta.ts"],
            note: "Same-root secondary note.",
          });
          yield* mutateTeamScratchpad(teamScope, {
            action: "append",
            author: "Planner",
            heading: "Alpha spec",
            kind: "verified_fact",
            verified: true,
            root,
            files: ["src/alpha.ts"],
            note: "Alpha route verified fact.",
          });
          yield* mutateTeamScratchpad(teamScope, {
            action: "append",
            author: "Planner",
            heading: "Foreign root spec",
            kind: "verified_fact",
            verified: true,
            root: `${root}-other`,
            files: ["src/other.ts"],
            note: "FOREIGN_ROOT_SCRATCHPAD_NOTE",
          });

          const loader = createDelegatedRootContextLoader();
          const assignedCtx = yield* loadPreinjectedRootContext(loader, {
            root,
            teamScope,
            role: "coder",
            delegatedRole: "coder",
            activeChecklistItemId: "coder-a",
            task: "Implement src/alpha.ts edge case.",
          });
          expect(assignedCtx).toBeDefined();
          const teamBlock = assignedCtx!.match(
            /<preinjected_team_state>([\s\S]*?)<\/preinjected_team_state>/,
          )?.[1];
          expect(teamBlock).toBeDefined();
          expect(teamBlock!).toContain("Assigned checklist item (sole assigned scope):");
          expect(teamBlock!).toContain("- Item: coder-a [in_progress] Implement alpha route");
          expect(teamBlock!).toContain("- Owned paths: src/alpha.ts");
          expect(teamBlock!).toContain("- Acceptance criteria: Handle alpha edge case");
          expect(teamBlock!).toContain("- Expected check: vp test run src/alpha.test.ts");
          expect(teamBlock!.indexOf("Assigned checklist item")).toBeLessThan(
            teamBlock!.indexOf("Checklist:"),
          );
          expect(teamBlock!.indexOf("Assigned checklist item")).toBeLessThan(
            teamBlock!.indexOf("Scratchpad:"),
          );
          expect(teamBlock!.indexOf("Alpha route verified fact.")).toBeLessThan(
            teamBlock!.indexOf("Same-root secondary note."),
          );
          expect(teamBlock!).not.toContain("src/beta.ts");
          expect(teamBlock!).not.toContain("SECRET_SIBLING_ACCEPTANCE");
          expect(teamBlock!).not.toContain("vp test run src/beta.test.ts");
          expect(teamBlock!).not.toContain("FOREIGN_ROOT_SCRATCHPAD_NOTE");
          expect(teamBlock!).toContain("- [in_progress] coder-b (Coder) Implement beta route");

          // Without an explicit checklistItemId, Coder never guesses an in_progress item as assigned.
          for (const missingId of [undefined, "", "   "]) {
            const unassignedCtx = yield* loadPreinjectedRootContext(loader, {
              root,
              teamScope,
              role: "coder",
              delegatedRole: "coder",
              activeChecklistItemId: missingId,
              task: "Implement src/alpha.ts edge case.",
            });
            expect(unassignedCtx).toBeDefined();
            expect(unassignedCtx!).not.toContain("Assigned checklist item");
            expect(unassignedCtx!).not.toContain("verifyCmd=");
            expect(unassignedCtx!).not.toContain("acceptanceCriteria=");
            expect(unassignedCtx!).not.toContain("files=[");
          }

          // Bounded child context preserves Owned paths, Acceptance criteria, and Expected check together.
          const boundedScope = yield* teamScratchpadScope(ThreadId.make("thread:coder-bounded"));
          yield* mutateTeamChecklist(boundedScope, {
            action: "set",
            items: [
              {
                id: "coder-bounded",
                text: "Bounded coder item",
                status: "in_progress",
                files: Array.from(
                  { length: 24 },
                  (_, index) => `src/${"nested/".repeat(12)}file-${index}.ts`,
                ),
                acceptanceCriteria: "Keep bounded acceptance visible ".repeat(80).trim(),
                verifyCmd: "vp test run src/bounded.test.ts",
              },
            ],
          });
          const boundedCtx = yield* loadPreinjectedRootContext(loader, {
            root,
            teamScope: boundedScope,
            role: "coder",
            delegatedRole: "coder",
            activeChecklistItemId: "coder-bounded",
            task: "Update bounded coder item.",
          });
          expect(boundedCtx).toBeDefined();
          const assignedSection = boundedCtx!.split("Checklist:")[0]!;
          expect(assignedSection).toContain("- Owned paths: src/");
          expect(assignedSection).toContain(
            "- Acceptance criteria: Keep bounded acceptance visible",
          );
          expect(assignedSection).toContain("- Expected check: vp test run src/bounded.test.ts");
        }),
      ).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect(
    "gates explicit assigned scope to verified Coder/implementer roles and matching canonical or fallback workspace roots",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const worktreeRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-coder-wt-" });
          const fallbackRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-coder-main-" });
          const foreignRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-coder-foreign-" });
          const normalizedFallback = `${fallbackRoot.replaceAll("\\", "/")}/`;
          const teamScope = yield* teamScratchpadScope(
            ThreadId.make("thread:coder-role-root-gate"),
          );
          yield* mutateTeamChecklist(teamScope, {
            action: "set",
            items: [
              {
                id: "item-trusted",
                text: "Trusted fallback root task",
                status: "in_progress",
                owner: "Coder",
                root: normalizedFallback,
                files: ["src/trusted.ts"],
                acceptanceCriteria: "TRUSTED_ACCEPTANCE_CRITERIA",
                verifyCmd: "vp test run src/trusted.test.ts",
              },
              {
                id: "item-foreign",
                text: "Foreign root task",
                status: "in_progress",
                owner: "Coder",
                root: path.join(foreignRoot, "nested"),
                files: ["src/foreign.ts"],
                acceptanceCriteria: "FOREIGN_ACCEPTANCE_CRITERIA",
                verifyCmd: "vp test run src/foreign.test.ts",
              },
              {
                id: "item-sibling-prefix",
                text: "Sibling prefix root task",
                status: "in_progress",
                owner: "Coder",
                root: `${worktreeRoot}-sibling`,
                files: ["src/sibling.ts"],
                acceptanceCriteria: "SIBLING_ACCEPTANCE_CRITERIA",
                verifyCmd: "vp test run src/sibling.test.ts",
              },
            ],
          });

          const loader = createDelegatedRootContextLoader();

          // Non-Coder, non-Reviewer roles and unverified roles (omitPeerNotes: true) never receive assigned scope or active details.
          for (const nonCoder of [
            { role: "planner", delegatedRole: "planner", omitPeerNotes: false },
            { role: "inspector", delegatedRole: "inspector", omitPeerNotes: false },
            { role: "designer", delegatedRole: "designer", omitPeerNotes: false },
            { role: "researcher", delegatedRole: "researcher", omitPeerNotes: false },
            { role: "orchestrator", delegatedRole: "orchestrator", omitPeerNotes: false },
            { role: "coder", delegatedRole: "coder", omitPeerNotes: true },
          ] as const) {
            const ctx = yield* loadPreinjectedRootContext(loader, {
              root: worktreeRoot,
              fallbackRoot,
              teamScope,
              role: nonCoder.role,
              delegatedRole: nonCoder.delegatedRole,
              omitPeerNotes: nonCoder.omitPeerNotes,
              activeChecklistItemId: "item-trusted",
              task: "Check item-trusted.",
            });
            expect(ctx).toBeDefined();
            expect(ctx!).not.toContain("Assigned checklist item");
            expect(ctx!).not.toContain("- Owned paths:");
            expect(ctx!).not.toContain("TRUSTED_ACCEPTANCE_CRITERIA");
            expect(ctx!).not.toContain("vp test run src/trusted.test.ts");
            expect(ctx!).not.toContain("files=[");
            expect(ctx!).not.toContain("verifyCmd=");
            expect(ctx!).not.toContain("acceptanceCriteria=");
          }

          // Exact Coder/implementer variants accept normalized fallbackRoot items.
          for (const coderVariant of [
            { role: "coder", delegatedRole: "implementer" },
            { role: undefined, delegatedRole: "implementation" },
          ] as const) {
            const coderCtx = yield* loadPreinjectedRootContext(loader, {
              root: worktreeRoot,
              fallbackRoot,
              teamScope,
              ...(coderVariant.role === undefined ? {} : { role: coderVariant.role }),
              delegatedRole: coderVariant.delegatedRole,
              activeChecklistItemId: "item-trusted",
              task: "Implement src/trusted.ts.",
            });
            expect(coderCtx).toBeDefined();
            expect(coderCtx!).toContain("Assigned checklist item (sole assigned scope):");
            expect(coderCtx!).toContain("- Owned paths: src/trusted.ts");
            expect(coderCtx!).toContain("- Acceptance criteria: TRUSTED_ACCEPTANCE_CRITERIA");
            expect(coderCtx!).toContain("- Expected check: vp test run src/trusted.test.ts");
          }

          // Foreign-root and sibling-prefix-root items must not expose paths/commands in assigned section OR legacy Checklist line.
          for (const untrustedId of ["item-foreign", "item-sibling-prefix"] as const) {
            const foreignCtx = yield* loadPreinjectedRootContext(loader, {
              root: worktreeRoot,
              fallbackRoot,
              teamScope,
              role: "coder",
              delegatedRole: "coder",
              activeChecklistItemId: untrustedId,
              task: "Attempt foreign item.",
            });
            expect(foreignCtx).toBeDefined();
            expect(foreignCtx!).not.toContain("Assigned checklist item");
            expect(foreignCtx!).not.toContain("src/foreign.ts");
            expect(foreignCtx!).not.toContain("FOREIGN_ACCEPTANCE_CRITERIA");
            expect(foreignCtx!).not.toContain("vp test run src/foreign.test.ts");
            expect(foreignCtx!).not.toContain("src/sibling.ts");
            expect(foreignCtx!).not.toContain("SIBLING_ACCEPTANCE_CRITERIA");
            expect(foreignCtx!).not.toContain("vp test run src/sibling.test.ts");
            expect(foreignCtx!).not.toContain("files=[");
            expect(foreignCtx!).not.toContain("verifyCmd=");
            expect(foreignCtx!).not.toContain("acceptanceCriteria=");
            expect(foreignCtx!).toContain(`- [in_progress] ${untrustedId} (Coder)`);
          }
        }),
      ).pipe(Effect.scoped, Effect.provide(configuredRootContextLayer)),
  );

  it.effect(
    "omits all scratchpad entries and exposes full 40-char baseSha and verification receipts for independent reviewers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-reviewer-ctx-root-" });
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-reviewer-ctx-" }),
            ),
          );
          const fullBaseSha = "abcdef0123456789abcdef0123456789abcdef01";
          const headSha = "0123456789abcdef0123456789abcdef01234567";
          const teamThreadId = ThreadId.make("thread:reviewer-isolation-ctx");

          yield* Effect.gen(function* () {
            const teamScope = yield* teamScratchpadScope(teamThreadId);
            yield* mutateTeamChecklist(teamScope, {
              action: "set",
              items: [
                ...Array.from({ length: 12 }, (_, index) => ({
                  id: `completed-${index}`,
                  text: "Previously completed work ".repeat(18).trim(),
                  status: "completed" as const,
                  verifyCmd: "not included for unrelated items",
                })),
                {
                  id: "p5-iso",
                  text: "Enforce zero-chat reviewer isolation",
                  dependsOn: ["completed-0"],
                  owner: "Coder",
                  files: ["apps/server/src/mcp/delegatedRootContext.ts"],
                  acceptanceCriteria: "Reviewer sees spec, diff, and verification only",
                  verifyCmd: "vp test run apps/server/src/mcp/delegatedRootContext.test.ts",
                  baseSha: fullBaseSha,
                },
              ],
            });
            yield* mutateTeamScratchpad(teamScope, {
              action: "append",
              author: "Coder",
              heading: "Verified fact note",
              kind: "verified_fact",
              verified: true,
              note: "SECRET_VERIFIED_FACT_PROSE_MUST_NOT_LEAK_TO_REVIEWER",
            });
            yield* mutateTeamScratchpad(teamScope, {
              action: "append",
              author: "Coder",
              heading: "Hypothesis note",
              kind: "hypothesis",
              verified: false,
              note: "SECRET_HYPOTHESIS_PROSE_MUST_NOT_LEAK_TO_REVIEWER",
            });
            yield* recordTeamCompletionReceipt(teamScope, {
              id: "rcpt_reviewer_iso_1",
              taskId: NodeId.make("node:coder-iso-1"),
              childThreadId: ThreadId.make("thread:coder-iso-child-1"),
              checklistItemId: "p5-iso",
              ownerRole: "coder",
              baseSha: fullBaseSha,
              headSha,
              root,
              files: ["apps/server/src/mcp/delegatedRootContext.ts"],
              additions: 12,
              deletions: 4,
              status: "passed",
              checks: [
                {
                  source: "test",
                  exitCode: 0,
                  errorCount: 0,
                  warningCount: 0,
                  summary: "vp test run apps/server/src/mcp/delegatedRootContext.test.ts",
                },
              ],
              completedAt: "2026-11-24T12:00:00.000Z",
            });

            const loader = createDelegatedRootContextLoader();
            const reviewerContext = yield* loadPreinjectedRootContext(loader, {
              root,
              teamScope,
              role: "reviewer",
              delegatedRole: "review",
              activeChecklistItemId: "p5-iso",
              task: "Audit p5-iso changes independently.",
            });
            expect(reviewerContext).toBeDefined();
            expect(reviewerContext!).toContain("<preinjected_team_state>");
            expect(reviewerContext!).toContain("p5-iso");
            expect(reviewerContext!).toContain("Enforce zero-chat reviewer isolation");
            expect(reviewerContext!).toContain("apps/server/src/mcp/delegatedRootContext.ts");
            expect(reviewerContext!).toContain("Reviewer sees spec, diff, and verification only");
            expect(reviewerContext!).toContain(`baseSha=${fullBaseSha}`);
            expect(reviewerContext!).not.toContain("not included for unrelated items");
            expect(reviewerContext!.indexOf("p5-iso")).toBeLessThan(
              reviewerContext!.indexOf("completed-0"),
            );
            expect(reviewerContext!).not.toContain("completed-1");
            expect(reviewerContext!).toContain("Verification Receipts:");
            expect(reviewerContext!).toContain("test:exit=0,err=0");
            expect(reviewerContext!).not.toContain("Scratchpad:");
            expect(reviewerContext!).not.toContain(
              "SECRET_VERIFIED_FACT_PROSE_MUST_NOT_LEAK_TO_REVIEWER",
            );
            expect(reviewerContext!).not.toContain(
              "SECRET_HYPOTHESIS_PROSE_MUST_NOT_LEAK_TO_REVIEWER",
            );

            const coderContext = yield* loadPreinjectedRootContext(loader, {
              root,
              teamScope,
              role: "coder",
              delegatedRole: "coder",
              task: "Continue implementation.",
            });
            expect(coderContext).toBeDefined();
            expect(coderContext!).toContain("Scratchpad:");
            expect(coderContext!).toContain("SECRET_VERIFIED_FACT_PROSE_MUST_NOT_LEAK_TO_REVIEWER");
          }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, configLayer)));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "omits empty <preinjected_team_state> on direct loader calls when adaptive-decision read fails",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-adaptive-fail-root-" });
          yield* fs.writeFileString(
            path.join(root, "AGENTS.md"),
            "# Workspace Rules\nKeep workspace instructions intact.\n",
          );
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-adaptive-fail-" }),
            ),
          );
          let indexReadFailures = 0;
          const failingFs: FileSystem.FileSystem = {
            ...fs,
            readFileString: (filePath, encoding) => {
              if (path.basename(filePath) === "scratchpad-index.json") {
                indexReadFailures += 1;
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: filePath,
                    description: "Simulated adaptive-decision read failure",
                  }),
                );
              }
              return fs.readFileString(filePath, encoding);
            },
          };

          yield* Effect.gen(function* () {
            const teamScope = yield* teamScratchpadScope(
              ThreadId.make("thread:adaptive-decision-fail"),
            );
            const loader = createDelegatedRootContextLoader();
            const result = yield* loadPreinjectedRootContextWithSelection(loader, {
              root,
              teamScope,
              role: "coder",
              task: "Inspect workspace.",
            });
            expect(indexReadFailures).toBeGreaterThanOrEqual(1);
            expect(result.text).toBeDefined();
            expect(result.text!).toContain(`<preinjected_workspace_context root="${root}">`);
            expect(result.text!).toContain("Keep workspace instructions intact.");
            expect(result.text!).not.toContain("<preinjected_team_state");
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                configLayer,
                Layer.succeed(FileSystem.FileSystem, failingFs),
              ),
            ),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "records exact UTF-8 telemetry bytes for direct loader workspace fallback when team reads fail",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-direct-telemetry-root-" });
          yield* fs.writeFileString(
            path.join(root, "AGENTS.md"),
            "# Workspace Rules — Fallback\nKeep telemetry exact ✓.\n",
          );
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-direct-telemetry-" }),
            ),
          );
          const monitor = yield* ExecutionTelemetryMonitor.makeExecutionTelemetryMonitor();
          let checklistReadFailures = 0;
          const failingFs: FileSystem.FileSystem = {
            ...fs,
            readFileString: (filePath, encoding) => {
              if (path.basename(filePath) === "checklist.md") {
                checklistReadFailures += 1;
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: filePath,
                    description: "Simulated checklist read failure",
                  }),
                );
              }
              return fs.readFileString(filePath, encoding);
            },
          };

          yield* Effect.gen(function* () {
            const teamScope = yield* teamScratchpadScope(
              ThreadId.make("thread:direct-telemetry-fallback"),
            );
            const loader = createDelegatedRootContextLoader();
            const result = yield* loadPreinjectedRootContextWithSelection(loader, {
              root,
              teamScope,
              role: "coder",
              task: "Inspect workspace.",
            });
            expect(checklistReadFailures).toBe(1);
            expect(result.text).toBeDefined();
            expect(result.text!).toContain(`<preinjected_workspace_context root="${root}">`);
            expect(result.text!).not.toContain("<preinjected_team_state");

            const snapshot = yield* monitor.getSnapshot(teamScope.teamThreadId);
            expect(snapshot.contextInjectionBytes).toBe(Buffer.byteLength(result.text!, "utf8"));
            expect(snapshot.contextInjectionBytes).toBeGreaterThan(0);

            const skipMonitor = yield* ExecutionTelemetryMonitor.makeExecutionTelemetryMonitor();
            const skipScope = yield* teamScratchpadScope(
              ThreadId.make("thread:direct-skip-telemetry"),
            );
            const skippedFallback = yield* loadPreinjectedRootContextWithSelection(loader, {
              root,
              teamScope: skipScope,
              role: "coder",
              task: "Inspect workspace.",
              skipTelemetry: true,
            }).pipe(
              Effect.provideService(
                ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
                skipMonitor,
              ),
            );
            expect(skippedFallback.text).toBeDefined();
            expect(skippedFallback.text!).not.toContain("<preinjected_team_state");
            expect(
              (yield* skipMonitor.getSnapshot(skipScope.teamThreadId)).contextInjectionBytes,
            ).toBe(0);
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                configLayer,
                Layer.succeed(FileSystem.FileSystem, failingFs),
                Layer.succeed(ExecutionTelemetryMonitor.ExecutionTelemetryMonitor, monitor),
              ),
            ),
          );

          const normalSkipMonitor =
            yield* ExecutionTelemetryMonitor.makeExecutionTelemetryMonitor();
          yield* Effect.gen(function* () {
            const skipScope = yield* teamScratchpadScope(
              ThreadId.make("thread:direct-skip-telemetry-normal"),
            );
            yield* mutateTeamChecklist(skipScope, {
              action: "add_item",
              text: "Verify skipTelemetry normal path",
              status: "in_progress",
            });
            const loader = createDelegatedRootContextLoader();
            const normalResult = yield* loadPreinjectedRootContextWithSelection(loader, {
              root,
              teamScope: skipScope,
              role: "coder",
              task: "Inspect workspace.",
              skipTelemetry: true,
            });
            expect(normalResult.text).toContain("<preinjected_team_state>");
            expect(
              (yield* normalSkipMonitor.getSnapshot(skipScope.teamThreadId)).contextInjectionBytes,
            ).toBe(0);
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                configLayer,
                Layer.succeed(
                  ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
                  normalSkipMonitor,
                ),
              ),
            ),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rekey replay leaves failed publication alone and finishes cleanup only after a proven transfer",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-rekey-lesson-seed-" }),
            ),
          );
          const plannedThreadId = "thread-rekey-planned";
          const plannedRunId = "run-rekey-planned";
          const committedThreadId = "thread-rekey-committed";
          const committedRunId = "run-rekey-committed";
          const lessons = {
            canonicalRoot: "/repo/rekey-test",
            signature: "seedhash:overlayhash",
            role: "coder" as const,
            lessonCount: 2,
            truncated: false,
            block: [
              "### Lessons (.agents/lessons.md, showing 2 top-ranked of 2 total)",
              "- [deadbeef] Validate paths before disk writes.",
              "- [cafebabe] Preserve planned seed until committed rename succeeds.",
            ].join("\n"),
          };

          let failNextRename = false;
          let failSourceCleanup = false;
          const faultInjectingFs: FileSystem.FileSystem = {
            ...fs,
            remove: (path, options) =>
              failSourceCleanup && path.endsWith(".json")
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "remove",
                      pathOrDescriptor: path,
                      description: "Simulated source cleanup failure after rekey",
                    }),
                  )
                : fs.remove(path, options),
            rename: (fromPath, toPath) =>
              failNextRename
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: toPath,
                      description: "Simulated destination rename failure during rekey",
                    }),
                  )
                : fs.rename(fromPath, toPath),
          };

          const baseEnv = Layer.mergeAll(NodeServices.layer, configLayer);
          const failingEnv = Layer.mergeAll(
            NodeServices.layer,
            configLayer,
            Layer.succeed(FileSystem.FileSystem, faultInjectingFs),
          );

          const handle = yield* persistPendingPreinjectedLessonSeedHandle(
            plannedThreadId,
            plannedRunId,
            lessons,
          ).pipe(Effect.provide(baseEnv));
          expect(handle).toBeDefined();

          failNextRename = true;
          const failedRekey = yield* rekeyPendingPreinjectedLessonSeed({
            mode: "fresh",
            fromThreadId: plannedThreadId,
            fromRunId: plannedRunId,
            toThreadId: committedThreadId,
            toRunId: committedRunId,
            lessons,
          }).pipe(Effect.provide(failingEnv));
          expect(failedRekey).toBe(false);

          // Simulate cold restart after failed destination write.
          yield* takePendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
            Effect.provide(baseEnv),
          );
          yield* takePendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
            Effect.provide(baseEnv),
          );
          expect(
            yield* readPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(lessons);
          expect(
            yield* readPendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBeUndefined();

          // The accepted prompt, not the planned sidecar, is the startup fallback here.
          failNextRename = false;
          failSourceCleanup = true;
          const replayedRekey = yield* rekeyPendingPreinjectedLessonSeed({
            mode: "replay",
            fromThreadId: plannedThreadId,
            fromRunId: plannedRunId,
            toThreadId: committedThreadId,
            toRunId: committedRunId,
          }).pipe(Effect.provide(failingEnv));
          expect(replayedRekey).toBe(false);
          expect(
            yield* readPendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBeUndefined();
          expect(
            yield* readPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(lessons);

          expect(
            yield* rekeyPendingPreinjectedLessonSeed({
              mode: "fresh",
              fromThreadId: plannedThreadId,
              fromRunId: plannedRunId,
              toThreadId: committedThreadId,
              toRunId: committedRunId,
              lessons,
              expectedFrom: handle,
            }).pipe(Effect.provide(failingEnv)),
          ).toBe(true);

          // Both copies survive a failed source cleanup, including across a cold start.
          yield* takePendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
            Effect.provide(baseEnv),
          );
          yield* takePendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
            Effect.provide(baseEnv),
          );
          expect(
            yield* readPendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(lessons);
          expect(
            yield* readPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(lessons);

          const unreadableDestination = Layer.merge(
            baseEnv,
            Layer.succeed(FileSystem.FileSystem, {
              ...fs,
              readFileString: (file) =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: file,
                    description: "Simulated unreadable committed sidecar",
                  }),
                ),
            }),
          );
          expect(
            yield* rekeyPendingPreinjectedLessonSeed({
              mode: "replay",
              fromThreadId: plannedThreadId,
              fromRunId: plannedRunId,
              toThreadId: committedThreadId,
              toRunId: committedRunId,
            }).pipe(Effect.provide(unreadableDestination)),
          ).toBe(false);
          expect(
            yield* readPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(lessons);

          // Replay can finish cleanup for the generation already committed.
          const secondReplay = yield* rekeyPendingPreinjectedLessonSeed({
            mode: "replay",
            fromThreadId: plannedThreadId,
            fromRunId: plannedRunId,
            toThreadId: committedThreadId,
            toRunId: committedRunId,
          }).pipe(Effect.provide(baseEnv));
          expect(secondReplay).toBe(true);
          expect(
            yield* readPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBeUndefined();
          yield* takePendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
            Effect.provide(baseEnv),
          );
          expect(
            yield* readPendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(lessons);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "returns false without updating memory or deleting planned sidecar when durable storage is unavailable",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-no-storage-lesson-seed-" }),
            ),
          );
          const baseEnv = Layer.mergeAll(NodeServices.layer, configLayer);
          const plannedThreadId = "thread-no-storage-planned";
          const plannedRunId = "run-no-storage-planned";
          const committedThreadId = "thread-no-storage-committed";
          const committedRunId = "run-no-storage-committed";
          const directThreadId = "thread-no-storage-direct";
          const directRunId = "run-no-storage-direct";
          const lessons = {
            canonicalRoot: "/repo/no-storage-test",
            signature: "seedhash:nostorage",
            role: "coder" as const,
            lessonCount: 1,
            truncated: false,
            block: [
              "### Lessons (.agents/lessons.md, showing 1 top-ranked of 1 total)",
              "- [deadbeef] Require durable confirmation before removing source seeds.",
            ].join("\n"),
          };

          expect(
            yield* persistPendingPreinjectedLessonSeed(directThreadId, directRunId, lessons),
          ).toBe(false);
          expect(
            yield* peekPendingPreinjectedLessonSeed(directThreadId, directRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBeUndefined();

          expect(
            yield* persistPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId, lessons).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBe(true);

          const failedRekeyWithoutStorage = yield* rekeyPendingPreinjectedLessonSeed({
            mode: "fresh",
            fromThreadId: plannedThreadId,
            fromRunId: plannedRunId,
            toThreadId: committedThreadId,
            toRunId: committedRunId,
            lessons,
          });
          expect(failedRekeyWithoutStorage).toBe(false);
          expect(
            yield* peekPendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBeUndefined();

          // Clear memory and confirm the planned sidecar is still intact on disk.
          yield* takePendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
            Effect.provide(baseEnv),
          );
          expect(
            yield* readPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(lessons);

          // Restoring storage does not make the planned sidecar evidence of acceptance.
          expect(
            yield* rekeyPendingPreinjectedLessonSeed({
              mode: "replay",
              fromThreadId: plannedThreadId,
              fromRunId: plannedRunId,
              toThreadId: committedThreadId,
              toRunId: committedRunId,
            }).pipe(Effect.provide(baseEnv)),
          ).toBe(false);

          yield* takePendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
            Effect.provide(baseEnv),
          );
          yield* takePendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
            Effect.provide(baseEnv),
          );
          expect(
            yield* readPendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBeUndefined();
          expect(
            yield* readPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(lessons);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves a newer sidecar on disk when an older consumer consumes a prior seed for the same key",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-stale-consume-seed-" }),
            ),
          );
          const baseEnv = Layer.mergeAll(NodeServices.layer, configLayer);
          const threadId = "thread-stale-consume";
          const runId = "run-stale-consume";
          const seedA = {
            canonicalRoot: "/repo/stale-consume-test",
            signature: "seed-a",
            role: "coder" as const,
            lessonCount: 1,
            truncated: false,
            block: [
              "### Lessons (.agents/lessons.md, showing 1 top-ranked of 1 total)",
              "- [aaaaaaaa] Initial lesson seed A.",
            ].join("\n"),
          };
          const seedB = {
            canonicalRoot: "/repo/stale-consume-test",
            signature: "seed-b",
            role: "coder" as const,
            lessonCount: 1,
            truncated: false,
            block: [
              "### Lessons (.agents/lessons.md, showing 1 top-ranked of 1 total)",
              "- [bbbbbbbb] Newer lesson seed B.",
            ].join("\n"),
          };

          expect(
            yield* persistPendingPreinjectedLessonSeed(threadId, runId, seedA).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBe(true);
          const consumerARef = yield* readPendingPreinjectedLessonSeed(threadId, runId).pipe(
            Effect.provide(baseEnv),
          );
          expect(consumerARef).toEqual(seedA);

          expect(
            yield* persistPendingPreinjectedLessonSeed(threadId, runId, seedB).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBe(true);

          yield* consumePersistedPendingPreinjectedLessonSeed(threadId, runId, consumerARef!).pipe(
            Effect.provide(baseEnv),
          );
          expect(
            yield* peekPendingPreinjectedLessonSeed(threadId, runId).pipe(Effect.provide(baseEnv)),
          ).toEqual(seedB);

          // Simulate cold restart and confirm newer seed B is still on disk.
          const currentBRef = yield* takePendingPreinjectedLessonSeed(threadId, runId).pipe(
            Effect.provide(baseEnv),
          );
          expect(currentBRef).toEqual(seedB);
          const restoredB = yield* readPendingPreinjectedLessonSeed(threadId, runId).pipe(
            Effect.provide(baseEnv),
          );
          expect(restoredB).toEqual(seedB);

          // Consuming the matching newer generation deletes B from disk cleanly.
          yield* consumePersistedPendingPreinjectedLessonSeed(threadId, runId, restoredB!).pipe(
            Effect.provide(baseEnv),
          );
          expect(
            yield* readPendingPreinjectedLessonSeed(threadId, runId).pipe(Effect.provide(baseEnv)),
          ).toBeUndefined();
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rekey with an explicit prior seed never deletes a newer planned seed overwritten before rekey",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-rekey-overwrite-seed-" }),
            ),
          );
          const baseEnv = Layer.mergeAll(NodeServices.layer, configLayer);
          const seedA = {
            canonicalRoot: "/repo/rekey-overwrite-test",
            signature: "seed-a",
            role: "coder" as const,
            lessonCount: 1,
            truncated: false,
            block: [
              "### Lessons (.agents/lessons.md, showing 1 top-ranked of 1 total)",
              "- [aaaaaaaa] Initial lesson seed A.",
            ].join("\n"),
          };
          const seedB = {
            canonicalRoot: "/repo/rekey-overwrite-test",
            signature: "seed-b",
            role: "coder" as const,
            lessonCount: 1,
            truncated: false,
            block: [
              "### Lessons (.agents/lessons.md, showing 1 top-ranked of 1 total)",
              "- [bbbbbbbb] Replacement lesson seed B.",
            ].join("\n"),
          };

          // Sub-case A: persist A -> overwrite with B -> rekey with explicit A.
          const plannedThreadId = "thread-rekey-overwrite-planned";
          const plannedRunId = "run-rekey-overwrite-planned";
          const committedThreadId = "thread-rekey-overwrite-committed";
          const committedRunId = "run-rekey-overwrite-committed";

          expect(
            yield* persistPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId, seedA).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBe(true);
          expect(
            yield* persistPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId, seedB).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBe(true);

          expect(
            yield* rekeyPendingPreinjectedLessonSeed({
              mode: "fresh",
              fromThreadId: plannedThreadId,
              fromRunId: plannedRunId,
              toThreadId: committedThreadId,
              toRunId: committedRunId,
              lessons: seedA,
            }).pipe(Effect.provide(baseEnv)),
          ).toBe(true);

          const replacementHandle = yield* readPendingPreinjectedLessonSeed(
            plannedThreadId,
            plannedRunId,
          ).pipe(Effect.provide(baseEnv));
          expect(
            yield* rekeyPendingPreinjectedLessonSeed({
              mode: "fresh",
              fromThreadId: plannedThreadId,
              fromRunId: plannedRunId,
              toThreadId: committedThreadId,
              toRunId: committedRunId,
              lessons: seedB,
              expectedFrom: replacementHandle,
            }).pipe(Effect.provide(baseEnv)),
          ).toBe(false);
          expect(
            yield* rekeyPendingPreinjectedLessonSeed({
              mode: "replay",
              fromThreadId: plannedThreadId,
              fromRunId: plannedRunId,
              toThreadId: committedThreadId,
              toRunId: committedRunId,
            }).pipe(Effect.provide(baseEnv)),
          ).toBe(true);

          yield* takePendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
            Effect.provide(baseEnv),
          );
          yield* takePendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
            Effect.provide(baseEnv),
          );
          expect(
            yield* readPendingPreinjectedLessonSeed(plannedThreadId, plannedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(seedB);
          expect(
            yield* readPendingPreinjectedLessonSeed(committedThreadId, committedRunId).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(seedA);

          // Sub-case B: handle-bound identical-content overwrite preserves newer disk generation.
          const plannedThread2 = "thread-rekey-handle-planned";
          const plannedRun2 = "run-rekey-handle-planned";
          const committedThread2 = "thread-rekey-handle-committed";
          const committedRun2 = "run-rekey-handle-committed";
          const handleA1 = yield* persistPendingPreinjectedLessonSeedHandle(
            plannedThread2,
            plannedRun2,
            seedA,
          ).pipe(Effect.provide(baseEnv));
          expect(handleA1).toBeDefined();
          expect(
            yield* persistPendingPreinjectedLessonSeed(plannedThread2, plannedRun2, seedA).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBe(true);

          expect(
            yield* rekeyPendingPreinjectedLessonSeed({
              mode: "fresh",
              fromThreadId: plannedThread2,
              fromRunId: plannedRun2,
              toThreadId: committedThread2,
              toRunId: committedRun2,
              lessons: seedA,
              expectedFrom: handleA1,
            }).pipe(Effect.provide(baseEnv)),
          ).toBe(true);

          expect(
            yield* rekeyPendingPreinjectedLessonSeed({
              mode: "replay",
              fromThreadId: plannedThread2,
              fromRunId: plannedRun2,
              toThreadId: committedThread2,
              toRunId: committedRun2,
            }).pipe(Effect.provide(baseEnv)),
          ).toBe(true);
          yield* takePendingPreinjectedLessonSeed(plannedThread2, plannedRun2).pipe(
            Effect.provide(baseEnv),
          );
          yield* takePendingPreinjectedLessonSeed(committedThread2, committedRun2).pipe(
            Effect.provide(baseEnv),
          );
          expect(
            yield* readPendingPreinjectedLessonSeed(plannedThread2, plannedRun2).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(seedA);
          expect(
            yield* readPendingPreinjectedLessonSeed(committedThread2, committedRun2).pipe(
              Effect.provide(baseEnv),
            ),
          ).toEqual(seedA);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([false, true])(
    "rekey replay after consumption preserves replacement (identical=%s)",
    (identical) =>
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-replay-consumed-" }),
          );
          const provide = Effect.provide(Layer.succeedContext(config));
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = path.join(
            Context.get(config, ServerConfig.ServerConfig).stateDir,
            "preinjected-lesson-seeds",
          );
          const keys = {
            fromThreadId: "planned",
            fromRunId: "run",
            toThreadId: "committed",
            toRunId: "run",
          };
          const seed = {
            canonicalRoot: "/repo",
            signature: "a",
            role: "coder" as const,
            lessonCount: 1,
            truncated: false,
            block: "Lesson A",
          };
          const handle = yield* persistPendingPreinjectedLessonSeedHandle(
            "planned",
            "run",
            seed,
          ).pipe(provide);
          expect(handle).toBeDefined();
          expect(
            yield* rekeyPendingPreinjectedLessonSeed({
              mode: "fresh",
              ...keys,
              lessons: seed,
              expectedFrom: handle,
            }).pipe(provide),
          ).toBe(true);
          const replacement = { ...seed, block: identical ? seed.block : "Lesson B" };
          expect(
            yield* persistPendingPreinjectedLessonSeed("planned", "run", replacement).pipe(provide),
          ).toBe(true);
          yield* takePendingPreinjectedLessonSeed("committed", "run").pipe(provide);
          const delivered = yield* readPendingPreinjectedLessonSeed("committed", "run").pipe(
            provide,
          );
          expect(delivered).toEqual(seed);
          yield* consumePersistedPendingPreinjectedLessonSeed("committed", "run", delivered!).pipe(
            provide,
          );
          yield* takePendingPreinjectedLessonSeed("planned", "run").pipe(provide);
          const [filename] = yield* fs.readDirectory(directory);
          const source = path.join(directory, filename!);
          const original = yield* fs.readFileString(source);
          expect
            .soft(
              yield* rekeyPendingPreinjectedLessonSeed({ ...keys, mode: "replay" }).pipe(provide),
            )
            .toBe(false);
          yield* takePendingPreinjectedLessonSeed("committed", "run").pipe(provide);
          yield* takePendingPreinjectedLessonSeed("planned", "run").pipe(provide);
          expect
            .soft(yield* readPendingPreinjectedLessonSeed("committed", "run").pipe(provide))
            .toBeUndefined();
          expect(yield* fs.readFileString(source).pipe(Effect.option)).toEqual(
            Option.some(original),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([false, true])("preserves identical legacy lesson bytes (foreign=%s)", (foreign) =>
    Effect.scoped(
      Effect.gen(function* () {
        const configA = yield* Layer.build(
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-legacy-a-" }),
        );
        const configB = foreign
          ? yield* Layer.build(ServerConfig.layerTest(process.cwd(), { prefix: "ec-legacy-b-" }))
          : configA;
        const provideA = Effect.provide(Layer.succeedContext(configA));
        const provideB = Effect.provide(Layer.succeedContext(configB));
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const threadId = "legacy";
        const runId = "run";
        const seed = {
          canonicalRoot: "/repo",
          signature: "a",
          role: "coder" as const,
          lessonCount: 1,
          truncated: false,
          block: "Lesson A",
        };
        const legacy = JSON.stringify({ threadId, runId, ...seed });
        const hash = yield* Digest.Digest.use((digest) =>
          digest.digestHex(
            Digest.sha256,
            new TextEncoder().encode(JSON.stringify([threadId, runId])),
          ),
        ).pipe(Effect.provide(Digest.layerWebCrypto));
        const filename = `${hash}.json`;
        const directoryA = path.join(
          Context.get(configA, ServerConfig.ServerConfig).stateDir,
          "preinjected-lesson-seeds",
        );
        const directoryB = path.join(
          Context.get(configB, ServerConfig.ServerConfig).stateDir,
          "preinjected-lesson-seeds",
        );
        const durableHandle = yield* persistPendingPreinjectedLessonSeedHandle(
          threadId,
          runId,
          seed,
        ).pipe(provideA);
        expect(durableHandle).toBeDefined();
        yield* takePendingPreinjectedLessonSeed(threadId, runId).pipe(provideA);
        yield* fs.writeFileString(path.join(directoryA, filename), legacy);
        const read = readPendingPreinjectedLessonSeed(threadId, runId);
        const oldHandle = yield* read.pipe(provideA);
        yield* fs.makeDirectory(directoryB, { recursive: true });
        const replacement = path.join(directoryB, filename);
        yield* fs.remove(replacement, { force: true });
        yield* fs.writeFileString(replacement, legacy);
        expect(oldHandle).toBeUndefined();
        yield* consumePersistedPendingPreinjectedLessonSeed(threadId, runId, durableHandle!).pipe(
          provideB,
        );
        yield* consumePersistedPendingPreinjectedLessonSeed(threadId, runId, { ...seed }).pipe(
          provideB,
        );
        yield* takePendingPreinjectedLessonSeed(threadId, runId).pipe(provideB);
        expect(yield* fs.readFileString(replacement).pipe(Effect.option)).toEqual(
          Option.some(legacy),
        );
        expect(yield* read.pipe(provideB)).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("isolates pending lesson seed reads and mutations across state directories", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const envA = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(process.cwd(), { prefix: "ec-seed-scope-a-" })),
        );
        const envB = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(process.cwd(), { prefix: "ec-seed-scope-b-" })),
        );
        const threadId = "thread-seed-scope";
        const runId = "run-seed-scope";
        const seedA = {
          canonicalRoot: "/repo/same-root",
          signature: "seed-a",
          role: "coder" as const,
          lessonCount: 1,
          truncated: false,
          block: "Lesson A",
        };
        const seedB = { ...seedA, signature: "seed-b", block: "Lesson B" };
        const handleA = yield* persistPendingPreinjectedLessonSeedHandle(
          threadId,
          runId,
          seedA,
        ).pipe(Effect.provide(envA));
        expect(handleA).toBeDefined();
        const read = readPendingPreinjectedLessonSeed(threadId, runId);
        expect.soft(yield* read.pipe(Effect.provide(envB))).toBeUndefined();
        expect(
          yield* persistPendingPreinjectedLessonSeed(threadId, runId, seedB).pipe(
            Effect.provide(envB),
          ),
        ).toBe(true);
        expect.soft(yield* read.pipe(Effect.provide(envA))).toEqual(seedA);
        yield* consumePersistedPendingPreinjectedLessonSeed(threadId, runId, handleA!).pipe(
          Effect.provide(envB),
        );
        expect(yield* read.pipe(Effect.provide(envB))).toEqual(seedB);
        const handleB = yield* read.pipe(Effect.provide(envB));
        yield* consumePersistedPendingPreinjectedLessonSeed(threadId, runId, handleB!).pipe(
          Effect.provide(envB),
        );
        expect(yield* read.pipe(Effect.provide(envB))).toBeUndefined();
        expect(yield* read.pipe(Effect.provide(envA))).toBe(handleA);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not let a memory-only consumer delete a later durable persist of the same object reference",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-fallback-repersist-" }),
            ),
          );
          const baseEnv = Layer.mergeAll(NodeServices.layer, configLayer);
          const threadId = "thread-fallback-repersist";
          const runId = "run-fallback-repersist";
          const seedA = {
            canonicalRoot: "/repo/fallback-repersist-test",
            signature: "seed-a",
            role: "coder" as const,
            lessonCount: 1,
            truncated: false,
            block: [
              "### Lessons (.agents/lessons.md, showing 1 top-ranked of 1 total)",
              "- [aaaaaaaa] Memory-only lesson seed A.",
            ].join("\n"),
          };
          const seedB = {
            canonicalRoot: "/repo/fallback-repersist-test",
            signature: "seed-b",
            role: "coder" as const,
            lessonCount: 1,
            truncated: false,
            block: [
              "### Lessons (.agents/lessons.md, showing 1 top-ranked of 1 total)",
              "- [bbbbbbbb] Intermediate lesson seed B.",
            ].join("\n"),
          };

          yield* rememberPendingPreinjectedLessonSeed(threadId, runId, seedA).pipe(
            Effect.provide(baseEnv),
          );
          const staleConsumerRef = yield* peekPendingPreinjectedLessonSeed(threadId, runId).pipe(
            Effect.provide(baseEnv),
          );
          expect(staleConsumerRef).toBe(seedA);

          yield* rememberPendingPreinjectedLessonSeed(threadId, runId, seedB).pipe(
            Effect.provide(baseEnv),
          );
          expect(
            yield* persistPendingPreinjectedLessonSeed(threadId, runId, seedA).pipe(
              Effect.provide(baseEnv),
            ),
          ).toBe(true);

          yield* consumePersistedPendingPreinjectedLessonSeed(
            threadId,
            runId,
            staleConsumerRef!,
          ).pipe(Effect.provide(baseEnv));

          const activeMemorySeed = yield* peekPendingPreinjectedLessonSeed(threadId, runId).pipe(
            Effect.provide(baseEnv),
          );
          expect(activeMemorySeed).toEqual(seedA);
          expect(activeMemorySeed).not.toBe(staleConsumerRef);

          yield* takePendingPreinjectedLessonSeed(threadId, runId).pipe(Effect.provide(baseEnv));
          expect(
            yield* readPendingPreinjectedLessonSeed(threadId, runId).pipe(Effect.provide(baseEnv)),
          ).toEqual(seedA);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "solo mode suppresses prompt role inference and Team extras, reuses parsed docs across cold sessions, refreshes on mtime/overlay changes, and honors tighter maxBytes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-solo-root-cache-" }),
            ),
          );
          const root = yield* baseFs.makeTempDirectoryScoped({ prefix: "ec-solo-root-ws-" });
          const fallbackRoot = yield* baseFs.makeTempDirectoryScoped({
            prefix: "ec-solo-fallback-ws-",
          });
          const projectId = ProjectId.make("project-solo-cache-loader");
          const binding = { root, projectId };

          yield* baseFs.makeDirectory(path.join(root, ".agents", "skills", "auth-check"), {
            recursive: true,
          });
          yield* baseFs.makeDirectory(path.join(root, ".agents", "skills", "sql-check"), {
            recursive: true,
          });
          yield* baseFs.writeFileString(
            path.join(root, "AGENTS.md"),
            [
              "# Workspace Rules",
              "Always run scoped tests before handoff.",
              "Keep auth token validation strict.",
            ].join("\n"),
          );
          yield* baseFs.writeFileString(
            path.join(root, ".agents", "skills", "auth-check", "SKILL.md"),
            [
              "---",
              "name: auth-check",
              "description: Validate session tokens and auth headers.",
              "---",
              "Check auth middleware token parsing in apps/server/src/auth.ts.",
            ].join("\n"),
          );
          yield* baseFs.writeFileString(
            path.join(root, ".agents", "skills", "sql-check", "SKILL.md"),
            [
              "---",
              "name: sql-check",
              "description: Inspect SQLite query bindings and indexes.",
              "---",
              "Check parameterized queries in apps/server/src/persistence/Sqlite.ts.",
            ].join("\n"),
          );
          yield* baseFs.writeFileString(
            path.join(root, ".agents", "lessons.md"),
            [
              "## 2026-04-01",
              "- [aaaa1111] Reviewer-only audit check for auth diffs.",
              '  <!-- ec_lesson: {"roles":["reviewer"]} -->',
              "- [bbbb2222] Coder-only build tip for sqlite migrations.",
              '  <!-- ec_lesson: {"roles":["coder"]} -->',
              "- [cccc3333] General workspace lesson for auth middleware validation.",
              "- [dddd4444] General workspace lesson for SQLite index tuning.",
            ].join("\n"),
          );
          yield* baseFs.writeFileString(
            path.join(fallbackRoot, "AGENTS.md"),
            "# Fallback Root\nMust never leak into solo context.\n",
          );

          const readCounts = new Map<string, number>();
          const countingFs = FileSystem.makeNoop({
            ...baseFs,
            readFileString: (filePath, encoding) => {
              const key = path.resolve(filePath);
              readCounts.set(key, (readCounts.get(key) ?? 0) + 1);
              return baseFs.readFileString(filePath, encoding);
            },
          });
          const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
            list: () =>
              Effect.succeed([
                {
                  projectId,
                  workspaceRoot: root,
                } as ProjectStore.ProjectRow,
              ]),
          });
          const testLayer = Layer.mergeAll(
            NodeServices.layer,
            Layer.succeed(FileSystem.FileSystem, countingFs),
            configLayer,
            projectStoreLayer,
          );

          const loader = createDelegatedRootContextLoader();
          const roleLookingPrompt =
            "Act as the review sub-agent for this task.\n\nInspect apps/server/src/auth.ts token handling.";

          const delegatedInferred = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            lessonRootBinding: binding,
            task: roleLookingPrompt,
          }).pipe(Effect.provide(testLayer));
          expect(delegatedInferred.preinjectedLessons?.role).toBe("reviewer");

          const agentsFile = path.resolve(path.join(root, "AGENTS.md"));
          const authSkillFile = path.resolve(
            path.join(root, ".agents", "skills", "auth-check", "SKILL.md"),
          );
          const lessonsFile = path.resolve(path.join(root, ".agents", "lessons.md"));
          readCounts.clear();

          // Cold solo session with warm parsed docs: suppresses role inference & Team extras, 0 doc re-reads
          const soloResult = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            fallbackRoot,
            projectId,
            lessonRootBinding: binding,
            task: roleLookingPrompt,
            role: "orchestrator",
            delegatedRole: "reviewer",
            solo: true,
          }).pipe(Effect.provide(testLayer));

          expect(soloResult.text).toBeDefined();
          expect(soloResult.text).toContain("Always run scoped tests before handoff.");
          expect(soloResult.text).toContain(
            "General workspace lesson for auth middleware validation.",
          );
          expect(soloResult.text).not.toContain("Must never leak into solo context.");
          expect(soloResult.text).not.toContain("### Native -> eccode Tool Map");
          expect(soloResult.text).toContain("### eccode Tool Signatures");
          expect(soloResult.text).not.toContain("- `delegate_task(");
          expect(soloResult.preinjectedLessons).toBeDefined();
          expect(soloResult.preinjectedLessons?.role).toBeUndefined();
          expect(readCounts.get(agentsFile) ?? 0).toBe(0);
          expect(readCounts.get(authSkillFile) ?? 0).toBe(0);
          expect(readCounts.get(lessonsFile) ?? 0).toBe(0);

          // Cold output matches a neutral non-role workspace-only selection for the same non-role task
          const neutralTask = "Inspect apps/server/src/auth.ts token handling.";
          const neutralBase = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            lessonRootBinding: binding,
            task: neutralTask,
          }).pipe(Effect.provide(testLayer));
          const neutralSolo = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            lessonRootBinding: binding,
            task: neutralTask,
            solo: true,
          }).pipe(Effect.provide(testLayer));
          const expectedSoloSignatures = buildRoleToolSignaturesSection("solo");
          expect(neutralSolo.text).toContain(expectedSoloSignatures);
          expect(neutralSolo.text!.replace(`\n\n${expectedSoloSignatures}`, "")).toBe(
            neutralBase.text,
          );
          expect(neutralSolo.preinjectedLessons).toEqual(neutralBase.preinjectedLessons);

          // Different task reranks cached skills/lessons without re-reading unchanged docs
          const sqlSolo = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            lessonRootBinding: binding,
            task: "Use sql-check to optimize SQLite query indexes in apps/server/src/persistence/Sqlite.ts",
            solo: true,
          }).pipe(Effect.provide(testLayer));
          expect(sqlSolo.text).toContain("Skill Excerpt: sql-check");
          expect(sqlSolo.text!.indexOf("[dddd4444]")).toBeLessThan(
            sqlSolo.text!.indexOf("[cccc3333]"),
          );
          expect(sqlSolo.text).not.toBe(neutralSolo.text);
          expect(readCounts.get(agentsFile) ?? 0).toBe(0);
          expect(readCounts.get(authSkillFile) ?? 0).toBe(0);

          // Modifying AGENTS.md and overlay refreshes cached docs & lesson signature
          yield* baseFs.writeFileString(
            path.join(root, "AGENTS.md"),
            "# Workspace Rules v2\nUpdated guidance after edit.\n",
          );
          const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
          const overlayPath = yield* resolveRegisteredProjectLessonPath(
            root,
            stateDir,
            projectId,
          ).pipe(Effect.provide(testLayer));
          expect(overlayPath).toBeDefined();
          yield* baseFs.makeDirectory(path.dirname(overlayPath!), { recursive: true });
          yield* baseFs.writeFileString(
            overlayPath!,
            "## 2026-04-02\n- [eeee5555] Fresh overlay lesson for SQLite locks.\n",
          );
          const refreshedSolo = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            lessonRootBinding: binding,
            task: "Fix SQLite lock contention",
            solo: true,
          }).pipe(Effect.provide(testLayer));
          expect(refreshedSolo.text).toContain("Updated guidance after edit.");
          expect(refreshedSolo.text).toContain("Fresh overlay lesson for SQLite locks.");
          expect(refreshedSolo.preinjectedLessons?.signature).not.toBe(
            neutralSolo.preinjectedLessons?.signature,
          );
          expect(readCounts.get(agentsFile) ?? 0).toBe(1);

          // Tighter maxBytes ceiling is honored; complete top-ranked subset keeps truncated metadata,
          // while an overly tight cap omits incomplete lesson metadata or returns empty context.
          const wrapperOverhead = utf8ByteLength(
            `<preinjected_workspace_context root="${root}">\n\n</preinjected_workspace_context>`,
          );
          const tightCap = Math.max(420, wrapperOverhead + 315);
          const tightSolo = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            lessonRootBinding: binding,
            task: "Fix SQLite lock contention",
            solo: true,
            maxBytes: tightCap,
          }).pipe(Effect.provide(testLayer));
          expect(tightSolo.text).toBeDefined();
          expect(utf8ByteLength(tightSolo.text!)).toBeLessThanOrEqual(tightCap);
          expect(tightSolo.preinjectedLessons?.truncated).toBe(true);
          expect(tightSolo.text).toContain(tightSolo.preinjectedLessons!.block);

          const veryTightCap = Math.max(230, wrapperOverhead + 125);
          const veryTightSolo = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            lessonRootBinding: binding,
            task: "Fix SQLite lock contention",
            solo: true,
            maxBytes: veryTightCap,
          }).pipe(Effect.provide(testLayer));
          expect(veryTightSolo.text).toBeDefined();
          expect(utf8ByteLength(veryTightSolo.text!)).toBeLessThanOrEqual(veryTightCap);
          expect(veryTightSolo.preinjectedLessons).toBeUndefined();

          const tinySolo = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            lessonRootBinding: binding,
            task: "Fix SQLite lock contention",
            solo: true,
            maxBytes: 120,
          }).pipe(Effect.provide(testLayer));
          expect(tinySolo).toMatchObject({
            text: undefined,
            selectedSimMemory: [],
            contextPreinjectionStatus: "partial",
            inlineMaxBytes: 120,
            bytes: 0,
          });
          expect(tinySolo.preinjectedLessons).toBeUndefined();

          // Unbound solo load never authorizes via raw projectId alone
          const unboundSolo = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            projectId,
            task: "Fix SQLite lock contention",
            solo: true,
          }).pipe(Effect.provide(testLayer));
          expect(unboundSolo.text).toContain("Updated guidance after edit.");
          expect(unboundSolo.text).not.toContain("Fresh overlay lesson for SQLite locks.");
          expect(unboundSolo.preinjectedLessons).toBeUndefined();
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("delegatedRootContext heading-aware slicing, inlineMaxBytes, status, and interrupts", () => {
  const hasUnpairedSurrogate = (value: string): boolean => {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
        } else {
          return true;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
  };

  it("handles middle omission, TOC header and footer modes, no headings, multibyte UTF-8, and very small caps", () => {
    const markdownWithMiddleOmission = [
      "# Guide",
      "## Commands",
      "Run `vp test run`.",
      "## Background Narrative",
      ...Array.from({ length: 40 }, (_, i) => `Story line ${i + 1} with multibyte 🚀 and αβγ.`),
      "## Safety Rules",
      "Never touch live user state.",
    ].join("\n");

    const footerSliced = sliceMarkdownByHeadings(markdownWithMiddleOmission, 420, {
      label: "GUIDE.md",
      sourcePath: "GUIDE.md",
    });
    expect(footerSliced.truncated).toBe(true);
    expect(utf8ByteLength(footerSliced.text)).toBeLessThanOrEqual(420);
    expect(footerSliced.text).toContain("## Commands\nRun `vp test run`.");
    expect(footerSliced.text).toContain("## Safety Rules\nNever touch live user state.");
    expect(footerSliced.text).not.toContain("Story line 1");
    expect(footerSliced.text).toContain(
      "#### Omitted GUIDE.md sections\n- ## Background Narrative (L4-44)",
    );
    expect(footerSliced.omittedSections).toEqual([
      { title: "## Background Narrative", startLine: 4, endLine: 44 },
    ]);
    expect(footerSliced.text).not.toContain("\uFFFD");
    expect(hasUnpairedSurrogate(footerSliced.text)).toBe(false);

    const headerSliced = sliceMarkdownByHeadings(markdownWithMiddleOmission, 420, {
      label: "GUIDE.md",
      sourcePath: "GUIDE.md",
      tocPosition: "header",
    });
    expect(headerSliced.truncated).toBe(true);
    expect(utf8ByteLength(headerSliced.text)).toBeLessThanOrEqual(420);
    expect(headerSliced.text.indexOf("#### Omitted GUIDE.md sections")).toBeLessThan(
      headerSliced.text.indexOf("## Commands"),
    );
    expect(headerSliced.text).toContain("- ## Background Narrative (L4-44)");

    // Tier-2-only oversized markdown retains leading lines plus exact remaining line range.
    const tierTwoOnly = [
      "## Notes",
      ...Array.from({ length: 30 }, (_, i) => `Detail ${i + 1}: 漢字と絵文字🎯`),
    ].join("\n");
    const tierTwoSliced = sliceMarkdownByHeadings(tierTwoOnly, 400, {
      label: "NOTES.md",
      sourcePath: "NOTES.md",
    });
    expect(tierTwoSliced.truncated).toBe(true);
    expect(utf8ByteLength(tierTwoSliced.text)).toBeLessThanOrEqual(400);
    expect(tierTwoSliced.text).toContain("## Notes\nDetail 1:");
    expect(tierTwoSliced.text).toContain("#### Omitted NOTES.md sections");
    expect(tierTwoSliced.text).not.toContain("\uFFFD");
    expect(hasUnpairedSurrogate(tierTwoSliced.text)).toBe(false);

    // No-headings multibyte text falls back safely without splitting UTF-8 or surrogates.
    const plainMultibyte = Array.from(
      { length: 25 },
      (_, i) => `Line ${i + 1}: 日本語テキスト🚀🎉αβγ`,
    ).join("\n");
    const plainSliced = sliceMarkdownByHeadings(plainMultibyte, 200);
    expect(plainSliced.truncated).toBe(true);
    expect(utf8ByteLength(plainSliced.text)).toBeLessThanOrEqual(200);
    expect(plainSliced.omittedSections).toEqual([]);
    expect(plainSliced.text).not.toContain("\uFFFD");
    expect(hasUnpairedSurrogate(plainSliced.text)).toBe(false);

    // Very small caps never overflow maxBytes or corrupt UTF-8.
    for (const cap of [0, 1, 2, 3, 16, 40, 64, 100]) {
      for (const sample of [markdownWithMiddleOmission, plainMultibyte, "🚀".repeat(40)]) {
        const res = sliceMarkdownByHeadings(sample, cap);
        expect(utf8ByteLength(res.text)).toBeLessThanOrEqual(cap);
        expect(res.text).not.toContain("\uFFFD");
        expect(hasUnpairedSurrogate(res.text)).toBe(false);
      }
    }
  });

  it.effect(
    "slices SKILL.md excerpts by heading with true 1-based file line ranges and UTF-8-safe descriptions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-skill-toc-" });
          const skillDir = path.join(root, ".agents", "skills", "browser-preview");
          yield* fs.makeDirectory(skillDir, { recursive: true });
          const longMultibyteDesc = `Automate browser preview verification ${"🚀検証".repeat(60)}`;
          const skillContent = [
            "---",
            "name: browser-preview",
            `description: ${longMultibyteDesc}`,
            "---",
            "",
            "# Browser Preview",
            "## Setup",
            "Start isolated browser preview.",
            "## Long Background Story",
            ...Array.from({ length: 80 }, (_, i) => `Background prose line ${i + 1} with 日本語.`),
            "## Verification",
            "Inspect console errors and network responses.",
            "",
          ].join("\n");
          yield* fs.writeFileString(path.join(skillDir, "SKILL.md"), skillContent);

          const loader = createDelegatedRootContextLoader();
          const selection = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            task: "Run browser-preview verification",
          });
          expect(selection.contextPreinjectionStatus).toBe("partial");
          expect(selection.text).toBeDefined();
          expect(selection.text).toContain(
            "#### Skill Excerpt: browser-preview (.agents/skills/browser-preview/SKILL.md)",
          );
          expect(selection.text).toContain("## Setup\nStart isolated browser preview.");
          expect(selection.text).toContain(
            "## Verification\nInspect console errors and network responses.",
          );
          // Lines 1-4 frontmatter, 5 blank, 6 H1, 7-8 Setup, 9-89 Long Background Story.
          expect(selection.text).toContain("#### Omitted SKILL.md sections");
          expect(selection.text).toContain("- ## Long Background Story (L9-89)");
          expect(selection.text).not.toContain("Background prose line 1");
          expect(selection.text).not.toContain("\uFFFD");
          expect(hasUnpairedSurrogate(selection.text!)).toBe(false);

          const indexLine = selection
            .text!.split("\n")
            .find((line) =>
              line.startsWith("- browser-preview (.agents/skills/browser-preview/SKILL.md): "),
            );
          expect(indexLine).toBeDefined();
          const renderedDesc = indexLine!.slice(
            "- browser-preview (.agents/skills/browser-preview/SKILL.md): ".length,
          );
          expect(utf8ByteLength(renderedDesc)).toBeLessThanOrEqual(
            DELEGATED_ROOT_SKILL_DESCRIPTION_MAX_BYTES,
          );
          expect(renderedDesc.endsWith("...")).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "distinguishes complete, partial, missing, and failed status, enforces inlineMaxBytes, and records safe span attributes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const canarySecret = "SECRET_CANARY_TOKEN_98765";
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: `ec-root-ctx-status-${canarySecret}-`,
          });
          yield* fs.writeFileString(
            path.join(root, "AGENTS.md"),
            `# Guide\n## Commands\nRun tests (${canarySecret}).\n`,
          );

          const spans: Array<Tracer.NativeSpan> = [];
          const tracer = Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              spans.push(span);
              return span;
            },
          });

          const loader = createDelegatedRootContextLoader();
          const complete = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            task: `Check commands ${canarySecret}`,
          }).pipe(Effect.provideService(Tracer.Tracer, tracer));
          expect(complete.contextPreinjectionStatus).toBe("complete");
          expect(complete.inlineMaxBytes).toBe(DELEGATED_ROOT_CONTEXT_MAX_BYTES);
          expect(complete.bytes).toBe(utf8ByteLength(complete.text!));
          expect(complete.caps?.inlineMaxBytes).toBe(DELEGATED_ROOT_CONTEXT_MAX_BYTES);

          const loadSpan = spans.find(
            (span) => span.name === "DelegatedRootContext.loadPreinjectedRootContextWithSelection",
          );
          expect(loadSpan).toBeDefined();
          expect(loadSpan?.attributes.get("contextPreinjectionStatus")).toBe("complete");
          expect(loadSpan?.attributes.get("contextPreinjectionBytes")).toBe(complete.bytes);
          expect(loadSpan?.attributes.get("contextPreinjectionInlineMaxBytes")).toBe(
            DELEGATED_ROOT_CONTEXT_MAX_BYTES,
          );
          for (const span of spans) {
            for (const value of span.attributes.values()) {
              expect(String(value)).not.toContain(canarySecret);
              expect(String(value)).not.toContain(root);
            }
          }

          // Missing root returns missing status without error.
          const emptyRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-empty-" });
          const missing = yield* loadPreinjectedRootContextWithSelection(loader, {
            root: emptyRoot,
            task: "Check workspace",
          }).pipe(Effect.provideService(Tracer.Tracer, tracer));
          expect(missing.text).toBeUndefined();
          expect(missing.contextPreinjectionStatus).toBe("missing");
          expect(missing.bytes).toBe(0);

          const undefinedRoot = yield* loadPreinjectedRootContextWithSelection(loader, {
            root: undefined,
            task: "Check workspace",
          });
          expect(undefinedRoot.text).toBeUndefined();
          expect(undefinedRoot.contextPreinjectionStatus).toBe("missing");

          // Non-NotFound read error reports failed status and does not poison cache.
          let failReads = true;
          const failingFs = {
            ...fs,
            readFileString: (filePath: string) =>
              failReads && filePath.endsWith("AGENTS.md")
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "readFileString",
                      pathOrDescriptor: filePath,
                      description: "Permission denied",
                    }),
                  )
                : fs.readFileString(filePath),
          } as FileSystem.FileSystem;
          const freshLoader = createDelegatedRootContextLoader();
          const failed = yield* loadPreinjectedRootContextWithSelection(freshLoader, {
            root,
            task: "Check commands",
          }).pipe(Effect.provideService(FileSystem.FileSystem, failingFs));
          expect(failed.text).toBeUndefined();
          expect(failed.contextPreinjectionStatus).toBe("failed");
          expect(failed.bytes).toBe(0);

          failReads = false;
          const recovered = yield* loadPreinjectedRootContextWithSelection(freshLoader, {
            root,
            task: "Check commands",
          }).pipe(Effect.provideService(FileSystem.FileSystem, failingFs));
          expect(recovered.contextPreinjectionStatus).toBe("complete");
          expect(recovered.text).toContain("Run tests");

          // Explicit inlineMaxBytes caps combined workspace + team state and keeps valid XML.
          const teamStateDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-team-" });
          const teamConfigLayer = Layer.succeed(ServerConfig.ServerConfig, {
            stateDir: teamStateDir,
          } as ServerConfig.ServerConfig["Service"]);
          const teamScope = yield* teamScratchpadScope(ThreadId.make("inline-cap-team")).pipe(
            Effect.provide(teamConfigLayer),
          );
          yield* mutateTeamChecklist(teamScope, {
            action: "add_item",
            text: "Harden context preinjection limits with multibyte 🚀 payload",
            owner: "coder",
            files: ["apps/server/src/mcp/delegatedRootContext.ts"],
            acceptanceCriteria: "Respect inlineMaxBytes cleanly. ".repeat(30),
          }).pipe(Effect.provide(teamConfigLayer));
          yield* mutateTeamScratchpad(teamScope, {
            action: "append",
            note: "Scratchpad evidence ".repeat(80),
            kind: "note",
          }).pipe(Effect.provide(teamConfigLayer));

          const teamSpans: Array<Tracer.NativeSpan> = [];
          const teamTracer = Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              teamSpans.push(span);
              return span;
            },
          });

          const unbounded = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            teamScope,
            role: "coder",
            task: "Harden context preinjection limits",
          }).pipe(Effect.provide(teamConfigLayer));
          const tightInlineCap = 700;
          const bounded = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            teamScope,
            role: "coder",
            task: `Harden context ${"🚀".repeat(200)}`,
            inlineMaxBytes: tightInlineCap,
          }).pipe(
            Effect.provide(teamConfigLayer),
            Effect.provideService(Tracer.Tracer, teamTracer),
          );
          expect(bounded.contextPreinjectionStatus).toBe("partial");
          expect(bounded.inlineMaxBytes).toBe(tightInlineCap);
          expect(bounded.text).toBeDefined();
          expect(utf8ByteLength(bounded.text!)).toBeLessThanOrEqual(tightInlineCap);
          expect(utf8ByteLength(bounded.text!)).toBeLessThan(utf8ByteLength(unbounded.text!));
          expect(bounded.text).not.toContain("\uFFFD");
          expect(hasUnpairedSurrogate(bounded.text!)).toBe(false);
          if (bounded.text!.includes("<preinjected_workspace_context")) {
            expect(bounded.text).toContain("</preinjected_workspace_context>");
          }
          if (bounded.text!.includes("<preinjected_team_state>")) {
            expect(bounded.text).toContain("</preinjected_team_state>");
          }
          const teamSpan = teamSpans.find(
            (span) => span.name === "DelegatedRootContext.loadPreinjectedRootContextWithSelection",
          );
          expect(teamSpan?.attributes.get("contextPreinjectionStatus")).toBe("partial");
          expect(teamSpan?.attributes.get("contextPreinjectionInlineMaxBytes")).toBe(
            tightInlineCap,
          );

          // Tiny inlineMaxBytes that cannot fit valid XML wrappers returns undefined + partial.
          const tinyTeam = yield* loadPreinjectedRootContextWithSelection(loader, {
            root,
            teamScope,
            role: "coder",
            task: "Harden context",
            inlineMaxBytes: 24,
          }).pipe(Effect.provide(teamConfigLayer));
          expect(tinyTeam.text).toBeUndefined();
          expect(tinyTeam.contextPreinjectionStatus).toBe("partial");
          expect(tinyTeam.bytes).toBe(0);

          // loadPreinjectedRootContext annotates its own span with status while preserving string return.
          const textSpans: Array<Tracer.NativeSpan> = [];
          const textTracer = Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              textSpans.push(span);
              return span;
            },
          });
          const textOnly = yield* loadPreinjectedRootContext(loader, {
            root,
            task: "Check commands",
          }).pipe(Effect.provideService(Tracer.Tracer, textTracer));
          expect(textOnly).toContain("Run tests");
          const wrapperSpan = textSpans.find(
            (span) => span.name === "DelegatedRootContext.loadPreinjectedRootContext",
          );
          expect(wrapperSpan?.attributes.get("contextPreinjectionStatus")).toBe("complete");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "propagates fiber interruption instead of swallowing it as missing or failed context",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-root-ctx-interrupt-" });
          yield* fs.writeFileString(path.join(root, "AGENTS.md"), "# Guide\n## Commands\nRun.\n");

          const entered = yield* Deferred.make<void>();
          const blockingFs = {
            ...fs,
            readFileString: (filePath: string) =>
              filePath.endsWith("AGENTS.md")
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
                : fs.readFileString(filePath),
          } as FileSystem.FileSystem;

          const loader = createDelegatedRootContextLoader();
          const fiber = yield* Effect.forkChild(
            loadPreinjectedRootContextWithSelection(loader, {
              root,
              task: "Check commands",
            }).pipe(Effect.provideService(FileSystem.FileSystem, blockingFs)),
          );
          yield* Deferred.await(entered);
          yield* Fiber.interrupt(fiber);
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);

          // Mixed fail + interrupt causes must also propagate instead of being swallowed.
          const mixedCauseFs = {
            ...fs,
            readFileString: (filePath: string) =>
              filePath.endsWith("AGENTS.md")
                ? Effect.failCause(
                    Cause.combine(
                      Cause.fail(
                        PlatformError.systemError({
                          _tag: "PermissionDenied",
                          module: "FileSystem",
                          method: "readFileString",
                          pathOrDescriptor: filePath,
                          description: "Permission denied",
                        }),
                      ),
                      Cause.interrupt(),
                    ),
                  )
                : fs.readFileString(filePath),
          } as FileSystem.FileSystem;

          const mixedExit = yield* Effect.exit(
            loadPreinjectedRootContextWithSelection(createDelegatedRootContextLoader(), {
              root,
              task: "Check commands",
            }).pipe(Effect.provideService(FileSystem.FileSystem, mixedCauseFs)),
          );
          expect(Exit.isFailure(mixedExit) && Cause.hasInterrupts(mixedExit.cause)).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
