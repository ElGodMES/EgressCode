import { approveChecklistCap } from "./testUtils/checklistCap.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AdaptiveExecutionDecision,
  type ChecklistCapRequest,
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
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Spy on bigint lstat and substitute raw open handles to exercise path and file identity validation.
import * as NodeFSP from "node:fs/promises";
import { vi } from "vite-plus/test";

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
  requestChecklistCapExtension,
  confirmChecklistCapContinuation,
  decideChecklistCapExtension,
  claimChecklistItemForDelegation,
  findOverlappingTeamReservations,
  findTeamDelegatedTaskContextByChildThread,
  listTeamCompletionReceiptRecords,
  listTeamCompletionReceipts,
  listTeamReservations,
  mutateTeamChecklist,
  mutateTeamScratchpad,
  normalizeRootErrorSignature,
  queryScratchpadRelevant,
  readFullTeamScratchpad,
  readTeamChecklist,
  readTeamCompletionReceiptPatch,
  readTeamDelegatedTaskBudgetHistory,
  readTeamDelegatedTaskContext,
  readTeamScratchpad,
  readTeamScratchpadNotes,
  reassignChecklistItem,
  recordAdaptiveStateToScratchpadStore,
  cancelCheckoutEvidence,
  checkoutPolicy,
  recordCheckoutEvidence,
  startCheckoutEvidence,
  TeamScratchpadMutationQueue,
  recordChecklistVerificationAttempt,
  recordTeamCompletionReceipt,
  recordTeamDelegatedTaskContext,
  releaseTeamReservation,
  removeUncommittedTeamDelegatedTaskIntent,
  requiresWorktreeReceiptPatch,
  reserveTeamFiles,
  resolveTeamThreadIdFromLookup,
  sealTeamWorktreeReceipt,
  settleTeamDelegatedTask,
  teamScratchpadScope,
  verifyTeamCompletionReceiptPatch,
  withTeamDelegatedTaskRegistration,
} from "./teamScratchpadStore.ts";

import { captureCheckoutRevision } from "./review/checkoutRevision.ts";
import { GitVcsDriver, layer as gitLayer } from "./vcs/GitVcsDriver.ts";

vi.mock("node:fs/promises", { spy: true });

