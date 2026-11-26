import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AdaptiveExecutionDecision,
  CompletionReceiptSummary,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ExecutionModeTransition,
  ExecutionTelemetrySnapshot,
  NodeId,
  type Project,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "./config.ts";
import * as McpInvocationContext from "./mcp/McpInvocationContext.ts";
import * as McpToolAccess from "./mcp/McpToolAccess.ts";
import { liveThreadShell } from "./mcp/McpToolAccess.testkit.ts";
import * as ScratchpadHandlers from "./mcp/toolkits/scratchpad/handlers.ts";
import { ScratchpadToolkit } from "./mcp/toolkits/scratchpad/tools.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ServerSettings from "./serverSettings.ts";
import {
  claimChecklistItemForDelegation,
  findOverlappingTeamReservations,
  findTeamDelegatedTaskContextByChildThread,
  listTeamCompletionReceipts,
  listTeamReservations,
  mutateTeamChecklist,
  mutateTeamScratchpad,
  normalizeRootErrorSignature,
  queryScratchpadRelevant,
  readTeamChecklist,
  readTeamDelegatedTaskContext,
  readTeamScratchpad,
  readTeamScratchpadNotes,
  reassignChecklistItem,
  recordAdaptiveStateToScratchpadStore,
  recordChecklistVerificationAttempt,
  recordTeamCompletionReceipt,
  recordTeamDelegatedTaskContext,
  releaseTeamReservation,
  reserveTeamFiles,
  settleTeamDelegatedTask,
  teamScratchpadScope,
} from "./teamScratchpadStore.ts";

const decodeCompletionReceiptSummary = Schema.decodeSync(CompletionReceiptSummary);

const environmentId = EnvironmentId.make("environment:team-store");
const teamThreadId = ThreadId.make("thread:team-root");
const ownerA = ThreadId.make("thread:coder-a");
const ownerB = ThreadId.make("thread:coder-b");
const projectId = ProjectId.make("project:team-store");

it.effect(
  "canonicalizes Windows, UNC, and POSIX roots across checklist items, reservations, and completion receipts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(teamThreadId);

        const setResult = yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            {
              id: "item-win",
              text: "Normalize Windows root",
              root: "c:/Github//EgressCode/",
            },
            {
              id: "item-unc",
              text: "Normalize UNC root",
              root: "//server/share//Repo/",
            },
            {
              id: "item-posix",
              text: "Normalize POSIX root",
              root: "/workspace//repo/",
            },
          ],
        });
        expect(setResult.items.find((item) => item.id === "item-win")?.root).toBe(
          "C:\\Github\\EgressCode",
        );
        expect(setResult.items.find((item) => item.id === "item-unc")?.root).toBe(
          "\\\\server\\share\\Repo",
        );
        expect(setResult.items.find((item) => item.id === "item-posix")?.root).toBe(
          "/workspace/repo",
        );

        yield* mutateTeamChecklist(scope, {
          action: "add_item",
          text: "Added with messy Windows root",
          root: '"c:\\\\github\\\\egresscode\\\\"',
        });
        const readAfterAdd = yield* readTeamChecklist(scope);
        const added = readAfterAdd.items.find(
          (item) => item.text === "Added with messy Windows root",
        );
        expect(added?.root).toBe("C:\\github\\egresscode");

        // Reservations normalize root and match case-insensitively on Windows paths.
        const firstReserve = yield* reserveTeamFiles(scope, {
          ownerThreadId: ownerA,
          root: "c:/github//egresscode/",
          files: ["apps/server/src/index.ts"],
          mode: "block",
        });
        expect(firstReserve.reservation.root).toBe("C:\\github\\egresscode");

        // Same owner re-reserving with different casing/slashes updates existing instead of duplicating.
        const renewed = yield* reserveTeamFiles(scope, {
          ownerThreadId: ownerA,
          root: "C:\\Github\\EgressCode\\",
          files: ["apps/server/src/index.ts"],
          mode: "block",
        });
        expect(renewed.reservation.id).toBe(firstReserve.reservation.id);
        expect(yield* listTeamReservations(scope)).toHaveLength(1);

        // Overlap detection matches case-insensitively across mixed Windows slashes/casing.
        const overlaps = yield* findOverlappingTeamReservations(scope, {
          root: "C:\\GITHUB\\EGRESSCODE",
          files: ["apps/server/src/index.ts"],
          excludeOwnerThreadId: ownerB,
        });
        expect(overlaps).toHaveLength(1);
        expect(overlaps[0]?.reservation.id).toBe(firstReserve.reservation.id);

        // Releasing by root + files matches case-insensitively too.
        const released = yield* releaseTeamReservation(scope, {
          callerThreadId: ownerA,
          root: "c:\\GITHUB\\EgressCode/",
          files: ["apps/server/src/index.ts"],
        });
        expect(released.released).toBe(true);
        expect(yield* listTeamReservations(scope)).toHaveLength(0);

        // Cross-root absolute entries are rejected just like relative .. escapes.
        const crossRootExit = yield* Effect.exit(
          reserveTeamFiles(scope, {
            ownerThreadId: ownerA,
            root: "C:\\Github\\EgressCode",
            files: ["C:\\Github\\OtherRepo\\apps\\server\\src\\index.ts"],
            mode: "block",
          }),
        );
        expect(crossRootExit._tag).toBe("Failure");

        // Completion receipts canonicalize root before persisting.
        const receipt = decodeCompletionReceiptSummary({
          id: TrimmedNonEmptyString.make("rcpt-1"),
          taskId: NodeId.make("node:task-1"),
          childThreadId: ownerA,
          baseSha: null,
          headSha: null,
          root: TrimmedNonEmptyString.make("c:/Github//EgressCode/"),
          files: [TrimmedNonEmptyString.make("apps/server/src/index.ts")],
          additions: 1,
          deletions: 0,
          status: "passed",
          checks: [],
          completedAt: "2026-11-23T00:00:00.000Z",
        });
        const recorded = yield* recordTeamCompletionReceipt(scope, receipt);
        expect(recorded.root).toBe("C:\\Github\\EgressCode");
        const receipts = yield* listTeamCompletionReceipts(scope);
        expect(receipts[0]?.root).toBe("C:\\Github\\EgressCode");
      }),
    ).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-team-store-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("appends item cap grants and keeps them through later writes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const initial = yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [
          { id: "target", text: "Apply review feedback" },
          { id: "other", text: "Unrelated work" },
        ],
      });
      expect(initial.items.find((item) => item.id === "target")?.capExtensions).toBeUndefined();

      const reviewTaskId = NodeId.make("node:cap-review");
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: reviewTaskId,
        childThreadId: null,
        ownerRole: "reviewer",
        checklistItemId: "target",
        baseSha: null,
        recordToScratchpad: { heading: "Independent review" },
      });
      const verdict = "### Verdict: FAIL\n- Missing null check.";
      yield* settleTeamDelegatedTask(scope, {
        taskId: reviewTaskId,
        terminalRunId: RunId.make("run:cap-review"),
        terminalStatus: "completed",
        verbatimSummary: verdict,
      });
      const fs = yield* FileSystem.FileSystem;
      const reviewNotes = yield* fs.readFileString(scope.scratchpadPath);
      expect(reviewNotes).toContain(verdict);
      const attempt = yield* recordChecklistVerificationAttempt(scope, {
        id: "target",
        passed: false,
        rootErrorSignature: "Verification failed",
      });
      const reason = "  User authorized another review and fix.  ";
      const recordedAt = DateTime.formatIso(yield* DateTime.now);
      const first = yield* mutateTeamChecklist(scope, {
        action: "extend_cap",
        checklistItemId: "target",
        expectedRevision: attempt.revision,
        reason,
      });
      expect(first.revision).not.toBe(attempt.revision);
      expect(first.items[0]).toEqual({
        ...attempt.item,
        capExtensions: [
          {
            recordedAt,
            reason: reason.trim(),
            reviewIncrement: 8,
            fixIncrement: 6,
          },
        ],
      });

      yield* Effect.all(
        [
          mutateTeamChecklist(scope, {
            action: "extend_cap",
            checklistItemId: "target",
            reason: "User approved review only.",
            reviewIncrement: 1,
            fixIncrement: 0,
          }),
          mutateTeamChecklist(scope, {
            action: "extend_cap",
            checklistItemId: "target",
            reason: "User approved fixes only.",
            reviewIncrement: 0,
            fixIncrement: 3,
          }),
        ],
        { concurrency: 2 },
      );
      const stored = yield* readTeamChecklist(scope);
      const extensions = stored.items[0]?.capExtensions;
      expect(extensions).toHaveLength(3);
      expect(extensions?.[0]).toEqual(first.items[0]?.capExtensions?.[0]);
      expect(extensions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            reason: "User approved review only.",
            reviewIncrement: 1,
            fixIncrement: 0,
          }),
          expect.objectContaining({
            reason: "User approved fixes only.",
            reviewIncrement: 0,
            fixIncrement: 3,
          }),
        ]),
      );
      expect(stored.items[1]).toEqual(initial.items[1]);

      yield* mutateTeamChecklist(scope, { action: "update_item", id: "target", owner: "Coder" });
      yield* reassignChecklistItem(scope, { id: "target", owner: "Worker", reason: "Handoff" });
      yield* recordChecklistVerificationAttempt(scope, {
        id: "target",
        passed: false,
        rootErrorSignature: "Verification failed",
      });
      yield* recordChecklistVerificationAttempt(scope, {
        id: "target",
        passed: false,
        rootErrorSignature: "Verification failed",
      });
      const updated = yield* mutateTeamChecklist(scope, {
        action: "extend_cap",
        checklistItemId: "other",
        reason: "User approved an extension for unrelated work.",
      });
      expect(updated.items[0]?.verificationRetryCount).toBe(3);
      expect(updated.items[0]?.circuitBreakerTripped).toBe(true);
      const path = yield* Path.Path;
      const metaPath = path.join(scope.dir, "checklist-meta.json");
      const beforeSet = JSON.parse(yield* fs.readFileString(metaPath));
      expect(beforeSet.items.target.reassignmentHistory).toMatchObject([
        { previousOwner: "Coder", newOwner: "Worker", reason: "Handoff" },
      ]);

      const replacement = {
        id: "target",
        text: "Apply review feedback",
        owner: "Worker",
        verificationRetryCount: 0,
        circuitBreakerTripped: false,
        reassignmentHistory: [],
        capExtensions: [],
      };
      yield* mutateTeamChecklist(scope, {
        action: "set",
        expectedRevision: updated.revision,
        items: [replacement],
      });
      const replaced = yield* readTeamChecklist(scope);
      expect(replaced.items).toEqual([updated.items[0]]);
      const afterSet = JSON.parse(yield* fs.readFileString(metaPath));
      expect(afterSet.items.target.reassignmentHistory).toEqual(
        beforeSet.items.target.reassignmentHistory,
      );
      expect(afterSet.items).not.toHaveProperty("other");

      yield* mutateTeamChecklist(scope, {
        action: "set",
        expectedRevision: replaced.revision,
        items: [
          {
            id: "target",
            text: "Apply review feedback",
            owner: "Worker",
            acceptanceCriteria: "Use an explicit null guard.",
            status: "in_progress",
          },
        ],
      });
      const revised = yield* readTeamChecklist(scope);
      expect(revised.items[0]).toMatchObject({
        acceptanceCriteria: "Use an explicit null guard.",
        status: "in_progress",
        verificationRetryCount: 3,
        consecutiveSameRootErrorCount: 0,
        circuitBreakerTripped: false,
        capExtensions: stored.items[0]?.capExtensions,
      });
      expect(revised.items[0]?.circuitBreakerSummary).toBeUndefined();
      const afterRevision = JSON.parse(yield* fs.readFileString(metaPath));
      expect(afterRevision.items.target.reassignmentHistory).toEqual(
        beforeSet.items.target.reassignmentHistory,
      );
      expect(yield* fs.readFileString(scope.scratchpadPath)).toBe(reviewNotes);
    }).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-team-store-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  ),
);

