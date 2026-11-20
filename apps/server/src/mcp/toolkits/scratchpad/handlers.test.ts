import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  ThreadId,
} from "@egresscode/contracts";
import { serializeScratchpad } from "@egresscode/shared/scratchpad";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  TEAM_CHECKLIST_FILE_NAME,
  TEAM_SCRATCHPAD_ROOT_DIR,
  teamScratchpadDirName,
} from "../../../teamScratchpadStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ScratchpadHandlers from "./handlers.ts";
import { ScratchpadToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:scratchpad");

const lastResult = <Part extends { readonly result: unknown }, E, E2, Req>(
  call: Effect.Effect<Stream.Stream<Part, E, Req>, E2, Req>,
): Effect.Effect<Part["result"] | undefined, E | E2, Req> =>
  call.pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((parts) => parts.at(-1)?.result),
  );

const resultPath = (result: unknown): string =>
  typeof result === "object" &&
  result !== null &&
  "path" in result &&
  typeof result.path === "string"
    ? result.path
    : "";

const makeCallerLayer = (
  shells: Readonly<Record<string, OrchestrationV2ThreadShell>>,
  configLayer: Layer.Layer<ServerConfig.ServerConfig>,
) => {
  const makeLayer = (callerId: ThreadId, subagent: boolean) =>
    McpToolAccess.HandlersLayer.layer(ScratchpadHandlers.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          NodeServices.layer,
          configLayer,
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId,
            requestNamespace: `provider:${callerId}`,
            thread: {
              threadId: callerId,
              providerSessionId: `provider:${callerId}`,
              providerInstanceId: ProviderInstanceId.make("codex"),
              subagent,
            },
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: ((id: ThreadId) => Effect.succeed(shells[id] ?? null)) as never,
          }),
        ),
      ),
    );
  return makeLayer;
};