it.effect("adopts only owner-authorized historical source evidence in place", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* Effect.promise(() => import("./teamScratchpadStore.ts"));
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const scope = yield* teamScratchpadScope(teamThreadId).pipe(
        Effect.provide(ServerConfig.ServerConfig.layerTest(root, root)),
      );
      const baseSha = "a".repeat(40);
      const { id } = (yield* mutateTeamChecklist(scope, {
        action: "add",
        items: [
          { text: "Historical item", root, baseSha, files: ["README.md"], verifyCmd: "check" },
        ],
      })).items[0]!;
      const prior = yield* readTeamChecklist(scope, { candidateItemId: id });
      const source = (yield* store.readChecklistSourceDirectory(root))!;
      const evidence = {
        source: { itemRoot: root, ...source },
        baseCommit: baseSha,
        command: "check",
        files: ["README.md"],
        acceptanceCriteria: "",
        evidenceDigest: "a".repeat(64),
        evidenceReference: "archived operator-verified authorization",
      };
      expect(prior.candidateSource).toBeUndefined();
      const verified = () => Effect.succeed(true);
      expect(
        yield* Effect.flip(
          store.adoptHistoricalChecklistCandidateSource(scope, id, ownerA, evidence, verified),
        ),
      ).toBeDefined();
      expect(
        yield* Effect.flip(
          store.adoptHistoricalChecklistCandidateSource(scope, id, teamThreadId, evidence, () =>
            Effect.succeed(false),
          ),
        ),
      ).toBeDefined();
      expect(
        yield* Effect.flip(
          store.adoptHistoricalChecklistCandidateSource(
            scope,
            id,
            teamThreadId,
            { ...evidence, files: ["other.md"] },
            verified,
          ),
        ),
      ).toBeDefined();
      yield* store.adoptHistoricalChecklistCandidateSource(
        scope,
        id,
        teamThreadId,
        evidence,
        verified,
      );
      yield* store.adoptHistoricalChecklistCandidateSource(
        scope,
        id,
        teamThreadId,
        evidence,
        verified,
      );
      const adopted = yield* readTeamChecklist(scope, { candidateItemId: id, strict: true });
      expect(adopted.items).toEqual(prior.items);
      expect(adopted.candidateSource).toEqual(evidence.source);
      expect(adopted.candidateSourceAdoption).toMatchObject({
        actorThreadId: teamThreadId,
        evidenceDigest: evidence.evidenceDigest,
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const decodeCompletionReceiptSummary = Schema.decodeSync(CompletionReceiptSummary);

const environmentId = EnvironmentId.make("environment:team-store");
const teamThreadId = ThreadId.make("thread:team-root");
const ownerA = ThreadId.make("thread:coder-a");
const ownerB = ThreadId.make("thread:coder-b");
const projectId = ProjectId.make("project:team-store");

it.effect("strict checklist reads accept delegated completion receipt ids", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [{ id: "W0-PLAN", text: "Plan the wave" }],
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const metaPath = path.join(scope.dir, "checklist-meta.json");
      const delegatedReceiptId =
        "rcpt_node:delegated-task:command%3Amcp%3Aaaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa%3Adelegate-task%3Abbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      expect(delegatedReceiptId.length).toBeGreaterThan(128);
      const evidence = {
        kind: "completion_receipt",
        passed: true,
        summary: "Delegated reviewer receipt passed.",
        receiptId: delegatedReceiptId,
        verifierRole: "reviewer",
        recordedAt: "2026-12-01T15:57:38.434Z",
      };
      yield* fs.writeFileString(
        metaPath,
        JSON.stringify({
          version: 1,
          items: {
            "W0-PLAN": {
              verificationEvidence: [evidence],
              candidateIndex: {
                selectedReceiptId: null,
                attempts: [],
                priorEvidence: [evidence],
                reviewOutcomes: [],
              },
            },
          },
        }),
      );

      const checklist = yield* readTeamChecklist(scope, {
        strict: true,
        candidateItemId: "W0-PLAN",
      });

      expect(checklist.items[0]?.verificationEvidence).toEqual([evidence]);
      expect(checklist.candidateReceiptRequired).toBe(false);
    }),
  ).pipe(
    Effect.provide(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-team-store-test-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("uses the last live team root within 48 local or linked parent hops", () =>
  Effect.gen(function* () {
    const ids = Array.from({ length: 50 }, (_, index) => ThreadId.make(`team-hop-${index}`));
    const caller = ids[0]!;
    const lastReachable = ids[48]!;
    const beyondLimit = ids[49]!;
    const chain = new Map<ThreadId, ReturnType<typeof liveThreadShell>>(
      ids.map((id, index) => {
        const parentThreadId = ids[index + 1];
        const shell = liveThreadShell(id);
        if (parentThreadId === undefined) return [id, shell];
        return [
          id,
          index % 2 === 0
            ? {
                ...shell,
                lineage: {
                  ...shell.lineage,
                  parentThreadId,
                  relationshipToParent: "subagent" as const,
                },
              }
            : {
                ...shell,
                delegatedFrom: {
                  threadId: parentThreadId,
                  environmentId,
                  title: "Linked parent",
                },
              },
        ] as const;
      }),
    );
    const visited: ThreadId[] = [];
    const lookup = (id: ThreadId) =>
      Effect.sync(() => {
        visited.push(id);
        return chain.get(id) ?? null;
      });

    chain.set(lastReachable, liveThreadShell(lastReachable));
    expect(yield* resolveTeamThreadIdFromLookup(caller, lookup)).toBe(lastReachable);
    chain.set(lastReachable, {
      ...liveThreadShell(lastReachable),
      lineage: {
        rootThreadId: beyondLimit,
        relationshipToParent: "subagent",
        parentThreadId: beyondLimit,
      },
    });
    expect(yield* resolveTeamThreadIdFromLookup(caller, lookup)).toBe(lastReachable);
    expect(visited).not.toContain(beyondLimit);

    const shell = chain.get(lastReachable)!;
    chain.delete(lastReachable);
    expect(yield* resolveTeamThreadIdFromLookup(caller, lookup)).toBe(ids[47]);
    chain.set(lastReachable, { ...shell, deletedAt: DateTime.makeUnsafe(0) });
    expect(yield* resolveTeamThreadIdFromLookup(caller, lookup)).toBe(ids[47]);

    const firstParent = ids[1]!;
    chain.set(firstParent, {
      ...liveThreadShell(firstParent),
      delegatedFrom: { threadId: caller, environmentId, title: "Cycle back to caller" },
    });
    visited.length = 0;
    expect(yield* resolveTeamThreadIdFromLookup(caller, lookup)).toBe(caller);
    expect(visited).toHaveLength(49);
  }),
);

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

const damagedReceiptStoreLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "ec-damaged-receipts-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const receiptForDamageTest = decodeCompletionReceiptSummary({
  id: "rcpt-damage",
  taskId: "node:receipt-damage",
  childThreadId: ownerA,
  checklistItemId: "damaged-receipt-item",
  ownerRole: "reviewer",
  baseSha: null,
  headSha: null,
  root: process.cwd(),
  files: [],
  additions: 0,
  deletions: 0,
  status: "passed",
  checks: [],
  completedAt: "2026-11-25T00:00:00.000Z",
});

it.effect("fences superseded checkout writes and preserves evidence across sidecar updates", () =>
  Effect.gen(function* () {
    const scope = yield* teamScratchpadScope(teamThreadId);
    const baseSha = "a".repeat(40);
    const created = yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [{ id: "checkout", text: "Verify checkout", baseSha }],
    });
    const item = created.items[0]!;
    const root = process.cwd();
    const policy = checkoutPolicy(item, root);
    const old = yield* startCheckoutEvidence(scope, item.id, { root, policy });
    const active = yield* startCheckoutEvidence(scope, item.id, { root, policy });
    const evidence = {
      runId: "checkout-run",
      root,
      baseSha,
      headSha: "b".repeat(40),
      digest: "c".repeat(64),
      recordedAt: "2026-12-11T00:00:00.000Z",
      outcome: "passed" as const,
      freshness: "current" as const,
    };
    expect(old).toBeDefined();
    expect(active).toBeDefined();
    expect(old).not.toEqual(active);
    const rejected = yield* Effect.exit(
      recordCheckoutEvidence(scope, item.id, {
        root,
        policy,
        token: old!,
        evidence,
      }),
    );
    expect(Exit.isFailure(rejected)).toBe(true);
    expect((yield* readTeamChecklist(scope)).items[0]?.checkoutEvidence).toBeUndefined();
    const fenced = yield* recordChecklistVerificationAttempt(
      scope,
      { id: item.id, passed: true },
      { root, policy, token: active, evidence },
    );
    expect(fenced.superseded).toBe(false);
    yield* cancelCheckoutEvidence(scope, item.id, old);
    expect((yield* readTeamChecklist(scope)).items[0]?.checkoutEvidence?.runId).toBe(
      evidence.runId,
    );
    for (let attempt = 0; attempt < 3; attempt++) {
      const superseded = yield* recordChecklistVerificationAttempt(
        scope,
        { id: item.id, passed: false, rootErrorSignature: "old failure" },
        { root, policy, token: old },
      );
      expect(superseded.superseded).toBe(true);
      expect(superseded.item.verificationRetryCount).toBe(0);
      expect(superseded.circuitBreakerTripped).toBe(false);
    }
    yield* mutateTeamChecklist(scope, { action: "reassign_item", id: item.id, owner: "Reviewer" });
    expect((yield* readTeamChecklist(scope)).items[0]?.checkoutEvidence?.runId).toBe(
      evidence.runId,
    );
    yield* mutateTeamChecklist(scope, {
      action: "set",
      expectedRevision: (yield* readTeamChecklist(scope)).revision,
      items: [{ id: item.id, text: item.text, baseSha }],
    });
    expect((yield* readTeamChecklist(scope)).items[0]?.checkoutEvidence?.runId).toBe(
      evidence.runId,
    );
    yield* mutateTeamChecklist(scope, { action: "update_item", id: item.id, owner: "Runner" });
    expect((yield* readTeamChecklist(scope)).items[0]?.checkoutEvidence).toEqual({
      ...evidence,
      freshness: "unknown",
    });
    yield* mutateTeamChecklist(scope, { action: "update_item", id: item.id, text: "New policy" });
    expect((yield* readTeamChecklist(scope)).items[0]?.checkoutEvidence?.freshness).toBe("stale");
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const metaPath = path.join(scope.dir, "checklist-meta.json");
    const malformed = JSON.stringify({
      version: 1,
      items: { [item.id]: { checkoutAttempt: { token: false } } },
    });
    yield* fs.writeFileString(metaPath, malformed);
    const rejectedUpdate = yield* Effect.flip(
      mutateTeamChecklist(scope, { action: "update_item", id: item.id, owner: "Runner" }),
    );
    expect(rejectedUpdate.message).toContain("Invalid checkout attempt metadata");
    expect(yield* fs.readFileString(metaPath)).toBe(malformed);
  }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each([
  "modified",
  "reappeared",
  "moved",
  "removed",
  "final destination",
  "receipt linking",
  "sidecar boundary",
  "prepare-checklist",
  "rename-checklist",
  "concurrent readers",
  "evicted replay",
  "unpinned evicted replay",
  "checklist publication failure",
  "replacement",
  "evicted failure",
  "equal-timestamp eviction",
  "unpinned equal-timestamp eviction",
  "sibling reopened in closing set",
] as const)("rejects integrated checkout closure after %s during evidence validation", (change) =>
  Effect.gen(function* () {
    const scope = yield* teamScratchpadScope(teamThreadId);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const otherRoot = yield* fs.makeTempDirectoryScoped();
    const source = path.join(root, "tracked");
    if (change !== "reappeared") yield* fs.writeFileString(source, "old");
    const id = "checkout-race";
    const evictedReplay = change === "evicted replay" || change === "unpinned evicted replay";
    const unpinned =
      change === "unpinned equal-timestamp eviction" || change === "unpinned evicted replay";
    const equalTimestamp = change === "equal-timestamp eviction" || unpinned || evictedReplay;
    const baseSha = "a".repeat(40);
    const sibling = {
      id: "sibling",
      text: "Sibling",
      files: ["other"],
      status: "completed" as const,
    };
    const closingWithReopenedSibling = change === "sibling reopened in closing set";
    const {
      items: [item],
    } = yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [
        {
          id,
          text: "Verify checkout",
          status: "in_progress",
          ...(unpinned ? {} : { baseSha, verifyCmd: "npm test" }),
        },
        ...(closingWithReopenedSibling ? [sibling] : []),
      ],
    });
    const receipt: CompletionReceiptSummary = {
      ...receiptForDamageTest,
      checklistItemId: id,
      ownerRole: "coder",
      root,
      baseSha,
      headSha: baseSha,
      files: ["tracked"],
      finalEditEpoch: 1,
      checks: [{ source: "test", editEpoch: 1, exitCode: 0, errorCount: 0, warningCount: 0 }],
    };
    if (change !== "evicted failure") {
      yield* recordTeamCompletionReceipt(scope, receipt, {
        terminalKey: "initial",
        ...(equalTimestamp && !evictedReplay ? { patch: "" } : {}),
      });
    }
    let destination: string | undefined = root;
    let inventories = 0;
    let closing = false;
    let destinationReads = 0;
    const replace = recordTeamCompletionReceipt(
      scope,
      {
        ...receipt,
        ...(equalTimestamp
          ? { id: "rcpt-equal-failure", taskId: NodeId.make("node:equal-failure") }
          : {}),
        status: "failed",
        checks: [{ source: "test", editEpoch: 1, exitCode: 1, errorCount: 1, warningCount: 0 }],
      },
      { terminalKey: "replacement" },
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const execute: GitVcsDriver["Service"]["execute"] = ({ args }) =>
      Effect.gen(function* () {
        if (args.includes("--show-toplevel") && closing && ++inventories === 2) {
          if (change === "modified" || change === "reappeared") {
            yield* fs.writeFileString(source, "new content");
          } else if (change === "moved" || change === "removed") {
            destination = change === "moved" ? otherRoot : undefined;
          }
        }
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: args.includes("--show-toplevel")
            ? root + "\n"
            : args.includes("HEAD")
              ? baseSha + "\n"
              : args.includes("--stage")
                ? `100644 ${"b".repeat(40)} 0\ttracked\0`
                : "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }).pipe(Effect.orDie);
    if (!unpinned) {
      const revision = yield* captureCheckoutRevision(execute, root);
      expect(revision).not.toBeNull();
      const policy = checkoutPolicy(item!, root, closingWithReopenedSibling ? sibling.files : []);
      const token = yield* startCheckoutEvidence(scope, id, { root, policy });
      const recorded = yield* recordCheckoutEvidence(scope, id, {
        root,
        policy,
        token,
        evidence: {
          ...revision!,
          runId: "closure-race",
          baseSha,
          recordedAt: "2026-12-11T00:00:00.000Z",
          outcome: "passed",
          freshness: "current",
        },
      });
      if (change === "replacement") expect(recorded).toBeUndefined();
    }
    const services = Layer.mergeAll(
      Layer.mock(GitVcsDriver)({ execute }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Effect.sync(() => {
            if (closing && ++destinationReads === 3 && change === "final destination") {
              destination = undefined;
            }
            return destination === undefined
              ? null
              : { ...liveThreadShell(teamThreadId), worktreePath: destination };
          }),
      }),
    );
    if (!unpinned) {
      expect(
        (yield* readTeamChecklist(scope).pipe(Effect.provide(services))).items[0]?.checkoutEvidence
          ?.freshness,
      ).toBe("current");
    }

    if (change === "replacement" || change === "evicted failure" || equalTimestamp) yield* replace;
    if (equalTimestamp && !evictedReplay) {
      expect(yield* sealTeamWorktreeReceipt(scope, receipt.taskId, "initial")).toBe(true);
    }
    if (change === "evicted failure" || equalTimestamp) {
      const unrelated = (index: number) => ({
        ...receiptForDamageTest,
        id: `rcpt-eviction-${index}`,
        taskId: NodeId.make(`node:eviction-${index}`),
        completedAt: "2026-12-12T00:00:00.000Z",
      });
      if (evictedReplay) {
        for (let index = 0; index < 200; index++) {
          yield* recordTeamCompletionReceipt(scope, unrelated(index));
        }
      } else {
        const envelope = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
        envelope.receipts.unshift(...Array.from({ length: 199 }, (_, index) => unrelated(index)));
        yield* fs.writeFileString(scope.receiptsPath, JSON.stringify(envelope));
        yield* recordTeamCompletionReceipt(scope, unrelated(199));
      }
      const retained = yield* listTeamCompletionReceiptRecords(scope);
      expect(
        retained.some(
          ({ receipt: saved }) =>
            saved.taskId === (equalTimestamp ? "node:equal-failure" : receipt.taskId),
        ),
      ).toBe(false);
      if (evictedReplay) {
        expect(retained.some(({ receipt: saved }) => saved.id === receipt.id)).toBe(false);
        yield* recordTeamCompletionReceipt(scope, receipt, { terminalKey: "initial" });
        expect(
          (yield* listTeamCompletionReceiptRecords(scope)).some(
            ({ receipt: saved }) => saved.id === receipt.id,
          ),
        ).toBe(false);
      } else if (equalTimestamp) {
        expect(retained.find(({ receipt: saved }) => saved.id === receipt.id)?.sealed).toBe(true);
      }
    }
    const metaPath = path.join(scope.dir, "checklist-meta.json");
    let editedDuringLink = false;
    let checklistRenames = 0;
    const renamed = yield* Deferred.make<void>();
    const resumePublication = yield* Deferred.make<void>();
    const beforeMeta = unpinned ? undefined : yield* fs.readFileString(metaPath);
    const beforeChecklist = yield* fs.readFileString(scope.checklistPath);
    const closureFs = {
      ...fs,
      makeTempFileScoped: (options?: Parameters<typeof fs.makeTempFileScoped>[0]) =>
        fs.makeTempFileScoped(options).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (change === "prepare-checklist" && options?.prefix === ".checklist.md.") {
                destination = otherRoot;
              }
            }),
          ),
        ),
      readFileString: (file: string, encoding?: string) =>
        fs.readFileString(file, encoding).pipe(
          Effect.tap(() =>
            Effect.suspend(() => {
              if (change !== "receipt linking" || editedDuringLink || file !== scope.receiptsPath) {
                return Effect.void;
              }
              expect(inventories).toBe(0);
              editedDuringLink = true;
              return fs.writeFileString(source, "edit during receipt linking");
            }),
          ),
        ),
      rename: (oldPath: string, newPath: string) =>
        change === "checklist publication failure" && newPath === scope.checklistPath
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "rename",
                pathOrDescriptor: newPath,
                description: "Injected checklist publication failure",
              }),
            )
          : fs.rename(oldPath, newPath).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (newPath === scope.checklistPath) checklistRenames++;
                  if (
                    (change === "sidecar boundary" && newPath === metaPath) ||
                    ((change === "rename-checklist" || change === "concurrent readers") &&
                      newPath === scope.checklistPath)
                  )
                    destination = otherRoot;
                }),
              ),
              Effect.tap(() =>
                change === "concurrent readers" &&
                newPath === scope.checklistPath &&
                checklistRenames === 1
                  ? Deferred.succeed(renamed, undefined).pipe(
                      Effect.andThen(Deferred.await(resumePublication)),
                    )
                  : Effect.void,
              ),
            ),
    };
    const { revision: expectedRevision } = yield* readTeamChecklist(scope);
    closing = true;
    const closure = Effect.result(
      mutateTeamChecklist(
        scope,
        closingWithReopenedSibling
          ? {
              action: "set",
              expectedRevision,
              items: [
                { ...item!, status: "completed" },
                { ...sibling, status: "in_progress" },
              ],
              enforceEvidenceGate: true,
            }
          : {
              action: "update_item",
              id,
              status: "completed",
              enforceEvidenceGate: true,
              ...(unpinned
                ? {
                    verificationEvidence: [
                      {
                        kind: "diff_verified",
                        passed: true,
                        summary: "Older check",
                        recordedAt: receipt.completedAt,
                      },
                    ],
                  }
                : {}),
            },
      ).pipe(Effect.provide(services), Effect.provideService(FileSystem.FileSystem, closureFs)),
    );
    const readDuringPublication = Effect.gen(function* () {
      const writer = yield* Effect.forkChild(closure);
      yield* Deferred.await(renamed);
      const readers = yield* Effect.forEach(
        [
          readTeamChecklist(scope).pipe(Effect.map(({ items }) => items)),
          readTeamScratchpad(teamThreadId).pipe(Effect.map(({ checklist }) => checklist)),
          readFullTeamScratchpad(teamThreadId).pipe(Effect.map(({ checklist }) => checklist)),
        ],
        (read) =>
          Effect.gen(function* () {
            const ready = yield* Deferred.make<void>();
            const signal = Deferred.succeed(ready, undefined).pipe(Effect.asVoid);
            const reader = yield* Effect.forkChild(
              read.pipe(
                Effect.provide(services),
                Effect.provideService(TeamScratchpadMutationQueue, signal),
                Effect.ensuring(signal),
              ),
            );
            return { reader, ready };
          }),
      );
      yield* Effect.forEach(readers, ({ ready }) => Deferred.await(ready));
      yield* Deferred.succeed(resumePublication, undefined);
      const settled = yield* Fiber.join(writer);
      for (const { reader } of readers) {
        const [snapshot] = yield* Fiber.join(reader);
        expect(snapshot?.status).toBe("in_progress");
        expect(snapshot?.checkoutEvidence?.freshness).toBe("stale");
      }
      return settled;
    });
    const result = yield* change === "concurrent readers" ? readDuringPublication : closure;
    expect(result._tag).toBe("Failure");
    if (change === "receipt linking") expect(editedDuringLink).toBe(true);
    if (change === "prepare-checklist") expect(checklistRenames).toBe(0);
    if (change === "rename-checklist") expect(checklistRenames).toBe(2);
    const publicationRace =
      change === "sidecar boundary" ||
      change === "prepare-checklist" ||
      change === "rename-checklist" ||
      change === "concurrent readers";
    const publicationFailed = change === "checklist publication failure";
    if (publicationRace || publicationFailed) {
      expect(yield* fs.readFileString(metaPath)).toBe(beforeMeta);
      expect(yield* fs.readFileString(scope.checklistPath)).toBe(beforeChecklist);
    }
    if (result._tag === "Failure") {
      expect(result.failure.message).toContain(
        unpinned
          ? "latest implementation receipt"
          : publicationFailed
            ? "publish"
            : "without current integrated checkout verification",
      );
    }
    closing = false;
    const projected = (yield* readTeamChecklist(scope).pipe(Effect.provide(services))).items[0];
    expect(projected?.status).toBe("in_progress");
    if (
      change === "replacement" ||
      change === "evicted failure" ||
      (equalTimestamp && !unpinned) ||
      publicationRace
    ) {
      expect(projected?.checkoutEvidence?.freshness).toBe("stale");
    }
    if (evictedReplay) {
      yield* recordTeamCompletionReceipt(scope, receipt, { terminalKey: "fresh-rerun" });
      if (!unpinned) {
        const policy = checkoutPolicy(item!, root, []);
        const token = yield* startCheckoutEvidence(scope, id, { root, policy });
        const revision = yield* captureCheckoutRevision(execute, root);
        yield* recordCheckoutEvidence(scope, id, {
          root,
          policy,
          token,
          evidence: {
            ...revision!,
            runId: "fresh-rerun",
            baseSha,
            recordedAt: "2026-12-11T00:00:00.000Z",
            outcome: "passed",
            freshness: "current",
          },
        });
      }
      const fresh = yield* closure;
      expect(fresh._tag).toBe("Success");
    }
  }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each(["receipts.json", "delegated-tasks.json"])(
  "requires integrated checkout verification when %s is unreadable",
  (filename) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const id = "pinned";
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [{ id, text: "Pinned", baseSha: "a".repeat(40), verifyCmd: "npm test" }],
      });
      yield* fs.writeFileString(path.join(scope.dir, filename), "{");
      const error = yield* Effect.flip(
        mutateTeamChecklist(scope, {
          action: "update_item",
          id,
          status: "completed",
          verificationEvidence: [
            {
              kind: "diff_verified",
              passed: true,
              summary: "Generic pass",
              recordedAt: "2026-12-11T00:00:00.000Z",
            },
          ],
        }),
      );
      expect(error.message).toContain("without current integrated checkout verification");
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each(["partial", "failed", "legacy", "red"] as const)(
  "rejects an older generic pass when the latest implementation is %s",
  (kind) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const genericPass = {
        kind: "test" as const,
        passed: true,
        summary: "Earlier test passed",
        recordedAt: "2026-11-25T00:00:00.000Z",
      };
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [
          { id: "ordinary", text: "Ordinary", verificationEvidence: [genericPass] },
          {
            id: "implementation",
            text: "Implement",
            status: "in_progress",
            verificationEvidence: [genericPass],
          },
        ],
      });
      yield* recordTeamCompletionReceipt(scope, {
        ...receiptForDamageTest,
        checklistItemId: "implementation",
        ownerRole: "coder",
        files: ["feature.ts"],
        status: kind === "partial" || kind === "failed" ? kind : "passed",
        ...(kind === "legacy" ? {} : { finalEditEpoch: 1 }),
        checks:
          kind === "red"
            ? [{ source: "test", editEpoch: 1, exitCode: 1, errorCount: 1, warningCount: 0 }]
            : [],
      });
      const error = yield* Effect.flip(
        mutateTeamChecklist(scope, {
          action: "update_item",
          id: "implementation",
          status: "completed",
        }),
      );
      expect(error.message).toContain("latest implementation receipt did not pass verification");
      const reviewerTask = NodeId.make("node:generic-gate-reviewer");
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: reviewerTask,
        childThreadId: ownerB,
        checklistItemId: "implementation",
        ownerRole: "reviewer",
        baseSha: null,
      });
      yield* settleTeamDelegatedTask(scope, {
        taskId: reviewerTask,
        terminalRunId: RunId.make("run:generic-gate-reviewer"),
        terminalStatus: "completed",
        verbatimSummary: "PASS\nLooks clean.",
        receiptFinalized: "not_applicable",
      });
      expect(
        (yield* readTeamChecklist(scope)).items.find(({ id }) => id === "implementation")?.status,
      ).toBe("in_progress");
      expect(
        (yield* readTeamDelegatedTaskContext(scope, reviewerTask))?.checklistSettledKey,
      ).toBeTruthy();
      const ordinary = yield* mutateTeamChecklist(scope, {
        action: "update_item",
        id: "ordinary",
        status: "completed",
        enforceEvidenceGate: true,
      });
      expect(ordinary.items.find(({ id }) => id === "ordinary")?.status).toBe("completed");
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each(["receipts.json", "delegated-tasks.json"])(
  "rejects unpinned closure with a generic pass and unreadable %s",
  (filename) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const genericPass = {
        kind: "test" as const,
        passed: true,
        summary: "Earlier test passed",
        recordedAt: "2026-11-25T00:00:00.000Z",
      };
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: ["ordinary", "damaged"].map((id) => ({
          id,
          text: id,
          verificationEvidence: [genericPass],
        })),
      });
      const close = (id: string) =>
        mutateTeamChecklist(scope, {
          action: "update_item",
          id,
          status: "completed",
          enforceEvidenceGate: true,
        });
      expect((yield* close("ordinary")).items[0]?.status).toBe("completed");
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: receiptForDamageTest.taskId,
        childThreadId: ownerA,
        checklistItemId: "damaged",
        ownerRole: "coder",
        baseSha: null,
      });
      const { ownerRole: _ownerRole, ...legacyReceipt } = receiptForDamageTest;
      yield* recordTeamCompletionReceipt(scope, {
        ...legacyReceipt,
        checklistItemId: "damaged",
        files: ["feature.ts"],
        status: "partial",
      });
      yield* fs.writeFileString(path.join(scope.dir, filename), "{");
      const result = yield* Effect.result(close("damaged"));
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure.message).toContain("without passing");
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each(["zero-file", "retention", "direct-set", "staged-set", "remove-and-add"] as const)(
  "keeps the integrated checkout requirement across %s",
  (transition) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const id = "pinned";
      const item = { id, text: "Pinned", verifyCmd: "npm test", baseSha: "a".repeat(40) };
      const { revision } = yield* mutateTeamChecklist(scope, { action: "set", items: [item] });
      yield* recordTeamCompletionReceipt(scope, {
        ...receiptForDamageTest,
        checklistItemId: id,
        ownerRole: "coder",
        files: ["feature.ts"],
        finalEditEpoch: 1,
      });
      const withoutCommand = { id, text: item.text, baseSha: item.baseSha };
      if (transition === "zero-file") {
        yield* recordTeamCompletionReceipt(scope, {
          ...receiptForDamageTest,
          id: "rcpt-zero-file",
          checklistItemId: id,
          ownerRole: "coder",
          completedAt: "2026-11-25T00:00:01.000Z",
        });
      } else if (transition === "retention") {
        const fs = yield* FileSystem.FileSystem;
        const { receipts } = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
        const newerReceipt = (index: number) => ({
          ...receiptForDamageTest,
          id: `rcpt-retention-${index}`,
          taskId: NodeId.make(`node:retention-${index}`),
          completedAt: "2026-11-25T00:00:01.000Z",
        });
        yield* fs.writeFileString(
          scope.receiptsPath,
          JSON.stringify({
            version: 1,
            receipts: [
              ...Array.from({ length: 199 }, (_, index) => newerReceipt(index)),
              ...receipts,
            ],
          }),
        );
        yield* recordTeamCompletionReceipt(scope, newerReceipt(199));
        expect(
          (yield* listTeamCompletionReceiptRecords(scope)).some(
            ({ receipt }) => receipt.taskId === receiptForDamageTest.taskId,
          ),
        ).toBe(false);
      } else if (transition === "staged-set") {
        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [withoutCommand],
          expectedRevision: revision,
        });
      } else if (transition === "remove-and-add") {
        yield* mutateTeamChecklist(scope, { action: "remove_item", id });
        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [{ id, text: item.text, verifyCmd: item.verifyCmd }],
        });
      }
      const error = yield* Effect.flip(
        mutateTeamChecklist(
          scope,
          transition === "direct-set"
            ? {
                action: "set",
                items: [{ ...withoutCommand, status: "completed" }],
                expectedRevision: revision,
              }
            : { action: "update_item", id, status: "completed" },
        ),
      );
      expect(error.message).toContain("without current integrated checkout verification");
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each([
  { label: "eviction", fixForReviewTaskId: undefined },
  { label: "ordinary task", fixForReviewTaskId: null },
  { label: "corrective task", fixForReviewTaskId: NodeId.make("node:corrective-review") },
])("keeps failed implementation authority after $label", ({ fixForReviewTaskId }) =>
  Effect.gen(function* () {
    const scope = yield* teamScratchpadScope(teamThreadId);
    const fs = yield* FileSystem.FileSystem;
    const id = "latest-implementation";
    yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [{ id, text: "Implement feature" }],
    });
    const taskId = receiptForDamageTest.taskId;
    if (fixForReviewTaskId !== undefined) {
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId,
        childThreadId: receiptForDamageTest.childThreadId,
        checklistItemId: id,
        baseSha: null,
        fixForReviewTaskId,
      });
    }
    const { ownerRole: _fixtureRole, ...rolelessReceipt } = receiptForDamageTest;
    yield* recordTeamCompletionReceipt(scope, {
      ...rolelessReceipt,
      checklistItemId: id,
      ...(fixForReviewTaskId === undefined ? { ownerRole: "coder" } : {}),
      status: "failed",
      files: ["feature.ts"],
    });
    if (fixForReviewTaskId === undefined) {
      const envelope = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
      const unrelated = (index: number) => ({
        ...receiptForDamageTest,
        id: `rcpt-unrelated-${index}`,
        taskId: NodeId.make(`node:unrelated-${index}`),
        completedAt: "2026-12-12T00:00:00.000Z",
      });
      envelope.receipts.unshift(...Array.from({ length: 199 }, (_, i) => unrelated(i)));
      yield* fs.writeFileString(scope.receiptsPath, JSON.stringify(envelope));
      yield* recordTeamCompletionReceipt(scope, unrelated(199));
      expect(
        (yield* listTeamCompletionReceiptRecords(scope)).some(
          ({ receipt }) => receipt.taskId === taskId,
        ),
      ).toBe(false);
    }
    const result = yield* Effect.result(
      mutateTeamChecklist(scope, {
        action: "update_item",
        id,
        status: "completed",
        enforceEvidenceGate: true,
        verificationEvidence: [
          {
            kind: "diff_verified",
            passed: true,
            summary: "Older check",
            recordedAt: "2026-12-10T00:00:00.000Z",
          },
        ],
      }),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure")
      expect(result.failure.message).toContain("latest implementation receipt");
  }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each([
  { scenario: "missing managed patch" },
  { scenario: "different child" },
  { scenario: "failed" },
  { scenario: "valid control" },
  { scenario: "direct" },
  ...(["missing managed patch", "different child", "direct"] as const).flatMap((scenario) =>
    [false, true].flatMap((evicted) => [
      { scenario, transition: "replacement", evicted },
      { scenario, transition: "rerun", evicted },
    ]),
  ),
])("preserves authoritative validation for $scenario ($transition, $evicted)", (testCase) =>
  Effect.gen(function* () {
    const scope = yield* teamScratchpadScope(teamThreadId);
    const { scenario } = testCase;
    const transition = "transition" in testCase ? testCase.transition : undefined;
    const evicted = "evicted" in testCase ? testCase.evicted : true;
    const fs = yield* FileSystem.FileSystem;
    const id = "evicted-validation";
    const receipt = {
      ...receiptForDamageTest,
      checklistItemId: id,
      ownerRole: "coder",
      status: scenario === "failed" ? "failed" : "passed",
      files: [],
      checks: [],
    } satisfies CompletionReceiptSummary;
    const valid = scenario === "valid control" || scenario === "direct";
    yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [{ id, text: "Implement feature", status: "in_progress" }],
    });
    if (scenario !== "direct") {
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: receipt.taskId,
        childThreadId:
          scenario === "different child" ? ThreadId.make("other-child") : receipt.childThreadId,
        checklistItemId: id,
        ...(scenario === "failed" ? { fixForReviewTaskId: null } : { ownerRole: "coder" }),
        baseSha: null,
        ...(scenario === "missing managed patch"
          ? { receiptGitBaseline: { state: "pending" } }
          : {}),
      });
    }
    const { ownerRole: _ownerRole, ...roleless } = receipt;
    yield* recordTeamCompletionReceipt(scope, scenario === "failed" ? roleless : receipt, {
      terminalKey: "initial",
    });
    if (scenario !== "direct") {
      yield* settleTeamDelegatedTask(scope, {
        taskId: receipt.taskId,
        terminalRunId: RunId.make("run:validation"),
        terminalStatus: "failed",
        verbatimSummary: "Task ended",
      });
      for (let index = 0; index < 400; index++) {
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make(`node:settled-unrelated-${index}`),
          childThreadId: null,
          baseSha: null,
        });
      }
      if (scenario === "missing managed patch") {
        // Live pruning retains unresolved worktree tasks. Simulate loss of that history.
        const path = yield* Path.Path;
        const historyPath = path.join(scope.dir, "delegated-tasks.json");
        const history = JSON.parse(yield* fs.readFileString(historyPath));
        history.tasks = history.tasks.filter(
          (task: { taskId: string }) => task.taskId !== receipt.taskId,
        );
        yield* fs.writeFileString(historyPath, JSON.stringify(history));
      }
      expect(yield* readTeamDelegatedTaskContext(scope, receipt.taskId)).toBeUndefined();
    }
    const close = Effect.result(
      mutateTeamChecklist(scope, {
        action: "update_item",
        id,
        status: "completed",
        requireVerificationEvidence: true,
        ...(valid || transition !== undefined
          ? {}
          : {
              verificationEvidence: [
                {
                  kind: "diff_verified",
                  passed: true,
                  summary: "Older check",
                  recordedAt: "2026-12-10T00:00:00.000Z",
                },
              ],
            }),
      }),
    );
    const expected = valid ? "Success" : "Failure";
    expect((yield* close)._tag).toBe(expected);
    if (valid) {
      yield* mutateTeamChecklist(scope, { action: "update_item", id, status: "in_progress" });
    }
    if (evicted) {
      const unrelated = (index: number) => ({
        ...receiptForDamageTest,
        id: `rcpt-unrelated-${index}`,
        taskId: NodeId.make(`node:unrelated-${index}`),
      });
      const envelope = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
      envelope.receipts.unshift(...Array.from({ length: 199 }, (_, index) => unrelated(index)));
      yield* fs.writeFileString(scope.receiptsPath, JSON.stringify(envelope));
      yield* recordTeamCompletionReceipt(scope, unrelated(199));
    }
    expect(
      (yield* listTeamCompletionReceiptRecords(scope)).some(
        ({ receipt: saved }) => saved.id === receipt.id,
      ),
    ).toBe(!evicted);
    if (transition !== undefined) {
      const before = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
      if (transition === "replacement") {
        yield* recordTeamCompletionReceipt(scope, {
          ...receipt,
          headSha: "b".repeat(40),
          files: ["src/feature.ts"],
          finalEditEpoch: 1,
          checks: [{ source: "test", exitCode: 0, editEpoch: 1, errorCount: 0, warningCount: 0 }],
        });
      } else {
        yield* recordTeamCompletionReceipt(scope, receipt, { terminalKey: "rerun" });
      }
      const after = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
      expect(after.nextSequence).toBe(before.nextSequence + 1);
      expect(after.latestImplementationByItem[id].verified).toBe(valid);
    }
    expect((yield* close)._tag).toBe(expected);
  }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each(
  (
    [
      "late intent binding",
      "corrected binding",
      "delayed first receipt",
      "legacy envelope",
      "direct receipt",
    ] as const
  ).flatMap((scenario) => [false, true].map((evicted) => ({ scenario, evicted }))),
)("preserves final task binding for $scenario (evicted=$evicted)", ({ scenario, evicted }) =>
  Effect.gen(function* () {
    const scope = yield* teamScratchpadScope(teamThreadId);
    const fs = yield* FileSystem.FileSystem;
    const id = "final-binding";
    const receipt = {
      ...receiptForDamageTest,
      checklistItemId: id,
      ownerRole: "coder",
      files: [],
      checks: [],
    } satisfies CompletionReceiptSummary;
    const task = {
      taskId: receipt.taskId,
      childThreadId: ThreadId.make("expected"),
      checklistItemId: id,
      ownerRole: "coder",
      baseSha: null,
    } as const;
    const direct = scenario === "direct receipt";
    const delayed = scenario === "delayed first receipt";
    const recordInitial = recordTeamCompletionReceipt(scope, receipt, { terminalKey: "initial" });
    yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [{ id, text: "Implement feature", status: "in_progress" }],
    });
    if (scenario === "late intent binding") {
      yield* recordTeamDelegatedTaskContext(scope, {
        ...task,
        childThreadId: null,
        registrationState: "intent",
      });
    } else if (scenario === "corrected binding" || scenario === "legacy envelope") {
      yield* recordTeamDelegatedTaskContext(scope, {
        ...task,
        childThreadId: receipt.childThreadId,
      });
    }
    if (!delayed) yield* recordInitial;
    if (scenario === "legacy envelope") {
      const { receipts } = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
      yield* fs.writeFileString(scope.receiptsPath, JSON.stringify({ version: 1, receipts }));
    }
    if (!direct) {
      yield* recordTeamDelegatedTaskContext(scope, task);
      yield* settleTeamDelegatedTask(scope, {
        taskId: task.taskId,
        terminalRunId: RunId.make("run:final-binding"),
        terminalStatus: "failed",
        verbatimSummary: "Task ended",
      });
      for (let index = 0; index < 400; index++) {
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make(`node:final-binding-unrelated-${index}`),
          childThreadId: null,
          baseSha: null,
        });
      }
      expect(yield* readTeamDelegatedTaskContext(scope, task.taskId)).toBeUndefined();
    }
    if (delayed) {
      expect(yield* listTeamCompletionReceipts(scope)).toEqual([]);
      const envelope = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
      expect(envelope).toMatchObject({
        version: 1,
        receipts: [],
        taskBindingsByTaskId: { [task.taskId]: { childThreadId: task.childThreadId } },
      });
      yield* recordInitial;
    }
    if (evicted) {
      for (let index = 0; index < 200; index++) {
        yield* recordTeamCompletionReceipt(scope, {
          ...receiptForDamageTest,
          id: `rcpt-final-binding-unrelated-${index}`,
          taskId: NodeId.make(`node:final-binding-unrelated-${index}`),
        });
      }
    }
    expect(
      (yield* listTeamCompletionReceipts(scope)).some((saved) => saved.id === receipt.id),
    ).toBe(!evicted);

    const assertClosure = Effect.gen(function* () {
      const result = yield* Effect.result(
        mutateTeamChecklist(scope, {
          action: "update_item",
          id,
          status: "completed",
          requireVerificationEvidence: true,
        }),
      );
      expect(result._tag).toBe(direct ? "Success" : "Failure");
      if (direct) {
        yield* mutateTeamChecklist(scope, { action: "update_item", id, status: "in_progress" });
      }
    });
    yield* assertClosure;
    const before = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
    yield* recordTeamCompletionReceipt(scope, {
      ...receipt,
      headSha: "b".repeat(40),
      files: ["src/feature.ts"],
      finalEditEpoch: 1,
      checks: [{ source: "test", exitCode: 0, editEpoch: 1, errorCount: 0, warningCount: 0 }],
    });
    yield* assertClosure;
    yield* recordTeamCompletionReceipt(scope, receipt, { terminalKey: "rerun" });
    const after = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
    expect(after.nextSequence).toBe(before.nextSequence + 2);
    yield* assertClosure;
  }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

