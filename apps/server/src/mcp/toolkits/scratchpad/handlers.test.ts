import { OrchestratorMcpService } from "../../OrchestratorMcpService.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ExecutionModeTransition,
  NodeId,
  OrchestratorMcpFailure,
  type OrchestrationV2Subagent,
  OrchestrationV2ThreadScratchpad,
  type OrchestrationV2ThreadScratchpadItem,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@egresscode/contracts";
import {
  DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
  MAX_TEAM_SCRATCHPAD_FILE_BYTES,
  MAX_THREAD_SCRATCHPAD_WS_LIMIT,
  MAX_THREAD_SCRATCHPAD_WS_MAX_BYTES,
  appendScratchpadNote,
  serializeScratchpad,
} from "@egresscode/shared/scratchpad";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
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
import { Tool } from "effect/ai";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SimMemoryService from "../../../simMemory/SimMemoryService.ts";
import {
  checkoutPolicy,
  recordCheckoutEvidence,
  startCheckoutEvidence,
  findOverlappingTeamReservations,
  listTeamCompletionReceipts,
  listTeamReservations,
  requestChecklistCapExtension,
  confirmChecklistCapContinuation,
  decideChecklistCapExtension,
  mutateTeamChecklist,
  mutateTeamScratchpad,
  readFullTeamScratchpad,
  readTeamChecklist,
  readTeamDelegatedTaskContext,
  readTeamScratchpad,
  recordAdaptiveStateToScratchpadStore,
  recordChecklistVerificationAttempt,
  recordTeamCompletionReceipt,
  recordTeamDelegatedTaskContext,
  releaseTeamReservation,
  releaseTeamReservationsByOwner,
  releaseTeamThreadReservation,
  reserveTeamFiles,
  settleTeamDelegatedTask,
  TEAM_CHECKLIST_FILE_NAME,
  TEAM_RECEIPTS_FILE_NAME,
  TEAM_RESERVATIONS_FILE_NAME,
  TEAM_SCRATCHPAD_ROOT_DIR,
  TeamScratchpadMutationGate,
  TeamScratchpadMutationQueue,
  teamScratchpadDirName,
  teamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import { LEAF_INSPECTOR_PROMPT_MARKER, taskPrompt } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as BuildHintHandlers from "../buildHint/handlers.ts";
import { BuildHintToolkit } from "../buildHint/tools.ts";
import { ReviewToolkit } from "../review/tools.ts";
import * as ScratchpadHandlers from "./handlers.ts";
import { ScratchpadToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:scratchpad");
const PINNED_TIME = Date.UTC(2026, 10, 18, 18, 0, 0);
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const isExecutionModeTransition = Schema.is(ExecutionModeTransition);

const pinClock = TestClock.adjust(Duration.millis(PINNED_TIME));

const isoAtOffsetMs = (offsetMs: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(PINNED_TIME + offsetMs));

type ToolSuccessResult<Part extends { readonly result: unknown }> = Exclude<
  Part["result"],
  OrchestratorMcpFailure | { readonly type: "execution-denied" | "execution-interrupted" }
>;

const lastResult = <
  Part extends { readonly isFailure: boolean; readonly result: unknown },
  E,
  E2,
  Req,
>(
  call: Effect.Effect<Stream.Stream<Part, E, Req>, E2, Req>,
): Effect.Effect<ToolSuccessResult<Part> | undefined, E | E2, Req> =>
  call.pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((parts) => {
      const last = parts.at(-1);
      if (last === undefined) return undefined;
      if (last.isFailure) {
        throw new Error(`Unexpected tool failure result: ${JSON.stringify(last.result)}`);
      }
      return last.result as ToolSuccessResult<Part>;
    }),
  );

const expectMcpFailure = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<OrchestratorMcpFailure, never, R> =>
  Effect.exit(effect).pipe(
    Effect.map((exit) => {
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        throw new Error(`Expected failure, got success: ${JSON.stringify(exit.value)}`);
      }
      const squashed = Cause.squash(exit.cause);
      expect(isOrchestratorMcpFailure(squashed)).toBe(true);
      if (!isOrchestratorMcpFailure(squashed)) {
        throw new Error(`Expected OrchestratorMcpFailure, got: ${String(squashed)}`);
      }
      return squashed;
    }),
  );

type SubagentLineageStub = Pick<OrchestrationV2Subagent, "origin" | "childThreadId" | "prompt">;

interface CallerLayerOptions {
  readonly fileSystem?: FileSystem.FileSystem;
  readonly mutationGate?: Effect.Effect<void>;
  readonly mutationQueue?: Effect.Effect<void>;
  readonly subagentsByThread?: Readonly<Record<string, ReadonlyArray<SubagentLineageStub>>>;
}

