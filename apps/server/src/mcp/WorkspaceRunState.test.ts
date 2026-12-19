import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@egresscode/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { describe, expect, it, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  computeWorkspaceFileSignature,
  formatWorkspaceRunKey,
  INSPECTOR_FREE_DUPLICATE_READS,
  INSPECTOR_HARD_CALL_CAP,
  INSPECTOR_HARD_LINE_CAP,
  INSPECTOR_SOFT_CALL_WARN,
  INSPECTOR_SOFT_LINE_WARN,
  resolveWorkspaceCallerIdentity,
  resolveWorkspaceRunState,
  withInspectorReadBudget,
  WorkspaceRunState,
} from "./WorkspaceRunState.ts";

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

const makeScope = (
  thread?: McpInvocationContext.McpThreadCaller,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-ws-run-state-test"),
  capabilities: new Set(),
  issuedAt: 1_700_000_000_000,
  requestNamespace: "test",
  thread,
  client: undefined,
});

const makeRun = (
  id: string,
  ordinal: number,
  status: OrchestrationV2Run["status"],
): OrchestrationV2Run =>
  ({
    id: RunId.make(id),
    ordinal,
    status,
    requestedAt: DateTime.makeUnsafe("2026-09-04T12:00:00Z"),
  }) as OrchestrationV2Run;

describe("computeWorkspaceFileSignature", () => {
  it("truncates fractional mtimeMs and invalidates on sub-millisecond content edits", () => {
    const sigA = computeWorkspaceFileSignature(1700000000123.9, 12, "const a = 1;");
    const sigB = computeWorkspaceFileSignature(1700000000123.1, 12, "const a = 1;");
    const sigChanged = computeWorkspaceFileSignature(1700000000123.9, 12, "const a = 2;");

    expect(sigA).toBe(sigB);
    expect(sigA.startsWith("1700000000123:12:")).toBe(true);
    expect(sigChanged).not.toBe(sigA);
  });
});