function pauseSettlementAtChecklist(scope: Effect.Success<ReturnType<typeof teamScratchpadScope>>) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const contextRead = yield* Deferred.make<void>();
    const resumeSettlement = yield* Deferred.make<void>();
    const settlementFs = {
      ...fs,
      readFileString: (file: string, encoding?: string) =>
        fs
          .readFileString(file, encoding)
          .pipe(
            Effect.tap(() =>
              file === scope.checklistPath
                ? Deferred.succeed(contextRead, undefined).pipe(
                    Effect.andThen(Deferred.await(resumeSettlement)),
                  )
                : Effect.void,
            ),
          ),
    };
    return { contextRead, resumeSettlement, settlementFs };
  });
}

it.effect.each(
  (["correction", "intent binding", "pruned task"] as const).flatMap((binding) =>
    [false, true].map((evicted) => ({ binding, evicted })),
  ),
)(
  "preserves concurrent rebinding during settlement for $binding (evicted=$evicted)",
  ({ binding, evicted }) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const fs = yield* FileSystem.FileSystem;
      const id = "concurrent-binding";
      const claimToken = "claim-concurrent-binding";
      const terminalRunId = RunId.make("run:concurrent-binding");
      const pruned = binding === "pruned task";
      const priorSettlementKey = `${receiptForDamageTest.taskId}:run:previous:completed`;
      const receipt = {
        ...receiptForDamageTest,
        childThreadId: ThreadId.make("unexpected"),
        checklistItemId: id,
        ownerRole: "coder",
      } satisfies CompletionReceiptSummary;
      const task = {
        taskId: receipt.taskId,
        checklistItemId: id,
        claimToken,
        ownerRole: "coder",
        baseSha: null,
        ...(pruned
          ? { checklistSettledKey: priorSettlementKey, scratchpadRecordedKey: priorSettlementKey }
          : {}),
      } as const;
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [{ id, text: "Implement feature" }],
      });
      yield* claimChecklistItemForDelegation(scope, { id, claimToken });
      yield* withTeamDelegatedTaskRegistration(
        scope,
        recordTeamDelegatedTaskContext(
          scope,
          binding === "intent binding"
            ? { ...task, childThreadId: null, registrationState: "intent" }
            : { ...task, childThreadId: receipt.childThreadId },
        ),
      );
      const recordInitialReceipt = recordTeamCompletionReceipt(scope, receipt, {
        terminalKey: `${task.taskId}:${terminalRunId}:failed`,
      });
      if (!pruned || evicted) yield* recordInitialReceipt;

      const { contextRead, resumeSettlement, settlementFs } =
        yield* pauseSettlementAtChecklist(scope);
      const settling = yield* Effect.forkChild(
        settleTeamDelegatedTask(scope, {
          taskId: task.taskId,
          terminalRunId,
          terminalStatus: "failed",
        }).pipe(Effect.provideService(FileSystem.FileSystem, settlementFs)),
      );
      yield* Deferred.await(contextRead);
      const expectedChild = ThreadId.make("expected");
      yield* withTeamDelegatedTaskRegistration(
        scope,
        recordTeamDelegatedTaskContext(scope, { ...task, childThreadId: expectedChild }),
      );
      expect((yield* readTeamDelegatedTaskContext(scope, task.taskId))?.childThreadId).toBe(
        expectedChild,
      );
      const pruneTask = Effect.gen(function* () {
        for (let index = 0; index < 400; index++) {
          yield* recordTeamDelegatedTaskContext(scope, {
            taskId: NodeId.make(`node:concurrent-binding-unrelated-${index}`),
            childThreadId: null,
            baseSha: null,
          });
        }
        expect(yield* readTeamDelegatedTaskContext(scope, task.taskId)).toBeUndefined();
      });
      if (pruned) yield* pruneTask;
      else {
        yield* Deferred.succeed(resumeSettlement, undefined);
        yield* Fiber.join(settling);
        yield* pruneTask;
      }
      if (evicted) {
        for (let index = 0; index < 200; index++) {
          yield* recordTeamCompletionReceipt(scope, {
            ...receiptForDamageTest,
            id: `rcpt-concurrent-binding-unrelated-${index}`,
            taskId: NodeId.make(`node:concurrent-binding-unrelated-${index}`),
          });
        }
      }
      if (pruned) {
        yield* Deferred.succeed(resumeSettlement, undefined);
        yield* Fiber.join(settling);
        expect(yield* readTeamDelegatedTaskContext(scope, task.taskId)).toBeUndefined();
        if (!evicted) yield* recordInitialReceipt;
      }
      expect(
        (yield* listTeamCompletionReceipts(scope)).some((saved) => saved.id === receipt.id),
      ).toBe(!evicted);

      const close = Effect.gen(function* () {
        const result = yield* Effect.result(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id,
            status: "completed",
            requireVerificationEvidence: true,
          }),
        );
        if (result._tag === "Success") {
          yield* mutateTeamChecklist(scope, { action: "update_item", id, status: "in_progress" });
        }
        return result._tag;
      });
      const unchanged = yield* close;
      const before = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
      yield* recordTeamCompletionReceipt(scope, {
        ...receipt,
        headSha: "b".repeat(40),
        files: ["src/feature.ts"],
        finalEditEpoch: 1,
        checks: [{ source: "test", exitCode: 0, editEpoch: 1, errorCount: 0, warningCount: 0 }],
      });
      const replacement = yield* close;
      yield* recordTeamCompletionReceipt(scope, receipt, { terminalKey: "rerun" });
      const newTerminalKey = yield* close;
      const after = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
      expect(after.nextSequence).toBe(before.nextSequence + 2);
      expect(after.taskBindingsByTaskId[task.taskId].childThreadId).toBe(expectedChild);
      expect({ unchanged, replacement, newTerminalKey }).toEqual({
        unchanged: "Failure",
        replacement: "Failure",
        newTerminalKey: "Failure",
      });
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect("does not recreate an intent removed during settlement", () =>
  Effect.gen(function* () {
    const scope = yield* teamScratchpadScope(teamThreadId);
    const id = "rollback-during-settlement";
    const taskId = NodeId.make(`node:${id}`);
    const commandId = id;
    yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [{ id, text: "Implement feature" }],
    });
    yield* recordTeamDelegatedTaskContext(scope, {
      taskId,
      commandId,
      checklistItemId: id,
      childThreadId: null,
      baseSha: null,
      registrationState: "intent",
    });

    const { contextRead, resumeSettlement, settlementFs } =
      yield* pauseSettlementAtChecklist(scope);
    const settling = yield* Effect.forkChild(
      settleTeamDelegatedTask(scope, {
        taskId,
        terminalRunId: RunId.make(`run:${id}`),
        terminalStatus: "failed",
      }).pipe(Effect.provideService(FileSystem.FileSystem, settlementFs)),
    );
    yield* Deferred.await(contextRead);
    yield* withTeamDelegatedTaskRegistration(
      scope,
      removeUncommittedTeamDelegatedTaskIntent(scope, { taskId, commandId }),
    );
    expect(yield* readTeamDelegatedTaskContext(scope, taskId)).toBeUndefined();
    yield* Deferred.succeed(resumeSettlement, undefined);
    yield* Fiber.join(settling);

    expect(yield* readTeamDelegatedTaskContext(scope, taskId)).toBeUndefined();
    expect(
      (yield* readTeamDelegatedTaskBudgetHistory(scope)).map((task) => task.taskId),
    ).not.toContain(taskId);
  }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect("retains final task binding when pruning cannot publish receipts", () =>
  Effect.gen(function* () {
    const scope = yield* teamScratchpadScope(teamThreadId);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const id = "binding-publication-failure";
    const receipt = { ...receiptForDamageTest, checklistItemId: id };
    const expectedChild = ThreadId.make("expected");
    yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [{ id, text: "Implement feature", status: "in_progress" }],
    });
    yield* recordTeamCompletionReceipt(scope, receipt);
    yield* recordTeamDelegatedTaskContext(scope, {
      taskId: receipt.taskId,
      childThreadId: expectedChild,
      checklistItemId: id,
      ownerRole: "coder",
      baseSha: null,
    });
    yield* settleTeamDelegatedTask(scope, {
      taskId: receipt.taskId,
      terminalRunId: RunId.make("run:binding-publication"),
      terminalStatus: "failed",
      verbatimSummary: "Task ended",
    });
    for (let index = 0; index < 399; index++) {
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: NodeId.make(`node:binding-publication-unrelated-${index}`),
        childThreadId: null,
        baseSha: null,
      });
    }
    const priorReceipts = yield* fs.readFileString(scope.receiptsPath);
    yield* recordTeamDelegatedTaskContext(scope, {
      taskId: NodeId.make("node:binding-publication-trigger"),
      childThreadId: null,
      baseSha: null,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        rename: (from, to) =>
          to === scope.receiptsPath
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: to,
                  description: "Injected index publication failure",
                }),
              )
            : fs.rename(from, to),
      }),
    );

    const history = JSON.parse(
      yield* fs.readFileString(path.join(scope.dir, "delegated-tasks.json")),
    );
    expect(history.tasks).toHaveLength(401);
    expect((yield* readTeamDelegatedTaskContext(scope, receipt.taskId))?.childThreadId).toBe(
      expectedChild,
    );
    expect(yield* fs.readFileString(scope.receiptsPath)).toBe(priorReceipts);
    const result = yield* Effect.result(
      mutateTeamChecklist(scope, {
        action: "update_item",
        id,
        status: "completed",
        requireVerificationEvidence: true,
      }),
    );
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each([
  { evicted: false, keyed: true, key: "initial", reordered: false },
  { evicted: false, keyed: true, key: undefined, reordered: false },
  { evicted: false, keyed: false, key: undefined, reordered: true },
  { evicted: false, keyed: true, key: undefined, reordered: true },
  { evicted: true, keyed: true, key: "initial", reordered: false },
  { evicted: true, keyed: true, key: undefined, reordered: false },
  { evicted: true, keyed: false, key: undefined, reordered: true },
  { evicted: true, keyed: true, key: undefined, reordered: true },
  { evicted: false, keyed: true, key: undefined, reordered: false, corrective: true },
  { evicted: true, keyed: true, key: undefined, reordered: false, corrective: true },
])(
  "keeps equal-timestamp failure over replay ($evicted, $keyed, $key, $reordered, $corrective)",
  ({ evicted, keyed, key, reordered, corrective }) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const fs = yield* FileSystem.FileSystem;
      const id = "replay";
      const green = {
        ...receiptForDamageTest,
        checklistItemId: id,
        ownerRole: "coder",
        checks: [{ source: "test", exitCode: 0, editEpoch: 1, errorCount: 0, warningCount: 0 }],
      } satisfies CompletionReceiptSummary;
      const red = {
        ...green,
        id: "rcpt-replay-failure",
        taskId: NodeId.make("node:replay-failure"),
        status: "failed",
      } satisfies CompletionReceiptSummary;
      yield* mutateTeamChecklist(scope, { action: "set", items: [{ id, text: "Replay" }] });
      for (const receipt of [green, red]) {
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: receipt.taskId,
          childThreadId: receipt.childThreadId,
          checklistItemId: id,
          ownerRole: "coder",
          baseSha: null,
          ...(corrective && receipt === green
            ? { fixForReviewTaskId: NodeId.make("review-1") }
            : {}),
        });
      }
      yield* recordTeamCompletionReceipt(
        scope,
        green,
        keyed ? { terminalKey: "initial" } : undefined,
      );
      yield* recordTeamCompletionReceipt(scope, red, { terminalKey: "failed" });
      if (corrective) {
        yield* settleTeamDelegatedTask(scope, {
          taskId: green.taskId,
          terminalRunId: RunId.make("run:corrective"),
          terminalStatus: "failed",
          verbatimSummary: "Task ended",
        });
        for (let index = 0; index < 400; index++) {
          yield* recordTeamDelegatedTaskContext(scope, {
            taskId: NodeId.make(`node:replay-settled-${index}`),
            childThreadId: null,
            baseSha: null,
          });
        }
        expect(yield* readTeamDelegatedTaskContext(scope, green.taskId)).toBeUndefined();
      }
      if (evicted) {
        const unrelated = (index: number) => ({
          ...receiptForDamageTest,
          id: `rcpt-replay-unrelated-${index}`,
          taskId: NodeId.make(`node:replay-unrelated-${index}`),
          completedAt: "2026-12-12T00:00:00.000Z",
        });
        const envelope = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
        envelope.receipts.unshift(...Array.from({ length: 199 }, (_, index) => unrelated(index)));
        yield* fs.writeFileString(scope.receiptsPath, JSON.stringify(envelope));
        yield* recordTeamCompletionReceipt(scope, unrelated(199));
        expect(
          (yield* listTeamCompletionReceiptRecords(scope)).some(
            ({ receipt }) => receipt.id === green.id,
          ),
        ).toBe(false);
      }
      const replay = reordered ? decodeCompletionReceiptSummary(green) : green;
      const before = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
      yield* recordTeamCompletionReceipt(
        scope,
        replay,
        key === undefined ? undefined : { terminalKey: key },
      );
      const after = JSON.parse(yield* fs.readFileString(scope.receiptsPath));
      expect(after.nextSequence).toBe(before.nextSequence);
      const close = mutateTeamChecklist(scope, {
        action: "update_item",
        id,
        status: "completed",
        enforceEvidenceGate: true,
      });
      expect((yield* Effect.flip(close)).message).toContain("latest implementation receipt");
      yield* recordTeamCompletionReceipt(scope, green, { terminalKey: "rerun" });
      expect((yield* close).items[0]?.status).toBe("completed");
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect(
  "replaces a keyed shared-checkout receipt when an unkeyed write changes its content",
  () =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const initial = {
        ...receiptForDamageTest,
        headSha: receiptForDamageTest.baseSha,
        files: [],
        additions: 0,
        checks: [],
      } satisfies CompletionReceiptSummary;
      const updated = {
        ...initial,
        headSha: "b".repeat(40),
        files: ["src/feature.ts"],
        additions: 1,
        checks: [{ source: "test", exitCode: 0, editEpoch: 1, errorCount: 0, warningCount: 0 }],
      } satisfies CompletionReceiptSummary;
      yield* recordTeamCompletionReceipt(scope, initial, { terminalKey: "initial" });
      const [before] = yield* listTeamCompletionReceiptRecords(scope);

      expect(yield* recordTeamCompletionReceipt(scope, updated)).toEqual(updated);
      const records = yield* listTeamCompletionReceiptRecords(scope);
      expect(records).toHaveLength(1);
      expect(records[0]?.receipt).toEqual(updated);
      expect(records[0]?.sequence).toBe((before?.sequence ?? 0) + 1);
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.live("keeps real checkout evidence current after receipt decoding and eviction", () =>
  Effect.gen(function* () {
    const scope = yield* teamScratchpadScope(teamThreadId);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const { execute } = yield* GitVcsDriver.pipe(
      Effect.provide(
        gitLayer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    );
    const git = (...args: string[]) =>
      execute({ cwd: root, args, operation: "receipt checkout fixture" });
    yield* git("init");
    yield* fs.writeFileString(path.join(root, "tracked"), "base");
    yield* git("add", "tracked");
    yield* git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base");
    const baseSha = (yield* git("rev-parse", "HEAD")).stdout.trim();
    yield* fs.writeFileString(path.join(root, "tracked"), "edit");
    const revision = yield* captureCheckoutRevision(execute, root);
    expect(revision).not.toBeNull();

    const id = "canonical-checks";
    const {
      items: [item],
    } = yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [{ id, text: "Verify checkout", baseSha, verifyCmd: "npm test" }],
    });
    yield* recordTeamCompletionReceipt(scope, {
      ...receiptForDamageTest,
      checklistItemId: id,
      ownerRole: "coder",
      root,
      baseSha,
      headSha: baseSha,
      files: ["tracked"],
      finalEditEpoch: 1,
      checks: [{ source: "test", exitCode: 0, editEpoch: 1, errorCount: 0, warningCount: 0 }],
    });
    const implementationKey = () =>
      fs
        .readFileString(scope.receiptsPath)
        .pipe(
          Effect.map((raw) => JSON.parse(raw).latestImplementationByItem[id].implementationKey),
        );
    const initialKey = yield* implementationKey();
    const policy = checkoutPolicy(item!, root, []);
    const token = yield* startCheckoutEvidence(scope, id, { root, policy });
    yield* recordCheckoutEvidence(scope, id, {
      root,
      policy,
      token,
      evidence: {
        ...revision!,
        runId: "canonical-checks",
        baseSha,
        recordedAt: "2026-12-11T00:00:00.000Z",
        outcome: "passed",
        freshness: "current",
      },
    });
    const services = Layer.mergeAll(
      Layer.mock(GitVcsDriver)({ execute }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed({ ...liveThreadShell(teamThreadId), worktreePath: root }),
      }),
    );
    const checklist = readTeamChecklist(scope).pipe(Effect.provide(services));
    expect((yield* checklist).items[0]?.checkoutEvidence?.freshness).toBe("current");
    for (let index = 0; index < 200; index++) {
      yield* recordTeamCompletionReceipt(scope, {
        ...receiptForDamageTest,
        id: `rcpt-checkout-unrelated-${index}`,
        taskId: NodeId.make(`node:checkout-unrelated-${index}`),
      });
    }
    expect(
      (yield* listTeamCompletionReceiptRecords(scope)).some(
        ({ receipt }) => receipt.id === receiptForDamageTest.id,
      ),
    ).toBe(false);
    expect(yield* implementationKey()).toBe(initialKey);
    expect((yield* checklist).items[0]?.checkoutEvidence?.freshness).toBe("current");
    const closed = yield* mutateTeamChecklist(scope, {
      action: "update_item",
      id,
      status: "completed",
    }).pipe(Effect.provide(services));
    expect(closed.items[0]?.status).toBe("completed");
  }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each(["roleless failure", "valid coder"] as const)(
  "rejects receipt writes with unreadable task history for %s",
  (scenario) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const id = "unreadable-history";
      const failed = scenario === "roleless failure";
      const { ownerRole: _ownerRole, ...fixture } = receiptForDamageTest;
      const receipt = {
        ...fixture,
        checklistItemId: id,
        ...(failed ? {} : { ownerRole: "coder" }),
        status: failed ? "failed" : "passed",
      } satisfies CompletionReceiptSummary;
      yield* mutateTeamChecklist(scope, { action: "set", items: [{ id, text: "Check history" }] });
      yield* recordTeamCompletionReceipt(scope, {
        ...receipt,
        id: "older-green",
        taskId: NodeId.make("node:older-green"),
        ownerRole: "coder",
        status: "passed",
        completedAt: "2026-11-01T00:00:00.000Z",
      });
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: receipt.taskId,
        childThreadId: receipt.childThreadId,
        checklistItemId: id,
        baseSha: null,
        ...(failed ? { fixForReviewTaskId: null } : { ownerRole: "coder" }),
      });
      const historyPath = path.join(scope.dir, "delegated-tasks.json");
      const history = yield* fs.readFileString(historyPath);
      const before = yield* fs.readFileString(scope.receiptsPath);
      const write = recordTeamCompletionReceipt(scope, receipt);
      const unreadableFs = {
        ...fs,
        readFileString: (file: string, encoding?: string) =>
          file === historyPath
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: file,
                  description: "Injected task history read failure",
                }),
              )
            : fs.readFileString(file, encoding),
      };
      const error = yield* Effect.flip(
        write.pipe(Effect.provideService(FileSystem.FileSystem, unreadableFs)),
      );
      expect(error.message).toContain(historyPath);
      expect(yield* fs.readFileString(scope.receiptsPath)).toBe(before);
      expect(yield* fs.readFileString(historyPath)).toBe(history);
      yield* write;
      const latest = JSON.parse(yield* fs.readFileString(scope.receiptsPath))
        .latestImplementationByItem[id];
      expect(latest).toMatchObject({
        receiptId: receipt.id,
        status: receipt.status,
        verified: !failed,
      });
      const close = Effect.result(
        mutateTeamChecklist(scope, {
          action: "update_item",
          id,
          status: "completed",
          enforceEvidenceGate: true,
        }),
      );
      expect((yield* close)._tag).toBe(failed ? "Failure" : "Success");
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect(
  "rejects older green, legacy green, and reviewer receipts for a newer implementation",
  () =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const id = "implementation";
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [{ id, text: "Implement feature" }],
      });
      const record = (
        suffix: string,
        completedAt: string,
        fields: Partial<typeof receiptForDamageTest>,
      ) =>
        recordTeamCompletionReceipt(
          scope,
          {
            ...receiptForDamageTest,
            id: `rcpt-${suffix}`,
            taskId: NodeId.make(`node:${suffix}`),
            checklistItemId: id,
            completedAt,
            ...fields,
          },
          { patch: "+feature\n" },
        );
      yield* record("old-green", "2026-12-11T00:00:00.000Z", {
        ownerRole: "coder",
        files: ["feature.ts"],
        finalEditEpoch: 1,
        checks: [{ source: "test", editEpoch: 1, exitCode: 0, errorCount: 0, warningCount: 0 }],
      });
      yield* record("legacy-green", "2026-12-11T00:00:01.000Z", {
        ownerRole: "coder",
        files: ["feature.ts"],
        checks: [{ source: "test", exitCode: 0, errorCount: 0, warningCount: 0 }],
      });
      yield* record("review-green", "2026-12-11T00:00:02.000Z", { ownerRole: "reviewer" });
      yield* record("other-item", "2026-12-11T00:00:03.000Z", {
        ownerRole: "coder",
        checklistItemId: "other",
      });
      yield* record("red-as-green", "2026-12-11T00:00:04.000Z", {
        ownerRole: "coder",
        files: ["feature.ts"],
        finalEditEpoch: 1,
        checks: [{ source: "test", editEpoch: 1, exitCode: 1, errorCount: 1, warningCount: 0 }],
      });
      for (const [kind, receiptId] of [
        ["completion_receipt", "rcpt-red-as-green"],
        ["independent_review", "rcpt-review-green"],
        ["diff_verified", "rcpt-other-item"],
      ] as const) {
        const result = yield* Effect.exit(
          mutateTeamChecklist(scope, {
            action: "update_item",
            id,
            status: "completed",
            enforceEvidenceGate: true,
            verificationEvidence: [
              {
                kind,
                receiptId,
                passed: true,
                summary: "Claimed pass",
                recordedAt: "2026-12-11T00:00:05.000Z",
              },
            ],
          }),
        );
        expect(Exit.isFailure(result)).toBe(true);
      }
      expect((yield* readTeamChecklist(scope)).items[0]?.status).toBe("pending");
      expect(
        (yield* listTeamCompletionReceiptRecords(scope, { strict: true })).find(
          ({ receipt }) => receipt.id === "rcpt-old-green",
        )?.receipt,
      ).toMatchObject({
        finalEditEpoch: 1,
        checks: [{ editEpoch: 1 }],
      });
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each([
  ["malformed JSON", "["],
  ["unexpected shape", '{"receipts":{}}'],
  ["empty file", ""],
  ["blank file", " \n"],
  ["invalid summary in mixed records", JSON.stringify([receiptForDamageTest, {}])],
  [
    "a traversal patch filename",
    JSON.stringify([
      { ...receiptForDamageTest, patchFile: "../escape.patch", patchSha256: "a".repeat(64) },
    ]),
  ],
  [
    "a patch file without a digest",
    JSON.stringify([{ ...receiptForDamageTest, patchFile: "a".repeat(64) + ".patch" }]),
  ],
  [
    "an unsealed exact file list without a patch",
    JSON.stringify([
      { ...receiptForDamageTest, terminalKey: "terminal-receipt", exactFiles: ["src/change.ts"] },
    ]),
  ],
  [
    "invalid metadata in mixed records",
    JSON.stringify({
      receipts: [receiptForDamageTest, { ...receiptForDamageTest, sealed: "true" }],
    }),
  ],
] as const)("rejects a damaged receipt store with %s", ([, damaged]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scope = yield* teamScratchpadScope(teamThreadId);
      expect(yield* listTeamCompletionReceiptRecords(scope, { strict: true })).toEqual([]);
      yield* fs.makeDirectory(scope.dir, { recursive: true });
      yield* fs.writeFileString(scope.receiptsPath, damaged);
      const result = yield* Effect.exit(listTeamCompletionReceiptRecords(scope, { strict: true }));
      expect(Exit.isFailure(result)).toBe(true);
    }),
  ).pipe(Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each([
  ["missing patch", { terminalKey: "terminal-receipt" }],
  ["missing terminal key", { patch: "" }],
  ["blank terminal key", { terminalKey: " ", patch: "" }],
] as const)("rejects a sealed receipt with %s", ([, metadata]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scope = yield* teamScratchpadScope(teamThreadId);
      yield* fs.makeDirectory(scope.dir, { recursive: true });
      const invalidRecord = { ...receiptForDamageTest, ...metadata, sealed: true };
      yield* fs.writeFileString(scope.receiptsPath, JSON.stringify({ receipts: [invalidRecord] }));

      expect(
        Exit.isFailure(
          yield* Effect.exit(listTeamCompletionReceiptRecords(scope, { strict: true })),
        ),
      ).toBe(true);
      expect(yield* listTeamCompletionReceiptRecords(scope)).toEqual([]);
    }),
  ).pipe(Effect.provide(damagedReceiptStoreLayer)),
);