const makeCallerLayer = (
  shells: Readonly<Record<string, OrchestrationV2ThreadShell>>,
  configLayer: Layer.Layer<ServerConfig.ServerConfig>,
  subagentsByThread?: Readonly<Record<string, ReadonlyArray<SubagentLineageStub>>>,
) => {
  const derivedSubagents: Record<string, SubagentLineageStub[]> = {};
  for (const shell of Object.values(shells)) {
    if (
      shell.lineage.relationshipToParent === "subagent" &&
      shell.lineage.parentThreadId !== null
    ) {
      (derivedSubagents[shell.lineage.parentThreadId] ??= []).push({
        origin: "app_owned",
        childThreadId: shell.id,
        prompt: taskPrompt({ task: "Work", role: "implementation" }),
      });
    }
  }
  const makeLayer = (callerId: ThreadId, subagent: boolean, options: CallerLayerOptions = {}) => {
    const providerInstanceId =
      shells[callerId]?.providerInstanceId ?? ProviderInstanceId.make("codex");
    const effectiveSubagents = options.subagentsByThread ?? subagentsByThread ?? derivedSubagents;
    const baseServices = Layer.mergeAll(
      NodeServices.layer,
      configLayer,
      Layer.mock(OrchestratorMcpService)({
        requestChecklistCapExtension: (invocation, input) =>
          Effect.gen(function* () {
            const scope = yield* teamScratchpadScope(invocation.thread!.threadId);
            return yield* requestChecklistCapExtension(scope, input, false);
          }).pipe(Effect.provide(Layer.merge(configLayer, NodeServices.layer))),
      }),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: `provider:${callerId}`,
        thread: {
          threadId: callerId,
          providerSessionId: `provider:${callerId}`,
          providerInstanceId,
          subagent,
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: ((id: ThreadId) => Effect.succeed(shells[id] ?? null)) as never,
        getThreadRecords: ((id: ThreadId) => {
          const shell = shells[id];
          return shell === undefined
            ? Effect.fail(
                new ThreadManagement.ThreadManagementThreadNotFoundError({
                  projectId: ProjectId.make("project:mcp-test"),
                  threadId: id,
                }),
              )
            : Effect.succeed({
                thread: idleThreadProjection(shell).thread,
                runs:
                  shell.activeRunId === null
                    ? []
                    : [
                        {
                          id: shell.activeRunId,
                          threadId: shell.id,
                          modelSelection: shell.modelSelection,
                          providerInstanceId: shell.providerInstanceId,
                          requestedAt: DateTime.makeUnsafe(0),
                          delegatedTaskId:
                            shell.lineage.parentThreadId === null ||
                            shell.forkedFrom?.type === "node"
                              ? undefined
                              : NodeId.make(
                                  `subagent:${shell.lineage.parentThreadId}:${(effectiveSubagents[shell.lineage.parentThreadId] ?? []).findIndex((task) => task.childThreadId === id)}`,
                                ),
                        },
                      ],
                subagents: (effectiveSubagents[id] ?? []).map((entry, index) => ({
                  id: NodeId.make(`subagent:${id}:${index}`),
                  threadId: id,
                  runId: null,
                  parentNodeId: NodeId.make(`node:${id}`),
                  origin: entry.origin,
                  createdBy: "agent" as const,
                  driver: "codex" as const,
                  providerInstanceId: shell.providerInstanceId,
                  providerThreadId: null,
                  childThreadId: entry.childThreadId,
                  nativeTaskRef: null,
                  prompt: entry.prompt,
                  title: null,
                  model: null,
                  status: "running" as const,
                  result: null,
                  startedAt: null,
                  completedAt: null,
                  updatedAt: shell.updatedAt,
                  promptOmitted: false,
                  resultOmitted: false,
                })),
              });
        }) as never,
      }),
      ...(options.mutationGate === undefined
        ? []
        : [Layer.succeed(TeamScratchpadMutationGate, options.mutationGate)]),
      ...(options.mutationQueue === undefined
        ? []
        : [Layer.succeed(TeamScratchpadMutationQueue, options.mutationQueue)]),
    );
    const effectiveServices =
      options.fileSystem === undefined
        ? baseServices
        : Layer.provideMerge(
            Layer.succeed(FileSystem.FileSystem, options.fileSystem),
            baseServices,
          );
    return McpToolAccess.HandlersLayer.layer(ScratchpadHandlers.layer).pipe(
      Layer.provideMerge(effectiveServices),
    );
  };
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
          prefix: "ec-scratchpad-workspace-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-state-" }),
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

        let initialItems: ReadonlyArray<OrchestrationV2ThreadScratchpadItem> = [];
        let scratchpadRev = "0";

        // 1. A subagent writes: both files land under the environment state dir,
        // never in its own worktree or the workspace root.
        yield* pinClock;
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
          expect(setChecklist).toMatchObject({
            revision: expect.stringMatching(/^[0-9a-f]{12}$/),
          });
          expect(setChecklist).not.toHaveProperty("path");
          expect(setChecklist).not.toHaveProperty("inProgressId");
          expect(setChecklist).not.toHaveProperty("completedCount");
          expect(setChecklist).not.toHaveProperty("totalCount");
          initialItems = setChecklist!.items;
          expect(initialItems).toHaveLength(3);
          expect(initialItems[0]!.id).toMatch(/^chk_[0-9a-f]{12}$/);
          expect(initialItems[1]!.id).toMatch(/^chk_[0-9a-f]{12}$/);
          expect(initialItems[2]!.id).toMatch(/^chk_[0-9a-f]{12}$/);

          const appended = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Planner",
              heading: "Context",
              note: "Target file is handlers.ts.",
            }),
          );
          expect(appended).toEqual({
            byteLength: expect.any(Number),
            revision: expect.stringMatching(/^[0-9a-f]{12}$/),
          });
          expect(appended).not.toHaveProperty("path");
          expect(appended).not.toHaveProperty("content");
          expect(appended).not.toHaveProperty("notes");
          expect(appended).not.toHaveProperty("checklist");
          scratchpadRev = appended!.revision;
        }).pipe(Effect.provide(makeLayer(childThreadId, true)));

        expect(scratchpadPath.startsWith(config.stateDir)).toBe(true);
        expect(scratchpadPath.startsWith(workspaceRoot)).toBe(false);
        expect(checklistPath.startsWith(workspaceRoot)).toBe(false);
        expect(yield* fs.exists(scratchpadPath)).toBe(true);
        expect(yield* fs.exists(checklistPath)).toBe(true);
        expect(yield* fs.exists(path.join(workspaceRoot, "scratchpad.md"))).toBe(false);

        // 2. The parent reads the same files and updates checklist progress.
        // Multiple items may be `in_progress` simultaneously without demoting siblings.
        let checklistRev = "0";
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const readResult = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(readResult).toEqual({
            byteLength: expect.any(Number),
            revision: scratchpadRev,
            exists: true,
            notes: "### [Planner] Context\nTarget file is handlers.ts.",
            truncated: false,
          });
          expect(readResult).not.toHaveProperty("path");
          expect(readResult).not.toHaveProperty("checklist");

          const checklistRead = yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read" }),
          );
          expect(checklistRead?.items).toHaveLength(3);
          expect(checklistRead).not.toHaveProperty("path");

          const updated = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: initialItems[2]!.id,
              status: "in_progress",
            }),
          );
          expect(updated).toEqual({
            revision: expect.stringMatching(/^[0-9a-f]{12}$/),
            items: [
              {
                id: initialItems[0]!.id,
                text: "Plan architecture",
                status: "completed",
                owner: "Planner",
              },
              {
                id: initialItems[1]!.id,
                text: "Implement handler",
                status: "in_progress",
                owner: "Coder",
              },
              {
                id: initialItems[2]!.id,
                text: "Review diff",
                status: "in_progress",
                owner: "Reviewer",
              },
            ],
          });
          checklistRev = updated!.revision;
        }).pipe(Effect.provide(makeLayer(parentThreadId, false)));

        // 3. Write returns metadata only, replaces notes, and preserves the team checklist.
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const written = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "write",
              note: "Rewritten notes body.",
              expectedRevision: scratchpadRev,
            }),
          );
          expect(written).toEqual({
            byteLength: expect.any(Number),
            revision: expect.stringMatching(/^[0-9a-f]{12}$/),
          });
          expect(written).not.toHaveProperty("path");
          expect(written).not.toHaveProperty("content");
          expect(written).not.toHaveProperty("notes");
          expect(written).not.toHaveProperty("checklist");

          const readBack = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(readBack).toMatchObject({
            exists: true,
            notes: "Rewritten notes body.",
            truncated: false,
          });

          const teamRead = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
          expect(teamRead).toEqual({
            revision: checklistRev,
            items: [
              {
                id: initialItems[0]!.id,
                text: "Plan architecture",
                status: "completed",
                owner: "Planner",
              },
              {
                id: initialItems[1]!.id,
                text: "Implement handler",
                status: "in_progress",
                owner: "Coder",
              },
              {
                id: initialItems[2]!.id,
                text: "Review diff",
                status: "in_progress",
                owner: "Reviewer",
              },
            ],
          });

          const emptiedNotes = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "write",
              note: "",
              expectedRevision: written!.revision,
            }),
          );
          expect(emptiedNotes).toEqual({
            byteLength: 0,
            revision: "0",
          });

          const cleared = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "clear",
              expectedRevision: checklistRev,
            }),
          );
          expect(cleared).toEqual({
            revision: "0",
            items: [],
          });

          const afterClear = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(afterClear).toMatchObject({
            exists: false,
            notes: "",
            truncated: false,
          });

          const emptyChecklist = yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read" }),
          );
          expect(emptyChecklist).toEqual({
            revision: "0",
            items: [],
          });

          const mediumNote = "a".repeat(16_384);
          yield* lastResult(toolkit.handle("ec_scratchpad", { action: "write", note: mediumNote }));
          const mediumRead = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(mediumRead?.truncated).toBe(true);

          const longNote = `HEAD-${"a".repeat(DEFAULT_SCRATCHPAD_READ_MAX_BYTES + 1_000)}-TAIL`;
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "write",
              note: longNote,
              expectedRevision: mediumRead!.revision,
            }),
          );
          const defaultRead = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read" }),
          );
          expect(defaultRead?.truncated).toBe(true);
          expect(Buffer.byteLength(JSON.stringify(defaultRead), "utf8")).toBeLessThanOrEqual(
            16_384,
          );
          expect(defaultRead?.notes?.endsWith("-TAIL")).toBe(true);

          const smallerRead = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", maxBytes: 8_192 }),
          );
          expect(smallerRead?.truncated).toBe(true);
          expect(Buffer.byteLength(smallerRead?.notes ?? "", "utf8")).toBe(8_192);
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
          prefix: "ec-checklist-teams-",
        });
        const childWorktreeRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-checklist-child-worktree-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-state-" }),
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

        const legacyMarkdown = serializeScratchpad({
          checklist: [{ text: "Legacy triage", status: "completed", owner: "Planner" }],
          notes: "pre-existing notes",
        });
        yield* fs.writeFileString(legacyScratchpadPath, legacyMarkdown);

        let teamAItemId = "";
        yield* pinClock;
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const setA = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [{ text: "Team A plan", status: "in_progress", owner: "Coder" }],
            }),
          );
          teamAItemId = setA!.items[0]!.id;
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Planner",
              note: "team a notes",
            }),
          );
        }).pipe(Effect.provide(makeLayer(teamAThreadId, false)));

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const notesRead = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(notesRead).toMatchObject({
            exists: false,
            notes: "",
            truncated: false,
          });

          const emptyRead = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
          expect(emptyRead).toEqual({
            revision: "0",
            items: [],
          });
          expect(checklistPathB).not.toBe(checklistPathA);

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

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const notesRead = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(notesRead).toMatchObject({
            exists: true,
            notes: "### [Planner]\nteam a notes",
          });
          expect(notesRead?.notes).not.toContain("team b notes");
          expect(notesRead?.notes).not.toContain("pre-existing notes");

          const readA = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
          expect(readA).toMatchObject({
            items: [
              { id: teamAItemId, text: "Team A plan", status: "in_progress", owner: "Coder" },
            ],
          });
        }).pipe(Effect.provide(makeLayer(teamAThreadId, false)));

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const childRead = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
          expect(childRead?.items).toHaveLength(1);
          expect(checklistPathA.startsWith(config.stateDir)).toBe(true);
          expect(checklistPathA.startsWith(childWorktreeRoot)).toBe(false);
          expect(yield* fs.exists(checklistPathA)).toBe(true);
          expect(yield* fs.exists(scratchpadPathA)).toBe(true);
          expect(yield* fs.exists(checklistPathB)).toBe(true);
          expect(yield* fs.exists(scratchpadPathB)).toBe(true);
          expect(yield* fs.exists(path.join(childWorktreeRoot, TEAM_CHECKLIST_FILE_NAME))).toBe(
            false,
          );

          const notesRead = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(notesRead).toMatchObject({
            notes: "### [Planner]\nteam a notes",
          });
        }).pipe(Effect.provide(makeLayer(childAThreadId, true)));

        const legacyAfter = yield* fs.readFileString(legacyScratchpadPath);
        expect(legacyAfter).toBe(legacyMarkdown);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_checklist read keeps candidate and checkout verification evidence distinct", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const config = Layer.succeedContext(yield* Layer.build(ServerConfig.layerTest(root, root)));
    const threadId = ThreadId.make("checklist-evidence");
    const scope = yield* teamScratchpadScope(threadId).pipe(Effect.provide(config));
    const id = "evidence";
    const baseSha = "a".repeat(40);
    const targetReceiptId = "b".repeat(64);
    const created = yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [{ id, text: "Verify evidence", baseSha }],
    });
    const policy = checkoutPolicy(created.items[0]!, root);
    const token = yield* startCheckoutEvidence(scope, id, { root, policy });
    yield* recordCheckoutEvidence(scope, id, {
      root,
      policy,
      token,
      evidence: {
        runId: "checkout-run",
        root,
        baseSha,
        headSha: baseSha,
        digest: "c".repeat(64),
        outcome: "passed",
        freshness: "current",
        recordedAt: isoAtOffsetMs(0),
      },
    });
    const metaPath = path.join(scope.dir, "checklist-meta.json");
    const meta = JSON.parse(yield* fs.readFileString(metaPath));
    meta.items[id].candidateIndex = {
      selectedReceiptId: targetReceiptId,
      attempts: [],
      priorEvidence: [],
      reviewOutcomes: [],
    };
    yield* fs.writeFileString(metaPath, JSON.stringify(meta));
    const response = yield* Effect.gen(function* () {
      const toolkit = yield* ScratchpadToolkit;
      return yield* lastResult(toolkit.handle("ec_checklist", { action: "read", id, offset: 0 }));
    }).pipe(
      Effect.provide(
        makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, config)(threadId, false),
      ),
    );
    expect(response?.items).toMatchObject([
      {
        id,
        candidateReview: { targetReceiptId, status: "stale" },
        checkoutEvidence: { runId: "checkout-run", outcome: "passed", freshness: "unknown" },
      },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("checklist telemetry requires a passing completion and ignores unchanged status", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const configLayer = Layer.succeedContext(
      yield* Layer.build(ServerConfig.layerTest(baseDir, baseDir)),
    );
    const threadId = ThreadId.make("checklist-sim");
    const shell = liveThreadShell(threadId);
    const makeLayer = makeCallerLayer({ [threadId]: shell }, configLayer);
    const outcomes: SimMemoryService.SimRunEvidence[] = [];
    const scope = yield* teamScratchpadScope(threadId).pipe(Effect.provide(configLayer));
    for (const id of ["delegated-complete", "delegated-fail"]) {
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: NodeId.make(id),
        childThreadId: null,
        ownerRole: "coder",
        checklistItemId: id,
        baseSha: null,
      });
    }
    yield* Effect.gen(function* () {
      const toolkit = yield* ScratchpadToolkit;
      yield* lastResult(
        toolkit.handle("ec_checklist", {
          action: "set",
          items: [
            { id: "unverified", text: "No verification", status: "completed" },
            { id: "verified", text: "Pass a focused test", status: "pending" },
            { id: "failure", text: "Handle a failure", status: "pending" },
            { id: "delegated-complete", text: "Complete delegated work", status: "pending" },
            { id: "delegated-fail", text: "Fail delegated work", status: "pending" },
          ],
        }),
      );
      yield* lastResult(
        toolkit.handle("ec_checklist", {
          action: "update_item",
          id: "verified",
          status: "completed",
          verificationEvidence: [
            {
              kind: "test",
              passed: true,
              summary: "Focused test passed",
              recordedAt: isoAtOffsetMs(0),
            },
          ],
        }),
      );
      for (let index = 0; index < 2; index++) {
        yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "update_item",
            id: "failure",
            status: "failed",
            failureReason: "Test failed",
          }),
        );
      }
      yield* lastResult(
        toolkit.handle("ec_checklist", {
          action: "update_item",
          id: "delegated-complete",
          status: "completed",
          verificationEvidence: [
            {
              kind: "test",
              passed: true,
              summary: "Delegated test passed",
              recordedAt: isoAtOffsetMs(0),
            },
          ],
        }),
      );
      yield* lastResult(
        toolkit.handle("ec_checklist", {
          action: "update_item",
          id: "delegated-fail",
          status: "failed",
          failureReason: "Delegated test failed",
        }),
      );
      expect(outcomes.map(({ key, result }) => [key, result])).toEqual([
        [`checklist:complete:verified:${shell.activeRunId}`, "pass"],
        [`checklist:fail:failure:${shell.activeRunId}`, "fail"],
      ]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          makeLayer(threadId, false),
          Layer.mock(SimMemoryService.SimMemoryService)({
            recordRunOutcome: (run, outcome) =>
              Effect.sync(() => {
                expect(run.threadId).toBe(threadId);
                outcomes.push(outcome);
              }),
          }),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_checklist add uses non-empty items, falls back to text, and never adds both", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const configLayer = Layer.succeedContext(
        yield* Layer.build(
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-state-" }),
        ),
      );

      const threadId = ThreadId.make("thread-add");
      const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);

      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;

        const single = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "add",
            items: [{ text: "Implement handler", owner: "Coder" }],
            text: "Implement handler",
          }),
        );
        expect(single).toMatchObject({
          items: [
            {
              id: expect.stringMatching(/^chk_[0-9a-f]{12}$/),
              text: "Implement handler",
              status: "pending",
              owner: "Coder",
            },
          ],
        });

        const textOnly = yield* lastResult(
          toolkit.handle("ec_checklist", { action: "add", text: "Second row" }),
        );
        expect(textOnly?.items).toHaveLength(2);

        const multi = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "add",
            items: [{ text: "Third" }, { text: "Fourth" }],
            text: "Ignored text",
          }),
        );
        expect(multi?.items).toHaveLength(4);
        const read = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
        expect(read!.items.map((item) => item.text)).toEqual([
          "Implement handler",
          "Second row",
          "Third",
          "Fourth",
        ]);

        const failure = yield* expectMcpFailure(
          lastResult(toolkit.handle("ec_checklist", { action: "add" })),
        );
        expect(failure.code).toBe("invalid_request");
        expect(failure.message).toContain("Pass 'items' or 'text'");
      }).pipe(Effect.provide(makeLayer(threadId, false)));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist atomic item ops preserve stable IDs, support multiple in_progress items, owner clearing, legacy migration, and reject ambiguous updates",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-atomic-" }),
          ),
        );
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
        const threadId = ThreadId.make("thread-atomic");
        const checklistPath = path.join(
          config.stateDir,
          TEAM_SCRATCHPAD_ROOT_DIR,
          teamScratchpadDirName(threadId),
          TEAM_CHECKLIST_FILE_NAME,
        );
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;

          const first = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "add_item",
              text: "T1 implement lock",
              status: "in_progress",
              owner: "CoderA",
            }),
          );
          const id1 = first!.items[0]!.id;

          // Second in_progress item does not demote first.
          const second = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "add_item",
              text: "T2 implement lessons",
              status: "in_progress",
              owner: "CoderB",
            }),
          );
          const id2 = second!.items[1]!.id;
          expect(second!.items.map((i) => i.status)).toEqual(["in_progress", "in_progress"]);

          // Text starting with [Tag] without an owner round-trips without being mistaken for an owner.
          const third = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "add_item",
              text: "[C4] Harden build hints",
              status: "completed",
            }),
          );
          const id3 = third!.items[2]!.id;
          expect(third!.items[2]).toEqual({
            id: id3,
            text: "[C4] Harden build hints",
            status: "completed",
          });

          // update_item preserves owner when omitted, clears owner when owner: "".
          const preservedOwner = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: id1,
              text: "T1 implement lock + tests",
            }),
          );
          expect(preservedOwner!.items[0]).toEqual({
            id: id1,
            text: "T1 implement lock + tests",
            status: "in_progress",
            owner: "CoderA",
          });

          const clearedOwner = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: id1,
              owner: "",
            }),
          );
          expect(clearedOwner!.items[0]).toEqual({
            id: id1,
            text: "T1 implement lock + tests",
            status: "in_progress",
          });

          // update_item requires exact id (no fuzzy fallback).
          const missingId = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "update_item",
                id: "T1 implement",
                status: "completed",
              }),
            ),
          );
          expect(missingId.code).toBe("invalid_request");

          // remove_item removes id1 without renumbering id2 or id3.
          const afterRemove = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "remove_item",
              id: id1,
            }),
          );
          expect(afterRemove!.items.map((i) => i.id)).toEqual([id2, id3]);

          // clear onlyCompleted keeps remaining item's original stable ID.
          const afterClearDone = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "clear",
              onlyCompleted: true,
              expectedRevision: afterRemove!.revision,
            }),
          );
          expect(afterClearDone!.items.map((i) => i.id)).toEqual([id2]);

          // Ambiguous legacy `update` selector fails without mutating disk.
          yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "add_item",
              text: "EC implement lessons follow-up",
            }),
          );
          const beforeAmbiguous = yield* fs.readFileString(checklistPath);
          const ambiguous = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "update",
                text: "implement lessons",
                status: "completed",
              }),
            ),
          );
          expect(ambiguous.code).toBe("invalid_request");
          expect(ambiguous.message).toContain("Ambiguous");
          expect(ambiguous.message).toContain(id2);
          expect(Buffer.byteLength(JSON.stringify(ambiguous), "utf8")).toBeLessThanOrEqual(16_384);
          expect(yield* fs.readFileString(checklistPath)).toBe(beforeAmbiguous);

          // Unique substring legacy `update` still works and preserves sibling in_progress status.
          const uniqueLegacyUpdate = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update",
              text: "follow-up",
              status: "in_progress",
            }),
          );
          expect(uniqueLegacyUpdate!.items.map((i) => i.status)).toEqual([
            "in_progress",
            "in_progress",
          ]);
        }).pipe(Effect.provide(makeLayer(threadId, false)));

        // Legacy checklist file without <!-- ec-item:v1 ... --> markers parses with positional IDs
        // and migrates cleanly on write without changing IDs.
        yield* fs.writeFileString(
          checklistPath,
          "# Scratchpad\n\n## Checklist\n\n- [ ] [Planner] Legacy first\n- [/] [Coder] Legacy second\n",
        );
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const legacyRead = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
          expect(legacyRead!.items).toEqual([
            { id: "1", text: "Legacy first", status: "pending", owner: "Planner" },
            { id: "2", text: "Legacy second", status: "in_progress", owner: "Coder" },
          ]);

          const upgraded = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: "1",
              status: "completed",
            }),
          );
          expect(upgraded!.items).toEqual([
            { id: "1", text: "Legacy first", status: "completed", owner: "Planner" },
            { id: "2", text: "Legacy second", status: "in_progress", owner: "Coder" },
          ]);
          const onDisk = yield* fs.readFileString(checklistPath);
          expect(onDisk).toContain("<!-- ec-item:v1 id=1 -->");
          expect(onDisk).toContain("<!-- ec-item:v1 id=2 -->");
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_checklist rejects replacing a small checklist read that stripped metadata", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const configLayer = Layer.succeedContext(
        yield* Layer.build(
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-lossy-" }),
        ),
      );
      const threadId = ThreadId.make("thread-checklist-lossy");
      const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        const scope = yield* teamScratchpadScope(threadId);
        const item = {
          id: "pending",
          text: "Verify the change",
          status: "pending" as const,
          files: ["src/check.ts"],
          verifyCmd: "node --test",
          acceptanceCriteria: "All tests pass",
        };
        yield* mutateTeamChecklist(scope, { action: "set", items: [item] });
        const snapshot = (yield* lastResult(toolkit.handle("ec_checklist", { action: "read" })))!;
        expect(snapshot).toMatchObject({
          revision: expect.stringMatching(/:partial$/),
          truncated: true,
        });
        expect(snapshot.items).toEqual([{ id: item.id, text: item.text, status: item.status }]);
        const error = yield* expectMcpFailure(
          lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: snapshot.items.map(({ id, text, status }) => ({ id, text, status })),
              expectedRevision: snapshot.revision,
            }),
          ),
        );
        expect(error.message).toContain("partial checklist snapshot");
        const clearError = yield* expectMcpFailure(
          lastResult(
            toolkit.handle("ec_checklist", {
              action: "clear",
              expectedRevision: snapshot.revision,
            }),
          ),
        );
        expect(clearError.message).toContain("partial checklist snapshot");
        const stored = yield* lastResult(
          toolkit.handle("ec_checklist", { action: "read", id: item.id }),
        );
        expect(stored?.items).toEqual([item]);
      }).pipe(Effect.provide(makeLayer(threadId, false)));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "ec_checklist checks a targeted read revision on update_item (intervening write: %s)",
  (interveningWrite) =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-targeted-" }),
          ),
        );
        const threadId = ThreadId.make("thread-checklist-targeted");
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(threadId);
          const target = { id: "target", text: "Target work", status: "pending" as const };
          const { revision } = yield* mutateTeamChecklist(scope, {
            action: "set",
            items: [target, { id: "other", text: "Other work", status: "pending" }],
          });
          const read = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", id: target.id }),
          ))!;
          expect(read.revision).toBe(`${revision}:partial`);
          expect(read.items).toEqual([target]);

          if (interveningWrite) {
            yield* lastResult(
              toolkit.handle("ec_checklist", {
                action: "update_item",
                id: "other",
                text: "Edited",
              }),
            );
          }

          const update = lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: target.id,
              status: "in_progress",
              expectedRevision: read.revision,
            }),
          );
          if (interveningWrite) {
            const failure = yield* expectMcpFailure(update);
            expect(failure.message).toContain('"error":"revision_conflict"');
            const stored = yield* lastResult(
              toolkit.handle("ec_checklist", { action: "read", id: target.id }),
            );
            expect(stored?.items).toEqual([target]);
          } else {
            expect((yield* update)?.items.find((item) => item.id === target.id)?.status).toBe(
              "in_progress",
            );
          }
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { expectedRevision: "stale", error: "revision_conflict" },
  { expectedRevision: undefined, error: "expected_revision_required" },
])("ec_checklist bounds a large $error response", ({ expectedRevision, error }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const configLayer = Layer.succeedContext(
        yield* Layer.build(
          ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-conflict-" }),
        ),
      );
      const threadId = ThreadId.make("thread-checklist-conflict");
      const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        const scope = yield* teamScratchpadScope(threadId);
        const items = Array.from({ length: 40 }, (_, index) => ({
          id: `item-${index}`,
          text: '"\\'.repeat(250),
          status: "pending" as const,
        }));
        const { revision } = yield* mutateTeamChecklist(scope, { action: "set", items });
        const failure = yield* expectMcpFailure(
          lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [{ text: "Replace checklist" }],
              ...(expectedRevision === undefined ? {} : { expectedRevision }),
            }),
          ),
        );
        expect(Buffer.byteLength(JSON.stringify(failure.message), "utf8")).toBeLessThanOrEqual(
          8_192,
        );
        const payload = JSON.parse(failure.message.slice(failure.message.indexOf("{")));
        expect(payload).toMatchObject({
          error,
          currentRevision: `${revision}:partial`,
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
          truncated: true,
          totalItems: 40,
        });
        expect(payload.omittedItemCount).toBe(40 - payload.items.length);
        expect(payload.omittedItemCount).toBeGreaterThan(0);
        expect(payload.note).toContain('ec_checklist(action="read", offset=');
        const partialRetryFailure = yield* expectMcpFailure(
          lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: payload.items.map(
                ({ id, text, status }: { id: string; text: string; status: "pending" }) => ({
                  id,
                  text,
                  status,
                }),
              ),
              expectedRevision: payload.currentRevision,
            }),
          ),
        );
        expect(partialRetryFailure.message).toContain("partial checklist snapshot");
        expect((yield* readTeamScratchpad(threadId)).checklist).toEqual(items);
      }).pipe(Effect.provide(makeLayer(threadId, false)));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { mode: "stale_conflict", expectedRevision: "stale", error: "revision_conflict" },
  {
    mode: "missing_revision",
    expectedRevision: undefined,
    error: "expected_revision_required",
  },
  {
    mode: "reconciled_partial_conflict",
    expectedRevision: undefined,
    error: "revision_conflict",
  },
] as const)(
  "ec_checklist bounds $mode error responses within acpRegistry 7,680-byte inline cap",
  ({ mode, expectedRevision, error }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-acp-reg-err-" }),
          ),
        );
        const threadId = ThreadId.make(`thread-checklist-acp-err-${mode}`);
        const shell: OrchestrationV2ThreadShell = {
          ...liveThreadShell(threadId),
          providerInstanceId: ProviderInstanceId.make("acpRegistry"),
        };
        const makeLayer = makeCallerLayer({ [threadId]: shell }, configLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(threadId);
          // 16 pending items * 435 chars exceeds 7,680B while staying under 8,192B (previously unfiltered ~8,099B).
          const items = Array.from({ length: 16 }, (_, index) => ({
            id: `reg-item-${String(index).padStart(2, "0")}`,
            text: "a".repeat(435),
            status: "pending" as const,
          }));
          const seeded = yield* mutateTeamChecklist(scope, { action: "set", items });

          let submitRevision: string | undefined = expectedRevision;
          let expectedCurrentRevision = seeded.revision;
          if (mode === "reconciled_partial_conflict") {
            const p1 = (yield* lastResult(
              toolkit.handle("ec_checklist", { action: "read", offset: 0, limit: 8 }),
            ))!;
            const p2 = (yield* lastResult(
              toolkit.handle("ec_checklist", { action: "read", offset: 8, limit: 8 }),
            ))!;
            expect(p1.revision).toMatch(/:partial$/);
            expect(p2.note).toContain("All items at this revision have been read");
            submitRevision = p2.revision;

            const advanced = yield* mutateTeamChecklist(scope, {
              action: "update_item",
              id: "reg-item-00",
              text: "Updated concurrently before retry",
            });
            expectedCurrentRevision = advanced.revision;
          }

          const failure = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "set",
                items: [{ id: "replacement", text: "Replace checklist" }],
                ...(submitRevision === undefined ? {} : { expectedRevision: submitRevision }),
              }),
            ),
          );
          expect(Buffer.byteLength(JSON.stringify(failure), "utf8")).toBeLessThanOrEqual(7_680);
          const payload = JSON.parse(failure.message.slice(failure.message.indexOf("{")));
          expect(payload).toMatchObject({
            error,
            currentRevision: `${expectedCurrentRevision}:partial`,
            ...(submitRevision === undefined ? {} : { expectedRevision: submitRevision }),
            truncated: true,
            totalItems: 16,
          });
          expect(payload.omittedItemCount).toBe(16 - payload.items.length);
          expect(payload.omittedItemCount).toBeGreaterThan(0);
          expect(payload.note).toContain('ec_checklist(action="read", offset=');
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { label: "acpRegistry 7,680B", providerInstanceId: "acpRegistry", count: 120, capBytes: 7_680 },
  { label: "universal 16,384B", providerInstanceId: "codex", count: 250, capBytes: 16_384 },
] as const)(
  "ec_checklist bounds ambiguous and oversized validation errors within $label",
  ({ count, capBytes, providerInstanceId }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-ambiguous-cap-" }),
          ),
        );
        const threadId = ThreadId.make(`thread-checklist-ambiguous-${providerInstanceId}`);
        const shell: OrchestrationV2ThreadShell = {
          ...liveThreadShell(threadId),
          providerInstanceId: ProviderInstanceId.make(providerInstanceId),
        };
        const makeLayer = makeCallerLayer({ [threadId]: shell }, configLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(threadId);
          const items = Array.from({ length: count }, (_, index) => ({
            id: `id-${String(index).padStart(3, "0")}-${"a".repeat(57)}`,
            text: `Review step ${index}`,
            status: "pending" as const,
            ...(index > 0 ? { parentId: `id-000-${"a".repeat(57)}` } : {}),
          }));
          yield* mutateTeamChecklist(scope, { action: "set", items });
          const beforeRaw = yield* fs.readFileString(scope.checklistPath);

          const ambiguous = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "update",
                text: "Review",
                status: "completed",
              }),
            ),
          );
          expect(ambiguous.code).toBe("invalid_request");
          expect(Buffer.byteLength(JSON.stringify(ambiguous), "utf8")).toBeLessThanOrEqual(
            capBytes,
          );
          expect(ambiguous.message).toContain("Ambiguous");
          expect(ambiguous.message).toContain(`matched ${count} items`);
          expect(ambiguous.message).toContain(items[0]!.id);
          expect(ambiguous.message).not.toContain(items.at(-1)!.id);
          const omittedMatch = ambiguous.message.match(/and (\d+) more omitted/);
          expect(omittedMatch).not.toBeNull();
          const omittedCount = Number(omittedMatch![1]);
          expect(omittedCount).toBeGreaterThan(0);
          expect(omittedCount).toBeLessThan(count);
          expect(items.filter((item) => ambiguous.message.includes(item.id)).length).toBe(
            count - omittedCount,
          );
          expect(yield* fs.readFileString(scope.checklistPath)).toBe(beforeRaw);

          const incompleteChildren = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "update_item",
                id: items[0]!.id,
                status: "completed",
              }),
            ),
          );
          expect(incompleteChildren.code).toBe("invalid_request");
          expect(Buffer.byteLength(JSON.stringify(incompleteChildren), "utf8")).toBeLessThanOrEqual(
            capBytes,
          );
          expect(incompleteChildren.message).toContain("child subtasks are not completed");
          expect(incompleteChildren.message.endsWith("...[truncated]")).toBe(true);
          expect(yield* fs.readFileString(scope.checklistPath)).toBe(beforeRaw);
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_checklist rejects replacing a capped or paged snapshot", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const configLayer = Layer.succeedContext(
        yield* Layer.build(ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-page-" })),
      );
      const threadId = ThreadId.make("thread-checklist-page");
      const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        const scope = yield* teamScratchpadScope(threadId);
        const items = Array.from({ length: 40 }, (_, index) => ({
          id: `item-${index}`,
          text: "x".repeat(500),
          status: "pending" as const,
        }));
        yield* mutateTeamChecklist(scope, { action: "set", items });
        const read = (params: { id?: string; offset?: number; limit?: number } = {}) =>
          lastResult(toolkit.handle("ec_checklist", { action: "read", ...params }));
        const partial = (yield* read())!;
        const replacement = yield* expectMcpFailure(
          lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: partial.items.map(({ id, text, status }) => ({ id, text, status })),
              expectedRevision: partial.revision,
            }),
          ),
        );
        expect(replacement.message).toContain("partial checklist snapshot");
        expect((yield* readTeamScratchpad(threadId)).checklist).toEqual(items);
        expect(partial).toMatchObject({ truncated: true, totalItems: 40 });
        expect(partial.revision).toMatch(/:partial$/);
        expect(Buffer.byteLength(JSON.stringify(partial))).toBeLessThanOrEqual(16_384);
        const omitted = partial.omittedItemIds![0]!;
        const offset = items.findIndex((item) => item.id === omitted);
        expect(offset).toBeGreaterThanOrEqual(0);
        const byId = yield* read({ id: omitted });
        expect(byId).toEqual({
          revision: expect.stringMatching(/:partial$/),
          items: [items[offset]],
        });
        const byOffset = yield* read({ offset, limit: 1 });
        expect(byOffset).toMatchObject({ truncated: true, totalItems: 40, items: [items[offset]] });
        expect(byOffset?.revision).toMatch(/:partial$/);
      }).pipe(Effect.provide(makeLayer(threadId, false)));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist retains prefix of a 90-file active item and recovers every path via detailField paging",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-detail-page-" }),
          ),
        );
        const threadId = ThreadId.make("thread-checklist-detail-page");
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(threadId);
          const files = Array.from(
            { length: 90 },
            (_, index) =>
              `src/features/item-${String(index).padStart(2, "0")}/${"segment-".repeat(20)}file.ts`,
          );
          yield* mutateTeamChecklist(scope, {
            action: "set",
            items: [
              {
                id: "big",
                text: "Verify large file list",
                status: "in_progress",
                files,
                verifyCmd: "vp test run src/features/index.test.ts",
                acceptanceCriteria: "All files checked",
              },
            ],
          });

          const targeted = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", id: "big" }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(targeted), "utf8")).toBeLessThanOrEqual(16_384);
          expect(targeted.revision).toMatch(/:partial$/);
          expect(targeted.truncated).toBe(true);
          expect(targeted.detailTotal).toBe(files.length + 2);
          const retainedFiles = targeted.items[0]?.files ?? [];
          expect(retainedFiles.length).toBeGreaterThan(50);
          expect(retainedFiles.length).toBeLessThan(files.length);
          expect(retainedFiles).toEqual(files.slice(0, retainedFiles.length));
          expect(targeted.nextDetailOffset).toBe(retainedFiles.length + 2);

          const recoveredFromInitial = [...retainedFiles];
          let nextOffset: number | undefined = targeted.nextDetailOffset;
          for (let pageIndex = 0; pageIndex < 20 && nextOffset !== undefined; pageIndex++) {
            const currentOffset: number = nextOffset;
            const page = (yield* lastResult(
              toolkit.handle("ec_checklist", {
                action: "read",
                id: "big",
                offset: currentOffset,
              }),
            ))!;
            expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(16_384);
            expect(page.revision).toMatch(/:partial$/);
            expect(page.truncated).toBe(true);
            expect(page.detailTotal).toBe(files.length + 2);
            recoveredFromInitial.push(...(page.items[0]?.files ?? []));
            nextOffset = page.nextDetailOffset;
          }
          expect(nextOffset).toBeUndefined();
          expect(recoveredFromInitial).toEqual(files);

          const recoveredFromZero: string[] = [];
          let offset: number | undefined = 0;
          for (let pageIndex = 0; pageIndex < 20 && offset !== undefined; pageIndex++) {
            const currentOffset: number = offset;
            const page = (yield* lastResult(
              toolkit.handle("ec_checklist", {
                action: "read",
                id: "big",
                offset: currentOffset,
              }),
            ))!;
            expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(16_384);
            expect(page.revision).toMatch(/:partial$/);
            expect(page.truncated).toBe(true);
            expect(page.detailTotal).toBe(files.length + 2);
            recoveredFromZero.push(...(page.items[0]?.files ?? []));
            offset = page.nextDetailOffset;
          }
          expect(offset).toBeUndefined();
          expect(recoveredFromZero).toEqual(files);

          // Blocker 3: mismatched filters apply before choosing detail paging even when cursor is present.
          const mismatchedOnlyCompleted = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "read",
              id: "big",
              offset: 1,
              onlyCompleted: true,
            }),
          ))!;
          expect(mismatchedOnlyCompleted.items).toEqual([]);
          const mismatchedStatus = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "read",
              id: "big",
              offset: 1,
              status: "pending",
            }),
          ))!;
          expect(mismatchedStatus.items).toEqual([]);
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist keeps detail cursors on long IDs / limit reads and bounds oversized single evidence entries",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-detail-edge-" }),
          ),
        );
        const threadId = ThreadId.make("thread-checklist-detail-edge");
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(threadId);
          const longId = "i".repeat(64);
          const exactBoundaryFiles = Array.from(
            { length: 90 },
            (_, index) => `src/b-${String(index).padStart(2, "0")}/${"x".repeat(167)}.ts`,
          );
          const oversizeItemId = "oversize-evidence";
          const secondEvidence = {
            kind: "lint" as const,
            passed: true,
            summary: "Lint clean",
            recordedAt: isoAtOffsetMs(2000),
          };
          yield* mutateTeamChecklist(scope, {
            action: "set",
            items: [
              {
                id: longId,
                text: "Boundary check",
                status: "in_progress",
                files: exactBoundaryFiles,
              },
              {
                id: oversizeItemId,
                text: "Evidence overflow",
                status: "pending",
                verificationEvidence: [
                  {
                    kind: "test",
                    passed: true,
                    summary: "Oversized test receipt",
                    receiptId: "r".repeat(17_000),
                    recordedAt: isoAtOffsetMs(1000),
                  },
                  secondEvidence,
                ],
              },
            ],
          });

          // Blocker 2: both bare read and limit=1 preserve detailTotal + nextDetailOffset on tight long-ID read.
          for (const params of [
            { action: "read" as const, id: longId },
            { action: "read" as const, id: longId, limit: 1 },
          ]) {
            const initial = (yield* lastResult(toolkit.handle("ec_checklist", params)))!;
            expect(Buffer.byteLength(JSON.stringify(initial), "utf8")).toBeLessThanOrEqual(16_384);
            expect(initial.detailTotal).toBe(exactBoundaryFiles.length);
            expect(initial.nextDetailOffset).toBe(initial.items[0]?.files?.length);

            const recovered = [...(initial.items[0]?.files ?? [])];
            let cursor: number | undefined = initial.nextDetailOffset;
            for (let step = 0; step < 20 && cursor !== undefined; step++) {
              const offsetArg: number = cursor;
              const page = (yield* lastResult(
                toolkit.handle("ec_checklist", {
                  action: "read",
                  id: longId,
                  offset: offsetArg,
                }),
              ))!;
              expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(16_384);
              recovered.push(...(page.items[0]?.files ?? []));
              cursor = page.nextDetailOffset;
            }
            expect(cursor).toBeUndefined();
            expect(recovered).toEqual(exactBoundaryFiles);
          }

          // Blocker 1: oversized 17,000-char receiptId page stays <= 16_384 and advances to second entry.
          const firstEvidencePage = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "read",
              id: oversizeItemId,
              offset: 0,
            }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(firstEvidencePage), "utf8")).toBeLessThanOrEqual(
            16_384,
          );
          expect(firstEvidencePage.detailTotal).toBe(2);
          expect(firstEvidencePage.nextDetailOffset).toBe(1);
          const boundedReceipt = firstEvidencePage.items[0]?.verificationEvidence?.[0]?.receiptId;
          expect(boundedReceipt).toContain("...[truncated]");

          const secondEvidencePage = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "read",
              id: oversizeItemId,
              offset: firstEvidencePage.nextDetailOffset!,
            }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(secondEvidencePage), "utf8")).toBeLessThanOrEqual(
            16_384,
          );
          expect(secondEvidencePage.nextDetailOffset).toBeUndefined();
          expect(secondEvidencePage.note).not.toContain(
            "All items at this revision have been read",
          );
          expect(secondEvidencePage.items[0]?.verificationEvidence).toEqual([secondEvidence]);

          for (const action of ["set", "clear"] as const) {
            const blocked = yield* expectMcpFailure(
              lastResult(
                toolkit.handle("ec_checklist", {
                  action,
                  ...(action === "set" ? { items: [{ id: "replaced", text: "Blocked" }] } : {}),
                  expectedRevision: secondEvidencePage.revision,
                }),
              ),
            );
            expect(blocked.message).toContain("partial checklist snapshot");
          }
          expect((yield* readTeamScratchpad(threadId)).checklist.map((item) => item.id)).toEqual([
            longId,
            oversizeItemId,
          ]);
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist terminates offset=0 cursor loops without truncating 16,100-char receiptId and recovers multibyte scalars/capExtensions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-multibyte-" }),
          ),
        );
        const threadId = ThreadId.make("thread-checklist-multibyte");
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
        const boundaryReceiptId = "r".repeat(16_100);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(threadId);
          // Exact 2-item fixture with 16,100-char receiptId preserves full receiptId on offset=0 page.
          yield* mutateTeamChecklist(scope, {
            action: "set",
            items: [
              { id: "sibling", text: "Sibling item", status: "pending" },
              {
                id: "boundary-evidence",
                text: "Boundary receipt",
                status: "pending",
                verificationEvidence: [
                  {
                    kind: "test",
                    passed: true,
                    summary: "Boundary summary",
                    receiptId: boundaryReceiptId,
                    recordedAt: isoAtOffsetMs(1000),
                  },
                ],
              },
            ],
          });

          const boundaryInitial = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", id: "boundary-evidence" }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(boundaryInitial), "utf8")).toBeLessThanOrEqual(
            16_384,
          );
          expect(boundaryInitial.nextDetailOffset).toBeUndefined();
          expect(boundaryInitial.items[0]?.verificationEvidence?.[0]?.receiptId).toBe(
            boundaryReceiptId,
          );

          const boundaryPage = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "read",
              id: "boundary-evidence",
              offset: 0,
            }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(boundaryPage), "utf8")).toBeLessThanOrEqual(
            16_384,
          );
          expect(boundaryPage.nextDetailOffset).toBeUndefined();
          expect(boundaryPage.items[0]?.verificationEvidence?.[0]?.receiptId).toBe(
            boundaryReceiptId,
          );

          // Scalar recovery: 6,000B verifyCmd + 12,000B acceptanceCriteria both recover <= 16,384B.
          const verifyCmd = "い".repeat(2_000);
          const acceptanceCriteria = "あ".repeat(4_000);
          yield* mutateTeamChecklist(scope, {
            action: "add_item",
            text: "Multibyte scalar details",
            status: "in_progress",
            verifyCmd,
            acceptanceCriteria,
          });
          const scalarId = (yield* readTeamScratchpad(threadId)).checklist.at(-1)!.id;
          const scalarInitial = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", id: scalarId }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(scalarInitial), "utf8")).toBeLessThanOrEqual(
            16_384,
          );
          expect(scalarInitial.detailTotal).toBe(2);
          let recoveredVerifyCmd = scalarInitial.items[0]?.verifyCmd;
          let recoveredCriteria = scalarInitial.items[0]?.acceptanceCriteria;
          let cursor: number | undefined = scalarInitial.nextDetailOffset;
          expect(cursor).toBeDefined();
          for (let step = 0; step < 5 && cursor !== undefined; step++) {
            const offsetArg: number = cursor;
            const page = (yield* lastResult(
              toolkit.handle("ec_checklist", {
                action: "read",
                id: scalarId,
                offset: offsetArg,
              }),
            ))!;
            expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(16_384);
            recoveredVerifyCmd ??= page.items[0]?.verifyCmd;
            recoveredCriteria ??= page.items[0]?.acceptanceCriteria;
            cursor = page.nextDetailOffset;
          }
          expect(cursor).toBeUndefined();
          expect(recoveredVerifyCmd).toBe(verifyCmd);
          expect(recoveredCriteria).toBe(acceptanceCriteria);
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist pages oversized capExtensions history individually under 16,384 bytes",
  () =>
    Effect.gen(function* () {
      const { asLead, configLayer, leadId } = yield* checklistCapFixture();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scope = yield* teamScratchpadScope(leadId).pipe(Effect.provide(configLayer));
      const metaPath = path.join(scope.dir, "checklist-meta.json");
      const expectedExtensions = Array.from({ length: 6 }, (_, index) => ({
        recordedAt: isoAtOffsetMs(index * 1000),
        reason: `${String(index)}:${"あ".repeat(998)}`,
        reviewIncrement: 2,
        fixIncrement: 1,
      }));
      const existingMeta = JSON.parse(yield* fs.readFileString(metaPath)) as {
        version: number;
        items: Record<string, Record<string, unknown>>;
      };
      existingMeta.items.target = {
        ...existingMeta.items.target,
        capExtensions: expectedExtensions,
      };
      yield* fs.writeFileString(metaPath, JSON.stringify(existingMeta, null, 2));

      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        const initial = (yield* lastResult(
          toolkit.handle("ec_checklist", { action: "read", id: "target" }),
        ))!;
        expect(Buffer.byteLength(JSON.stringify(initial), "utf8")).toBeLessThanOrEqual(16_384);
        expect(initial.revision).toMatch(/:partial$/);
        expect(initial.truncated).toBe(true);
        const collected = [...(initial.items[0]?.capExtensions ?? [])];
        expect(collected.length).toBeLessThan(expectedExtensions.length);
        let cursor: number | undefined = initial.nextDetailOffset;
        expect(cursor).toBeDefined();
        for (let step = 0; step < 10 && cursor !== undefined; step++) {
          const offsetArg: number = cursor;
          const page = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", id: "target", offset: offsetArg }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(16_384);
          collected.push(...(page.items[0]?.capExtensions ?? []));
          cursor = page.nextDetailOffset;
        }
        expect(cursor).toBeUndefined();
        expect(collected).toEqual(expectedExtensions);
      }).pipe(Effect.provide(asLead));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist preserves a small newly mutated target ahead of an oversized unrelated in_progress item",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-primary-target-" }),
          ),
        );
        const threadId = ThreadId.make("thread-checklist-primary-target");
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(threadId);
          const largeFiles = Array.from(
            { length: 85 },
            (_, index) =>
              `src/unrelated/mod-${String(index).padStart(2, "0")}/${"segment-".repeat(20)}file.ts`,
          );
          yield* mutateTeamChecklist(scope, {
            action: "set",
            items: [
              {
                id: "large-active",
                text: "Existing active work",
                status: "in_progress",
                files: largeFiles,
              },
            ],
          });

          const added = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "add_item",
              text: "Newly added target",
              files: ["src/small-target.ts"],
              verifyCmd: "vp test run src/small-target.test.ts",
              acceptanceCriteria: "Retains full target metadata",
            }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(added), "utf8")).toBeLessThanOrEqual(16_384);
          expect(added.items.find((item) => item.text === "Newly added target")).toMatchObject({
            text: "Newly added target",
            status: "pending",
            files: ["src/small-target.ts"],
            verifyCmd: "vp test run src/small-target.test.ts",
            acceptanceCriteria: "Retains full target metadata",
          });
          expect(
            added.items.find((item) => item.id === "large-active")?.files?.length ?? 0,
          ).toBeLessThan(largeFiles.length);
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist preserves updated item metadata when action=update resolves a unique substring selector",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-substring-update-" }),
          ),
        );
        const threadId = ThreadId.make("thread-checklist-substring-update");
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(threadId);
          yield* mutateTeamChecklist(scope, {
            action: "set",
            items: [
              {
                id: "item-startup",
                text: "Verify startup lessons",
                status: "in_progress",
                files: ["src/startup.ts"],
                verifyCmd: "vp test run startup",
              },
              {
                id: "item-other",
                text: "Other pending step",
                status: "pending",
                files: ["src/other.ts"],
              },
            ],
          });

          const byTextSubstring = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update",
              text: "startup",
              status: "pending",
            }),
          ))!;
          expect(byTextSubstring.items.find((item) => item.id === "item-startup")).toEqual({
            id: "item-startup",
            text: "Verify startup lessons",
            status: "pending",
            files: ["src/startup.ts"],
            verifyCmd: "vp test run startup",
          });
          expect(byTextSubstring.items.find((item) => item.id === "item-other")).toEqual({
            id: "item-other",
            text: "Other pending step",
            status: "pending",
          });

          const byIdSubstringRename = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update",
              id: "startup",
              text: "Verify startup lessons renamed",
              status: "pending",
            }),
          ))!;
          expect(byIdSubstringRename.items.find((item) => item.id === "item-startup")).toEqual({
            id: "item-startup",
            text: "Verify startup lessons renamed",
            status: "pending",
            files: ["src/startup.ts"],
            verifyCmd: "vp test run startup",
          });
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist bounds oversized persisted Markdown item labels within 16,384 bytes on targeted reads and detail paging",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-oversized-md-" }),
          ),
        );
        const plainThreadId = ThreadId.make("thread-checklist-oversized-md-plain");
        const filesThreadId = ThreadId.make("thread-checklist-oversized-md-files");
        const makeLayer = makeCallerLayer(
          {
            [plainThreadId]: liveThreadShell(plainThreadId),
            [filesThreadId]: liveThreadShell(filesThreadId),
          },
          configLayer,
        );

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(plainThreadId);
          yield* fs.makeDirectory(scope.dir, { recursive: true });
          const plainItem = {
            id: "oversized-plain",
            text: "x".repeat(17_500),
            status: "pending" as const,
          };
          yield* fs.writeFileString(
            scope.checklistPath,
            serializeScratchpad({ checklist: [plainItem], notes: "" }),
          );

          const plainBare = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", id: "oversized-plain" }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(plainBare), "utf8")).toBeLessThanOrEqual(16_384);
          expect(plainBare.revision).toMatch(/:partial$/);
          expect(plainBare.truncated).toBe(true);

          const plainPaged = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", id: "oversized-plain", offset: 0 }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(plainPaged), "utf8")).toBeLessThanOrEqual(16_384);
          expect(plainPaged.revision).toMatch(/:partial$/);
          expect(plainPaged.truncated).toBe(true);
          expect(plainPaged.note).not.toContain("All items at this revision have been read");
          expect(plainPaged.items).toHaveLength(1);
          expect(plainPaged.items[0]?.id).toBe("oversized-plain");
          expect(plainPaged.items[0]?.text.endsWith("...[truncated]")).toBe(true);

          for (const action of ["set", "clear"] as const) {
            const blocked = yield* expectMcpFailure(
              lastResult(
                toolkit.handle("ec_checklist", {
                  action,
                  ...(action === "set" ? { items: [{ id: "replaced", text: "Blocked" }] } : {}),
                  expectedRevision: plainPaged.revision,
                }),
              ),
            );
            expect(blocked.message).toContain("partial checklist snapshot");
          }
          expect((yield* readTeamScratchpad(plainThreadId)).checklist).toEqual([plainItem]);
        }).pipe(Effect.provide(makeLayer(plainThreadId, false)));

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(filesThreadId);
          yield* fs.makeDirectory(scope.dir, { recursive: true });
          const filesItem = {
            id: "oversized-files",
            text: "y".repeat(17_500),
            status: "pending" as const,
            files: ["src/a.ts", "src/b.ts"],
          };
          yield* fs.writeFileString(
            scope.checklistPath,
            serializeScratchpad({ checklist: [filesItem], notes: "" }),
          );

          const filesBare = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", id: "oversized-files" }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(filesBare), "utf8")).toBeLessThanOrEqual(16_384);
          expect(filesBare.nextDetailOffset).toBe(0);

          const filesPaged = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", id: "oversized-files", offset: 0 }),
          ))!;
          expect(Buffer.byteLength(JSON.stringify(filesPaged), "utf8")).toBeLessThanOrEqual(16_384);
          expect(filesPaged.nextDetailOffset).toBeUndefined();
          expect(filesPaged.note).not.toContain("All items at this revision have been read");
          expect(filesPaged.items).toHaveLength(1);
          expect(filesPaged.items[0]?.id).toBe("oversized-files");
          expect(filesPaged.items[0]?.text.endsWith("...[truncated]")).toBe(true);
          expect(filesPaged.items[0]?.files).toEqual(["src/a.ts", "src/b.ts"]);

          for (const action of ["set", "clear"] as const) {
            const blocked = yield* expectMcpFailure(
              lastResult(
                toolkit.handle("ec_checklist", {
                  action,
                  ...(action === "set" ? { items: [{ id: "replaced", text: "Blocked" }] } : {}),
                  expectedRevision: filesPaged.revision,
                }),
              ),
            );
            expect(blocked.message).toContain("partial checklist snapshot");
          }
          expect((yield* readTeamScratchpad(filesThreadId)).checklist).toEqual([filesItem]);
        }).pipe(Effect.provide(makeLayer(filesThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist caps a 100x100 bulk set mutation without quadratic JSON re-serialization",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-bulk-set-cap-" }),
          ),
        );
        const threadId = ThreadId.make("thread-checklist-bulk-set-cap");
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const scope = yield* teamScratchpadScope(threadId);
          const bulkItems = Array.from({ length: 100 }, (_, itemIndex) => ({
            id: `item-${String(itemIndex).padStart(2, "0")}`,
            text: `Bulk task ${itemIndex}`,
            status: "pending" as const,
            files: Array.from(
              { length: 100 },
              (__, fileIndex) =>
                `src/pkg-${String(itemIndex).padStart(2, "0")}/mod-${String(fileIndex).padStart(2, "0")}/${"a".repeat(42)}.ts`,
            ),
          }));

          const stringifySpy = vi.spyOn(JSON, "stringify");
          const { bulkResult, stringifyCalls, totalSerializedChars } = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: bulkItems,
            }),
          ).pipe(
            Effect.map((result) => {
              let serialized = 0;
              for (const entry of stringifySpy.mock.results) {
                if (entry.type === "return" && typeof entry.value === "string") {
                  serialized += entry.value.length;
                }
              }
              return {
                bulkResult: result,
                stringifyCalls: stringifySpy.mock.calls.length,
                totalSerializedChars: serialized,
              };
            }),
            Effect.ensuring(Effect.sync(() => stringifySpy.mockRestore())),
          );

          expect(Buffer.byteLength(JSON.stringify(bulkResult), "utf8")).toBeLessThanOrEqual(16_384);
          expect(bulkResult?.revision).toMatch(/:partial$/);
          expect(bulkResult?.truncated).toBe(true);
          expect(bulkResult?.totalItems).toBe(100);
          expect(bulkResult?.items.length ?? 0).toBeGreaterThan(0);
          expect(stringifyCalls).toBeLessThan(2_000);
          expect(totalSerializedChars).toBeLessThan(10_000_000);

          const stored = yield* readTeamChecklist(scope);
          expect(stored.items.map(({ id, files }) => ({ id, files }))).toEqual(
            bulkItems.map(({ id, files }) => ({ id, files })),
          );
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist authorizes bulk set and clear after reconciling all items of one unchanged revision",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-bulk-reconcile-" }),
          ),
        );
        const threadId = ThreadId.make("thread-checklist-bulk-reconcile");
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const items = Array.from({ length: 40 }, (_, index) => ({
            id: `item-${index}`,
            text: `Reconcile step ${index}: ${"detail ".repeat(65)}`,
            status: "pending" as const,
            ...(index === 39 ? { files: ["src/final.ts"] } : {}),
          }));
          yield* lastResult(toolkit.handle("ec_checklist", { action: "set", items }));

          const page1 = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 0, limit: 15 }),
          ))!;
          expect(page1.revision).toMatch(/:partial$/);
          expect(page1.items).toHaveLength(15);

          for (const action of ["set", "clear"] as const) {
            const rejected = yield* expectMcpFailure(
              lastResult(
                toolkit.handle("ec_checklist", {
                  action,
                  ...(action === "set" ? { items: [items[0]!] } : {}),
                  expectedRevision: page1.revision,
                }),
              ),
            );
            expect(rejected.message).toContain("partial checklist snapshot");
          }

          // Paging 0..29 on R1, then mutating mid-paging (R2) invalidates earlier pages.
          yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 15, limit: 15 }),
          );
          const midEdit = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: "item-0",
              text: "Updated mid-paging",
            }),
          ))!;
          const page3AtNewRev = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 30, limit: 10 }),
          ))!;
          expect(page3AtNewRev.revision).toBe(midEdit.revision);
          const midRevMismatch = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "set",
                items: [{ id: "replacement", text: "Should wait for full R2" }],
                expectedRevision: page3AtNewRev.revision,
              }),
            ),
          );
          expect(midRevMismatch.message).toContain("partial checklist snapshot");

          // Read every page AND the slimmed pending metadata item (item-39) at unchanged R2.
          yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 0, limit: 15 }),
          );
          yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 15, limit: 15 }),
          );
          const slimPage3 = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 30, limit: 10 }),
          ))!;
          expect(slimPage3.note).not.toContain("All items at this revision have been read");
          const item39Full = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", id: "item-39" }),
          ))!;
          expect(item39Full.items[0]?.files).toEqual(["src/final.ts"]);

          // An intervening write after full R2 reconciliation makes R2's reconciled token fail with revision_conflict.
          yield* lastResult(
            toolkit.handle("ec_checklist", { action: "update_item", id: "item-39", files: [] }),
          );
          const staleConflict = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "set",
                items: [{ id: "new-1", text: "Should conflict on stale reconciled R2" }],
                expectedRevision: slimPage3.revision,
              }),
            ),
          );
          expect(staleConflict.message).toContain('"error":"revision_conflict"');

          // Reconcile the post-edit revision across all pages (item-39 now fits inline without separate id read).
          yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 0, limit: 15 }),
          );
          yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 15, limit: 15 }),
          );
          const r3FinalPage = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 30, limit: 10 }),
          ))!;
          expect(r3FinalPage.note).toContain("All items at this revision have been read");

          // Another intervening write after R3 reconciliation also yields revision_conflict.
          const r4Edit = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: "item-1",
              text: "Updated after reconciliation",
            }),
          ))!;
          const conflict = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "set",
                items: [{ id: "new-1", text: "Replaced cleanly" }],
                expectedRevision: r3FinalPage.revision,
              }),
            ),
          );
          expect(conflict.message).toContain('"error":"revision_conflict"');

          // Reconcile R4 cleanly through ec_checklist pages and authorize both set and clear.
          yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 0, limit: 15 }),
          );
          yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 15, limit: 15 }),
          );
          const r4FinalPage = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 30, limit: 10 }),
          ))!;
          expect(r4FinalPage.revision).toBe(r4Edit.revision);
          expect(r4FinalPage.note).toContain("All items at this revision have been read");

          const replaced = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              expectedRevision: r4FinalPage.revision,
              items: Array.from({ length: 40 }, (_, index) => ({
                id: `next-${index}`,
                text: `Next step ${index}: ${"detail ".repeat(65)}`,
                status: "pending" as const,
              })),
            }),
          ))!;
          expect(replaced.revision).toMatch(/:partial$/);

          yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 0, limit: 15 }),
          );
          yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 15, limit: 15 }),
          );
          const replacedFinal = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read", offset: 30, limit: 10 }),
          ))!;
          expect(replacedFinal.note).toContain("All items at this revision have been read");

          const cleared = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "clear",
              expectedRevision: replacedFinal.revision,
            }),
          ))!;
          expect(cleared.items).toEqual([]);
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist isolates partial reconciliation across concurrent callers and direct store write generations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-gen-reconcile-" }),
          ),
        );
        const leadId = ThreadId.make("thread-checklist-gen-lead");
        const childId = ThreadId.make("thread-checklist-gen-child");
        const leadShell = liveThreadShell(leadId);
        const childShell = {
          ...liveThreadShell(childId),
          lineage: {
            rootThreadId: leadId,
            parentThreadId: leadId,
            relationshipToParent: "subagent" as const,
            sideChat: false,
          },
        };
        const makeLayer = makeCallerLayer(
          { [leadId]: leadShell, [childId]: childShell },
          configLayer,
        );
        const leadLayer = makeLayer(leadId, false);
        const childLayer = makeLayer(childId, true);

        const makeItems = (prefix: string) =>
          Array.from({ length: 40 }, (_, index) => ({
            id: `${prefix}-${index}`,
            text: `${prefix} step ${index}: ${"detail ".repeat(65)}`,
            status: "pending" as const,
          }));
        const initialItems = makeItems("item");
        const callerBItems = makeItems("other");

        const readPages = (
          offsets: ReadonlyArray<{ readonly offset: number; readonly limit: number }>,
        ) =>
          Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            const pages = yield* Effect.forEach(offsets, ({ offset, limit }) =>
              lastResult(toolkit.handle("ec_checklist", { action: "read", offset, limit })),
            );
            return pages.at(-1)!;
          });

        const allOffsets = [
          { offset: 0, limit: 15 },
          { offset: 15, limit: 15 },
          { offset: 30, limit: 10 },
        ] as const;

        const seed = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "set", items: initialItems }),
          ))!;
        }).pipe(Effect.provide(leadLayer));
        const r1Base = seed.revision.replace(/:partial$/, "");

        // Scenario A: Caller A reconciles R1, Caller B sets R2, Caller A gets revision_conflict (set & clear).
        const leadPageR1 = yield* readPages(allOffsets).pipe(Effect.provide(leadLayer));
        expect(leadPageR1.note).toContain("All items at this revision have been read");
        const childPageR1 = yield* readPages(allOffsets).pipe(Effect.provide(childLayer));
        expect(childPageR1.note).toContain("All items at this revision have been read");

        const childSetR2 = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              expectedRevision: childPageR1.revision,
              items: callerBItems,
            }),
          ))!;
        }).pipe(Effect.provide(childLayer));
        expect(childSetR2.revision).not.toBe(leadPageR1.revision);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          for (const action of ["set", "clear"] as const) {
            const conflict = yield* expectMcpFailure(
              lastResult(
                toolkit.handle("ec_checklist", {
                  action,
                  ...(action === "set" ? { items: [{ id: "stale", text: "Conflict" }] } : {}),
                  expectedRevision: leadPageR1.revision,
                }),
              ),
            );
            expect(conflict.message).toContain('"error":"revision_conflict"');
          }
        }).pipe(Effect.provide(leadLayer));

        // Scenario B: Caller B restores R1 via set -> Caller A's stale R1:partial stays unreconciled.
        const childPageR2 = yield* readPages(allOffsets).pipe(Effect.provide(childLayer));
        const restoredByB = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              expectedRevision: childPageR2.revision,
              items: initialItems,
            }),
          ))!;
        }).pipe(Effect.provide(childLayer));
        expect(restoredByB.revision.replace(/:partial$/, "")).toBe(r1Base);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          for (const action of ["set", "clear"] as const) {
            const staleGen = yield* expectMcpFailure(
              lastResult(
                toolkit.handle("ec_checklist", {
                  action,
                  ...(action === "set" ? { items: [{ id: "restored", text: "Blocked" }] } : {}),
                  expectedRevision: leadPageR1.revision,
                }),
              ),
            );
            expect(staleGen.message).toContain("partial checklist snapshot");
          }
        }).pipe(Effect.provide(leadLayer));

        // Scenario C: Caller A reconciles new generation, Caller B clears -> Caller A gets revision_conflict.
        const leadReconciledRestored = yield* readPages(allOffsets).pipe(Effect.provide(leadLayer));
        expect(leadReconciledRestored.note).toContain("All items at this revision have been read");
        const childReconciledRestored = yield* readPages(allOffsets).pipe(
          Effect.provide(childLayer),
        );
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const cleared = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "clear",
              expectedRevision: childReconciledRestored.revision,
            }),
          ))!;
          expect(cleared.items).toEqual([]);
        }).pipe(Effect.provide(childLayer));

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const conflictAfterClear = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "set",
                items: [{ id: "after-clear", text: "Should hit conflict" }],
                expectedRevision: leadReconciledRestored.revision,
              }),
            ),
          );
          expect(conflictAfterClear.message).toContain('"error":"revision_conflict"');
        }).pipe(Effect.provide(leadLayer));

        // Scenario D: Direct store write and restoration mid-paging and post-reconciliation invalidate old generations.
        const scope = yield* teamScratchpadScope(leadId).pipe(Effect.provide(configLayer));
        const directSeed = yield* mutateTeamChecklist(scope, {
          action: "set",
          items: initialItems,
        });

        yield* readPages(allOffsets.slice(0, 2)).pipe(Effect.provide(leadLayer));
        const directBounce = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "item-0",
          text: "Direct store write",
        });
        expect(directBounce.revision).not.toBe(directSeed.revision);
        const directRestore = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "item-0",
          text: initialItems[0]!.text,
        });
        expect(directRestore.revision).toBe(directSeed.revision);

        const postRestorePage3 = yield* readPages(allOffsets.slice(2)).pipe(
          Effect.provide(leadLayer),
        );
        expect(postRestorePage3.note).not.toContain("All items at this revision have been read");

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          for (const action of ["set", "clear"] as const) {
            const rejected = yield* expectMcpFailure(
              lastResult(
                toolkit.handle("ec_checklist", {
                  action,
                  ...(action === "set" ? { items: [{ id: "mid", text: "Blocked" }] } : {}),
                  expectedRevision: postRestorePage3.revision,
                }),
              ),
            );
            expect(rejected.message).toContain("partial checklist snapshot");
          }
        }).pipe(Effect.provide(leadLayer));

        const reReadPage2 = yield* readPages(allOffsets.slice(0, 2)).pipe(
          Effect.provide(leadLayer),
        );
        expect(reReadPage2.note).toContain("All items at this revision have been read");

        const directPostBounce = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "item-0",
          text: "Post reconciliation bounce",
        });
        expect(directPostBounce.revision).not.toBe(directSeed.revision);
        const directPostRestore = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "item-0",
          text: initialItems[0]!.text,
        });
        expect(directPostRestore.revision).toBe(directSeed.revision);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          for (const action of ["set", "clear"] as const) {
            const rejected = yield* expectMcpFailure(
              lastResult(
                toolkit.handle("ec_checklist", {
                  action,
                  ...(action === "set" ? { items: [{ id: "post", text: "Blocked" }] } : {}),
                  expectedRevision: reReadPage2.revision,
                }),
              ),
            );
            expect(rejected.message).toContain("partial checklist snapshot");
          }
        }).pipe(Effect.provide(leadLayer));

        const freshReconcile = yield* readPages(allOffsets).pipe(Effect.provide(leadLayer));
        expect(freshReconcile.note).toContain("All items at this revision have been read");
        const allowedAfterFresh = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "clear",
              expectedRevision: freshReconcile.revision,
            }),
          ))!;
        }).pipe(Effect.provide(leadLayer));
        expect(allowedAfterFresh.items).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist advances write generation even when checklist rename or removal is interrupted at publication",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-interrupt-gen-" }),
          ),
        );
        const leadId = ThreadId.make("thread-checklist-interrupt-gen");
        const makeLayer = makeCallerLayer({ [leadId]: liveThreadShell(leadId) }, configLayer);
        const leadLayer = makeLayer(leadId, false);
        const scope = yield* teamScratchpadScope(leadId).pipe(Effect.provide(configLayer));
        const initialItems = Array.from({ length: 40 }, (_, index) => ({
          id: `item-${index}`,
          text: `Interrupt step ${index}: ${"detail ".repeat(65)}`,
          status: "pending" as const,
        }));

        const seeded = yield* mutateTeamChecklist(scope, {
          action: "set",
          items: initialItems,
        }).pipe(Effect.provide(configLayer));
        const r1Base = seeded.revision;

        const allOffsets = [
          { offset: 0, limit: 15 },
          { offset: 15, limit: 15 },
          { offset: 30, limit: 10 },
        ] as const;
        const reconcileLead = () =>
          Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            const pages = yield* Effect.forEach(allOffsets, ({ offset, limit }) =>
              lastResult(toolkit.handle("ec_checklist", { action: "read", offset, limit })),
            );
            return pages.at(-1)!;
          }).pipe(Effect.provide(leadLayer));

        const runInterruptedDirectWrite = (
          mutationInput: Parameters<typeof mutateTeamChecklist>[1],
          mode: "rename" | "remove",
        ) =>
          Effect.gen(function* () {
            const published = yield* Deferred.make<void>();
            let armed = true;
            const wrappedFs = FileSystem.FileSystem.of({
              ...fs,
              rename: (oldPath, newPath) =>
                Effect.gen(function* () {
                  yield* fs.rename(oldPath, newPath);
                  if (
                    armed &&
                    mode === "rename" &&
                    path.basename(newPath) === TEAM_CHECKLIST_FILE_NAME
                  ) {
                    armed = false;
                    yield* Deferred.succeed(published, undefined);
                    return yield* Effect.never;
                  }
                }),
              remove: (targetPath, options) =>
                Effect.gen(function* () {
                  yield* fs.remove(targetPath, options);
                  if (
                    armed &&
                    mode === "remove" &&
                    path.basename(targetPath) === TEAM_CHECKLIST_FILE_NAME
                  ) {
                    armed = false;
                    yield* Deferred.succeed(published, undefined);
                    return yield* Effect.never;
                  }
                }),
            });
            const fiber = yield* mutateTeamChecklist(scope, mutationInput).pipe(
              Effect.provide(configLayer),
              Effect.provideService(FileSystem.FileSystem, wrappedFs),
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Deferred.await(published);
            yield* Fiber.interrupt(fiber);
            const exit = yield* Fiber.await(fiber);
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
          });

        // 1. Interrupted rename mutation + interrupted rename restoration.
        const revA1 = yield* reconcileLead();
        expect(revA1.note).toContain("All items at this revision have been read");

        yield* runInterruptedDirectWrite(
          { action: "update_item", id: "item-0", text: "Interrupted rename change" },
          "rename",
        );
        const afterInterruptedChange = yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        );
        expect(afterInterruptedChange.revision).not.toBe(r1Base);

        yield* runInterruptedDirectWrite(
          { action: "update_item", id: "item-0", text: initialItems[0]!.text },
          "rename",
        );
        const afterInterruptedRestore = yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        );
        expect(afterInterruptedRestore.revision).toBe(r1Base);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          for (const action of ["set", "clear"] as const) {
            const blocked = yield* expectMcpFailure(
              lastResult(
                toolkit.handle("ec_checklist", {
                  action,
                  ...(action === "set" ? { items: [{ id: "blocked", text: "Blocked" }] } : {}),
                  expectedRevision: revA1.revision,
                }),
              ),
            );
            expect(blocked.message).toContain("partial checklist snapshot");
          }
        }).pipe(Effect.provide(leadLayer));

        // 2. Interrupted remove via clear + interrupted rename restoration.
        const revA2 = yield* reconcileLead();
        expect(revA2.note).toContain("All items at this revision have been read");

        yield* runInterruptedDirectWrite({ action: "clear", expectedRevision: r1Base }, "remove");
        const afterInterruptedClear = yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        );
        expect(afterInterruptedClear.revision).toBe("0");

        yield* runInterruptedDirectWrite({ action: "set", items: initialItems }, "rename");
        const afterInterruptedSetRestore = yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        );
        expect(afterInterruptedSetRestore.revision).toBe(r1Base);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          for (const action of ["set", "clear"] as const) {
            const blocked = yield* expectMcpFailure(
              lastResult(
                toolkit.handle("ec_checklist", {
                  action,
                  ...(action === "set" ? { items: [{ id: "blocked", text: "Blocked" }] } : {}),
                  expectedRevision: revA2.revision,
                }),
              ),
            );
            expect(blocked.message).toContain("partial checklist snapshot");
          }
        }).pipe(Effect.provide(leadLayer));

        const freshReconciled = yield* reconcileLead();
        expect(freshReconciled.note).toContain("All items at this revision have been read");
        const cleared = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "clear",
              expectedRevision: freshReconciled.revision,
            }),
          ))!;
        }).pipe(Effect.provide(leadLayer));
        expect(cleared.items).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist scopes omittedItemIds and totalItems to filtered matches and omits them on zero-match reads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-filtered-omission-" }),
          ),
        );
        const threadId = ThreadId.make("thread-checklist-filtered-omission");
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const emptyUnfiltered = (yield* lastResult(
            toolkit.handle("ec_checklist", { action: "read" }),
          ))!;
          expect(emptyUnfiltered).toEqual({
            revision: expect.not.stringMatching(/:partial$/),
            items: [],
          });
          for (const emptyZeroQuery of [
            { action: "read" as const, id: "does-not-exist" },
            { action: "read" as const, status: "blocked" as const },
            { action: "read" as const, onlyCompleted: true },
            { action: "read" as const, owner: "nobody" },
          ]) {
            const emptyZero = (yield* lastResult(toolkit.handle("ec_checklist", emptyZeroQuery)))!;
            expect(emptyZero).toEqual({
              revision: expect.stringMatching(/:partial$/),
              items: [],
            });
            expect(emptyZero.truncated).toBeUndefined();
            expect(emptyZero.totalItems).toBeUndefined();
            expect(emptyZero.omittedItemIds).toBeUndefined();
            expect(emptyZero.note).toBeUndefined();
            for (const action of ["set", "clear"] as const) {
              const blocked = yield* expectMcpFailure(
                lastResult(
                  toolkit.handle("ec_checklist", {
                    action,
                    ...(action === "set" ? { items: [{ id: "empty", text: "Blocked" }] } : {}),
                    expectedRevision: emptyZero.revision,
                  }),
                ),
              );
              expect(blocked.message).toContain("partial checklist snapshot");
            }
          }

          const pendingItems = Array.from({ length: 15 }, (_, index) => ({
            id: `pending-${index}`,
            text: `Pending task ${index}`,
            status: "pending" as const,
          }));
          const activeItems = Array.from({ length: 10 }, (_, index) => ({
            id: `active-${index}`,
            text: `Active task ${index}`,
            status: "in_progress" as const,
          }));
          yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [...pendingItems, ...activeItems],
            }),
          );

          for (const zeroQuery of [
            { action: "read" as const, id: "does-not-exist" },
            { action: "read" as const, status: "blocked" as const },
            { action: "read" as const, onlyCompleted: true },
          ]) {
            const zero = (yield* lastResult(toolkit.handle("ec_checklist", zeroQuery)))!;
            expect(zero).toEqual({
              revision: expect.stringMatching(/:partial$/),
              items: [],
            });
            expect(zero.truncated).toBeUndefined();
            expect(zero.totalItems).toBeUndefined();
            expect(zero.omittedItemIds).toBeUndefined();
            expect(zero.note).toBeUndefined();
          }

          const filteredPage = (yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "read",
              status: "pending",
              offset: 0,
              limit: 2,
            }),
          ))!;
          expect(filteredPage.revision).toMatch(/:partial$/);
          expect(filteredPage.truncated).toBe(true);
          expect(filteredPage.totalItems).toBe(15);
          expect(filteredPage.items).toHaveLength(2);
          expect(filteredPage.omittedItemIds).toEqual(pendingItems.slice(2).map((item) => item.id));
          for (const active of activeItems) {
            expect(filteredPage.omittedItemIds).not.toContain(active.id);
          }
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_checklist persists typed metadata and validates DAG mutations atomically", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const configLayer = Layer.succeedContext(
        yield* Layer.build(ServerConfig.layerTest(process.cwd(), { prefix: "ec-checklist-dag-" })),
      );
      const threadId = ThreadId.make("thread-dag");
      const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);

      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        const scope = yield* teamScratchpadScope(threadId);
        const legacy = {
          id: "p1-1",
          text: "Prepare",
          owner: "Planner",
          status: "completed",
        } as const;
        const seeded = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "set",
            items: [legacy],
          }),
        );
        const legacyLine = "- [x] <!-- ec-item:v1 id=p1-1 --> [Planner] Prepare";
        expect(yield* fs.readFileString(scope.checklistPath)).toContain(legacyLine + "\n");
        expect(seeded?.items).toEqual([legacy]);

        const metadata = {
          root: "C:\\repo",
          files: ["src/file.ts", "src/file.test.ts"],
          dependsOn: [legacy.id],
          verifyCmd: "vp test run src/file.test.ts",
          acceptanceCriteria: "Return useful output.\nHandle --> safely.",
          baseSha: "refs/heads/main",
        };
        const added = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "add_item",
            text: "Implement",
            ...metadata,
            root: " C:\\repo ",
            files: [" src/file.ts ", ...metadata.files],
            dependsOn: [" p1-1 ", ...metadata.dependsOn],
          }),
        );
        const id = added!.items[1]!.id;
        const typed = { id, text: "Implement", status: "pending" as const, ...metadata };
        expect(added?.items).toEqual([legacy, typed]);
        const read = (filters: { owner?: string; onlyCompleted?: boolean; status?: "pending" }) =>
          lastResult(toolkit.handle("ec_checklist", { action: "read", ...filters }));
        expect((yield* read({ owner: " Planner " }))?.items).toEqual([legacy]);
        const unfiltered = yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
        const blankFilters = yield* lastResult(
          toolkit.handle("ec_checklist", { action: "read", id: "", checklistItemId: "  " }),
        );
        expect(blankFilters?.items).toEqual(unfiltered?.items);
        expect((yield* read({ onlyCompleted: true }))?.items).toEqual([legacy]);
        expect((yield* read({ onlyCompleted: true, status: "pending" }))?.items).toEqual([]);
        expect((yield* read({ status: "pending" }))?.items).toEqual([
          { id, text: "Implement", status: "pending" },
        ]);
        expect(yield* fs.readFileString(scope.checklistPath)).toContain(legacyLine + "\n");
        expect((yield* readTeamScratchpad(threadId)).checklist).toEqual([legacy, typed]);
        expect((yield* readFullTeamScratchpad(threadId)).checklist).toEqual([legacy, typed]);

        const set = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "set",
            expectedRevision: added!.revision,
            items: [legacy, typed],
          }),
        );
        expect(set?.items[1]).toEqual(typed);
        const review = { id: "review", text: "Review", dependsOn: [id] };
        const appended = yield* lastResult(
          toolkit.handle("ec_checklist", { action: "add", items: [review] }),
        );
        expect(appended?.items[2]).toEqual({ ...review, status: "pending" });

        const updated = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "update_item",
            id,
            status: "in_progress",
            verifyCmd: "vp lint src/file.ts",
          }),
        );
        const active = { ...typed, status: "in_progress", verifyCmd: "vp lint src/file.ts" };
        expect(updated?.items[1]).toEqual(active);
        const beforeRejected = yield* fs.readFileString(scope.checklistPath);
        for (const [dependsOn, message] of [
          [[id], /itself/],
          [["review"], /cycle/],
        ] as const) {
          const failure = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "update_item",
                id,
                dependsOn,
              }),
            ),
          );
          expect(failure.code).toBe("invalid_request");
          expect(failure.message).toMatch(message);
        }
        yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
        const reconciledReview = (yield* lastResult(
          toolkit.handle("ec_checklist", { action: "read", id: "review" }),
        ))!;
        const fullRevision = reconciledReview.revision;
        const setCycle = yield* expectMcpFailure(
          lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              expectedRevision: fullRevision,
              items: [
                { id: "one", text: "First", dependsOn: ["two"] },
                { id: "two", text: "Second", dependsOn: ["one"] },
              ],
            }),
          ),
        );
        expect(setCycle.message).toMatch(/cycle/);
        expect(yield* fs.readFileString(scope.checklistPath)).toBe(beforeRejected);

        yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "clear",
            expectedRevision: fullRevision,
            onlyCompleted: true,
          }),
        );
        const withDanglingDependency = yield* lastResult(
          toolkit.handle("ec_checklist", { action: "read" }),
        );
        expect(withDanglingDependency?.items[0]).toEqual(active);
        const selected = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "update",
            text: "Implement",
            status: "pending",
          }),
        );
        expect(selected?.items[0]).toEqual({ ...active, status: "pending" });
        const cleared = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "update_item",
            id,
            root: "",
            files: [],
            dependsOn: [],
            verifyCmd: "",
            acceptanceCriteria: "",
            baseSha: "",
          }),
        );
        expect(cleared?.items[0]).toEqual({ id, text: "Implement", status: "pending" });

        const criteria3000 = "c".repeat(3_000);
        const criteria4000 = "d".repeat(4_000);
        const verify2000 = "v".repeat(2_000);
        const longAdded = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "add_item",
            text: "Long metadata item",
            verifyCmd: verify2000,
            acceptanceCriteria: criteria3000,
          }),
        );
        const longId = longAdded?.items.at(-1)?.id;
        expect(longId).toBeDefined();
        expect(longAdded?.items.at(-1)?.verifyCmd).toBe(verify2000);
        expect(longAdded?.items.at(-1)?.acceptanceCriteria).toBe(criteria3000);

        const longUpdated = yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "update_item",
            id: longId!,
            acceptanceCriteria: criteria4000,
          }),
        );
        expect(longUpdated?.items.at(-1)?.acceptanceCriteria).toBe(criteria4000);
        const broad = yield* lastResult(
          toolkit.handle("ec_checklist", { action: "read", status: "pending" }),
        );
        expect(broad?.items.at(-1)).toEqual({
          id: longId,
          text: "Long metadata item",
          status: "pending",
        });
        const longRead = yield* lastResult(
          toolkit.handle("ec_checklist", { action: "read", checklistItemId: ` ${longId} ` }),
        );
        expect(longRead?.items).toHaveLength(1);
        expect(longRead?.items.at(-1)?.verifyCmd).toBe(verify2000);
        expect(longRead?.items.at(-1)?.acceptanceCriteria).toBe(criteria4000);

        const tooLongCriteria = yield* Effect.exit(
          lastResult(
            toolkit.handle("ec_checklist", {
              action: "add_item",
              text: "Too long criteria",
              acceptanceCriteria: "x".repeat(4_001),
            }),
          ),
        );
        expect(Exit.isFailure(tooLongCriteria)).toBe(true);

        const tooLongVerify = yield* Effect.exit(
          lastResult(
            toolkit.handle("ec_checklist", {
              action: "add_item",
              text: "Too long verify",
              verifyCmd: "x".repeat(2_001),
            }),
          ),
        );
        expect(Exit.isFailure(tooLongVerify)).toBe(true);

        const multilineVerify = yield* Effect.exit(
          lastResult(
            toolkit.handle("ec_checklist", {
              action: "add_item",
              text: "Multiline verify",
              verifyCmd: "one\ntwo",
            }),
          ),
        );
        expect(Exit.isFailure(multilineVerify)).toBe(true);
      }).pipe(Effect.provide(makeLayer(threadId, false)));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "enforces optimistic concurrency (expectedRevision) and rejects non-live callers without mutating disk",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-cas-" }),
          ),
        );
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
        const activeThreadId = ThreadId.make("thread-cas-active");
        const idleThreadId = ThreadId.make("thread-cas-idle");
        const teamDir = path.join(
          config.stateDir,
          TEAM_SCRATCHPAD_ROOT_DIR,
          teamScratchpadDirName(activeThreadId),
        );
        const checklistPath = path.join(teamDir, TEAM_CHECKLIST_FILE_NAME);
        const scratchpadPath = path.join(teamDir, "scratchpad.md");

        const idleChildShell: OrchestrationV2ThreadShell = {
          ...liveThreadShell(idleThreadId, { activeRunId: null }),
          status: "idle",
          lineage: {
            rootThreadId: activeThreadId,
            parentThreadId: activeThreadId,
            relationshipToParent: "subagent",
            sideChat: false,
          },
        };
        const makeLayer = makeCallerLayer(
          {
            [activeThreadId]: liveThreadShell(activeThreadId),
            [idleThreadId]: idleChildShell,
          },
          configLayer,
        );

        yield* pinClock;
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const seededChecklist = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [{ text: "Initial task", owner: "Coder" }],
            }),
          );
          const itemId = seededChecklist!.items[0]!.id;
          const currentChecklistRev = seededChecklist!.revision;
          const checklistBytes = yield* fs.readFileString(checklistPath);

          // Populated set without expectedRevision fails and returns current revision & items.
          const missingSetRev = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "set",
                items: [{ text: "Clobber task" }],
              }),
            ),
          );
          expect(missingSetRev.code).toBe("invalid_request");
          expect(missingSetRev.message).toContain("expected_revision_required");
          expect(missingSetRev.message).toContain(currentChecklistRev);
          expect(missingSetRev.message).toContain(itemId);
          expect(yield* fs.readFileString(checklistPath)).toBe(checklistBytes);

          // Populated clear without expectedRevision fails.
          const missingClearRev = yield* expectMcpFailure(
            lastResult(toolkit.handle("ec_checklist", { action: "clear" })),
          );
          expect(missingClearRev.message).toContain("expected_revision_required");
          expect(yield* fs.readFileString(checklistPath)).toBe(checklistBytes);

          // Stale expectedRevision on update_item fails with revision_conflict without mutating disk.
          const staleUpdate = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "update_item",
                id: itemId,
                status: "completed",
                expectedRevision: "deadbeef0000",
              }),
            ),
          );
          expect(staleUpdate.message).toContain("revision_conflict");
          expect(staleUpdate.message).toContain(currentChecklistRev);
          expect(yield* fs.readFileString(checklistPath)).toBe(checklistBytes);

          // Scratchpad populated write/clear require expectedRevision; stale CAS on append fails.
          const seededNote = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Planner",
              note: "Seeded note.",
            }),
          );
          const currentNoteRev = seededNote!.revision;
          const noteBytes = yield* fs.readFileString(scratchpadPath);

          const missingWriteRev = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "write",
                note: "Overwrite attempt",
              }),
            ),
          );
          expect(missingWriteRev.message).toContain("expected_revision_required");
          expect(missingWriteRev.message).toContain(currentNoteRev);
          expect(yield* fs.readFileString(scratchpadPath)).toBe(noteBytes);

          const missingNoteClearRev = yield* expectMcpFailure(
            lastResult(toolkit.handle("ec_scratchpad", { action: "clear" })),
          );
          expect(missingNoteClearRev.message).toContain("expected_revision_required");
          expect(yield* fs.readFileString(scratchpadPath)).toBe(noteBytes);

          const staleAppend = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "append",
                author: "Coder",
                note: "Stale append",
                expectedRevision: "000000000000",
              }),
            ),
          );
          expect(staleAppend.message).toContain("revision_conflict");
          expect(staleAppend.message).toContain(currentNoteRev);
          expect(yield* fs.readFileString(scratchpadPath)).toBe(noteBytes);

          // Retry with authoritative revision succeeds.
          const retryWrite = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "write",
              note: "Authoritative rewrite",
              expectedRevision: currentNoteRev,
            }),
          );
          expect(retryWrite!.revision).not.toBe(currentNoteRev);
        }).pipe(Effect.provide(makeLayer(activeThreadId, false)));

        // Idle caller cannot mutate checklist or scratchpad.
        const checklistBeforeIdle = yield* fs.readFileString(checklistPath);
        const scratchpadBeforeIdle = yield* fs.readFileString(scratchpadPath);
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const checklistDenied = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "add_item",
                text: "Should be blocked",
              }),
            ),
          );
          expect(checklistDenied.code).not.toBeUndefined();

          const noteDenied = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "append",
                note: "Should be blocked",
              }),
            ),
          );
          expect(noteDenied.code).not.toBeUndefined();
        }).pipe(Effect.provide(makeLayer(idleThreadId, true)));

        expect(yield* fs.readFileString(checklistPath)).toBe(checklistBeforeIdle);
        expect(yield* fs.readFileString(scratchpadPath)).toBe(scratchpadBeforeIdle);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "serializes concurrent parent and child checklist and scratchpad mutations across separate invocation layers without lost updates",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-race-" }),
          ),
        );
        const parentThreadId = ThreadId.make("thread-race-parent");
        const childThreadId = ThreadId.make("thread-race-child");
        const childShell: OrchestrationV2ThreadShell = {
          ...liveThreadShell(childThreadId),
          lineage: {
            rootThreadId: parentThreadId,
            parentThreadId,
            relationshipToParent: "subagent",
            sideChat: false,
          },
        };
        const makeLayer = makeCallerLayer(
          {
            [parentThreadId]: liveThreadShell(parentThreadId),
            [childThreadId]: childShell,
          },
          configLayer,
        );

        yield* pinClock;
        const seeded = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [
                { text: "Sibling A", status: "pending", owner: "CoderA" },
                { text: "Sibling B", status: "pending", owner: "CoderB" },
              ],
            }),
          );
        }).pipe(Effect.provide(makeLayer(parentThreadId, false)));

        const idA = seeded!.items[0]!.id;
        const idB = seeded!.items[1]!.id;

        // 1. Concurrent sibling update_item calls across separate parent & child layers.
        const firstHeld = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const secondQueued = yield* Deferred.make<void>();
        const secondEntered = yield* Deferred.make<void>();

        const parentChecklistLayer = makeLayer(parentThreadId, false, {
          mutationGate: Effect.gen(function* () {
            yield* Deferred.succeed(firstHeld, undefined);
            yield* Deferred.await(releaseFirst);
          }),
        });
        const childChecklistLayer = makeLayer(childThreadId, true, {
          mutationGate: Deferred.succeed(secondEntered, undefined),
          mutationQueue: Deferred.succeed(secondQueued, undefined),
        });

        const parentUpdate = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: idA,
              status: "completed",
            }),
          );
        }).pipe(Effect.provide(parentChecklistLayer), Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(firstHeld);

        const childUpdate = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: idB,
              status: "in_progress",
            }),
          );
        }).pipe(Effect.provide(childChecklistLayer), Effect.forkChild({ startImmediately: true }));

        const checklistOutcome = yield* Deferred.await(secondQueued).pipe(
          Effect.as("queued" as const),
          Effect.raceFirst(Deferred.await(secondEntered).pipe(Effect.as("entered" as const))),
        );
        yield* Deferred.succeed(releaseFirst, undefined);

        expect(checklistOutcome).toBe("queued");
        yield* Fiber.join(parentUpdate);
        yield* Fiber.join(childUpdate);

        const afterSiblingUpdates = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
        }).pipe(Effect.provide(makeLayer(parentThreadId, false)));
        expect(afterSiblingUpdates!.items).toEqual([
          { id: idA, text: "Sibling A", status: "completed", owner: "CoderA" },
          { id: idB, text: "Sibling B", status: "in_progress", owner: "CoderB" },
        ]);

        // 2. Concurrent add_item calls preserve both new items with distinct stable IDs.
        const addHeld = yield* Deferred.make<void>();
        const releaseAdd = yield* Deferred.make<void>();
        const addQueued = yield* Deferred.make<void>();
        const addEntered = yield* Deferred.make<void>();

        const addParent = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", { action: "add_item", text: "Added by parent" }),
          );
        }).pipe(
          Effect.provide(
            makeLayer(parentThreadId, false, {
              mutationGate: Effect.gen(function* () {
                yield* Deferred.succeed(addHeld, undefined);
                yield* Deferred.await(releaseAdd);
              }),
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(addHeld);

        const addChild = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", { action: "add_item", text: "Added by child" }),
          );
        }).pipe(
          Effect.provide(
            makeLayer(childThreadId, true, {
              mutationGate: Deferred.succeed(addEntered, undefined),
              mutationQueue: Deferred.succeed(addQueued, undefined),
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );

        const addOutcome = yield* Deferred.await(addQueued).pipe(
          Effect.as("queued" as const),
          Effect.raceFirst(Deferred.await(addEntered).pipe(Effect.as("entered" as const))),
        );
        yield* Deferred.succeed(releaseAdd, undefined);
        expect(addOutcome).toBe("queued");
        yield* Fiber.join(addParent);
        yield* Fiber.join(addChild);

        const afterConcurrentAdds = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
        }).pipe(Effect.provide(makeLayer(parentThreadId, false)));
        expect(afterConcurrentAdds!.items.map((item) => item.text)).toEqual([
          "Sibling A",
          "Sibling B",
          "Added by parent",
          "Added by child",
        ]);
        expect(new Set(afterConcurrentAdds!.items.map((item) => item.id)).size).toBe(4);

        // 3. Concurrent scratchpad appends across separate parent & child layers preserve both notes.
        const noteHeld = yield* Deferred.make<void>();
        const releaseNote = yield* Deferred.make<void>();
        const noteQueued = yield* Deferred.make<void>();
        const noteEntered = yield* Deferred.make<void>();

        const parentAppend = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Parent",
              note: "Parent finding.",
            }),
          );
        }).pipe(
          Effect.provide(
            makeLayer(parentThreadId, false, {
              mutationGate: Effect.gen(function* () {
                yield* Deferred.succeed(noteHeld, undefined);
                yield* Deferred.await(releaseNote);
              }),
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(noteHeld);

        const childAppend = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Child",
              note: "Child finding.",
            }),
          );
        }).pipe(
          Effect.provide(
            makeLayer(childThreadId, true, {
              mutationGate: Deferred.succeed(noteEntered, undefined),
              mutationQueue: Deferred.succeed(noteQueued, undefined),
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );

        const noteOutcome = yield* Deferred.await(noteQueued).pipe(
          Effect.as("queued" as const),
          Effect.raceFirst(Deferred.await(noteEntered).pipe(Effect.as("entered" as const))),
        );
        yield* Deferred.succeed(releaseNote, undefined);

        expect(noteOutcome).toBe("queued");
        yield* Fiber.join(parentAppend);
        yield* Fiber.join(childAppend);

        const notesRead = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
        }).pipe(Effect.provide(makeLayer(parentThreadId, false)));
        expect(notesRead!.notes).toBe(
          "### [Parent]\nParent finding.\n\n### [Child]\nChild finding.",
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "releases per-file permits on interruption and rename failure, cleans temp files, and does not block unrelated teams",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-lock-" }),
          ),
        );
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
        const teamA = ThreadId.make("thread-lock-a");
        const teamB = ThreadId.make("thread-lock-b");
        const teamADir = path.join(
          config.stateDir,
          TEAM_SCRATCHPAD_ROOT_DIR,
          teamScratchpadDirName(teamA),
        );
        const makeLayer = makeCallerLayer(
          {
            [teamA]: liveThreadShell(teamA),
            [teamB]: liveThreadShell(teamB),
          },
          configLayer,
        );

        const holderParked = yield* Deferred.make<void>();
        const neverRelease = yield* Deferred.make<void>();
        const waiter1Queued = yield* Deferred.make<void>();
        const waiter2Queued = yield* Deferred.make<void>();

        yield* pinClock;
        const holder = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", { action: "add_item", text: "Interrupted holder" }),
          );
        }).pipe(
          Effect.provide(
            makeLayer(teamA, false, {
              mutationGate: Effect.gen(function* () {
                yield* Deferred.succeed(holderParked, undefined);
                yield* Deferred.await(neverRelease);
              }),
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(holderParked);

        // Team B writes immediately without waiting for Team A's held lock.
        const teamBRes = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", { action: "add_item", text: "Team B unblocked" }),
          );
        }).pipe(Effect.provide(makeLayer(teamB, false)));
        expect(teamBRes!.items).toHaveLength(1);

        // Team A's scratchpad file also does not block on Team A's checklist lock.
        const teamAScratchpadRes = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "append", note: "Independent file" }),
          );
        }).pipe(Effect.provide(makeLayer(teamA, false)));
        expect(teamAScratchpadRes!.byteLength).toBeGreaterThan(0);

        const cancelledWaiter = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", { action: "add_item", text: "Cancelled waiter" }),
          );
        }).pipe(
          Effect.provide(
            makeLayer(teamA, false, {
              mutationQueue: Deferred.succeed(waiter1Queued, undefined),
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(waiter1Queued);

        const survivorWaiter = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", { action: "add_item", text: "Survivor committed" }),
          );
        }).pipe(
          Effect.provide(
            makeLayer(teamA, false, {
              mutationQueue: Deferred.succeed(waiter2Queued, undefined),
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(waiter2Queued);

        yield* Fiber.interrupt(cancelledWaiter);
        yield* Fiber.interrupt(holder);

        const survivorRes = yield* Fiber.join(survivorWaiter);
        expect(survivorRes!.items.map((item) => item.text)).toEqual(["Survivor committed"]);

        // Simulated rename failure releases permit and cleans up temporary file.
        let failFirstRename = true;
        const failingFs = FileSystem.FileSystem.of({
          ...fs,
          rename: (oldPath, newPath) => {
            if (failFirstRename && oldPath.includes(".checklist.md.")) {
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

        const renameFailure = yield* expectMcpFailure(
          Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            return yield* lastResult(
              toolkit.handle("ec_checklist", { action: "add_item", text: "Fails on rename" }),
            );
          }).pipe(Effect.provide(makeLayer(teamA, false, { fileSystem: failingFs }))),
        );
        expect(renameFailure.code).toBe("orchestration_error");

        const afterFailure = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", { action: "add_item", text: "Recovered after failure" }),
          );
        }).pipe(Effect.provide(makeLayer(teamA, false)));
        expect(afterFailure!.items.map((item) => item.text)).toEqual([
          "Survivor committed",
          "Recovered after failure",
        ]);

        const entries = yield* fs.readDirectory(teamADir);
        expect(entries.toSorted()).toEqual(["checklist.md", "scratchpad.md"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_scratchpad supports filtered bounded tail reads, UTF-8 multibyte caps, nested Markdown safety, legacy files, and full panel reads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-read-" }),
          ),
        );
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
        const threadId = ThreadId.make("thread-read-filters");
        const scratchpadPath = path.join(
          config.stateDir,
          TEAM_SCRATCHPAD_ROOT_DIR,
          teamScratchpadDirName(threadId),
          "scratchpad.md",
        );
        const makeLayer = makeCallerLayer({ [threadId]: liveThreadShell(threadId) }, configLayer);

        yield* pinClock;
        const t0 = isoAtOffsetMs(0);
        const t1 = isoAtOffsetMs(60_000);
        const t2 = isoAtOffsetMs(120_000);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;

          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Planner",
              heading: "Plan",
              note: "Entry zero from planner.",
            }),
          );

          yield* TestClock.adjust(Duration.minutes(1));
          // Nested Markdown headings and fake ec-note markers must stay inside one entry.
          const trickyBody = [
            "Nested structure test:",
            "## Checklist",
            "- [ ] Fake item inside note",
            "### [Impostor] Not a new entry",
            '<!-- ec-note:v1 ts=2020-01-01T00:00:00.000Z author="Fake" len=5 -->',
            "hello",
          ].join("\n");
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              heading: "Tricky",
              note: trickyBody,
            }),
          );

          yield* TestClock.adjust(Duration.minutes(1));
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Reviewer",
              note: "Final verdict 日本語🚀 with multibyte tail!",
            }),
          );

          // limit / tail return newest N entries chronologically.
          const tailOne = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", tail: 1 }),
          );
          expect(tailOne).toMatchObject({
            notes: "### [Reviewer]\nFinal verdict 日本語🚀 with multibyte tail!",
            truncated: true,
          });

          const structuredTail = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", limit: 1, query: "entry" }),
          );
          expect(structuredTail?.truncated).toBe(true);
          expect(structuredTail?.entries).toHaveLength(1);
          expect(structuredTail?.notes).toBe("");

          // Identical limit and tail succeeds; conflicting limit and tail fails.
          const sameLimitTail = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", limit: 2, tail: 2 }),
          );
          expect(sameLimitTail!.truncated).toBe(true);
          expect(sameLimitTail!.notes).toContain("### [Coder] Tricky");
          expect(sameLimitTail!.notes).toContain("### [Reviewer]");
          expect(sameLimitTail!.notes).not.toContain("Entry zero from planner.");

          const conflictLimitTail = yield* expectMcpFailure(
            lastResult(toolkit.handle("ec_scratchpad", { action: "read", limit: 2, tail: 3 })),
          );
          expect(conflictLimitTail.code).toBe("invalid_request");

          // `since` is strictly exclusive.
          const afterT0 = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", since: t0 }),
          );
          expect(afterT0!.truncated).toBe(false);
          expect(afterT0!.notes).not.toContain("Entry zero");
          expect(afterT0!.notes).toContain("### [Coder] Tricky");
          expect(afterT0!.notes).toContain("### [Reviewer]");

          const afterT1 = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", since: t1 }),
          );
          expect(afterT1!.notes).toBe(
            "### [Reviewer]\nFinal verdict 日本語🚀 with multibyte tail!",
          );
          expect(afterT1!.truncated).toBe(false);

          const afterT2 = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", since: t2 }),
          );
          expect(afterT2!.notes).toBe("");
          expect(afterT2!.truncated).toBe(false);

          const badSince = yield* expectMcpFailure(
            lastResult(toolkit.handle("ec_scratchpad", { action: "read", since: "not-a-date" })),
          );
          expect(badSince.code).toBe("invalid_request");

          // Case-insensitive exact author filter; nested impostor heading never matches.
          const coderOnly = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", author: "coder" }),
          );
          expect(coderOnly!.notes).toBe(`### [Coder] Tricky\n${trickyBody}`);
          expect(coderOnly!.truncated).toBe(false);

          const impostorRead = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", author: "Impostor" }),
          );
          expect(impostorRead!.notes).toBe("");

          const emptyAuthor = yield* expectMcpFailure(
            lastResult(toolkit.handle("ec_scratchpad", { action: "read", author: "   " })),
          );
          expect(emptyAuthor.code).toBe("invalid_request");

          // UTF-8 byte cap preserves tail on valid multibyte character boundaries.
          const tinyRead = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", maxBytes: 28 }),
          );
          expect(tinyRead!.truncated).toBe(true);
          expect(Buffer.byteLength(tinyRead!.notes ?? "", "utf8")).toBeLessThanOrEqual(28);
          expect(tinyRead!.notes!.endsWith("with multibyte tail!")).toBe(true);
          expect(tinyRead!.notes!).not.toContain("\uFFFD");

          const panel = yield* readTeamScratchpad(threadId);
          expect(panel.exists).toBe(true);
          expect(panel.notes).toContain("Entry zero from planner.");
          expect(panel.notes).toContain(trickyBody);
          expect(panel.notes).toContain("Final verdict 日本語🚀 with multibyte tail!");
          expect(panel.notes).not.toContain(`<!-- ec-note:v1 ts=${t0}`);
          const latest = yield* readTeamScratchpad(threadId, { limit: 1 });
          expect(latest.notes).toBe("### [Reviewer]\nFinal verdict 日本語🚀 with multibyte tail!");
          expect(latest.truncated).toBe(true);
          expect(latest.totalBytes).toBe(Buffer.byteLength(panel.notes));
          const earlier = yield* readTeamScratchpad(threadId, { cursor: latest.nextCursor! });
          expect(earlier.notes).toContain(trickyBody);
          expect(earlier.notes).not.toContain("Final verdict");
          expect(earlier.nextCursor).toBeNull();
          const bytesPage = yield* readTeamScratchpad(threadId, { maxBytes: 22 });
          expect(Buffer.byteLength(bytesPage.notes)).toBeLessThanOrEqual(22);
          expect(bytesPage.notes).not.toContain("\uFFFD");
          const remainder = yield* readTeamScratchpad(threadId, {
            cursor: bytesPage.nextCursor!,
            limit: 1,
          });
          expect(remainder.notes + bytesPage.notes).toBe(latest.notes);
        }).pipe(Effect.provide(makeLayer(threadId, false)));

        // Legacy un-delimited scratchpad.md reads cleanly with author/limit/maxBytes filters
        // and respects fenced code blocks containing `###` headings.
        yield* fs.writeFileString(
          scratchpadPath,
          [
            "# Scratchpad",
            "",
            "## Notes",
            "",
            "### [LegacyPlanner] First",
            "Legacy body one.",
            "```md",
            "### [InsideFence] Not an entry boundary",
            "```",
            "",
            "### [LegacyCoder] Second",
            "Legacy body two.",
            "",
          ].join("\n"),
        );

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const legacyAll = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(legacyAll!.truncated).toBe(false);
          expect(legacyAll!.notes).toContain("### [LegacyPlanner] First");
          expect(legacyAll!.notes).toContain("### [InsideFence] Not an entry boundary");
          expect(legacyAll!.notes).toContain("### [LegacyCoder] Second");

          const legacyPlanner = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", author: "legacyplanner" }),
          );
          expect(legacyPlanner!.notes).toContain("Legacy body one.");
          expect(legacyPlanner!.notes).toContain("### [InsideFence] Not an entry boundary");
          expect(legacyPlanner!.notes).not.toContain("Legacy body two.");

          const legacyTail = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", limit: 1 }),
          );
          expect(legacyTail).toMatchObject({
            notes: "### [LegacyCoder] Second\nLegacy body two.",
            truncated: true,
          });

          // Legacy untimestamped entries are excluded when `since` is specified.
          const legacySince = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", since: t0 }),
          );
          expect(legacySince!.notes).toBe("");

          const scope = yield* teamScratchpadScope(threadId);
          const checklist = [{ id: "keep", text: "Keep this item", status: "pending" }] as const;
          yield* fs.writeFileString(
            scratchpadPath,
            serializeScratchpad({
              checklist,
              notes: `### [Old]\n${"🚀".repeat(1_800_000)}\n\n### [Retained]\nKeep this note`,
            }),
          );
          const append = yield* mutateTeamScratchpad(scope, {
            action: "append",
            author: "Newest",
            note: "日".repeat(1_500_000),
          });
          const pruned = yield* fs.readFileString(scratchpadPath);
          expect(Buffer.byteLength(pruned)).toBeLessThanOrEqual(MAX_TEAM_SCRATCHPAD_FILE_BYTES);
          expect(pruned.includes("### [Old]")).toBe(false);
          expect(pruned.includes("### [Retained]")).toBe(true);
          expect(pruned.includes("### [Newest]")).toBe(true);
          expect(pruned.includes("Keep this item")).toBe(true);
          for (const action of ["write", "append"] as const) {
            const error = yield* mutateTeamScratchpad(scope, {
              action,
              expectedRevision: append.revision,
              note: "🚀".repeat(2_621_441),
            }).pipe(Effect.flip);
            expect(error.message).toContain("10 MiB of UTF-8");
          }
          expect(yield* fs.readFileString(scratchpadPath)).toBe(pruned);
        }).pipe(Effect.provide(makeLayer(threadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "allows leaf Inspector delegates across providers to read ec_scratchpad and ec_checklist while rejecting mutations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const tool of [
          ScratchpadToolkit.tools.ec_scratchpad,
          ScratchpadToolkit.tools.ec_checklist,
        ]) {
          expect(Context.getOrUndefined(tool.annotations, Tool.Readonly)).toBe(true);
        }

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-inspector-" }),
          ),
        );
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
        const teamThreadId = ThreadId.make("thread-inspector-team");
        const coderThreadId = ThreadId.make("thread-inspector-coder");
        const directInspectorId = ThreadId.make("thread-inspector-direct");
        const workerInspectorId = ThreadId.make("thread-inspector-from-worker");
        const inspectorNativeSubagentId = ThreadId.make("thread-inspector-native-subagent");
        const providerNativeId = ThreadId.make("thread-provider-native");

        const teamDir = path.join(
          config.stateDir,
          TEAM_SCRATCHPAD_ROOT_DIR,
          teamScratchpadDirName(teamThreadId),
        );
        const scratchpadPath = path.join(teamDir, "scratchpad.md");
        const checklistPath = path.join(teamDir, TEAM_CHECKLIST_FILE_NAME);

        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const antigravityInstanceId = ProviderInstanceId.make("antigravity");

        const makeSubagentShell = (
          id: ThreadId,
          parentThreadId: ThreadId,
          providerInstanceId = ProviderInstanceId.make("codex"),
        ): OrchestrationV2ThreadShell => ({
          ...liveThreadShell(id),
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "model-test" },
          lineage: {
            rootThreadId: teamThreadId,
            parentThreadId,
            relationshipToParent: "subagent",
            sideChat: false,
          },
        });

        const makeLayer = makeCallerLayer(
          {
            [teamThreadId]: liveThreadShell(teamThreadId),
            [coderThreadId]: makeSubagentShell(coderThreadId, teamThreadId),
            [directInspectorId]: makeSubagentShell(
              directInspectorId,
              teamThreadId,
              claudeInstanceId,
            ),
            [workerInspectorId]: makeSubagentShell(
              workerInspectorId,
              coderThreadId,
              antigravityInstanceId,
            ),
            [inspectorNativeSubagentId]: makeSubagentShell(
              inspectorNativeSubagentId,
              directInspectorId,
              claudeInstanceId,
            ),
            [providerNativeId]: makeSubagentShell(providerNativeId, teamThreadId),
          },
          configLayer,
          {
            [teamThreadId]: [
              {
                origin: "app_owned",
                childThreadId: coderThreadId,
                prompt: taskPrompt({ task: "Implement guard", role: "implementation" }),
              },
              {
                origin: "app_owned",
                childThreadId: directInspectorId,
                prompt: taskPrompt({ task: "Survey contracts", role: "inspector" }),
              },
              {
                origin: "provider_native",
                childThreadId: providerNativeId,
                prompt: `Native task mentioning ${LEAF_INSPECTOR_PROMPT_MARKER}`,
              },
            ],
            [coderThreadId]: [
              {
                origin: "app_owned",
                childThreadId: workerInspectorId,
                prompt: taskPrompt({ task: "Survey handlers for Coder", role: "inspector" }),
              },
            ],
            [directInspectorId]: [
              {
                origin: "provider_native",
                childThreadId: inspectorNativeSubagentId,
                prompt: "Nested native probe",
              },
            ],
          },
        );

        yield* pinClock;
        let seededItemId = "";
        let seededNoteRev = "";
        let seededChecklistRev = "";

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const checklist = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [{ text: "Guard scratchpad", status: "in_progress", owner: "Coder" }],
            }),
          );
          seededItemId = checklist!.items[0]!.id;
          seededChecklistRev = checklist!.revision;

          const appended = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Planner",
              heading: "Architecture",
              note: "Shared context for leaf Inspector.",
            }),
          );
          seededNoteRev = appended!.revision;
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));

        const scratchpadBytesBefore = yield* fs.readFileString(scratchpadPath);
        const checklistBytesBefore = yield* fs.readFileString(checklistPath);

        for (const inspectorCallerId of [
          directInspectorId,
          workerInspectorId,
          inspectorNativeSubagentId,
        ] as const) {
          yield* Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;

            const readAll = yield* lastResult(
              toolkit.handle("ec_scratchpad", { action: "read", author: "planner", limit: 5 }),
            );
            expect(readAll).toEqual({
              byteLength: expect.any(Number),
              revision: seededNoteRev,
              exists: true,
              notes: "### [Planner] Architecture\nShared context for leaf Inspector.",
              truncated: false,
            });

            for (const scratchpadMutation of [
              { action: "append" as const, author: "Inspector", note: "Blocked append" },
              {
                action: "write" as const,
                note: "Blocked overwrite",
                expectedRevision: seededNoteRev,
              },
              { action: "clear" as const, expectedRevision: seededNoteRev },
            ]) {
              const failure = yield* expectMcpFailure(
                lastResult(toolkit.handle("ec_scratchpad", scratchpadMutation)),
              );
              expect(failure.code).toBe("capability_denied");
              expect(failure.message).toContain("ec_scratchpad");
            }

            const checklistRead = yield* lastResult(
              toolkit.handle("ec_checklist", { action: "read" }),
            );
            expect(checklistRead).toEqual({
              revision: seededChecklistRev,
              items: [
                {
                  id: seededItemId,
                  text: "Guard scratchpad",
                  status: "in_progress",
                  owner: "Coder",
                },
              ],
            });

            for (const checklistCall of [
              { action: "add_item" as const, text: "Blocked add_item" },
              {
                action: "update_item" as const,
                id: seededItemId,
                status: "completed" as const,
              },
              { action: "remove_item" as const, id: seededItemId },
              {
                action: "set" as const,
                items: [{ text: "Blocked set" }],
                expectedRevision: seededChecklistRev,
              },
              { action: "add" as const, text: "Blocked add" },
              { action: "update" as const, id: seededItemId, status: "completed" as const },
              { action: "clear" as const, expectedRevision: seededChecklistRev },
            ]) {
              const failure = yield* expectMcpFailure(
                lastResult(toolkit.handle("ec_checklist", checklistCall)),
              );
              expect(failure.code).toBe("capability_denied");
              expect(failure.message).toContain("ec_checklist");
            }
          }).pipe(Effect.provide(makeLayer(inspectorCallerId, true)));
        }

        expect(yield* fs.readFileString(scratchpadPath)).toBe(scratchpadBytesBefore);
        expect(yield* fs.readFileString(checklistPath)).toBe(checklistBytesBefore);

        // Non-Inspector app_owned workers and provider_native subagents of non-Inspector parents keep write access.
        for (const writableChildId of [coderThreadId, providerNativeId] as const) {
          yield* Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            const appended = yield* lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "append",
                author: "Coder",
                note: `Note from ${writableChildId}`,
              }),
            );
            expect(appended?.byteLength).toBeGreaterThan(0);

            const checklistRead = yield* lastResult(
              toolkit.handle("ec_checklist", { action: "read" }),
            );
            expect(checklistRead?.items).toHaveLength(1);
          }).pipe(Effect.provide(makeLayer(writableChildId, true)));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "persists team file reservations with TTL pruning, owner/orchestrator release, completion receipts, and structured readTeamScratchpad entries",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-reservations-workspace-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-reservations-state-" }),
          ),
        );
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));

        const teamThreadId = ThreadId.make("thread-res-team");
        const coderAThreadId = ThreadId.make("thread-res-coder-a");
        const coderBThreadId = ThreadId.make("thread-res-coder-b");
        const teamDir = path.join(
          config.stateDir,
          TEAM_SCRATCHPAD_ROOT_DIR,
          teamScratchpadDirName(teamThreadId),
        );
        const reservationsPath = path.join(teamDir, TEAM_RESERVATIONS_FILE_NAME);
        const receiptsPath = path.join(teamDir, TEAM_RECEIPTS_FILE_NAME);

        const makeSubagent = (id: ThreadId): OrchestrationV2ThreadShell => ({
          ...liveThreadShell(id),
          title: `Worker ${id}`,
          lineage: {
            rootThreadId: teamThreadId,
            parentThreadId: teamThreadId,
            relationshipToParent: "subagent",
            sideChat: false,
          },
        });

        const makeLayer = makeCallerLayer(
          {
            [teamThreadId]: liveThreadShell(teamThreadId),
            [coderAThreadId]: makeSubagent(coderAThreadId),
            [coderBThreadId]: makeSubagent(coderBThreadId),
          },
          configLayer,
        );

        yield* pinClock;

        yield* Effect.gen(function* () {
          const scope = yield* teamScratchpadScope(teamThreadId);
          expect(scope.reservationsPath).toBe(reservationsPath);
          expect(scope.receiptsPath).toBe(receiptsPath);

          const reservedA = yield* reserveTeamFiles(scope, {
            ownerThreadId: coderAThreadId,
            ownerLabel: "Coder A",
            checklistItemId: "p3-4",
            root: workspaceRoot,
            files: [path.join(workspaceRoot, "src", "auth"), "src/shared.ts"],
            mode: "block",
            ttlMinutes: 10,
          });
          expect(reservedA.reservation.files).toEqual(["src/auth", "src/shared.ts"]);
          expect(reservedA.reservation.mode).toBe("block");
          expect(reservedA.overlaps).toEqual([]);

          const reReservedA = yield* reserveTeamFiles(scope, {
            ownerThreadId: coderAThreadId,
            root: workspaceRoot,
            files: ["src/auth", "src/shared.ts"],
            mode: "block",
            ttlMinutes: 10,
          });
          expect(reReservedA.reservation.id).toBe(reservedA.reservation.id);

          const reservedB = yield* reserveTeamFiles(scope, {
            ownerThreadId: coderBThreadId,
            ownerLabel: "Coder B",
            root: workspaceRoot,
            files: ["src/auth/login.ts", "src/ui/button.tsx"],
            mode: "warn",
          });
          expect(reservedB.overlaps).toHaveLength(1);
          expect(reservedB.overlaps[0]?.reservation.id).toBe(reservedA.reservation.id);
          expect(reservedB.overlaps[0]?.overlappingPaths).toEqual(["src/auth/login.ts"]);

          const overlapsForB = yield* findOverlappingTeamReservations(scope, {
            root: workspaceRoot,
            files: ["src/auth/session.ts"],
            excludeOwnerThreadId: coderBThreadId,
          });
          expect(overlapsForB.map((item) => item.reservation.id)).toEqual([
            reservedA.reservation.id,
          ]);

          const siblingReleaseDenied = yield* expectMcpFailure(
            releaseTeamReservation(scope, {
              callerThreadId: coderBThreadId,
              reservationId: reservedA.reservation.id,
            }),
          );
          expect(siblingReleaseDenied.code).toBe("capability_denied");

          const narrowedB = yield* releaseTeamReservation(scope, {
            callerThreadId: coderBThreadId,
            root: workspaceRoot,
            files: ["src/auth/login.ts"],
          });
          expect(narrowedB.released).toBe(true);
          expect(narrowedB.reservation?.files).toEqual(["src/ui/button.tsx"]);

          yield* TestClock.adjust(Duration.minutes(11));
          const afterExpiry = yield* listTeamReservations(scope);
          expect(afterExpiry.map((item) => item.id)).toEqual([reservedB.reservation.id]);

          const uiReleased = yield* releaseTeamThreadReservation({
            threadId: coderAThreadId,
            reservationId: reservedB.reservation.id,
          });
          expect(uiReleased.released).toBe(true);
          expect(uiReleased.reservation?.releasedAt).not.toBeNull();
          expect(yield* fs.exists(reservationsPath)).toBe(false);

          const ownerReserve = yield* reserveTeamFiles(scope, {
            ownerThreadId: coderAThreadId,
            root: workspaceRoot,
            files: ["src/worker.ts"],
          });
          expect(ownerReserve.reservation.mode).toBe("warn");
          const byOwner = yield* releaseTeamReservationsByOwner(scope, coderAThreadId);
          expect(byOwner.releasedCount).toBe(1);
          expect(yield* listTeamReservations(scope)).toEqual([]);

          const taskIdOne = NodeId.make("task:receipt-1");
          const taskIdTwo = NodeId.make("task:receipt-2");
          yield* recordTeamDelegatedTaskContext(scope, {
            taskId: taskIdOne,
            childThreadId: coderAThreadId,
            checklistItemId: "p3-4",
            ownerRole: "coder",
            baseSha: "1111111111111111111111111111111111111111",
            root: workspaceRoot,
          });
          expect(yield* readTeamDelegatedTaskContext(scope, taskIdOne)).toMatchObject({
            taskId: taskIdOne,
            checklistItemId: "p3-4",
            baseSha: "1111111111111111111111111111111111111111",
          });

          yield* recordTeamCompletionReceipt(scope, {
            id: "rcpt_1",
            taskId: taskIdOne,
            childThreadId: coderAThreadId,
            checklistItemId: "p3-4",
            ownerRole: "coder",
            status: "partial",
            baseSha: "1111111111111111111111111111111111111111",
            headSha: "2222222222222222222222222222222222222222",
            root: workspaceRoot,
            files: ["src/worker.ts"],
            additions: 12,
            deletions: 3,
            checks: [],
            completedAt: isoAtOffsetMs(60_000),
          });
          yield* recordTeamCompletionReceipt(scope, {
            id: "rcpt_2",
            taskId: taskIdTwo,
            childThreadId: coderBThreadId,
            status: "passed",
            baseSha: null,
            headSha: null,
            root: workspaceRoot,
            files: ["src/ui/button.tsx"],
            additions: 4,
            deletions: 1,
            checks: [
              {
                source: "test",
                exitCode: 0,
                errorCount: 0,
                warningCount: 0,
                summary: "vp test",
              },
            ],
            completedAt: isoAtOffsetMs(120_000),
          });
          yield* recordTeamCompletionReceipt(scope, {
            id: "rcpt_1_updated",
            taskId: taskIdOne,
            childThreadId: coderAThreadId,
            checklistItemId: "p3-4",
            ownerRole: "coder",
            status: "passed",
            baseSha: "1111111111111111111111111111111111111111",
            headSha: "3333333333333333333333333333333333333333",
            root: workspaceRoot,
            files: ["src/worker.ts"],
            additions: 14,
            deletions: 3,
            checks: [
              {
                source: "test",
                exitCode: 0,
                errorCount: 0,
                warningCount: 0,
                summary: "vp test",
              },
            ],
            completedAt: isoAtOffsetMs(180_000),
          });

          const receipts = yield* listTeamCompletionReceipts(scope);
          expect(receipts.map((item) => item.id)).toEqual(["rcpt_1_updated", "rcpt_2"]);

          const toolkit = yield* ScratchpadToolkit;
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder A",
              heading: "Handoff",
              note: "Reservations verified.",
            }),
          );
          yield* reserveTeamFiles(scope, {
            ownerThreadId: coderAThreadId,
            ownerLabel: "Coder A",
            root: workspaceRoot,
            files: ["src/final.ts"],
            mode: "warn",
          });

          const panel = yield* readTeamScratchpad(coderBThreadId);
          expect(panel.teamThreadId).toBe(teamThreadId);
          expect(panel.exists).toBe(true);
          expect(panel.entries).toEqual([
            expect.objectContaining({
              author: "Coder A",
              heading: "Handoff",
              structured: true,
            }),
          ]);
          expect(panel.reservations).toHaveLength(1);
          expect(panel.reservations[0]?.files).toEqual(["src/final.ts"]);
          expect(panel.receipts?.map((item) => item.id)).toEqual(["rcpt_1_updated", "rcpt_2"]);

          yield* fs.writeFileString(reservationsPath, "{corrupt json");
          yield* fs.writeFileString(receiptsPath, "{corrupt json");
          const recovered = yield* readTeamScratchpad(teamThreadId);
          expect(recovered.reservations).toEqual([]);
          expect(recovered.receipts).toEqual([]);
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "caps ec_scratchpad reads for ACP callers to the 10 KiB inline budget with a continuation hint",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-acp-cap-" }),
          ),
        );
        const teamThreadId = ThreadId.make("thread-acp-cap-team");
        const acpChildId = ThreadId.make("thread-acp-cap-child");
        const acpRegistryChildId = ThreadId.make("thread-acp-registry-cap-child");
        const codexChildId = ThreadId.make("thread-codex-cap-child");
        const subagentShell = (
          id: ThreadId,
          providerInstanceId: ProviderInstanceId,
        ): OrchestrationV2ThreadShell => ({
          ...liveThreadShell(id),
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "model-test" },
          lineage: {
            rootThreadId: teamThreadId,
            parentThreadId: teamThreadId,
            relationshipToParent: "subagent",
            sideChat: false,
          },
        });
        const makeLayer = makeCallerLayer(
          {
            [teamThreadId]: liveThreadShell(teamThreadId),
            [acpChildId]: subagentShell(acpChildId, ProviderInstanceId.make("antigravity")),
            [acpRegistryChildId]: subagentShell(
              acpRegistryChildId,
              ProviderInstanceId.make("acpRegistry"),
            ),
            [codexChildId]: subagentShell(codexChildId, ProviderInstanceId.make("codex")),
          },
          configLayer,
        );
        yield* pinClock;

        const note = `${"\u{1F600}".repeat(300)} "quoted"\n${"\u00e9".repeat(300)}`;
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          for (let index = 0; index < 12; index += 1) {
            yield* lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "append",
                author: "Coder",
                heading: `Note ${index}`,
                note,
              }),
            );
          }
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));

        const read = (callerId: ThreadId, maxBytes?: number) =>
          Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            return (yield* lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "read",
                force: true,
                ...(maxBytes === undefined ? {} : { maxBytes }),
              }),
            ))!;
          }).pipe(Effect.provide(makeLayer(callerId, true)));
        const serialized = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
        const loneSurrogate =
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

        const full = yield* read(codexChildId);
        expect(full.truncated).toBe(true);
        expect(serialized(full)).toBeLessThanOrEqual(16_384);
        expect(serialized(full)).toBeGreaterThan(10_240);

        // ACP callers get the newest tail, bounded once serialized, with a narrowing hint.
        const capped = yield* read(acpChildId);
        expect(serialized(capped)).toBeLessThanOrEqual(10_240);
        expect(capped.truncated).toBe(true);
        expect(capped.notes).toMatch(/^\[Older scratchpad text omitted to fit the 10240-byte/);
        expect(capped.notes).toContain(
          'ec_scratchpad(action: "read", author, since, tail, maxBytes)',
        );
        expect(capped.notes).not.toMatch(loneSurrogate);
        const cappedBody = capped.notes!.slice(capped.notes!.indexOf("\n\n") + 2);
        expect(full.notes!.endsWith(cappedBody)).toBe(true);
        expect(cappedBody).toContain("### [Coder] Note 11");
        expect(serialized(capped)).toBeGreaterThan(10_240 - 64);

        // A smaller explicit maxBytes is honored as-is for ACP callers.
        const small = yield* read(acpChildId, 2_000);
        expect(Buffer.byteLength(small.notes!, "utf8")).toBeLessThanOrEqual(2_000 + 256);
        expect(serialized(small)).toBeLessThanOrEqual(10_240);
        expect(small.notes).not.toMatch(loneSurrogate);

        // Explicit maxBytes cannot exceed the caller's inline budget.
        for (const requestedMaxBytes of [20_000, 32_768]) {
          const antigravityClamped = yield* read(acpChildId, requestedMaxBytes);
          expect(serialized(antigravityClamped)).toBeLessThanOrEqual(10_240);
          expect(antigravityClamped.truncated).toBe(true);
          expect(antigravityClamped.notes).not.toMatch(loneSurrogate);

          const registryClamped = yield* read(acpRegistryChildId, requestedMaxBytes);
          expect(serialized(registryClamped)).toBeLessThanOrEqual(7_680);
          expect(registryClamped.truncated).toBe(true);
          expect(registryClamped.notes).not.toMatch(loneSurrogate);
        }

        const registryDefault = yield* read(acpRegistryChildId);
        expect(serialized(registryDefault)).toBeLessThanOrEqual(7_680);
        expect(registryDefault.truncated).toBe(true);
        expect(registryDefault.notes).not.toMatch(loneSurrogate);

        const codexLarge = yield* read(codexChildId, 20_000);
        expect(serialized(codexLarge)).toBeGreaterThan(10_240);
        expect(serialized(codexLarge)).toBeLessThanOrEqual(16_384);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "clamps maxBytes and trims structured entries in ec_scratchpad(action: 'read') for ACP callers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-acp-struct-" }),
          ),
        );
        const teamThreadId = ThreadId.make("thread-acp-struct-team");
        const acpChildId = ThreadId.make("thread-acp-struct-child");
        const acpRegistryChildId = ThreadId.make("thread-acp-struct-reg-child");
        const codexChildId = ThreadId.make("thread-codex-struct-child");
        const subagentShell = (
          id: ThreadId,
          providerInstanceId: ProviderInstanceId,
        ): OrchestrationV2ThreadShell => ({
          ...liveThreadShell(id),
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "model-test" },
          lineage: {
            rootThreadId: teamThreadId,
            parentThreadId: teamThreadId,
            relationshipToParent: "subagent",
            sideChat: false,
          },
        });
        const makeLayer = makeCallerLayer(
          {
            [teamThreadId]: liveThreadShell(teamThreadId),
            [acpChildId]: subagentShell(acpChildId, ProviderInstanceId.make("antigravity")),
            [acpRegistryChildId]: subagentShell(
              acpRegistryChildId,
              ProviderInstanceId.make("acpRegistry"),
            ),
            [codexChildId]: subagentShell(codexChildId, ProviderInstanceId.make("codex")),
          },
          configLayer,
        );
        yield* pinClock;

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          for (let index = 0; index < 8; index += 1) {
            yield* lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "append",
                author: "Inspector",
                heading: `Fact ${index}`,
                kind: "verified_fact",
                scope: "project",
                note: `Fact_${index}: ${'"detail" '.repeat(260)}`,
              }),
            );
          }
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              heading: "Huge structured fact",
              kind: "verified_fact",
              scope: "project",
              note: `unique_oversized_token ${"\u{1F600}".repeat(4_000)}`,
            }),
          );
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));

        const readStructured = (
          callerId: ThreadId,
          extra: {
            readonly kind?: "verified_fact";
            readonly query?: string;
            readonly maxBytes?: number;
          },
        ) =>
          Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            return (yield* lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "read",
                force: true,
                ...extra,
              }),
            ))!;
          }).pipe(Effect.provide(makeLayer(callerId, true)));
        const serialized = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
        const loneSurrogate =
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

        const codexStruct = yield* readStructured(codexChildId, {
          kind: "verified_fact",
          maxBytes: 20_000,
        });
        expect(serialized(codexStruct)).toBeGreaterThan(10_240);

        for (const [callerId, cap] of [
          [acpChildId, 10_240],
          [acpRegistryChildId, 7_680],
        ] as const) {
          for (const maxBytes of [20_000, 32_768]) {
            const byKind = yield* readStructured(callerId, {
              kind: "verified_fact",
              maxBytes,
            });
            expect(serialized(byKind)).toBeLessThanOrEqual(cap);
            expect(byKind.truncated).toBe(true);
            expect(Array.isArray(byKind.entries)).toBe(true);
            expect(byKind.notes).not.toMatch(loneSurrogate);
          }

          const oversizedQuery = yield* readStructured(callerId, {
            query: "unique_oversized_token",
            maxBytes: 32_768,
          });
          expect(serialized(oversizedQuery)).toBeLessThanOrEqual(cap);
          expect(oversizedQuery.truncated).toBe(true);
          expect(oversizedQuery.entries).toHaveLength(1);
          expect(oversizedQuery.notes).not.toMatch(loneSurrogate);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it("enforces the direct verification command boundary in ec_verify_diff MCP parameters", () => {
  const decode = Schema.decodeUnknownSync(ReviewToolkit.tools.ec_verify_diff.parametersSchema);
  const atLimit = "v".repeat(5_999) + "!";
  expect(() => decode({ verifyCmd: atLimit + "!" })).toThrow();
  expect(() => decode({ verifyCmd: "   " })).toThrow();
  expect(decode({})).not.toHaveProperty("verifyCmd");
  expect(decode({ verifyCmd: atLimit }).verifyCmd).toBe(atLimit);
});

it.effect(
  "preserves head-ranked notes prefix when capScratchpadReadForInline falls back to empty entries on query read",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-acp-head-fallback-" }),
          ),
        );
        const teamThreadId = ThreadId.make("thread-acp-head-fallback-team");
        const acpRegistryChildId = ThreadId.make("thread-acp-head-fallback-reg-child");
        const subagentShell = (
          id: ThreadId,
          providerInstanceId: ProviderInstanceId,
        ): OrchestrationV2ThreadShell => ({
          ...liveThreadShell(id),
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "model-test" },
          lineage: {
            rootThreadId: teamThreadId,
            parentThreadId: teamThreadId,
            relationshipToParent: "subagent",
            sideChat: false,
          },
        });
        const makeLayer = makeCallerLayer(
          {
            [teamThreadId]: liveThreadShell(teamThreadId),
            [acpRegistryChildId]: subagentShell(
              acpRegistryChildId,
              ProviderInstanceId.make("acpRegistry"),
            ),
          },
          configLayer,
        );
        yield* pinClock;

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              heading: "Heavy",
              kind: "verified_fact",
              scope: "project",
              files: Array.from(
                { length: 20 },
                (_, index) => `apps/server/src/meta-${"x".repeat(400)}-${index}.ts`,
              ),
              note: `metadata_heavy_query HEAD_RANKED_MARKER ${"b".repeat(7_480)} TAIL_ONLY_MARKER`,
            }),
          );
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));

        const result = (yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              query: "metadata_heavy_query",
              maxBytes: 32_768,
            }),
          );
        }).pipe(Effect.provide(makeLayer(acpRegistryChildId, true))))!;

        const loneSurrogate =
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
        expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(7_680);
        expect(result.truncated).toBe(true);
        expect(result.entries).toEqual([]);
        expect(result.notes).toContain("HEAD_RANKED_MARKER");
        expect(result.notes).not.toContain("TAIL_ONLY_MARKER");
        expect(result.notes).not.toMatch(loneSurrogate);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "exposes intelligent ec_scratchpad metadata, dedup, supersession, and relevance-filtered reads through MCP",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "scratchpad-mcp-intel-" });
        const rootA = path.join(baseDir, "root-a");
        const rootB = path.join(baseDir, "root-b");
        yield* fs.makeDirectory(rootA, { recursive: true });
        yield* fs.makeDirectory(rootB, { recursive: true });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        );
        const teamThreadId = ThreadId.make("thread:mcp-intel-team");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;

          const first = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Inspector",
              heading: "Session timeout",
              note: "<thinking>scratch</thinking>Session timeout is 30 minutes in auth.ts.",
              kind: "verified_fact",
              scope: "project",
              root: rootA,
              files: ["src/auth.ts"],
              tags: ["auth"],
            }),
          );
          expect(first?.deduplicated).toBe(false);
          expect(first?.version).toBe(1);
          expect(first?.entryId).toBeDefined();

          const duplicate = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              heading: "Session timeout",
              note: "Session   timeout is 30 minutes in auth.ts.",
              kind: "verified_fact",
              scope: "project",
              root: rootA,
              files: ["src/auth.ts"],
              tags: ["session"],
            }),
          );
          expect(duplicate?.deduplicated).toBe(true);
          expect(duplicate?.entryId).toBe(first?.entryId);
          expect(duplicate?.version).toBe(2);

          const hyp = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              heading: "Timeout theory",
              note: "Maybe session timeout resets on websocket ping.",
              kind: "hypothesis",
              scope: "project",
              root: rootA,
              confidence: 0.3,
            }),
          );
          expect(hyp?.entryId).toBeDefined();

          const readById = (force?: boolean) =>
            lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "read",
                id: hyp!.entryId!,
                root: rootA,
                ...(force ? { force } : {}),
              }),
            );
          const byId = yield* readById();
          expect(byId?.entries?.map((entry) => entry.metadata?.id)).toEqual([hyp?.entryId]);
          expect(byId?.notes).not.toContain("Maybe session timeout");
          expect(yield* readById()).toEqual({
            unchanged: true,
            revision: byId?.revision,
            byteLength: byId?.byteLength,
          });
          expect(yield* readById(true)).toEqual(byId);
          const relevantById = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              id: hyp!.entryId!,
              root: rootA,
              query: "session timeout",
            }),
          );
          expect(relevantById?.entries?.map((entry) => entry.metadata?.id)).toEqual([hyp?.entryId]);

          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Inspector",
              heading: "Other root note",
              note: "Session timeout in root B is 60 minutes.",
              kind: "verified_fact",
              scope: "project",
              root: rootB,
            }),
          );

          // Structured read returns entries, isolates rootA, excludes hypotheses when requested.
          const queried = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              query: "session timeout",
              files: ["src/auth.ts"],
              root: rootA,
              verifiedOnly: true,
              excludeHypotheses: true,
            }),
          );
          expect(queried?.entries).toHaveLength(1);
          expect(queried?.entries?.[0]?.metadata?.id).toBe(first?.entryId);
          expect(queried?.notes).not.toContain("<thinking>");
          expect(queried?.notes).not.toContain("60 minutes");

          // Plain legacy read still omits `entries` key for backward compatibility.
          const legacyRead = yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
          expect(legacyRead).not.toHaveProperty("entries");
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["expiry", "file edit"] as const)(
  "refreshes ec_scratchpad reads after %s without a markdown revision change",
  (change) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = path.join(root, "tracked.ts");
      yield* fs.writeFileString(file, "export const value = 1;\n");
      const configLayer = Layer.succeedContext(
        yield* Layer.build(ServerConfig.layerTest(root, { prefix: "scratchpad-refresh-" })),
      );
      const teamThreadId = ThreadId.make("thread:scratchpad-refresh");
      const makeLayer = makeCallerLayer(
        { [teamThreadId]: liveThreadShell(teamThreadId) },
        configLayer,
      );
      yield* pinClock;
      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        const added = yield* lastResult(
          toolkit.handle("ec_scratchpad", {
            action: "append",
            note: "The tracked value is one.",
            kind: "verified_fact",
            scope: "project",
            root,
            ...(change === "expiry" ? { ttlMinutes: 5 } : { files: ["tracked.ts"] }),
          }),
        );
        const read = () =>
          lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              id: added!.entryId!,
              root,
              includeStale: true,
            }),
          );
        const before = yield* read();
        expect(before?.entries?.[0]?.metadata?.id).toBe(added?.entryId);
        expect(yield* read()).toMatchObject({ unchanged: true });
        if (change === "expiry") {
          yield* TestClock.adjust(Duration.minutes(6));
        } else {
          yield* fs.writeFileString(file, "export const value = 2;\n");
        }
        const after = yield* read();
        expect(after).not.toHaveProperty("unchanged");
        expect(after?.revision).toBe(before?.revision);
        if (change === "expiry") {
          expect(after?.entries?.map((entry) => entry.metadata?.id) ?? []).not.toContain(
            added?.entryId,
          );
        } else {
          expect(after?.entries?.[0]?.metadata).toMatchObject({
            id: added?.entryId,
            stale: true,
            staleReason: expect.stringContaining("tracked.ts"),
          });
        }
        expect(yield* read()).toMatchObject({ unchanged: true });
      }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("preserves in-progress checklist details when adding a pending item", () =>
  Effect.gen(function* () {
    const configLayer = Layer.succeedContext(
      yield* Layer.build(ServerConfig.layerTest(process.cwd(), { prefix: "checklist-active-" })),
    );
    const teamThreadId = ThreadId.make("thread:checklist-active");
    const makeLayer = makeCallerLayer(
      { [teamThreadId]: liveThreadShell(teamThreadId) },
      configLayer,
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* ScratchpadToolkit;
      const details = {
        files: ["tracked.ts"],
        verifyCmd: "vp test run tracked.test.ts",
        acceptanceCriteria: "The tracked value stays current.",
      };
      const completed = { id: "done", text: "Done", status: "completed" } as const;
      const active = { id: "active", text: "Active", status: "in_progress", ...details } as const;
      yield* lastResult(
        toolkit.handle("ec_checklist", {
          action: "set",
          items: [{ ...completed, ...details }, active],
        }),
      );
      const added = yield* lastResult(
        toolkit.handle("ec_checklist", { action: "add_item", text: "Pending" }),
      );
      expect(added?.items.find((item) => item.id === active.id)).toMatchObject(active);
      expect(added?.items.find((item) => item.id === completed.id)).toEqual(completed);
      expect(added?.items.at(-1)).toMatchObject({ text: "Pending", status: "pending" });
    }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "exposes evidence-based ec_checklist statuses, DAG gates, evidence enforcement, and reassign_item through MCP",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "checklist-mcp-intel-" });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        );
        const teamThreadId = ThreadId.make("thread:mcp-checklist-team");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;

          yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [
                {
                  id: "epic-1",
                  text: "Ship Wave 2D",
                  status: "in_progress",
                  owner: "Orchestrator",
                },
                {
                  id: "sub-1",
                  text: "Add store tests",
                  parentId: "epic-1",
                  discoveredFromId: "epic-1",
                  status: "pending",
                  owner: "Coder-1",
                },
              ],
            }),
          );

          // Parent cannot complete while child is incomplete.
          const parentEarlyExit = yield* Effect.exit(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "update_item",
                id: "epic-1",
                status: "completed",
              }),
            ),
          );
          expect(Exit.isFailure(parentEarlyExit)).toBe(true);

          // Mark child failed with evidence, then recover via reassign_item preserving history.
          yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: "sub-1",
              status: "failed",
              failureReason: "Flaky port bind on worker 1",
              verificationEvidence: [
                {
                  kind: "test",
                  passed: false,
                  summary: "Port conflict",
                  recordedAt: isoAtOffsetMs(1_000),
                },
              ],
            }),
          );

          const reassigned = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "reassign_item",
              id: "sub-1",
              owner: "Coder-2",
            }),
          );
          const subAfterReassign = reassigned?.items.find((item) => item.id === "sub-1");
          expect(subAfterReassign?.status).toBe("pending");
          expect(subAfterReassign?.owner).toBe("Coder-2");
          expect(subAfterReassign?.failureReason).toBe("Flaky port bind on worker 1");
          expect(subAfterReassign?.verificationEvidence).toHaveLength(1);

          // Evidence gate blocks completion without passing evidence.
          const gateReject = yield* Effect.exit(
            lastResult(
              toolkit.handle("ec_checklist", {
                action: "update_item",
                id: "sub-1",
                status: "completed",
                enforceEvidenceGate: true,
              }),
            ),
          );
          expect(Exit.isFailure(gateReject)).toBe(true);

          // Providing passing evidence completes child, then allows parent completion.
          const subDone = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: "sub-1",
              status: "completed",
              enforceEvidenceGate: true,
              verificationEvidence: [
                {
                  kind: "test",
                  passed: true,
                  summary: "All store tests passed",
                  recordedAt: isoAtOffsetMs(2_000),
                },
              ],
            }),
          );
          expect(subDone?.items.find((item) => item.id === "sub-1")?.status).toBe("completed");
          expect(
            subDone?.items.find((item) => item.id === "sub-1")?.verificationEvidence,
          ).toHaveLength(2);

          const epicDone = yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: "epic-1",
              status: "completed",
            }),
          );
          expect(epicDone?.items.find((item) => item.id === "epic-1")?.status).toBe("completed");
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "enforces adaptive reservationConflictMode='enforce' on ec_build_hint while ignoring caller children",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "build-hint-enforce-" });
        const workspaceRoot = path.join(baseDir, "repo");
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "src", "auth.ts"),
          "export const a = 1;\n",
        );

        const projectId = ProjectId.make("project:build-hint-enforce");
        const teamThreadId = ThreadId.make("thread:enforce-team");
        const coderAId = ThreadId.make("thread:enforce-coder-a");
        const coderBId = ThreadId.make("thread:enforce-coder-b");

        const makeSubagent = (id: ThreadId, title: string): OrchestrationV2ThreadShell => ({
          ...liveThreadShell(id),
          projectId,
          title,
          worktreePath: workspaceRoot,
          lineage: {
            rootThreadId: teamThreadId,
            parentThreadId: teamThreadId,
            relationshipToParent: "subagent",
            sideChat: false,
          },
        });
        const parentShell: OrchestrationV2ThreadShell = {
          ...liveThreadShell(teamThreadId),
          projectId,
          title: "Orchestrator",
          worktreePath: workspaceRoot,
        };
        const shells: Readonly<Record<string, OrchestrationV2ThreadShell>> = {
          [teamThreadId]: parentShell,
          [coderAId]: makeSubagent(coderAId, "Coder A"),
          [coderBId]: makeSubagent(coderBId, "Coder B"),
        };
        const project: Project = {
          id: projectId,
          title: "Enforce Repo",
          workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
        };
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        );

        const makeBuildHintLayer = (callerId: ThreadId) =>
          McpToolAccess.HandlersLayer.layer(BuildHintHandlers.layer).pipe(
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
                  },
                  client: undefined,
                  capabilities: new Set(["orchestration" as const]),
                  issuedAt: 0,
                }),
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  getThreadShell: ((id: ThreadId) => Effect.succeed(shells[id] ?? null)) as never,
                  listProjectThreads: (() =>
                    Effect.succeed(
                      Object.values(shells).map((shell) => ({
                        id: shell.id,
                        projectId: shell.projectId,
                        title: shell.title,
                        lineage: shell.lineage,
                        delegatedFrom: shell.delegatedFrom,
                        settledOverride: shell.settledOverride,
                        settledAt: shell.settledAt,
                        snoozedUntil: shell.snoozedUntil,
                        updatedAt: shell.updatedAt,
                      })),
                    )) as never,
                  getThreadRecords: ((id: ThreadId) => {
                    const shell = shells[id];
                    return shell === undefined
                      ? Effect.fail(
                          new ThreadManagement.ThreadManagementThreadNotFoundError({
                            projectId,
                            threadId: id,
                          }),
                        )
                      : Effect.succeed({
                          thread: idleThreadProjection(shell).thread,
                          subagents:
                            id === teamThreadId
                              ? [coderAId, coderBId].map((childId, index) => ({
                                  id: NodeId.make(`subagent:${id}:${index}`),
                                  threadId: id,
                                  runId: null,
                                  parentNodeId: NodeId.make(`node:${id}`),
                                  origin: "app_owned" as const,
                                  createdBy: "agent" as const,
                                  driver: "codex" as const,
                                  providerInstanceId: shell.providerInstanceId,
                                  providerThreadId: null,
                                  childThreadId: childId,
                                  nativeTaskRef: null,
                                  prompt: taskPrompt({ task: "Work", role: "implementation" }),
                                  title: null,
                                  model: null,
                                  status: "running" as const,
                                  result: null,
                                  startedAt: null,
                                  completedAt: null,
                                  updatedAt: shell.updatedAt,
                                  promptOmitted: false,
                                  resultOmitted: false,
                                }))
                              : [],
                          messages: [],
                        });
                  }) as never,
                  getProjectThreadRecords: ((recordInput: { readonly threadId: ThreadId }) =>
                    Effect.succeed({
                      thread: shells[recordInput.threadId] ?? null,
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
                    })) as never,
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedSome(project),
                }),
                Layer.mock(ServerSettings.ServerSettingsService)({
                  getSettings: Effect.succeed({
                    ...DEFAULT_SERVER_SETTINGS,
                    adaptiveExecution: {
                      ...DEFAULT_SERVER_SETTINGS.adaptiveExecution,
                      orchestrationPolicy: {
                        ...DEFAULT_SERVER_SETTINGS.adaptiveExecution.orchestrationPolicy,
                        reservationConflictMode: "enforce" as const,
                      },
                    },
                  }),
                }),
              ),
            ),
          );

        yield* pinClock;

        // 1. Coder A reserves src/auth.ts under enforce policy.
        const reservedA = yield* Effect.gen(function* () {
          const toolkit = yield* BuildHintToolkit;
          return yield* lastResult(
            toolkit.handle("ec_build_hint", {
              action: "reserve",
              path: workspaceRoot,
              files: ["src/auth.ts"],
            }),
          );
        }).pipe(Effect.provide(makeBuildHintLayer(coderAId)));
        expect(reservedA?.clear).toBe(true);
        const reservationAId = reservedA?.reservation?.id;
        expect(reservationAId).toBeDefined();

        // 2. Coder B attempting overlapping reservation is rejected with reservation_conflict.
        const exitB = yield* Effect.exit(
          Effect.gen(function* () {
            const toolkit = yield* BuildHintToolkit;
            return yield* toolkit
              .handle("ec_build_hint", {
                action: "reserve",
                path: workspaceRoot,
                files: ["src/auth.ts"],
              })
              .pipe(Stream.unwrap, Stream.runCollect);
          }).pipe(Effect.provide(makeBuildHintLayer(coderBId))),
        );
        const failureB: unknown = Exit.isFailure(exitB)
          ? Cause.squash(exitB.cause)
          : exitB.value.at(-1)?.isFailure
            ? exitB.value.at(-1)?.result
            : undefined;
        expect(isOrchestratorMcpFailure(failureB)).toBe(true);
        if (!isOrchestratorMcpFailure(failureB)) {
          throw new Error(`Expected OrchestratorMcpFailure, got: ${String(failureB)}`);
        }
        expect(failureB.code).toBe("invalid_request");
        expect(failureB.message).toContain("reservation_conflict");
        expect(failureB.message).toContain(reservationAId!);

        // 3. Parent Orchestrator is NOT blocked by its own child Coder A.
        const reservedParent = yield* Effect.gen(function* () {
          const toolkit = yield* BuildHintToolkit;
          return yield* lastResult(
            toolkit.handle("ec_build_hint", {
              action: "reserve",
              path: workspaceRoot,
              files: ["src/auth.ts"],
            }),
          );
        }).pipe(Effect.provide(makeBuildHintLayer(teamThreadId)));
        expect(reservedParent?.reservation?.ownerThreadId).toBe(teamThreadId);

        // 4. After releasing parent & Coder A reservations, Coder B succeeds.
        yield* Effect.gen(function* () {
          const toolkit = yield* BuildHintToolkit;
          yield* lastResult(
            toolkit.handle("ec_build_hint", {
              action: "release",
              reservationId: reservedParent!.reservation!.id,
            }),
          );
          yield* lastResult(
            toolkit.handle("ec_build_hint", {
              action: "release",
              reservationId: reservationAId!,
            }),
          );
        }).pipe(Effect.provide(makeBuildHintLayer(teamThreadId)));

        const reservedB = yield* Effect.gen(function* () {
          const toolkit = yield* BuildHintToolkit;
          return yield* lastResult(
            toolkit.handle("ec_build_hint", {
              action: "reserve",
              path: workspaceRoot,
              files: ["src/auth.ts"],
            }),
          );
        }).pipe(Effect.provide(makeBuildHintLayer(coderBId)));
        expect(reservedB?.clear).toBe(true);
        expect(reservedB?.reservation?.ownerThreadId).toBe(coderBId);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "blocks independentReviewer threads from all ec_scratchpad actions while keeping ec_checklist read access",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "scratchpad-reviewer-block-" });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );

        const teamThreadId = ThreadId.make("thread:team-rev");
        const reviewerByLineageId = ThreadId.make("thread:reviewer-lineage");
        const reviewerByContextId = ThreadId.make("thread:reviewer-context");
        const coderId = ThreadId.make("thread:coder-rev");

        const makeSubagentShell = (
          id: ThreadId,
          parentThreadId: ThreadId,
        ): OrchestrationV2ThreadShell => ({
          ...liveThreadShell(id),
          lineage: {
            rootThreadId: parentThreadId,
            relationshipToParent: "subagent",
            parentThreadId,
          },
        });

        const makeLayer = makeCallerLayer(
          {
            [teamThreadId]: liveThreadShell(teamThreadId),
            [reviewerByLineageId]: makeSubagentShell(reviewerByLineageId, teamThreadId),
            [reviewerByContextId]: makeSubagentShell(reviewerByContextId, teamThreadId),
            [coderId]: makeSubagentShell(coderId, teamThreadId),
          },
          configLayer,
          {
            [teamThreadId]: [
              {
                origin: "app_owned",
                childThreadId: reviewerByLineageId,
                prompt: taskPrompt({ task: "Adversarial review of diff", role: "review" }),
              },
              {
                origin: "app_owned",
                childThreadId: reviewerByContextId,
                prompt: "Audit PR changes",
              },
              {
                origin: "app_owned",
                childThreadId: coderId,
                prompt: taskPrompt({ task: "Implement slice", role: "implementation" }),
              },
            ],
          },
        );

        yield* pinClock;
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make("node:reviewer-ctx"),
          childThreadId: reviewerByContextId,
          ownerRole: "security-reviewer",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));

        // Seed scratchpad & checklist as Orchestrator.
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              note: "Internal implementation note",
            }),
          );
          yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [{ id: "slice-1", text: "Implement slice" }],
            }),
          );
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));

        // Both reviewer threads are denied on ALL ec_scratchpad actions with policy guidance.
        for (const reviewerId of [reviewerByLineageId, reviewerByContextId] as const) {
          for (const params of [
            { action: "read" as const },
            { action: "read" as const, checklistItemId: "slice-1" },
            { action: "append" as const, note: "should be blocked" },
            { action: "write" as const, note: "should be blocked" },
            { action: "clear" as const },
          ]) {
            const failure = yield* expectMcpFailure(
              Effect.gen(function* () {
                const toolkit = yield* ScratchpadToolkit;
                return yield* toolkit
                  .handle("ec_scratchpad", params)
                  .pipe(Stream.unwrap, Stream.runCollect);
              }).pipe(Effect.provide(makeLayer(reviewerId, true))),
            );
            expect(failure.code).toBe("capability_denied");
            if (params.action === "read" || reviewerId === reviewerByContextId) {
              expect(failure.message).toContain("ec_checklist");
              expect(failure.message).toContain("ec_diff");
              expect(failure.message).toContain("ec_verify");
            }
          }

          // Reviewer still retains ec_checklist read access.
          const checklistRead = yield* Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            return yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
          }).pipe(Effect.provide(makeLayer(reviewerId, true)));
          expect(checklistRead?.items).toHaveLength(1);
        }

        // Coder retains full ec_scratchpad access.
        const coderRead = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(toolkit.handle("ec_scratchpad", { action: "read" }));
        }).pipe(Effect.provide(makeLayer(coderId, true)));
        expect(coderRead?.notes).toContain("Internal implementation note");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

