import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  NodeId,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as Repository from "../persistence/SimMemoryRepository.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Verify from "../review/ReviewVerificationService.ts";
import { recordTeamDelegatedTaskContext, teamScratchpadScope } from "../teamScratchpadStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as Sim from "./SimMemoryService.ts";
import {
  delegatedReceiptSimEvidence,
  delegatedReviewSimEvidence,
  recordSimRunOutcomeBestEffort,
  resolveImplementationSimRunForLineage,
  resolveThreadSimRun,
  selectLineageSimRun,
} from "./simRunOutcomeHelpers.ts";

const coder = {
  threadId: ThreadId.make("coder"),
  runId: RunId.make("coder-run"),
  model: "gpt-6.2-sol",
};
const reviewer = {
  threadId: ThreadId.make("reviewer"),
  runId: RunId.make("reviewer-run"),
  model: "claude-opus-5-5",
};
const operator = {
  canRead: true,
  canOperate: true,
  canManageGlobal: true,
  projectIds: "all",
} as const;
const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const simLayer = Sim.layer.pipe(
  Layer.provide(Repository.layer),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) })),
);

describe("SIM outcome attribution", () => {
  const other = { ...coder, runId: RunId.make("other-run") };

  it("fails closed when one review names multiple implementation runs", () => {
    assert.isUndefined(selectLineageSimRun([coder, other], false));
    assert.deepEqual(selectLineageSimRun([coder, coder], false), coder);
    assert.deepEqual(selectLineageSimRun([coder, other], true), coder);
  });

  it("ignores unknown review verdicts and lets a failed receipt override a pass", () => {
    const input = {
      taskId: NodeId.make("review-task"),
      terminalRunId: reviewer.runId,
      receiptFailed: false,
      at: "2026-11-28T10:00:00.000Z",
    };
    assert.isUndefined(delegatedReviewSimEvidence({ ...input, summary: "No verdict" }));
    const pass = delegatedReviewSimEvidence({ ...input, summary: "PASS" });
    const fail = delegatedReviewSimEvidence({ ...input, summary: "FAIL" });
    const override = delegatedReviewSimEvidence({ ...input, summary: "PASS", receiptFailed: true });
    assert.equal(pass?.result, "pass");
    assert.equal(fail?.result, "fail");
    assert.equal(override?.result, "fail");
    assert.equal(override?.key, pass?.key);
  });

  it("rejects partial, reviewer, read-only, and cross-task receipts", () => {
    const task = { id: NodeId.make("coder-task"), prompt: "Implement", title: null };
    const run = {
      threadId: coder.threadId,
      id: coder.runId,
      modelSelection: { model: coder.model },
    } as OrchestrationV2Run;
    const childThread = {
      creationSource: "mcp",
      lineage: {
        relationshipToParent: "subagent",
        parentThreadId: ThreadId.make("lead"),
        rootThreadId: ThreadId.make("lead"),
      },
      forkedFrom: { type: "node", nodeId: task.id },
    } as const;
    const receipt = {
      id: "rcpt_coder-task",
      childThreadId: coder.threadId,
      completedAt: "2026-11-28T10:00:00.000Z",
    };
    assert.isUndefined(
      delegatedReceiptSimEvidence(task, { ...receipt, status: "partial" }, run, childThread),
    );
    for (const role of ["reviewer", "inspector", "planner", "audit"]) {
      assert.isUndefined(
        delegatedReceiptSimEvidence(task, { ...receipt, status: "passed" }, run, childThread, role),
      );
    }
    assert.isUndefined(
      delegatedReceiptSimEvidence(
        { ...task, id: NodeId.make("other") },
        {
          ...receipt,
          status: "failed",
        },
        run,
        childThread,
      ),
    );
    for (const [status, result] of [
      ["passed", "pass"],
      ["failed", "fail"],
    ] as const) {
      const outcome = delegatedReceiptSimEvidence(
        task,
        { ...receipt, status },
        run,
        childThread,
        "coder",
      );
      assert.equal(outcome?.run.model, coder.model);
      assert.equal(outcome?.evidence.result, result);
      assert.equal(outcome?.evidence.key, "receipt:rcpt_coder-task:coder-run");
    }
  });

  it.live("binds reviews through server history and deduplicates run evidence in the ledger", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* Effect.gen(function* () {
        const sim = yield* Sim.SimMemoryService;
        const record = yield* sim.create(operator, {
          requestId: "create",
          scope: "global",
          fields: { text: "Run focused verification" },
        });
        const teamThreadId = ThreadId.make("lead");
        const teamScope = yield* teamScratchpadScope(teamThreadId);
        const coderTask = NodeId.make("coder-task");
        const reviewerTask = NodeId.make("review-task");
        const candidates = [
          { taskId: coderTask, childThreadId: coder.threadId, ownerRole: "coder" },
          { taskId: reviewerTask, childThreadId: reviewer.threadId, ownerRole: "reviewer" },
        ];
        for (const candidate of candidates) {
          yield* recordTeamDelegatedTaskContext(teamScope, {
            ...candidate,
            baseSha: null,
            checklistItemId: "item-1",
          });
        }
        const threads = {
          getThreadRecords: (threadId) => {
            const run = threadId === coder.threadId ? coder : reviewer;
            return Effect.succeed(
              threadId === teamThreadId
                ? {
                    subagents: candidates.map((entry) => ({
                      id: entry.taskId,
                      childThreadId: entry.childThreadId,
                      origin: "app_owned",
                      assignedRole: entry.ownerRole,
                    })),
                  }
                : {
                    thread: {
                      creationSource: "mcp",
                      lineage: { relationshipToParent: "subagent", parentThreadId: teamThreadId },
                      forkedFrom: {
                        type: "node",
                        nodeId: threadId === coder.threadId ? coderTask : reviewerTask,
                      },
                    },
                    runs: [
                      {
                        id: run.runId,
                        threadId,
                        modelSelection: { model: run.model },
                      },
                    ],
                  },
            );
          },
        } satisfies { getThreadRecords: (threadId: ThreadId) => unknown };
        const lineage = {
          threads: threads as unknown as ThreadManagementService["Service"],
          teamScope,
          checklistItemId: "item-1",
          excludeTaskId: reviewerTask,
          excludeChildThreadId: reviewer.threadId,
        };
        assert.isUndefined(
          yield* resolveImplementationSimRunForLineage({
            ...lineage,
            handoffTaskIds: [reviewerTask],
          }),
        );
        const implementation = yield* resolveImplementationSimRunForLineage({
          ...lineage,
          handoffTaskIds: [reviewerTask, coderTask],
        });
        assert.isDefined(implementation);
        if (implementation === undefined) return;
        assert.equal(implementation.model, coder.model);
        const verifiedRun = yield* resolveThreadSimRun(
          lineage.threads,
          coder.threadId,
          coder.runId,
        );
        assert.deepEqual(verifiedRun, implementation);
        const inject = sim.recordInjection(coder, [record.id]).pipe(
          Effect.provideService(Sim.SimMemoryAcceptedSelection, {
            run: coder,
            records: [{ recordId: record.id, revision: record.revision }],
          }),
        );
        yield* inject;
        yield* inject;
        const approval = delegatedReviewSimEvidence({
          taskId: reviewerTask,
          terminalRunId: RunId.make("reviewer-first-run"),
          receiptFailed: false,
          summary: "PASS",
          at: "2026-11-28T09:59:59.000Z",
        });
        assert.isDefined(approval);
        if (approval === undefined) return;
        yield* recordSimRunOutcomeBestEffort(Option.some(sim), implementation, approval);
        const afterApproval = (yield* sim.list(operator, {})).records[0]?.modelStats ?? [];
        assert.deepEqual(
          afterApproval.map(({ model, passes }) => [model, passes]),
          [[coder.model, 1]],
        );
        const evidence = [
          { source: "verify", key: "verify:test:pass:x", result: "pass", expected: "confirmed" },
          {
            source: "review",
            key: "review:review-task:reviewer-run",
            result: "fail",
            expected: "regressed",
          },
          {
            source: "receipt",
            key: "receipt:rcpt_coder-task:coder-run",
            result: "pass",
            expected: "confirmed",
          },
          {
            source: "checklist",
            key: "checklist:retry:item-1:coder-run:1",
            result: "retry",
            expected: "confirmed",
          },
        ] as const;
        for (const [index, { expected, ...outcome }] of evidence.entries()) {
          const target: Sim.SimRunRef | undefined =
            outcome.source === "verify" ? verifiedRun : implementation;
          assert.isDefined(target);
          if (target === undefined) return;
          const recordOutcome = recordSimRunOutcomeBestEffort(Option.some(sim), target, {
            ...outcome,
            summary: outcome.key,
            at: `2026-11-28T10:00:0${index}.000Z`,
          });
          yield* recordOutcome;
          yield* recordOutcome;
          const stats = (yield* sim.list(operator, {})).records[0]?.modelStats ?? [];
          assert.deepEqual(
            stats.map(({ model, transferStatus }) => [model, transferStatus]),
            [[coder.model, expected]],
          );
        }
        const [stats] = (yield* sim.list(operator, {})).records[0]!.modelStats;
        assert.deepEqual(
          [stats?.injections, stats?.passes, stats?.fails, stats?.retries],
          [1, 3, 1, 1],
        );
        assert.equal(stats!.passes / (stats!.passes + stats!.fails), 3 / 4);
        const revision = yield* sim.revise(operator, {
          requestId: "adapt",
          id: record.id,
          expectedRevision: record.revision,
          mode: "update_in_place",
          fields: { text: "Run focused verification with the correct scope" },
        });
        const fixRun = { ...coder, runId: RunId.make("fixed") };
        yield* sim.recordInjection(fixRun, [revision.id]).pipe(
          Effect.provideService(Sim.SimMemoryAcceptedSelection, {
            run: fixRun,
            records: [{ recordId: revision.id, revision: revision.revision }],
          }),
        );
        yield* recordSimRunOutcomeBestEffort(Option.some(sim), fixRun, {
          source: "checklist",
          key: "checklist:complete:item-1:fixed",
          result: "pass",
          summary: "Verified the fix",
          at: "2026-11-28T10:00:04.000Z",
        });
        const revised = (yield* sim.list(operator, {})).records.find(
          (row) => row.revision === revision.revision,
        );
        assert.equal(revised?.modelStats[0]?.transferStatus, "adapted");
      }).pipe(
        Effect.provide(simLayer.pipe(Layer.provideMerge(ServerConfig.layerTest(root, root)))),
      );
    }).pipe(Effect.provide(node)),
  );

  const target = TrimmedNonEmptyString.make("target.ts");
  it.live.each([
    { paths: [target] },
    { scopedOnly: true },
    { paths: [target], scopedOnly: false },
    { paths: [target], scopedOnly: true },
  ] as const)("records verification outcomes for full diffs only (%j)", (partialScope) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        path.join(root, "package.json"),
        '{"name":"fixture","scripts":{"typecheck":"tsc --noEmit"}}',
      );
      yield* fs.writeFileString(path.join(root, "target.ts"), "export const x = 1;");
      const outcomes: Sim.SimRunEvidence[] = [];
      let output = "";
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(101),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(output ? 2 : 0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(output)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
      const verifyLayer = Verify.layer.pipe(
        Layer.provide(
          Layer.mock(Sim.SimMemoryService)({
            recordRunOutcome: (run, evidence) =>
              Effect.sync(() => {
                assert.deepEqual(run, coder);
                outcomes.push(evidence);
              }),
          }),
        ),
        Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin" })),
        Layer.provide(
          Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
            contains: () => Effect.succeed(true),
            assertContains: () => Effect.void,
          }),
        ),
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            execute: ({ args }) =>
              Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: args.includes("--show-toplevel")
                  ? root
                  : args.includes("rev-parse")
                    ? "a".repeat(40)
                    : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
            listReviewChangedPaths: () =>
              Effect.succeed({ worktreeRoot: root, files: ["target.ts"] }),
          }),
        ),
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        Layer.provide(ServerConfig.layerTest(root, root)),
      );
      yield* Effect.gen(function* () {
        const service = yield* Verify.ReviewVerificationService;
        const cwd = TrimmedNonEmptyString.make(root);
        const scoped = { mode: "typecheck", cwd, files: [target] } as const;
        const diff = { runId: TrimmedNonEmptyString.make("diff-check"), cwd };
        const partial = { ...diff, ...partialScope };
        const command = TrimmedNonEmptyString.make("node --version");
        const options = { verifiedRun: coder, checklistVerifyCmd: command };
        const passingPartial = yield* service.verifyDiff(partial, options);
        output = "target.ts(1,1): error TS2322: Target failed";
        const failingPartial = yield* service.verifyDiff(
          { ...partial, verifyCmd: command },
          options,
        );
        assert.equal(passingPartial.status, "passed");
        assert.equal(failingPartial.status, "failed");
        assert.deepEqual(
          {
            inheritedCommand: passingPartial.checks.find((check) => check.source === "verify_cmd")
              ?.status,
            explicitCommand: failingPartial.checks.find((check) => check.source === "verify_cmd")
              ?.status,
            simOutcomes: outcomes.map(({ result }) => result),
          },
          { inheritedCommand: "skipped", explicitCommand: "failed", simOutcomes: [] },
        );

        output = "";
        yield* service.verify(scoped, options);
        const passingDiff = yield* service.verifyDiff(diff, options);
        assert.equal(
          passingDiff.status,
          "passed",
          String(passingDiff.checks.map(({ source, logTail }) => [source, logTail])),
        );
        output = "target.ts(1,1): error TS2322: Target failed";
        yield* service.verify(scoped, options);
        yield* service.verifyDiff(diff, options);
        output = "other.ts(1,1): error TS2322: Unrelated failure";
        const unrelated = yield* service.verify(scoped, options);
        assert.equal(unrelated.counts.targetFileErrors, 0);
        yield* service.verify(scoped, { ...options, isIndependentReviewer: true });
        yield* service.verifyDiff(diff, { ...options, isIndependentReviewer: true });
        assert.deepEqual(
          outcomes.map(({ key, result }) => [key.startsWith("verify_diff:"), result]),
          [
            [false, "pass"],
            [true, "pass"],
            [false, "fail"],
            [true, "fail"],
            [false, "pass"],
          ],
        );
      }).pipe(Effect.provide(verifyLayer));
    }).pipe(Effect.provide(node)),
  );
});