it.effect("only seals a receipt with a terminal key and patch, including an empty patch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      for (const metadata of [
        { terminalKey: "summary-only" },
        { patch: "" },
        { terminalKey: " ", patch: "" },
      ]) {
        yield* recordTeamCompletionReceipt(scope, receiptForDamageTest, metadata);
        expect(
          yield* sealTeamWorktreeReceipt(
            scope,
            receiptForDamageTest.taskId,
            metadata.terminalKey ?? "",
          ),
        ).toBe(false);
      }
      yield* recordTeamCompletionReceipt(scope, receiptForDamageTest, {
        terminalKey: "terminal-receipt",
        patch: "",
      });
      expect(
        yield* sealTeamWorktreeReceipt(scope, receiptForDamageTest.taskId, "terminal-receipt"),
      ).toBe(true);
      expect(yield* listTeamCompletionReceiptRecords(scope, { strict: true })).toMatchObject([
        {
          terminalKey: "terminal-receipt",
          patchFile: expect.stringMatching(/^receipt-patch-[0-9a-f]{64}\.patch$/),
          patchSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          sealed: true,
        },
      ]);
    }),
  ).pipe(Effect.provide(damagedReceiptStoreLayer)),
);

const receiptPatchStoreLayer = Layer.mergeAll(
  damagedReceiptStoreLayer,
  Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: () => Effect.succeed(liveThreadShell(teamThreadId)),
  }),
);