const checklistCapFixture = Effect.fn("ScratchpadTest.checklistCapFixture")(function* () {
  const configLayer = Layer.succeedContext(
    yield* Layer.build(ServerConfig.layerTest(process.cwd(), { prefix: "checklist-cap-tool-" })),
  );
  const leadId = ThreadId.make("thread:cap-lead");
  const idleId = ThreadId.make("thread:cap-idle");
  const coderId = ThreadId.make("thread:cap-coder");
  const reviewerId = ThreadId.make("thread:cap-reviewer");
  const plannerId = ThreadId.make("thread:cap-planner");
  const nestedId = ThreadId.make("thread:cap-nested");
  const delegate = (id: ThreadId, parentThreadId: ThreadId) => ({
    ...liveThreadShell(id),
    lineage: {
      rootThreadId: leadId,
      parentThreadId,
      relationshipToParent: "subagent" as const,
    },
  });
  const makeLayer = makeCallerLayer(
    {
      [leadId]: liveThreadShell(leadId),
      [idleId]: liveThreadShell(idleId, { activeRunId: null }),
      [coderId]: {
        ...delegate(coderId, leadId),
        creationSource: "mcp",
        forkedFrom: { type: "node", nodeId: NodeId.make(`subagent:${leadId}:0`) },
        modelSelection: { ...liveThreadShell(coderId).modelSelection!, model: "gpt-6.2-sol" },
      },
      [reviewerId]: delegate(reviewerId, leadId),
      [plannerId]: delegate(plannerId, leadId),
      [nestedId]: { ...delegate(nestedId, coderId), title: "Orchestrator" },
    },
    configLayer,
    {
      [leadId]: [
        { origin: "app_owned", childThreadId: coderId, prompt: "Team Implementation" },
        { origin: "app_owned", childThreadId: reviewerId, prompt: "Team Reviewer" },
        { origin: "app_owned", childThreadId: plannerId, prompt: "Team Planner" },
      ],
      [coderId]: [{ origin: "app_owned", childThreadId: nestedId, prompt: "Team Orchestrator" }],
    },
  );
  const asLead = makeLayer(leadId, false);
  const read = Effect.gen(function* () {
    const toolkit = yield* ScratchpadToolkit;
    return yield* lastResult(toolkit.handle("ec_checklist", { action: "read" }));
  }).pipe(Effect.provide(asLead));

  yield* pinClock;
  yield* Effect.gen(function* () {
    const toolkit = yield* ScratchpadToolkit;
    yield* lastResult(
      toolkit.handle("ec_checklist", {
        action: "set",
        items: [
          { id: "target", text: "Fix parser", status: "in_progress" },
          { id: "other", text: "Other work" },
        ],
      }),
    );
  }).pipe(Effect.provide(asLead));
  const scope = yield* teamScratchpadScope(leadId).pipe(Effect.provide(configLayer));
  yield* recordChecklistVerificationAttempt(scope, {
    id: "target",
    passed: false,
    rootErrorSignature: "Parser test failed",
  }).pipe(Effect.provide(configLayer));
  return {
    asLead,
    makeLayer,
    leadId,
    idleId,
    coderId,
    reviewerId,
    plannerId,
    nestedId,
    read,
    configLayer,
  };
});