it.effect("admits only eight cap extensions per item, including concurrent requests", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [
          { id: "target", text: "Apply review feedback" },
          { id: "other", text: "Review changes" },
        ],
      });
      const extend = (checklistItemId: string) =>
        mutateTeamChecklist(scope, {
          action: "extend_cap",
          checklistItemId,
          reason: "Progress on review findings.",
        });
      for (let i = 0; i < 7; i++) {
        yield* extend("target");
      }
      const results = yield* Effect.all(
        [extend("target").pipe(Effect.result), extend("target").pipe(Effect.result)],
        { concurrency: 2 },
      );
      expect(results.map((result) => result._tag).sort()).toEqual(["Failure", "Success"]);
      const failure = results.find((result) => result._tag === "Failure");
      expect(failure?.failure).toMatchObject({
        code: "invalid_request",
        message:
          "Checklist item 'target' has reached the maximum of 8 cap extensions. Split or revise the checklist item instead of extending its cap further.",
      });
      const persisted = yield* readTeamChecklist(scope);
      expect(persisted).toEqual(results.find((result) => result._tag === "Success")?.success);
      expect(persisted.items[0]?.capExtensions).toHaveLength(8);
      const other = yield* extend("other");
      expect(other.items[0]).toEqual(persisted.items[0]);
      expect(other.items[1]?.capExtensions).toHaveLength(1);
    }).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-team-store-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  ),
);

it.effect("rejects a malformed recorded cap grant without rewriting the sidecar", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [{ id: "target", text: "Apply review feedback" }],
      });
      const extend = (reason: string) =>
        mutateTeamChecklist(scope, { action: "extend_cap", checklistItemId: "target", reason });
      for (let i = 0; i < 8; i++) {
        yield* extend(`Review finding ${i} resolved.`);
      }
      const metaPath = path.join(scope.dir, "checklist-meta.json");
      const valid = yield* fs.readFileString(metaPath);
      const corrupt = valid.replace('"reason": "Review finding 0 resolved."', '"reason": ""');
      expect(corrupt).not.toBe(valid);
      yield* fs.writeFileString(metaPath, corrupt);
      const before = yield* fs.readFile(metaPath);

      const result = yield* extend("Ninth grant.").pipe(Effect.result);

      expect({
        outcome: result._tag,
        sidecar: yield* fs.readFile(metaPath),
      }).toEqual({ outcome: "Failure", sidecar: before });

      const verification = yield* recordChecklistVerificationAttempt(scope, {
        id: "target",
        passed: false,
        rootErrorSignature: "Verification failed",
      }).pipe(Effect.result);

      expect({
        outcome: verification._tag,
        sidecar: yield* fs.readFile(metaPath),
      }).toEqual({ outcome: "Failure", sidecar: before });
    }).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-team-store-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  ),
);

it.effect("rejects invalid cap grants without changing the checklist or its revision", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [{ id: "target", text: "Apply review feedback" }],
      });
      const before = yield* readTeamChecklist(scope);
      const grant = {
        action: "extend_cap",
        checklistItemId: "target",
        reason: "User approved the extension.",
      } as const;
      const results = yield* Effect.forEach(
        [
          mutateTeamChecklist(scope, { ...grant, reason: " \t " }),
          mutateTeamChecklist(scope, { ...grant, checklistItemId: "missing" }),
          mutateTeamChecklist(scope, { ...grant, expectedRevision: "stale" }),
          mutateTeamChecklist(scope, { ...grant, reviewIncrement: 1.5 }),
          mutateTeamChecklist(scope, { ...grant, fixIncrement: -1 }),
          mutateTeamChecklist(scope, { ...grant, reviewIncrement: 9 }),
          mutateTeamChecklist(scope, { ...grant, fixIncrement: 7 }),
          mutateTeamChecklist(scope, { ...grant, reviewIncrement: 0, fixIncrement: 0 }),
        ],
        Effect.exit,
      );
      expect(results.map(Exit.isFailure)).toEqual([true, true, true, true, true, true, true, true]);
      expect(yield* readTeamChecklist(scope)).toEqual(before);
    }).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-team-store-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  ),
);

it.effect("round-trips ordinary, corrective, and unclassified legacy task contexts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const review = {
        taskId: NodeId.make("node:failed-review"),
        childThreadId: ownerB,
        ownerRole: "reviewer",
        checklistItemId: "target",
        baseSha: null,
      };
      const fix = {
        ...review,
        taskId: NodeId.make("node:corrective-task"),
        childThreadId: ownerA,
        ownerRole: "coder",
        fixForReviewTaskId: review.taskId,
      };
      const ordinary = {
        ...fix,
        taskId: NodeId.make("node:ordinary-task"),
        fixForReviewTaskId: null,
      };
      const legacy = {
        ...review,
        taskId: NodeId.make("node:legacy-implementation"),
        ownerRole: "coder",
      };
      yield* recordTeamDelegatedTaskContext(scope, ordinary);
      yield* recordTeamDelegatedTaskContext(scope, fix);
      yield* recordTeamDelegatedTaskContext(scope, legacy);
      expect(yield* readTeamDelegatedTaskContext(scope, ordinary.taskId)).toStrictEqual(ordinary);
      expect(yield* readTeamDelegatedTaskContext(scope, fix.taskId)).toStrictEqual(fix);
      expect(yield* readTeamDelegatedTaskContext(scope, legacy.taskId)).toStrictEqual(legacy);
    }).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-team-store-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  ),
);

it.effect(
  "ec_checklist substitutes configured canonical root casing from allowedRoots when available",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempBase = yield* fs.makeTempDirectoryScoped({ prefix: "ec-checklist-root-" });
        const canonicalRoot = path.join(tempBase, "MixedCaseRepo");
        yield* fs.makeDirectory(canonicalRoot, { recursive: true });
        const realCanonicalRoot = yield* fs.realPath(canonicalRoot);

        const project: Project = {
          id: projectId,
          title: "Checklist Root Project",
          workspaceRoot: realCanonicalRoot,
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
        };
        const parentShell = { ...liveThreadShell(teamThreadId), projectId };
        const serverConfigLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
          prefix: "ec-checklist-cfg-",
        });
        const layer = McpToolAccess.HandlersLayer.layer(ScratchpadHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              serverConfigLayer,
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId,
                requestNamespace: `provider:${teamThreadId}`,
                thread: {
                  threadId: teamThreadId,
                  providerSessionId: `provider:${teamThreadId}`,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
                client: undefined,
                capabilities: new Set(["orchestration" as const]),
                issuedAt: 0,
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: ((id: ThreadId) =>
                  Effect.succeed(id === teamThreadId ? parentShell : null)) as never,
                getThreadRecords: ((id: ThreadId) =>
                  Effect.succeed({
                    thread: id === teamThreadId ? parentShell : null,
                    subagents: [],
                    messages: [],
                  })) as never,
                getProjectThreadRecords: ((recordInput: { readonly threadId: ThreadId }) =>
                  Effect.succeed({
                    thread: recordInput.threadId === teamThreadId ? parentShell : null,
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
                  additionalWorkspaceRoots: [],
                }),
              }),
            ).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );

        const platform = yield* HostProcess.Platform;
        const messyRoot =
          platform === "win32"
            ? `${realCanonicalRoot.toLowerCase().replaceAll("\\", "/")}/`
            : `${realCanonicalRoot}/`;

        const result = yield* Effect.gen(function* () {
          const built = yield* ScratchpadToolkit;
          const parts = yield* built
            .handle("ec_checklist", {
              action: "set",
              items: [{ id: "item-1", text: "Check root canonicalization", root: messyRoot }],
            })
            .pipe(Stream.unwrap, Stream.runCollect);
          return parts.at(-1)?.result as {
            readonly items: ReadonlyArray<{ readonly id: string; readonly root?: string }>;
          };
        }).pipe(Effect.provide(layer));

        expect(result.items[0]?.root).toBe(realCanonicalRoot);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

const decodeAdaptiveDecision = Schema.decodeSync(AdaptiveExecutionDecision);
const decodeModeTransition = Schema.decodeSync(ExecutionModeTransition);
const decodeTelemetry = Schema.decodeSync(ExecutionTelemetrySnapshot);

