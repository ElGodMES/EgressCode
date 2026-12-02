import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@egresscode/contracts";
import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  computeWorkspaceFileSignature,
  INSPECTOR_HARD_CALL_CAP,
  INSPECTOR_HARD_LINE_CAP,
  INSPECTOR_SOFT_CALL_WARN,
  INSPECTOR_SOFT_LINE_WARN,
  resolveWorkspaceCallerIdentity,
  resolveWorkspaceRunState,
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
  effectIt.effect("deduplicates unchanged lesson reads and respects their invalidation", () =>
    Effect.gen(function* () {
      const store = yield* WorkspaceRunState;
      const threadId = ThreadId.make("thread-lesson-reads");
      const query = {
        runKey: `${threadId}::run:run-1`,
        threadId,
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
        { runKey: undefined },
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

      store.recordLessonRead({ ...query, runKey: undefined, truncated: false, lessonCount: 1 });
      expect(store.checkLessonRead({ ...query, runKey: undefined })).toEqual(miss);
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
});