const largePatch = "é".repeat(1024 * 1024);
const receiptDamageTerminalRunId = RunId.make("run:receipt-damage");
const receiptDamageTerminalKey = `${receiptForDamageTest.taskId}:${receiptDamageTerminalRunId}:completed`;

it.effect.each([
  "missing patch",
  "altered patch",
  "previously linked patch",
  "explicitly linked patch",
  "missing previously linked receipt",
  "missing explicitly linked receipt",
  "duplicate receipt IDs",
  "malformed receipts",
  "managed summary only",
  "malformed task history",
  "intact patch",
] as const)("uses only verified receipts as checklist evidence (%s)", (scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope = yield* teamScratchpadScope(teamThreadId);
    const itemId = receiptForDamageTest.checklistItemId!;
    const prelinked =
      scenario === "previously linked patch" ||
      scenario === "missing previously linked receipt" ||
      scenario === "malformed receipts";
    const explicit =
      scenario === "explicitly linked patch" ||
      scenario === "missing explicitly linked receipt" ||
      scenario === "duplicate receipt IDs";
    const summaryOnly =
      scenario === "managed summary only" || scenario === "malformed task history";
    const receipt = explicit
      ? { ...receiptForDamageTest, checklistItemId: "another-item" }
      : receiptForDamageTest;
    yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [{ id: itemId, text: "Review receipt", status: "in_progress" }],
    });
    if (prelinked || summaryOnly) {
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: receipt.taskId,
        childThreadId: ownerA,
        checklistItemId: itemId,
        ownerRole: "coder",
        baseSha: null,
        ...(scenario === "managed summary only"
          ? { receiptGitBaseline: { state: "pending" } }
          : {}),
      });
    }

    yield* recordTeamCompletionReceipt(scope, receipt, {
      terminalKey: receiptDamageTerminalKey,
      ...(summaryOnly ? {} : { patch: "verified diff" }),
    });
    if (prelinked) {
      yield* settleTeamDelegatedTask(scope, {
        taskId: receipt.taskId,
        terminalRunId: receiptDamageTerminalRunId,
        terminalStatus: "completed",
        receiptFinalized: true,
      });
    }
    const before = (yield* readTeamChecklist(scope)).items[0];
    expect(before?.status).toBe("in_progress");
    expect(before?.verificationEvidence?.map((entry) => entry.receiptId) ?? []).toEqual(
      prelinked ? [receipt.id] : [],
    );

    const [record] = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
    let patchPath: string | undefined;
    let otherPath: string | undefined;
    if (!summaryOnly) {
      if (record?.patchFile === undefined) throw new Error("Expected an indexed patch");
      patchPath = path.join(scope.dir, record.patchFile);
      if (scenario === "altered patch" || scenario === "explicitly linked patch") {
        yield* fs.writeFileString(patchPath, "tampered diff");
      } else if (
        scenario === "missing previously linked receipt" ||
        scenario === "missing explicitly linked receipt"
      ) {
        yield* fs.writeFileString(scope.receiptsPath, '{"version":1,"receipts":[]}');
      } else if (scenario === "duplicate receipt IDs") {
        yield* fs.writeFileString(
          scope.receiptsPath,
          JSON.stringify({ version: 1, receipts: [receipt, receiptForDamageTest] }),
        );
        expect(yield* listTeamCompletionReceiptRecords(scope, { strict: true })).toHaveLength(2);
      } else if (scenario === "malformed receipts") {
        yield* fs.writeFileString(scope.receiptsPath, "[");
      } else if (scenario === "intact patch") {
        const other = yield* recordTeamCompletionReceipt(
          scope,
          {
            ...receipt,
            id: "rcpt-unrelated-patch",
            taskId: NodeId.make("node:unrelated-patch"),
            checklistItemId: "another-item",
          },
          { patch: "unrelated diff", terminalKey: "terminal-unrelated" },
        );
        const indexed = (yield* listTeamCompletionReceiptRecords(scope, { strict: true })).find(
          (candidate) => candidate.receipt.id === other.id,
        );
        if (indexed?.patchFile === undefined)
          throw new Error("Expected an unrelated indexed patch");
        otherPath = path.join(scope.dir, indexed.patchFile);
      } else {
        yield* fs.remove(patchPath);
      }
    } else if (scenario === "malformed task history") {
      yield* fs.writeFileString(path.join(scope.dir, "delegated-tasks.json"), "[");
    }

    const open = vi.mocked(NodeFSP.open);
    open.mockClear();
    const result = yield* Effect.exit(
      mutateTeamChecklist(scope, {
        action: "update_item",
        id: itemId,
        status: "completed",
        enforceEvidenceGate: true,
        ...(explicit
          ? {
              verificationEvidence: [
                {
                  kind: "completion_receipt" as const,
                  passed: true,
                  summary: "Previously verified patch",
                  receiptId: receipt.id,
                  recordedAt: receipt.completedAt,
                },
              ],
            }
          : {}),
      }),
    );
    const after = (yield* readTeamChecklist(scope)).items[0];
    if (scenario === "intact patch") {
      expect(Exit.isSuccess(result)).toBe(true);
      expect(after?.status).toBe("completed");
      expect(after?.verificationEvidence?.map((entry) => entry.receiptId)).toEqual([receipt.id]);
      expect(open.mock.calls.filter(([file]) => file === patchPath || file === otherPath)).toEqual([
        expect.arrayContaining([patchPath]),
      ]);
    } else {
      if (Exit.isSuccess(result))
        throw new Error("Unverified receipt completed the checklist item");
      const expectedMessage =
        scenario === "previously linked patch" || scenario === "managed summary only"
          ? "latest implementation receipt did not pass verification"
          : "without passing";
      expect(Cause.squash(result.cause)).toHaveProperty(
        "message",
        expect.stringContaining(expectedMessage),
      );
      expect(after).toEqual(before);
    }
  }).pipe(Effect.scoped, Effect.provide(receiptPatchStoreLayer)),
);

it.effect.each([
  { status: "failed", kind: "completion_receipt", source: "explicit" },
  { status: "partial", kind: "completion_receipt", source: "explicit" },
  { status: "none", kind: "completion_receipt", source: "explicit" },
  { status: "failed", kind: "completion_receipt", source: "stored" },
  { status: "partial", kind: "completion_receipt", source: "stored" },
  { status: "none", kind: "completion_receipt", source: "stored" },
  { status: "missing ID", kind: "completion_receipt", source: "explicit" },
  { status: "missing ID", kind: "completion_receipt", source: "stored" },
  { status: "failed", kind: "independent_review", source: "explicit" },
  { status: "partial", kind: "independent_review", source: "explicit" },
] as const)(
  "does not accept a passing verdict for a $status receipt ($kind, $source)",
  ({ status, kind, source }) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const receipt = { ...receiptForDamageTest, status };
      const itemId = receiptForDamageTest.checklistItemId!;
      if (status === "none") {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(scope.dir, { recursive: true });
        yield* fs.writeFileString(
          scope.receiptsPath,
          JSON.stringify({ version: 1, receipts: [receipt] }),
        );
      } else if (status !== "missing ID") {
        yield* recordTeamCompletionReceipt(scope, { ...receipt, status });
      }
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [{ id: itemId, text: "Review receipt", status: "in_progress" }],
      });
      const passingClaim = {
        kind,
        passed: true,
        summary: "Claimed passing receipt",
        ...(status === "missing ID" ? {} : { receiptId: receipt.id }),
        recordedAt: receipt.completedAt,
      };
      if (source === "stored") {
        yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: itemId,
          verificationEvidence: [passingClaim],
        });
      }
      const before = (yield* readTeamChecklist(scope)).items[0];
      const evidence = source === "explicit" ? [passingClaim] : [];
      const enforceEvidenceGate = kind !== "independent_review" || status !== "partial";
      const completion = {
        action: "update_item",
        id: itemId,
        status: "completed",
        ...(enforceEvidenceGate ? { enforceEvidenceGate: true } : {}),
        ...(source === "explicit" ? { verificationEvidence: evidence } : {}),
      } as const;
      const rejection = yield* Effect.exit(mutateTeamChecklist(scope, completion));
      if (Exit.isSuccess(rejection)) throw new Error("Non-passing receipt completed the item");
      expect(Cause.squash(rejection.cause)).toHaveProperty(
        "message",
        expect.stringContaining(
          enforceEvidenceGate ? "without passing" : "all provided verificationEvidence failed",
        ),
      );
      expect((yield* readTeamChecklist(scope)).items[0]).toEqual(before);
      if (status === "none" || status === "missing ID") return;

      const completed = yield* mutateTeamChecklist(scope, {
        ...completion,
        verificationEvidence: [
          ...evidence,
          { kind: "test", passed: true, summary: "Tests passed", recordedAt: receipt.completedAt },
        ],
      });
      expect(completed.items[0]?.status).toBe("completed");
      expect(
        completed.items[0]?.verificationEvidence?.find((entry) => entry.receiptId === receipt.id),
      ).toMatchObject({ kind, passed: kind === "independent_review" });
    }).pipe(Effect.scoped, Effect.provide(receiptPatchStoreLayer)),
);

it.effect("rejects publishing a receipt patch over the UTF-8 byte limit", () =>
  Effect.gen(function* () {
    const scope = yield* teamScratchpadScope(teamThreadId);
    const result = yield* Effect.exit(
      recordTeamCompletionReceipt(scope, receiptForDamageTest, {
        patch: largePatch + "!",
        terminalKey: receiptDamageTerminalKey,
      }),
    );
    expect(Exit.isFailure(result)).toBe(true);
    expect(yield* listTeamCompletionReceiptRecords(scope, { strict: true })).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(receiptPatchStoreLayer)),
);

it.effect("rejects a digest-matching oversized receipt patch without opening it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope = yield* teamScratchpadScope(teamThreadId);
    yield* recordTeamCompletionReceipt(scope, receiptForDamageTest, {
      patch: largePatch,
      terminalKey: receiptDamageTerminalKey,
    });
    const read = readTeamCompletionReceiptPatch(teamThreadId, receiptForDamageTest.id);
    expect((yield* read)?.patch === largePatch).toBe(true);
    const [original] = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
    if (original?.patchFile === undefined || original.patchSha256 === undefined) {
      throw new Error("Expected an indexed patch");
    }
    const oversized = largePatch + "!";
    const sha256Hex = (text: string) =>
      Effect.promise(async () =>
        Buffer.from(
          await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
        ).toString("hex"),
      );
    const digest = yield* sha256Hex(oversized);
    const nameHash = yield* sha256Hex(`${receiptForDamageTest.id}\0${digest}`);
    const file = `receipt-patch-${nameHash}.patch`;
    const absolute = path.join(scope.dir, file);
    yield* fs.writeFileString(absolute, oversized);
    const before = yield* fs.readFileString(scope.receiptsPath);
    yield* fs.writeFileString(
      scope.receiptsPath,
      before.replace(original.patchFile, file).replace(original.patchSha256, digest),
    );
    const [record] = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
    if (record === undefined) throw new Error("Expected the oversized patch record");
    yield* mutateTeamChecklist(scope, {
      action: "set",
      items: [{ id: "damaged-receipt-item", text: "Review receipt", status: "in_progress" }],
    });
    yield* recordTeamDelegatedTaskContext(scope, {
      taskId: receiptForDamageTest.taskId,
      childThreadId: ownerA,
      checklistItemId: "damaged-receipt-item",
      ownerRole: "reviewer",
      baseSha: null,
      receiptGitBaseline: { state: "pending" },
    });

    const open = vi.mocked(NodeFSP.open);
    open.mockClear();
    const readResult = yield* Effect.exit(read);
    const verified = yield* Effect.exit(verifyTeamCompletionReceiptPatch(scope, record));
    yield* settleTeamDelegatedTask(scope, {
      taskId: receiptForDamageTest.taskId,
      terminalRunId: receiptDamageTerminalRunId,
      terminalStatus: "completed",
      verbatimSummary: "PASS\nApproved.",
      receiptFinalized: true,
    });
    expect([
      Exit.isFailure(readResult),
      Exit.isFailure(verified),
      (yield* readTeamChecklist(scope)).items[0]?.status,
      open.mock.calls.some(([name]) => name === absolute),
    ]).toEqual([true, true, "in_progress", false]);
  }).pipe(Effect.scoped, Effect.provide(receiptPatchStoreLayer)),
);

it.effect("rejects a receipt patch if the opened handle has another file identity", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope = yield* teamScratchpadScope(teamThreadId);
    yield* recordTeamCompletionReceipt(scope, receiptForDamageTest, { patch: "diff" });
    const [record] = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
    if (record?.patchFile === undefined) throw new Error("Expected an indexed patch");
    const replacement = path.join(scope.dir, "replacement.patch");
    yield* fs.writeFileString(replacement, "diff");
    const expectedPath = path.join(scope.dir, record.patchFile);
    const actual = yield* Effect.promise(() => vi.importActual<typeof NodeFSP>("node:fs/promises"));
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi
          .mocked(NodeFSP.open)
          .mockImplementation((file, ...args) =>
            actual.open(file === expectedPath ? replacement : file, ...args),
          ),
      ),
      (mock) => Effect.sync(() => mock.mockReset()),
    );

    const verified = yield* Effect.exit(verifyTeamCompletionReceiptPatch(scope, record));
    expect(Exit.isFailure(verified)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(receiptPatchStoreLayer)),
);

it.effect.each(["missing", "corrupted", "summary-only"] as const)(
  "rejects a managed finalizer retry when the selected receipt patch is %s",
  (damage) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scope = yield* teamScratchpadScope(teamThreadId);
      const metadata = { terminalKey: receiptDamageTerminalKey, patch: "diff" };
      yield* recordTeamCompletionReceipt(
        scope,
        receiptForDamageTest,
        damage === "summary-only" ? { terminalKey: metadata.terminalKey } : metadata,
      );
      if (damage !== "summary-only") {
        const [record] = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
        if (record?.patchFile === undefined) throw new Error("Expected an indexed patch");
        const patchPath = path.join(scope.dir, record.patchFile);
        if (damage === "missing") yield* fs.remove(patchPath);
        else yield* fs.writeFileString(patchPath, "damaged");
      }
      const before = yield* fs.readFileString(scope.receiptsPath);

      const result = yield* Effect.exit(
        recordTeamCompletionReceipt(scope, receiptForDamageTest, metadata),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(yield* fs.readFileString(scope.receiptsPath)).toBe(before);
    }).pipe(Effect.scoped, Effect.provide(receiptPatchStoreLayer)),
);

it.effect("rejects a patch filename that no longer matches the indexed digest", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const scope = yield* teamScratchpadScope(teamThreadId);
    yield* recordTeamCompletionReceipt(scope, receiptForDamageTest, { patch: "diff" });
    const [record] = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
    if (record?.patchSha256 === undefined) throw new Error("Expected an indexed patch digest");
    const raw = yield* fs.readFileString(scope.receiptsPath);
    yield* fs.writeFileString(scope.receiptsPath, raw.replace(record.patchSha256, "b".repeat(64)));

    const decoded = yield* Effect.exit(listTeamCompletionReceiptRecords(scope, { strict: true }));
    expect(Exit.isFailure(decoded)).toBe(true);
    const readPatch = readTeamCompletionReceiptPatch(teamThreadId, receiptForDamageTest.id);
    expect(Exit.isFailure(yield* Effect.exit(readPatch))).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(receiptPatchStoreLayer)),
);

