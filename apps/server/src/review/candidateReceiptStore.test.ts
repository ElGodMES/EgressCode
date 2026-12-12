import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CompletionReceiptSummary,
  NodeId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import {
  adoptHistoricalChecklistCandidateSource,
  claimChecklistItemForDelegation,
  mutateTeamChecklist,
  readChecklistSourceDirectory,
  readTeamCandidateIndex,
  readTeamChecklist,
  readTeamDelegatedTaskContext,
  recordChecklistVerificationAttempt,
  recordTeamCompletionReceipt,
  recordTeamDelegatedTaskContext,
  settleTeamDelegatedTask,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import {
  appendCandidateAttempt,
  candidatePolicyHash,
  candidateSha256,
  readCandidateArtifact,
  readCandidateReceipt,
  readCandidateAttempts,
} from "./candidateReceiptStore.ts";

const decodeCompletionReceiptSummary = Schema.decodeUnknownSync(CompletionReceiptSummary);

const policyHashForText = (
  binding: Pick<
    Parameters<typeof candidatePolicyHash>[0],
    "checklistItemId" | "root" | "sourceDirectoryId" | "baseCommit" | "command"
  >,
  teamThreadId: ThreadId,
  text: string,
) => candidatePolicyHash({ ...binding, text, teamThreadId, configuredRoot: binding.root });

const fixture = Effect.fn("CandidateReceiptStoreTest.fixture")(function* (
  action: "add" | "add_item" = "add",
  suppliedId?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const teamThreadId = ThreadId.make("candidate-test-owner");
  const openScope = () =>
    teamScratchpadScope(teamThreadId).pipe(
      Effect.provide(ServerConfig.ServerConfig.layerTest(root, root)),
    );
  const scope = yield* openScope();
  const baseCommit = "a".repeat(40);
  const command = "check --pinned";
  const item = { text: "Disposable candidate", root, baseSha: baseCommit, verifyCmd: command };
  const authorizedCandidateRoots = new Map([[root, root]]);
  const input =
    action === "add_item"
      ? { action, ...item, id: suppliedId, authorizedCandidateRoots }
      : { action, items: [{ ...item, id: suppliedId }], authorizedCandidateRoots };
  const checklist = yield* mutateTeamChecklist(scope, input);
  const checklistItemId = TrimmedNonEmptyString.make(checklist.items[0]!.id);
  const physical = (yield* readChecklistSourceDirectory(root))!;
  const policyHash = candidatePolicyHash({
    teamThreadId,
    checklistItemId,
    configuredRoot: root,
    root,
    sourceDirectoryId: physical.directoryId,
    baseCommit,
    command,
    text: item.text,
  });
  const binding = {
    checklistItemId,
    callerThreadId: teamThreadId,
    authority: "select-and-replay" as const,
    root,
    sourceDirectoryId: physical.directoryId,
    baseCommit,
    command,
    policyHash,
  };
  const bytes = new TextEncoder().encode("full check output\n");
  const digest = candidateSha256(bytes);
  const attempt = {
    attemptId: "candidate-run-1",
    expectedSelectedReceiptId: null,
    status: "passed" as const,
    inputId: "b".repeat(64),
    commit: "c".repeat(40),
    tree: "d".repeat(40),
    profileDigest: "e".repeat(64),
    verifierDigest: "f".repeat(64),
    checks: { verify_cmd: { output: digest } },
    checkStatuses: { verify_cmd: "passed" as const },
    artifacts: new Map([[digest, bytes]]),
  };
  return { scope, openScope, binding, attempt, digest, bytes };
});

it.effect("selects the first candidate for an authorized add_item after reopening", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { openScope, binding, attempt } = yield* fixture("add_item", "caller-id");
      expect(binding.checklistItemId).not.toBe("caller-id");

      const reopened = yield* openScope();
      const selected = yield* appendCandidateAttempt(reopened, binding, attempt);
      const id = binding.checklistItemId;
      const index = yield* readTeamCandidateIndex(reopened, id);
      expect(index?.selectedReceiptId).toBe(selected.receipt.id);
      expect(yield* readCandidateReceipt(reopened, id, selected.receipt.id)).toEqual(selected);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not mint candidate source proof for a caller-supplied item ID", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { openScope, binding, attempt } = yield* fixture("add", "caller-id");
      expect(binding.checklistItemId).toBe("caller-id");

      const reopened = yield* openScope();
      const failure = yield* Effect.flip(appendCandidateAttempt(reopened, binding, attempt));
      expect(failure.message).toBe("Candidate binding no longer matches the checklist item.");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("archives failures and durably commits exactly one selected attempt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, binding, attempt, digest, bytes } = yield* fixture();
      for (let index = 0; index < 32; index++) {
        yield* recordChecklistVerificationAttempt(scope, {
          id: binding.checklistItemId,
          passed: false,
          evidence: {
            kind: "test",
            passed: false,
            summary: `old failure ${index}`,
            recordedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      expect(
        yield* Effect.flip(
          appendCandidateAttempt(scope, { ...binding, policyHash: "0".repeat(64) }, attempt),
        ),
      ).toBeDefined();
      expect(
        yield* Effect.flip(
          appendCandidateAttempt(scope, binding, { ...attempt, artifacts: new Map() }),
        ),
      ).toBeDefined();

      const writes = yield* Effect.all(
        [
          Effect.result(appendCandidateAttempt(scope, binding, attempt)),
          Effect.result(
            appendCandidateAttempt(scope, binding, { ...attempt, attemptId: "racing-run" }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      expect(writes.filter(Result.isSuccess)).toHaveLength(1);
      const winner = writes[0]!;
      const winningAttempt = Result.isSuccess(winner)
        ? attempt
        : { ...attempt, attemptId: "racing-run" };
      const first = (yield* readCandidateAttempts(scope, binding.checklistItemId)).attempts[0]!;
      const retry = yield* appendCandidateAttempt(scope, binding, winningAttempt);
      expect(first).toEqual(retry);
      const receiptId = first.receipt.id;
      expect(yield* readCandidateReceipt(scope, binding.checklistItemId, receiptId)).toEqual(first);
      expect(yield* readCandidateReceipt(scope, "different-item", receiptId)).toBeUndefined();
      expect(first.policyHash).toBe(binding.policyHash);
      expect(first.manifest.sourceDirectoryId).toBe(binding.sourceDirectoryId);
      expect(
        Array.from(yield* readCandidateArtifact(scope, binding.checklistItemId, receiptId, digest)),
      ).toEqual(Array.from(bytes));
      const archived = (yield* readCandidateAttempts(scope, binding.checklistItemId)).priorEvidence;
      expect(archived).toHaveLength(33);
      expect(archived[32]).toMatchObject({ kind: "diff_verified", candidateReceiptId: receiptId });
      expect(
        yield* Effect.flip(
          appendCandidateAttempt(scope, binding, { ...winningAttempt, commit: "1".repeat(40) }),
        ),
      ).toBeDefined();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.writeFileString(path.join(scope.dir, `candidate-object-${digest}`), "tampered");
      expect(
        yield* Effect.flip(readCandidateReceipt(scope, binding.checklistItemId, receiptId)),
      ).toBeDefined();
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const failPublication = (fs: FileSystem.FileSystem, filePath: string): FileSystem.FileSystem => ({
  ...fs,
  rename: (from, to) =>
    to === filePath
      ? Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "rename",
            pathOrDescriptor: to,
            description: "Injected publication failure",
          }),
        )
      : fs.rename(from, to),
});

it.effect(
  "ignores sealed objects after sidecar publication fails and links them once on retry",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, openScope, binding, attempt, digest } = yield* fixture();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sidecar = path.join(scope.dir, "checklist-meta.json");
        const previousIndex = yield* fs.readFileString(sidecar);
        const failed = {
          ...attempt,
          status: "failed" as const,
          checkStatuses: { verify_cmd: "failed" as const },
        };
        const failure = yield* appendCandidateAttempt(scope, binding, failed).pipe(
          Effect.provideService(FileSystem.FileSystem, failPublication(fs, sidecar)),
          Effect.flip,
        );
        expect(failure.message).toContain("publish");
        expect(yield* fs.readFileString(sidecar)).toBe(previousIndex);
        expect(yield* fs.exists(path.join(scope.dir, `candidate-object-${digest}`))).toBe(true);
        const restarted = yield* openScope();
        const id = binding.checklistItemId;
        expect((yield* readCandidateAttempts(restarted, id)).attempts).toEqual([]);
        const retry = yield* appendCandidateAttempt(restarted, binding, failed);
        expect((yield* readCandidateAttempts(restarted, id)).attempts).toEqual([retry]);
        expect((yield* readTeamChecklist(restarted)).items[0]!.verificationRetryCount).toBe(1);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["update_item", "set"] as const)(
  "receipt regression: %s preserves the first failure past the visible history limit and restart",
  (action) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, openScope, binding } = yield* fixture();
        const evidence = Array.from({ length: 301 }, (_, index) => ({
          kind: "test" as const,
          passed: false,
          summary: `original failure ${index}`,
          recordedAt: "2026-01-01T00:00:00.000Z",
        }));
        const id = binding.checklistItemId;
        const initial = yield* mutateTeamChecklist(scope, {
          action: "update_item",
          id,
          verificationEvidence: evidence.slice(0, 1),
        });
        const batch = evidence.slice(1);
        if (action === "set") {
          yield* mutateTeamChecklist(scope, {
            action,
            expectedRevision: initial.revision,
            items: [{ ...initial.items[0]!, verificationEvidence: batch }],
          });
        } else {
          yield* mutateTeamChecklist(scope, { action, id, verificationEvidence: batch });
        }
        const restarted = yield* openScope();
        const visible = (yield* readTeamChecklist(restarted)).items[0]!.verificationEvidence;
        expect(visible).toHaveLength(300);
        expect(visible).not.toContainEqual(evidence[0]);
        const archived = (yield* readCandidateAttempts(restarted, id)).priorEvidence;
        expect(archived).toHaveLength(301);
        expect(archived[0]).toEqual(evidence[0]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("receipt regression: retry releases the claim after the sidecar committed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, openScope, binding, attempt } = yield* fixture();
      const id = binding.checklistItemId;
      const fs = yield* FileSystem.FileSystem;
      yield* claimChecklistItemForDelegation(scope, { id, claimToken: "claim-before-trip" });
      const failure = {
        ...attempt,
        status: "failed" as const,
        rootErrorSignature: "same root error",
        checkStatuses: { verify_cmd: "failed" as const },
      };
      const makeAttempt = (attemptId: string, expectedSelectedReceiptId: string | null) => ({
        ...failure,
        attemptId,
        expectedSelectedReceiptId,
      });
      const first = yield* appendCandidateAttempt(scope, binding, makeAttempt("failure-1", null));
      const second = yield* appendCandidateAttempt(
        scope,
        binding,
        makeAttempt("failure-2", first.receipt.id),
      );
      const trip = makeAttempt("failure-3", second.receipt.id);
      const before = yield* fs.readFileString(scope.checklistPath);
      const writeFailure = yield* appendCandidateAttempt(scope, binding, trip).pipe(
        Effect.provideService(FileSystem.FileSystem, failPublication(fs, scope.checklistPath)),
        Effect.flip,
      );
      expect(writeFailure.message).toContain("publish");
      const restarted = yield* openScope();
      const journal = yield* readCandidateAttempts(restarted, id);
      expect(journal.attempts).toHaveLength(3);
      expect(yield* fs.readFileString(restarted.checklistPath)).toBe(before);
      const committedItem = (yield* readTeamChecklist(restarted)).items[0]!;
      expect(committedItem).toMatchObject({ status: "blocked", verificationRetryCount: 3 });
      expect(committedItem.claim).toBeUndefined();
      const retry = yield* appendCandidateAttempt(restarted, binding, trip);
      expect(retry).toEqual(journal.attempts[2]);
      expect(yield* fs.readFileString(restarted.checklistPath)).not.toContain("claim-before-trip");
      const item = (yield* readTeamChecklist(restarted)).items[0]!;
      expect(item).toMatchObject({ status: "blocked", verificationRetryCount: 3 });
      expect(item.claim).toBeUndefined();
      expect((yield* readCandidateAttempts(restarted, id)).attempts).toHaveLength(3);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const assignReviewer = Effect.fn("CandidateReceiptStoreTest.assignReviewer")(function* (
  scope: Effect.Success<ReturnType<typeof fixture>>["scope"],
  binding: Effect.Success<ReturnType<typeof fixture>>["binding"],
  label: string,
) {
  const taskId = NodeId.make(label);
  const callerThreadId = ThreadId.make(label);
  yield* recordTeamDelegatedTaskContext(scope, {
    taskId,
    childThreadId: callerThreadId,
    checklistItemId: binding.checklistItemId,
    registrationState: "bound",
    ownerRole: "reviewer",
    baseSha: binding.baseCommit,
  });
  return { taskId, callerThreadId };
});

it.effect("preserves canonical SHA-256 receipt and artifact IDs across reopen and replay", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, openScope, binding, attempt } = yield* fixture();
      const bytes = Uint8Array.of(0, 255, 13, 10, 240, 159, 140, 141);
      const artifactId = "132c3e1ffee07dee3b03b42783ebba080723dcefe9e6421ad33c28dbb9660577";
      const submission = {
        ...attempt,
        attemptId: "compatibility-🌍",
        checks: { verify_cmd: { output: artifactId } },
        artifacts: new Map([[artifactId, bytes]]),
      };
      const selected = yield* appendCandidateAttempt(scope, binding, submission);

      const canonical = JSON.stringify({
        attemptId: submission.attemptId,
        baseCommit: binding.baseCommit,
        callerThreadId: binding.callerThreadId,
        checkStatuses: submission.checkStatuses,
        checklistItemId: binding.checklistItemId,
        checks: submission.checks,
        command: binding.command,
        commit: submission.commit,
        expectedSelectedReceiptId: null,
        inputId: submission.inputId,
        policyHash: binding.policyHash,
        profileDigest: submission.profileDigest,
        root: binding.root,
        sourceDirectoryId: binding.sourceDirectoryId,
        status: submission.status,
        teamThreadId: scope.teamThreadId,
        tree: submission.tree,
        verifierDigest: submission.verifierDigest,
        version: 1,
      });
      const expectedId = yield* Effect.promise(async () =>
        Buffer.from(
          await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)),
        ).toString("hex"),
      );
      expect(selected.receipt.id).toBe(expectedId);

      const reopened = yield* openScope();
      const id = binding.checklistItemId;
      expect(yield* readCandidateReceipt(reopened, id, expectedId)).toEqual(selected);
      expect(
        Array.from(yield* readCandidateArtifact(reopened, id, expectedId, artifactId)),
      ).toEqual(Array.from(bytes));
      expect(yield* appendCandidateAttempt(reopened, binding, submission)).toEqual(selected);

      const { callerThreadId } = yield* assignReviewer(reopened, binding, "compatibility-replay");
      const replayBinding = { ...binding, callerThreadId, authority: "replay" as const };
      const replayAttempt = {
        ...submission,
        attemptId: "compatibility-replay",
        expectedSelectedReceiptId: expectedId,
        targetReceiptId: expectedId,
      };
      const replay = yield* appendCandidateAttempt(reopened, replayBinding, replayAttempt);
      const restarted = yield* openScope();
      expect(replay.manifest.targetReceiptId).toBe(expectedId);
      expect(yield* appendCandidateAttempt(restarted, replayBinding, replayAttempt)).toEqual(
        replay,
      );
      expect(
        Array.from(yield* readCandidateArtifact(restarted, id, replay.receipt.id, artifactId)),
      ).toEqual(Array.from(bytes));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const settle = (
  scope: Effect.Success<ReturnType<typeof fixture>>["scope"],
  taskId: NodeId,
  verbatimSummary: string | null | undefined,
  receiptFinalized: boolean | "not_applicable" = "not_applicable",
) =>
  settleTeamDelegatedTask(scope, {
    taskId,
    terminalRunId: RunId.make(taskId),
    terminalStatus: "completed",
    verbatimSummary,
    receiptFinalized,
  });

it.effect.each(["missing", "skipped", "substituted", "complete"] as const)(
  "settles candidate PASS only after complete check coverage (%s)",
  (coverage) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, binding, attempt, digest } = yield* fixture();
        const id = binding.checklistItemId;
        const planned = {
          ...attempt,
          checks: { ...attempt.checks, lint: { output: digest }, optional: { output: digest } },
          checkStatuses: { ...attempt.checkStatuses, lint: "passed", optional: "skipped" } as const,
        };
        const selected = yield* appendCandidateAttempt(scope, binding, planned);
        const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "coverage-review");
        const replayed =
          coverage === "missing"
            ? attempt
            : coverage === "skipped"
              ? {
                  ...planned,
                  checkStatuses: { ...planned.checkStatuses, lint: "skipped" } as const,
                }
              : coverage === "substituted"
                ? {
                    ...attempt,
                    checks: {
                      ...attempt.checks,
                      verify_cmd_again: { output: digest },
                      optional: { output: digest },
                    },
                    checkStatuses: {
                      ...attempt.checkStatuses,
                      verify_cmd_again: "passed",
                      optional: "skipped",
                    } as const,
                  }
                : planned;
        const replay = yield* appendCandidateAttempt(
          scope,
          { ...binding, callerThreadId, authority: "replay" },
          {
            ...replayed,
            attemptId: "coverage-replay",
            expectedSelectedReceiptId: selected.receipt.id,
            targetReceiptId: selected.receipt.id,
          },
        );
        yield* settle(scope, taskId, `PASS\nCandidate receipt: ${selected.receipt.id}`);
        const complete = coverage === "complete";
        expect((yield* readTeamChecklist(scope)).items[0]?.status === "completed").toBe(complete);
        expect((yield* readCandidateAttempts(scope, id)).reviewOutcomes).toMatchObject([
          { outcome: complete ? "pass" : "rejected", replayReceiptId: replay.receipt.id },
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("recovers exact candidate evidence after overflow and reopen at a different clock", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, openScope, binding, attempt } = yield* fixture();
      const id = binding.checklistItemId;
      const failedAttempt = {
        ...attempt,
        attemptId: "archive-failed",
        status: "failed" as const,
        checkStatuses: { verify_cmd: "failed" as const },
      };
      const failed = yield* appendCandidateAttempt(scope, binding, failedAttempt);
      yield* TestClock.adjust(Duration.seconds(1));
      const selection = { ...attempt, expectedSelectedReceiptId: failed.receipt.id };
      const selected = yield* appendCandidateAttempt(scope, binding, selection);
      const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "archive-review");
      const replayBinding = { ...binding, callerThreadId, authority: "replay" as const };
      const replayAttempt = {
        ...attempt,
        attemptId: "archive-replay",
        expectedSelectedReceiptId: selected.receipt.id,
        targetReceiptId: selected.receipt.id,
      };
      yield* TestClock.adjust(Duration.seconds(1));
      const replay = yield* appendCandidateAttempt(scope, replayBinding, replayAttempt);
      yield* TestClock.adjust(Duration.seconds(1));
      const report = `PASS\nCandidate receipt: ${selected.receipt.id}`;
      yield* settle(scope, taskId, report);
      const original = (yield* readTeamChecklist(scope)).items[0]!.verificationEvidence!;
      expect(
        original.map(({ kind, candidateReceiptId, passed }) => [kind, candidateReceiptId, passed]),
      ).toEqual([
        ["diff_verified", failed.receipt.id, false],
        ["diff_verified", selected.receipt.id, true],
        ["diff_verified", replay.receipt.id, true],
        ["independent_review", replay.receipt.id, true],
      ]);
      expect(new Set(original.map(({ recordedAt }) => recordedAt)).size).toBe(4);

      yield* TestClock.adjust(Duration.seconds(1));
      yield* mutateTeamChecklist(scope, {
        action: "update_item",
        id,
        verificationEvidence: Array.from({ length: 300 }, (_, index) => ({
          kind: "test" as const,
          passed: false,
          summary: `later failure ${index}`,
          recordedAt: "2026-01-01T00:00:00.000Z",
        })),
      });
      const restarted = yield* openScope();
      expect((yield* readTeamChecklist(restarted)).items[0]!.verificationEvidence).toHaveLength(
        300,
      );
      expect(
        (yield* readTeamChecklist(restarted)).items[0]!.verificationEvidence?.some(
          ({ candidateReceiptId }) => candidateReceiptId !== undefined,
        ),
      ).toBe(false);
      expect(yield* appendCandidateAttempt(restarted, binding, failedAttempt)).toEqual(failed);
      expect(yield* appendCandidateAttempt(restarted, binding, selection)).toEqual(selected);
      expect(yield* appendCandidateAttempt(restarted, replayBinding, replayAttempt)).toEqual(
        replay,
      );
      yield* settle(restarted, taskId, report);
      const recovered = yield* readCandidateAttempts(restarted, id);
      expect(recovered.attempts).toEqual([failed, selected, replay]);
      expect(
        recovered.priorEvidence.filter(
          ({ candidateReceiptId }) => candidateReceiptId !== undefined,
        ),
      ).toEqual(original);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { history: "visible", removal: "remove_item", restoration: "add" },
  { history: "visible", removal: "clear", restoration: "set" },
  { history: "visible", removal: "set", restoration: "add" },
  { history: "already evicted", removal: "remove_item", restoration: "set" },
] as const)(
  "retains only available legacy evidence ($history) across $removal and $restoration",
  ({ history, removal, restoration }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, openScope, binding, attempt } = yield* fixture();
        const id = binding.checklistItemId;
        const selected = yield* appendCandidateAttempt(scope, binding, attempt);
        const [original] = (yield* readTeamChecklist(scope)).items[0]!.verificationEvidence!;
        const { candidateReceiptId, ...fields } = original!;
        const legacy = { ...fields, receiptId: candidateReceiptId };
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sidecar = path.join(scope.dir, "checklist-meta.json");
        const oldMeta = JSON.parse(yield* fs.readFileString(sidecar)) as {
          items: Record<
            string,
            { verificationEvidence: unknown[]; candidateIndex: { priorEvidence: unknown[] } }
          >;
        };
        oldMeta.items[id]!.candidateIndex.priorEvidence = [];
        oldMeta.items[id]!.verificationEvidence = history === "visible" ? [legacy] : [];
        yield* fs.writeFileString(sidecar, JSON.stringify(oldMeta));
        yield* TestClock.adjust(Duration.seconds(1));
        const before = yield* readTeamChecklist(scope);
        yield* mutateTeamChecklist(scope, {
          action: removal,
          id,
          items: [],
          expectedRevision: before.revision,
        });
        const restarted = yield* openScope();
        const absent = yield* readTeamChecklist(restarted);
        expect(absent.items).toEqual([]);
        yield* mutateTeamChecklist(restarted, {
          action: restoration,
          items: [{ ...before.items[0]!, verificationEvidence: undefined }],
          expectedRevision: absent.revision,
        });
        expect(yield* appendCandidateAttempt(restarted, binding, attempt)).toEqual(selected);
        yield* mutateTeamChecklist(restarted, {
          action: "update_item",
          id,
          verificationEvidence: Array.from({ length: 300 }, (_, index) => ({
            kind: "test" as const,
            passed: true,
            summary: `later check ${index}`,
            recordedAt: "2026-01-01T00:00:00.000Z",
          })),
        });
        const recovered = yield* readCandidateAttempts(yield* openScope(), id);
        expect(recovered.attempts).toEqual([selected]);
        expect(recovered.priorEvidence.filter(({ kind }) => kind === "diff_verified")).toEqual(
          history === "visible" ? [legacy] : [],
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["remove_item", "clear", "set"] as const)(
  "preserves pre-candidate evidence and retry gates through %s without granting candidate authority",
  (action) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, openScope, binding, attempt } = yield* fixture("add", "historical-item");
        const id = binding.checklistItemId;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const historicalRows = [
          {
            kind: "test",
            passed: false,
            summary: "Existing test evidence",
            command: binding.command,
            recordedAt: "2025-02-01T01:02:03.456Z",
          },
          {
            kind: "diff_verified",
            passed: true,
            summary: "Existing receipt evidence",
            receiptId: "legacy-receipt",
            recordedAt: "2025-02-02T02:03:04.567Z",
          },
        ];
        const retryState = {
          verificationRetryCount: 3,
          consecutiveSameRootErrorCount: 2,
          lastRootErrorSignature: "same legacy error",
          circuitBreakerTripped: true,
          circuitBreakerSummary: "Repeat failure",
          lessonDistillationStatus: "required",
        };
        yield* fs.writeFileString(
          path.join(scope.dir, "checklist-meta.json"),
          JSON.stringify({
            version: 1,
            items: { [id]: { ...retryState, verificationEvidence: historicalRows } },
          }),
        );
        const read = (reopened: typeof scope) =>
          readTeamChecklist(reopened, { candidateItemId: id, strict: true });
        const before = yield* read(scope);
        expect(before.items[0]?.verificationEvidence).toEqual(historicalRows);
        expect(before.items[0]).toMatchObject(retryState);
        expect(yield* readTeamCandidateIndex(scope, id)).toBeUndefined();
        yield* mutateTeamChecklist(scope, {
          action,
          id,
          items: [],
          expectedRevision: before.revision,
        });

        const restarted = yield* openScope();
        const absent = yield* read(restarted);
        expect(absent.items).toEqual([]);
        expect((yield* readCandidateAttempts(restarted, id)).priorEvidence).toEqual(historicalRows);
        yield* mutateTeamChecklist(restarted, {
          action: "add",
          items: [
            {
              id,
              text: before.items[0]!.text,
              status: "pending",
              root: binding.root,
              baseSha: binding.baseCommit,
              verifyCmd: binding.command,
            },
          ],
          authorizedCandidateRoots: new Map([[binding.root, binding.root]]),
        });
        const restored = yield* read(yield* openScope());
        expect(restored.items[0]?.verificationEvidence).toBeUndefined();
        expect(restored.items[0]).toMatchObject({ ...retryState, status: "blocked" });
        expect(restored.candidateSource).toBeUndefined();
        expect(restored.candidateSourceAdoption).toBeUndefined();
        expect(restored.candidateReceiptRequired).toBe(false);
        expect(
          yield* Effect.flip(appendCandidateAttempt(restarted, binding, attempt)),
        ).toBeDefined();

        const evidence = {
          source: {
            itemRoot: binding.root,
            root: binding.root,
            directoryId: binding.sourceDirectoryId,
          },
          baseCommit: binding.baseCommit,
          command: binding.command,
          files: [],
          acceptanceCriteria: "",
          evidenceDigest: "a".repeat(64),
          evidenceReference: "operator-verified historical source",
        };
        yield* adoptHistoricalChecklistCandidateSource(
          restarted,
          id,
          scope.teamThreadId,
          evidence,
          () => Effect.succeed(true),
        );
        const reopened = yield* openScope();
        const adopted = yield* read(reopened);
        expect(adopted.candidateSourceAdoption).toMatchObject({
          actorThreadId: scope.teamThreadId,
          evidenceDigest: evidence.evidenceDigest,
          evidenceReference: evidence.evidenceReference,
        });
        expect(adopted.candidateReceiptRequired).toBe(false);
        const candidate = yield* appendCandidateAttempt(reopened, binding, attempt);
        const recovered = yield* readCandidateAttempts(yield* openScope(), id);
        expect(recovered.attempts).toEqual([candidate]);
        expect(recovered.priorEvidence).toEqual([
          ...historicalRows,
          expect.objectContaining({ candidateReceiptId: candidate.receipt.id }),
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["remove_item", "clear", "set"] as const)(
  "restores standalone legacy retry metadata after %s without creating a candidate index",
  (action) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, openScope, binding } = yield* fixture("add", "retry-only-item");
        const id = binding.checklistItemId;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const retryState = {
          verificationRetryCount: 0,
          consecutiveSameRootErrorCount: 0,
          circuitBreakerTripped: false,
          lessonDistillationStatus: "waived_non_constraint",
          lessonDistillationWaiverReason: "One-off environment failure",
          distilledLessonId: "prior-lesson",
        };
        yield* fs.writeFileString(
          path.join(scope.dir, "checklist-meta.json"),
          JSON.stringify({ version: 1, items: { [id]: retryState } }),
        );
        const before = yield* readTeamChecklist(scope);
        expect(before.items[0]).toMatchObject(retryState);
        yield* mutateTeamChecklist(scope, {
          action,
          id,
          items: [],
          expectedRevision: before.revision,
        });

        const restarted = yield* openScope();
        expect((yield* readTeamChecklist(restarted)).items).toEqual([]);
        yield* mutateTeamChecklist(restarted, {
          action: "add",
          items: [{ id, text: "Restored legacy item" }],
        });
        const reopened = yield* openScope();
        const restored = yield* readTeamChecklist(reopened, { strict: true, candidateItemId: id });
        expect(restored.items[0]).toMatchObject(retryState);
        expect(restored.candidateSource).toBeUndefined();
        expect(restored.candidateReceiptRequired).toBe(false);
        expect(yield* readTeamCandidateIndex(reopened, id)).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("bulk set archives every ordinary evidence row before visible deduplication", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, openScope, binding, attempt } = yield* fixture();
      const id = binding.checklistItemId;
      const selected = yield* appendCandidateAttempt(scope, binding, attempt);
      const previous = {
        kind: "test" as const,
        passed: false,
        summary: "Prior ordinary evidence",
        receiptId: "ordinary-receipt",
        recordedAt: "2026-01-01T00:00:00.000Z",
      };
      yield* mutateTeamChecklist(scope, {
        action: "update_item",
        id,
        verificationEvidence: [previous],
      });
      const submitted = ["2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z"].map(
        (recordedAt) => ({ ...previous, recordedAt }),
      );
      const before = yield* readTeamChecklist(scope);
      const updated = yield* mutateTeamChecklist(scope, {
        action: "set",
        items: [{ ...before.items[0]!, verificationEvidence: submitted }],
        expectedRevision: before.revision,
      });
      const ordinary = (row: { readonly receiptId?: string | undefined }) =>
        row.receiptId === previous.receiptId;
      expect(updated.items[0]!.verificationEvidence?.filter(ordinary)).toHaveLength(1);

      const restarted = yield* openScope();
      expect((yield* readCandidateAttempts(restarted, id)).priorEvidence.filter(ordinary)).toEqual([
        previous,
        ...submitted,
      ]);
      yield* mutateTeamChecklist(restarted, {
        action: "set",
        items: [],
        expectedRevision: updated.revision,
      });
      const reopened = yield* openScope();
      yield* mutateTeamChecklist(reopened, {
        action: "set",
        items: [{ ...before.items[0]!, verificationEvidence: undefined }],
        expectedRevision: (yield* readTeamChecklist(reopened)).revision,
      });
      const restored = yield* readCandidateAttempts(yield* openScope(), id);
      expect(restored.priorEvidence.filter(ordinary)).toEqual([previous, ...submitted]);
      expect(restored.attempts).toEqual([selected]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { terminalStatus: "completed", verdict: "FAIL", outcome: "fail" },
  { terminalStatus: "cancelled", verdict: undefined, outcome: "cancelled" },
  { terminalStatus: "completed", verdict: "PASS", outcome: "rejected" },
] as const)(
  "journals $outcome while the checklist item is absent before marking the task settled",
  ({ terminalStatus, verdict, outcome }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, openScope, binding, attempt } = yield* fixture();
        const id = binding.checklistItemId;
        const selected = yield* appendCandidateAttempt(scope, binding, attempt);
        const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "removed-review");
        const replayBinding = { ...binding, callerThreadId, authority: "replay" as const };
        const replayAttempt = {
          ...attempt,
          attemptId: "removed-review-replay",
          expectedSelectedReceiptId: selected.receipt.id,
          targetReceiptId: selected.receipt.id,
        };
        const replay = yield* appendCandidateAttempt(scope, replayBinding, replayAttempt);
        const before = yield* readTeamChecklist(scope);
        yield* mutateTeamChecklist(scope, { action: "remove_item", id });
        const absent = yield* openScope();
        const terminalRunId = RunId.make(taskId);
        const passReport = `PASS\nCandidate receipt: ${selected.receipt.id}`;
        const terminal = {
          taskId,
          terminalRunId,
          terminalStatus,
          verbatimSummary:
            verdict === undefined
              ? undefined
              : `${verdict}\nCandidate receipt: ${selected.receipt.id}`,
          receiptFinalized: false,
        };
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* settleTeamDelegatedTask(absent, terminal).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            failPublication(fs, path.join(absent.dir, "delegated-tasks.json")),
          ),
          Effect.flip,
        );
        const interrupted = yield* openScope();
        const journal = (yield* readTeamCandidateIndex(interrupted, id))?.reviewOutcomes;
        const settlementKey = `${taskId}:${terminalRunId}:${terminalStatus}`;
        expect(journal).toEqual([
          {
            settlementKey,
            taskId,
            targetReceiptId: selected.receipt.id,
            replayReceiptId: replay.receipt.id,
            outcome,
          },
        ]);
        expect(
          (yield* readTeamDelegatedTaskContext(interrupted, taskId))?.checklistSettledKey,
        ).toBe(undefined);
        expect((yield* readTeamChecklist(interrupted)).items).toEqual([]);

        yield* mutateTeamChecklist(interrupted, {
          action: "add",
          items: [{ ...before.items[0]!, verificationEvidence: undefined }],
        });
        const restored = yield* openScope();
        const newer = yield* appendCandidateAttempt(restored, replayBinding, {
          ...replayAttempt,
          attemptId: "later-review-replay",
        });
        expect(newer.receipt.id).not.toBe(replay.receipt.id);
        const retry = {
          ...terminal,
          verbatimSummary: terminalStatus === "completed" ? passReport : undefined,
          receiptFinalized: "not_applicable" as const,
        };
        yield* settleTeamDelegatedTask(restored, retry);

        const restarted = yield* openScope();
        yield* settleTeamDelegatedTask(restarted, retry);
        expect((yield* readTeamCandidateIndex(restarted, id))?.reviewOutcomes).toEqual(journal);
        expect((yield* readTeamDelegatedTaskContext(restarted, taskId))?.checklistSettledKey).toBe(
          settlementKey,
        );
        const item = (yield* readTeamChecklist(restarted)).items[0];
        expect(item?.status).toBe(before.items[0]!.status);
        expect(
          item?.verificationEvidence?.some(({ kind }) => kind === "independent_review"),
        ).not.toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { label: "absent delayed FAIL", report: "FAIL", restore: false, outcome: "fail" },
  { label: "restored delayed FAIL", report: "FAIL", restore: true, outcome: "fail" },
  { label: "restored delayed PASS", report: "PASS", restore: true, outcome: "rejected" },
  {
    label: "removal after pending report",
    report: "PASS",
    restore: true,
    outcome: "rejected",
    captureBeforeRemoval: true,
  },
  {
    label: "removal while PASS awaits a receipt",
    report: "PASS",
    restore: true,
    outcome: "rejected",
    captureBeforeRemoval: true,
    reportBeforeRemoval: true,
  },
  {
    label: "restoration before first terminal delivery",
    report: "PASS",
    restore: true,
    outcome: "rejected",
    captureAfterRestore: true,
  },
  {
    label: "cancellation while the report is pending",
    report: undefined,
    restore: true,
    outcome: "cancelled",
  },
] as const)("settles a delayed review exactly once across restart: $label", (test) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, openScope, binding, attempt } = yield* fixture();
      const id = binding.checklistItemId;
      const selected = yield* appendCandidateAttempt(scope, binding, attempt);
      const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "delayed-review");
      const replayBinding = { ...binding, callerThreadId, authority: "replay" as const };
      const replayAttempt = {
        ...attempt,
        attemptId: "delayed-review-replay",
        expectedSelectedReceiptId: selected.receipt.id,
        targetReceiptId: selected.receipt.id,
      };
      const replay = yield* appendCandidateAttempt(scope, replayBinding, replayAttempt);
      const { report, restore, outcome } = test;
      const summary =
        report === undefined ? undefined : `${report}\nCandidate receipt: ${selected.receipt.id}`;
      const { text, root, baseSha, verifyCmd } = (yield* readTeamChecklist(scope)).items[0]!;
      if ("captureBeforeRemoval" in test) {
        yield* settle(scope, taskId, "reportBeforeRemoval" in test ? summary : undefined, false);
      }
      yield* mutateTeamChecklist(scope, { action: "remove_item", id });

      if (!("captureAfterRestore" in test) && !("reportBeforeRemoval" in test)) {
        yield* settle(yield* openScope(), taskId, undefined, false);
      }
      const restarted = yield* openScope();
      const pendingTask = yield* readTeamDelegatedTaskContext(restarted, taskId);
      expect((yield* readTeamCandidateIndex(restarted, id))?.reviewOutcomes).toEqual([]);
      if (restore) {
        expect(pendingTask?.checklistSettledKey).toBeUndefined();
        yield* mutateTeamChecklist(restarted, {
          action: "add",
          items: [{ id, text, root, baseSha, verifyCmd, status: "pending" }],
        });
        if (!("captureAfterRestore" in test) && !("reportBeforeRemoval" in test)) {
          const newer = yield* appendCandidateAttempt(restarted, replayBinding, {
            ...replayAttempt,
            attemptId: "delayed-review-later-replay",
          });
          expect(newer.receipt.id).not.toBe(replay.receipt.id);
        }
      }

      const terminalRunId = RunId.make(taskId);
      const terminalStatus = outcome === "cancelled" ? "cancelled" : "completed";
      const terminal = {
        taskId,
        terminalRunId,
        terminalStatus,
        verbatimSummary: summary,
        receiptFinalized: "not_applicable",
      } as const;
      yield* settleTeamDelegatedTask(yield* openScope(), terminal);
      const retried = yield* openScope();
      yield* settleTeamDelegatedTask(retried, terminal);
      const settlementKey = `${taskId}:${terminalRunId}:${terminalStatus}`;
      expect((yield* readTeamCandidateIndex(retried, id))?.reviewOutcomes).toEqual([
        {
          settlementKey,
          taskId,
          targetReceiptId: selected.receipt.id,
          replayReceiptId: replay.receipt.id,
          outcome,
        },
      ]);
      expect(pendingTask?.checklistSettledKey).toBeUndefined();
      expect((yield* readTeamDelegatedTaskContext(retried, taskId))?.checklistSettledKey).toBe(
        settlementKey,
      );
      expect((yield* readTeamChecklist(retried)).items.map(({ status }) => status)).toEqual(
        restore ? ["pending"] : [],
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reuses the original review evidence when retrying an interrupted settlement", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, openScope, binding, attempt } = yield* fixture();
      const id = binding.checklistItemId;
      const selected = yield* appendCandidateAttempt(scope, binding, attempt);
      const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "review-retry");
      const replay = yield* appendCandidateAttempt(
        scope,
        { ...binding, callerThreadId, authority: "replay" },
        {
          ...attempt,
          attemptId: "review-retry-replay",
          expectedSelectedReceiptId: selected.receipt.id,
          targetReceiptId: selected.receipt.id,
        },
      );
      const report = `PASS\nCandidate receipt: ${selected.receipt.id}`;
      const fs = yield* FileSystem.FileSystem;
      yield* settle(scope, taskId, report).pipe(
        Effect.provideService(FileSystem.FileSystem, failPublication(fs, scope.checklistPath)),
        Effect.flip,
      );
      const original = (yield* readCandidateAttempts(scope, id)).priorEvidence.find(
        ({ kind }) => kind === "independent_review",
      );
      expect(original).toMatchObject({ candidateReceiptId: replay.receipt.id });
      expect((yield* readTeamChecklist(scope)).items[0]!.status).not.toBe("completed");

      yield* TestClock.adjust(Duration.seconds(1));
      yield* mutateTeamChecklist(scope, {
        action: "update_item",
        id,
        verificationEvidence: Array.from({ length: 300 }, (_, index) => ({
          kind: "test" as const,
          passed: true,
          summary: `intervening check ${index}`,
          recordedAt: "2026-01-01T00:00:00.000Z",
        })),
      });
      const restarted = yield* openScope();
      yield* settle(restarted, taskId, report);
      const item = (yield* readTeamChecklist(restarted)).items[0]!;
      expect(item.status).toBe("completed");
      expect(
        item.verificationEvidence?.filter(({ kind }) => kind === "independent_review"),
      ).toEqual([original]);
      expect(
        (yield* readCandidateAttempts(restarted, id)).priorEvidence.filter(
          ({ kind }) => kind === "independent_review",
        ),
      ).toEqual([original]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { label: "exact PASS with LF", report: "PASS\nCandidate receipt: @target", outcome: "pass" },
  {
    label: "exact PASS with terminal LF",
    report: "PASS\nCandidate receipt: @target\n",
    outcome: "pass",
  },
  { label: "exact PASS with CRLF", report: "PASS\r\nCandidate receipt: @target", outcome: "pass" },
  {
    label: "exact PASS with terminal CRLF",
    report: "PASS\r\nCandidate receipt: @target\r\n",
    outcome: "pass",
  },
  { label: "exact FAIL", report: "FAIL\nCandidate receipt: @target", outcome: "fail" },
  ...(
    [
      ["mixed final verdict", "PASS\nFinal verdict: FAIL\nCandidate receipt: @target"],
      [
        "mixed inline verdict",
        "Verdict: PASS: replay matched — FAIL: required artifact missing\nCandidate receipt: @target",
      ],
      ["reversed decisions", "FAIL\nPASS\nCandidate receipt: @target"],
      ["repeated PASS", "PASS\nPASS\nCandidate receipt: @target"],
      ["Markdown", "**PASS**\nCandidate receipt: @target"],
      ["punctuation", "PASS.\nCandidate receipt: @target"],
      [
        "explanation mentions a failure handling rule",
        "Verdict: PASS: the tests fail closed on missing output.\nCandidate receipt: @target",
      ],
      [
        "decision after prose",
        "Fail closed when a check cannot run.\n_PASS_: replay matched.\nReject stale reviews.\nCandidate receipt: @target",
      ],
      [
        "explicit approval with trailing prose",
        "Replay matched.\n> **Verdict:** **APPROVED** after artifact inspection.\nCandidate receipt: @target",
      ],
      ["extra blank line", "PASS\nCandidate receipt: @target\n\n"],
      ["receipt first", "Candidate receipt: @target\nPASS"],
      ["missing receipt", "PASS"],
      ["duplicate receipt", "PASS\nCandidate receipt: @target\nCandidate receipt: @target"],
      ["wrong receipt", "PASS\nCandidate receipt: @stale"],
      ["replay receipt", "PASS\nCandidate receipt: @replay"],
      ["uppercase receipt ID", "PASS\nCandidate receipt: @upper"],
      ["short receipt ID", "PASS\nCandidate receipt: @short"],
      ["wrong receipt label case", "PASS\ncandidate receipt: @target"],
      ["wrong receipt spacing", "PASS\nCandidate receipt:  @target"],
      ["lowercase verdict", "pass\nCandidate receipt: @target"],
      ["leading space", " PASS\nCandidate receipt: @target"],
      ["trailing space", "PASS\nCandidate receipt: @target "],
      ["bare carriage return", "PASS\rCandidate receipt: @target"],
      ["FAIL without a receipt", "FAIL"],
      ["FAIL with replay receipt", "FAIL\nCandidate receipt: @replay"],
      ["present empty report", ""],
      ["present whitespace report", " \r\n"],
    ] as const
  ).map(([label, report]) => ({ label, report, outcome: "rejected" as const })),
] as const)("receipt regression: exact decision envelope ($label)", ({ report, outcome }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, binding, attempt } = yield* fixture();
      const stale = yield* appendCandidateAttempt(scope, binding, attempt);
      const selected = yield* appendCandidateAttempt(scope, binding, {
        ...attempt,
        attemptId: "envelope-target",
        expectedSelectedReceiptId: stale.receipt.id,
      });
      const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "envelope-reviewer");
      const replay = yield* appendCandidateAttempt(
        scope,
        { ...binding, callerThreadId, authority: "replay" },
        {
          ...attempt,
          attemptId: "envelope-replay",
          expectedSelectedReceiptId: selected.receipt.id,
          targetReceiptId: selected.receipt.id,
        },
      );
      yield* settle(
        scope,
        taskId,
        report
          .replaceAll("@target", selected.receipt.id)
          .replaceAll("@stale", stale.receipt.id)
          .replaceAll("@replay", replay.receipt.id)
          .replaceAll("@upper", selected.receipt.id.toUpperCase())
          .replaceAll("@short", selected.receipt.id.slice(0, -1)),
      );
      const item = (yield* readTeamChecklist(scope)).items[0]!;
      expect(item.status === "completed").toBe(outcome === "pass");
      expect(
        (yield* readTeamCandidateIndex(scope, binding.checklistItemId))?.reviewOutcomes,
      ).toMatchObject([
        { outcome, targetReceiptId: selected.receipt.id, replayReceiptId: replay.receipt.id },
      ]);
      expect(item.checkoutEvidence).toBeUndefined();
      if (outcome === "pass") {
        expect(item.candidateReview).toMatchObject({
          targetReceiptId: selected.receipt.id,
          replayReceiptId: replay.receipt.id,
          status: "passed",
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const metaPath = path.join(scope.dir, "checklist-meta.json");
        const metaRaw = yield* fs.readFileString(metaPath);
        for (const change of ["historical", "unsupported", "revoked"] as const) {
          const meta = JSON.parse(metaRaw) as {
            items: Record<
              string,
              {
                candidateIndex: {
                  reviewBindings: Array<{
                    verdict: string;
                    formatVersion?: number;
                    approvalRevoked?: boolean;
                  }>;
                };
              }
            >;
          };
          const approval = meta.items[binding.checklistItemId]!.candidateIndex.reviewBindings.find(
            ({ verdict }) => verdict === "pass",
          )!;
          if (change === "historical") delete approval.formatVersion;
          else if (change === "unsupported") approval.formatVersion = 0;
          else approval.approvalRevoked = true;
          yield* fs.writeFileString(metaPath, JSON.stringify(meta));
          expect((yield* readTeamChecklist(scope)).items[0]?.candidateReview?.status).toBe("stale");
        }
        yield* fs.writeFileString(metaPath, metaRaw);
        const historyPath = path.join(scope.dir, "delegated-tasks.json");
        const historyRaw = yield* fs.readFileString(historyPath);
        yield* fs.writeFileString(
          historyPath,
          historyRaw.replace(
            /("baseSha"\s*:\s*)(?:null|"[a-f0-9]{40}")/gu,
            '$1"' + "f".repeat(40) + '"',
          ),
        );
        expect((yield* readTeamChecklist(scope)).items[0]?.candidateReview?.status).toBe("stale");
        expect(item.verificationEvidence).toContainEqual(
          expect.objectContaining({
            kind: "independent_review",
            passed: true,
            candidateReceiptId: replay.receipt.id,
          }),
        );
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { label: "missing replay", prior: "absent", late: "passed", outcome: "rejected" },
  { label: "failed replay", prior: "failed", late: "passed", outcome: "rejected" },
  {
    label: "failed target",
    prior: "passed",
    late: "passed",
    failedTarget: true,
    outcome: "rejected",
  },
  { label: "passing replay", prior: "passed", late: "failed", outcome: "pass" },
  {
    label: "verdict without a named receipt",
    prior: "passed",
    late: "passed",
    summary: "PASS",
    immediate: "rejected",
    outcome: "rejected",
  },
  {
    label: "present empty report",
    prior: "passed",
    late: "passed",
    summary: "",
    immediate: "rejected",
    outcome: "rejected",
  },
  {
    label: "unavailable final report after replay",
    prior: "passed",
    late: "failed",
    summary: null,
    outcome: "pass",
  },
  {
    label: "unavailable final report before replay",
    prior: "absent",
    late: "passed",
    summary: null,
    outcome: "pass",
  },
  {
    label: "failed completion receipt",
    prior: "passed",
    late: "passed",
    completionStatus: "failed",
    outcome: "rejected",
  },
  {
    label: "unversioned approval",
    prior: "passed",
    late: "passed",
    legacy: true,
    outcome: "rejected",
  },
] as const)("receipt regression: freezes $label before receipt finalization", (test) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { prior, late, outcome } = test;
      const { scope, openScope, binding, attempt } = yield* fixture();
      const selected = yield* appendCandidateAttempt(
        scope,
        binding,
        "failedTarget" in test
          ? { ...attempt, status: "failed", checkStatuses: { verify_cmd: "failed" } }
          : attempt,
      );
      const verdict = `PASS\nCandidate receipt: ${selected.receipt.id}`;
      if ("legacy" in test) {
        const earlier = yield* assignReviewer(scope, binding, "earlier-review");
        yield* settle(scope, earlier.taskId, verdict.replace("PASS", "FAIL"));
      }
      const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "deferred-review");
      const replay = (at: typeof scope, attemptId: string, status: "passed" | "failed") =>
        appendCandidateAttempt(
          at,
          { ...binding, callerThreadId, authority: "replay" },
          {
            ...attempt,
            attemptId,
            status,
            checkStatuses: { verify_cmd: status },
            expectedSelectedReceiptId: selected.receipt.id,
            targetReceiptId: selected.receipt.id,
          },
        );
      const existing = prior === "absent" ? undefined : yield* replay(scope, "before", prior);
      yield* settle(scope, taskId, "summary" in test ? test.summary : verdict, false);
      const id = binding.checklistItemId;
      const readIndex = (at: typeof scope) => readTeamCandidateIndex(at, id);
      const original = (yield* readIndex(scope))!;
      expect((yield* readTeamChecklist(scope)).items[0]!.status).not.toBe("completed");
      if ("immediate" in test) {
        expect(original.reviewOutcomes).toMatchObject([
          {
            outcome: test.immediate,
            targetReceiptId: selected.receipt.id,
            replayReceiptId: existing?.receipt.id,
          },
        ]);
      } else {
        expect(original.reviewOutcomes.map(({ outcome }) => outcome)).toEqual(
          "legacy" in test ? ["fail"] : [],
        );
      }

      if ("legacy" in test) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const metaPath = path.join(scope.dir, "checklist-meta.json");
        const meta = JSON.parse(yield* fs.readFileString(metaPath)) as {
          items: Record<
            string,
            { candidateIndex: { reviewBindings: Array<Record<string, unknown>> } }
          >;
        };
        const historical = meta.items[id]!.candidateIndex.reviewBindings;
        expect(historical).toHaveLength(2);
        for (const binding of historical) {
          delete binding.formatVersion;
          binding.namesTarget = true;
        }
        yield* fs.writeFileString(metaPath, JSON.stringify(meta));
      }
      const restarted = yield* openScope();
      const restored = (yield* readIndex(restarted))!;
      expect(restored.reviewOutcomes).toEqual(original.reviewOutcomes);
      expect(restored.attempts).toEqual(original.attempts);
      if ("failedTarget" in test) {
        expect(yield* readCandidateReceipt(restarted, id, selected.receipt.id)).toEqual(selected);
      }
      const lateReplay = "immediate" in test ? undefined : yield* replay(restarted, "after", late);
      const completionStatus = "completionStatus" in test ? test.completionStatus : "passed";
      yield* recordTeamCompletionReceipt(
        restarted,
        decodeCompletionReceiptSummary({
          id: `rcpt_${taskId}`,
          taskId,
          childThreadId: callerThreadId,
          checklistItemId: binding.checklistItemId,
          ownerRole: "reviewer",
          baseSha: binding.baseCommit,
          headSha: null,
          root: binding.root,
          files: [],
          additions: 0,
          deletions: 0,
          status: completionStatus,
          checks: [
            {
              source: "verify_cmd",
              exitCode: completionStatus === "passed" ? 0 : 1,
              errorCount: completionStatus === "passed" ? 0 : 1,
              warningCount: 0,
            },
          ],
          completedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      const wasUnavailable = "summary" in test && test.summary === null;
      yield* settle(
        restarted,
        taskId,
        outcome === "pass" && !wasUnavailable ? undefined : verdict,
        true,
      );
      const item = (yield* readTeamChecklist(restarted)).items[0]!;
      expect(item.status === "completed").toBe(outcome === "pass");
      const index = (yield* readIndex(restarted))!;
      expect(index.attempts.at(-1)?.receiptId).toBe(
        lateReplay?.receipt.id ?? restored.attempts.at(-1)?.receiptId,
      );
      expect(index.reviewOutcomes).toHaveLength("legacy" in test ? 2 : 1);
      expect(index.reviewOutcomes.at(-1)).toMatchObject({
        outcome,
        targetReceiptId: selected.receipt.id,
      });
      expect(index.reviewOutcomes.at(-1)?.replayReceiptId).toBe(
        existing?.receipt.id ?? (wasUnavailable ? lateReplay?.receipt.id : undefined),
      );
      if ("legacy" in test) {
        expect(index.reviewOutcomes.slice(0, -1)).toEqual(original.reviewOutcomes);
        expect(index.reviewBindings).toEqual(restored.reviewBindings);
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { remove: "remove_item", restore: "add", retries: 3 },
  { remove: "clear", restore: "set", retries: 3 },
  { remove: "set", restore: "add", retries: 2 },
  { remove: "remove_item", restore: "set", retries: 2 },
] as const)(
  "receipt regression: retains $retries retry gates across $remove, restart, and $restore",
  ({ remove, restore, retries }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, openScope, binding, attempt } = yield* fixture();
        const id = binding.checklistItemId;
        const item = {
          id,
          text: "Disposable candidate",
          root: binding.root,
          baseSha: binding.baseCommit,
          verifyCmd: binding.command,
        };
        const selected = yield* appendCandidateAttempt(scope, binding, attempt);
        for (let retry = 0; retry < retries; retry++) {
          yield* recordChecklistVerificationAttempt(scope, {
            id,
            passed: false,
            rootErrorSignature: "candidate verification failed on the same artifact",
          });
        }
        const before = yield* readTeamChecklist(scope);
        const breakerTripped = retries === 3;
        expect(before.items[0]?.circuitBreakerTripped === true).toBe(breakerTripped);
        expect(before.items[0]?.lessonDistillationStatus).toBe("required");
        yield* mutateTeamChecklist(scope, {
          action: remove,
          id,
          items: [],
          expectedRevision: before.revision,
        });
        const restarted = yield* openScope();
        const absent = yield* readTeamChecklist(restarted);
        expect(absent.items).toEqual([]);
        const restored = yield* mutateTeamChecklist(restarted, {
          action: restore,
          items: [item],
          expectedRevision: absent.revision,
        });
        const review = (label: string, currentBinding = binding, target = selected) =>
          Effect.gen(function* () {
            const { taskId, callerThreadId } = yield* assignReviewer(
              restarted,
              currentBinding,
              label,
            );
            yield* appendCandidateAttempt(
              restarted,
              { ...currentBinding, callerThreadId, authority: "replay" },
              {
                ...attempt,
                attemptId: label,
                expectedSelectedReceiptId: target.receipt.id,
                targetReceiptId: target.receipt.id,
              },
            );
            yield* settle(restarted, taskId, `PASS\nCandidate receipt: ${target.receipt.id}`);
          });
        yield* review("restored-gates");
        const after = yield* readTeamChecklist(restarted);
        expect(after.items[0]?.status).not.toBe("completed");
        expect(restored.items[0]).toMatchObject({
          status: breakerTripped ? "blocked" : "pending",
          verificationRetryCount: retries,
          consecutiveSameRootErrorCount: retries,
          lessonDistillationStatus: "required",
        });
        expect(restored.items[0]?.circuitBreakerTripped === true).toBe(breakerTripped);
        expect(restored.items[0]?.circuitBreakerSummary).toBe(
          before.items[0]?.circuitBreakerSummary,
        );
        let target = selected;
        let currentBinding = binding;
        if (breakerTripped) {
          const denied = yield* Effect.flip(
            claimChecklistItemForDelegation(restarted, { id, claimToken: "restored-claim" }),
          );
          expect(denied.message).toContain("circuit breaker");
          const text = "Disposable candidate with the planner's revised spec";
          const revised = yield* mutateTeamChecklist(restarted, {
            action: "update_item",
            id,
            text,
            status: "pending",
          });
          expect(revised.items[0]).toMatchObject({
            circuitBreakerTripped: false,
            consecutiveSameRootErrorCount: 0,
            verificationRetryCount: retries,
            lessonDistillationStatus: "required",
          });
          currentBinding = {
            ...binding,
            policyHash: policyHashForText(binding, restarted.teamThreadId, text),
          };
          target = yield* appendCandidateAttempt(restarted, currentBinding, {
            ...attempt,
            attemptId: "revised-verification",
            expectedSelectedReceiptId: selected.receipt.id,
          });
          yield* review("revised-but-undistilled", currentBinding, target);
          expect((yield* readTeamChecklist(restarted)).items[0]?.status).not.toBe("completed");
        }
        yield* mutateTeamChecklist(restarted, {
          action: "update_item",
          id,
          lessonDistillationStatus: "distilled",
          distilledLessonId: "les-1a2b3c4d",
        });
        yield* review("distilled", currentBinding, target);
        expect((yield* readTeamChecklist(restarted)).items[0]?.status).toBe("completed");
        const index = yield* readTeamCandidateIndex(restarted, id);
        expect(index?.selectedReceiptId).toBe(target.receipt.id);
        expect(index?.reviewOutcomes.map(({ outcome }) => outcome)).toEqual(
          breakerTripped ? ["rejected", "rejected", "pass"] : ["rejected", "pass"],
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["update_item", "set"] as const)(
  "receipt regression: %s cannot change a completed candidate's policy without reopening",
  (action) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, binding, attempt } = yield* fixture();
        const id = binding.checklistItemId;
        const selected = yield* appendCandidateAttempt(scope, binding, attempt);
        const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "policy-review");
        yield* appendCandidateAttempt(
          scope,
          { ...binding, callerThreadId, authority: "replay" },
          {
            ...attempt,
            attemptId: "policy-replay",
            expectedSelectedReceiptId: selected.receipt.id,
            targetReceiptId: selected.receipt.id,
          },
        );
        yield* settle(scope, taskId, `PASS\nCandidate receipt: ${selected.receipt.id}`);
        const approved = yield* readTeamChecklist(scope);
        expect(approved.items[0]!.status).toBe("completed");
        const statusUpdate = (status: "completed" | "pending") =>
          action === "set"
            ? mutateTeamChecklist(scope, {
                action,
                expectedRevision: approved.revision,
                items: [{ ...approved.items[0]!, status, text: "Revised task specification" }],
              })
            : mutateTeamChecklist(scope, {
                action,
                id,
                status,
                text: "Revised task specification",
              });
        const rejected = yield* Effect.flip(statusUpdate("completed"));
        expect(rejected.message).toContain("reopen");
        expect((yield* readTeamChecklist(scope)).items).toEqual(approved.items);
        const reopened = yield* statusUpdate("pending");
        expect(reopened.items[0]!.status).toBe("pending");
        expect(
          yield* Effect.flip(
            mutateTeamChecklist(scope, { action: "update_item", id, status: "completed" }),
          ),
        ).toMatchObject({ message: expect.stringContaining("independent replay") });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["update_item", "set"] as const)(
  "rejects a stale replay when %s revises task text before settlement",
  (action) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, openScope, binding, attempt } = yield* fixture();
        const id = binding.checklistItemId;
        const selected = yield* appendCandidateAttempt(scope, binding, attempt);
        const review = (label: string, currentBinding: typeof binding, targetReceiptId: string) =>
          Effect.gen(function* () {
            const reviewer = yield* assignReviewer(scope, currentBinding, label);
            const replay = yield* appendCandidateAttempt(
              scope,
              { ...currentBinding, callerThreadId: reviewer.callerThreadId, authority: "replay" },
              {
                ...attempt,
                attemptId: label,
                expectedSelectedReceiptId: targetReceiptId,
                targetReceiptId,
              },
            );
            return { ...reviewer, replay };
          });
        const stale = yield* review("before-text-edit", binding, selected.receipt.id);
        const before = yield* readTeamChecklist(scope);
        const revisedText = "Revised task specification";
        yield* action === "set"
          ? mutateTeamChecklist(scope, {
              action,
              items: [{ ...before.items[0]!, text: revisedText }],
              expectedRevision: before.revision,
            })
          : mutateTeamChecklist(scope, { action, id, text: revisedText });
        yield* settle(scope, stale.taskId, `PASS\nCandidate receipt: ${selected.receipt.id}`);
        expect((yield* readTeamChecklist(scope)).items[0]!.status).not.toBe("completed");
        const history = yield* readCandidateAttempts(yield* openScope(), id);
        expect(history.attempts).toEqual([selected, stale.replay]);
        expect(history.reviewOutcomes).toMatchObject([{ outcome: "rejected" }]);
        const freshAttempt = {
          ...attempt,
          attemptId: "revised-text-verification",
          expectedSelectedReceiptId: selected.receipt.id,
        };
        const denied = yield* Effect.flip(appendCandidateAttempt(scope, binding, freshAttempt));
        expect(denied.message).toContain("policy");
        const revisedBinding = {
          ...binding,
          policyHash: policyHashForText(binding, scope.teamThreadId, revisedText),
        };
        const fresh = yield* appendCandidateAttempt(scope, revisedBinding, freshAttempt);
        const current = yield* review("after-text-edit", revisedBinding, fresh.receipt.id);
        yield* settle(scope, current.taskId, `PASS\nCandidate receipt: ${fresh.receipt.id}`);
        expect((yield* readTeamChecklist(scope)).items[0]).toMatchObject({
          text: revisedText,
          status: "completed",
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "receipt regression: only an assigned independent reviewer naming the current replayed receipt can settle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, binding, attempt } = yield* fixture();
        const itemId = binding.checklistItemId;
        const old = yield* appendCandidateAttempt(scope, binding, attempt);
        const selected = yield* appendCandidateAttempt(scope, binding, {
          ...attempt,
          attemptId: "candidate-run-2",
          expectedSelectedReceiptId: old.receipt.id,
        });
        const mutateCompleted = () =>
          mutateTeamChecklist(scope, {
            action: "update_item",
            id: itemId,
            status: "completed",
            verificationEvidence: [
              {
                kind: "independent_review",
                passed: true,
                summary: "Forged review",
                candidateReceiptId: selected.receipt.id,
                recordedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          });
        expect(yield* Effect.flip(mutateCompleted())).toBeDefined();

        const assign = (label: string) => assignReviewer(scope, binding, label);
        const stale = yield* assign("stale-reviewer");
        const mixed = yield* assign("mixed-reviewer");
        const wrongReviewer = yield* assign("wrong-reviewer");
        const abandoned = yield* assign("cancelled-reviewer");
        const failed = yield* assign("failed-reviewer");
        const corrupt = yield* assign("corrupt-reviewer");
        const valid = yield* assign("valid-reviewer");
        const replay = (callerThreadId: ThreadId, targetReceiptId: string, attemptId: string) =>
          appendCandidateAttempt(
            scope,
            { ...binding, callerThreadId, authority: "replay" },
            {
              ...attempt,
              attemptId,
              expectedSelectedReceiptId: selected.receipt.id,
              targetReceiptId,
            },
          );
        const settleReview = (taskId: NodeId, summary: string) => settle(scope, taskId, summary);
        yield* replay(stale.callerThreadId, old.receipt.id, "stale-replay");
        yield* settleReview(stale.taskId, `PASS\nCandidate receipt: ${old.receipt.id}`);
        expect((yield* readTeamChecklist(scope)).items[0]!.status).not.toBe("completed");
        yield* replay(mixed.callerThreadId, selected.receipt.id, "mixed-replay");
        yield* settleReview(
          wrongReviewer.taskId,
          `PASS\nCandidate receipt: ${selected.receipt.id}`,
        );
        expect((yield* readTeamChecklist(scope)).items[0]!.status).not.toBe("completed");
        yield* settleReview(
          mixed.taskId,
          `PASS\nCandidate receipt: ${selected.receipt.id}\nCandidate receipt: ${old.receipt.id}`,
        );
        yield* replay(abandoned.callerThreadId, selected.receipt.id, "cancelled-replay");
        yield* settleTeamDelegatedTask(scope, {
          taskId: abandoned.taskId,
          terminalRunId: RunId.make(abandoned.taskId),
          terminalStatus: "cancelled",
        });
        yield* replay(failed.callerThreadId, selected.receipt.id, "failed-replay");
        yield* settleReview(failed.taskId, `FAIL\nCandidate receipt: ${selected.receipt.id}`);
        const broken = new TextEncoder().encode("independent output");
        const brokenDigest = candidateSha256(broken);
        yield* appendCandidateAttempt(
          scope,
          { ...binding, callerThreadId: corrupt.callerThreadId, authority: "replay" },
          {
            ...attempt,
            attemptId: "corrupt-replay",
            expectedSelectedReceiptId: selected.receipt.id,
            targetReceiptId: selected.receipt.id,
            artifacts: new Map([[brokenDigest, broken]]),
            checks: { verify_cmd: { output: brokenDigest } },
          },
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.remove(path.join(scope.dir, `candidate-object-${brokenDigest}`));
        yield* settleReview(corrupt.taskId, `PASS\nCandidate receipt: ${selected.receipt.id}`);
        expect((yield* readTeamChecklist(scope)).items[0]!.status).not.toBe("completed");
        yield* recordChecklistVerificationAttempt(scope, { id: itemId, passed: true });
        expect(yield* Effect.flip(mutateCompleted())).toBeDefined();
        yield* TestClock.adjust(Duration.seconds(1));
        const passingReplay = yield* replay(
          valid.callerThreadId,
          selected.receipt.id,
          "valid-replay",
        );
        yield* TestClock.adjust(Duration.seconds(1));
        yield* settleReview(valid.taskId, `PASS\nCandidate receipt: ${selected.receipt.id}`);
        const settled = (yield* readTeamChecklist(scope)).items[0]!;
        expect(settled.status).toBe("completed");
        expect(
          settled.verificationEvidence
            ?.filter(({ kind }) => kind === "diff_verified")
            .map(({ candidateReceiptId }) => candidateReceiptId),
        ).toEqual(expect.arrayContaining([old.receipt.id, selected.receipt.id]));
        expect(
          settled.verificationEvidence?.filter(
            ({ candidateReceiptId }) => candidateReceiptId === passingReplay.receipt.id,
          ),
        ).toEqual([
          expect.objectContaining({ kind: "diff_verified", passed: true }),
          expect.objectContaining({ kind: "independent_review", passed: true }),
        ]);
        expect(yield* replay(valid.callerThreadId, selected.receipt.id, "valid-replay")).toEqual(
          passingReplay,
        );
        // Read the journal directly so the deliberately missing replay object remains missing.
        const index = yield* readTeamCandidateIndex(scope, itemId);
        expect(index?.reviewOutcomes.map(({ outcome }) => outcome)).toEqual([
          "rejected",
          "rejected",
          "rejected",
          "cancelled",
          "fail",
          "rejected",
          "pass",
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  {
    label: "immediate FAIL",
    terminalStatus: "completed",
    report: "FAIL",
    pending: false,
    restore: false,
    outcome: "fail",
  },
  {
    label: "delayed FAIL",
    terminalStatus: "completed",
    report: "FAIL",
    pending: true,
    restore: false,
    outcome: "fail",
  },
  {
    label: "delayed FAIL after restoration",
    terminalStatus: "completed",
    report: "FAIL",
    pending: true,
    restore: true,
    outcome: "fail",
  },
  {
    label: "delayed PASS after restoration and a late replay",
    terminalStatus: "completed",
    report: "PASS",
    pending: true,
    restore: true,
    outcome: "rejected",
  },
  {
    label: "failed",
    terminalStatus: "failed",
    report: undefined,
    pending: false,
    restore: false,
    outcome: "fail",
  },
  {
    label: "cancelled",
    terminalStatus: "cancelled",
    report: undefined,
    pending: false,
    restore: false,
    outcome: "cancelled",
  },
] as const)(
  "retains an absent unreplayed review exactly once across restart: $label",
  ({ terminalStatus, report, pending, restore, outcome }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, openScope, binding, attempt } = yield* fixture();
        const id = binding.checklistItemId;
        const selected = yield* appendCandidateAttempt(scope, binding, attempt);
        const { taskId, callerThreadId } = yield* assignReviewer(
          scope,
          binding,
          "absent-unreplayed-review",
        );
        const { text, root, baseSha, verifyCmd } = (yield* readTeamChecklist(scope)).items[0]!;
        yield* mutateTeamChecklist(scope, { action: "remove_item", id });

        if (pending) {
          yield* settle(yield* openScope(), taskId, undefined, false);
          const restarted = yield* openScope();
          expect(
            (yield* readTeamDelegatedTaskContext(restarted, taskId))?.checklistSettledKey,
          ).toBeUndefined();
          expect((yield* readTeamCandidateIndex(restarted, id))?.reviewOutcomes).toEqual([]);
          if (restore) {
            yield* mutateTeamChecklist(restarted, {
              action: "add",
              items: [{ id, text, root, baseSha, verifyCmd, status: "pending" }],
            });
            yield* appendCandidateAttempt(
              restarted,
              { ...binding, callerThreadId, authority: "replay" },
              {
                ...attempt,
                attemptId: "absent-unreplayed-late-replay",
                expectedSelectedReceiptId: selected.receipt.id,
                targetReceiptId: selected.receipt.id,
              },
            );
          }
        }

        const terminalRunId = RunId.make(taskId);
        const terminal = {
          taskId,
          terminalRunId,
          terminalStatus,
          verbatimSummary:
            report === undefined
              ? undefined
              : `${report}\nCandidate receipt: ${selected.receipt.id}`,
          receiptFinalized: "not_applicable",
        } as const;
        yield* settleTeamDelegatedTask(yield* openScope(), terminal);
        const retried = yield* openScope();
        yield* settleTeamDelegatedTask(retried, terminal);
        const settlementKey = `${taskId}:${terminalRunId}:${terminalStatus}`;
        expect((yield* readTeamCandidateIndex(retried, id))?.reviewOutcomes).toEqual([
          { settlementKey, taskId, targetReceiptId: selected.receipt.id, outcome },
        ]);
        expect((yield* readTeamDelegatedTaskContext(retried, taskId))?.checklistSettledKey).toBe(
          settlementKey,
        );
        expect((yield* readTeamChecklist(retried)).items.map(({ status }) => status)).toEqual(
          restore ? ["pending"] : [],
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { removal: "remove_item", restoration: "add" },
  { removal: "clear", restoration: "set" },
  { removal: "set", restoration: "add" },
] as const)(
  "revokes a review that was pending before its replay across $removal and $restoration",
  ({ removal, restoration }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, openScope, binding, attempt } = yield* fixture();
        const id = binding.checklistItemId;
        const selected = yield* appendCandidateAttempt(scope, binding, attempt);
        const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "pre-replay");
        yield* settle(scope, taskId, null, false);
        expect(
          (yield* readTeamDelegatedTaskContext(scope, taskId))?.checklistSettledKey,
        ).toBeUndefined();

        const before = yield* readTeamChecklist(scope);
        yield* mutateTeamChecklist(scope, {
          action: removal,
          id,
          items: [],
          expectedRevision: before.revision,
        });
        const restarted = yield* openScope();
        const absent = yield* readTeamChecklist(restarted);
        expect(absent.items).toEqual([]);
        yield* mutateTeamChecklist(restarted, {
          action: restoration,
          items: [{ ...before.items[0]!, verificationEvidence: undefined }],
          expectedRevision: absent.revision,
        });
        const replay = yield* appendCandidateAttempt(
          restarted,
          { ...binding, callerThreadId, authority: "replay" },
          {
            ...attempt,
            attemptId: "pre-replay-late-replay",
            expectedSelectedReceiptId: selected.receipt.id,
            targetReceiptId: selected.receipt.id,
          },
        );
        expect(replay.receipt.id).not.toBe(selected.receipt.id);
        yield* settle(restarted, taskId, `PASS\nCandidate receipt: ${selected.receipt.id}`);

        const reopened = yield* openScope();
        const item = (yield* readTeamChecklist(reopened)).items[0]!;
        expect(item.status).not.toBe("completed");
        expect(
          item.verificationEvidence?.some(({ kind }) => kind === "independent_review"),
        ).not.toBe(true);
        expect((yield* readTeamCandidateIndex(reopened, id))?.reviewOutcomes).toMatchObject([
          { outcome: "rejected", targetReceiptId: selected.receipt.id },
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(
  (["update_item", "update", "set", "add", "add_item", "record"] as const).flatMap((action) =>
    [false, true].map((passed) => ({ action, passed })),
  ),
)("rejects forged candidate evidence via $action (passed: $passed)", ({ action, passed }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, openScope, binding, attempt } = yield* fixture();
      const id = binding.checklistItemId;
      const selected = yield* appendCandidateAttempt(scope, binding, attempt);
      const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "forgery-target");
      const replay = yield* appendCandidateAttempt(
        scope,
        { ...binding, callerThreadId, authority: "replay" },
        {
          ...attempt,
          attemptId: "forgery-target-replay",
          expectedSelectedReceiptId: selected.receipt.id,
          targetReceiptId: selected.receipt.id,
        },
      );
      const forged = {
        kind: "independent_review" as const,
        passed,
        summary: "Forged",
        candidateReceiptId: replay.receipt.id,
        recordedAt: "2026-01-01T00:00:00.000Z",
      };
      const before = yield* readTeamChecklist(scope);
      const current = before.items[0]!;
      const write: Effect.Effect<
        object,
        { readonly message: string },
        FileSystem.FileSystem | Path.Path
      > =
        action === "record"
          ? recordChecklistVerificationAttempt(scope, { id, passed, evidence: forged })
          : action === "set"
            ? mutateTeamChecklist(scope, {
                action,
                expectedRevision: before.revision,
                items: [
                  {
                    ...current,
                    verificationEvidence: [...(current.verificationEvidence ?? []), forged],
                  },
                ],
              })
            : action === "add"
              ? mutateTeamChecklist(scope, {
                  action,
                  items: [{ text: "Unrelated item", verificationEvidence: [forged] }],
                })
              : action === "add_item"
                ? mutateTeamChecklist(scope, {
                    action,
                    text: "Unrelated item",
                    verificationEvidence: [forged],
                  })
                : mutateTeamChecklist(scope, { action, id, verificationEvidence: [forged] });
      expect((yield* Effect.flip(write)).message).toContain("candidate");
      expect((yield* readTeamChecklist(scope)).revision).toBe(before.revision);

      yield* settle(scope, taskId, `PASS\nCandidate receipt: ${selected.receipt.id}`);
      const restarted = yield* openScope();
      const item = (yield* readTeamChecklist(restarted)).items[0]!;
      expect(item.status).toBe("completed");
      const genuine = [
        expect.objectContaining({
          passed: true,
          summary: `Independent candidate review ${taskId} passed.`,
          candidateReceiptId: replay.receipt.id,
        }),
      ];
      const isReview = ({ kind }: { readonly kind: string }) => kind === "independent_review";
      expect(item.verificationEvidence?.filter(isReview)).toEqual(genuine);
      expect((yield* readCandidateAttempts(restarted, id)).priorEvidence.filter(isReview)).toEqual(
        genuine,
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("settles an audit completion on a candidate item without completing it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, binding, attempt } = yield* fixture();
      const id = binding.checklistItemId;
      const selected = yield* appendCandidateAttempt(scope, binding, attempt);
      const taskId = NodeId.make("audit-review");
      yield* recordTeamDelegatedTaskContext(scope, {
        taskId,
        childThreadId: ThreadId.make("audit-review"),
        checklistItemId: id,
        registrationState: "bound",
        ownerRole: "audit",
        baseSha: binding.baseCommit,
      });
      yield* settle(scope, taskId, `PASS\nCandidate receipt: ${selected.receipt.id}`);
      expect((yield* readTeamChecklist(scope)).items[0]!.status).not.toBe("completed");
      expect((yield* readTeamDelegatedTaskContext(scope, taskId))?.checklistSettledKey).toBe(
        `${taskId}:${RunId.make(taskId)}:completed`,
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not bind reviews for an item that has no selected candidate", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, binding } = yield* fixture();
      const id = binding.checklistItemId;
      const { taskId } = yield* assignReviewer(scope, binding, "unselected-review");
      yield* settle(scope, taskId, "PASS");
      expect((yield* readTeamCandidateIndex(scope, id))?.reviewBindings ?? []).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("withdraws an interrupted pass when the retry no longer validates", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { scope, openScope, binding, attempt } = yield* fixture();
      const id = binding.checklistItemId;
      const selected = yield* appendCandidateAttempt(scope, binding, attempt);
      const { taskId, callerThreadId } = yield* assignReviewer(scope, binding, "withdrawn-pass");
      const replay = yield* appendCandidateAttempt(
        scope,
        { ...binding, callerThreadId, authority: "replay" },
        {
          ...attempt,
          attemptId: "withdrawn-pass-replay",
          expectedSelectedReceiptId: selected.receipt.id,
          targetReceiptId: selected.receipt.id,
        },
      );
      const report = `PASS\nCandidate receipt: ${selected.receipt.id}`;
      const fs = yield* FileSystem.FileSystem;
      yield* settle(scope, taskId, report).pipe(
        Effect.provideService(FileSystem.FileSystem, failPublication(fs, scope.checklistPath)),
        Effect.flip,
      );
      expect((yield* readTeamCandidateIndex(scope, id))?.reviewOutcomes).toMatchObject([
        { outcome: "pass", replayReceiptId: replay.receipt.id },
      ]);
      yield* mutateTeamChecklist(scope, {
        action: "update_item",
        id,
        text: "Revised task specification",
      });

      const restarted = yield* openScope();
      yield* settle(restarted, taskId, report);
      const item = (yield* readTeamChecklist(restarted)).items[0]!;
      expect(item.status).not.toBe("completed");
      const isReview = ({ kind }: { readonly kind: string }) => kind === "independent_review";
      expect(item.verificationEvidence?.some(isReview)).not.toBe(true);
      const history = yield* readCandidateAttempts(restarted, id);
      expect(history.priorEvidence.some(isReview)).toBe(false);
      expect(history.reviewOutcomes).toMatchObject([
        { outcome: "rejected", replayReceiptId: replay.receipt.id },
      ]);
      expect((yield* readTeamDelegatedTaskContext(restarted, taskId))?.checklistSettledKey).toBe(
        `${taskId}:${RunId.make(taskId)}:completed`,
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