it.effect(
  "enforces scratchpad CoT hygiene, dedup, supersession, TTL expiry, file staleness, multi-root isolation, and relevance ranking",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-store-intelligent-" });
        const rootA = path.join(tempDir, "repo-a");
        const rootB = path.join(tempDir, "repo-b");
        yield* fs.makeDirectory(path.join(rootA, "src"), { recursive: true });
        yield* fs.makeDirectory(path.join(rootB, "src"), { recursive: true });
        const authFileA = path.join(rootA, "src", "auth.ts");
        yield* fs.writeFileString(authFileA, "export const v = 1;\n");

        const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));

        // 1. CoT stripping removes <thinking> and <thought> blocks and rejects empty-after-strip notes.
        const emptyCot = yield* Effect.exit(
          mutateTeamScratchpad(scope, {
            action: "append",
            author: "Coder",
            note: "<thinking>private chain of thought only</thinking>",
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(emptyCot)).toBe(true);

        const fact1 = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Inspector",
          heading: "Auth token check",
          note: "<thinking>internal scratch</thinking>Auth token expiry is validated in src/auth.ts.<thought>more internal</thought>",
          kind: "verified_fact",
          scope: "project",
          root: rootA,
          files: ["src/auth.ts"],
          tags: ["auth", "security"],
        }).pipe(Effect.provide(configLayer));
        expect(fact1.deduplicated).toBe(false);
        expect(fact1.version).toBe(1);
        expect(fact1.metadata?.verified).toBe(true);
        expect(fact1.metadata?.fileHashes?.["src/auth.ts"]).toMatch(/^[0-9a-f]{64}$/);

        const rawAfterFact1 = yield* fs.readFileString(scope.scratchpadPath);
        expect(rawAfterFact1).not.toContain("internal scratch");
        expect(rawAfterFact1).not.toContain("<thinking>");
        expect(rawAfterFact1).not.toContain("<thought>");
        expect(rawAfterFact1).toContain("Auth token expiry is validated in src/auth.ts.");

        // 2. SHA-256 content dedup within same scope+root merges tags and increments version without growing file.
        const deduped = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Coder",
          heading: "Auth token check",
          note: "  Auth   token expiry is validated in src/auth.ts. ",
          kind: "verified_fact",
          scope: "project",
          root: rootA,
          files: ["src/auth.ts"],
          tags: ["jwt"],
        }).pipe(Effect.provide(configLayer));
        expect(deduped.deduplicated).toBe(true);
        expect(deduped.entryId).toBe(fact1.entryId);
        expect(deduped.version).toBe(2);
        expect(deduped.metadata?.tags).toEqual(["auth", "security", "jwt"]);
        expect(deduped.byteLength).toBe(fact1.byteLength);

        // 3. Hypothesis defaults to verified: false, and multi-root isolates rootB from rootA while sharing workspace scope.
        const hypothesisA = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Coder",
          heading: "Auth cache hunch",
          note: "Maybe auth token caching drops refresh claims.",
          kind: "hypothesis",
          scope: "project",
          root: rootA,
          files: ["src/auth.ts"],
          confidence: 0.4,
        }).pipe(Effect.provide(configLayer));
        expect(hypothesisA.metadata?.verified).toBe(false);

        const rootBFact = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Inspector",
          heading: "Billing root fact",
          note: "Auth token proxy in repo-b uses separate signing key.",
          kind: "verified_fact",
          scope: "project",
          root: rootB,
          files: ["src/billing.ts"],
        }).pipe(Effect.provide(configLayer));
        expect(rootBFact.deduplicated).toBe(false);

        const workspaceConstraint = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Planner",
          heading: "Global constraint",
          note: "Never disable auth token signature verification across any root.",
          kind: "constraint",
          scope: "workspace",
          verified: true,
        }).pipe(Effect.provide(configLayer));
        expect(workspaceConstraint.metadata?.verified).toBe(true);

        // 4. Relevance-ranked retrieval isolates rootA + workspace (excludes rootB) and ranks verified_fact above hypothesis.
        const relevantA = yield* queryScratchpadRelevant(scope, {
          query: "auth token",
          files: ["src/auth.ts"],
          root: rootA,
        }).pipe(Effect.provide(configLayer));
        const returnedIds = relevantA.entries.map((entry) => entry.metadata?.id);
        expect(returnedIds).toContain(fact1.entryId);
        expect(returnedIds).toContain(workspaceConstraint.entryId);
        expect(returnedIds).not.toContain(rootBFact.entryId);
        expect(returnedIds.indexOf(fact1.entryId)).toBeLessThan(
          returnedIds.indexOf(hypothesisA.entryId),
        );

        const verifiedOnlyA = yield* readTeamScratchpadNotes(scope, {
          root: rootA,
          verifiedOnly: true,
          excludeHypotheses: true,
        }).pipe(Effect.provide(configLayer));
        expect(verifiedOnlyA.entries?.map((e) => e.metadata?.id)).not.toContain(
          hypothesisA.entryId,
        );
        expect(verifiedOnlyA.entries?.map((e) => e.metadata?.id)).toContain(fact1.entryId);

        // 5. Supersession marks prior entry stale and increments version.
        const superseding = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Reviewer",
          heading: "Auth cache confirmed",
          note: "Confirmed auth token cache preserves refresh claims.",
          kind: "verified_fact",
          scope: "project",
          root: rootA,
          supersedesId: hypothesisA.entryId,
        }).pipe(Effect.provide(configLayer));
        expect(superseding.version).toBe(2);

        const withoutStale = yield* readTeamScratchpadNotes(scope, { root: rootA }).pipe(
          Effect.provide(configLayer),
        );
        expect(withoutStale.entries?.map((e) => e.metadata?.id)).not.toContain(hypothesisA.entryId);
        expect(withoutStale.entries?.map((e) => e.metadata?.id)).toContain(superseding.entryId);

        const withStale = yield* readTeamScratchpadNotes(scope, {
          root: rootA,
          includeStale: true,
        }).pipe(Effect.provide(configLayer));
        const supersededEntry = withStale.entries?.find(
          (e) => e.metadata?.id === hypothesisA.entryId,
        );
        expect(supersededEntry?.metadata?.stale).toBe(true);
        expect(supersededEntry?.metadata?.staleReason).toContain(superseding.entryId!);

        // 6. TTL expiry excludes entries once TestClock advances past expiresAt.
        const ephemeral = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Coder",
          heading: "Transient build lock",
          note: "Temporary build lock in progress.",
          kind: "note",
          scope: "project",
          root: rootA,
          ttlMinutes: 5,
        }).pipe(Effect.provide(configLayer));
        const beforeExpiry = yield* readTeamScratchpadNotes(scope, { root: rootA }).pipe(
          Effect.provide(configLayer),
        );
        expect(beforeExpiry.entries?.map((e) => e.metadata?.id)).toContain(ephemeral.entryId);

        yield* TestClock.adjust(Duration.minutes(6));
        const afterExpiry = yield* readTeamScratchpadNotes(scope, {
          root: rootA,
          includeStale: true,
        }).pipe(Effect.provide(configLayer));
        expect(afterExpiry.entries?.map((e) => e.metadata?.id)).not.toContain(ephemeral.entryId);

        // 7. Modifying a referenced file marks the entry stale automatically on read.
        yield* fs.writeFileString(authFileA, "export const v = 2;\n");
        const afterEdit = yield* readTeamScratchpadNotes(scope, { root: rootA }).pipe(
          Effect.provide(configLayer),
        );
        expect(afterEdit.entries?.map((e) => e.metadata?.id)).not.toContain(fact1.entryId);

        const afterEditWithStale = yield* readTeamScratchpadNotes(scope, {
          root: rootA,
          includeStale: true,
        }).pipe(Effect.provide(configLayer));
        const staleFact = afterEditWithStale.entries?.find((e) => e.metadata?.id === fact1.entryId);
        expect(staleFact?.metadata?.stale).toBe(true);
        expect(staleFact?.metadata?.staleReason).toContain("src/auth.ts");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("persists adaptive execution state and projects it onto readTeamScratchpad", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-store-adaptive-" });
      const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
      const parentShell = liveThreadShell(teamThreadId);
      const envLayer = Layer.mergeAll(
        configLayer,
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: ((id: ThreadId) =>
            Effect.succeed(id === teamThreadId ? parentShell : null)) as never,
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(envLayer));
      const decision = decodeAdaptiveDecision({
        requestedMode: "auto",
        resolvedMode: "hybrid",
        rationaleSummary: "Moderate multi-file task routed to hybrid mode.",
        reasonCodes: ["multi_file_edit", "needs_verification"],
        activatedCapabilities: ["scratchpad", "checklist", "reservations"],
        maxParallelAgents: 2,
        usageSaverMode: "balanced",
        decidedAt: "2026-01-01T00:00:00.000Z",
      });
      const transition = decodeModeTransition({
        fromMode: "augmented",
        toMode: "hybrid",
        direction: "escalate",
        rationaleSummary: "Escalated after discovering cross-package edits.",
        reasonCodes: ["cross_package_impact"],
        activatedCapabilities: ["team", "reservations"],
        releasedRoles: [],
        transitionedAt: "2026-01-01T00:01:00.000Z",
      });
      const telemetry = decodeTelemetry({
        inputTokens: 1200,
        cachedInputTokens: 400,
        outputTokens: 350,
        reasoningTokens: 100,
        contextInjectionBytes: 2048,
        mcpToolCallCount: 4,
        agentCommunicationBytes: 512,
        repeatedFileReadCount: 0,
        deduplicatedReadCount: 1,
        durationMs: 4500,
        verificationPassCount: 1,
        verificationFailCount: 0,
        recoveryCount: 0,
        estimatedCostUsd: 0.02,
        directTokens: 1400,
        coordinationOverheadTokens: 150,
      });

      yield* recordAdaptiveStateToScratchpadStore(scope, {
        adaptiveDecision: decision,
        modeTransition: transition,
        telemetry,
        checkpoint: {
          note: "Escalated to hybrid after verifying contract types.",
        },
      }).pipe(Effect.provide(envLayer));

      const projected = yield* readTeamScratchpad(teamThreadId).pipe(Effect.provide(envLayer));
      expect(projected.exists).toBe(true);
      expect(projected.adaptiveDecision).toEqual(decision);
      expect(projected.modeTransitions).toEqual([transition]);
      expect(projected.telemetry).toEqual(telemetry);
      expect(projected.entries?.some((entry) => entry.metadata?.kind === "checkpoint")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "enforces checklist DAG cycles, dependency readiness, child gates, evidence gates with receipt auto-linking, and reassignment recovery",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-store-checklist-" });
        const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));

        // 1. Rejects dependsOn cycle and combined dependsOn + parentId cycle.
        const dependsCycle = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "set",
            items: [
              { id: "a", text: "Task A", dependsOn: ["b"] },
              { id: "b", text: "Task B", dependsOn: ["a"] },
            ],
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(dependsCycle)).toBe(true);

        const parentCycle = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "set",
            items: [
              { id: "p", text: "Parent" },
              { id: "c", text: "Child", parentId: "p", dependsOn: ["p"] },
            ],
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(parentCycle)).toBe(true);

        // 2. Creates parent + child + dependent task with extended metadata.
        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            { id: "parent-1", text: "Deliver auth feature", status: "in_progress", owner: "Coder" },
            {
              id: "child-1",
              text: "Implement token check",
              parentId: "parent-1",
              discoveredFromId: "parent-1",
              status: "pending",
              owner: "Coder",
            },
            {
              id: "dep-1",
              text: "Integration review",
              dependsOn: ["child-1"],
              status: "pending",
              owner: "Reviewer",
            },
          ],
        }).pipe(Effect.provide(configLayer));

        // 3. Dependency readiness gate blocks starting dep-1 before child-1 completes.
        const prematureStart = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id: "dep-1",
            status: "in_progress",
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(prematureStart)).toBe(true);

        // 4. Parent child-subtask gate blocks completing parent-1 while child-1 is still pending.
        const prematureParentComplete = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id: "parent-1",
            status: "completed",
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(prematureParentComplete)).toBe(true);

        // 5. Blocked & failed statuses persist reasons, and reassignChecklistItem resets to pending while preserving audit history.
        yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "child-1",
          status: "failed",
          failureReason: "Unit test timed out on first worker",
          verificationEvidence: [
            {
              kind: "test",
              passed: false,
              summary: "auth.test.ts failed with timeout",
              recordedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }).pipe(Effect.provide(configLayer));

        const failedRead = yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer));
        const failedChild = failedRead.items.find((item) => item.id === "child-1");
        expect(failedChild?.status).toBe("failed");
        expect(failedChild?.failureReason).toBe("Unit test timed out on first worker");
        expect(failedChild?.verificationEvidence).toHaveLength(1);

        const reassigned = yield* reassignChecklistItem(scope, {
          id: "child-1",
          owner: "Coder-2",
        }).pipe(Effect.provide(configLayer));
        const reassignedChild = reassigned.items.find((item) => item.id === "child-1");
        expect(reassignedChild?.status).toBe("pending");
        expect(reassignedChild?.owner).toBe("Coder-2");
        expect(reassignedChild?.failureReason).toBe("Unit test timed out on first worker");
        expect(reassignedChild?.verificationEvidence).toHaveLength(1);

        // 6. Evidence gate rejects completion without passing evidence, then accepts auto-linked CompletionReceipt!
        const missingEvidence = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id: "child-1",
            status: "completed",
            enforceEvidenceGate: true,
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(missingEvidence)).toBe(true);

        yield* recordTeamCompletionReceipt(
          scope,
          decodeCompletionReceiptSummary({
            id: TrimmedNonEmptyString.make("rcpt-child-1"),
            taskId: NodeId.make("node:task-child-1"),
            childThreadId: ownerA,
            checklistItemId: "child-1",
            ownerRole: "coder",
            baseSha: null,
            headSha: null,
            root: TrimmedNonEmptyString.make(tempDir),
            files: [TrimmedNonEmptyString.make("src/auth.ts")],
            additions: 12,
            deletions: 2,
            status: "passed",
            checks: [
              {
                source: "test",
                exitCode: 0,
                errorCount: 0,
                warningCount: 0,
                summary: "1 passed",
              },
            ],
            completedAt: "2026-01-01T00:05:00.000Z",
          }),
        ).pipe(Effect.provide(configLayer));

        const completedChild = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "child-1",
          status: "completed",
          enforceEvidenceGate: true,
        }).pipe(Effect.provide(configLayer));
        const childDone = completedChild.items.find((item) => item.id === "child-1");
        expect(childDone?.status).toBe("completed");
        expect(
          childDone?.verificationEvidence?.some(
            (ev) =>
              ev.kind === "completion_receipt" && ev.passed && ev.receiptId === "rcpt-child-1",
          ),
        ).toBe(true);

        // 7. Now dep-1 can start and parent-1 can complete!
        const depStarted = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "dep-1",
          status: "in_progress",
        }).pipe(Effect.provide(configLayer));
        expect(depStarted.items.find((item) => item.id === "dep-1")?.status).toBe("in_progress");

        const parentDone = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "parent-1",
          status: "completed",
          enforceEvidenceGate: true,
          verificationEvidence: [
            {
              kind: "test",
              passed: true,
              summary: "All auth suite tests passed",
              recordedAt: "2026-01-01T00:06:00.000Z",
            },
          ],
        }).pipe(Effect.provide(configLayer));
        expect(parentDone.items.find((item) => item.id === "parent-1")?.status).toBe("completed");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "enforces file reservation conflicts in enforce mode without mutating disk until released or expired",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-store-enforce-" });
        const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));

        // Owner A holds an enforced reservation.
        const resA = yield* reserveTeamFiles(scope, {
          ownerThreadId: ownerA,
          ownerLabel: "Coder A",
          root: "/workspace/repo",
          files: ["apps/server/src/auth.ts"],
          mode: "enforce",
          ttlMinutes: 10,
        }).pipe(Effect.provide(configLayer));
        expect(resA.reservation.mode).toBe("block");

        // Owner B attempting overlapping reservation (even in warn mode) is rejected with structured reservation_conflict.
        const rejectedB = yield* Effect.exit(
          reserveTeamFiles(scope, {
            ownerThreadId: ownerB,
            ownerLabel: "Coder B",
            root: "/workspace/repo",
            files: ["apps/server/src/auth.ts"],
            mode: "warn",
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(rejectedB)).toBe(true);
        if (Exit.isFailure(rejectedB)) {
          const rendered = String(rejectedB.cause);
          expect(rendered).toContain("reservation_conflict");
          expect(rendered).toContain(resA.reservation.id);
        }

        // Disk still contains only Owner A's reservation.
        const activeAfterReject = yield* listTeamReservations(scope).pipe(
          Effect.provide(configLayer),
        );
        expect(activeAfterReject).toHaveLength(1);
        expect(activeAfterReject[0]?.ownerThreadId).toBe(ownerA);

        // Ignoring Owner A in ignoreOwnerThreadIds permits Owner B (e.g. parent ignoring child or archived owner).
        const allowedIgnored = yield* reserveTeamFiles(scope, {
          ownerThreadId: ownerB,
          ownerLabel: "Coder B",
          root: "/workspace/repo",
          files: ["apps/server/src/other.ts"],
          conflictMode: "enforce",
          ignoreOwnerThreadIds: new Set([ownerA]),
        }).pipe(Effect.provide(configLayer));
        expect(allowedIgnored.reservation.ownerThreadId).toBe(ownerB);

        // Once Owner A's reservation expires via TestClock, Owner B can reserve auth.ts cleanly.
        yield* TestClock.adjust(Duration.minutes(11));
        const resBAfterExpiry = yield* reserveTeamFiles(scope, {
          ownerThreadId: ownerB,
          ownerLabel: "Coder B",
          root: "/workspace/repo",
          files: ["apps/server/src/auth.ts"],
          conflictMode: "enforce",
        }).pipe(Effect.provide(configLayer));
        expect(resBAfterExpiry.reservation.ownerThreadId).toBe(ownerB);
        expect(resBAfterExpiry.overlaps).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "truncates fenced and raw terminal/stack-trace scratchpad log blocks exceeding 49 lines while preserving concise markdown notes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-store-logcap-" });
        const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const marker = "[... raw log truncated at 49 lines (<50 line protocol cap) ...]";

        const fencedLines = Array.from({ length: 65 }, (_, i) => `log line ${i + 1}`);
        const fencedNote = `### Build Failure\n\`\`\`log\n${fencedLines.join("\n")}\n\`\`\`\nSummary after fence.`;
        const appended = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Coder",
          note: fencedNote,
        }).pipe(Effect.provide(configLayer));

        const readAfterFenced = yield* readTeamScratchpadNotes(scope, { maxBytes: 32_768 }).pipe(
          Effect.provide(configLayer),
        );
        expect(readAfterFenced.notes).toContain("log line 1");
        expect(readAfterFenced.notes).toContain("log line 49");
        expect(readAfterFenced.notes).not.toContain("log line 50");
        expect(readAfterFenced.notes).toContain(marker);
        expect(readAfterFenced.notes).toContain("Summary after fence.");

        const stackLines = [
          "Error: database connection refused",
          ...Array.from(
            { length: 60 },
            (_, i) => `    at frame${i + 1} (apps/server/src/db.ts:${i + 1}:5)`,
          ),
        ];
        const writtenStack = yield* mutateTeamScratchpad(scope, {
          action: "write",
          expectedRevision: appended.revision,
          note: `## Diagnosis\nShort summary.\n\n${stackLines.join("\n")}\n\n## Next\n- Retry after fix`,
        }).pipe(Effect.provide(configLayer));

        const readAfterWrite = yield* readTeamScratchpadNotes(scope, { maxBytes: 32_768 }).pipe(
          Effect.provide(configLayer),
        );
        expect(readAfterWrite.notes).toContain("Error: database connection refused");
        expect(readAfterWrite.notes).toContain("frame48");
        expect(readAfterWrite.notes).not.toContain("frame49");
        expect(readAfterWrite.notes).toContain(marker);
        expect(readAfterWrite.notes).toContain("## Next\n- Retry after fix");

        // Concise markdown notes under 50 lines remain untouched verbatim.
        const concise = [
          "## Architecture Notes",
          ...Array.from({ length: 20 }, (_, i) => `- Decision ${i + 1}: keep it compact`),
        ].join("\n");
        yield* mutateTeamScratchpad(scope, {
          action: "write",
          expectedRevision: writtenStack.revision,
          note: concise,
        }).pipe(Effect.provide(configLayer));
        const readConcise = yield* readTeamScratchpadNotes(scope, { maxBytes: 32_768 }).pipe(
          Effect.provide(configLayer),
        );
        expect(readConcise.notes).toBe(concise);
        expect(readConcise.notes).not.toContain(marker);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "tracks verification retries, trips 3-strike identical-root-error circuit breaker with 3-line summary, and resets only on Planner spec revision",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-store-breaker-" });
        const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));

        const sigA1 = normalizeRootErrorSignature(
          "2026-11-24T08:10:01.123Z FAIL apps/server/src/auth.ts:42:10 - error TS2322: Type 'string' is not assignable to 'number' (124ms) at 0x7ff0abcd",
        );
        const sigA2 = normalizeRootErrorSignature(
          "2026-11-24T08:15:22.999Z FAIL apps/server/src/auth.ts:99:2 - error TS2322: Type 'string' is not assignable to 'number' (856ms) at 0x7ff01234",
        );
        const sigB = normalizeRootErrorSignature(
          "apps/server/src/auth.ts(10,5): error TS2304: Cannot find name 'foo'",
        );
        expect(sigA1).toBe(sigA2);
        expect(sigA1).not.toBe(sigB);
        expect(sigA1.length).toBeLessThanOrEqual(256);
        expect(normalizeRootErrorSignature("x".repeat(400)).length).toBeLessThanOrEqual(256);

        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            {
              id: "task-1",
              text: "Implement auth handler",
              status: "in_progress",
              files: ["apps/server/src/auth.ts"],
              verifyCmd: "vp test run apps/server/src/auth.test.ts",
              acceptanceCriteria: "Auth handler passes tests",
              baseSha: "0123456789abcdef0123456789abcdef01234567",
            },
          ],
        }).pipe(Effect.provide(configLayer));

        const fail1 = yield* recordChecklistVerificationAttempt(scope, {
          id: "task-1",
          passed: false,
          rootErrorSignature:
            "2026-11-24T08:10:01Z apps/server/src/auth.ts:12:4 - error TS2322: Type mismatch (50ms)",
        }).pipe(Effect.provide(configLayer));
        expect(fail1.circuitBreakerTripped).toBe(false);
        expect(fail1.circuitBreakerJustTripped).toBe(false);
        expect(fail1.item.verificationRetryCount).toBe(1);
        expect(fail1.item.consecutiveSameRootErrorCount).toBe(1);
        expect(fail1.item.lessonDistillationStatus).toBeUndefined();

        const fail2 = yield* recordChecklistVerificationAttempt(scope, {
          id: "task-1",
          passed: false,
          rootErrorSignature: "apps/server/src/auth.ts:30:1 - error TS2304: Missing symbol",
        }).pipe(Effect.provide(configLayer));
        expect(fail2.circuitBreakerTripped).toBe(false);
        expect(fail2.item.verificationRetryCount).toBe(2);
        expect(fail2.item.consecutiveSameRootErrorCount).toBe(1);
        expect(fail2.item.lessonDistillationStatus).toBe("required");

        const passMid = yield* recordChecklistVerificationAttempt(scope, {
          id: "task-1",
          passed: true,
        }).pipe(Effect.provide(configLayer));
        expect(passMid.item.consecutiveSameRootErrorCount).toBe(0);
        expect(passMid.item.verificationRetryCount).toBe(2);
        expect(passMid.item.lessonDistillationStatus).toBe("required");

        const streak1 = yield* recordChecklistVerificationAttempt(scope, {
          id: "task-1",
          passed: false,
          rootErrorSignature:
            "2026-11-24T09:00:01Z apps/server/src/auth.ts:10:2 - error TS2322: Type mismatch (11ms) 0xdeadbeef",
        }).pipe(Effect.provide(configLayer));
        expect(streak1.circuitBreakerTripped).toBe(false);
        expect(streak1.item.consecutiveSameRootErrorCount).toBe(1);

        const streak2 = yield* recordChecklistVerificationAttempt(scope, {
          id: "task-1",
          passed: false,
          rootErrorSignature:
            "2026-11-24T09:01:02Z apps/server/src/auth.ts:22:9 - error TS2322: Type mismatch (22ms) 0xcafebabe",
        }).pipe(Effect.provide(configLayer));
        expect(streak2.circuitBreakerTripped).toBe(false);
        expect(streak2.item.consecutiveSameRootErrorCount).toBe(2);

        const streak3 = yield* recordChecklistVerificationAttempt(scope, {
          id: "task-1",
          passed: false,
          rootErrorSignature:
            "2026-11-24T09:02:03Z apps/server/src/auth.ts:55:1 - error TS2322: Type mismatch (33ms) 0xfeedface",
        }).pipe(Effect.provide(configLayer));
        expect(streak3.circuitBreakerTripped).toBe(true);
        expect(streak3.circuitBreakerJustTripped).toBe(true);
        expect(streak3.item.status).toBe("blocked");
        expect(streak3.item.circuitBreakerTripped).toBe(true);
        expect(streak3.item.consecutiveSameRootErrorCount).toBe(3);
        const summaryLines = (streak3.item.circuitBreakerSummary ?? "").split("\n");
        expect(summaryLines).toHaveLength(3);
        expect(summaryLines[0]).toContain("3");
        expect(summaryLines[0]).toContain("TS2322");
        expect(summaryLines[1]).toContain("apps/server/src/auth.ts");
        expect(summaryLines[1]).toContain("0123456789abcdef0123456789abcdef01234567");
        expect(summaryLines[2]?.toLowerCase()).toContain("planner");

        const blockedInProgress = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id: "task-1",
            status: "in_progress",
            text: "Implement auth handler",
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(blockedInProgress)).toBe(true);

        const blockedCompleted = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id: "task-1",
            status: "completed",
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(blockedCompleted)).toBe(true);

        const blockedClaim = yield* Effect.exit(
          claimChecklistItemForDelegation(scope, {
            id: "task-1",
            claimToken: "claim-1",
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(blockedClaim)).toBe(true);

        const revised = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "task-1",
          acceptanceCriteria: "Revised auth handler spec using branded UserId",
          status: "in_progress",
        }).pipe(Effect.provide(configLayer));
        const revisedItem = revised.items.find((item) => item.id === "task-1");
        expect(revisedItem?.circuitBreakerTripped).toBe(false);
        expect(revisedItem?.consecutiveSameRootErrorCount).toBe(0);
        expect(revisedItem?.circuitBreakerSummary).toBeUndefined();
        expect(revisedItem?.status).toBe("in_progress");
        expect(revisedItem?.verificationRetryCount).toBe(5);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "enforces retry lesson distillation gate on completion and guards settleTeamDelegatedTask against tripped or undistilled items",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-store-distill-" });
        const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));

        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            {
              id: "item-distill",
              text: "Needs distillation after >1 retries",
              status: "in_progress",
            },
            {
              id: "item-waive",
              text: "Waived non-constraint after >1 retries",
              status: "in_progress",
            },
            { id: "item-tripped", text: "Tripped breaker item", status: "in_progress" },
          ],
        }).pipe(Effect.provide(configLayer));

        const passingEvidence = [
          {
            kind: "test" as const,
            passed: true,
            summary: "Suite passed",
            recordedAt: "2026-11-24T08:30:00.000Z",
          },
        ];

        for (const id of ["item-distill", "item-waive"] as const) {
          yield* recordChecklistVerificationAttempt(scope, {
            id,
            passed: false,
            rootErrorSignature: "error 1",
          }).pipe(Effect.provide(configLayer));
          yield* recordChecklistVerificationAttempt(scope, {
            id,
            passed: false,
            rootErrorSignature: "error 2",
          }).pipe(Effect.provide(configLayer));
        }

        const blockedDistill = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id: "item-distill",
            status: "completed",
            enforceEvidenceGate: true,
            verificationEvidence: passingEvidence,
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(blockedDistill)).toBe(true);

        const blockedBlankWaiver = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id: "item-waive",
            status: "completed",
            enforceEvidenceGate: true,
            verificationEvidence: passingEvidence,
            lessonDistillationStatus: "waived_non_constraint",
            reason: "   ",
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(blockedBlankWaiver)).toBe(true);

        const waivedOk = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "item-waive",
          status: "completed",
          enforceEvidenceGate: true,
          verificationEvidence: passingEvidence,
          lessonDistillationStatus: "waived_non_constraint",
          reason: "Transient CI network timeout, not a repository constraint.",
        }).pipe(Effect.provide(configLayer));
        expect(waivedOk.items.find((item) => item.id === "item-waive")?.status).toBe("completed");

        const taskDistillId = NodeId.make("node:delegated-distill");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: taskDistillId,
          childThreadId: ownerA,
          checklistItemId: "item-distill",
          ownerRole: "coder",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        const foundByChild = yield* findTeamDelegatedTaskContextByChildThread(scope, ownerA).pipe(
          Effect.provide(configLayer),
        );
        expect(foundByChild?.taskId).toBe(taskDistillId);

        yield* settleTeamDelegatedTask(scope, {
          taskId: taskDistillId,
          terminalRunId: RunId.make("run:distill-1"),
          terminalStatus: "completed",
        }).pipe(Effect.provide(configLayer));
        const afterUnsettledDistill = yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        );
        expect(
          afterUnsettledDistill.items.find((item) => item.id === "item-distill")?.status,
        ).not.toBe("completed");

        const distilledDone = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "item-distill",
          status: "completed",
          enforceEvidenceGate: true,
          verificationEvidence: passingEvidence,
          lessonDistillationStatus: "distilled",
          distilledLessonId: "les-9a8b7c6d",
        }).pipe(Effect.provide(configLayer));
        const doneDistillItem = distilledDone.items.find((item) => item.id === "item-distill");
        expect(doneDistillItem?.status).toBe("completed");
        expect(doneDistillItem?.distilledLessonId).toBe("les-9a8b7c6d");
        expect(doneDistillItem?.lessonDistillationStatus).toBe("distilled");

        for (let i = 0; i < 3; i += 1) {
          yield* recordChecklistVerificationAttempt(scope, {
            id: "item-tripped",
            passed: false,
            rootErrorSignature: "same fatal root error",
          }).pipe(Effect.provide(configLayer));
        }
        const taskTrippedId = NodeId.make("node:delegated-tripped");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: taskTrippedId,
          childThreadId: ownerB,
          checklistItemId: "item-tripped",
          ownerRole: "coder",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: taskTrippedId,
          terminalRunId: RunId.make("run:tripped-1"),
          terminalStatus: "completed",
        }).pipe(Effect.provide(configLayer));
        const afterTrippedSettle = yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        );
        const trippedItem = afterTrippedSettle.items.find((item) => item.id === "item-tripped");
        expect(trippedItem?.status).toBe("blocked");
        expect(trippedItem?.circuitBreakerTripped).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects reasonless waived_non_constraint, prevents settleTeamDelegatedTask bypass, and supports two-step waiver completion",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-waiver-gate-" });
        const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
        const teamThreadId = ThreadId.make("thread:team-waiver-gate");
        const workerA = ThreadId.make("thread:worker-waiver-a");
        const workerB = ThreadId.make("thread:worker-waiver-b");
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));

        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            { id: "item-bypass", text: "Attempt reasonless waiver bypass", status: "in_progress" },
            { id: "item-two-step", text: "Legitimate two-step waiver", status: "in_progress" },
          ],
        }).pipe(Effect.provide(configLayer));

        for (const id of ["item-bypass", "item-two-step"] as const) {
          yield* recordChecklistVerificationAttempt(scope, {
            id,
            passed: false,
            rootErrorSignature: "transient error 1",
          }).pipe(Effect.provide(configLayer));
          yield* recordChecklistVerificationAttempt(scope, {
            id,
            passed: false,
            rootErrorSignature: "transient error 2",
          }).pipe(Effect.provide(configLayer));
        }

        // (a) Reject setting lessonDistillationStatus='waived_non_constraint' without a non-empty reason
        const reasonlessWaive = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id: "item-bypass",
            lessonDistillationStatus: "waived_non_constraint",
          }).pipe(Effect.provide(configLayer)),
        );
        expect(Exit.isFailure(reasonlessWaive)).toBe(true);
        if (Exit.isFailure(reasonlessWaive)) {
          const failure = Cause.squash(reasonlessWaive.cause) as { readonly code?: string };
          expect(failure.code).toBe("invalid_request");
        }

        // Even if legacy/corrupt sidecar meta on disk has waived_non_constraint without waiverReason,
        // settleTeamDelegatedTask must refuse to mark it completed.
        const metaPath = path.join(scope.dir, "checklist-meta.json");
        const metaJson = JSON.parse(yield* fs.readFileString(metaPath)) as {
          version: number;
          items: Record<string, Record<string, unknown>>;
        };
        metaJson.items["item-bypass"] = {
          ...metaJson.items["item-bypass"],
          lessonDistillationStatus: "waived_non_constraint",
        };
        delete metaJson.items["item-bypass"]!["lessonDistillationWaiverReason"];
        yield* fs.writeFileString(metaPath, `${JSON.stringify(metaJson, null, 2)}\n`);

        const taskBypassId = NodeId.make("node:delegated-waiver-bypass");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: taskBypassId,
          childThreadId: workerA,
          checklistItemId: "item-bypass",
          ownerRole: "coder",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: taskBypassId,
          terminalRunId: RunId.make("run:waiver-bypass-1"),
          terminalStatus: "completed",
        }).pipe(Effect.provide(configLayer));
        const afterBypassSettle = yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer));
        expect(afterBypassSettle.items.find((item) => item.id === "item-bypass")?.status).not.toBe(
          "completed",
        );

        // (b) Legitimate two-step waiver: Step 1 waives with non-empty reason; Step 2 completes without repeating reason
        const waivedStep1 = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "item-two-step",
          lessonDistillationStatus: "waived_non_constraint",
          reason: "Ephemeral CI registry timeout unrelated to repository constraints.",
        }).pipe(Effect.provide(configLayer));
        expect(
          waivedStep1.items.find((item) => item.id === "item-two-step")?.lessonDistillationStatus,
        ).toBe("waived_non_constraint");

        const passingEvidence = [
          {
            kind: "test" as const,
            passed: true,
            summary: "Suite passed after retry",
            recordedAt: "2026-11-24T09:00:00.000Z",
          },
        ];
        const completedStep2 = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "item-two-step",
          status: "completed",
          enforceEvidenceGate: true,
          verificationEvidence: passingEvidence,
        }).pipe(Effect.provide(configLayer));
        expect(completedStep2.items.find((item) => item.id === "item-two-step")?.status).toBe(
          "completed",
        );

        // And settleTeamDelegatedTask keeps coder in_progress until passing independent_review settles it completed
        yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "item-two-step",
          status: "in_progress",
        }).pipe(Effect.provide(configLayer));
        const taskValidWaiverId = NodeId.make("node:delegated-valid-waiver");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: taskValidWaiverId,
          childThreadId: workerB,
          checklistItemId: "item-two-step",
          ownerRole: "coder",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: taskValidWaiverId,
          terminalRunId: RunId.make("run:waiver-valid-1"),
          terminalStatus: "completed",
        }).pipe(Effect.provide(configLayer));
        const afterCoderSettle = yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer));
        expect(afterCoderSettle.items.find((item) => item.id === "item-two-step")?.status).toBe(
          "in_progress",
        );

        const taskValidWaiverReviewId = NodeId.make("node:delegated-valid-waiver-review");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: taskValidWaiverReviewId,
          childThreadId: ownerA,
          checklistItemId: "item-two-step",
          ownerRole: "reviewer",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: taskValidWaiverReviewId,
          terminalRunId: RunId.make("run:waiver-valid-review-1"),
          terminalStatus: "completed",
          verbatimSummary: "PASS\nTwo-step waiver verified.",
          receiptFinalized: true,
        }).pipe(Effect.provide(configLayer));
        const afterValidSettle = yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer));
        expect(afterValidSettle.items.find((item) => item.id === "item-two-step")?.status).toBe(
          "completed",
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "scores absolute-path file references accurately and memoizes repeated file hashes per scratchpad read",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-pad-hash-cache-" });
        const repoDir = path.join(tempDir, "repo");
        const stateDir = path.join(tempDir, "state");
        yield* fs.makeDirectory(path.join(repoDir, "src"), { recursive: true });
        yield* fs.makeDirectory(stateDir, { recursive: true });

        const targetFileAbs = path.join(repoDir, "src", "auth.ts");
        const otherFileAbs = path.join(repoDir, "src", "unrelated.ts");
        yield* fs.writeFileString(targetFileAbs, "export const verifyToken = () => true;\n");
        yield* fs.writeFileString(otherFileAbs, "export const other = () => false;\n");

        const configLayer = ServerConfig.ServerConfig.layerTest(repoDir, stateDir);
        const scope = yield* teamScratchpadScope(ThreadId.make("thread:team-hash-cache")).pipe(
          Effect.provide(configLayer),
        );

        yield* mutateTeamScratchpad(scope, {
          action: "append",
          heading: "Other Finding",
          note: "Observation about general utilities.",
          kind: "verified_fact",
          root: repoDir,
          files: [otherFileAbs],
        }).pipe(Effect.provide(configLayer));

        yield* mutateTeamScratchpad(scope, {
          action: "append",
          heading: "Auth Finding",
          note: "Observation tied to absolute target file.",
          kind: "note",
          root: repoDir,
          files: [targetFileAbs],
        }).pipe(Effect.provide(configLayer));

        yield* mutateTeamScratchpad(scope, {
          action: "append",
          heading: "Second Auth Note",
          note: "Follow-up note referencing the exact same file.",
          kind: "note",
          root: repoDir,
          files: ["src/auth.ts"],
        }).pipe(Effect.provide(configLayer));

        let targetReadCalls = 0;
        const countingFs = FileSystem.makeNoop({
          ...fs,
          readFile: (filePath) => {
            if (path.resolve(filePath) === path.resolve(targetFileAbs)) {
              targetReadCalls += 1;
            }
            return fs.readFile(filePath);
          },
        });
        const countingLayer = Layer.mergeAll(
          configLayer,
          Layer.succeed(FileSystem.FileSystem, countingFs),
        );

        const relevant = yield* queryScratchpadRelevant(scope, {
          root: repoDir,
          files: [targetFileAbs],
        }).pipe(Effect.provide(countingLayer));

        expect(relevant.entries[0]?.heading).toBe("Second Auth Note");
        expect(relevant.entries.some((entry) => entry.heading === "Auth Finding")).toBe(true);
        expect(relevant.entries[0]?.score).toBeGreaterThan(
          relevant.entries.find((entry) => entry.heading === "Other Finding")!.score,
        );
        // Two indexed entries reference targetFileAbs, yet disk read/hash runs only once per query.
        expect(targetReadCalls).toBe(1);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "gates implementation and review checklist settlement on independent_review, verdict, and persisted receipt, and preserves reviewDiffFingerprint",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-pad-review-gate-" });
        const repoDir = path.join(tempDir, "repo");
        const stateDir = path.join(tempDir, "state");
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* fs.makeDirectory(stateDir, { recursive: true });

        const configLayer = ServerConfig.ServerConfig.layerTest(repoDir, stateDir);
        const scope = yield* teamScratchpadScope(ThreadId.make("thread:team-review-gate")).pipe(
          Effect.provide(configLayer),
        );

        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            {
              id: "item-gate-1",
              text: "Implement and pass review",
              status: "pending",
              owner: "coder",
            },
            { id: "item-gate-done", text: "Already completed item", status: "completed" },
          ],
        }).pipe(Effect.provide(configLayer));

        const coderTaskId = NodeId.make("node:gate-coder-1");
        yield* claimChecklistItemForDelegation(scope, {
          id: "item-gate-1",
          claimToken: "claim-coder-1",
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: coderTaskId,
          childThreadId: ownerA,
          claimToken: "claim-coder-1",
          checklistItemId: "item-gate-1",
          ownerRole: "coder",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamCompletionReceipt(
          scope,
          decodeCompletionReceiptSummary({
            id: `rcpt_${coderTaskId}`,
            taskId: coderTaskId,
            childThreadId: ownerA,
            checklistItemId: "item-gate-1",
            ownerRole: "coder",
            baseSha: null,
            headSha: null,
            root: repoDir,
            files: ["src/a.ts"],
            additions: 1,
            deletions: 0,
            status: "passed",
            checks: [{ source: "test", exitCode: 0, errorCount: 0, warningCount: 0 }],
            completedAt: "2026-11-25T00:00:00.000Z",
          }),
        ).pipe(Effect.provide(configLayer));

        yield* settleTeamDelegatedTask(scope, {
          taskId: coderTaskId,
          terminalRunId: RunId.make("run:gate-coder-1"),
          terminalStatus: "completed",
          verbatimSummary: "Implemented feature and ran unit tests.",
        }).pipe(Effect.provide(configLayer));

        const afterCoder = (yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        )).items.find((item) => item.id === "item-gate-1");
        expect(afterCoder?.status).toBe("in_progress");
        expect(afterCoder?.claim).toBeUndefined();
        expect(
          afterCoder?.verificationEvidence?.some(
            (e) => e.kind === "completion_receipt" && e.passed === true,
          ),
        ).toBe(true);

        const reviewFailTaskId = NodeId.make("node:gate-rev-fail");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: reviewFailTaskId,
          childThreadId: ownerB,
          checklistItemId: "item-gate-1",
          ownerRole: "reviewer",
          baseSha: null,
          reviewDiffFingerprint: "fp-sha-1",
        } as Parameters<typeof recordTeamDelegatedTaskContext>[1]).pipe(
          Effect.provide(configLayer),
        );

        const loadedContext = yield* readTeamDelegatedTaskContext(scope, reviewFailTaskId).pipe(
          Effect.provide(configLayer),
        );
        expect(
          (loadedContext as { readonly reviewDiffFingerprint?: string })?.reviewDiffFingerprint,
        ).toBe("fp-sha-1");

        yield* settleTeamDelegatedTask(scope, {
          taskId: reviewFailTaskId,
          terminalRunId: RunId.make("run:gate-rev-fail"),
          terminalStatus: "completed",
          verbatimSummary: "### **Verdict:** FAIL\n- Missing null check.",
        }).pipe(Effect.provide(configLayer));

        const afterFailReview = (yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        )).items.find((item) => item.id === "item-gate-1");
        expect(afterFailReview?.status).toBe("in_progress");

        const reviewBadReceiptTaskId = NodeId.make("node:gate-rev-bad-rcpt");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: reviewBadReceiptTaskId,
          childThreadId: ownerB,
          checklistItemId: "item-gate-1",
          ownerRole: "reviewer",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamCompletionReceipt(
          scope,
          decodeCompletionReceiptSummary({
            id: `rcpt_${reviewBadReceiptTaskId}`,
            taskId: reviewBadReceiptTaskId,
            childThreadId: ownerB,
            checklistItemId: "item-gate-1",
            ownerRole: "reviewer",
            baseSha: null,
            headSha: null,
            root: repoDir,
            files: [],
            additions: 0,
            deletions: 0,
            status: "failed",
            checks: [{ source: "test", exitCode: 1, errorCount: 1, warningCount: 0 }],
            completedAt: "2026-11-25T00:01:00.000Z",
          }),
        ).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: reviewBadReceiptTaskId,
          terminalRunId: RunId.make("run:gate-rev-bad-rcpt"),
          terminalStatus: "completed",
          verbatimSummary: "PASS\nAll checks ran.",
        }).pipe(Effect.provide(configLayer));
        expect(
          (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
            (item) => item.id === "item-gate-1",
          )?.status,
        ).toBe("in_progress");

        const reviewOnDoneId = NodeId.make("node:gate-rev-done");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: reviewOnDoneId,
          childThreadId: ownerB,
          checklistItemId: "item-gate-done",
          ownerRole: "reviewer",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: reviewOnDoneId,
          terminalRunId: RunId.make("run:gate-rev-done"),
          terminalStatus: "completed",
          verbatimSummary: "FAIL\nRegression spotted.",
        }).pipe(Effect.provide(configLayer));
        expect(
          (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
            (item) => item.id === "item-gate-done",
          )?.status,
        ).toBe("completed");

        const reviewPassTaskId = NodeId.make("node:gate-rev-pass");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: reviewPassTaskId,
          childThreadId: ownerB,
          checklistItemId: "item-gate-1",
          ownerRole: "reviewer",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamCompletionReceipt(
          scope,
          decodeCompletionReceiptSummary({
            id: `rcpt_${reviewPassTaskId}`,
            taskId: reviewPassTaskId,
            childThreadId: ownerB,
            checklistItemId: "item-gate-1",
            ownerRole: "reviewer",
            baseSha: null,
            headSha: null,
            root: repoDir,
            files: [],
            additions: 0,
            deletions: 0,
            status: "passed",
            checks: [{ source: "verify_cmd", exitCode: 0, errorCount: 0, warningCount: 0 }],
            completedAt: "2026-11-25T00:02:00.000Z",
          }),
        ).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: reviewPassTaskId,
          terminalRunId: RunId.make("run:gate-rev-pass"),
          terminalStatus: "completed",
          verbatimSummary: "**PASS**\n\nEverything matches the spec.",
        }).pipe(Effect.provide(configLayer));

        const afterPass = (yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        )).items.find((item) => item.id === "item-gate-1");
        expect(afterPass?.status).toBe("completed");
        expect(afterPass?.claim).toBeUndefined();
        expect(
          afterPass?.verificationEvidence?.some(
            (e) => e.kind === "independent_review" && e.passed === true,
          ),
        ).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "defers review/coder settlement gating until verbatimSummary and finalized receipt are present",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-pad-settle-race-" });
        const repoDir = path.join(tempDir, "repo");
        const stateDir = path.join(tempDir, "state");
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* fs.makeDirectory(stateDir, { recursive: true });

        const configLayer = ServerConfig.ServerConfig.layerTest(repoDir, stateDir);
        const scope = yield* teamScratchpadScope(ThreadId.make("thread:team-settle-race")).pipe(
          Effect.provide(configLayer),
        );

        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            { id: "item-rev-empty", text: "Review missing summary", status: "in_progress" },
            {
              id: "item-rev-bad-race",
              text: "Review PASS vs failed receipt race",
              status: "in_progress",
            },
            {
              id: "item-rev-ok-race",
              text: "Review PASS vs passed receipt race",
              status: "in_progress",
            },
            { id: "item-coder-race", text: "Coder receipt attachment race", status: "pending" },
          ],
        }).pipe(Effect.provide(configLayer));

        // 5a. Completed review with missing verbatimSummary must NOT stamp checklistSettledKey.
        const revEmptyTaskId = NodeId.make("node:race-rev-empty");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: revEmptyTaskId,
          childThreadId: ownerB,
          checklistItemId: "item-rev-empty",
          ownerRole: "reviewer",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: revEmptyTaskId,
          terminalRunId: RunId.make("run:race-rev-empty"),
          terminalStatus: "completed",
          receiptFinalized: true,
        }).pipe(Effect.provide(configLayer));
        const emptyCtx = yield* readTeamDelegatedTaskContext(scope, revEmptyTaskId).pipe(
          Effect.provide(configLayer),
        );
        expect(emptyCtx?.checklistSettledKey).toBeUndefined();
        expect(
          (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
            (i) => i.id === "item-rev-empty",
          )?.status,
        ).toBe("in_progress");

        // Subsequent settlement with derived PASS summary completes the item.
        yield* settleTeamDelegatedTask(scope, {
          taskId: revEmptyTaskId,
          terminalRunId: RunId.make("run:race-rev-empty"),
          terminalStatus: "completed",
          verbatimSummary: "PASS\nVerified.",
          receiptFinalized: true,
        }).pipe(Effect.provide(configLayer));
        expect(
          (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
            (i) => i.id === "item-rev-empty",
          )?.status,
        ).toBe("completed");

        // 5b. Review PASS arriving before failed receipt is finalized must NOT prematurely complete.
        const revBadRaceId = NodeId.make("node:race-rev-bad");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: revBadRaceId,
          childThreadId: ownerB,
          checklistItemId: "item-rev-bad-race",
          ownerRole: "reviewer",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: revBadRaceId,
          terminalRunId: RunId.make("run:race-rev-bad"),
          terminalStatus: "completed",
          verbatimSummary: "PASS\nAll checks ok.",
        }).pipe(Effect.provide(configLayer));
        expect(
          (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
            (i) => i.id === "item-rev-bad-race",
          )?.status,
        ).toBe("in_progress");

        yield* recordTeamCompletionReceipt(
          scope,
          decodeCompletionReceiptSummary({
            id: `rcpt_${revBadRaceId}`,
            taskId: revBadRaceId,
            childThreadId: ownerB,
            checklistItemId: "item-rev-bad-race",
            ownerRole: "reviewer",
            baseSha: null,
            headSha: null,
            root: repoDir,
            files: [],
            additions: 0,
            deletions: 0,
            status: "failed",
            checks: [{ source: "test", exitCode: 1, errorCount: 1, warningCount: 0 }],
            completedAt: "2026-11-25T00:05:00.000Z",
          }),
        ).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: revBadRaceId,
          terminalRunId: RunId.make("run:race-rev-bad"),
          terminalStatus: "completed",
          verbatimSummary: "PASS\nAll checks ok.",
          receiptFinalized: true,
        }).pipe(Effect.provide(configLayer));
        expect(
          (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
            (i) => i.id === "item-rev-bad-race",
          )?.status,
        ).toBe("in_progress");

        // 5c. Review PASS deferred until passed receipt is finalized, then settles to completed.
        const revOkRaceId = NodeId.make("node:race-rev-ok");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: revOkRaceId,
          childThreadId: ownerB,
          checklistItemId: "item-rev-ok-race",
          ownerRole: "reviewer",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: revOkRaceId,
          terminalRunId: RunId.make("run:race-rev-ok"),
          terminalStatus: "completed",
          verbatimSummary: "PASS\nLooks clean.",
        }).pipe(Effect.provide(configLayer));
        expect(
          (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
            (i) => i.id === "item-rev-ok-race",
          )?.status,
        ).toBe("in_progress");

        yield* recordTeamCompletionReceipt(
          scope,
          decodeCompletionReceiptSummary({
            id: `rcpt_${revOkRaceId}`,
            taskId: revOkRaceId,
            childThreadId: ownerB,
            checklistItemId: "item-rev-ok-race",
            ownerRole: "reviewer",
            baseSha: null,
            headSha: null,
            root: repoDir,
            files: [],
            additions: 0,
            deletions: 0,
            status: "passed",
            checks: [{ source: "test", exitCode: 0, errorCount: 0, warningCount: 0 }],
            completedAt: "2026-11-25T00:06:00.000Z",
          }),
        ).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: revOkRaceId,
          terminalRunId: RunId.make("run:race-rev-ok"),
          terminalStatus: "completed",
          verbatimSummary: "PASS\nLooks clean.",
          receiptFinalized: true,
        }).pipe(Effect.provide(configLayer));
        const revOkItem = (yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        )).items.find((i) => i.id === "item-rev-ok-race");
        expect(revOkItem?.status).toBe("completed");
        expect(
          revOkItem?.verificationEvidence?.some(
            (e) =>
              e.kind === "independent_review" &&
              e.passed === true &&
              e.receiptId === `rcpt_${revOkRaceId}`,
          ),
        ).toBe(true);

        // 5d. Coder settling before receipt exists clears claim and attaches receipt evidence on re-settlement.
        const coderRaceId = NodeId.make("node:race-coder");
        yield* claimChecklistItemForDelegation(scope, {
          id: "item-coder-race",
          claimToken: "claim-race-coder",
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: coderRaceId,
          childThreadId: ownerA,
          claimToken: "claim-race-coder",
          checklistItemId: "item-coder-race",
          ownerRole: "coder",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: coderRaceId,
          terminalRunId: RunId.make("run:race-coder"),
          terminalStatus: "completed",
          verbatimSummary: "Implemented item.",
        }).pipe(Effect.provide(configLayer));
        const afterEarlyCoder = (yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        )).items.find((i) => i.id === "item-coder-race");
        expect(afterEarlyCoder?.status).toBe("in_progress");
        expect(afterEarlyCoder?.claim).toBeUndefined();
        const coderCtxBeforeReceipt = yield* readTeamDelegatedTaskContext(scope, coderRaceId).pipe(
          Effect.provide(configLayer),
        );
        expect(coderCtxBeforeReceipt?.checklistSettledKey).toBe(
          `${coderRaceId}:run:race-coder:completed:pending_receipt`,
        );

        yield* recordTeamCompletionReceipt(
          scope,
          decodeCompletionReceiptSummary({
            id: `rcpt_${coderRaceId}`,
            taskId: coderRaceId,
            childThreadId: ownerA,
            checklistItemId: "item-coder-race",
            ownerRole: "coder",
            baseSha: null,
            headSha: null,
            root: repoDir,
            files: ["src/b.ts"],
            additions: 2,
            deletions: 0,
            status: "passed",
            checks: [{ source: "test", exitCode: 0, errorCount: 0, warningCount: 0 }],
            completedAt: "2026-11-25T00:07:00.000Z",
          }),
        ).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: coderRaceId,
          terminalRunId: RunId.make("run:race-coder"),
          terminalStatus: "completed",
          verbatimSummary: "Implemented item.",
          receiptFinalized: true,
        }).pipe(Effect.provide(configLayer));
        const afterReceiptCoder = (yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        )).items.find((i) => i.id === "item-coder-race");
        expect(afterReceiptCoder?.status).toBe("in_progress");
        expect(
          afterReceiptCoder?.verificationEvidence?.some(
            (e) => e.kind === "completion_receipt" && e.receiptId === `rcpt_${coderRaceId}`,
          ),
        ).toBe(true);
        const coderCtxAfterReceipt = yield* readTeamDelegatedTaskContext(scope, coderRaceId).pipe(
          Effect.provide(configLayer),
        );
        expect(coderCtxAfterReceipt?.checklistSettledKey).toBe(
          `${coderRaceId}:run:race-coder:completed`,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps specialist implementation roles in_progress until passing independent_review",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-pad-specialists-" });
        const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
        const scope = yield* teamScratchpadScope(ThreadId.make("thread:team-specialists")).pipe(
          Effect.provide(configLayer),
        );

        const specialistRoles = [
          "debugger",
          "test-engineer",
          "performance-specialist",
          "integration-specialist",
        ] as const;

        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: specialistRoles.map((role) => ({
            id: `item-${role}`,
            text: `Specialist task for ${role}`,
            status: "pending",
          })),
        }).pipe(Effect.provide(configLayer));

        for (const role of specialistRoles) {
          const itemId = `item-${role}`;
          const claimToken = `claim-${role}`;
          const taskId = NodeId.make(`node:spec-${role}`);
          yield* claimChecklistItemForDelegation(scope, {
            id: itemId,
            claimToken,
          }).pipe(Effect.provide(configLayer));
          yield* recordTeamDelegatedTaskContext(scope, {
            taskId,
            childThreadId: ownerA,
            claimToken,
            checklistItemId: itemId,
            ownerRole: role,
            baseSha: null,
          }).pipe(Effect.provide(configLayer));
          yield* settleTeamDelegatedTask(scope, {
            taskId,
            terminalRunId: RunId.make(`run:spec-${role}`),
            terminalStatus: "completed",
            verbatimSummary: `Completed ${role} work.`,
            receiptFinalized: true,
          }).pipe(Effect.provide(configLayer));
        }

        const items = (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items;
        for (const role of specialistRoles) {
          const item = items.find((candidate) => candidate.id === `item-${role}`);
          expect(item?.status).toBe("in_progress");
          expect(item?.claim).toBeUndefined();
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "does not auto-complete a reopened checklist item on Coder settlement using a stale historical independent_review",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-pad-reopen-" });
        const repoDir = path.join(tempDir, "repo");
        const stateDir = path.join(tempDir, "state");
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* fs.makeDirectory(stateDir, { recursive: true });

        const configLayer = ServerConfig.ServerConfig.layerTest(repoDir, stateDir);
        const scope = yield* teamScratchpadScope(ThreadId.make("thread:team-reopen")).pipe(
          Effect.provide(configLayer),
        );

        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            { id: "item-reopen", text: "Reopenable task", status: "pending", owner: "coder" },
          ],
        }).pipe(Effect.provide(configLayer));

        const coder1Id = NodeId.make("node:reopen-coder-1");
        yield* claimChecklistItemForDelegation(scope, {
          id: "item-reopen",
          claimToken: "claim-reopen-coder-1",
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: coder1Id,
          childThreadId: ownerA,
          claimToken: "claim-reopen-coder-1",
          checklistItemId: "item-reopen",
          ownerRole: "coder",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: coder1Id,
          terminalRunId: RunId.make("run:reopen-coder-1"),
          terminalStatus: "completed",
          verbatimSummary: "Initial implementation.",
          receiptFinalized: true,
        }).pipe(Effect.provide(configLayer));

        const rev1Id = NodeId.make("node:reopen-rev-1");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: rev1Id,
          childThreadId: ownerB,
          checklistItemId: "item-reopen",
          ownerRole: "reviewer",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamCompletionReceipt(
          scope,
          decodeCompletionReceiptSummary({
            id: `rcpt_${rev1Id}`,
            taskId: rev1Id,
            childThreadId: ownerB,
            checklistItemId: "item-reopen",
            ownerRole: "reviewer",
            baseSha: null,
            headSha: null,
            root: repoDir,
            files: [],
            additions: 0,
            deletions: 0,
            status: "passed",
            checks: [{ source: "test", exitCode: 0, errorCount: 0, warningCount: 0 }],
            completedAt: "2026-11-25T00:10:00.000Z",
          }),
        ).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: rev1Id,
          terminalRunId: RunId.make("run:reopen-rev-1"),
          terminalStatus: "completed",
          verbatimSummary: "PASS\nApproved.",
          receiptFinalized: true,
        }).pipe(Effect.provide(configLayer));
        expect(
          (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
            (item) => item.id === "item-reopen",
          )?.status,
        ).toBe("completed");

        // Reopen the completed item for follow-up work.
        yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "item-reopen",
          status: "pending",
        }).pipe(Effect.provide(configLayer));

        const coder2Id = NodeId.make("node:reopen-coder-2");
        yield* claimChecklistItemForDelegation(scope, {
          id: "item-reopen",
          claimToken: "claim-reopen-coder-2",
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: coder2Id,
          childThreadId: ownerA,
          claimToken: "claim-reopen-coder-2",
          checklistItemId: "item-reopen",
          ownerRole: "coder",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamCompletionReceipt(
          scope,
          decodeCompletionReceiptSummary({
            id: `rcpt_${coder2Id}`,
            taskId: coder2Id,
            childThreadId: ownerA,
            checklistItemId: "item-reopen",
            ownerRole: "coder",
            baseSha: null,
            headSha: null,
            root: repoDir,
            files: ["src/followup.ts"],
            additions: 3,
            deletions: 1,
            status: "passed",
            checks: [{ source: "test", exitCode: 0, errorCount: 0, warningCount: 0 }],
            completedAt: "2026-11-25T00:11:00.000Z",
          }),
        ).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: coder2Id,
          terminalRunId: RunId.make("run:reopen-coder-2"),
          terminalStatus: "completed",
          verbatimSummary: "Follow-up implementation.",
          receiptFinalized: true,
        }).pipe(Effect.provide(configLayer));

        const afterCoder2 = (yield* readTeamChecklist(scope).pipe(
          Effect.provide(configLayer),
        )).items.find((item) => item.id === "item-reopen");
        expect(afterCoder2?.status).toBe("in_progress");
        expect(afterCoder2?.claim).toBeUndefined();
        expect(
          afterCoder2?.verificationEvidence?.some(
            (e) => e.kind === "completion_receipt" && e.receiptId === `rcpt_${coder2Id}`,
          ),
        ).toBe(true);

        const rev2Id = NodeId.make("node:reopen-rev-2");
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: rev2Id,
          childThreadId: ownerB,
          checklistItemId: "item-reopen",
          ownerRole: "reviewer",
          baseSha: null,
        }).pipe(Effect.provide(configLayer));
        yield* recordTeamCompletionReceipt(
          scope,
          decodeCompletionReceiptSummary({
            id: `rcpt_${rev2Id}`,
            taskId: rev2Id,
            childThreadId: ownerB,
            checklistItemId: "item-reopen",
            ownerRole: "reviewer",
            baseSha: null,
            headSha: null,
            root: repoDir,
            files: [],
            additions: 0,
            deletions: 0,
            status: "passed",
            checks: [{ source: "test", exitCode: 0, errorCount: 0, warningCount: 0 }],
            completedAt: "2026-11-25T00:12:00.000Z",
          }),
        ).pipe(Effect.provide(configLayer));
        yield* settleTeamDelegatedTask(scope, {
          taskId: rev2Id,
          terminalRunId: RunId.make("run:reopen-rev-2"),
          terminalStatus: "completed",
          verbatimSummary: "PASS\nRe-verified.",
          receiptFinalized: true,
        }).pipe(Effect.provide(configLayer));
        expect(
          (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
            (item) => item.id === "item-reopen",
          )?.status,
        ).toBe("completed");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