it.effect.each(["removed", "modified"] as const)(
  "does not index a first receipt patch %s after publication",
  (damage) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scope = yield* teamScratchpadScope(teamThreadId);
      const diskWithPublicationDamage = {
        ...fs,
        rename: (from: string, to: string) =>
          fs
            .rename(from, to)
            .pipe(
              Effect.andThen(() =>
                path.basename(to).startsWith("receipt-patch-")
                  ? damage === "removed"
                    ? fs.remove(to)
                    : fs.writeFileString(to, "changed")
                  : Effect.void,
              ),
            ),
      };

      const result = yield* Effect.exit(
        recordTeamCompletionReceipt(scope, receiptForDamageTest, {
          patch: "original patch",
          terminalKey: "first-publication",
        }).pipe(Effect.provideService(FileSystem.FileSystem, diskWithPublicationDamage)),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(yield* fs.exists(scope.receiptsPath)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(receiptPatchStoreLayer)),
);

it.effect.each([false, true])(
  "preserves older patch bytes when publishing a follow-up (index failure=%s)",
  (failIndex) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scope = yield* teamScratchpadScope(teamThreadId);
      const readPatch = readTeamCompletionReceiptPatch(teamThreadId, receiptForDamageTest.id);
      yield* recordTeamCompletionReceipt(scope, receiptForDamageTest, {
        terminalKey: "run-1",
        patch: "diff-v1",
      });
      const priorIndex = yield* fs.readFileString(scope.receiptsPath);
      const [first] = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
      if (first?.patchFile === undefined) throw new Error("Expected a patch filename");
      expect((yield* readPatch)?.patch).toBe("diff-v1");

      const writeFollowup = recordTeamCompletionReceipt(scope, receiptForDamageTest, {
        terminalKey: "run-2",
        patch: "diff-v2",
      });
      if (failIndex) {
        const failure = yield* writeFollowup.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              to === scope.receiptsPath
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: to,
                      description: "Injected index publication failure",
                    }),
                  )
                : fs.rename(from, to),
          }),
          Effect.flip,
        );
        expect(failure.message).toContain("publish");
        expect(yield* fs.readFileString(scope.receiptsPath)).toBe(priorIndex);
      } else {
        yield* writeFollowup;
        const [followup] = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
        expect(followup?.patchFile).not.toBe(first.patchFile);
        expect((yield* readPatch)?.patch).toBe("diff-v2");
        yield* fs.writeFileString(scope.receiptsPath, priorIndex);
      }
      expect(yield* Effect.result(readPatch)).toMatchObject({
        _tag: "Success",
        success: { patch: "diff-v1" },
      });
      expect(yield* fs.readFileString(path.join(scope.dir, first.patchFile))).toBe("diff-v1");
    }).pipe(Effect.scoped, Effect.provide(receiptPatchStoreLayer)),
);

it.effect.each(["team directory", "patch file"] as const)(
  "rejects receipt patch reads and publication when the %s is a symlink",
  (target) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scope = yield* teamScratchpadScope(teamThreadId);
      const metadata = { patch: "diff" };
      yield* recordTeamCompletionReceipt(scope, receiptForDamageTest, metadata);
      const [record] = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
      if (record?.patchFile === undefined) throw new Error("Expected an indexed patch");
      const original = yield* fs.readFileString(scope.receiptsPath);
      const linked =
        target === "team directory" ? scope.dir : path.join(scope.dir, record.patchFile);
      const linkedFileSystem = {
        ...fs,
        readLink: (name: string) =>
          name === linked ? Effect.succeed("linked-target") : fs.readLink(name),
      };
      const actual = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.mocked(NodeFSP.lstat).mockImplementation(async (name, options) => {
            const stat = await actual.lstat(name, options);
            return name === linked && stat !== undefined
              ? Object.assign(stat, { isSymbolicLink: () => true })
              : stat;
          }),
        ),
        (mock) => Effect.sync(() => mock.mockReset()),
      );
      const read = yield* Effect.exit(verifyTeamCompletionReceiptPatch(scope, record));
      const publish = yield* Effect.exit(
        recordTeamCompletionReceipt(scope, receiptForDamageTest, metadata).pipe(
          Effect.provideService(FileSystem.FileSystem, linkedFileSystem),
        ),
      );
      expect([Exit.isFailure(read), Exit.isFailure(publish)]).toEqual([true, true]);
      expect(yield* fs.readFileString(scope.receiptsPath)).toBe(original);
    }).pipe(Effect.scoped, Effect.provide(receiptPatchStoreLayer)),
);

it.effect("externalizes managed patches and only reads the requested patch", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope = yield* teamScratchpadScope(teamThreadId);
    const patch = "+a focused edit with café\n".repeat(8192);
    const other = {
      ...receiptForDamageTest,
      id: "rcpt-other-patch",
      taskId: NodeId.make("node:other-patch"),
    };
    yield* recordTeamCompletionReceipt(scope, receiptForDamageTest, {
      patch,
      terminalKey: "terminal-receipt",
    });
    yield* recordTeamCompletionReceipt(scope, other, { patch: "", terminalKey: "terminal-other" });

    const raw = yield* fs.readFileString(scope.receiptsPath);
    expect(raw.length).toBeLessThan(4096);
    expect(raw).not.toContain('"patch":');
    const records = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
    const firstFile = records.find(
      ({ receipt }) => receipt.id === receiptForDamageTest.id,
    )?.patchFile;
    const otherFile = records.find(({ receipt }) => receipt.id === other.id)?.patchFile;
    if (firstFile === undefined || otherFile === undefined)
      throw new Error("Expected indexed patch files");
    expect(yield* fs.exists(path.join(scope.dir, "receipt-patches"))).toBe(false);
    expect(firstFile).toMatch(/^receipt-patch-[0-9a-f]{64}\.patch$/);
    expect(otherFile).toMatch(/^receipt-patch-[0-9a-f]{64}\.patch$/);
    const firstPath = path.join(scope.dir, firstFile);
    const otherPath = path.join(scope.dir, otherFile);
    expect(yield* fs.readFileString(firstPath)).toBe(patch);
    expect(yield* fs.readFileString(otherPath)).toBe("");

    const readPatch = (id: string) => readTeamCompletionReceiptPatch(teamThreadId, id);
    yield* fs.remove(otherPath);
    expect(yield* listTeamCompletionReceiptRecords(scope, { strict: true })).toHaveLength(2);
    expect((yield* readPatch(receiptForDamageTest.id))?.patch).toBe(patch);
    expect((yield* Effect.flip(readPatch(other.id))).message).toContain("decode");
    expect(yield* sealTeamWorktreeReceipt(scope, other.taskId, "terminal-other")).toBe(false);

    yield* fs.writeFileString(firstPath, "tampered");
    expect((yield* Effect.flip(readPatch(receiptForDamageTest.id))).message).toContain("decode");
    expect(
      yield* sealTeamWorktreeReceipt(scope, receiptForDamageTest.taskId, "terminal-receipt"),
    ).toBe(false);
    expect(yield* fs.readFileString(scope.receiptsPath)).toBe(raw);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        damagedReceiptStoreLayer,
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(liveThreadShell(teamThreadId)),
        }),
      ),
    ),
  ),
);

it.effect.each(["record", "seal"] as const)("does not %s over a damaged receipt store", (action) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scope = yield* teamScratchpadScope(teamThreadId);
      const metadata = { patch: "", terminalKey: "terminal-receipt" };
      yield* recordTeamCompletionReceipt(scope, receiptForDamageTest, metadata);
      const damaged = (yield* fs.readFileString(scope.receiptsPath)).replace(
        /\]\s*\}\s*$/,
        ', {"id":"damaged"}]}',
      );
      yield* fs.writeFileString(scope.receiptsPath, damaged);
      const before = yield* fs.readFile(scope.receiptsPath);
      const result = yield* Effect.exit(
        action === "record"
          ? recordTeamCompletionReceipt(scope, {
              ...receiptForDamageTest,
              id: "rcpt-successor",
              taskId: NodeId.make("node:receipt-successor"),
            }).pipe(Effect.asVoid)
          : sealTeamWorktreeReceipt(scope, receiptForDamageTest.taskId, metadata.terminalKey).pipe(
              Effect.asVoid,
            ),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(yield* fs.readFile(scope.receiptsPath)).toEqual(before);
    }),
  ).pipe(Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each([
  "malformed",
  "empty",
  "wrong terminal key",
  "not applicable with a configured root",
  "empty for a childless reviewer with a configured root and a not-applicable receipt",
  "empty for a childless reviewer with a configured root and no finalization flag",
] as const)("withholds checklist settlement when the receipt store is %s", (scenario) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scope = yield* teamScratchpadScope(teamThreadId);
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [{ id: "damaged-receipt-item", text: "Review receipt", status: "in_progress" }],
      });
      const childless = scenario.startsWith("empty for a childless reviewer");
      const notApplicable =
        scenario === "not applicable with a configured root" ||
        scenario ===
          "empty for a childless reviewer with a configured root and a not-applicable receipt";
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: receiptForDamageTest.taskId,
        childThreadId: childless ? null : ownerA,
        checklistItemId: "damaged-receipt-item",
        ownerRole: "reviewer",
        baseSha: null,
        ...(childless || notApplicable ? { root: process.cwd() } : {}),
      });
      yield* recordTeamCompletionReceipt(scope, receiptForDamageTest, {
        terminalKey: `${receiptForDamageTest.taskId}:run:wrong-run:completed`,
      });
      if (scenario !== "wrong terminal key") {
        yield* fs.writeFileString(
          scope.receiptsPath,
          scenario === "malformed" ? '{"receipts":[' : '{"receipts":[]}',
        );
      }

      const settlement = {
        taskId: receiptForDamageTest.taskId,
        terminalRunId: RunId.make("run:receipt-damage"),
        terminalStatus: "completed",
        verbatimSummary: "PASS\nApproved.",
      } as const;
      yield* settleTeamDelegatedTask(scope, {
        ...settlement,
        ...(notApplicable
          ? { receiptFinalized: "not_applicable" as const }
          : childless
            ? {}
            : { receiptFinalized: true }),
      });
      expect((yield* readTeamChecklist(scope)).items[0]?.status).toBe("in_progress");
      const context = yield* readTeamDelegatedTaskContext(scope, receiptForDamageTest.taskId);
      expect(context?.checklistSettledKey).toBeUndefined();
      if (scenario === "not applicable with a configured root") {
        if (context === undefined) throw new Error("Expected a delegated task context");
        yield* recordTeamDelegatedTaskContext(scope, { ...context, root: undefined });
        yield* settleTeamDelegatedTask(scope, {
          ...settlement,
          receiptFinalized: "not_applicable",
        });
        expect((yield* readTeamChecklist(scope)).items[0]?.status).toBe("completed");
      }
    }),
  ).pipe(Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each([
  { managed: true, status: "passed", expected: "in_progress" },
  { managed: false, status: "passed", expected: "completed" },
  { managed: false, status: "partial", expected: "in_progress" },
  { managed: false, status: "failed", expected: "in_progress" },
] as const)(
  "settles review with a $status summary-only receipt (managed=$managed) as $expected",
  ({ managed, status, expected }) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const checklistItemId = "damaged-receipt-item";
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [{ id: checklistItemId, text: "Review receipt", status: "in_progress" }],
      });
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: receiptForDamageTest.taskId,
        childThreadId: ownerA,
        checklistItemId,
        ownerRole: "reviewer",
        baseSha: null,
        ...(managed ? { receiptGitBaseline: { state: "pending" } } : {}),
      });
      const terminalRunId = RunId.make("run:summary-only-settlement");
      yield* recordTeamCompletionReceipt(
        scope,
        { ...receiptForDamageTest, status },
        {
          terminalKey: `${receiptForDamageTest.taskId}:${terminalRunId}:completed`,
        },
      );
      yield* settleTeamDelegatedTask(scope, {
        taskId: receiptForDamageTest.taskId,
        terminalRunId,
        terminalStatus: "completed",
        verbatimSummary: "PASS\nApproved.",
        receiptFinalized: true,
      });
      expect((yield* readTeamChecklist(scope)).items[0]?.status).toBe(expected);
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each([
  {
    label: "coder",
    ownerRole: "coder",
    fixForReviewTaskId: undefined,
    status: "passed",
    expected: "in_progress",
  },
  {
    label: "ordinary",
    ownerRole: undefined,
    fixForReviewTaskId: null,
    status: "passed",
    expected: "in_progress",
  },
  {
    label: "corrective",
    ownerRole: undefined,
    fixForReviewTaskId: NodeId.make("node:review"),
    status: "passed",
    expected: "in_progress",
  },
  {
    label: "ordinary failed",
    ownerRole: undefined,
    fixForReviewTaskId: null,
    status: "failed",
    expected: "in_progress",
  },
  {
    label: "corrective failed",
    ownerRole: undefined,
    fixForReviewTaskId: NodeId.make("node:review"),
    status: "failed",
    expected: "in_progress",
  },
  {
    label: "legacy",
    ownerRole: undefined,
    fixForReviewTaskId: undefined,
    status: "passed",
    expected: "completed",
  },
] as const)(
  "settles $label tasks as $expected",
  ({ ownerRole, fixForReviewTaskId, status, expected }) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const id = "settlement-kind";
      const { ownerRole: _role, ...receipt } = receiptForDamageTest;
      const terminalRunId = RunId.make("run:settlement-kind");
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [
          {
            id,
            text: "Settle implementation",
            status: "in_progress",
            ...(status === "failed" ? { baseSha: "a".repeat(40), verifyCmd: "npm test" } : {}),
          },
        ],
      });
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId: receipt.taskId,
        childThreadId: receipt.childThreadId,
        checklistItemId: id,
        baseSha: null,
        ...(ownerRole === undefined ? {} : { ownerRole }),
        ...(fixForReviewTaskId === undefined ? {} : { fixForReviewTaskId }),
      });
      yield* recordTeamCompletionReceipt(
        scope,
        {
          ...receipt,
          checklistItemId: id,
          status,
          ...(ownerRole === undefined ? {} : { ownerRole }),
        },
        { terminalKey: `${receipt.taskId}:${terminalRunId}:completed` },
      );
      yield* settleTeamDelegatedTask(scope, {
        taskId: receipt.taskId,
        terminalRunId,
        terminalStatus: "completed",
        receiptFinalized: true,
        verbatimSummary: "Done",
      });
      expect((yield* readTeamChecklist(scope)).items[0]?.status).toBe(expected);
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each(["dependency", "child", "partial implementation", "failed implementation"] as const)(
  "handles reviewer settlement blocked by %s",
  (blocker) =>
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const checklistItemId = "review-parent";
      const taskId = receiptForDamageTest.taskId;
      const terminalRunId = RunId.make("run:review-retry");
      const blockedByEvidence =
        blocker === "partial implementation" || blocker === "failed implementation";
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [
          {
            id: checklistItemId,
            text: "Review parent",
            status: "in_progress",
            ...(blocker === "dependency" ? { dependsOn: ["review-prerequisite"] } : {}),
          },
          {
            id: "review-prerequisite",
            text: "Finish prerequisite",
            ...(blocker === "child" ? { parentId: checklistItemId } : {}),
            ...(blocker === "dependency" ? { status: "completed" as const } : {}),
          },
        ],
      });
      if (blocker === "dependency") {
        yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "review-prerequisite",
          status: "pending",
        });
      }
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId,
        childThreadId: ownerA,
        checklistItemId,
        ownerRole: "reviewer",
        baseSha: null,
      });
      yield* recordTeamCompletionReceipt(
        scope,
        {
          ...receiptForDamageTest,
          checklistItemId,
        },
        { terminalKey: `${taskId}:${terminalRunId}:completed` },
      );
      if (blockedByEvidence) {
        yield* recordTeamCompletionReceipt(scope, {
          ...receiptForDamageTest,
          id: "rcpt-review-blocked-by-implementation",
          taskId: NodeId.make("node:review-blocked-by-implementation"),
          checklistItemId,
          ownerRole: "coder",
          status: blocker === "partial implementation" ? "partial" : "failed",
          files: ["feature.ts"],
        });
      }
      const settle = settleTeamDelegatedTask(scope, {
        taskId,
        terminalRunId,
        terminalStatus: "completed",
        verbatimSummary: "PASS\nApproved.",
        receiptFinalized: true,
      });
      if (blockedByEvidence) {
        yield* settle;
        expect(
          (yield* readTeamChecklist(scope)).items.find(({ id }) => id === checklistItemId)?.status,
        ).toBe("in_progress");
        expect(
          (yield* readTeamDelegatedTaskContext(scope, taskId))?.checklistSettledKey,
        ).toBeDefined();
        return;
      }
      const premature = yield* Effect.result(settle);
      expect(premature._tag).toBe("Failure");
      if (premature._tag === "Failure") {
        expect(premature.failure.message).toContain(
          blocker === "child" ? "child subtasks" : "dependencies",
        );
      }
      expect(
        (yield* readTeamDelegatedTaskContext(scope, taskId))?.checklistSettledKey,
      ).toBeUndefined();
      yield* mutateTeamChecklist(scope, {
        action: "update_item",
        id: "review-prerequisite",
        status: "completed",
      });
      yield* settle;
      expect(
        (yield* readTeamChecklist(scope)).items.find(({ id }) => id === checklistItemId)?.status,
      ).toBe("completed");
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
);