it.effect("connects scoped notes to the assignment, dependency threads and settled handoffs", () =>
  Effect.gen(function* () {
    const { asLead, makeLayer, configLayer, leadId, coderId, plannerId, nestedId, idleId } =
      yield* checklistCapFixture();
    const scope = yield* teamScratchpadScope(leadId).pipe(Effect.provide(configLayer));
    const planTask = NodeId.make("task:plan");
    yield* mutateTeamChecklist(scope, {
      action: "add",
      items: [
        { id: "plan", text: "Plan parser", status: "completed" },
        { id: "parse", text: "Parse identifiers", dependsOn: ["plan"] },
      ],
    });
    for (const [taskId, childThreadId, checklistItemId, ownerRole] of [
      [planTask, plannerId, "plan", "planner"],
      [NodeId.make("task:code"), coderId, "parse", "coder"],
      [NodeId.make("task:unrelated"), nestedId, "other", "coder"],
      [NodeId.make("task:foreign"), idleId, "parse", "coder"],
      [NodeId.make("task:removed"), ThreadId.make("gone"), "parse", "coder"],
    ] as const) {
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId,
        childThreadId,
        checklistItemId,
        ownerRole,
        baseSha: null,
        ...(taskId === planTask ? { recordToScratchpad: { heading: "Plan" } } : {}),
      });
    }
    yield* settleTeamDelegatedTask(scope, {
      taskId: planTask,
      terminalStatus: "completed",
      terminalRunId: null,
      verbatimSummary: "Preserve trailing spaces.",
    });
    const note = "Identifiers may contain underscores.";
    const checkpoint = yield* Effect.gen(function* () {
      const toolkit = yield* ScratchpadToolkit;
      return yield* lastResult(
        toolkit.handle("ec_scratchpad", {
          action: "append",
          kind: "checkpoint",
          note,
          verified: false,
        }),
      );
    }).pipe(Effect.provide(makeLayer(coderId, true)));
    yield* Effect.gen(function* () {
      const toolkit = yield* ScratchpadToolkit;
      const read = (checklistItemId: string, query?: string) =>
        lastResult(
          toolkit.handle("ec_scratchpad", {
            action: "read",
            checklistItemId,
            ...(query ? { query } : {}),
          }),
        );
      const other = yield* lastResult(
        toolkit.handle("ec_scratchpad", {
          action: "append",
          checklistItemId: "other",
          note,
        }),
      );
      expect(other?.entryId).not.toBe(checkpoint?.entryId);
      const result = yield* read("parse");
      expect(result?.entries?.map((entry) => entry.metadata?.id)).toEqual([checkpoint?.entryId]);
      expect(result?.context?.item).toMatchObject({ id: "parse", status: "pending" });
      expect(result?.context?.dependencies).toMatchObject([{ id: "plan", status: "completed" }]);
      expect(result?.context?.threads).toHaveLength(2);
      expect(result?.context?.threads).toContainEqual(
        expect.objectContaining({
          threadId: plannerId,
          taskId: planTask,
          checklistItemId: "plan",
          link: expect.stringContaining(plannerId),
        }),
      );
      expect(JSON.stringify(result)).not.toContain(nestedId);
      expect(JSON.stringify(result).split(note)).toHaveLength(2);
      expect(yield* read("parse")).toMatchObject({ unchanged: true });
      const unrelated = yield* lastResult(
        toolkit.handle("ec_scratchpad", {
          action: "append",
          checklistItemId: "other",
          note: "A different assignment changed.",
        }),
      );
      expect(yield* read("parse")).toMatchObject({
        unchanged: true,
        revision: unrelated?.revision,
      });
      const plan = yield* read("plan", "underscores");
      const saved = yield* readTeamDelegatedTaskContext(scope, planTask);
      expect(saved?.scratchpadEntryId).toEqual(plan?.entries?.[0]?.metadata?.id);
      expect(saved?.scratchpadEntryId).toBeDefined();
      for (const override of [
        { id: saved!.scratchpadEntryId! },
        { supersedesId: saved!.scratchpadEntryId! },
      ]) {
        const conflict = yield* expectMcpFailure(
          toolkit
            .handle("ec_scratchpad", {
              action: "append",
              checklistItemId: "other",
              note: "A different decision",
              ...override,
            })
            .pipe(Stream.unwrap, Stream.runCollect),
        );
        expect(conflict.code).toBe("invalid_request");
      }
      const exact = yield* lastResult(
        toolkit.handle("ec_scratchpad", {
          action: "read",
          id: saved!.scratchpadEntryId!,
        }),
      );
      expect(exact?.entries).toHaveLength(1);
      expect(exact?.entries?.[0]?.text).toContain("Preserve trailing spaces.");
      expect(
        result?.context?.threads.find((thread) => thread.threadId === plannerId)?.entryId,
      ).toEqual(saved?.scratchpadEntryId);
      expect(plan?.entries).toMatchObject([
        {
          text: expect.stringContaining("Preserve trailing spaces."),
          metadata: { checklistItemId: "plan", kind: "handoff", verified: false },
        },
      ]);
      yield* mutateTeamChecklist(scope, {
        action: "update",
        id: "parse",
        status: "blocked",
        blockedReason: "Waiting",
      });
      expect((yield* read("parse"))?.context?.item.status).toBe("blocked");
      const failure = yield* expectMcpFailure(
        toolkit
          .handle("ec_scratchpad", {
            action: "append",
            checklistItemId: "missing",
            note: "Unlinked",
          })
          .pipe(Stream.unwrap, Stream.runCollect),
      );
      expect(failure.code).toBe("invalid_request");
    }).pipe(Effect.provide(asLead));
    for (const role of ["implementation", "inspector"] as const) {
      const caller = makeLayer(coderId, true, {
        subagentsByThread: {
          [leadId]: [
            {
              origin: "app_owned",
              childThreadId: coderId,
              prompt: taskPrompt({ role, task: "Check parser" }),
            },
          ],
        },
      });
      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        const result = yield* lastResult(
          toolkit.handle("ec_scratchpad", {
            action: "read",
            checklistItemId: "parse",
          }),
        );
        expect(result?.context?.threads.map((thread) => thread.threadId)).toEqual(
          role === "inspector" ? [] : [plannerId],
        );
      }).pipe(Effect.provide(caller));
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps prerequisite threads and bounds item reads after repeated review rounds", () =>
  Effect.gen(function* () {
    const { leadId, plannerId, configLayer } = yield* checklistCapFixture();
    const scope = yield* teamScratchpadScope(leadId).pipe(Effect.provide(configLayer));
    yield* mutateTeamChecklist(scope, {
      action: "add",
      items: [{ id: "parse", text: "Accept strings", dependsOn: ["other"] }],
    });
    const children = [
      plannerId,
      ...Array.from({ length: 6 }, (_, i) => ThreadId.make(`review-${i}`)),
    ];
    const shells = { [leadId]: liveThreadShell(leadId) };
    for (const childThreadId of children) {
      const planning = childThreadId === plannerId;
      shells[childThreadId] = {
        ...liveThreadShell(childThreadId),
        lineage: { parentThreadId: leadId, rootThreadId: leadId, relationshipToParent: "subagent" },
      };
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: NodeId.make(`task:${childThreadId}`),
        childThreadId,
        baseSha: null,
        ownerRole: planning ? "planner" : "reviewer",
        checklistItemId: planning ? "other" : "parse",
      });
      if (!planning)
        yield* mutateTeamScratchpad(scope, {
          action: "append",
          checklistItemId: "parse",
          note: `Round ${childThreadId}`,
        });
    }
    yield* Effect.gen(function* () {
      const toolkit = yield* ScratchpadToolkit;
      const input = { action: "read", checklistItemId: "parse" } as const;
      const current = yield* lastResult(toolkit.handle("ec_scratchpad", input));
      const links = current?.context?.threads.map((thread) => thread.threadId);
      expect(links).toHaveLength(4);
      expect(links).toContain(plannerId);
      expect(links).toContain(children.at(-1));
      expect(current?.context?.truncated).toBe(true);
      expect(current?.entries).toHaveLength(5);
      expect(current?.truncated).toBe(true);
      const all = yield* lastResult(toolkit.handle("ec_scratchpad", { ...input, limit: 6 }));
      expect(all?.entries).toHaveLength(6);
      const latest = yield* lastResult(toolkit.handle("ec_scratchpad", { ...input, tail: 1 }));
      expect(latest?.entries?.map((entry) => entry.text)).toEqual(["Round review-5"]);
    }).pipe(Effect.provide(makeCallerLayer(shells, configLayer)(leadId, false)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const extendCapInput = {
  action: "extend_cap",
  checklistItemId: "target",
  reason: "User approved another round.",
} as const;

it.effect("attributes a granted cap replay and reassignment to their implementation run", () =>
  Effect.gen(function* () {
    const { asLead, configLayer, leadId, coderId } = yield* checklistCapFixture();
    const scope = yield* teamScratchpadScope(leadId).pipe(Effect.provide(configLayer));
    yield* recordTeamDelegatedTaskContext(scope, {
      taskId: NodeId.make(`subagent:${leadId}:0`),
      childThreadId: coderId,
      ownerRole: "coder",
      checklistItemId: "target",
      baseSha: null,
    });
    const outcomes: Array<{ threadId: ThreadId; model: string; key: string; result: string }> = [];
    const layer = Layer.merge(
      asLead,
      Layer.mock(SimMemoryService.SimMemoryService)({
        recordRunOutcome: (run, outcome) =>
          Effect.sync(() => {
            outcomes.push({
              threadId: run.threadId,
              model: run.model,
              key: outcome.key,
              result: outcome.result,
            });
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* ScratchpadToolkit;
      const before = (yield* lastResult(toolkit.handle("ec_checklist", { action: "read" })))!;
      const input = { ...extendCapInput, expectedRevision: before.revision };
      const requested = (yield* lastResult(toolkit.handle("ec_checklist", input)))!;
      expect(requested.extension).toBe("awaiting_user");
      expect(outcomes).toEqual([]);
      const requestId = requested.items[0]!.capRequest!.requestId;
      yield* decideChecklistCapExtension({
        threadId: leadId,
        checklistItemId: "target",
        requestId,
        decision: "approve",
      });
      for (let index = 0; index < 2; index++) {
        expect((yield* lastResult(toolkit.handle("ec_checklist", input)))?.extension).toBe(
          "granted",
        );
      }
      yield* lastResult(
        toolkit.handle("ec_checklist", {
          action: "reassign_item",
          id: "target",
          reason: "Try the next implementation approach",
        }),
      );
      expect(outcomes).toHaveLength(3);
      expect(outcomes[0]).toEqual({
        threadId: coderId,
        model: "gpt-6.2-sol",
        key: `checklist:extend_cap:target:${requestId}`,
        result: "retry",
      });
      expect(outcomes[1]).toEqual(outcomes[0]);
      expect(outcomes[2]).toEqual({
        threadId: coderId,
        model: "gpt-6.2-sol",
        key: expect.stringMatching(/^checklist:retry:target:/),
        result: "retry",
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_checklist extend_cap accepts a current :partial revision, replays it, and rejects stale writes",
  () =>
    Effect.gen(function* () {
      const { asLead, configLayer, leadId, coderId } = yield* checklistCapFixture();
      const scope = yield* teamScratchpadScope(leadId).pipe(Effect.provide(configLayer));
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: NodeId.make(`subagent:${leadId}:0`),
        childThreadId: coderId,
        ownerRole: "coder",
        checklistItemId: "target",
        baseSha: null,
      });
      const outcomes: Array<{ threadId: ThreadId; key: string; result: string }> = [];
      const layer = Layer.merge(
        asLead,
        Layer.mock(SimMemoryService.SimMemoryService)({
          recordRunOutcome: (run, outcome) =>
            Effect.sync(() => {
              outcomes.push({
                threadId: run.threadId,
                key: outcome.key,
                result: outcome.result,
              });
            }),
        }),
      );
      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        const full = (yield* lastResult(toolkit.handle("ec_checklist", { action: "read" })))!;
        const targeted = (yield* lastResult(
          toolkit.handle("ec_checklist", { action: "read", id: "target" }),
        ))!;
        expect(targeted.revision).toBe(`${full.revision}:partial`);

        const input = { ...extendCapInput, expectedRevision: targeted.revision };
        const requested = (yield* lastResult(toolkit.handle("ec_checklist", input)))!;
        expect(requested.extension).toBe("awaiting_user");
        const targetItem = requested.items.find((item) => item.id === "target");
        expect(targetItem?.capRequest?.originRevision).toBe(full.revision);
        const requestId = targetItem!.capRequest!.requestId;

        const pendingReplay = (yield* lastResult(toolkit.handle("ec_checklist", input)))!;
        expect(pendingReplay.extension).toBe("awaiting_user");
        expect(
          pendingReplay.items.find((item) => item.id === "target")?.capRequest?.requestId,
        ).toBe(requestId);

        yield* decideChecklistCapExtension({
          threadId: leadId,
          checklistItemId: "target",
          requestId,
          decision: "approve",
        });

        const granted = (yield* lastResult(toolkit.handle("ec_checklist", input)))!;
        expect(granted.extension).toBe("granted");
        const grantedReplay = (yield* lastResult(toolkit.handle("ec_checklist", input)))!;
        expect(grantedReplay.extension).toBe("granted");
        expect(outcomes).toHaveLength(2);
        expect(outcomes[0]).toEqual({
          threadId: coderId,
          key: `checklist:extend_cap:target:${requestId}`,
          result: "retry",
        });
        expect(outcomes[1]).toEqual(outcomes[0]);

        yield* lastResult(
          toolkit.handle("ec_checklist", {
            action: "update_item",
            id: "other",
            text: "Edited elsewhere",
          }),
        );
        const staleFailure = yield* expectMcpFailure(
          lastResult(
            toolkit.handle("ec_checklist", {
              ...extendCapInput,
              reason: "Stale partial retry after edit",
              expectedRevision: targeted.revision,
            }),
          ),
        );
        expect(staleFailure.message).toContain("Checklist revision changed");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("extends only the named checklist item's cap and keeps its verification history", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { asLead, read, configLayer, leadId } = yield* checklistCapFixture();
      const request = (amounts: {
        additionalReviewRounds?: number;
        additionalFixRounds?: number;
      }) =>
        Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return (yield* lastResult(
            toolkit.handle("ec_checklist", { ...extendCapInput, ...amounts }),
          ))!;
        }).pipe(Effect.provide(asLead));
      const approve = (requestId: string) =>
        Effect.gen(function* () {
          const request = yield* decideChecklistCapExtension({
            threadId: leadId,
            checklistItemId: "target",
            requestId,
            decision: "approve",
          });
          if (request !== undefined) {
            const scope = yield* teamScratchpadScope(leadId);
            yield* confirmChecklistCapContinuation(scope, request);
          }
        }).pipe(Effect.provide(configLayer));
      const first = yield* request({ additionalReviewRounds: 2, additionalFixRounds: 0 });
      expect(first.items[0]?.capRequest?.grant).toMatchObject({
        reviewIncrement: 2,
        fixIncrement: 0,
      });
      yield* approve(first.items[0]!.capRequest!.requestId);
      const result = yield* request({});
      expect(result.extension).toBe("awaiting_user");
      expect(result.items[0]?.capExtensions).toHaveLength(1);
      const pending = (yield* read)!.items[0]!.capRequest!;
      yield* Effect.all([approve(pending.requestId), approve(pending.requestId)], {
        concurrency: 2,
      });
      const stored = (yield* read)!.items;
      expect(stored[0]?.capExtensions).toHaveLength(2);
      expect(stored[0]?.capExtensions?.[1]).toEqual({
        recordedAt: isoAtOffsetMs(0),
        reason: extendCapInput.reason,
        reviewIncrement: 4,
        fixIncrement: 4,
      });
      expect(stored[0]?.verificationRetryCount).toBe(1);
      expect(stored[1]).toEqual(first.items[1]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("denies cap extensions to delegated, native subagent, and stale callers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { makeLayer, leadId, idleId, coderId, reviewerId, plannerId, nestedId, read } =
        yield* checklistCapFixture();
      const before = yield* read;
      for (const [id, subagent, code] of [
        [coderId, false, "capability_denied"],
        [reviewerId, false, "capability_denied"],
        [plannerId, false, "capability_denied"],
        [nestedId, false, "capability_denied"],
        [leadId, true, "capability_denied"],
        [idleId, false, "parent_not_active"],
      ] as const) {
        const failure = yield* expectMcpFailure(
          Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            return yield* lastResult(toolkit.handle("ec_checklist", extendCapInput));
          }).pipe(Effect.provide(makeLayer(id, subagent))),
        );
        expect(failure.code).toBe(code);
      }
      expect(yield* read).toEqual(before);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects stale or malformed checklist cap grants without mutation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { asLead, read } = yield* checklistCapFixture();
      const before = yield* read;
      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        for (const invalid of [
          { expectedRevision: "stale" },
          { checklistItemId: "missing" },
          { reason: "   " },
          { additionalReviewRounds: 0, additionalFixRounds: 0 },
          { id: "other" },
          { status: "completed" },
          { items: [{ id: "other", text: "Rewrite" }] },
        ] as const) {
          const failure = yield* expectMcpFailure(
            lastResult(toolkit.handle("ec_checklist", { ...extendCapInput, ...invalid })),
          );
          expect(failure.code).toBe("invalid_request");
        }
        for (const invalid of [
          { additionalReviewRounds: 101 },
          { additionalReviewRounds: -1 },
          { additionalReviewRounds: 1.5 },
          { additionalFixRounds: 7 },
          { additionalFixRounds: -1 },
          { additionalFixRounds: 1.5 },
        ]) {
          const rejected = yield* Effect.exit(
            lastResult(toolkit.handle("ec_checklist", { ...extendCapInput, ...invalid })),
          );
          expect(Exit.isFailure(rejected) && Cause.squash(rejected.cause)).toMatchObject({
            reason: { _tag: "ToolParameterValidationError" },
          });
        }
      }).pipe(Effect.provide(asLead));
      expect(yield* read).toEqual(before);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects unknown checklist cap grant fields before they can trigger defaults", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { asLead, read } = yield* checklistCapFixture();
      const before = yield* read;
      yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        const invalidFields = [
          { reviewIncrement: 0, fixIncrement: 1, capExtensions: [] },
          { reviewIncrement: 0 },
          { fixIncrement: 1 },
          { capExtensions: [] },
          { additionalFixRound: 1 },
        ];
        for (const invalid of invalidFields) {
          const rejected = yield* Effect.exit(
            lastResult(toolkit.handle("ec_checklist", { ...extendCapInput, ...invalid })),
          );
          expect(Exit.isFailure(rejected) && Cause.squash(rejected.cause)).toMatchObject({
            reason: { _tag: "ToolParameterValidationError" },
          });
        }
        expect(
          yield* lastResult(toolkit.handle("ec_checklist", { action: "read", extra: true })),
        ).toEqual(before);
      }).pipe(Effect.provide(asLead));
      expect(yield* read).toEqual(before);

      const result = yield* Effect.gen(function* () {
        const toolkit = yield* ScratchpadToolkit;
        return yield* lastResult(
          toolkit.handle("ec_checklist", {
            ...extendCapInput,
            additionalReviewRounds: 0,
            additionalFixRounds: 1,
          }),
        );
      }).pipe(Effect.provide(asLead));
      expect(result?.items[0]?.capExtensions).toBeUndefined();
      expect(result?.items[0]?.capRequest?.grant).toEqual({
        recordedAt: isoAtOffsetMs(0),
        reason: extendCapInput.reason,
        reviewIncrement: 0,
        fixIncrement: 1,
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "exposes lessonDistillationStatus and distilledLessonId on ec_checklist and enforces retry distillation gate",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "checklist-distill-tool-" });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-distill-tool");

        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [{ id: "slice-distill", text: "Fix flaky parser", status: "in_progress" }],
            }),
          );
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));

        yield* recordChecklistVerificationAttempt(scope, {
          id: "slice-distill",
          passed: false,
          rootErrorSignature: "parse err 1",
        }).pipe(Effect.provide(configLayer));
        yield* recordChecklistVerificationAttempt(scope, {
          id: "slice-distill",
          passed: false,
          rootErrorSignature: "parse err 2",
        }).pipe(Effect.provide(configLayer));

        const evidence = [
          {
            kind: "test" as const,
            passed: true,
            summary: "Parser tests green",
            recordedAt: "2026-11-24T08:30:00.000Z",
          },
        ];

        const blocked = yield* expectMcpFailure(
          Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            return yield* toolkit
              .handle("ec_checklist", {
                action: "update_item",
                id: "slice-distill",
                status: "completed",
                enforceEvidenceGate: true,
                verificationEvidence: evidence,
              })
              .pipe(Stream.unwrap, Stream.runCollect);
          }).pipe(Effect.provide(makeLayer(teamThreadId, false))),
        );
        expect(blocked.code).toBe("invalid_request");

        const completed = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          return yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: "slice-distill",
              status: "completed",
              enforceEvidenceGate: true,
              verificationEvidence: evidence,
              lessonDistillationStatus: "distilled",
              distilledLessonId: "les-12345678",
            }),
          );
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
        const done = completed?.items.find((item) => item.id === "slice-distill");
        expect(done?.status).toBe("completed");
        expect(done?.lessonDistillationStatus).toBe("distilled");
        expect(done?.distilledLessonId).toBe("les-12345678");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it("validates aligned ec_checklist and ec_scratchpad MCP schema limits", () => {
  const decodeChecklistParams = Schema.decodeUnknownSync(
    ScratchpadToolkit.tools.ec_checklist.parametersSchema,
  );
  const decodeScratchpadParams = Schema.decodeUnknownSync(
    ScratchpadToolkit.tools.ec_scratchpad.parametersSchema,
  );

  const makeEvidence = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      kind: "test" as const,
      passed: true,
      summary: `Verification check #${index + 1}`,
      recordedAt: "2026-11-24T08:30:00.000Z",
    }));

  expect(
    decodeChecklistParams({
      action: "update_item",
      id: "evidence-item",
      verificationEvidence: makeEvidence(101),
    }).verificationEvidence,
  ).toHaveLength(101);
  expect(
    decodeChecklistParams({
      action: "update_item",
      id: "evidence-item",
      verificationEvidence: makeEvidence(300),
    }).verificationEvidence,
  ).toHaveLength(300);
  expect(() =>
    decodeChecklistParams({
      action: "update_item",
      id: "evidence-item",
      verificationEvidence: makeEvidence(301),
    }),
  ).toThrow();

  const hundredFiles = Array.from({ length: 100 }, (_, index) => `src/file-${index + 1}.ts`);
  expect(
    decodeScratchpadParams({
      action: "read",
      limit: MAX_THREAD_SCRATCHPAD_WS_LIMIT,
      tail: MAX_THREAD_SCRATCHPAD_WS_LIMIT,
      maxBytes: 983_040,
    }),
  ).toMatchObject({
    limit: 400,
    tail: 400,
    maxBytes: 983_040,
  });
  expect(() =>
    decodeScratchpadParams({ action: "read", limit: MAX_THREAD_SCRATCHPAD_WS_LIMIT + 1 }),
  ).toThrow();
  expect(() =>
    decodeScratchpadParams({ action: "read", tail: MAX_THREAD_SCRATCHPAD_WS_LIMIT + 1 }),
  ).toThrow();
  expect(() =>
    decodeScratchpadParams({
      action: "read",
      maxBytes: 983_041,
    }),
  ).toThrow();
  expect(
    decodeScratchpadParams({
      action: "append",
      note: "files check",
      files: hundredFiles,
    }).files,
  ).toHaveLength(100);
  expect(() =>
    decodeScratchpadParams({
      action: "append",
      note: "too many files",
      files: [...hundredFiles, "src/file-101.ts"],
    }),
  ).toThrow();
  expect(
    decodeScratchpadParams({
      action: "write",
      note: "a".repeat(MAX_TEAM_SCRATCHPAD_FILE_BYTES),
    }).note?.length,
  ).toBe(MAX_TEAM_SCRATCHPAD_FILE_BYTES);
  expect(() =>
    decodeScratchpadParams({
      action: "write",
      note: "a".repeat(MAX_TEAM_SCRATCHPAD_FILE_BYTES + 1),
    }),
  ).toThrow();
});