describe("WorkspaceRunState store", () => {
  effectIt.effect.each(
    (["compaction", "first boundary", "advanced boundary", "explicit clear"] as const).flatMap(
      (reset) =>
        (
          [
            "legacy",
            "session first",
            "run first",
            "formatted session with newline",
            "legacy session with newline",
            "versioned prefix thread",
            "legacy versioned prefix run",
            "legacy versioned prefix session",
          ] as const
        ).map((order) => ({ reset, order })),
    ),
  )("invalidates only the target thread's run-only caches on $reset ($order)", ({ reset, order }) =>
    Effect.gen(function* () {
      const store = yield* WorkspaceRunState;

      const cacheFor = (runKey: string) => {
        const identity = { threadId: undefined, runKey, canonicalRoot: "/repo" };
        const slice = {
          ...identity,
          relPath: "a.ts",
          displayPath: "a.ts",
          startLine: 1,
          endLine: 20,
          fileSignature: "v1",
        };
        const lesson = {
          ...identity,
          displayRoot: "/repo",
          signature: "seed",
          role: undefined,
          paths: [],
          status: "active",
          domain: undefined,
          problemGroup: undefined,
          model: undefined,
          limit: 10,
          maxBytes: 4096,
          truncated: false,
          lessonCount: 1,
        };
        const scratch = {
          ...identity,
          teamThreadId: "team",
          filterSignature: "all",
          revision: "r1",
          byteLength: 64,
          exists: true,
        };
        const diff = {
          ...identity,
          scopeKey: "staged",
          treeFingerprint: "tree-1",
          totalLines: 4,
          lineCount: 4,
          byteLength: 64,
        };
        store.recordReadSlice(slice);
        store.recordLessonRead(lesson);
        store.recordScratchpadRead(scratch);
        store.recordDiffRead(diff);
        return () => ({
          slice: store.checkReadSlice(slice).deduplicated,
          lesson: store.checkLessonRead(lesson).deduplicated,
          scratch: store.checkScratchpadRead(scratch).deduplicated,
          diff: store.checkDiffRead(diff).deduplicated,
        });
      };
      const resolveRunKey = (id: string, providerSessionId: string, run?: OrchestrationV2Run) => {
        const threadId = ThreadId.make(id);
        return resolveWorkspaceCallerIdentity(store).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(
                McpInvocationContext.McpInvocationContext,
                makeScope({
                  threadId,
                  providerSessionId,
                  providerInstanceId: ProviderInstanceId.make("codex-personal"),
                }),
              ),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: { id: threadId },
                    runs: run === undefined ? [] : [run],
                  } as never),
              }),
            ),
          ),
          Effect.map((identity) => identity.runKey!),
        );
      };
      const sessionThread = "alpha";
      const runThread = "alpha::session:s";
      let targetThread = sessionThread;
      let otherThread = "alpha::beta";
      let targetRunKey = "alpha::run:r1";
      let otherRunKey = "alpha::beta::run:r1";
      if (order === "formatted session with newline") {
        targetRunKey = yield* resolveRunKey(sessionThread, "s\nr");
        expect(targetRunKey).toBe(formatWorkspaceRunKey(sessionThread, "session", "s\nr"));
        expect.soft(targetRunKey).not.toBe("alpha::session:s\nr");
      } else if (order === "legacy session with newline") {
        targetRunKey = "alpha::session:s\nr";
      } else if (order === "versioned prefix thread") {
        targetThread = "ec-runkey:v1";
        targetRunKey = yield* resolveRunKey(targetThread, "", makeRun("r1", 1, "running"));
        expect(targetRunKey).toBe(formatWorkspaceRunKey(targetThread, "run", "r1"));
      } else if (order === "legacy versioned prefix run") {
        targetThread = "ec-runkey:v1";
        targetRunKey = "ec-runkey:v1::run:r1";
      } else if (order === "legacy versioned prefix session") {
        targetThread = "ec-runkey:v1";
        targetRunKey = "ec-runkey:v1::session:s\nr";
      } else if (order !== "legacy") {
        const sessionKey = yield* resolveRunKey(sessionThread, "s::run:r");
        const runKey = yield* resolveRunKey(runThread, "", makeRun("r", 1, "running"));
        expect.soft(sessionKey).not.toBe(runKey);
        expect(sessionKey).toBe(formatWorkspaceRunKey(sessionThread, "session", "s::run:r"));
        expect(runKey).toBe(formatWorkspaceRunKey(runThread, "run", "r"));
        if (order === "session first") {
          targetRunKey = sessionKey;
          otherThread = runThread;
          otherRunKey = runKey;
        } else {
          targetThread = runThread;
          targetRunKey = runKey;
          otherThread = sessionThread;
          otherRunKey = sessionKey;
        }
      }
      const hits = { slice: true, lesson: true, scratch: true, diff: true };
      const misses = { slice: false, lesson: false, scratch: false, diff: false };
      const resetThread = (threadId: string) => {
        switch (reset) {
          case "compaction":
            store.consumeCompactionLedger(threadId, "compact");
            break;
          case "first boundary":
            store.syncThreadContextBoundary(threadId, 1);
            break;
          case "advanced boundary":
            store.syncThreadContextBoundary(threadId, 2);
            break;
          case "explicit clear":
            store.clearThreadLedger(threadId);
            break;
        }
      };

      if (reset === "advanced boundary") {
        store.syncThreadContextBoundary(targetThread, 1);
        store.syncThreadContextBoundary(otherThread, 1);
      }
      const checkOtherRun = cacheFor(otherRunKey);
      const checkOtherSession =
        order === "legacy" ? cacheFor("alpha::beta::session:s1") : undefined;
      expect.soft(store.hasThreadState(targetThread)).toBe(false);
      expect.soft(store.hasThreadState(otherThread)).toBe(true);
      expect(checkOtherRun()).toEqual(hits);
      if (checkOtherSession) expect(checkOtherSession()).toEqual(hits);

      const checkTarget = cacheFor(targetRunKey);
      expect(checkTarget()).toEqual(hits);
      expect.soft(store.hasThreadState(targetThread)).toBe(true);

      resetThread(targetThread);
      expect.soft(checkTarget()).toEqual(misses);
      expect.soft(store.hasThreadState(targetThread)).toBe(false);
      expect.soft(store.hasThreadState(otherThread)).toBe(true);
      expect.soft(checkOtherRun()).toEqual(hits);
      if (checkOtherSession) expect(checkOtherSession()).toEqual(hits);

      resetThread(otherThread);
      expect(checkOtherRun()).toEqual(misses);
      if (checkOtherSession) expect(checkOtherSession()).toEqual(misses);
      expect(store.hasThreadState(otherThread)).toBe(false);
    }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect("deduplicates file slices across runs in a thread until compaction", () =>
    Effect.gen(function* () {
      const store = yield* WorkspaceRunState;
      const threadId = ThreadId.make("thread-cross-run");
      const slice = {
        threadId,
        runKey: `${threadId}::run:run-1`,
        canonicalRoot: "/repo",
        relPath: "a.ts",
        displayPath: "a.ts",
        startLine: 1,
        endLine: 20,
        fileSignature: "v1",
      };
      store.recordReadSlice(slice);
      expect(store.checkReadSlice(slice)).toMatchObject({
        deduplicated: true,
        stub: expect.stringContaining("earlier in this run"),
      });
      expect(store.checkReadSlice({ ...slice, runKey: "other-run" }).deduplicated).toBe(false);

      const first = { ...slice, sessionKey: "provider-thread:pt-1" };
      store.recordReadSlice(first);
      expect(store.checkReadSlice(first)).toMatchObject({
        deduplicated: true,
        stub: expect.stringContaining("earlier in this run"),
      });
      const next = { ...first, runKey: `${threadId}::run:run-2`, startLine: 2 };
      expect(store.checkReadSlice(next)).toMatchObject({
        deduplicated: true,
        stub: expect.stringContaining("earlier in this conversation"),
      });
      const side = { ...next, sessionKey: "provider-thread:pt-2" };
      expect(store.checkReadSlice(side).deduplicated).toBe(false);
      store.recordReadSlice({ ...side, fileSignature: "v2" });
      expect(store.checkReadSlice({ ...next, runKey: `${threadId}::run:run-3` }).deduplicated).toBe(
        true,
      );
      expect(store.getRunStallStatus(next.runKey).totalDeduplicatedReads).toBe(1);
      expect(store.checkReadSlice({ ...next, force: true }).deduplicated).toBe(false);
      expect(store.checkReadSlice({ ...next, threadId: "other-thread" }).deduplicated).toBe(false);
      store.consumeCompactionLedger(threadId, "compact");
      store.recordReadSlice({ ...next, startLine: 10 });
      expect(store.checkReadSlice(next).deduplicated).toBe(false);

      const combined = { ...next, runKey: "run-4", startLine: 5, endLine: 15 };
      store.recordReadSlice(combined);
      expect(store.checkReadSlice({ ...combined, endLine: 20 })).toMatchObject({
        stub: expect.stringContaining("earlier in this conversation"),
      });
      const reread = { ...combined, startLine: 1, endLine: 20 };
      store.recordReadSlice(reread);
      expect(store.checkReadSlice(reread)).toMatchObject({
        stub: expect.stringContaining("earlier in this run"),
      });
    }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect("reuses startup lessons only for an unchanged bare query", () =>
    Effect.gen(function* () {
      const store = yield* WorkspaceRunState;
      const seed = {
        threadId: "thread-startup",
        canonicalRoot: "/repo",
        signature: "seed:overlay",
        role: "coder",
        truncated: true,
        lessonCount: 6,
      };
      const query = {
        ...seed,
        runKey: undefined,
        displayRoot: "/repo",
        paths: [],
        status: "active",
        includeRevised: true,
        domain: undefined,
        problemGroup: undefined,
        model: undefined,
        limit: 60,
        maxBytes: 32_768,
      };
      store.seedPreinjectedLessonRead(seed);
      expect(store.checkLessonRead(query)).toMatchObject({
        deduplicated: true,
        priorLessonCount: 6,
        note: expect.stringContaining(
          "6 top-ranked lessons were included in startup context (truncated)",
        ),
      });
      expect(store.checkLessonRead(query)).toMatchObject({
        note: expect.stringMatching(/paths.*domain.*ec_lesson_search.*force: true/),
      });
      for (const change of [
        { threadId: "other-thread" },
        { paths: ["src/a.ts"] },
        { role: "reviewer" },
        { includeRevised: false },
        { limit: 1 },
        { limit: 61 },
        { maxBytes: 40_000 },
        { force: true },
      ]) {
        expect(store.checkLessonRead({ ...query, ...change }).deduplicated).toBe(false);
      }
      store.invalidateLessonReads("/repo");
      expect(store.checkLessonRead(query).deduplicated).toBe(false);
    }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "keys scratchpad and diff reads by thread and invalidates them on context changes",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const threadId = "thread-cache";
        const scratch = {
          threadId,
          sessionKey: "provider-thread:pt-1",
          runKey: "run-1",
          teamThreadId: "team",
          filterSignature: "verified",
          revision: "r1",
          byteLength: 64,
          exists: true,
        };
        const diff = {
          threadId,
          sessionKey: "provider-thread:pt-1",
          runKey: "run-1",
          canonicalRoot: "/repo",
          scopeKey: "staged",
          treeFingerprint: "tree-1",
          totalLines: 4,
          lineCount: 4,
          byteLength: 64,
        };
        store.recordScratchpadRead(scratch);
        store.recordDiffRead(diff);
        const nextScratch = { ...scratch, runKey: "run-2" };
        const nextDiff = { ...diff, runKey: "run-2" };
        expect(store.checkScratchpadRead(nextScratch).deduplicated).toBe(true);
        expect(
          store.checkScratchpadRead({ ...nextScratch, filterSignature: "all" }).deduplicated,
        ).toBe(false);
        expect(store.checkScratchpadRead({ ...nextScratch, revision: "r2" }).deduplicated).toBe(
          false,
        );
        expect(store.checkDiffRead(nextDiff).deduplicated).toBe(true);
        const sideScratch = { ...nextScratch, sessionKey: "run:fresh" };
        const sideDiff = { ...nextDiff, sessionKey: "run:fresh" };
        expect(store.checkScratchpadRead(sideScratch).deduplicated).toBe(false);
        expect(store.checkDiffRead(sideDiff).deduplicated).toBe(false);
        store.recordScratchpadRead({ ...sideScratch, revision: "side" });
        store.recordDiffRead({ ...sideDiff, treeFingerprint: "side" });
        expect(store.checkScratchpadRead({ ...nextScratch, runKey: "run-3" }).deduplicated).toBe(
          true,
        );
        expect(store.checkDiffRead({ ...nextDiff, runKey: "run-3" }).deduplicated).toBe(true);
        expect(store.checkDiffRead({ ...nextDiff, canonicalRoot: "/other" }).deduplicated).toBe(
          false,
        );
        expect(store.checkDiffRead({ ...nextDiff, scopeKey: "unstaged" }).deduplicated).toBe(false);
        expect(store.checkDiffRead({ ...nextDiff, treeFingerprint: "tree-2" }).deduplicated).toBe(
          false,
        );
        expect(store.checkDiffRead({ ...nextDiff, force: true }).deduplicated).toBe(false);

        const runScratch = { ...scratch, sessionKey: undefined };
        const runDiff = { ...diff, sessionKey: undefined };
        store.recordScratchpadRead(runScratch);
        store.recordDiffRead(runDiff);
        expect(store.checkScratchpadRead(runScratch).deduplicated).toBe(true);
        expect(store.checkDiffRead(runDiff).deduplicated).toBe(true);
        expect(store.checkScratchpadRead({ ...runScratch, runKey: "run-2" }).deduplicated).toBe(
          false,
        );
        expect(store.checkDiffRead({ ...runDiff, runKey: "run-2" }).deduplicated).toBe(false);

        const fallbackScratch = { ...scratch, threadId: undefined };
        store.recordScratchpadRead(fallbackScratch);
        expect(store.checkScratchpadRead(fallbackScratch).deduplicated).toBe(true);
        store.invalidateScratchpadReads("team");
        expect(store.checkScratchpadRead(nextScratch).deduplicated).toBe(false);
        expect(store.checkScratchpadRead(fallbackScratch).deduplicated).toBe(false);
        expect(store.checkScratchpadRead({ ...sideScratch, revision: "side" }).deduplicated).toBe(
          false,
        );
        expect(store.checkDiffRead(nextDiff).deduplicated).toBe(true);

        for (const reset of [
          () => store.consumeCompactionLedger(threadId, "compact"),
          () => store.syncThreadContextBoundary(threadId, 1),
          () => store.clearThreadLedger(threadId),
        ]) {
          store.recordScratchpadRead(scratch);
          store.recordDiffRead(diff);
          reset();
          expect(store.checkScratchpadRead(nextScratch).deduplicated).toBe(false);
          expect(store.checkDiffRead(nextDiff).deduplicated).toBe(false);
        }
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect("deduplicates unchanged lesson reads and respects their invalidation", () =>
    Effect.gen(function* () {
      const store = yield* WorkspaceRunState;
      const threadId = ThreadId.make("thread-lesson-reads");
      const query = {
        runKey: `${threadId}::run:run-1`,
        threadId,
        sessionKey: "provider-thread:pt-1",
        canonicalRoot: "C:/Example/Repo",
        displayRoot: "C:/Example/Repo",
        signature: "seed:overlay",
        role: "coder",
        paths: ["src/b.ts", "src/a.ts"],
        status: "active",
        domain: "runtime",
        problemGroup: "context",
        model: "example",
        limit: 10,
        maxBytes: 4096,
      };
      const record = (truncated = false) =>
        store.recordLessonRead({ ...query, truncated, lessonCount: 1 });
      const miss = { deduplicated: false };
      expect(store.checkLessonRead(query)).toEqual(miss);
      record();
      expect(store.checkLessonRead(query)).toMatchObject({
        note: expect.stringContaining("read earlier in this run"),
      });
      const next = { ...query, runKey: `${threadId}::run:run-2` };
      expect(store.checkLessonRead(next)).toMatchObject({
        note: expect.stringContaining("read earlier in this conversation"),
      });
      const runQuery = { ...query, sessionKey: undefined };
      store.recordLessonRead({ ...runQuery, truncated: false, lessonCount: 1 });
      expect(store.checkLessonRead(runQuery)).toMatchObject({
        deduplicated: true,
        note: expect.stringContaining("earlier in this run"),
      });
      expect(store.checkLessonRead({ ...runQuery, runKey: next.runKey })).toEqual(miss);

      const side = { ...next, sessionKey: "provider-thread:pt-2" };
      expect(store.checkLessonRead(side)).toEqual(miss);
      store.recordLessonRead({ ...side, truncated: false, lessonCount: 2 });
      expect(store.checkLessonRead({ ...next, runKey: `${threadId}::run:run-3` })).toMatchObject({
        priorLessonCount: 1,
      });
      expect(
        store.checkLessonRead({
          ...query,
          canonicalRoot: "c:\\example\\repo\\",
          paths: [...query.paths].reverse(),
          limit: 20,
          maxBytes: 8192,
        }),
      ).toMatchObject({ deduplicated: true, priorLessonCount: 1 });
      for (const filter of [
        { role: "reviewer" },
        { paths: [] },
        { status: "all" },
        { domain: undefined },
        { problemGroup: undefined },
        { model: undefined },
        { limit: 9 },
        { maxBytes: 2048 },
        { threadId: undefined, runKey: undefined },
        { canonicalRoot: "C:/Example/Other" },
      ]) {
        expect(store.checkLessonRead({ ...query, ...filter })).toEqual(miss);
      }
      expect(store.checkLessonRead({ ...query, force: true })).toEqual(miss);
      for (let count = 0; count < 10; count++) {
        store.checkLessonRead(query);
      }
      expect(store.checkLessonRead(query)).toMatchObject({
        note: expect.stringContaining("[stall_warning:"),
      });

      record(true);
      expect(store.checkLessonRead(query)).toMatchObject({ deduplicated: true });
      expect(store.checkLessonRead({ ...query, limit: 20 })).toEqual(miss);
      expect(store.checkLessonRead({ ...query, maxBytes: 8192 })).toEqual(miss);
      expect(store.checkLessonRead({ ...query, signature: "seed:edited" })).toEqual(miss);
      expect(store.checkLessonRead(query)).toEqual(miss);

      const noIdentity = { ...query, threadId: undefined, runKey: undefined };
      store.recordLessonRead({ ...noIdentity, truncated: false, lessonCount: 1 });
      expect(store.checkLessonRead(noIdentity)).toEqual(miss);
      record();
      store.invalidateLessonReads("c:/example/repo/");
      expect(store.checkLessonRead(query)).toEqual(miss);
      record();
      expect(store.hasThreadState(threadId)).toBe(true);
      store.consumeCompactionLedger(threadId, "compaction-1");
      expect(store.checkLessonRead(query)).toEqual(miss);
      record();
      store.syncThreadContextBoundary(threadId, 1);
      store.syncThreadContextBoundary(threadId, 2);
      expect(store.checkLessonRead(query)).toEqual(miss);
    }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "deduplicates exact and subset slices, coalesces adjacent ranges, and does not deduplicate partial overlaps",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const threadId = ThreadId.make("thread-dedup-1");
        const runKey = `${threadId}::run:run-1`;
        const sig = computeWorkspaceFileSignature(1000, 500, "file-v1");

        expect(
          store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: "src/foo.ts",
            displayPath: "src/foo.ts",
            startLine: 10,
            endLine: 40,
            fileSignature: sig,
          }),
        ).toEqual({ deduplicated: false });

        store.recordReadSlice({
          runKey,
          threadId,
          canonicalRoot: "/repo",
          relPath: "src/foo.ts",
          displayPath: "src/foo.ts",
          startLine: 10,
          endLine: 40,
          fileSignature: sig,
          symbolLabel: "fn alpha",
        });

        // Exact match -> deduplicated
        expect(
          store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: "src/foo.ts",
            displayPath: "src/foo.ts",
            startLine: 10,
            endLine: 40,
            fileSignature: sig,
          }),
        ).toEqual({
          deduplicated: true,
          coveredStartLine: 10,
          coveredEndLine: 40,
          stub: "src/foo.ts: already read earlier in this run at L10-L40; pass force: true to re-read",
        });

        // Strict subset -> deduplicated with enclosing interval
        expect(
          store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: "src/foo.ts",
            displayPath: "src/foo.ts",
            startLine: 15,
            endLine: 25,
            fileSignature: sig,
          }),
        ).toEqual({
          deduplicated: true,
          coveredStartLine: 10,
          coveredEndLine: 40,
          stub: "src/foo.ts: already read earlier in this run at L10-L40; pass force: true to re-read",
        });

        // Non-covered partial overlap -> NOT deduplicated
        expect(
          store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: "src/foo.ts",
            displayPath: "src/foo.ts",
            startLine: 30,
            endLine: 55,
            fileSignature: sig,
          }),
        ).toEqual({ deduplicated: false });

        // force: true bypasses deduplication
        expect(
          store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: "src/foo.ts",
            displayPath: "src/foo.ts",
            startLine: 10,
            endLine: 40,
            fileSignature: sig,
            force: true,
          }),
        ).toEqual({ deduplicated: false });

        // Adjacent range coalesces [10,40] + [41,70] -> [10,70]
        store.recordReadSlice({
          runKey,
          threadId,
          canonicalRoot: "/repo",
          relPath: "src/foo.ts",
          displayPath: "src/foo.ts",
          startLine: 41,
          endLine: 70,
          fileSignature: sig,
        });

        expect(
          store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: "src/foo.ts",
            displayPath: "src/foo.ts",
            startLine: 35,
            endLine: 50,
            fileSignature: sig,
          }),
        ).toEqual({
          deduplicated: true,
          coveredStartLine: 10,
          coveredEndLine: 70,
          stub: "src/foo.ts: already read earlier in this run at L10-L70; pass force: true to re-read",
        });
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "invalidates both run dedup cache and thread visited-ranges ledger when fileSignature changes (including sub-ms content edits)",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const threadId = ThreadId.make("thread-sig-invalidate");
        const runKey = `${threadId}::run:run-1`;
        const sigV1 = computeWorkspaceFileSignature(2000, 10, "aaaaaaaaaa");
        const sigV2 = computeWorkspaceFileSignature(2000, 10, "bbbbbbbbbb");

        store.recordReadSlice({
          runKey,
          threadId,
          canonicalRoot: "/repo",
          relPath: "src/edited.ts",
          displayPath: "src/edited.ts",
          startLine: 1,
          endLine: 30,
          fileSignature: sigV1,
          symbolLabel: "fn oldVersion",
        });
        store.recordReadSlice({
          runKey,
          threadId,
          canonicalRoot: "/repo",
          relPath: "src/untouched.ts",
          displayPath: "src/untouched.ts",
          startLine: 5,
          endLine: 20,
          fileSignature: computeWorkspaceFileSignature(1500, 5, "hello"),
        });

        // Check with updated content signature invalidates both run dedup and ledger entry for edited.ts
        expect(
          store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: "src/edited.ts",
            displayPath: "src/edited.ts",
            startLine: 1,
            endLine: 30,
            fileSignature: sigV2,
          }),
        ).toEqual({ deduplicated: false });

        const ledger = store.consumeCompactionLedger(threadId, "compaction:c1");
        expect(ledger).toBeDefined();
        expect(ledger).toContain("src/untouched.ts: L5-L20");
        expect(ledger).not.toContain("src/edited.ts");
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "bumps compactionEpoch on consumeCompactionLedger, invalidating raw dedup while emitting ledger once per marker",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const threadId = ThreadId.make("thread-compaction");
        const runKey = `${threadId}::run:run-1`;
        const sig = computeWorkspaceFileSignature(3000, 200, "content");

        store.recordReadSlice({
          runKey,
          threadId,
          canonicalRoot: "/repo",
          relPath: "src/service.ts",
          displayPath: "src/service.ts",
          startLine: 10,
          endLine: 85,
          fileSignature: sig,
          symbolLabel: "fn foo",
        });
        store.recordReadSlice({
          runKey,
          threadId,
          canonicalRoot: "/repo",
          relPath: "src/service.ts",
          displayPath: "src/service.ts",
          startLine: 120,
          endLine: 150,
          fileSignature: sig,
        });

        // Before compaction: deduplicated
        expect(
          store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: "src/service.ts",
            displayPath: "src/service.ts",
            startLine: 10,
            endLine: 85,
            fileSignature: sig,
          }).deduplicated,
        ).toBe(true);

        // First consumption for marker-1 returns formatted ledger
        const first = store.consumeCompactionLedger(threadId, "compaction:item-1:10");
        expect(first).toBeDefined();
        expect(first).toContain("<workspace_read_ledger>");
        expect(first).toContain(
          "Visited workspace ranges earlier in this session (re-read only if needed):",
        );
        expect(first).toContain("- src/service.ts: L10-L85 [fn foo], L120-L150");
        expect(first).toContain("</workspace_read_ledger>");

        // Idempotent for same marker
        expect(store.consumeCompactionLedger(threadId, "compaction:item-1:10")).toBeUndefined();

        // After compaction epoch bump: raw dedup is invalidated so post-compaction read gets raw lines
        expect(
          store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: "src/service.ts",
            displayPath: "src/service.ts",
            startLine: 10,
            endLine: 85,
            fileSignature: sig,
          }),
        ).toEqual({ deduplicated: false });

        // A subsequent distinct compaction marker emits again
        const second = store.consumeCompactionLedger(threadId, "compaction:item-2:25");
        expect(second).toContain("- src/service.ts: L10-L85 [fn foo], L120-L150");
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "clears thread ledger and dedup state on clearThreadLedger and freshContext boundary advance",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const threadId = ThreadId.make("thread-fresh-context");
        const runKey = `${threadId}::session:s1`;
        const sig = computeWorkspaceFileSignature(4000, 50, "v1");

        store.recordReadSlice({
          runKey,
          threadId,
          canonicalRoot: "/repo",
          relPath: "src/before.ts",
          displayPath: "src/before.ts",
          startLine: 1,
          endLine: 40,
          fileSignature: sig,
        });

        // Advancing context boundary clears prior ledger & dedup state
        store.syncThreadContextBoundary(threadId, 3);
        expect(
          store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: "src/before.ts",
            displayPath: "src/before.ts",
            startLine: 1,
            endLine: 40,
            fileSignature: sig,
          }),
        ).toEqual({ deduplicated: false });
        expect(store.consumeCompactionLedger(threadId, "compaction:post-reset")).toBeUndefined();

        // Reads after the boundary are preserved when syncing the same boundary ordinal again
        store.recordReadSlice({
          runKey,
          threadId,
          canonicalRoot: "/repo",
          relPath: "src/after.ts",
          displayPath: "src/after.ts",
          startLine: 1,
          endLine: 25,
          fileSignature: sig,
        });
        store.syncThreadContextBoundary(threadId, 3);
        const afterLedger = store.consumeCompactionLedger(threadId, "compaction:after-boundary");
        expect(afterLedger).toContain("src/after.ts: L1-L25");
        expect(afterLedger).not.toContain("src/before.ts");

        // Explicit clearThreadLedger wipes everything
        store.clearThreadLedger(threadId);
        expect(store.consumeCompactionLedger(threadId, "compaction:after-clear")).toBeUndefined();
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "enforces 48-file LRU cap, 1,600-byte rendered ledger cap, and bounded LRU eviction for runs/threads",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const threadId = ThreadId.make("thread-caps");
        const runKey = `${threadId}::run:run-caps`;
        const sig = computeWorkspaceFileSignature(5000, 10, "x");

        // Record 60 files with long paths and symbols
        for (let i = 1; i <= 60; i++) {
          const path = `packages/sub-module-${String(i).padStart(2, "0")}/src/very-long-component-name-${i}.ts`;
          store.recordReadSlice({
            runKey,
            threadId,
            canonicalRoot: "/repo",
            relPath: path,
            displayPath: path,
            startLine: 1,
            endLine: 80,
            fileSignature: sig,
            symbolLabel: `fn handler_${i}`,
          });
        }

        const ledger = store.consumeCompactionLedger(threadId, "compaction:caps-1");
        expect(ledger).toBeDefined();
        expect(utf8ByteLength(ledger!)).toBeLessThanOrEqual(1_600);
        // Most recent files are kept; oldest (file 1..12 evicted by 48-file LRU) are absent
        expect(ledger).toContain("very-long-component-name-60.ts");
        expect(ledger).not.toContain("very-long-component-name-1.ts");
        expect(ledger).not.toContain("very-long-component-name-12.ts");

        // Verify 256-run LRU eviction
        for (let r = 1; r <= 270; r++) {
          const rk = `thread-lru::run:run-${r}`;
          store.recordReadSlice({
            runKey: rk,
            threadId: undefined,
            canonicalRoot: "/repo",
            relPath: "a.ts",
            displayPath: "a.ts",
            startLine: 1,
            endLine: 10,
            fileSignature: sig,
          });
        }
        // Earliest run evicted, latest run retained
        expect(
          store.checkReadSlice({
            runKey: "thread-lru::run:run-1",
            threadId: undefined,
            canonicalRoot: "/repo",
            relPath: "a.ts",
            displayPath: "a.ts",
            startLine: 1,
            endLine: 10,
            fileSignature: sig,
          }).deduplicated,
        ).toBe(false);
        expect(
          store.checkReadSlice({
            runKey: "thread-lru::run:run-270",
            threadId: undefined,
            canonicalRoot: "/repo",
            relPath: "a.ts",
            displayPath: "a.ts",
            startLine: 1,
            endLine: 10,
            fileSignature: sig,
          }).deduplicated,
        ).toBe(true);

        // Verify 128-thread LRU eviction
        for (let t = 1; t <= 140; t++) {
          const tid = ThreadId.make(`thread-evict-${t}`);
          store.recordReadSlice({
            runKey: undefined,
            threadId: tid,
            canonicalRoot: "/repo",
            relPath: "b.ts",
            displayPath: "b.ts",
            startLine: 1,
            endLine: 5,
            fileSignature: sig,
          });
        }
        expect(store.hasThreadState(ThreadId.make("thread-evict-1"))).toBe(false);
        expect(store.hasThreadState(ThreadId.make("thread-evict-140"))).toBe(true);
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "enforces exact leaf-inspector soft warn (18 calls / 2,000 lines) and hard cap (25 calls / 3,000 lines) boundaries",
    () =>
      Effect.gen(function* () {
        expect(INSPECTOR_SOFT_CALL_WARN).toBe(18);
        expect(INSPECTOR_HARD_CALL_CAP).toBe(25);
        expect(INSPECTOR_SOFT_LINE_WARN).toBe(2_000);
        expect(INSPECTOR_HARD_LINE_CAP).toBe(3_000);

        const store = yield* WorkspaceRunState;

        // Call-count boundary: 1..17 no warn, 18..25 soft warn, pre-check after 25 blocks
        const callRunKey = "thread-insp-calls::run:r1";
        for (let i = 1; i <= 17; i++) {
          expect(store.checkInspectorReadBudget(callRunKey).allowed).toBe(true);
          const usage = store.recordInspectorReadUsage(callRunKey, 10);
          expect(usage.calls).toBe(i);
          expect(usage.softWarning).toBeUndefined();
        }
        const at18 = store.recordInspectorReadUsage(callRunKey, 10);
        expect(at18.calls).toBe(18);
        expect(at18.softWarning).toBe(
          "\n\n[inspector_budget: 18/25 calls, 180/3000 lines - wrap up exploration and synthesize your evidence brief soon]",
        );

        for (let i = 19; i <= 25; i++) {
          expect(store.checkInspectorReadBudget(callRunKey).allowed).toBe(true);
          const usage = store.recordInspectorReadUsage(callRunKey, 10);
          expect(usage.calls).toBe(i);
          expect(usage.softWarning).toBeDefined();
        }

        const blockedByCalls = store.checkInspectorReadBudget(callRunKey);
        expect(blockedByCalls).toEqual({
          allowed: false,
          calls: 25,
          lines: 250,
          message:
            "Leaf-inspector read budget exhausted (25/25 calls, 250/3,000 lines). Do not call ec_ws_read or ec_ws_search again; synthesize your evidence brief from the gathered findings and finish now.",
        });

        // Line-count boundary: 1,999 lines no warn, 2,000 lines soft warn, 2,999 allowed, 3,000 blocks
        const lineRunKey = "thread-insp-lines::run:r2";
        const at1999 = store.recordInspectorReadUsage(lineRunKey, 1_999);
        expect(at1999.softWarning).toBeUndefined();

        const at2000 = store.recordInspectorReadUsage(lineRunKey, 1);
        expect(at2000.lines).toBe(2_000);
        expect(at2000.softWarning).toBe(
          "\n\n[inspector_budget: 2/25 calls, 2000/3000 lines - wrap up exploration and synthesize your evidence brief soon]",
        );

        const at2999 = store.recordInspectorReadUsage(lineRunKey, 999);
        expect(at2999.lines).toBe(2_999);
        expect(store.checkInspectorReadBudget(lineRunKey).allowed).toBe(true);

        store.recordInspectorReadUsage(lineRunKey, 1);
        const blockedByLines = store.checkInspectorReadBudget(lineRunKey);
        expect(blockedByLines).toEqual({
          allowed: false,
          calls: 4,
          lines: 3_000,
          message:
            "Leaf-inspector read budget exhausted (4/25 calls, 3000/3,000 lines). Do not call ec_ws_read or ec_ws_search again; synthesize your evidence brief from the gathered findings and finish now.",
        });
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "keeps wholly duplicate inspector reads off the 25-call cap until the bounded allowance runs out",
    () =>
      Effect.gen(function* () {
        expect(INSPECTOR_FREE_DUPLICATE_READS).toBe(6);
        const store = yield* WorkspaceRunState;
        const runKey = "thread-insp-free::run:r1";

        for (let i = 1; i <= INSPECTOR_FREE_DUPLICATE_READS; i += 1) {
          expect(store.checkInspectorReadBudget(runKey).allowed).toBe(true);
          const usage = store.recordInspectorReadUsage(runKey, 0, { duplicate: true });
          expect(usage).toEqual({ calls: 0, lines: 0, softWarning: undefined });
        }

        // The allowance is bounded: a looping duplicate is then charged like a genuine call.
        expect(store.checkInspectorReadBudget(runKey).allowed).toBe(true);
        expect(store.recordInspectorReadUsage(runKey, 0, { duplicate: true }).calls).toBe(1);

        for (let i = 2; i <= INSPECTOR_HARD_CALL_CAP; i += 1) {
          expect(store.checkInspectorReadBudget(runKey).allowed).toBe(true);
          const usage = store.recordInspectorReadUsage(runKey, 10);
          expect(usage.calls).toBe(i);
        }
        const denied = store.checkInspectorReadBudget(runKey);
        expect(denied.allowed).toBe(false);
        expect(denied.calls).toBe(INSPECTOR_HARD_CALL_CAP);
        expect(denied.lines).toBe(240);
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "refunds only explicit zero-line duplicates and keeps failed, empty, and unflagged calls charged across interleavings",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const runKey = "thread-insp-handler-dedup::run:r1";
        const slice = {
          runKey,
          threadId: "thread-insp-handler-dedup",
          canonicalRoot: "/repo",
          relPath: "src/a.ts",
          displayPath: "src/a.ts",
          startLine: 1,
          endLine: 20,
          fileSignature: "sig-a",
        };

        store.checkInspectorReadBudget(runKey);
        expect(store.checkReadSlice(slice).deduplicated).toBe(false);
        store.recordReadSlice(slice);
        expect(store.recordInspectorReadUsage(runKey, 20).calls).toBe(1);

        // Failed probe and empty search without explicit duplicate stay charged.
        store.checkInspectorReadBudget(runKey);
        expect(store.recordInspectorReadUsage(runKey, 0, { duplicate: false }).calls).toBe(2);
        store.checkInspectorReadBudget(runKey);
        expect(store.recordInspectorReadUsage(runKey, 0).calls).toBe(3);

        // checkReadSlice alone must NOT mutate run-wide duplicate state: an interleaved failing
        // probe or partially-duplicate zero-line batch settling without { duplicate: true } stays
        // charged, while the explicit { duplicate: true } invocation is refunded.
        store.checkInspectorReadBudget(runKey);
        expect(store.checkReadSlice(slice).deduplicated).toBe(true);
        store.checkInspectorReadBudget(runKey);
        expect(store.recordInspectorReadUsage(runKey, 0, { duplicate: false }).calls).toBe(5);
        expect(store.recordInspectorReadUsage(runKey, 0, { duplicate: true }).calls).toBe(4);
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "releases unused inspector call reservations on cancellation without disturbing settled usage",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const runKey = "thread-insp-release::run:r1";
        for (let i = 1; i <= INSPECTOR_HARD_CALL_CAP - 1; i += 1) {
          expect(store.checkInspectorReadBudget(runKey).allowed).toBe(true);
          expect(store.recordInspectorReadUsage(runKey, 10, { duplicate: false }).calls).toBe(i);
        }

        // No-op when no reservation is outstanding.
        store.releaseInspectorReadReservation(runKey);
        expect(store.checkInspectorReadBudget(runKey)).toEqual({
          allowed: true,
          calls: 25,
          lines: 240,
        });
        expect(store.checkInspectorReadBudget(runKey).allowed).toBe(false);

        // Releasing the reserved slot restores 24/25 so a new call can reserve slot 25.
        store.releaseInspectorReadReservation(runKey);
        expect(store.checkInspectorReadBudget(runKey)).toEqual({
          allowed: true,
          calls: 25,
          lines: 240,
        });
        expect(store.recordInspectorReadUsage(runKey, 5, { duplicate: false }).calls).toBe(25);

        // Once settled, releaseInspectorReadReservation cannot undo the charged call.
        store.releaseInspectorReadReservation(runKey);
        expect(store.checkInspectorReadBudget(runKey).allowed).toBe(false);
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "reserves inspector calls at check time so concurrent checks cannot overshoot the call cap",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const runKey = "thread-insp-concurrent::run:r1";
        for (let i = 1; i <= INSPECTOR_HARD_CALL_CAP - 1; i += 1) {
          store.checkInspectorReadBudget(runKey);
          store.recordInspectorReadUsage(runKey, 10);
        }

        // Three parallel calls check before any of them records usage: only one slot remains.
        const first = store.checkInspectorReadBudget(runKey);
        const second = store.checkInspectorReadBudget(runKey);
        const third = store.checkInspectorReadBudget(runKey);
        expect(first).toEqual({ allowed: true, calls: 25, lines: 240 });
        expect(second.allowed).toBe(false);
        expect(third.allowed).toBe(false);

        // A reserved call that turns out to be a wholly duplicate read releases its slot.
        const released = store.recordInspectorReadUsage(runKey, 0, { duplicate: true });
        expect(released.calls).toBe(24);
        const retry = store.checkInspectorReadBudget(runKey);
        expect(retry.allowed).toBe(true);
        const charged = store.recordInspectorReadUsage(runKey, 5);
        expect(charged).toEqual({
          calls: 25,
          lines: 245,
          softWarning:
            "\n\n[inspector_budget: 25/25 calls, 245/3000 lines - wrap up exploration and synthesize your evidence brief soon]",
        });
        expect(store.checkInspectorReadBudget(runKey).allowed).toBe(false);
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "withInspectorReadBudget enforces the in-flight call cap and releases interrupted reservations",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const runKey = "thread-insp-with-budget-cancel::run:r1";
        const deny = (message: string) => ({ code: "capability_denied" as const, message });

        for (let i = 1; i <= INSPECTOR_HARD_CALL_CAP - 1; i += 1) {
          const usage = yield* withInspectorReadBudget(store, runKey, deny, (recordUsage) =>
            Effect.sync(() => recordUsage(10)),
          );
          expect(usage?.calls).toBe(i);
        }

        const entered = yield* Deferred.make<void>();
        const inflight = yield* withInspectorReadBudget(store, runKey, deny, () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        ).pipe(Effect.forkChild);

        yield* Deferred.await(entered);

        // Slot 25 is held in flight: a concurrent invocation must be denied without overshoot.
        const concurrentExit = yield* withInspectorReadBudget(store, runKey, deny, () =>
          Effect.succeed("unexpected"),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(concurrentExit)).toBe(true);
        if (Exit.isFailure(concurrentExit)) {
          expect(Cause.squash(concurrentExit.cause)).toMatchObject({
            code: "capability_denied",
          });
        }

        yield* Fiber.interrupt(inflight);
        const interruptedExit = yield* Fiber.await(inflight);
        expect(
          Exit.isFailure(interruptedExit) && Cause.hasInterruptsOnly(interruptedExit.cause),
        ).toBe(true);

        // Interruption released slot 25 so the next invocation acquires and settles at 25/25.
        const finalUsage = yield* withInspectorReadBudget(store, runKey, deny, (recordUsage) =>
          Effect.sync(() => recordUsage(5, { duplicate: false })),
        );
        expect(finalUsage?.calls).toBe(INSPECTOR_HARD_CALL_CAP);
        expect(finalUsage?.lines).toBe(245);

        const exhaustedExit = yield* withInspectorReadBudget(store, runKey, deny, () =>
          Effect.succeed("unexpected"),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(exhaustedExit)).toBe(true);
        if (Exit.isFailure(exhaustedExit)) {
          expect(Cause.squash(exhaustedExit.cause)).toMatchObject({
            code: "capability_denied",
          });
        }
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "withInspectorReadBudget settles typed failures, defects, and unsettled exits once as charged",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const runKey = "thread-insp-with-budget-settle::run:r1";
        const deny = (message: string) => ({ code: "capability_denied" as const, message });

        for (let i = 1; i <= 21; i += 1) {
          yield* withInspectorReadBudget(store, runKey, deny, (recordUsage) =>
            Effect.sync(() => recordUsage(10)),
          );
        }

        // 22: typed failure settles charged.
        const failExit = yield* withInspectorReadBudget(store, runKey, deny, () =>
          Effect.fail("probe-failed"),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(failExit)).toBe(true);

        // 23: defect settles charged.
        const dieExit = yield* withInspectorReadBudget(store, runKey, deny, () =>
          Effect.die(new Error("boom")),
        ).pipe(Effect.exit);
        expect(Exit.hasDies(dieExit)).toBe(true);

        // 24: unsettled success settles charged in release.
        const unsettled = yield* withInspectorReadBudget(store, runKey, deny, () =>
          Effect.succeed("ok-without-record"),
        );
        expect(unsettled).toBe("ok-without-record");

        // 25: first recordUsage wins; duplicate call and subsequent fail do not double-charge.
        const settledBeforeFailExit = yield* withInspectorReadBudget(
          store,
          runKey,
          deny,
          (recordUsage) =>
            Effect.gen(function* () {
              const first = recordUsage(40, { duplicate: false });
              const second = recordUsage(999, { duplicate: false });
              expect(first?.calls).toBe(25);
              expect(first?.lines).toBe(250);
              expect(second).toBeUndefined();
              return yield* Effect.fail("after-settle");
            }),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(settledBeforeFailExit)).toBe(true);

        // 26: exact settled state is 25/25 calls, 250/3,000 lines.
        const blockedExit = yield* withInspectorReadBudget(store, runKey, deny, () =>
          Effect.succeed("unexpected"),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(blockedExit)).toBe(true);
        if (Exit.isFailure(blockedExit)) {
          expect(Cause.squash(blockedExit.cause)).toMatchObject({
            code: "capability_denied",
          });
          const message = (Cause.squash(blockedExit.cause) as { message: string }).message;
          expect(message).toContain("25/25 calls, 250/3,000 lines");
        }
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "withInspectorReadBudget isolates duplicate refunds across interleaved fibers",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const deny = (message: string) => ({ code: "capability_denied" as const, message });

        const runInterleaveCase = (settleDuplicate: boolean) =>
          Effect.gen(function* () {
            const runKey = `thread-insp-interleave-${String(settleDuplicate)}::run:r1`;
            const slice = {
              runKey,
              threadId: `thread-insp-interleave-${String(settleDuplicate)}`,
              canonicalRoot: "/repo",
              relPath: "src/a.ts",
              displayPath: "src/a.ts",
              startLine: 1,
              endLine: 20,
              fileSignature: "sig-a",
            };

            yield* withInspectorReadBudget(store, runKey, deny, (recordUsage) =>
              Effect.sync(() => {
                expect(store.checkReadSlice(slice).deduplicated).toBe(false);
                store.recordReadSlice(slice);
                return recordUsage(10);
              }),
            );
            for (let i = 2; i <= 21; i += 1) {
              yield* withInspectorReadBudget(store, runKey, deny, (recordUsage) =>
                Effect.sync(() => recordUsage(10)),
              );
            }

            const aChecked = yield* Deferred.make<void>();
            const releaseA = yield* Deferred.make<void>();
            const fiberA = yield* withInspectorReadBudget(store, runKey, deny, (recordUsage) =>
              Effect.gen(function* () {
                expect(store.checkReadSlice(slice).deduplicated).toBe(true);
                yield* Deferred.succeed(aChecked, undefined);
                yield* Deferred.await(releaseA);
                return recordUsage(0, { duplicate: settleDuplicate });
              }),
            ).pipe(Effect.forkChild);

            yield* Deferred.await(aChecked);

            // Interleaved failing call and zero-line non-duplicate call must stay charged
            // and never steal Fiber A's refund.
            const interleavedFail = yield* withInspectorReadBudget(store, runKey, deny, () =>
              Effect.fail("interleaved-fail"),
            ).pipe(Effect.exit);
            expect(Exit.isFailure(interleavedFail)).toBe(true);

            const interleavedZeroLine = yield* withInspectorReadBudget(
              store,
              runKey,
              deny,
              (recordUsage) => Effect.sync(() => recordUsage(0, { duplicate: false })),
            );
            expect(interleavedZeroLine?.calls).toBe(24);

            yield* Deferred.succeed(releaseA, undefined);
            const aUsage = yield* Fiber.join(fiberA);
            expect(aUsage?.calls).toBe(settleDuplicate ? 23 : 24);

            // Verify exact remaining call allowance after all fibers settle.
            const expectedRemaining = settleDuplicate ? 2 : 1;
            for (let k = 0; k < expectedRemaining; k += 1) {
              const nextUsage = yield* withInspectorReadBudget(store, runKey, deny, (recordUsage) =>
                Effect.sync(() => recordUsage(1)),
              );
              expect(nextUsage?.calls).toBe((settleDuplicate ? 23 : 24) + k + 1);
            }
            const exhausted = yield* withInspectorReadBudget(store, runKey, deny, () =>
              Effect.succeed("unexpected"),
            ).pipe(Effect.exit);
            expect(Exit.isFailure(exhausted)).toBe(true);
          });

        yield* runInterleaveCase(true);
        yield* runInterleaveCase(false);
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "shares default store per normalized ServerConfig.stateDir across separate Effect runs while isolating distinct stateDirs",
    () =>
      Effect.gen(function* () {
        const dirA = "/tmp/ws-run-state-shared-a";
        const dirB = "/tmp/ws-run-state-shared-b";
        const layerA1 = Layer.mock(ServerConfig.ServerConfig)({
          stateDir: `${dirA}/`,
        } as ServerConfig.ServerConfig["Service"]);
        const layerA2 = Layer.mock(ServerConfig.ServerConfig)({
          stateDir: dirA,
        } as ServerConfig.ServerConfig["Service"]);
        const layerB = Layer.mock(ServerConfig.ServerConfig)({
          stateDir: dirB,
        } as ServerConfig.ServerConfig["Service"]);

        const storeA1 = yield* resolveWorkspaceRunState().pipe(Effect.provide(layerA1));
        const storeA2 = yield* resolveWorkspaceRunState().pipe(Effect.provide(layerA2));
        const storeB = yield* resolveWorkspaceRunState().pipe(Effect.provide(layerB));

        expect(storeA1).toBe(storeA2);
        expect(storeA1).not.toBe(storeB);
      }),
  );

  effectIt.effect("selects a cache identity from the run and provider session", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-session");
      const run = makeRun("fresh", 2, "running");
      for (const [selectedRun, providerSessionId, sessionKey] of [
        [{ ...run, providerThreadId: "pt-1", freshContext: true }, "sess", "provider-thread:pt-1"],
        [{ ...run, providerThreadId: "", freshContext: true }, "sess", "run:fresh"],
        [run, "sess", "provider-session:sess"],
        [run, "", "run:fresh"],
        [undefined, "", undefined],
      ] as const) {
        const identity = yield* resolveWorkspaceCallerIdentity().pipe(
          Effect.provide(
            Layer.mergeAll(
              WorkspaceRunState.layerTest(),
              Layer.succeed(
                McpInvocationContext.McpInvocationContext,
                makeScope({
                  threadId,
                  providerSessionId,
                  providerInstanceId: ProviderInstanceId.make("codex-personal"),
                }),
              ),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: { id: threadId },
                    runs: selectedRun === undefined ? [] : [selectedRun],
                  } as never),
              }),
            ),
          ),
        );
        expect(identity.sessionKey).toBe(sessionKey);
      }
    }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "resolves active runKey and caches caller delegated role per (threadId, runKey), gracefully falling back when unthreaded or unmocked",
    () =>
      Effect.gen(function* () {
        // 1. Unthreaded caller -> graceful no-op
        const unthreaded = yield* resolveWorkspaceCallerIdentity().pipe(
          Effect.provide(WorkspaceRunState.layerTest()),
        );
        expect(unthreaded).toEqual({
          threadId: undefined,
          runId: undefined,
          runKey: undefined,
          sessionKey: undefined,
          delegatedRole: undefined,
        });

        // 2. Threaded caller with unmocked ThreadManagementService -> session fallback
        const threadA = ThreadId.make("thread-fallback-session");
        const fallbackScope = makeScope({
          threadId: threadA,
          providerSessionId: "sess-1",
          providerInstanceId: ProviderInstanceId.make("codex-personal"),
        });
        const fallbackIdentity = yield* resolveWorkspaceCallerIdentity().pipe(
          Effect.provide(
            Layer.mergeAll(
              WorkspaceRunState.layerTest(),
              Layer.succeed(McpInvocationContext.McpInvocationContext, fallbackScope),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            ),
          ),
        );
        expect(fallbackIdentity).toEqual({
          threadId: threadA,
          runId: undefined,
          runKey: `${threadA}::session:sess-1`,
          sessionKey: "provider-session:sess-1",
          delegatedRole: undefined,
        });

        // 3. Threaded inspector subagent with active run -> resolves active runId and caches role
        const parentThreadId = ThreadId.make("thread-parent-insp");
        const childThreadId = ThreadId.make("thread-child-insp");
        const childScope = makeScope({
          threadId: childThreadId,
          providerSessionId: "sess-insp",
          providerInstanceId: ProviderInstanceId.make("codex-personal"),
          subagent: true,
        });
        const getThreadRecords = vi.fn<
          ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"]
        >((id, fields) => {
          const requestedFields: ReadonlyArray<string> = fields;
          if (id === childThreadId && requestedFields.includes("runs")) {
            return Effect.succeed({
              thread: {
                id: childThreadId,
                lineage: {
                  parentThreadId,
                  relationshipToParent: "subagent",
                  rootThreadId: parentThreadId,
                },
                delegatedFrom: null,
              },
              runs: [makeRun("run-old", 1, "completed"), makeRun("run-active", 2, "running")],
            } as never);
          }
          if (id === parentThreadId && requestedFields.includes("subagents")) {
            return Effect.succeed({
              thread: {
                id: parentThreadId,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: parentThreadId,
                },
                delegatedFrom: null,
              },
              subagents: [
                {
                  childThreadId,
                  prompt: "[[egresscode:leaf-inspector:v1]]\n\nSurvey the workspace.",
                },
              ],
            } as never);
          }
          return Effect.die(`Unexpected getThreadRecords(${id}, ${JSON.stringify(fields)})`);
        });

        const sharedTestLayer = Layer.mergeAll(
          WorkspaceRunState.layerTest(),
          Layer.succeed(McpInvocationContext.McpInvocationContext, childScope),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords,
          }),
        );

        const [first, second] = yield* Effect.gen(function* () {
          const id1 = yield* resolveWorkspaceCallerIdentity();
          const id2 = yield* resolveWorkspaceCallerIdentity();
          return [id1, id2] as const;
        }).pipe(Effect.provide(sharedTestLayer));

        expect(first).toEqual({
          threadId: childThreadId,
          runId: RunId.make("run-active"),
          runKey: `${childThreadId}::run:run-active`,
          sessionKey: "provider-session:sess-insp",
          delegatedRole: "inspector",
        });
        expect(second).toEqual(first);
        // Parent subagents lookup should only happen once thanks to per-runKey caching
        const parentCalls = getThreadRecords.mock.calls.filter(([id, fields]) => {
          const requested: ReadonlyArray<string> = fields;
          return id === parentThreadId && requested.includes("subagents");
        });
        expect(parentCalls).toHaveLength(1);
      }),
  );

  effectIt.effect(
    "preserves recovery fingerprints and stall streak across compaction while allowing first legitimate recovery and isolating sessions/freshContext",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const threadId = ThreadId.make("thread-recovery-guard");
        const sessionKey = "provider-thread:pt-recovery-1";
        const otherSessionKey = "provider-thread:pt-recovery-2";
        const run1Key = `${threadId}::run:run-1`;
        const run2Key = `${threadId}::run:run-2`;
        const run3Key = `${threadId}::run:run-3`;
        const sigV1 = computeWorkspaceFileSignature(1_000, 120, "export const a = 1;\n");
        const sigV2 = computeWorkspaceFileSignature(2_000, 120, "export const a = 2;\n");

        const slice = (
          runKey: string,
          overrides: Partial<Parameters<typeof store.checkReadSlice>[0]> = {},
        ) => ({
          runKey,
          threadId,
          sessionKey,
          canonicalRoot: "/repo",
          relPath: "src/loop.ts",
          displayPath: "src/loop.ts",
          startLine: 1,
          endLine: 40,
          fileSignature: sigV1,
          ...overrides,
        });

        // Epoch 0: read once, then repeat 5 times -> streak 5 (warned, not yet blocked).
        store.recordReadSlice(slice(run1Key));
        for (let i = 1; i <= 5; i += 1) {
          const dup = store.checkReadSlice(slice(run1Key));
          expect(dup.deduplicated).toBe(true);
        }
        expect(store.getRunStallStatus(run1Key).consecutiveUnproductiveActions).toBe(5);
        expect(store.getRunStallStatus(run1Key).stalled).toBe(false);

        // Compaction 1 invalidates raw dedup, while recovery streak persists and blocks repeat #6.
        store.consumeCompactionLedger(threadId, "compaction:1");
        expect(store.checkReadSlice(slice(run2Key)).deduplicated).toBe(false);
        expect(store.getRunStallStatus(run2Key).consecutiveUnproductiveActions).toBe(6);
        expect(store.getRunStallStatus(run2Key).stalled).toBe(true);

        // Recording the unchanged recovery slice does not reset the stalled streak.
        store.recordReadSlice(slice(run2Key));
        expect(store.getRunStallStatus(run2Key).consecutiveUnproductiveActions).toBe(6);
        expect(store.getRunStallStatus(run2Key).stalled).toBe(true);

        // Independent session on the same thread stays completely isolated.
        store.recordReadSlice(slice(run3Key, { sessionKey: otherSessionKey }));
        expect(store.getRunStallStatus(run3Key).stalled).toBe(false);
        expect(store.getRunStallStatus(run3Key).consecutiveUnproductiveActions).toBe(0);

        // Changed fileSignature resets the stalled session.
        store.recordReadSlice(slice(run2Key, { fileSignature: sigV2 }));
        expect(store.getRunStallStatus(run2Key).stalled).toBe(false);
        expect(store.getRunStallStatus(run2Key).consecutiveUnproductiveActions).toBe(0);

        // Fresh context boundary wipes recovery fingerprints and streak.
        for (let i = 1; i <= 6; i += 1) {
          store.checkReadSlice(slice(run2Key, { fileSignature: sigV2 }));
        }
        expect(store.getRunStallStatus(run2Key).stalled).toBe(true);
        store.syncThreadContextBoundary(threadId, 4);
        expect(store.getRunStallStatus(run2Key).stalled).toBe(false);
        expect(store.getRunStallStatus(run2Key).consecutiveUnproductiveActions).toBe(0);

        // Clean first legitimate recovery after compaction stays at 0; repeated identical cycles warn at 3 and block at 6.
        const cycleThread = ThreadId.make("thread-recovery-cycle");
        const cycleSession = "provider-thread:pt-cycle";
        const cycleSlice = (runKey: string) => ({
          runKey,
          threadId: cycleThread,
          sessionKey: cycleSession,
          canonicalRoot: "/repo",
          relPath: "src/cycle.ts",
          displayPath: "src/cycle.ts",
          startLine: 1,
          endLine: 20,
          fileSignature: sigV1,
        });
        store.recordReadSlice(cycleSlice(`${cycleThread}::run:r0`));
        store.consumeCompactionLedger(cycleThread, "compaction:c1");
        const firstRun = `${cycleThread}::run:r1`;
        expect(store.classifyReadSlice(cycleSlice(firstRun))).toBe("recovery_first");
        expect(
          store.recordReadInvocation({
            runKey: firstRun,
            threadId: cycleThread,
            sessionKey: cycleSession,
            outcome: "recovery_first",
          }).blocked,
        ).toBe(false);
        store.recordReadSlice(cycleSlice(firstRun));
        expect(store.getRunStallStatus(firstRun).consecutiveUnproductiveActions).toBe(0);

        for (let c = 2; c <= 7; c += 1) {
          store.consumeCompactionLedger(cycleThread, `compaction:c${c}`);
          const rk = `${cycleThread}::run:r${c}`;
          expect(store.classifyReadSlice(cycleSlice(rk))).toBe("recovery_repeat");
          const verdict = store.recordReadInvocation({
            runKey: rk,
            threadId: cycleThread,
            sessionKey: cycleSession,
            outcome: "unproductive",
            actionDescription: "repeated recovery",
          });
          store.recordReadSlice(cycleSlice(rk));
          expect(verdict.consecutiveUnproductiveActions).toBe(c - 1);
          expect(verdict.warning !== undefined).toBe(c - 1 >= 3);
          expect(verdict.blocked).toBe(c - 1 >= 6);
        }

        // recordSearchAction distinguishes mode/page/options, resets on changed resultFingerprint, and blocks repeated recovery cycles.
        const searchThread = ThreadId.make("thread-search-recovery");
        const searchSession = "provider-thread:pt-search";
        const baseSearch = {
          runKey: `${searchThread}::run:s1`,
          threadId: searchThread,
          sessionKey: searchSession,
          canonicalRoot: "/repo",
          query: "needle",
          path: "src",
          mode: "content" as const,
          literal: true,
          caseSensitive: false,
          contextLines: 1,
          offset: 0,
          limit: 10,
          resultFingerprint: "fp-1",
        };
        expect(store.recordSearchAction(baseSearch).consecutiveUnproductiveActions).toBe(0);
        // Distinct mode and page are productive.
        expect(
          store.recordSearchAction({ ...baseSearch, mode: "files", resultFingerprint: "fp-files" })
            .consecutiveUnproductiveActions,
        ).toBe(0);
        expect(
          store.recordSearchAction({ ...baseSearch, offset: 10, resultFingerprint: "fp-page-2" })
            .consecutiveUnproductiveActions,
        ).toBe(0);
        // Changed search options are distinct.
        expect(
          store.recordSearchAction({
            ...baseSearch,
            literal: false,
            caseSensitive: true,
            contextLines: 2,
            limit: 20,
            resultFingerprint: "fp-opts",
          }).consecutiveUnproductiveActions,
        ).toBe(0);
        // First compaction allows one legitimate recovery of the unchanged search.
        store.consumeCompactionLedger(searchThread, "compaction:sc1");
        expect(
          store.recordSearchAction({ ...baseSearch, runKey: `${searchThread}::run:s2` })
            .consecutiveUnproductiveActions,
        ).toBe(0);
        // Subsequent compaction markers treat unchanged search as unproductive and block at 6.
        for (let c = 2; c <= 7; c += 1) {
          store.consumeCompactionLedger(searchThread, `compaction:sc${c}`);
          const status = store.recordSearchAction({
            ...baseSearch,
            runKey: `${searchThread}::run:s${c + 1}`,
          });
          expect(status.consecutiveUnproductiveActions).toBe(c - 1);
          expect(status.stalled).toBe(c - 1 >= 6);
        }
        // Changed result fingerprint resets the stalled search.
        expect(
          store.recordSearchAction({
            ...baseSearch,
            runKey: `${searchThread}::run:s9`,
            resultFingerprint: "fp-changed",
          }),
        ).toMatchObject({ stalled: false, consecutiveUnproductiveActions: 0 });
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );

  effectIt.effect(
    "resets stall streak for a new independent run sharing a session without compaction for reads and searches, transferring only across compaction",
    () =>
      Effect.gen(function* () {
        const store = yield* WorkspaceRunState;
        const threadId = ThreadId.make("thread-new-run-same-session");
        const sessionKey = "provider-thread:pt-shared-no-compact";
        const run1Key = `${threadId}::run:run-1`;
        const run2Key = `${threadId}::run:run-2`;
        const run3Key = `${threadId}::run:run-3`;
        const run4Key = `${threadId}::run:run-4`;
        const sig = computeWorkspaceFileSignature(1_000, 120, "export const x = 1;\n");
        const readInput = (
          runKey: string,
          overrides: Partial<Parameters<typeof store.checkReadSlice>[0]> = {},
        ) => ({
          runKey,
          threadId,
          sessionKey,
          canonicalRoot: "/repo",
          relPath: "src/shared.ts",
          displayPath: "src/shared.ts",
          startLine: 1,
          endLine: 40,
          fileSignature: sig,
          ...overrides,
        });
        const searchInput = (
          runKey: string,
          overrides: Partial<Parameters<typeof store.recordSearchAction>[0]> = {},
        ) => ({
          runKey,
          threadId,
          sessionKey,
          canonicalRoot: "/repo",
          query: "sharedNeedle",
          path: "src",
          mode: "content" as const,
          literal: true,
          caseSensitive: false,
          contextLines: 1,
          offset: 0,
          limit: 10,
          resultFingerprint: "fp-shared-1",
          ...overrides,
        });

        // Read stall in run1 (streak 7, stalled) must not carry into run2 without compaction.
        store.recordReadSlice(readInput(run1Key));
        for (let i = 1; i <= 7; i += 1) {
          expect(store.checkReadSlice(readInput(run1Key)).deduplicated).toBe(true);
        }
        expect(store.getRunStallStatus(run1Key)).toMatchObject({
          stalled: true,
          consecutiveUnproductiveActions: 7,
        });

        const run2Read = store.checkReadSlice(readInput(run2Key));
        expect(run2Read.deduplicated).toBe(true);
        expect(store.getRunStallStatus(run2Key)).toMatchObject({
          stalled: false,
          consecutiveUnproductiveActions: 1,
        });
        expect(
          store.recordReadInvocation({
            runKey: run2Key,
            threadId,
            sessionKey,
            outcome: "neutral",
          }),
        ).toMatchObject({
          blocked: false,
          consecutiveUnproductiveActions: 1,
        });
        // Run1 keeps its own stalled state.
        expect(store.getRunStallStatus(run1Key)).toMatchObject({
          stalled: true,
          consecutiveUnproductiveActions: 7,
        });

        // Search stall in run1 (streak 7, stalled) must not carry into run3 without compaction.
        const searchThread = ThreadId.make("thread-new-run-search-same-session");
        const searchSession = "provider-thread:pt-search-no-compact";
        const sRun1 = `${searchThread}::run:s1`;
        const sRun2 = `${searchThread}::run:s2`;
        const sRun3 = `${searchThread}::run:s3`;
        const sRun4 = `${searchThread}::run:s4`;
        store.recordSearchAction(
          searchInput(sRun1, { threadId: searchThread, sessionKey: searchSession }),
        );
        for (let i = 1; i <= 7; i += 1) {
          store.recordSearchAction(
            searchInput(sRun1, { threadId: searchThread, sessionKey: searchSession }),
          );
        }
        expect(store.getRunStallStatus(sRun1)).toMatchObject({
          stalled: true,
          consecutiveUnproductiveActions: 7,
        });
        expect(
          store.recordSearchAction(
            searchInput(sRun2, { threadId: searchThread, sessionKey: searchSession }),
          ),
        ).toMatchObject({
          stalled: false,
          consecutiveUnproductiveActions: 1,
        });

        // Compaction transfers the streak once to the next run (sRun3); another independent run (sRun4)
        // in the same post-compaction epoch without a new compaction resets to 0.
        for (let i = 2; i <= 5; i += 1) {
          expect(
            store.recordSearchAction(
              searchInput(sRun2, { threadId: searchThread, sessionKey: searchSession }),
            ).consecutiveUnproductiveActions,
          ).toBe(i);
        }
        store.consumeCompactionLedger(searchThread, "compaction:transfer-1");
        expect(
          store.recordSearchAction(
            searchInput(sRun3, { threadId: searchThread, sessionKey: searchSession }),
          ),
        ).toMatchObject({
          stalled: true,
          consecutiveUnproductiveActions: 6,
        });
        expect(
          store.recordSearchAction(
            searchInput(sRun4, { threadId: searchThread, sessionKey: searchSession }),
          ),
        ).toMatchObject({
          stalled: false,
          consecutiveUnproductiveActions: 1,
        });

        // Same-epoch independent run still gets recovery_first on an unrecovered prior-epoch slice.
        const recoverThread = ThreadId.make("thread-recovery-independent-run");
        const recoverSession = "provider-thread:pt-recover-ind";
        const r0 = `${recoverThread}::run:r0`;
        const r1 = `${recoverThread}::run:r1`;
        const r2 = `${recoverThread}::run:r2`;
        const unrecovered = readInput(r0, {
          threadId: recoverThread,
          sessionKey: recoverSession,
          relPath: "src/unrecovered.ts",
          displayPath: "src/unrecovered.ts",
        });
        store.recordReadSlice(unrecovered);
        store.consumeCompactionLedger(recoverThread, "compaction:ind-1");
        // r1 stalls on a different file inside epoch 1.
        for (let i = 1; i <= 6; i += 1) {
          store.recordReadInvocation({
            runKey: r1,
            threadId: recoverThread,
            sessionKey: recoverSession,
            outcome: "unproductive",
          });
        }
        expect(store.getRunStallStatus(r1).stalled).toBe(true);
        // r2 starts in epoch 1 without another compaction: streak is 0 and prior-epoch read is recovery_first.
        expect(
          store.classifyReadSlice({
            ...unrecovered,
            runKey: r2,
          }),
        ).toBe("recovery_first");

        // Fresh read progress clears a pending compacted streak transfer.
        store.consumeCompactionLedger(threadId, "compaction:clear-pending");
        store.recordReadSlice(
          readInput(run3Key, {
            relPath: "src/progress.ts",
            displayPath: "src/progress.ts",
          }),
        );
        expect(
          store.recordReadInvocation({
            runKey: run4Key,
            threadId,
            sessionKey,
            outcome: "unproductive",
          }),
        ).toMatchObject({
          blocked: false,
          consecutiveUnproductiveActions: 1,
        });
      }).pipe(Effect.provide(WorkspaceRunState.layerTest())),
  );
});