it.effect.each(["missing", "digest-mismatched"] as const)(
  "withholds a reviewer PASS for a %s saved patch without affecting other receipts",
  (damage) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scope = yield* teamScratchpadScope(teamThreadId);
      const damagedTask = receiptForDamageTest.taskId;
      const validTask = NodeId.make("node:other-settlement");
      const terminalRunId = RunId.make("run:patch-settlement");
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [
          { id: "damaged-patch", text: "Review damaged evidence", status: "in_progress" },
          { id: "valid-patch", text: "Review valid evidence", status: "in_progress" },
        ],
      });
      for (const [taskId, checklistItemId] of [
        [damagedTask, "damaged-patch"],
        [validTask, "valid-patch"],
      ] as const) {
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId,
          childThreadId: ownerA,
          checklistItemId,
          ownerRole: "reviewer",
          baseSha: null,
          receiptGitBaseline: { state: "pending" },
        });
        yield* recordTeamCompletionReceipt(
          scope,
          { ...receiptForDamageTest, id: `rcpt-${checklistItemId}`, taskId, checklistItemId },
          { patch: `+${checklistItemId}\n`, terminalKey: `${taskId}:${terminalRunId}:completed` },
        );
      }

      const records = yield* listTeamCompletionReceiptRecords(scope, { strict: true });
      const filename = records.find(({ receipt }) => receipt.taskId === damagedTask)?.patchFile;
      if (filename === undefined) throw new Error("Expected an indexed patch");
      const patchPath = path.join(scope.dir, filename);
      if (damage === "missing") {
        yield* fs.remove(patchPath);
      } else {
        yield* fs.writeFileString(patchPath, "+wrong bytes\n");
      }

      expect(yield* listTeamCompletionReceiptRecords(scope, { strict: true })).toEqual(records);
      for (const taskId of [damagedTask, validTask]) {
        yield* settleTeamDelegatedTask(scope, {
          taskId,
          terminalRunId,
          terminalStatus: "completed",
          verbatimSummary: "PASS\nApproved.",
          receiptFinalized: true,
        });
      }
      const checklist = yield* readTeamChecklist(scope);
      expect(checklist.items.find(({ id }) => id === "valid-patch")?.status).toBe("completed");
      expect(checklist.items.find(({ id }) => id === "damaged-patch")?.status).toBe("in_progress");
      expect(
        (yield* readTeamDelegatedTaskContext(scope, damagedTask))?.checklistSettledKey,
      ).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(damagedReceiptStoreLayer)),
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
      const first = yield* approveChecklistCap(scope, {
        checklistItemId: "target",
        expectedRevision: attempt.revision,
        reason,
        reviewIncrement: 2,
        fixIncrement: 1,
      });
      expect(first.revision).not.toBe(attempt.revision);
      expect(first.items[0]).toEqual({
        ...attempt.item,
        capRequest: expect.objectContaining({ status: "approved" }),
        capExtensions: [
          {
            recordedAt,
            reason: reason.trim(),
            reviewIncrement: 2,
            fixIncrement: 1,
          },
        ],
      });

      yield* Effect.all(
        [
          approveChecklistCap(scope, {
            checklistItemId: "target",
            reason: "User approved review only.",
            reviewIncrement: 1,
            fixIncrement: 0,
          }),
          approveChecklistCap(scope, {
            checklistItemId: "target",
            reason: "User approved fixes only.",
            reviewIncrement: 0,
            fixIncrement: 3,
          }),
        ],
        { concurrency: 1 },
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
      const updated = yield* approveChecklistCap(scope, {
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
      expect(afterSet.items.other.capExtensions).toEqual(updated.items[1]?.capExtensions);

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

it.effect.each(["self_granted", "declined"] as const)(
  "preserves %s cap authority across checklist ID restoration",
  (history) =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(teamThreadId);
        const item = { id: "target", text: "Review parser" };
        yield* mutateTeamChecklist(scope, { action: "set", items: [item] });
        const input = { checklistItemId: item.id, reason: "Verify the parser" };
        const first = yield* requestChecklistCapExtension(scope, input, () =>
          Effect.succeed(history === "self_granted"),
        );
        const request = first.items[0]!.capRequest!;
        const decision = {
          threadId: teamThreadId,
          checklistItemId: item.id,
          requestId: request.requestId,
          decision: "decline" as const,
        };
        if (history === "declined") yield* decideChecklistCapExtension(decision);

        for (const remove of ["remove_item", "clear", "set"] as const) {
          yield* mutateTeamChecklist(scope, {
            action: remove,
            id: item.id,
            items: [],
            expectedRevision: (yield* readTeamChecklist(scope)).revision,
          });
          expect((yield* readTeamChecklist(scope)).items).toEqual([]);
          const interim = yield* mutateTeamChecklist(scope, {
            action: "add",
            items: [{ id: "other", text: "Other" }],
          });
          yield* mutateTeamChecklist(scope, {
            action: remove === "remove_item" ? "add" : "set",
            items: [item],
            expectedRevision: interim.revision,
          });
          const restored = (yield* readTeamChecklist(scope)).items.find(
            (entry) => entry.id === item.id,
          );
          expect(restored?.capRequest?.status).toBe(history);
          expect(restored?.capExtensions ?? []).toEqual(
            history === "self_granted" ? [request.grant] : [],
          );
          if (history === "declined") yield* decideChecklistCapExtension(decision);
        }
        const repeat = yield* requestChecklistCapExtension(
          scope,
          { ...input, reason: "Verify a new patch", reviewIncrement: 1, fixIncrement: 0 },
          () => Effect.succeed(true),
        ).pipe(Effect.result);
        if (history === "self_granted") {
          expect(repeat._tag).toBe("Failure");
        } else {
          expect(repeat._tag === "Success" && repeat.success.extension).toBe("awaiting_user");
        }
      }).pipe(
        Effect.provide(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-cap-restore-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    ),
);

it.effect.each(["origin revision", "no revision"] as const)(
  "replays the first self-grant after a sibling edit with %s",
  (retry) =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(teamThreadId);
        const initial = yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            { id: "target", text: "Review parser" },
            { id: "sibling", text: "Review scanner" },
          ],
        });
        let reviewsUsed = 100;
        let fixesUsed = 1;
        const usage = (item: (typeof initial.items)[number]) =>
          Effect.succeed({
            reviews: {
              used: reviewsUsed,
              limit:
                100 +
                (item.capExtensions ?? []).reduce((sum, grant) => sum + grant.reviewIncrement, 0),
            },
            fixes: { used: fixesUsed, limit: 12 },
          });
        const input = {
          checklistItemId: "target",
          reason: "Finish parser review",
          reviewIncrement: 1,
          fixIncrement: 0,
        };
        const proposal = {
          ...input,
          ...(retry === "origin revision" ? { expectedRevision: initial.revision } : {}),
        };
        const first = yield* requestChecklistCapExtension(
          scope,
          proposal,
          () => Effect.succeed(true),
          usage,
        );
        expect(first.extension).toBe("granted");
        const edited = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id: "sibling",
          text: "Review scanner separately",
          expectedRevision: first.revision,
        });
        expect(edited.revision).not.toBe(first.revision);
        const replay = yield* requestChecklistCapExtension(scope, proposal, false, usage);
        expect(replay).toEqual({ ...edited, extension: "granted" });

        fixesUsed += 1;
        const unrelatedUsageReplay = yield* requestChecklistCapExtension(
          scope,
          input,
          false,
          usage,
        );
        expect(unrelatedUsageReplay).toEqual(replay);

        reviewsUsed += 1;
        const pending = yield* requestChecklistCapExtension(scope, input, false, usage);
        expect(pending.extension).toBe("awaiting_user");
        expect(pending.items[0]?.capExtensions).toEqual(first.items[0]?.capExtensions);
        expect(pending.items[0]?.capRequest?.requestId).not.toBe(
          first.items[0]?.capRequest?.requestId,
        );
        expect(yield* requestChecklistCapExtension(scope, input, false, usage)).toEqual(pending);
        const historicalReplay = yield* requestChecklistCapExtension(
          scope,
          { ...input, expectedRevision: initial.revision },
          false,
          usage,
        );
        expect(historicalReplay).toEqual({ ...pending, extension: "granted" });
      }).pipe(
        Effect.provide(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-cap-replay-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    ),
);

it.effect("raises a full item ceiling only by an approved one-fix proposal", () =>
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
      let requestNumber = 0;
      const extend = (checklistItemId: string, expectedRevision?: string) =>
        approveChecklistCap(scope, {
          checklistItemId,
          reason: `Progress on review finding ${++requestNumber}.`,
          reviewIncrement: requestNumber <= 6 ? 1 : 0,
          fixIncrement: requestNumber <= 6 ? 0 : 1,
          expectedRevision,
        });
      for (let i = 0; i < 7; i++) {
        yield* extend("target");
      }
      const { revision } = yield* readTeamChecklist(scope);
      const results = yield* Effect.all(
        [
          extend("target", revision).pipe(Effect.result),
          extend("target", revision).pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      expect(results.map((result) => result._tag).sort()).toEqual(["Failure", "Success"]);
      const failure = results.find((result) => result._tag === "Failure");
      expect(failure?.failure.code).toBe("invalid_request");
      const overage = yield* requestChecklistCapExtension(
        scope,
        {
          checklistItemId: "target",
          reason: "Request two more fixes",
          reviewIncrement: 0,
          fixIncrement: 2,
        },
        false,
      ).pipe(Effect.flip);
      expect(overage.message).toContain("maximum of 8 cap extensions");
      const persisted = yield* readTeamChecklist(scope);
      expect(persisted).toEqual(results.find((result) => result._tag === "Success")?.success);
      expect(persisted.items[0]?.capExtensions).toHaveLength(8);
      const input = {
        checklistItemId: "target",
        reason: "Apply one remaining parser fix",
        reviewIncrement: 0,
        fixIncrement: 1,
        expectedRevision: persisted.revision,
      };
      let fixesUsed = 6;
      const usage = (item: (typeof persisted.items)[number]) =>
        Effect.succeed({
          reviews: { used: 6, limit: 12 },
          fixes: {
            used: fixesUsed,
            limit:
              4 + (item.capExtensions ?? []).reduce((sum, grant) => sum + grant.fixIncrement, 0),
          },
        });
      const propose = requestChecklistCapExtension(scope, input, () => Effect.succeed(true), usage);
      const retryWithoutRevision = requestChecklistCapExtension(
        scope,
        { ...input, expectedRevision: undefined },
        false,
        usage,
      );
      const [pending, duplicate] = yield* Effect.all([propose, propose], { concurrency: 2 });
      expect(duplicate).toEqual(pending);
      const request = pending.items[0]!.capRequest!;
      expect(request.status).toBe("pending");
      expect(request.allowance?.extensions).toEqual({ used: 8, limit: 8, proposedLimit: 9 });
      expect(pending.items[0]?.capExtensionLimit).toBeUndefined();
      expect(pending.items[0]?.capExtensions).toEqual(persisted.items[0]?.capExtensions);
      const approve = {
        threadId: scope.teamThreadId,
        checklistItemId: "target",
        requestId: request.requestId,
        decision: "approve" as const,
      };
      const [continuation, replay] = yield* Effect.all(
        [decideChecklistCapExtension(approve, usage), decideChecklistCapExtension(approve, usage)],
        { concurrency: 2 },
      );
      expect(continuation).toMatchObject({ ...request, status: "approved" });
      expect(replay).toEqual(continuation);
      yield* confirmChecklistCapContinuation(scope, request);
      const approved = yield* readTeamChecklist(scope);
      expect(approved.items[0]?.capExtensions).toEqual([
        ...persisted.items[0]!.capExtensions!,
        request.grant,
      ]);
      expect(yield* propose).toMatchObject({ extension: "granted" });
      expect(yield* readTeamChecklist(scope)).toEqual(approved);
      expect(yield* retryWithoutRevision).toMatchObject({ extension: "granted" });
      expect(yield* readTeamChecklist(scope)).toEqual(approved);
      fixesUsed = 7;
      const next = yield* retryWithoutRevision;
      expect(next.extension).toBe("awaiting_user");
      expect(yield* retryWithoutRevision).toEqual(next);
      const nextRequest = next.items[0]!.capRequest!;
      expect(nextRequest.requestId).not.toBe(request.requestId);
      expect(nextRequest.status).toBe("pending");
      expect(nextRequest.allowance).toEqual({
        extensions: { used: 9, limit: 9, proposedLimit: 10 },
        reviews: { used: 6, limit: 12, proposedLimit: 12 },
        fixes: { used: 7, limit: 7, proposedLimit: 8 },
      });
      expect(next.items[0]?.capExtensionLimit).toBe(9);
      expect(next.items[0]?.capExtensions).toHaveLength(9);
      const decline = {
        ...approve,
        requestId: nextRequest.requestId,
        decision: "decline" as const,
      };
      expect(yield* decideChecklistCapExtension(decline)).toBeUndefined();
      expect(yield* decideChecklistCapExtension(decline)).toBeUndefined();
      const declined = yield* readTeamChecklist(scope);
      expect(declined.items[0]?.capExtensionLimit).toBe(9);
      expect(declined.items[0]?.capExtensions).toEqual(approved.items[0]?.capExtensions);

      const stale = yield* requestChecklistCapExtension(
        scope,
        { ...input, expectedRevision: declined.revision, reason: "Fix on previous scope" },
        false,
      );
      yield* mutateTeamChecklist(scope, {
        action: "update_item",
        id: "other",
        status: "blocked",
        blockedReason: "Waiting for the parser fix",
      });
      yield* decideChecklistCapExtension({
        ...approve,
        requestId: stale.items[0]!.capRequest!.requestId,
      }).pipe(Effect.flip);
      const afterEdit = yield* readTeamChecklist(scope);
      expect(afterEdit.items[0]?.capRequest?.status).toBe("stale");
      expect(afterEdit.items[0]?.capExtensionLimit).toBe(9);
      expect(afterEdit.items[0]?.capExtensions).toEqual(approved.items[0]?.capExtensions);
      expect(yield* propose).toMatchObject({ extension: "granted" });
      yield* decideChecklistCapExtension(approve);
      expect(yield* readTeamChecklist(scope)).toEqual(afterEdit);
      const renewed = yield* requestChecklistCapExtension(
        scope,
        { ...input, expectedRevision: afterEdit.revision, reason: "Fix on revised scope" },
        false,
      );
      yield* decideChecklistCapExtension({
        ...approve,
        requestId: renewed.items[0]!.capRequest!.requestId,
      });
      const extendedAgain = yield* readTeamChecklist(scope);
      expect(extendedAgain.items[0]?.capExtensionLimit).toBe(10);
      expect(extendedAgain.items[0]?.capExtensions).toHaveLength(10);
      expect(extendedAgain.items[1]).toEqual(afterEdit.items[1]);

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const metaPath = path.join(scope.dir, "checklist-meta.json");
      const oldSidecar = JSON.parse(yield* fs.readFileString(metaPath)) as {
        items: Record<string, { capDecisionReceipts: Record<string, unknown> }>;
      };
      oldSidecar.items.target!.capDecisionReceipts[approve.requestId] = "approved";
      yield* fs.writeFileString(metaPath, JSON.stringify(oldSidecar));
      expect(yield* decideChecklistCapExtension(approve)).toBeUndefined();
      expect((yield* readTeamChecklist(scope)).items[0]?.capExtensions).toHaveLength(10);
    }).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-team-store-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  ),
);

it.effect("confirming a continuation does not expire another item's pending approval", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [
          { id: "first", text: "Fix the parser" },
          { id: "second", text: "Fix the tokenizer" },
        ],
      });
      const propose = (checklistItemId: string) =>
        requestChecklistCapExtension(
          scope,
          { checklistItemId, reason: "Remaining finding", reviewIncrement: 0, fixIncrement: 1 },
          false,
        );
      const approve = (request: ChecklistCapRequest) =>
        decideChecklistCapExtension({
          threadId: request.threadId,
          checklistItemId: request.checklistItemId,
          requestId: request.requestId,
          decision: "approve",
        });
      const first = (yield* propose("first")).items[0]!.capRequest!;
      yield* approve(first);
      const second = (yield* propose("second")).items[1]!.capRequest!;
      yield* confirmChecklistCapContinuation(scope, first);
      const refreshed = yield* readTeamChecklist(scope);
      expect(refreshed.items[0]?.capRequest?.continuationPending).toBeUndefined();
      expect(refreshed.items[1]?.capRequest).toEqual(second);
      expect(yield* approve(second)).toMatchObject({
        requestId: second.requestId,
        status: "approved",
      });
    }).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-cap-delivery-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  ),
);