it.effect(
  "stores the team scratchpad and checklist in environment state, shared with delegated subagents",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-scratchpad-workspace-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-scratchpad-state-" }),
          ),
        );
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));

        const parentThreadId = ThreadId.make("thread-parent");
        const childThreadId = ThreadId.make("thread-child");
        const teamDir = path.join(
          config.stateDir,
          TEAM_SCRATCHPAD_ROOT_DIR,
          teamScratchpadDirName(parentThreadId),
        );
        const scratchpadPath = path.join(teamDir, "scratchpad.md");
        const checklistPath = path.join(teamDir, TEAM_CHECKLIST_FILE_NAME);

        const parentShell = liveThreadShell(parentThreadId);
        const childShell = {
          ...liveThreadShell(childThreadId),
          worktreePath: path.join(workspaceRoot, ".worktrees", "child"),
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
            sideChat: false,
          },
        };

        const makeLayer = makeCallerLayer(
          { [parentThreadId]: parentShell, [childThreadId]: childShell },
          configLayer,
        );

        // 1. A subagent writes: both files land under the environment state dir,
        // never in its own worktree or the workspace root.
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const setChecklist = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [
                { text: "Plan architecture", status: "completed", owner: "Planner" },
                { text: "Implement handler", status: "in_progress", owner: "Coder" },
                { text: "Review diff", status: "pending", owner: "Reviewer" },
              ],
            }),
          );
          expect(setChecklist).toEqual({
            path: checklistPath,
            items: [
              { id: "1", text: "Plan architecture", status: "completed", owner: "Planner" },
              { id: "2", text: "Implement handler", status: "in_progress", owner: "Coder" },
              { id: "3", text: "Review diff", status: "pending", owner: "Reviewer" },
            ],
            inProgressId: "2",
            completedCount: 1,
            totalCount: 3,
          });

          const appended = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Planner",
              heading: "Context",
              note: "Target file is handlers.ts.",
            }),
          );
          expect(appended).toEqual({
            path: scratchpadPath,
            byteLength: expect.any(Number),
            revision: expect.stringMatching(/^[0-9a-f]{12}$/),
          });
          expect(appended).not.toHaveProperty("content");
          expect(appended).not.toHaveProperty("notes");
          expect(appended).not.toHaveProperty("checklist");
        }).pipe(Effect.provide(makeLayer(childThreadId, true)));

        expect(scratchpadPath.startsWith(config.stateDir)).toBe(true);
        expect(scratchpadPath.startsWith(workspaceRoot)).toBe(false);
        expect(checklistPath.startsWith(workspaceRoot)).toBe(false);
        expect(yield* fs.exists(path.join(workspaceRoot, "scratchpad.md"))).toBe(false);

        // 2. The parent reads the same files and updates checklist progress.
        // The team checklist lives in its own file, so scratchpad notes report no items.
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const readResult = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(readResult).toMatchObject({
            path: scratchpadPath,
            exists: true,
            notes: "### [Planner] Context\nTarget file is handlers.ts.",
            checklist: [],
          });

          const checklistRead = yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read" }),
          );
          expect(checklistRead).toMatchObject({ path: checklistPath, totalCount: 3 });

          // Mark item 3 in_progress -> automatically moves item 2 out of in_progress
          const updated = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update",
              id: "3",
              status: "in_progress",
            }),
          );
          expect(updated).toMatchObject({
            path: checklistPath,
            inProgressId: "3",
            items: [
              { id: "1", text: "Plan architecture", status: "completed", owner: "Planner" },
              { id: "2", text: "Implement handler", status: "pending", owner: "Coder" },
              { id: "3", text: "Review diff", status: "in_progress", owner: "Reviewer" },
            ],
          });
        }).pipe(Effect.provide(makeLayer(parentThreadId, false)));

        // 3. Write returns metadata only, replaces notes, and preserves the team checklist
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const written = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "write",
              note: "Rewritten notes body.",
            }),
          );
          expect(written).toEqual({
            path: scratchpadPath,
            byteLength: expect.any(Number),
            revision: expect.stringMatching(/^[0-9a-f]{12}$/),
          });
          expect(written).not.toHaveProperty("content");
          expect(written).not.toHaveProperty("notes");
          expect(written).not.toHaveProperty("checklist");

          const readBack = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(readBack).toMatchObject({
            path: scratchpadPath,
            exists: true,
            notes: "Rewritten notes body.",
            checklist: [],
          });

          const teamRead = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
          expect(teamRead).toMatchObject({
            path: checklistPath,
            items: [
              { id: "1", text: "Plan architecture", status: "completed", owner: "Planner" },
              { id: "2", text: "Implement handler", status: "pending", owner: "Coder" },
              { id: "3", text: "Review diff", status: "in_progress", owner: "Reviewer" },
            ],
          });

          const emptiedNotes = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "write", note: "" }),
          );
          expect(emptiedNotes).toEqual({
            path: scratchpadPath,
            byteLength: 0,
            revision: "0",
          });
          expect(emptiedNotes).not.toHaveProperty("content");
          expect(emptiedNotes).not.toHaveProperty("notes");
          expect(emptiedNotes).not.toHaveProperty("checklist");

          const cleared = yield* lastResult(toolkit.handle("ec_checklist", { action: "clear" }));
          expect(cleared).toMatchObject({ path: checklistPath, items: [], totalCount: 0 });

          const afterClear = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(afterClear).toMatchObject({
            path: scratchpadPath,
            exists: false,
            notes: "",
            checklist: [],
          });

          const emptyChecklist = yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read" }),
          );
          expect(emptyChecklist).toMatchObject({
            path: checklistPath,
            items: [],
            totalCount: 0,
          });

          const longNote = "x".repeat(20_001);
          yield* lastResult(toolkit.handle("ec_scratchpad", { action: "write", note: longNote }));
          const longRead = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(longRead).toMatchObject({ notes: longNote });
        }).pipe(Effect.provide(makeLayer(parentThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "isolates top-level threads, returns only scoped notes, and leaves the legacy scratchpad.md untouched",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-checklist-teams-",
        });
        const childWorktreeRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-checklist-child-worktree-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-scratchpad-state-" }),
          ),
        );
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));

        const teamAThreadId = ThreadId.make("thread-team-a");
        const teamBThreadId = ThreadId.make("thread-team-b");
        const childAThreadId = ThreadId.make("thread-team-a-child");
        const teamDir = (threadId: string) =>
          path.join(config.stateDir, TEAM_SCRATCHPAD_ROOT_DIR, teamScratchpadDirName(threadId));
        const scratchpadPathA = path.join(teamDir(teamAThreadId), "scratchpad.md");
        const scratchpadPathB = path.join(teamDir(teamBThreadId), "scratchpad.md");
        const checklistPathA = path.join(teamDir(teamAThreadId), TEAM_CHECKLIST_FILE_NAME);
        const checklistPathB = path.join(teamDir(teamBThreadId), TEAM_CHECKLIST_FILE_NAME);
        const legacyScratchpadPath = path.join(workspaceRoot, "scratchpad.md");

        const teamAShell = liveThreadShell(teamAThreadId);
        const teamBShell = liveThreadShell(teamBThreadId);
        const childAShell = {
          ...liveThreadShell(childAThreadId),
          worktreePath: childWorktreeRoot,
          lineage: {
            rootThreadId: teamAThreadId,
            parentThreadId: teamAThreadId,
            relationshipToParent: "subagent" as const,
            sideChat: false,
          },
        };

        const makeLayer = makeCallerLayer(
          {
            [teamAThreadId]: teamAShell,
            [teamBThreadId]: teamBShell,
            [childAThreadId]: childAShell,
          },
          configLayer,
        );

        // A legacy scratchpad.md at the workspace root predates team scoping:
        // it stays on disk untouched and is never read or copied.
        const legacyMarkdown = serializeScratchpad({
          checklist: [{ text: "Legacy triage", status: "completed", owner: "Planner" }],
          notes: "pre-existing notes",
        });
        yield* fs.writeFileString(legacyScratchpadPath, legacyMarkdown);

        // 1. Team A populates its own pair.
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [{ text: "Team A plan", status: "in_progress", owner: "Coder" }],
            }),
          );
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Planner",
              note: "team a notes",
            }),
          );
        }).pipe(Effect.provide(makeLayer(teamAThreadId, false)));

        // 2. Team B sees neither A's notes nor its checklist, nor the legacy file's.
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const notesRead = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(notesRead).toMatchObject({
            path: scratchpadPathB,
            exists: false,
            notes: "",
            checklist: [],
          });

          const emptyRead = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
          expect(emptyRead).toEqual({
            path: checklistPathB,
            items: [],
            inProgressId: null,
            completedCount: 0,
            totalCount: 0,
          });
          expect(resultPath(emptyRead)).not.toBe(checklistPathA);

          yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [{ text: "Team B plan", owner: "Coder" }],
            }),
          );
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              note: "team b notes",
            }),
          );
        }).pipe(Effect.provide(makeLayer(teamBThreadId, false)));

        // 3. Team A's scoped read returns only its own notes and rows.
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const notesRead = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(notesRead).toMatchObject({
            path: scratchpadPathA,
            exists: true,
            notes: "### [Planner]\nteam a notes",
            checklist: [],
          });
          expect((notesRead as { notes?: string }).notes).not.toContain("team b notes");
          expect((notesRead as { notes?: string }).notes).not.toContain("pre-existing notes");

          const readA = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
          expect(readA).toMatchObject({
            path: checklistPathA,
            items: [{ id: "1", text: "Team A plan", status: "in_progress", owner: "Coder" }],
          });
        }).pipe(Effect.provide(makeLayer(teamAThreadId, false)));

        // 4. A delegated child in a separate worktree shares the parent's pair.
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const childRead = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
          expect(childRead).toMatchObject({ path: checklistPathA, totalCount: 1 });
          expect(resultPath(childRead).startsWith(config.stateDir)).toBe(true);
          expect(resultPath(childRead).startsWith(childWorktreeRoot)).toBe(false);

          const notesRead = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(notesRead).toMatchObject({
            path: scratchpadPathA,
            notes: "### [Planner]\nteam a notes",
          });
        }).pipe(Effect.provide(makeLayer(childAThreadId, true)));

        // 5. The legacy file is byte-for-byte intact.
        const legacyAfter = yield* fs.readFileString(legacyScratchpadPath);
        expect(legacyAfter).toBe(legacyMarkdown);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_checklist add uses non-empty items, falls back to text, and never adds both", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checklist-add-" });
      const configLayer = Layer.succeedContext(
        yield* Layer.build(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-scratchpad-state-" }),
        ),
      );

      const threadId = ThreadId.make("thread-add");
      const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);

      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;

        // A single item plus the same text produces one row, not two.
        const single = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "add",
            items: [{ text: "Implement handler", owner: "Coder" }],
            text: "Implement handler",
          }),
        );
        expect(single).toMatchObject({
          totalCount: 1,
          items: [{ id: "1", text: "Implement handler", status: "pending", owner: "Coder" }],
        });

        // Empty items falls back to text.
        const textOnly = yield* lastResult(
          toolkit.handle("ec_checklist", { action: "add", text: "Second row" }),
        );
        expect(textOnly).toMatchObject({ totalCount: 2 });

        // Non-empty items ignore text entirely.
        const multi = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "add",
            items: [{ text: "Third" }, { text: "Fourth" }],
            text: "Ignored text",
          }),
        );
        expect(multi).toMatchObject({ totalCount: 4 });
        const read = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
        expect((read as { items: Array<{ text: string }> }).items.map((item) => item.text)).toEqual(
          ["Implement handler", "Second row", "Third", "Fourth"],
        );

        // Neither given is still an error.
        const failed = yield* Effect.exit(
          lastResult(toolkit.handle("ec_checklist", { action: "add" })),
        );
        expect(Exit.isFailure(failed)).toBe(true);
        if (Exit.isFailure(failed)) {
          const squashed = Cause.squash(failed.cause);
          expect(squashed instanceof Error ? squashed.message : "").toContain(
            "Pass 'items' or 'text'",
          );
        }
      }).pipe(Effect.provide(makeLayer(threadId, false)));

      expect(workspaceRoot.length).toBeGreaterThan(0);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