it.effect(
  "enforces aligned verificationEvidence, scratchpad MCP, multibyte file, and WS page limits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "scratchpad-aligned-limits-" });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-aligned-limits");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const decodeWireScratchpad = Schema.decodeUnknownEffect(OrchestrationV2ThreadScratchpad);
        const encodeWireScratchpad = Schema.encodeEffect(OrchestrationV2ThreadScratchpad);
        const makeEvidence = (count: number) =>
          Array.from({ length: count }, (_, index) => ({
            kind: "test" as const,
            passed: true,
            summary: `Verification check #${index + 1}`,
            recordedAt: "2026-11-24T08:30:00.000Z",
          }));
        const hundredFiles = Array.from({ length: 100 }, (_, index) => `src/file-${index + 1}.ts`);

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;

          yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "set",
              items: [
                { id: "legacy-item", text: "Legacy without evidence", status: "completed" },
                {
                  id: "evidence-item",
                  text: "Track many verification runs",
                  status: "in_progress",
                },
              ],
            }),
          );

          for (const count of [101, 300]) {
            const updated = yield* lastResult(
              toolkit.handle("ec_checklist", {
                action: "update_item",
                id: "evidence-item",
                verificationEvidence: makeEvidence(count),
              }),
            );
            expect(Buffer.byteLength(JSON.stringify(updated), "utf8")).toBeLessThanOrEqual(16_384);
            expect(updated?.items.some((item) => item.id === "evidence-item")).toBe(true);

            const persisted = yield* readTeamScratchpad(teamThreadId);
            const decodedWire = yield* decodeWireScratchpad(persisted);
            const roundTripped = yield* encodeWireScratchpad(decodedWire);
            const wireLegacy = roundTripped.checklist.find((item) => item.id === "legacy-item");
            const wireItem = roundTripped.checklist.find((item) => item.id === "evidence-item");
            expect(wireLegacy?.verificationEvidence).toBeUndefined();
            expect(wireItem?.verificationEvidence).toHaveLength(count);
          }

          const persistenceOverflow = yield* expectMcpFailure(
            mutateTeamChecklist(scope, {
              action: "update_item",
              id: "evidence-item",
              text: "This change must not persist",
              verificationEvidence: makeEvidence(301),
            }),
          );
          expect(persistenceOverflow.code).toBe("invalid_request");
          expect(persistenceOverflow.message).toMatch(/at most 300/i);

          const persistedAfterOverflow = yield* readTeamScratchpad(teamThreadId);
          const survivedItem = persistedAfterOverflow.checklist.find(
            (item) => item.id === "evidence-item",
          );
          expect(survivedItem?.text).toBe("Track many verification runs");
          expect(survivedItem?.verificationEvidence?.map(({ summary }) => summary)).toEqual(
            makeEvidence(300).map(({ summary }) => summary),
          );

          const extraEvidence = makeEvidence(25).map((row) => ({
            ...row,
            summary: `New ${row.summary}`,
          }));
          yield* lastResult(
            toolkit.handle("ec_checklist", {
              action: "update_item",
              id: "evidence-item",
              verificationEvidence: extraEvidence,
            }),
          );
          const afterMerge = yield* readTeamScratchpad(teamThreadId);
          expect(
            afterMerge.checklist
              .find((item) => item.id === "evidence-item")
              ?.verificationEvidence?.map(({ summary }) => summary),
          ).toEqual(
            [...makeEvidence(300).slice(25), ...extraEvidence].map(({ summary }) => summary),
          );

          let manyEntriesRaw = "";
          const baseMs = PINNED_TIME;
          for (let index = 1; index <= 405; index += 1) {
            manyEntriesRaw = appendScratchpadNote(manyEntriesRaw, {
              author: "Coder",
              note: `Entry #${index} ${"x".repeat(3_050)}`,
              timestamp: DateTime.formatIso(DateTime.makeUnsafe(baseMs + index * 1_000)),
            }).content;
          }
          yield* fs.makeDirectory(scope.dir, { recursive: true });
          yield* fs.writeFileString(scope.scratchpadPath, manyEntriesRaw);

          const read150 = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              limit: 150,
              maxBytes: DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
            }),
          );
          expect(read150?.truncated).toBe(true);
          expect(Buffer.byteLength(read150?.notes ?? "", "utf8")).toBeLessThanOrEqual(
            DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
          );
          expect(read150?.notes).toContain("Entry #405 ");

          let compactEntriesRaw = "";
          for (let index = 1; index <= 405; index += 1) {
            compactEntriesRaw = appendScratchpadNote(compactEntriesRaw, {
              author: "Coder",
              note: `Compact #${index}`,
              timestamp: DateTime.formatIso(DateTime.makeUnsafe(baseMs + index * 1_000)),
            }).content;
          }
          yield* fs.writeFileString(scope.scratchpadPath, compactEntriesRaw);

          const read250 = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", limit: 250 }),
          );
          expect(read250?.truncated).toBe(true);
          const read250Blocks = (read250?.notes ?? "").split("\n\n");
          expect(read250Blocks).toHaveLength(250);
          expect(read250Blocks).toEqual(
            Array.from({ length: 250 }, (_, offset) => `### [Coder]\nCompact #${offset + 156}`),
          );

          const tail400 = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", tail: 400 }),
          );
          expect(tail400?.truncated).toBe(true);
          const tail400Blocks = (tail400?.notes ?? "").split("\n\n");
          expect(tail400Blocks).toHaveLength(400);
          expect(tail400Blocks).toEqual(
            Array.from({ length: 400 }, (_, offset) => `### [Coder]\nCompact #${offset + 6}`),
          );

          // Exercise the WS scratchpad page path at 400 entries and >1.2 MiB payload.
          yield* fs.writeFileString(scope.scratchpadPath, manyEntriesRaw);
          const wsLarge400 = yield* readTeamScratchpad(teamThreadId, {
            limit: MAX_THREAD_SCRATCHPAD_WS_LIMIT,
            maxBytes: MAX_THREAD_SCRATCHPAD_WS_MAX_BYTES,
          });
          const wsLarge400Wire = yield* decodeWireScratchpad(wsLarge400);
          expect(wsLarge400Wire.entries).toHaveLength(400);
          expect(wsLarge400Wire.truncated).toBe(true);
          expect(wsLarge400Wire.nextCursor).not.toBeNull();
          expect(Buffer.byteLength(wsLarge400Wire.notes, "utf8")).toBeGreaterThan(1_200_000);
          expect(Buffer.byteLength(wsLarge400Wire.notes, "utf8")).toBeLessThanOrEqual(
            MAX_THREAD_SCRATCHPAD_WS_MAX_BYTES,
          );

          // Exercise exact 1,310,720-byte WS page cap and cursor continuation.
          const singleHuge = appendScratchpadNote("", {
            author: "Coder",
            note: `WS-START-${"z".repeat(1_350_000)}-WS-END`,
            timestamp: DateTime.formatIso(DateTime.makeUnsafe(baseMs + 900_000)),
          }).content;
          yield* fs.writeFileString(scope.scratchpadPath, singleHuge);
          const wsMaxBytesPage = yield* readTeamScratchpad(teamThreadId, {
            limit: MAX_THREAD_SCRATCHPAD_WS_LIMIT,
            maxBytes: MAX_THREAD_SCRATCHPAD_WS_MAX_BYTES,
          });
          const wsMaxBytesWire = yield* decodeWireScratchpad(wsMaxBytesPage);
          expect(Buffer.byteLength(wsMaxBytesWire.notes, "utf8")).toBe(
            MAX_THREAD_SCRATCHPAD_WS_MAX_BYTES,
          );
          expect(wsMaxBytesWire.notes.endsWith("-WS-END")).toBe(true);
          expect(wsMaxBytesWire.truncated).toBe(true);
          expect(wsMaxBytesWire.nextCursor).not.toBeNull();
          const wsRemainder = yield* readTeamScratchpad(teamThreadId, {
            cursor: wsMaxBytesWire.nextCursor!,
            maxBytes: MAX_THREAD_SCRATCHPAD_WS_MAX_BYTES,
          });
          expect(wsRemainder.notes.startsWith("### [Coder]\nWS-START-")).toBe(true);
          expect(wsRemainder.truncated).toBe(false);

          const wsDefaultPage = yield* readTeamScratchpad(teamThreadId);
          expect(Buffer.byteLength(wsDefaultPage.notes, "utf8")).toBe(327_680);

          const unicodeNote = appendScratchpadNote("", {
            author: "Coder",
            note: `MCP-START-${"界".repeat(400_000)}-MCP-END`,
            timestamp: DateTime.formatIso(DateTime.makeUnsafe(baseMs + 900_000)),
          }).content;
          yield* fs.writeFileString(scope.scratchpadPath, unicodeNote);
          const explicitMaxRead = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", maxBytes: 983_040 }),
          );
          const defaultRead = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read" }),
          );
          expect(defaultRead).toEqual(explicitMaxRead);
          expect(explicitMaxRead?.truncated).toBe(true);
          expect(Buffer.byteLength(JSON.stringify(explicitMaxRead), "utf8")).toBeLessThanOrEqual(
            16_384,
          );
          expect(explicitMaxRead?.notes?.split("\n\n").at(-1)).toMatch(/^界+-MCP-END$/u);

          // Exercise 100 files accepted on ec_scratchpad and multibyte overflow preserving prior bytes.
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "write",
              author: "Coder",
              note: "Baseline before files and overflow",
              expectedRevision: explicitMaxRead!.revision,
            }),
          );
          const withHundredFiles = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              kind: "file_ref",
              note: "Indexed 100 touched files",
              files: hundredFiles,
            }),
          );
          expect(withHundredFiles?.entryId).toBeDefined();
          const byLastFile = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              files: [hundredFiles[99]!],
            }),
          );
          expect(byLastFile?.entries?.[0]?.metadata?.files).toHaveLength(100);

          const beforeOverflow = yield* fs.readFileString(scope.scratchpadPath);
          const multibyteOverflow = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "append",
                author: "Coder",
                // 2,621,430 rockets = 10,485,720 UTF-8 bytes (< 10 MiB alone) and 5,242,860 UTF-16 units,
                // so schema accepts it while whole-file UTF-8 byte accounting (with header/marker) rejects it.
                note: "🚀".repeat(2_621_430),
              }),
            ),
          );
          expect(multibyteOverflow.code).toBe("invalid_request");
          expect(multibyteOverflow.message).toContain("10 MiB of UTF-8");
          expect(yield* fs.readFileString(scope.scratchpadPath)).toBe(beforeOverflow);
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("preserves 48-char slug directory compatibility for long alphanumeric thread IDs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "scratchpad-legacy-slug-" });
      const configLayer = Layer.succeedContext(
        yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
      );
      const longThreadId = ThreadId.make(
        "legacyAlphaNum0123456789abcdef0123456789abcdef0123456789",
      );
      const makeLayer = makeCallerLayer(
        { [longThreadId]: liveThreadShell(longThreadId) },
        configLayer,
      );
      yield* pinClock;

      // Compute the pre-upgrade 48-char slug + 12-char FNV-1a directory name independently.
      const hashThreadId = (value: string): string => {
        const bytes = new TextEncoder().encode(value);
        let h1 = 0x811c9dc5;
        let h2 = 0x050c5d1f;
        for (const byte of bytes) {
          h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ byte, 0x01000193) >>> 0;
        }
        return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`.slice(
          0,
          12,
        );
      };
      const config = yield* Effect.provide(ServerConfig.ServerConfig, configLayer);
      const legacyDirName = `${longThreadId.slice(0, 48)}-${hashThreadId(longThreadId)}`;
      const legacyDir = path.join(config.stateDir, TEAM_SCRATCHPAD_ROOT_DIR, legacyDirName);
      const seededRaw = appendScratchpadNote("", {
        author: "Coder",
        note: "Pre-upgrade long-thread scratchpad state",
        timestamp: DateTime.formatIso(DateTime.makeUnsafe(PINNED_TIME)),
      }).content;
      yield* fs.makeDirectory(legacyDir, { recursive: true });
      yield* fs.writeFileString(path.join(legacyDir, "scratchpad.md"), seededRaw);

      const scope = yield* teamScratchpadScope(longThreadId).pipe(Effect.provide(configLayer));
      expect(path.basename(scope.dir)).toBe(legacyDirName);
      expect(yield* fs.readFileString(scope.scratchpadPath)).toBe(seededRaw);

      const readResult = yield* readTeamScratchpad(longThreadId).pipe(
        Effect.provide(makeLayer(longThreadId, false)),
      );
      expect(readResult.notes).toContain("Pre-upgrade long-thread scratchpad state");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "caps scratchpad-index.json at 1 MiB for a single large structured checkpoint while preserving scratchpad.md",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "scratchpad-index-cap-" });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-index-cap");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");
        const checkpointBody = `CKPT-START-${"c".repeat(1_200_000 - 20)}-CKPT-END`;
        expect(Buffer.byteLength(checkpointBody, "utf8")).toBe(1_200_000);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const appended = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              kind: "checkpoint",
              heading: "Huge checkpoint",
              note: checkpointBody,
            }),
          );
          expect(appended?.entryId).toBeDefined();

          const indexRaw = yield* fs.readFileString(indexPath);
          const indexBytes = Buffer.byteLength(indexRaw, "utf8");
          expect(indexBytes).toBeGreaterThan(0);
          expect(indexBytes).toBeLessThanOrEqual(1_048_576);
          const parsedIndex = JSON.parse(indexRaw) as {
            readonly entries: ReadonlyArray<{
              readonly id: string;
              readonly text: string;
              readonly body: string;
              readonly metadata: { readonly kind: string };
            }>;
          };
          expect(parsedIndex.entries).toHaveLength(1);
          expect(parsedIndex.entries[0]?.id).toBe(appended?.entryId);
          expect(parsedIndex.entries[0]?.metadata.kind).toBe("checkpoint");
          expect(parsedIndex.entries[0]?.body.startsWith("CKPT-START-")).toBe(true);

          const fullMarkdown = yield* fs.readFileString(scope.scratchpadPath);
          expect(fullMarkdown).toContain(checkpointBody);

          // Also verify multibyte UTF-8 + JSON-escaped characters stay <= 1 MiB and valid UTF-8.
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "clear",
              expectedRevision: appended!.revision,
            }),
          );
          const multibyteEscaped = `MB-START-${'🚀"'.repeat(160_000)}-MB-END`;
          const appendedMultibyte = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              kind: "checkpoint",
              note: multibyteEscaped,
            }),
          );
          expect(appendedMultibyte?.entryId).toBeDefined();
          const multibyteIndexRaw = yield* fs.readFileString(indexPath);
          expect(Buffer.byteLength(multibyteIndexRaw, "utf8")).toBeLessThanOrEqual(1_048_576);
          expect(multibyteIndexRaw).not.toContain("\uFFFD");
          const parsedMultibyte = JSON.parse(multibyteIndexRaw) as {
            readonly entries: ReadonlyArray<{ readonly id: string; readonly body: string }>;
          };
          expect(parsedMultibyte.entries).toHaveLength(1);
          expect(parsedMultibyte.entries[0]?.id).toBe(appendedMultibyte?.entryId);
          expect(parsedMultibyte.entries[0]?.body.startsWith("MB-START-")).toBe(true);
          expect(yield* fs.readFileString(scope.scratchpadPath)).toContain(multibyteEscaped);
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves checkpoint metadata lookup across index compaction and subsequent adaptive-state updates",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-compacted-ckpt-lookup-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-compacted-ckpt-lookup");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");
        const checkpointBody = `CKPT-START-${"k".repeat(1_200_000 - 20)}-CKPT-END`;
        expect(Buffer.byteLength(checkpointBody, "utf8")).toBe(1_200_000);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const appended = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              kind: "checkpoint",
              heading: "Compacted checkpoint without idempotencyKey",
              note: checkpointBody,
            }),
          );
          expect(appended?.entryId).toBeDefined();

          const compactedIndexRaw = yield* fs.readFileString(indexPath);
          expect(Buffer.byteLength(compactedIndexRaw, "utf8")).toBeLessThanOrEqual(1_048_576);

          const filtered = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "checkpoint",
            }),
          );
          expect(filtered?.entries).toHaveLength(1);
          expect(filtered?.entries?.[0]?.metadata?.id).toBe(appended?.entryId);
          expect(filtered?.entries?.[0]?.metadata?.kind).toBe("checkpoint");
          expect(filtered?.truncated).toBe(true);
          expect(filtered?.entries?.[0]?.text).toContain("-CKPT-END");
          expect(Buffer.byteLength(filtered?.notes ?? "", "utf8")).toBeGreaterThan(0);
          expect(Buffer.byteLength(filtered?.notes ?? "", "utf8")).toBeLessThanOrEqual(
            DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
          );

          const wsRead = yield* readTeamScratchpad(teamThreadId);
          expect(wsRead.entries).toHaveLength(1);
          expect(wsRead.entries[0]?.metadata?.id).toBe(appended?.entryId);
          expect(wsRead.entries[0]?.metadata?.kind).toBe("checkpoint");

          const moderateTransition: ExecutionModeTransition = {
            fromMode: "augmented",
            toMode: "team",
            direction: "escalate",
            rationaleSummary: "Moderate escalation after compacted checkpoint",
            reasonCodes: ["multi_module_scope", "r".repeat(4_096)],
            activatedCapabilities: [],
            releasedRoles: [],
            transitionedAt: isoAtOffsetMs(1_000),
          };
          expect(isExecutionModeTransition(moderateTransition)).toBe(true);

          yield* recordAdaptiveStateToScratchpadStore(scope, {
            modeTransition: moderateTransition,
          });

          const indexAfterAdaptiveRaw = yield* fs.readFileString(indexPath);
          expect(Buffer.byteLength(indexAfterAdaptiveRaw, "utf8")).toBeLessThanOrEqual(1_048_576);

          const filteredAfterAdaptive = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "checkpoint",
              force: true,
            }),
          );
          expect(filteredAfterAdaptive?.entries).toHaveLength(1);
          expect(filteredAfterAdaptive?.entries?.[0]?.metadata?.id).toBe(appended?.entryId);
          expect(filteredAfterAdaptive?.entries?.[0]?.metadata?.kind).toBe("checkpoint");
          expect(filteredAfterAdaptive?.truncated).toBe(true);
          expect(filteredAfterAdaptive?.entries?.[0]?.text).toContain("-CKPT-END");

          const wsReadAfterAdaptive = yield* readTeamScratchpad(teamThreadId);
          expect(wsReadAfterAdaptive.entries).toHaveLength(1);
          expect(wsReadAfterAdaptive.entries[0]?.metadata?.id).toBe(appended?.entryId);
          expect(wsReadAfterAdaptive.entries[0]?.metadata?.kind).toBe("checkpoint");
          expect(wsReadAfterAdaptive.modeTransitions).toHaveLength(1);
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects oversized adaptive-state updates that exceed the 1 MiB index cap without mutating disk state",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-oversized-adaptive-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-oversized-adaptive");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const appended = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              kind: "checkpoint",
              heading: "Seeded checkpoint",
              note: "Seeded checkpoint before oversized transition",
            }),
          );
          expect(appended?.entryId).toBeDefined();

          const beforeIndexRaw = yield* fs.readFileString(indexPath);
          const beforeMarkdown = yield* fs.readFileString(scope.scratchpadPath);
          expect(Buffer.byteLength(beforeIndexRaw, "utf8")).toBeLessThanOrEqual(1_048_576);

          const oversizedTransition: ExecutionModeTransition = {
            fromMode: "augmented",
            toMode: "team",
            direction: "escalate",
            rationaleSummary: "Oversized adaptive mode transition",
            reasonCodes: ["r".repeat(1_050_000)],
            activatedCapabilities: [],
            releasedRoles: [],
            transitionedAt: isoAtOffsetMs(2_000),
          };
          expect(isExecutionModeTransition(oversizedTransition)).toBe(true);

          const failure = yield* expectMcpFailure(
            recordAdaptiveStateToScratchpadStore(scope, {
              modeTransition: oversizedTransition,
            }),
          );
          expect(failure.code).toBe("invalid_request");
          expect(failure.message).toContain("1 MiB");

          expect(yield* fs.readFileString(indexPath)).toBe(beforeIndexRaw);
          expect(yield* fs.readFileString(scope.scratchpadPath)).toBe(beforeMarkdown);

          const filtered = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "checkpoint",
            }),
          );
          expect(filtered?.entries).toHaveLength(1);
          expect(filtered?.entries?.[0]?.metadata?.id).toBe(appended?.entryId);
          expect(filtered?.entries?.[0]?.metadata?.kind).toBe("checkpoint");
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "does not let an older note matching a compacted checkpoint prefix steal checkpoint identity",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-prefix-collision-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const probeThreadId = ThreadId.make("thread:team-prefix-collision-probe");
        const teamThreadId = ThreadId.make("thread:team-prefix-collision");
        const makeLayer = makeCallerLayer(
          {
            [probeThreadId]: liveThreadShell(probeThreadId),
            [teamThreadId]: liveThreadShell(teamThreadId),
          },
          configLayer,
        );
        yield* pinClock;

        const checkpointBody = `CKPT-START-${"k".repeat(1_200_000 - 20)}-CKPT-END`;
        expect(Buffer.byteLength(checkpointBody, "utf8")).toBe(1_200_000);

        const probeScope = yield* teamScratchpadScope(probeThreadId).pipe(
          Effect.provide(configLayer),
        );
        const probeIndexPath = path.join(probeScope.dir, "scratchpad-index.json");

        const compactedPrefix = yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              kind: "checkpoint",
              heading: "Compacted checkpoint prefix test",
              note: checkpointBody,
            }),
          );
          const probeIndex = JSON.parse(yield* fs.readFileString(probeIndexPath)) as {
            entries: ReadonlyArray<{ text: string }>;
          };
          expect(probeIndex.entries).toHaveLength(1);
          return probeIndex.entries[0]!.text;
        }).pipe(Effect.provide(makeLayer(probeThreadId, false)));

        expect(compactedPrefix.length).toBeGreaterThan(0);
        expect(compactedPrefix).not.toContain("-CKPT-END");

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "write",
              note: compactedPrefix,
            }),
          );

          const appended = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              kind: "checkpoint",
              heading: "Compacted checkpoint prefix test",
              note: checkpointBody,
            }),
          );
          expect(appended?.entryId).toBeDefined();

          const parsedIndex = JSON.parse(yield* fs.readFileString(indexPath)) as {
            entries: ReadonlyArray<{ id: string; text: string }>;
          };
          expect(parsedIndex.entries).toHaveLength(1);
          expect(parsedIndex.entries[0]?.id).toBe(appended?.entryId);
          expect(parsedIndex.entries[0]?.text).toBe(compactedPrefix);

          const filtered = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "checkpoint",
            }),
          );
          expect(filtered?.entries).toHaveLength(1);
          expect(filtered?.entries?.[0]?.metadata?.id).toBe(appended?.entryId);
          expect(filtered?.entries?.[0]?.metadata?.kind).toBe("checkpoint");
          expect(filtered?.entries?.[0]?.text).toContain("-CKPT-END");
          expect(filtered?.truncated).toBe(true);

          const wsRead = yield* readTeamScratchpad(teamThreadId, { maxBytes: 1_310_720 });
          expect(wsRead.entries).toHaveLength(1);
          expect(wsRead.entries[0]?.text).toContain("-CKPT-END");
          expect(wsRead.entries[0]?.metadata?.id).toBe(appended?.entryId);
          expect(wsRead.entries[0]?.metadata?.kind).toBe("checkpoint");
          expect(wsRead.nextCursor).not.toBeNull();

          const wsOlderPage = yield* readTeamScratchpad(teamThreadId, {
            cursor: wsRead.nextCursor!,
            maxBytes: 1_310_720,
          });
          expect(wsOlderPage.entries).toHaveLength(1);
          expect(wsOlderPage.entries[0]?.text).toBe(compactedPrefix);
          expect(wsOlderPage.entries[0]?.metadata).toBeUndefined();
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects adaptive transitions that only fit under 1 MiB by discarding the final checkpoint metadata",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-final-ckpt-adaptive-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-final-ckpt-adaptive");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const appended = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              kind: "checkpoint",
              heading: "Final checkpoint",
              note: "Final checkpoint body before tight adaptive transition",
            }),
          );
          expect(appended?.entryId).toBeDefined();

          const beforeIndexRaw = yield* fs.readFileString(indexPath);
          const beforeMarkdown = yield* fs.readFileString(scope.scratchpadPath);
          const beforeIndex = JSON.parse(beforeIndexRaw) as {
            entries: ReadonlyArray<Record<string, unknown>>;
          };
          expect(beforeIndex.entries).toHaveLength(1);

          const boundaryTransition: ExecutionModeTransition = {
            fromMode: "augmented",
            toMode: "team",
            direction: "escalate",
            rationaleSummary: "Transition fitting only after dropping final checkpoint",
            reasonCodes: ["r".repeat(1_048_100)],
            activatedCapabilities: [],
            releasedRoles: [],
            transitionedAt: isoAtOffsetMs(2_000),
          };
          expect(isExecutionModeTransition(boundaryTransition)).toBe(true);

          const zeroEntryPayload = `${JSON.stringify(
            {
              version: 1,
              entries: [],
              modeTransitions: [boundaryTransition],
            },
            null,
            2,
          )}\n`;
          const emptyCheckpointPayload = `${JSON.stringify(
            {
              version: 1,
              entries: [{ ...beforeIndex.entries[0], text: "", body: "" }],
              modeTransitions: [boundaryTransition],
            },
            null,
            2,
          )}\n`;
          expect(Buffer.byteLength(zeroEntryPayload, "utf8")).toBeLessThanOrEqual(1_048_576);
          expect(Buffer.byteLength(emptyCheckpointPayload, "utf8")).toBeGreaterThan(1_048_576);

          const failure = yield* expectMcpFailure(
            recordAdaptiveStateToScratchpadStore(scope, {
              modeTransition: boundaryTransition,
            }),
          );
          expect(failure.code).toBe("invalid_request");
          expect(failure.message).toContain("1 MiB");

          expect(yield* fs.readFileString(indexPath)).toBe(beforeIndexRaw);
          expect(yield* fs.readFileString(scope.scratchpadPath)).toBe(beforeMarkdown);

          const filtered = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "checkpoint",
            }),
          );
          expect(filtered?.entries).toHaveLength(1);
          expect(filtered?.entries?.[0]?.metadata?.id).toBe(appended?.entryId);
          expect(filtered?.entries?.[0]?.metadata?.kind).toBe("checkpoint");

          const wsRead = yield* readTeamScratchpad(teamThreadId);
          expect(wsRead.entries).toHaveLength(1);
          expect(wsRead.entries[0]?.metadata?.id).toBe(appended?.entryId);
          expect(wsRead.entries[0]?.metadata?.kind).toBe("checkpoint");
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves exact-timestamp precedence across mixed legacy and hashed index entries with identical text",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-mixed-ts-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-mixed-ts");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");
        const sharedBody = "Identical rendered note body";
        const firstTs = "2026-01-01T00:00:00Z";
        const secondTs = "2026-01-02T00:00:00Z";

        const firstAppend = appendScratchpadNote("", {
          author: "Coder",
          heading: "Shared note",
          note: sharedBody,
          timestamp: firstTs,
        });
        const secondAppend = appendScratchpadNote(firstAppend.content, {
          author: "Coder",
          heading: "Shared note",
          note: sharedBody,
          timestamp: secondTs,
        });
        expect(secondAppend.entries).toHaveLength(2);
        const renderedText = secondAppend.entries[0]!.text;
        expect(secondAppend.entries[1]!.text).toBe(renderedText);
        const textHash = Buffer.from(
          yield* Effect.promise(() =>
            globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(renderedText)),
          ),
        ).toString("hex");

        yield* fs.makeDirectory(scope.dir, { recursive: true });
        yield* fs.writeFileString(scope.scratchpadPath, secondAppend.content);
        yield* fs.writeFileString(
          indexPath,
          `${JSON.stringify(
            {
              version: 1,
              entries: [
                {
                  id: "legacy-note",
                  timestamp: firstTs,
                  timestampMs: Date.parse(firstTs),
                  author: "Coder",
                  heading: "Shared note",
                  text: renderedText,
                  body: sharedBody,
                  metadata: {
                    id: "legacy-note",
                    kind: "note",
                    scope: "team",
                    verified: false,
                    version: 1,
                  },
                },
                {
                  id: "new-checkpoint",
                  timestamp: secondTs,
                  timestampMs: Date.parse(secondTs),
                  author: "Coder",
                  heading: "Shared note",
                  text: renderedText,
                  textHash,
                  body: sharedBody,
                  metadata: {
                    id: "new-checkpoint",
                    kind: "checkpoint",
                    scope: "team",
                    verified: true,
                    version: 1,
                  },
                },
              ],
            },
            null,
            2,
          )}\n`,
        );

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const filtered = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "checkpoint",
            }),
          );
          expect(filtered?.entries).toHaveLength(1);
          expect(filtered?.entries?.[0]?.timestamp).toBe(secondTs);
          expect(filtered?.entries?.[0]?.metadata?.id).toBe("new-checkpoint");
          expect(filtered?.entries?.[0]?.metadata?.kind).toBe("checkpoint");

          const wsRead = yield* readTeamScratchpad(teamThreadId);
          expect(wsRead.entries).toHaveLength(2);
          expect(wsRead.entries[0]?.timestamp).toBe(firstTs);
          expect(wsRead.entries[0]?.metadata?.id).toBe("legacy-note");
          expect(wsRead.entries[0]?.metadata?.kind).toBe("note");
          expect(wsRead.entries[1]?.timestamp).toBe(secondTs);
          expect(wsRead.entries[1]?.metadata?.id).toBe("new-checkpoint");
          expect(wsRead.entries[1]?.metadata?.kind).toBe("checkpoint");
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves index order for equal-timestamp mixed legacy and hashed index entries with identical text",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-mixed-equal-ts-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-mixed-equal-ts");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");
        const sharedBody = "Identical equal-timestamp note body";
        const sameTs = "2026-01-02T00:00:00.000Z";

        const firstAppend = appendScratchpadNote("", {
          author: "Coder",
          heading: "Shared note",
          note: sharedBody,
          timestamp: sameTs,
        });
        const secondAppend = appendScratchpadNote(firstAppend.content, {
          author: "Coder",
          heading: "Shared note",
          note: sharedBody,
          timestamp: sameTs,
        });
        expect(secondAppend.entries).toHaveLength(2);
        const renderedText = secondAppend.entries[0]!.text;
        expect(secondAppend.entries[1]!.text).toBe(renderedText);
        const textHash = Buffer.from(
          yield* Effect.promise(() =>
            globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(renderedText)),
          ),
        ).toString("hex");

        yield* fs.makeDirectory(scope.dir, { recursive: true });
        yield* fs.writeFileString(scope.scratchpadPath, secondAppend.content);
        yield* fs.writeFileString(
          indexPath,
          `${JSON.stringify(
            {
              version: 1,
              entries: [
                {
                  id: "legacy-note",
                  timestamp: sameTs,
                  timestampMs: Date.parse(sameTs),
                  author: "Coder",
                  heading: "Shared note",
                  text: renderedText,
                  body: sharedBody,
                  metadata: {
                    id: "legacy-note",
                    kind: "note",
                    scope: "team",
                    verified: false,
                    version: 1,
                  },
                },
                {
                  id: "hashed-checkpoint",
                  timestamp: sameTs,
                  timestampMs: Date.parse(sameTs),
                  author: "Coder",
                  heading: "Shared note",
                  text: renderedText,
                  textHash,
                  body: sharedBody,
                  metadata: {
                    id: "hashed-checkpoint",
                    kind: "checkpoint",
                    scope: "team",
                    verified: true,
                    version: 1,
                  },
                },
              ],
            },
            null,
            2,
          )}\n`,
        );

        yield* Effect.gen(function* () {
          const wsRead = yield* readTeamScratchpad(teamThreadId);
          expect(wsRead.entries).toHaveLength(2);
          expect(wsRead.entries.map((entry) => entry.metadata?.id)).toEqual([
            "legacy-note",
            "hashed-checkpoint",
          ]);
          expect(wsRead.entries.map((entry) => entry.metadata?.kind)).toEqual([
            "note",
            "checkpoint",
          ]);
          expect(wsRead.entries[0]?.timestamp).toBe(sameTs);
          expect(wsRead.entries[1]?.timestamp).toBe(sameTs);

          const toolkit = yield* ScratchpadToolkit;
          const latest = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              scope: "team",
              tail: 1,
            }),
          );
          expect(latest?.entries).toHaveLength(1);
          expect(latest?.entries?.[0]?.metadata?.id).toBe("hashed-checkpoint");
          expect(latest?.entries?.[0]?.metadata?.kind).toBe("checkpoint");

          const filtered = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "checkpoint",
            }),
          );
          expect(filtered?.entries).toHaveLength(1);
          expect(filtered?.entries?.[0]?.timestamp).toBe(sameTs);
          expect(filtered?.entries?.[0]?.metadata?.id).toBe("hashed-checkpoint");
          expect(filtered?.entries?.[0]?.metadata?.kind).toBe("checkpoint");
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects structured append before publication when adaptive index leaves no room for the new entry",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-adaptive-full-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-adaptive-full");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          yield* fs.makeDirectory(scope.dir, { recursive: true });
          const initialMarkdown = serializeScratchpad({
            checklist: [],
            notes: "Existing baseline note before adaptive fill",
          });
          yield* fs.writeFileString(scope.scratchpadPath, initialMarkdown);

          const fullAdaptiveTransition: ExecutionModeTransition = {
            fromMode: "augmented",
            toMode: "team",
            direction: "escalate",
            rationaleSummary: "Fill adaptive index near 1 MiB cap",
            reasonCodes: ["r".repeat(1_048_140)],
            activatedCapabilities: [],
            releasedRoles: [],
            transitionedAt: isoAtOffsetMs(1_000),
          };
          expect(isExecutionModeTransition(fullAdaptiveTransition)).toBe(true);

          yield* recordAdaptiveStateToScratchpadStore(scope, {
            modeTransition: fullAdaptiveTransition,
          });

          const beforeIndexRaw = yield* fs.readFileString(indexPath);
          const beforeMarkdown = yield* fs.readFileString(scope.scratchpadPath);
          const beforeIndexBytes = Buffer.byteLength(beforeIndexRaw, "utf8");
          expect(beforeIndexBytes).toBeGreaterThan(1_048_000);
          expect(beforeIndexBytes).toBeLessThanOrEqual(1_048_576);
          const parsedBefore = JSON.parse(beforeIndexRaw) as {
            entries: ReadonlyArray<unknown>;
          };
          expect(parsedBefore.entries).toHaveLength(0);

          const hundredFiles = Array.from(
            { length: 100 },
            (_, idx) => `apps/server/src/file-${String(idx).padStart(3, "0")}.ts`,
          );
          const failure = yield* expectMcpFailure(
            lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "append",
                author: "Coder",
                kind: "file_ref",
                heading: "Referenced files",
                note: "File reference list that cannot fit in the 1 MiB adaptive index",
                files: hundredFiles,
              }),
            ),
          );
          expect(failure.code).toBe("invalid_request");
          expect(failure.message).toContain("1 MiB");

          expect(yield* fs.readFileString(indexPath)).toBe(beforeIndexRaw);
          expect(yield* fs.readFileString(scope.scratchpadPath)).toBe(beforeMarkdown);
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves both an existing compacted 1 MiB checkpoint and a new structured file_ref within 1 MiB",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-ckpt-plus-fileref-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-ckpt-plus-fileref");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");
        const checkpointBody = `CKPT-START-${"m".repeat(1_200_000 - 20)}-CKPT-END`;
        expect(Buffer.byteLength(checkpointBody, "utf8")).toBe(1_200_000);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const ckptResult = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              kind: "checkpoint",
              heading: "Oversized checkpoint",
              note: checkpointBody,
            }),
          );
          expect(ckptResult?.entryId).toBeDefined();

          yield* TestClock.adjust(Duration.seconds(1));
          const fileRefResult = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "append",
              author: "Coder",
              kind: "file_ref",
              heading: "Key files",
              note: "Tracked files after oversized checkpoint",
              files: [
                "apps/server/src/teamScratchpadStore.ts",
                "packages/shared/src/scratchpad.ts",
              ],
            }),
          );
          expect(fileRefResult?.entryId).toBeDefined();
          expect(fileRefResult?.entryId).not.toBe(ckptResult?.entryId);

          const indexRaw = yield* fs.readFileString(indexPath);
          expect(Buffer.byteLength(indexRaw, "utf8")).toBeLessThanOrEqual(1_048_576);
          const parsedIndex = JSON.parse(indexRaw) as {
            entries: ReadonlyArray<{ id: string; metadata: { kind: string } }>;
          };
          expect(parsedIndex.entries).toHaveLength(2);
          expect(parsedIndex.entries.map((entry) => entry.id)).toEqual([
            ckptResult?.entryId,
            fileRefResult?.entryId,
          ]);

          const checkpointRead = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "checkpoint",
            }),
          );
          expect(checkpointRead?.entries).toHaveLength(1);
          expect(checkpointRead?.entries?.[0]?.metadata?.id).toBe(ckptResult?.entryId);
          expect(checkpointRead?.entries?.[0]?.metadata?.kind).toBe("checkpoint");

          const fileRefRead = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "file_ref",
            }),
          );
          expect(fileRefRead?.entries).toHaveLength(1);
          expect(fileRefRead?.entries?.[0]?.metadata?.id).toBe(fileRefResult?.entryId);
          expect(fileRefRead?.entries?.[0]?.metadata?.kind).toBe("file_ref");
          expect(fileRefRead?.entries?.[0]?.metadata?.files).toEqual([
            "apps/server/src/teamScratchpadStore.ts",
            "packages/shared/src/scratchpad.ts",
          ]);

          const wsRead = yield* readTeamScratchpad(teamThreadId, { maxBytes: 1_310_720 });
          expect(wsRead.entries).toHaveLength(2);
          expect(wsRead.entries[0]?.metadata?.id).toBe(ckptResult?.entryId);
          expect(wsRead.entries[0]?.metadata?.kind).toBe("checkpoint");
          expect(wsRead.entries[1]?.metadata?.id).toBe(fileRefResult?.entryId);
          expect(wsRead.entries[1]?.metadata?.kind).toBe("file_ref");
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("preserves the oldest sole checkpoint when appending at the 1000-entry index limit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({
        prefix: "scratchpad-1000-cap-ckpt-",
      });
      const configLayer = Layer.succeedContext(
        yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
      );
      const teamThreadId = ThreadId.make("thread:team-1000-cap-ckpt");
      const makeLayer = makeCallerLayer(
        { [teamThreadId]: liveThreadShell(teamThreadId) },
        configLayer,
      );
      yield* pinClock;

      const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
      const indexPath = path.join(scope.dir, "scratchpad-index.json");

      const baseMs = Date.parse("2026-01-01T00:00:00Z");
      const seededEntries = Array.from({ length: 1000 }, (_, idx) => {
        const ts = DateTime.formatIso(DateTime.makeUnsafe(baseMs + idx * 1000));
        const isCheckpoint = idx === 0;
        const id = isCheckpoint ? "sole-checkpoint" : `ordinary-${idx}`;
        const body = isCheckpoint ? "Critical team checkpoint" : `Ordinary note ${idx}`;
        const heading = isCheckpoint ? "Checkpoint" : `Note ${idx}`;
        const text = `### [Coder] ${heading}\n${body}`;
        return {
          id,
          timestamp: ts,
          timestampMs: Date.parse(ts),
          author: "Coder",
          heading,
          text,
          body,
          metadata: {
            id,
            kind: isCheckpoint ? ("checkpoint" as const) : ("note" as const),
            scope: "team" as const,
            verified: isCheckpoint,
            version: 1,
          },
        };
      });

      const initialMarkdown = appendScratchpadNote("", {
        author: "Coder",
        heading: "Checkpoint",
        note: "Critical team checkpoint",
        timestamp: seededEntries[0]!.timestamp,
      }).content;

      yield* fs.makeDirectory(scope.dir, { recursive: true });
      yield* fs.writeFileString(scope.scratchpadPath, initialMarkdown);
      yield* fs.writeFileString(
        indexPath,
        `${JSON.stringify({ version: 1, entries: seededEntries }, null, 2)}\n`,
      );

      yield* Effect.gen(function* () {
        const appendResult = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Coder",
          kind: "file_ref",
          heading: "Post-cap ref",
          note: "Appended at the 1000-entry limit",
          files: ["apps/server/src/teamScratchpadStore.ts"],
        });
        expect(appendResult.entryId).toBeDefined();

        const indexRaw = yield* fs.readFileString(indexPath);
        expect(Buffer.byteLength(indexRaw, "utf8")).toBeLessThanOrEqual(1_048_576);
        const parsedIndex = JSON.parse(indexRaw) as {
          entries: ReadonlyArray<{ id: string; metadata: { kind: string } }>;
        };
        expect(parsedIndex.entries).toHaveLength(1000);
        expect(
          parsedIndex.entries.some(
            (entry) => entry.id === "sole-checkpoint" && entry.metadata.kind === "checkpoint",
          ),
        ).toBe(true);
        expect(
          parsedIndex.entries.some(
            (entry) => entry.id === appendResult.entryId && entry.metadata.kind === "file_ref",
          ),
        ).toBe(true);
        expect(parsedIndex.entries.some((entry) => entry.id === "ordinary-1")).toBe(false);
        expect(parsedIndex.entries.some((entry) => entry.id === "ordinary-2")).toBe(true);

        yield* fs.writeFileString(scope.scratchpadPath, initialMarkdown);
        yield* fs.writeFileString(
          indexPath,
          `${JSON.stringify({ version: 1, entries: seededEntries }, null, 2)}\n`,
        );

        const adaptiveResult = yield* recordAdaptiveStateToScratchpadStore(scope, {
          checkpoint: {
            author: "Coordinator",
            heading: "Adaptive Checkpoint",
            note: "Adaptive checkpoint at the 1000-entry limit",
          },
        });
        expect(adaptiveResult.checkpointEntryId).toBeDefined();

        const adaptiveIndexRaw = yield* fs.readFileString(indexPath);
        expect(Buffer.byteLength(adaptiveIndexRaw, "utf8")).toBeLessThanOrEqual(1_048_576);
        const adaptiveParsedIndex = JSON.parse(adaptiveIndexRaw) as {
          entries: ReadonlyArray<{ id: string; metadata: { kind: string } }>;
        };
        expect(adaptiveParsedIndex.entries).toHaveLength(1000);
        expect(
          adaptiveParsedIndex.entries.some(
            (entry) => entry.id === "sole-checkpoint" && entry.metadata.kind === "checkpoint",
          ),
        ).toBe(true);
        expect(
          adaptiveParsedIndex.entries.some(
            (entry) =>
              entry.id === adaptiveResult.checkpointEntryId && entry.metadata.kind === "checkpoint",
          ),
        ).toBe(true);
        expect(adaptiveParsedIndex.entries.some((entry) => entry.id === "ordinary-1")).toBe(false);
        expect(adaptiveParsedIndex.entries.some((entry) => entry.id === "ordinary-2")).toBe(true);

        const extraTs = DateTime.formatIso(DateTime.makeUnsafe(baseMs + 1000 * 1000));
        const oversizedEntries = [
          ...seededEntries,
          {
            id: "ordinary-1000",
            timestamp: extraTs,
            timestampMs: Date.parse(extraTs),
            author: "Coder",
            heading: "Note 1000",
            text: "### [Coder] Note 1000\nOrdinary note 1000",
            body: "Ordinary note 1000",
            metadata: {
              id: "ordinary-1000",
              kind: "note" as const,
              scope: "team" as const,
              verified: false,
              version: 1,
            },
          },
        ];
        yield* fs.writeFileString(scope.scratchpadPath, initialMarkdown);
        yield* fs.writeFileString(
          indexPath,
          `${JSON.stringify({ version: 1, entries: oversizedEntries }, null, 2)}\n`,
        );

        const toolkit = yield* ScratchpadToolkit;
        const decodedCheckpoints = yield* lastResult(
          toolkit.handle("ec_scratchpad", { action: "read", kind: "checkpoint" }),
        );
        expect(
          decodedCheckpoints?.entries?.some(
            (entry) =>
              entry.metadata?.id === "sole-checkpoint" && entry.metadata?.kind === "checkpoint",
          ),
        ).toBe(true);
      }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "does not let an untimestamped legacy note steal a later timestamped hashed checkpoint match",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-untimestamped-mixed-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-untimestamped-mixed");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");
        const sharedBody = "Identical rendered note body";
        const checkpointTs = "2026-01-02T00:00:00Z";

        const firstAppend = appendScratchpadNote("", {
          author: "Coder",
          heading: "Shared note",
          note: sharedBody,
        });
        const secondAppend = appendScratchpadNote(firstAppend.content, {
          author: "Coder",
          heading: "Shared note",
          note: sharedBody,
          timestamp: checkpointTs,
        });
        expect(secondAppend.entries).toHaveLength(2);
        expect(secondAppend.entries[0]?.timestamp).toBeUndefined();
        expect(secondAppend.entries[1]?.timestamp).toBe(checkpointTs);
        const renderedText = secondAppend.entries[0]!.text;
        expect(secondAppend.entries[1]!.text).toBe(renderedText);
        const textHash = Buffer.from(
          yield* Effect.promise(() =>
            globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(renderedText)),
          ),
        ).toString("hex");

        yield* fs.makeDirectory(scope.dir, { recursive: true });
        yield* fs.writeFileString(scope.scratchpadPath, secondAppend.content);
        yield* fs.writeFileString(
          indexPath,
          `${JSON.stringify(
            {
              version: 1,
              entries: [
                {
                  id: "legacy-untimestamped-note",
                  author: "Coder",
                  heading: "Shared note",
                  text: renderedText,
                  body: sharedBody,
                  metadata: {
                    id: "legacy-untimestamped-note",
                    kind: "note",
                    scope: "team",
                    verified: false,
                    version: 1,
                  },
                },
                {
                  id: "hashed-checkpoint",
                  timestamp: checkpointTs,
                  timestampMs: Date.parse(checkpointTs),
                  author: "Coder",
                  heading: "Shared note",
                  text: renderedText,
                  textHash,
                  body: sharedBody,
                  metadata: {
                    id: "hashed-checkpoint",
                    kind: "checkpoint",
                    scope: "team",
                    verified: true,
                    version: 1,
                  },
                },
              ],
            },
            null,
            2,
          )}\n`,
        );

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const filtered = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "checkpoint",
            }),
          );
          expect(filtered?.entries).toHaveLength(1);
          expect(filtered?.entries?.[0]?.timestamp).toBe(checkpointTs);
          expect(filtered?.entries?.[0]?.metadata?.id).toBe("hashed-checkpoint");
          expect(filtered?.entries?.[0]?.metadata?.kind).toBe("checkpoint");

          const wsRead = yield* readTeamScratchpad(teamThreadId);
          expect(wsRead.entries).toHaveLength(2);
          expect(wsRead.entries[0]?.timestamp).toBeUndefined();
          expect(wsRead.entries[0]?.metadata?.id).toBe("legacy-untimestamped-note");
          expect(wsRead.entries[0]?.metadata?.kind).toBe("note");
          expect(wsRead.entries[1]?.timestamp).toBe(checkpointTs);
          expect(wsRead.entries[1]?.metadata?.id).toBe("hashed-checkpoint");
          expect(wsRead.entries[1]?.metadata?.kind).toBe("checkpoint");
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "evicts and compacts a large structured note without O(N) full-payload re-serialization",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-linear-eviction-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-linear-eviction");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");

        const baseMs = Date.parse("2026-01-01T00:00:00Z");
        const seededEntries = Array.from({ length: 200 }, (_, idx) => {
          const ts = DateTime.formatIso(DateTime.makeUnsafe(baseMs + idx * 1000));
          const id = `prior-${idx}`;
          const heading = `Prior ${idx}`;
          const body = `Prior indexed note ${idx}`;
          return {
            id,
            timestamp: ts,
            timestampMs: Date.parse(ts),
            author: "Coder",
            heading,
            text: `### [Coder] ${heading}\n${body}`,
            body,
            metadata: {
              id,
              kind: "note" as const,
              scope: "team" as const,
              verified: false,
              version: 1,
            },
          };
        });

        yield* fs.makeDirectory(scope.dir, { recursive: true });
        yield* fs.writeFileString(scope.scratchpadPath, "");
        yield* fs.writeFileString(
          indexPath,
          `${JSON.stringify({ version: 1, entries: seededEntries }, null, 2)}\n`,
        );

        const largeNote = "A".repeat(2 * 1024 * 1024);
        const originalStringify = JSON.stringify;
        const containsOversizedNote = (candidate: unknown, needle: string): boolean => {
          if (typeof candidate === "string") {
            return candidate.length >= needle.length && candidate.includes(needle);
          }
          if (Array.isArray(candidate)) {
            return candidate.some((item) => containsOversizedNote(item, needle));
          }
          if (typeof candidate === "object" && candidate !== null) {
            return Object.values(candidate).some((item) => containsOversizedNote(item, needle));
          }
          return false;
        };
        let totalSerializedChars = 0;
        let fullPayloadStringifyCalls = 0;
        let maxSerializedUtf8Bytes = 0;
        let receivedUncompactedOversized = false;
        const stringifySpy = vi.spyOn(JSON, "stringify").mockImplementation(((
          value: unknown,
          replacer?: unknown,
          space?: unknown,
        ) => {
          if (containsOversizedNote(value, largeNote)) {
            receivedUncompactedOversized = true;
          }
          const result = originalStringify(
            value,
            replacer as Parameters<typeof JSON.stringify>[1],
            space as Parameters<typeof JSON.stringify>[2],
          );
          if (typeof result === "string") {
            totalSerializedChars += result.length;
            maxSerializedUtf8Bytes = Math.max(
              maxSerializedUtf8Bytes,
              Buffer.byteLength(result, "utf8"),
            );
          }
          if (
            typeof value === "object" &&
            value !== null &&
            "entries" in value &&
            Array.isArray((value as { entries?: unknown }).entries)
          ) {
            fullPayloadStringifyCalls += 1;
          }
          return result;
        }) as typeof JSON.stringify);

        const appendResult = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Coder",
          kind: "verified_fact",
          heading: "Oversized structured note",
          note: largeNote,
        }).pipe(
          Effect.provide(makeLayer(teamThreadId, false)),
          Effect.ensuring(Effect.sync(() => stringifySpy.mockRestore())),
        );

        expect(appendResult.entryId).toBeDefined();
        expect(totalSerializedChars).toBeLessThanOrEqual(10_000_000);
        expect(fullPayloadStringifyCalls).toBeLessThanOrEqual(25);
        expect(receivedUncompactedOversized).toBe(false);
        expect(maxSerializedUtf8Bytes).toBeLessThanOrEqual(1_048_576 + 4_096);

        const indexRaw = yield* fs.readFileString(indexPath);
        expect(Buffer.byteLength(indexRaw, "utf8")).toBeLessThanOrEqual(1_048_576);
        const parsedIndex = JSON.parse(indexRaw) as {
          entries: ReadonlyArray<{ id: string; metadata: { kind: string } }>;
        };
        expect(
          parsedIndex.entries.some(
            (entry) => entry.id === appendResult.entryId && entry.metadata.kind === "verified_fact",
          ),
        ).toBe(true);

        const oversizedCheckpointCases = [
          {
            label: "multibyte-cjk",
            threadId: ThreadId.make("thread:team-linear-eviction-cjk"),
            heading: "Oversized multibyte CJK checkpoint",
            note: "漢".repeat(400_000),
          },
          {
            label: "json-escaped-quotes",
            threadId: ThreadId.make("thread:team-linear-eviction-quotes"),
            heading: "Oversized JSON-escaped quote checkpoint",
            note: '"'.repeat(400_000),
          },
        ] as const;

        const originalTextEncode = TextEncoder.prototype.encode;
        const originalByteLength = Buffer.byteLength;

        for (const testCase of oversizedCheckpointCases) {
          expect(testCase.note.length * 2).toBeLessThan(1_048_576);
          const caseLayer = makeCallerLayer(
            { [testCase.threadId]: liveThreadShell(testCase.threadId) },
            configLayer,
          );
          const caseScope = yield* teamScratchpadScope(testCase.threadId).pipe(
            Effect.provide(configLayer),
          );
          const caseIndexPath = path.join(caseScope.dir, "scratchpad-index.json");

          let caseReceivedUncompacted = false;
          let caseMaxSerializedUtf8Bytes = 0;
          const caseEncodeJsonCalls: Array<string> = [];
          const caseByteLengthCalls: Array<string> = [];
          const caseSpy = vi.spyOn(JSON, "stringify").mockImplementation(((
            value: unknown,
            replacer?: unknown,
            space?: unknown,
          ) => {
            if (containsOversizedNote(value, testCase.note)) {
              caseReceivedUncompacted = true;
            }
            const result = originalStringify(
              value,
              replacer as Parameters<typeof JSON.stringify>[1],
              space as Parameters<typeof JSON.stringify>[2],
            );
            if (typeof result === "string") {
              caseMaxSerializedUtf8Bytes = Math.max(
                caseMaxSerializedUtf8Bytes,
                originalByteLength(result, "utf8"),
              );
            }
            return result;
          }) as typeof JSON.stringify);
          const caseEncodeSpy = vi
            .spyOn(TextEncoder.prototype, "encode")
            .mockImplementation(function (this: InstanceType<typeof TextEncoder>, input?: string) {
              if (typeof input === "string" && input.startsWith("{")) {
                caseEncodeJsonCalls.push(input);
              }
              return originalTextEncode.call(this, input);
            });
          const caseByteLengthSpy = vi.spyOn(Buffer, "byteLength").mockImplementation(((
            value: Parameters<typeof Buffer.byteLength>[0],
            encoding?: BufferEncoding,
          ) => {
            if (typeof value === "string" && value.startsWith("{")) {
              caseByteLengthCalls.push(value);
            }
            return originalByteLength(value, encoding);
          }) as typeof Buffer.byteLength);

          const caseAppend = yield* mutateTeamScratchpad(caseScope, {
            action: "append",
            author: "Coder",
            kind: "checkpoint",
            heading: testCase.heading,
            note: testCase.note,
          }).pipe(
            Effect.provide(caseLayer(testCase.threadId, false)),
            Effect.ensuring(
              Effect.sync(() => {
                caseSpy.mockRestore();
                caseEncodeSpy.mockRestore();
                caseByteLengthSpy.mockRestore();
              }),
            ),
          );

          expect(caseAppend.entryId).toBeDefined();
          expect(caseReceivedUncompacted, `${testCase.label} passed uncompacted note`).toBe(false);
          expect(
            caseMaxSerializedUtf8Bytes,
            `${testCase.label} serialized over cap`,
          ).toBeLessThanOrEqual(1_048_576 + 4_096);

          const caseIndexRaw = yield* fs.readFileString(caseIndexPath);
          expect(Buffer.byteLength(caseIndexRaw, "utf8")).toBeLessThanOrEqual(1_048_576);
          // Only FileSystem.writeFileString may encode the final index JSON; zero TextEncoder sizing calls.
          expect(
            caseEncodeJsonCalls,
            `${testCase.label} used TextEncoder for JSON index sizing`,
          ).toEqual([caseIndexRaw]);
          expect(
            caseByteLengthCalls.filter((value) => value === caseIndexRaw),
            `${testCase.label} measured final JSON index more than once`,
          ).toHaveLength(1);

          yield* Effect.gen(function* () {
            const toolkit = yield* ScratchpadToolkit;
            const filtered = yield* lastResult(
              toolkit.handle("ec_scratchpad", {
                action: "read",
                kind: "checkpoint",
              }),
            );
            expect(filtered?.entries).toHaveLength(1);
            expect(filtered?.entries?.[0]?.metadata?.id).toBe(caseAppend.entryId);
            expect(filtered?.entries?.[0]?.metadata?.kind).toBe("checkpoint");

            const wsRead = yield* readTeamScratchpad(testCase.threadId);
            expect(wsRead.entries).toHaveLength(1);
            expect(wsRead.entries[0]?.metadata?.id).toBe(caseAppend.entryId);
            expect(wsRead.entries[0]?.metadata?.kind).toBe("checkpoint");
          }).pipe(Effect.provide(caseLayer(testCase.threadId, false)));
        }

        const fittingThreadId = ThreadId.make("thread:team-linear-eviction-fitting");
        const fittingLayer = makeCallerLayer(
          { [fittingThreadId]: liveThreadShell(fittingThreadId) },
          configLayer,
        );
        const fittingScope = yield* teamScratchpadScope(fittingThreadId).pipe(
          Effect.provide(configLayer),
        );
        const fittingIndexPath = path.join(fittingScope.dir, "scratchpad-index.json");
        const fittingNote = "F".repeat(400_000);
        const fittingEncodeJsonCalls: Array<string> = [];
        const fittingByteLengthCalls: Array<string> = [];
        const fittingEncodeSpy = vi
          .spyOn(TextEncoder.prototype, "encode")
          .mockImplementation(function (this: InstanceType<typeof TextEncoder>, input?: string) {
            if (typeof input === "string" && input.startsWith("{")) {
              fittingEncodeJsonCalls.push(input);
            }
            return originalTextEncode.call(this, input);
          });
        const fittingByteLengthSpy = vi.spyOn(Buffer, "byteLength").mockImplementation(((
          value: Parameters<typeof Buffer.byteLength>[0],
          encoding?: BufferEncoding,
        ) => {
          if (typeof value === "string" && value.startsWith("{")) {
            fittingByteLengthCalls.push(value);
          }
          return originalByteLength(value, encoding);
        }) as typeof Buffer.byteLength);

        const fittingAppend = yield* mutateTeamScratchpad(fittingScope, {
          action: "append",
          author: "Coder",
          kind: "checkpoint",
          heading: "Fitting 800KB structured checkpoint",
          note: fittingNote,
        }).pipe(
          Effect.provide(fittingLayer(fittingThreadId, false)),
          Effect.ensuring(
            Effect.sync(() => {
              fittingEncodeSpy.mockRestore();
              fittingByteLengthSpy.mockRestore();
            }),
          ),
        );

        expect(fittingAppend.entryId).toBeDefined();

        const fittingIndexRaw = yield* fs.readFileString(fittingIndexPath);
        const fittingIndexBytes = Buffer.byteLength(fittingIndexRaw, "utf8");
        expect(fittingIndexBytes).toBeGreaterThan(700_000);
        expect(fittingIndexBytes).toBeLessThanOrEqual(1_048_576);
        expect(fittingEncodeJsonCalls).toEqual([fittingIndexRaw]);
        expect(fittingByteLengthCalls.filter((value) => value === fittingIndexRaw)).toHaveLength(1);
        const parsedFittingIndex = JSON.parse(fittingIndexRaw) as {
          entries: ReadonlyArray<{ id: string; body: string; metadata: { kind: string } }>;
        };
        expect(parsedFittingIndex.entries).toHaveLength(1);
        expect(parsedFittingIndex.entries[0]?.id).toBe(fittingAppend.entryId);
        expect(parsedFittingIndex.entries[0]?.metadata.kind).toBe("checkpoint");
        expect(parsedFittingIndex.entries[0]?.body).toBe(fittingNote);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "prefers an untimestamped legacy entry over an earlier conflicting-timestamp checkpoint when no exact timestamp matches",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-half-untimestamped-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-half-untimestamped");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");
        const sharedBody = "Shared rendered note body";
        const sourceTs = "2026-01-03T00:00:00.000Z";
        const conflictingTs = "2026-01-01T00:00:00.000Z";

        const appended = appendScratchpadNote("", {
          author: "Coder",
          heading: "Shared note",
          note: sharedBody,
          timestamp: sourceTs,
        });
        expect(appended.entries).toHaveLength(1);
        expect(appended.entries[0]?.timestamp).toBe(sourceTs);
        const renderedText = appended.entries[0]!.text;
        const textHash = Buffer.from(
          yield* Effect.promise(() =>
            globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(renderedText)),
          ),
        ).toString("hex");

        yield* fs.makeDirectory(scope.dir, { recursive: true });
        yield* fs.writeFileString(scope.scratchpadPath, appended.content);
        yield* fs.writeFileString(
          indexPath,
          `${JSON.stringify(
            {
              version: 1,
              entries: [
                {
                  id: "stale-checkpoint",
                  timestamp: conflictingTs,
                  timestampMs: Date.parse(conflictingTs),
                  author: "Coder",
                  heading: "Shared note",
                  text: renderedText,
                  textHash,
                  body: sharedBody,
                  metadata: {
                    id: "stale-checkpoint",
                    kind: "checkpoint",
                    scope: "team",
                    verified: true,
                    version: 1,
                  },
                },
                {
                  id: "legacy-note",
                  author: "Coder",
                  heading: "Shared note",
                  text: renderedText,
                  body: sharedBody,
                  metadata: {
                    id: "legacy-note",
                    kind: "note",
                    scope: "team",
                    verified: false,
                    version: 1,
                  },
                },
              ],
            },
            null,
            2,
          )}\n`,
        );

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const filtered = yield* lastResult(
            toolkit.handle("ec_scratchpad", {
              action: "read",
              kind: "checkpoint",
            }),
          );
          expect(filtered?.entries).toHaveLength(0);

          const wsRead = yield* readTeamScratchpad(teamThreadId);
          expect(wsRead.entries).toHaveLength(1);
          expect(wsRead.entries[0]?.timestamp).toBe(sourceTs);
          expect(wsRead.entries[0]?.metadata?.id).toBe("legacy-note");
          expect(wsRead.entries[0]?.metadata?.kind).toBe("note");
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "evicts a historical entry when appending a distinct note with a caller-supplied repeated id at the 1000-entry cap",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-repeated-id-cap-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-repeated-id-cap");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const indexPath = path.join(scope.dir, "scratchpad-index.json");

        const baseMs = Date.parse("2026-01-01T00:00:00Z");
        const seededEntries = Array.from({ length: 1000 }, (_, idx) => {
          const ts = DateTime.formatIso(DateTime.makeUnsafe(baseMs + idx * 1000));
          const body = `Historical note ${idx}`;
          const heading = `Historical ${idx}`;
          return {
            id: "shared-id",
            timestamp: ts,
            timestampMs: Date.parse(ts),
            author: "Coder",
            heading,
            text: `### [Coder] ${heading}\n${body}`,
            body,
            metadata: {
              id: "shared-id",
              kind: "note" as const,
              scope: "team" as const,
              verified: false,
              version: 1,
            },
          };
        });

        const initialMarkdown = appendScratchpadNote("", {
          author: "Coder",
          heading: "Historical 0",
          note: "Historical note 0",
          timestamp: seededEntries[0]!.timestamp,
        }).content;

        yield* fs.makeDirectory(scope.dir, { recursive: true });
        yield* fs.writeFileString(scope.scratchpadPath, initialMarkdown);
        yield* fs.writeFileString(
          indexPath,
          `${JSON.stringify({ version: 1, entries: seededEntries }, null, 2)}\n`,
        );

        const freshBody = "Distinct note appended with repeated caller-supplied id";
        yield* Effect.gen(function* () {
          const appendResult = yield* mutateTeamScratchpad(scope, {
            action: "append",
            id: "shared-id",
            author: "Coder",
            kind: "note",
            heading: "Fresh distinct note",
            note: freshBody,
          });
          expect(appendResult.entryId).toBe("shared-id");

          const indexRaw = yield* fs.readFileString(indexPath);
          const parsedIndex = JSON.parse(indexRaw) as {
            entries: ReadonlyArray<{ id: string; body: string }>;
          };
          expect(parsedIndex.entries).toHaveLength(1000);
          expect(parsedIndex.entries.some((entry) => entry.body === "Historical note 0")).toBe(
            false,
          );
          expect(parsedIndex.entries.some((entry) => entry.body === "Historical note 1")).toBe(
            true,
          );
          expect(
            parsedIndex.entries.some(
              (entry) => entry.id === "shared-id" && entry.body === freshBody,
            ),
          ).toBe(true);
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reads a 150,000-entry legacy scratchpad under 10 MiB through MCP and WebSocket pagination",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "scratchpad-large-legacy-block-",
        });
        const configLayer = Layer.succeedContext(
          yield* Layer.build(ServerConfig.layerTest(tempDir, tempDir)),
        );
        const teamThreadId = ThreadId.make("thread:team-large-legacy-block");
        const makeLayer = makeCallerLayer(
          { [teamThreadId]: liveThreadShell(teamThreadId) },
          configLayer,
        );
        yield* pinClock;

        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const trailingEntries = ["### [A]\ntail-149999", "### [A]\ntail-150000"];
        const raw = `${"### [A]\nx\n".repeat(149_998)}${trailingEntries.join("\n")}\n`;
        expect(Buffer.byteLength(raw, "utf8")).toBeLessThan(MAX_TEAM_SCRATCHPAD_FILE_BYTES);

        yield* fs.makeDirectory(scope.dir, { recursive: true });
        yield* fs.writeFileString(scope.scratchpadPath, raw);

        yield* Effect.gen(function* () {
          const toolkit = yield* ScratchpadToolkit;
          const mcpRead = yield* lastResult(
            toolkit.handle("ec_scratchpad", { action: "read", tail: 2 }),
          );
          expect(mcpRead?.exists).toBe(true);
          expect(mcpRead?.truncated).toBe(true);
          expect(mcpRead?.notes).toBe(trailingEntries.join("\n\n"));

          const wsRead = yield* readTeamScratchpad(teamThreadId, { limit: 2 });
          expect(wsRead.exists).toBe(true);
          expect(wsRead.truncated).toBe(true);
          expect(wsRead.nextCursor).not.toBeNull();
          expect(wsRead.entries.map((entry) => entry.text)).toEqual(trailingEntries);
          expect(wsRead.notes).toBe(trailingEntries.join("\n\n"));
        }).pipe(Effect.provide(makeLayer(teamThreadId, false)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "isCallerIndependentReviewer uses canonical lineage isolation and fails closed on unreadable lineage",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-scratchpad-reviewer-isolation-" }),
          ),
        );
        const leadId = ThreadId.make("thread-isolation-lead");
        const child = (id: ThreadId, title: string, parentThreadId: ThreadId = leadId) => ({
          ...liveThreadShell(id),
          title,
          lineage: {
            rootThreadId: leadId,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        });
        const coderId = ThreadId.make("thread-isolation-coder");
        const plannerId = ThreadId.make("thread-isolation-planner");
        const reviewerId = ThreadId.make("thread-isolation-reviewer");
        const testEngineerId = ThreadId.make("thread-isolation-test-engineer");
        const titledReviewerId = ThreadId.make("thread-isolation-titled-reviewer");
        const orphanId = ThreadId.make("thread-isolation-orphan");
        const shells = {
          [leadId]: liveThreadShell(leadId),
          [coderId]: child(coderId, "Coder"),
          [plannerId]: child(plannerId, "Planner"),
          [reviewerId]: child(reviewerId, "Audit"),
          [testEngineerId]: child(testEngineerId, "Tests"),
          [titledReviewerId]: child(titledReviewerId, "Reviewer"),
          // The parent record is unreadable, so the caller's role cannot be verified.
          [orphanId]: child(orphanId, "Coder", ThreadId.make("thread-isolation-missing")),
        };
        const makeLayer = makeCallerLayer(shells, configLayer, {
          [leadId]: [
            {
              origin: "app_owned",
              childThreadId: coderId,
              prompt: taskPrompt({ task: "Implement", role: "implementation" }),
            },
            {
              origin: "app_owned",
              childThreadId: plannerId,
              prompt: taskPrompt({ task: "Plan", role: "planner" }),
            },
            {
              origin: "app_owned",
              childThreadId: reviewerId,
              prompt: taskPrompt({ task: "Audit the diff", role: "review" }),
            },
            {
              origin: "app_owned",
              childThreadId: testEngineerId,
              prompt: taskPrompt({ task: "Write tests", role: "test" }),
            },
            { origin: "app_owned", childThreadId: titledReviewerId, prompt: "Look around." },
          ],
        });
        const scope = yield* teamScratchpadScope(leadId).pipe(Effect.provide(configLayer));
        const isReviewer = (callerId: ThreadId) =>
          ScratchpadHandlers.isCallerIndependentReviewer(scope).pipe(
            Effect.provide(makeLayer(callerId, callerId !== leadId)),
          );

        expect(yield* isReviewer(leadId)).toBe(false);
        expect(yield* isReviewer(coderId)).toBe(false);
        expect(yield* isReviewer(plannerId)).toBe(false);
        expect(yield* isReviewer(reviewerId)).toBe(true);
        expect(yield* isReviewer(testEngineerId)).toBe(true);
        expect(yield* isReviewer(titledReviewerId)).toBe(true);
        const orphan = yield* expectMcpFailure(isReviewer(orphanId));
        expect(orphan.code).toBe("capability_denied");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