it.effect("binds decisions to the proposed item, amounts and state across replays", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [
          { id: "target", text: "Verify parser" },
          { id: "other", text: "Other" },
        ],
      });
      const input = {
        checklistItemId: "target",
        reviewIncrement: 1,
        fixIncrement: 0,
        reason: "Verify final patch",
      };
      const before = yield* readTeamChecklist(scope);
      const overCap = yield* requestChecklistCapExtension(
        scope,
        { ...input, reviewIncrement: 7, fixIncrement: 1 },
        false,
      ).pipe(Effect.result);
      expect(overCap._tag).toBe("Failure");
      expect(yield* readTeamChecklist(scope)).toEqual(before);
      const propose = requestChecklistCapExtension(
        scope,
        { ...input, expectedRevision: before.revision },
        false,
      );
      const [a, b] = yield* Effect.all([propose, propose], { concurrency: 2 });
      expect(a).toEqual(b);
      const request = a.items[0]!.capRequest!;
      const approve = {
        threadId: teamThreadId,
        checklistItemId: "target",
        requestId: request.requestId,
        decision: "approve" as const,
      };
      for (const wrong of [
        { ...approve, threadId: ownerA },
        { ...approve, checklistItemId: "other" },
        { ...approve, requestId: "absent" },
      ]) {
        expect((yield* decideChecklistCapExtension(wrong).pipe(Effect.result))._tag).toBe(
          "Failure",
        );
      }
      expect(
        (yield* requestChecklistCapExtension(scope, { ...input, reviewIncrement: 100 }, false).pipe(
          Effect.result,
        ))._tag,
      ).toBe("Failure");
      const conflict = yield* Effect.all(
        [
          decideChecklistCapExtension(approve).pipe(Effect.result),
          decideChecklistCapExtension({ ...approve, decision: "decline" }).pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      expect(conflict.map((result) => result._tag).sort()).toEqual(["Failure", "Success"]);
      const settled = (yield* readTeamChecklist(scope)).items[0]!;
      const accepted = settled.capRequest!.status === "approved";
      expect(settled.capExtensions ?? []).toEqual(accepted ? [request.grant] : []);
      if (accepted) yield* confirmChecklistCapContinuation(scope, request);
      const second = yield* requestChecklistCapExtension(
        scope,
        { ...input, reason: "Verify a new patch" },
        false,
      );
      yield* decideChecklistCapExtension({
        ...approve,
        decision: accepted ? "approve" : "decline",
      });
      const decision = { ...approve, requestId: second.items[0]!.capRequest!.requestId };
      yield* mutateTeamChecklist(scope, {
        action: "update_item",
        id: "other",
        text: "Scope changed",
      });
      expect((yield* decideChecklistCapExtension(decision).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect((yield* readTeamChecklist(scope)).items[0]?.capRequest?.status).toBe("stale");
      const third = yield* requestChecklistCapExtension(
        scope,
        { ...input, reason: "Verify the revised patch" },
        false,
      );
      const thirdDecision = {
        ...approve,
        requestId: third.items[0]!.capRequest!.requestId,
        decision: "decline" as const,
      };
      yield* decideChecklistCapExtension(thirdDecision);
      yield* decideChecklistCapExtension(thirdDecision);
      expect((yield* readTeamChecklist(scope)).items[0]?.capExtensions ?? []).toEqual(
        accepted ? [request.grant] : [],
      );
      yield* mutateTeamChecklist(scope, { action: "remove_item", id: "target" });
      yield* mutateTeamChecklist(scope, {
        action: "add_item",
        id: "target",
        text: "New parser task",
      });
      expect((yield* decideChecklistCapExtension(thirdDecision).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
    }).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-cap-decisions-" }).pipe(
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
      const extend = (reason: string, reviewIncrement: number, fixIncrement: number) =>
        approveChecklistCap(scope, {
          checklistItemId: "target",
          reason,
          reviewIncrement,
          fixIncrement,
        });
      for (let i = 0; i < 8; i++) {
        yield* extend(`Review finding ${i} resolved.`, i < 6 ? 1 : 0, i < 6 ? 0 : 1);
      }
      const metaPath = path.join(scope.dir, "checklist-meta.json");
      const valid = yield* fs.readFileString(metaPath);
      const corrupt = valid.replace('"reason": "Review finding 0 resolved."', '"reason": ""');
      expect(corrupt).not.toBe(valid);
      yield* fs.writeFileString(metaPath, corrupt);
      const before = yield* fs.readFile(metaPath);

      const result = yield* extend("Ninth grant.", 0, 1).pipe(Effect.result);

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
          approveChecklistCap(scope, { ...grant, reason: " \t " }),
          approveChecklistCap(scope, { ...grant, checklistItemId: "missing" }),
          approveChecklistCap(scope, { ...grant, expectedRevision: "stale" }),
          approveChecklistCap(scope, { ...grant, reviewIncrement: 1.5 }),
          approveChecklistCap(scope, { ...grant, fixIncrement: -1 }),
          approveChecklistCap(scope, { ...grant, reviewIncrement: 101 }),
          approveChecklistCap(scope, { ...grant, reviewIncrement: -1 }),
          approveChecklistCap(scope, { ...grant, fixIncrement: 7 }),
          approveChecklistCap(scope, { ...grant, reviewIncrement: 0, fixIncrement: 0 }),
        ],
        Effect.exit,
      );
      expect(results.every(Exit.isFailure)).toBe(true);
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
      const receiptWorktree = {
        kind: "reused" as const,
        root: "/checkouts/feature",
        gitDir: "/repo/.git/worktrees/feature",
        directoryIdentity: "root/git",
        commonDir: "/repo/.git",
      };
      const ordinary = {
        ...fix,
        taskId: NodeId.make("node:ordinary-task"),
        fixForReviewTaskId: null,
        receiptWorktree,
        receiptGitBaseline: { state: "pending" as const },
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
      const captured = {
        ...ordinary,
        receiptGitBaseline: {
          state: "captured" as const,
          root: receiptWorktree.root,
          gitDir: receiptWorktree.gitDir,
          commonDir: receiptWorktree.commonDir,
          directoryIdentity: receiptWorktree.directoryIdentity,
          head: "a".repeat(40),
          entries: [{ path: "src/setup.ts", fingerprint: "b".repeat(64) }],
        },
      };
      yield* recordTeamDelegatedTaskContext(scope, captured);
      expect(yield* readTeamDelegatedTaskContext(scope, ordinary.taskId)).toStrictEqual(captured);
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

it.effect("keeps an unsealed worktree owner in delegation history after pruning", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* teamScratchpadScope(teamThreadId);
      const owner = {
        taskId: NodeId.make("node:unsealed-worktree-owner"),
        childThreadId: ownerA,
        baseSha: "a".repeat(40),
        receiptGitBaseline: {
          state: "captured" as const,
          root: "/checkout",
          gitDir: "/repo/.git/worktrees/checkout",
          commonDir: "/repo/.git",
          directoryIdentity: "root/git/common",
          head: "a".repeat(40),
          entries: [],
        },
      };
      yield* recordTeamDelegatedTaskContext(scope, owner);
      yield* recordTeamCompletionReceipt(
        scope,
        decodeCompletionReceiptSummary({
          id: "rcpt-unsealed",
          taskId: owner.taskId,
          childThreadId: ownerA,
          baseSha: owner.baseSha,
          headSha: owner.baseSha,
          root: "/checkout",
          files: [],
          additions: 0,
          deletions: 0,
          status: "passed",
          checks: [],
          completedAt: "2026-11-23T00:00:00.000Z",
        }),
        { terminalKey: "terminal", patch: "" },
      );
      for (let index = 0; index < 201; index++) {
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make(`node:newer-${index}`),
          childThreadId: ownerB,
          baseSha: null,
        });
      }
      expect(yield* readTeamDelegatedTaskContext(scope, owner.taskId)).toStrictEqual(owner);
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
          checklistItemId: "session",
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
          checklistItemId: "session",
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
          checklistItemId: "session",
          author: "Inspector",
          heading: "Billing root fact",
          note: "Auth token proxy in repo-b uses separate signing key.",
          kind: "verified_fact",
          scope: "project",
          root: rootB,
          files: ["src/billing.ts"],
        }).pipe(Effect.provide(configLayer));
        expect(rootBFact.deduplicated).toBe(false);
        const linked = queryScratchpadRelevant(scope, {
          checklistItemId: "session",
          root: rootA,
          query: "auth token",
        }).pipe(Effect.provide(configLayer));
        expect((yield* linked).entries.map((entry) => entry.metadata?.id)).toEqual([fact1.entryId]);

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
        expect((yield* linked).entries).toHaveLength(0);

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
            finalEditEpoch: 1,
            checks: [
              {
                source: "test",
                editEpoch: 1,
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
  "rejects a second overlapping block reservation in warn mode while keeping warn overlaps, renewals, and release",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-store-block-block-" });
        const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const reserve = (input: Parameters<typeof reserveTeamFiles>[1]) =>
          reserveTeamFiles(scope, { conflictMode: "warn", ...input }).pipe(
            Effect.provide(configLayer),
          );

        const resA = yield* reserve({
          ownerThreadId: ownerA,
          ownerLabel: "Coder A",
          root: "/workspace/repo",
          files: ["src/auth.ts"],
          mode: "block",
        });
        expect(resA.reservation.mode).toBe("block");

        const renewedA = yield* reserve({
          ownerThreadId: ownerA,
          root: "/workspace/repo",
          files: ["src/auth.ts"],
          mode: "block",
          ttlMinutes: 30,
        });
        expect(renewedA.reservation.id).toBe(resA.reservation.id);

        // A warn reservation over A's block cannot lock A out, so it succeeds with an overlap warning.
        const warnB = yield* reserve({
          ownerThreadId: ownerB,
          ownerLabel: "Coder B",
          root: "/workspace/repo",
          files: ["src"],
          mode: "warn",
        });
        expect(warnB.reservation.mode).toBe("warn");
        expect(warnB.overlaps.map((overlap) => overlap.reservation.id)).toEqual([
          resA.reservation.id,
        ]);

        // Two block reservations on one file would make each owner's writes fail, so B is rejected.
        const blockedB = yield* Effect.exit(
          reserve({
            ownerThreadId: ownerB,
            ownerLabel: "Coder B",
            root: "/workspace/repo",
            files: ["src/auth.ts"],
            mode: "block",
          }),
        );
        expect(Exit.isFailure(blockedB)).toBe(true);
        if (Exit.isFailure(blockedB)) {
          const rendered = String(Cause.squash(blockedB.cause));
          expect(rendered).toContain("reservation_conflict");
          expect(rendered).toContain(resA.reservation.id);
        }
        const upgradedB = yield* Effect.exit(
          reserve({
            ownerThreadId: ownerB,
            reservationId: warnB.reservation.id,
            root: "/workspace/repo",
            files: ["src"],
            mode: "block",
          }),
        );
        expect(Exit.isFailure(upgradedB)).toBe(true);

        const afterReject = yield* listTeamReservations(scope).pipe(Effect.provide(configLayer));
        expect(
          afterReject.map((reservation) => [reservation.ownerThreadId, reservation.mode]),
        ).toEqual([
          [ownerA, "block"],
          [ownerB, "warn"],
        ]);

        // A disjoint block reservation is unaffected.
        const disjointB = yield* reserve({
          ownerThreadId: ownerB,
          root: "/workspace/repo",
          files: ["src/other.ts"],
          mode: "block",
        });
        expect(disjointB.reservation.mode).toBe("block");

        // Once A releases, B may hold the block reservation.
        const releasedA = yield* releaseTeamReservation(scope, {
          callerThreadId: ownerA,
          reservationId: resA.reservation.id,
        }).pipe(Effect.provide(configLayer));
        expect(releasedA.released).toBe(true);
        const blockB = yield* reserve({
          ownerThreadId: ownerB,
          root: "/workspace/repo",
          files: ["src/auth.ts"],
          mode: "block",
        });
        expect(blockB.reservation.mode).toBe("block");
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
          receiptFinalized: "not_applicable",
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
        const countingLayer = configLayer.pipe(
          Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, countingFs)),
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
            finalEditEpoch: 1,
            checks: [{ source: "test", editEpoch: 1, exitCode: 0, errorCount: 0, warningCount: 0 }],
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
          receiptFinalized: "not_applicable",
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
          receiptFinalized: "not_applicable",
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

it.effect("claims an unclaimed in-progress item only for a fresh delegation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-pad-unclaimed-" });
      const configLayer = ServerConfig.ServerConfig.layerTest(repoDir, path.join(repoDir, "state"));
      yield* Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(ThreadId.make("thread:team-unclaimed"));
        const id = "item-unclaimed";
        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [{ id, text: "Ready to claim", status: "in_progress" }],
        });

        yield* claimChecklistItemForDelegation(scope, {
          id,
          claimToken: "repair",
          repairOnly: true,
        });
        const [unclaimed] = (yield* readTeamChecklist(scope)).items;
        expect(unclaimed?.status).toBe("in_progress");
        expect(unclaimed?.claim).toBeUndefined();

        yield* claimChecklistItemForDelegation(scope, { id, claimToken: "first" });
        expect((yield* readTeamChecklist(scope)).items[0]?.claim).toBe("first");
        const error = yield* claimChecklistItemForDelegation(scope, {
          id,
          claimToken: "second",
        }).pipe(Effect.flip);
        expect(error.code).toBe("invalid_request");
        expect(error.message).toContain("already in progress");
      }).pipe(Effect.provide(configLayer));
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
            finalEditEpoch: 1,
            checks: [{ source: "test", editEpoch: 1, exitCode: 0, errorCount: 0, warningCount: 0 }],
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

it.effect(
  "round-trips aborted_before_release and read_only receipt baselines and prunes only settled entries",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
          prefix: "ec-team-store-ro-aborted-",
        }).pipe(Layer.provideMerge(NodeServices.layer));
        const scope = yield* teamScratchpadScope(teamThreadId).pipe(Effect.provide(configLayer));
        const inheritedWorktree = {
          kind: "inherited" as const,
          root: "/checkout",
          gitDir: "/repo/.git/worktrees/checkout",
          commonDir: "/repo/.git",
          directoryIdentity: "root/git/common",
        };
        const roActive = {
          taskId: NodeId.make("node:ro-active"),
          childThreadId: ownerA,
          baseSha: "a".repeat(40),
          receiptGitBaseline: { state: "read_only" as const },
          receiptWorktree: inheritedWorktree,
        };
        const aborted = {
          taskId: NodeId.make("node:aborted-pre-release"),
          childThreadId: ownerA,
          baseSha: "a".repeat(40),
          receiptGitBaseline: { state: "aborted_before_release" as const },
          receiptWorktree: inheritedWorktree,
        };
        const roDone = {
          taskId: NodeId.make("node:ro-done"),
          childThreadId: ownerB,
          baseSha: "a".repeat(40),
          receiptGitBaseline: { state: "read_only" as const },
          receiptWorktree: inheritedWorktree,
          receiptFinalizedKey: "node:ro-done:run:1:completed",
        };

        expect(requiresWorktreeReceiptPatch(undefined)).toBe(false);
        expect(requiresWorktreeReceiptPatch(roActive)).toBe(false);
        expect(requiresWorktreeReceiptPatch({ ...roActive, receiptSealed: true })).toBe(true);
        expect(requiresWorktreeReceiptPatch(aborted)).toBe(false);
        expect(requiresWorktreeReceiptPatch({ ...aborted, receiptSealed: true })).toBe(true);
        expect(
          requiresWorktreeReceiptPatch({
            ...roActive,
            receiptGitBaseline: { state: "pending" },
          }),
        ).toBe(true);
        expect(
          requiresWorktreeReceiptPatch({
            receiptWorktree: inheritedWorktree,
          }),
        ).toBe(true);

        yield* Effect.gen(function* () {
          yield* recordTeamDelegatedTaskContext(scope, roActive);
          yield* recordTeamDelegatedTaskContext(scope, aborted);
          yield* recordTeamDelegatedTaskContext(scope, roDone);

          expect(yield* readTeamDelegatedTaskContext(scope, roActive.taskId)).toStrictEqual(
            roActive,
          );
          expect(yield* readTeamDelegatedTaskContext(scope, aborted.taskId)).toStrictEqual(aborted);
          expect(yield* readTeamDelegatedTaskContext(scope, roDone.taskId)).toStrictEqual(roDone);

          for (let index = 0; index < 405; index += 1) {
            yield* recordTeamDelegatedTaskContext(scope, {
              taskId: NodeId.make(`node:settled-fill-${index}`),
              childThreadId: ownerB,
              baseSha: null,
            });
          }

          expect(yield* readTeamDelegatedTaskContext(scope, roActive.taskId)).toStrictEqual(
            roActive,
          );
          expect(yield* readTeamDelegatedTaskContext(scope, aborted.taskId)).toBeUndefined();
          expect(yield* readTeamDelegatedTaskContext(scope, roDone.taskId)).toBeUndefined();
        }).pipe(Effect.provide(configLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  ["a plain read", {}],
  ["a ranked query", { query: "boundary" }],
  ["a kind filter", { kind: "note" }],
] as const)("excludes the entry stamped exactly at 'since' on %s of indexed notes", ([, filter]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "team-store-since-" });
      const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
      yield* Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(teamThreadId);
        const first = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Coder",
          note: "boundary note one",
          kind: "note",
        });
        yield* TestClock.adjust(Duration.minutes(1));
        const second = yield* mutateTeamScratchpad(scope, {
          action: "append",
          author: "Coder",
          note: "boundary note two",
          kind: "note",
        });
        const all = yield* readTeamScratchpadNotes(scope, { kind: "note" });
        const firstTs = all.entries?.find((entry) => entry.metadata?.id === first.entryId);
        expect(firstTs?.timestampMs).toBeDefined();

        const since = DateTime.formatIso(DateTime.makeUnsafe(firstTs!.timestampMs!));
        const page = yield* readTeamScratchpadNotes(scope, { ...filter, since });
        expect(page.notes).not.toContain("boundary note one");
        expect(page.notes).toContain("boundary note two");
        if (page.entries !== undefined) {
          expect(page.entries.map((entry) => entry.metadata?.id)).toEqual([second.entryId]);
        }
      }).pipe(Effect.provide(configLayer));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
