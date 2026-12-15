import { assert, describe, it } from "@effect/vitest";
import {
  EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
  EventId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type UsageSaverMode,
  type UsageSaverSettings,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  classifyTokenAttribution,
  estimateTokenCostUsd,
  evaluateExecutionBudgetStatus,
  ExecutionTelemetryMonitor,
  ExecutionTelemetryMonitorLive,
  ExecutionTelemetryMonitorNoop,
  makeExecutionTelemetryMonitor,
  makeNoopExecutionTelemetryMonitor,
  resolveExecutionBudgetLimits,
} from "./ExecutionTelemetryMonitor.ts";
import { makeRunOutcomeRecorder, recordAdaptiveTurnMetrics } from "./RunMetrics.ts";
import {
  carriedSubagentTokens,
  evaluateSubagentTokenBudget,
  initialSubagentTokenBudgetState,
  makeSubagentTokenBudgetGuard,
  resolveEffectiveSubagentBudget,
  type SubagentDurationBudgetExceeded,
  type SubagentTokenBudgetChildRecords,
  type SubagentTokenBudgetHardInterrupt,
  type SubagentTokenBudgetSoftWarning,
} from "./SubagentTokenBudgetGuard.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

function makeSubagentRecord(
  overrides: Partial<OrchestrationV2Subagent> & {
    readonly id: NodeId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Subagent {
  const now = at("2026-11-22T17:00:00.000Z");
  return {
    runId: RunId.make("run:parent:1"),
    parentNodeId: NodeId.make("node:root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: ThreadId.make("thread:child:1"),
    nativeTaskRef: null,
    prompt: "Implement feature",
    title: "Coder task",
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    ...overrides,
  };
}

describe("ExecutionTelemetryMonitor", () => {
  it.effect(
    "tracks direct vs coordination overhead tokens, per-agent snapshots, turnId deduplication, and cost",
    () =>
      Effect.gen(function* () {
        const monitor = yield* ExecutionTelemetryMonitor;
        const scopeKey = "team:thread:alpha";

        // Streaming tick 1 for root coder turn (direct).
        yield* monitor.recordTokenUsage({
          scopeKey,
          agentId: "agent:coder-1",
          role: "coder",
          isRoot: true,
          inputTokens: 4_000,
          cachedInputTokens: 1_000,
          outputTokens: 800,
          reasoningTokens: 200,
          model: "claude-sonnet-4-5",
          turnId: "turn:coder:1",
        });

        // Streaming tick 2 for the same turnId should only add the delta.
        yield* monitor.recordTokenUsage({
          scopeKey,
          agentId: "agent:coder-1",
          role: "coder",
          isRoot: true,
          inputTokens: 6_000,
          cachedInputTokens: 2_000,
          outputTokens: 1_200,
          reasoningTokens: 300,
          model: "claude-sonnet-4-5",
          turnId: "turn:coder:1",
        });

        // Planner turn attributes to coordinationOverheadTokens with observed provider cost.
        yield* monitor.recordProviderTurnUsage({
          scopeKey,
          agentId: "agent:planner-1",
          role: "planner",
          turn: {
            id: ProviderTurnId.make("turn:planner:1"),
            model: "claude-opus-4-5",
            tokenUsage: undefined,
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 2_500,
              cachedInputTokens: 500,
              outputTokens: 500,
              reasoningTokens: 100,
              hasSubagents: false,
              cost: { amount: 0.05, currency: "USD" },
            },
          },
        });

        // Explicit handoff category also attributes to coordinationOverheadTokens.
        yield* monitor.recordTokenUsage({
          scopeKey,
          agentId: "agent:orchestrator",
          category: "handoff",
          inputTokens: 1_000,
          outputTokens: 200,
          observedCostUsd: 0.01,
        });

        const snapshot = yield* monitor.getSnapshot(scopeKey);
        assert.strictEqual(snapshot.inputTokens, 9_500);
        assert.strictEqual(snapshot.cachedInputTokens, 2_500);
        assert.strictEqual(snapshot.outputTokens, 1_900);
        assert.strictEqual(snapshot.reasoningTokens, 400);
        assert.strictEqual(snapshot.directTokens, 7_200);
        assert.strictEqual(snapshot.coordinationOverheadTokens, 4_200);

        const expectedCoderCost = estimateTokenCostUsd({
          inputTokens: 6_000,
          cachedInputTokens: 2_000,
          outputTokens: 1_200,
          reasoningTokens: 300,
          model: "claude-sonnet-4-5",
        });
        assert.strictEqual(
          snapshot.estimatedCostUsd,
          Math.round((expectedCoderCost + 0.05 + 0.01) * 1e8) / 1e8,
        );

        const coderSnapshot = yield* monitor.getAgentSnapshot(scopeKey, "agent:coder-1");
        assert.strictEqual(coderSnapshot.directTokens, 7_200);
        assert.strictEqual(coderSnapshot.coordinationOverheadTokens, 0);

        const plannerSnapshot = yield* monitor.getAgentSnapshot(scopeKey, "agent:planner-1");
        assert.strictEqual(plannerSnapshot.directTokens, 0);
        assert.strictEqual(plannerSnapshot.coordinationOverheadTokens, 3_000);
        assert.strictEqual(plannerSnapshot.estimatedCostUsd, 0.05);

        const allAgents = yield* monitor.getAgentSnapshots(scopeKey);
        assert.deepStrictEqual(Object.keys(allAgents).sort(), [
          "agent:coder-1",
          "agent:orchestrator",
          "agent:planner-1",
        ]);
      }).pipe(Effect.provide(ExecutionTelemetryMonitorLive)),
  );

  it.effect(
    "tracks context injection bytes, MCP calls, communication bytes, file read dedup, verification, and recovery",
    () =>
      Effect.gen(function* () {
        const monitor = yield* makeExecutionTelemetryMonitor();
        const scopeKey = "thread:telemetry:counters";

        yield* monitor.recordContextInjection({
          scopeKey,
          agentId: "agent:coder",
          bytes: 4_096,
          overheadTokens: 320,
        });
        yield* monitor.recordAgentCommunication({
          scopeKey,
          agentId: "agent:orchestrator",
          bytes: 1_536,
          overheadTokens: 180,
        });
        yield* monitor.recordMcpToolCall({
          scopeKey,
          agentId: "agent:coder",
          toolName: "ec_ws_read",
        });
        yield* monitor.recordMcpToolCall({
          scopeKey,
          agentId: "agent:coder",
          toolName: "ec_ws_search",
          count: 3,
        });

        // First read establishes baseline (neither repeated nor deduplicated).
        yield* monitor.recordFileRead({
          scopeKey,
          agentId: "agent:coder",
          path: "C:\\Github\\EgressCode\\src\\foo.ts",
          sliceKey: "L1-80",
        });
        // Equivalent normalized path and slice without dedup counts as a repeated file read.
        yield* monitor.recordFileRead({
          scopeKey,
          agentId: "agent:reviewer",
          path: "c:/Github/EgressCode/src/foo.ts",
          sliceKey: "L1-80",
        });
        // Satisfied from cache / scratchpad counts as a deduplicated read.
        yield* monitor.recordFileRead({
          scopeKey,
          agentId: "agent:reviewer",
          path: "c:/Github/EgressCode/src/foo.ts",
          sliceKey: "L1-80",
          deduplicated: true,
        });
        // Invalidating after an edit makes the next read fresh (not repeated).
        yield* monitor.invalidateFileReads({
          scopeKey,
          path: "C:\\Github\\EgressCode\\src\\foo.ts",
        });
        yield* monitor.recordFileRead({
          scopeKey,
          agentId: "agent:coder",
          path: "c:/Github/EgressCode/src/foo.ts",
          sliceKey: "L1-80",
        });

        yield* monitor.recordVerification({
          scopeKey,
          agentId: "agent:reviewer",
          passed: false,
          kind: "test",
        });
        yield* monitor.recordRecovery({
          scopeKey,
          agentId: "agent:coder",
          reason: "fix failing assertion",
        });
        yield* monitor.recordVerification({
          scopeKey,
          agentId: "agent:reviewer",
          passed: true,
          kind: "test",
        });
        yield* monitor.recordVerification({
          scopeKey,
          agentId: "agent:reviewer",
          passed: true,
          kind: "lint",
        });

        const snapshot = yield* monitor.getSnapshot(scopeKey);
        assert.strictEqual(snapshot.contextInjectionBytes, 4_096);
        assert.strictEqual(snapshot.agentCommunicationBytes, 1_536);
        assert.strictEqual(snapshot.coordinationOverheadTokens, 500);
        assert.strictEqual(snapshot.mcpToolCallCount, 4);
        assert.strictEqual(snapshot.repeatedFileReadCount, 1);
        assert.strictEqual(snapshot.deduplicatedReadCount, 1);
        assert.strictEqual(snapshot.verificationFailCount, 1);
        assert.strictEqual(snapshot.verificationPassCount, 2);
        assert.strictEqual(snapshot.recoveryCount, 1);

        yield* monitor.resetScope(scopeKey);
        assert.deepStrictEqual(
          yield* monitor.getSnapshot(scopeKey),
          EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
        );
      }),
  );

  it.effect(
    "advances scope duration deterministically with TestClock and locks on finishScope",
    () =>
      Effect.gen(function* () {
        const monitor = yield* ExecutionTelemetryMonitor;
        const scopeKey = "thread:clock:duration";
        const customUsageSaver: UsageSaverSettings = {
          mode: "custom",
          customBudget: { maxDurationMs: 60_000 },
          preserveVerificationQuality: true,
        };

        yield* monitor.startScope(scopeKey, { mode: "augmented", usageSaver: customUsageSaver });
        yield* TestClock.adjust(Duration.seconds(50));

        const warnEval = yield* monitor.evaluateBudget({ scopeKey });
        assert.strictEqual(warnEval.status, "warning");
        assert.deepStrictEqual(warnEval.warningDimensions, ["durationMs"]);
        assert.isTrue(warnEval.shouldWarn);
        assert.isFalse(warnEval.shouldBlockAction);

        yield* TestClock.adjust(Duration.seconds(15));
        const exceededEval = yield* monitor.evaluateBudget({ scopeKey });
        assert.strictEqual(exceededEval.status, "exceeded");
        assert.deepStrictEqual(exceededEval.exceededDimensions, ["durationMs"]);
        assert.isTrue(exceededEval.shouldBlockAction);

        const finalSnapshot = yield* monitor.finishScope(scopeKey);
        assert.strictEqual(finalSnapshot.durationMs, 65_000);

        yield* TestClock.adjust(Duration.seconds(30));
        assert.strictEqual((yield* monitor.getSnapshot(scopeKey)).durationMs, 65_000);
      }).pipe(Effect.provide(ExecutionTelemetryMonitorLive)),
  );

  it.effect("ExecutionTelemetryMonitorNoop returns empty snapshots without mutating state", () =>
    Effect.gen(function* () {
      const monitor = yield* ExecutionTelemetryMonitor;
      yield* monitor.recordTokenUsage({ scopeKey: "noop", inputTokens: 1_000, outputTokens: 500 });
      assert.deepStrictEqual(
        yield* monitor.getSnapshot("noop"),
        EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
      );
      const budget = yield* monitor.evaluateBudget({ scopeKey: "noop" });
      assert.strictEqual(budget.status, "ok");
    }).pipe(Effect.provide(ExecutionTelemetryMonitorNoop)),
  );
});

describe("Usage Saver budget evaluation & preserveVerificationQuality invariant", () => {
  const presetCases: ReadonlyArray<{
    readonly mode: Exclude<UsageSaverMode, "custom">;
    readonly expectedMaxTotal: number;
    readonly expectedMaxDurationMs: number;
  }> = [
    { mode: "efficiency-first", expectedMaxTotal: 60_000, expectedMaxDurationMs: 180_000 },
    { mode: "balanced", expectedMaxTotal: 150_000, expectedMaxDurationMs: 600_000 },
    { mode: "quality-first", expectedMaxTotal: 300_000, expectedMaxDurationMs: 1_200_000 },
    { mode: "maximum-verification", expectedMaxTotal: 500_000, expectedMaxDurationMs: 1_800_000 },
  ];

  it.effect.each(presetCases)(
    "resolves preset ceilings and warning/exceeded thresholds for $mode",
    ({ mode, expectedMaxTotal, expectedMaxDurationMs }) =>
      Effect.sync(() => {
        const limits = resolveExecutionBudgetLimits({
          mode,
          preserveVerificationQuality: true,
        });
        assert.strictEqual(limits.maxTotalTokens, expectedMaxTotal);
        assert.strictEqual(limits.maxDurationMs, expectedMaxDurationMs);

        const warningSnapshot = {
          ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
          inputTokens: Math.floor(expectedMaxTotal * 0.7),
          outputTokens: Math.floor(expectedMaxTotal * 0.16),
          directTokens: Math.floor(expectedMaxTotal * 0.86),
        };
        const warningEval = evaluateExecutionBudgetStatus({
          snapshot: warningSnapshot,
          usageSaver: { mode, preserveVerificationQuality: true },
        });
        assert.strictEqual(warningEval.status, "warning");
        assert.isTrue(warningEval.shouldWarn);
        assert.isFalse(warningEval.shouldBlockAction);
      }),
  );

  it("evaluates all custom UsageSaverCustomBudget dimensions and preserves verification quality", () => {
    const usageSaver: UsageSaverSettings = {
      mode: "custom",
      customBudget: {
        maxInputTokens: 10_000,
        maxOutputTokens: 2_500,
        maxTotalTokens: 12_000,
        maxDurationMs: 30_000,
        maxMcpCalls: 10,
        maxCostUsd: 0.25,
      },
      preserveVerificationQuality: true,
    };

    const exceededSnapshot = {
      ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
      inputTokens: 11_000,
      outputTokens: 3_000,
      directTokens: 8_000,
      coordinationOverheadTokens: 6_000,
      durationMs: 35_000,
      mcpToolCallCount: 12,
      repeatedFileReadCount: 4,
      estimatedCostUsd: 0.4,
    };

    // Regular exploratory work is throttled/blocked once custom ceilings are exceeded.
    const regularEval = evaluateExecutionBudgetStatus({
      snapshot: exceededSnapshot,
      usageSaver,
      isVerificationStep: false,
    });
    assert.strictEqual(regularEval.status, "exceeded");
    assert.isTrue(regularEval.shouldBlockAction);
    assert.isTrue(regularEval.shouldThrottle);
    assert.isFalse(regularEval.verificationExempted);
    assert.deepStrictEqual(regularEval.exceededDimensions, [
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "durationMs",
      "mcpToolCalls",
      "costUsd",
    ]);
    assert.isAbove(regularEval.overheadRatio, 0.35);
    assert.isTrue(regularEval.recommendations.some((rec) => rec.includes("Coordination overhead")));
    assert.isTrue(regularEval.recommendations.some((rec) => rec.includes("repeated file reads")));

    // Required verification steps are NEVER blocked or throttled when preserveVerificationQuality is true.
    const verificationEval = evaluateExecutionBudgetStatus({
      snapshot: exceededSnapshot,
      usageSaver,
      isVerificationStep: true,
    });
    assert.strictEqual(verificationEval.status, "exceeded");
    assert.isTrue(verificationEval.verificationExempted);
    assert.isFalse(verificationEval.shouldBlockAction);
    assert.isFalse(verificationEval.shouldThrottle);
    assert.isTrue(verificationEval.shouldWarn);

    // Explicitly disabling preserveVerificationQuality on non-maximum-verification modes allows blocking.
    const strictEval = evaluateExecutionBudgetStatus({
      snapshot: exceededSnapshot,
      usageSaver: { ...usageSaver, preserveVerificationQuality: false },
      isVerificationStep: true,
    });
    assert.isFalse(strictEval.verificationExempted);
    assert.isTrue(strictEval.shouldBlockAction);

    // maximum-verification always forces preserveVerificationQuality = true.
    const maxVerifEval = evaluateExecutionBudgetStatus({
      snapshot: { ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT, durationMs: 2_000_000 },
      usageSaver: { mode: "maximum-verification", preserveVerificationQuality: false },
      isVerificationStep: true,
    });
    assert.isTrue(maxVerifEval.preserveVerificationQuality);
    assert.isTrue(maxVerifEval.verificationExempted);
    assert.isFalse(maxVerifEval.shouldBlockAction);
  });

  it("handles zero maxCostUsd ceiling and token attribution classification cleanly", () => {
    const zeroCostOk = evaluateExecutionBudgetStatus({
      snapshot: EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
      usageSaver: {
        mode: "custom",
        customBudget: { maxCostUsd: 0 },
        preserveVerificationQuality: true,
      },
    });
    assert.strictEqual(zeroCostOk.status, "ok");

    const zeroCostExceeded = evaluateExecutionBudgetStatus({
      snapshot: { ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT, estimatedCostUsd: 0.001 },
      usageSaver: {
        mode: "custom",
        customBudget: { maxCostUsd: 0 },
        preserveVerificationQuality: true,
      },
    });
    assert.strictEqual(zeroCostExceeded.status, "exceeded");
    assert.deepStrictEqual(zeroCostExceeded.exceededDimensions, ["costUsd"]);

    assert.strictEqual(classifyTokenAttribution({ role: "planner" }), "coordination");
    assert.strictEqual(classifyTokenAttribution({ role: "orchestrator" }), "coordination");
    assert.strictEqual(classifyTokenAttribution({ role: "coder" }), "direct");
    assert.strictEqual(classifyTokenAttribution({ category: "context_injection" }), "coordination");
    assert.strictEqual(classifyTokenAttribution({ category: "verification" }), "direct");
    assert.strictEqual(classifyTokenAttribution({ isRoot: false }), "direct");
  });

  it.effect("evicts least-recently-used telemetry scopes when exceeding 256 active keys", () =>
    Effect.gen(function* () {
      const monitor = yield* makeExecutionTelemetryMonitor();
      for (let i = 0; i < 260; i += 1) {
        yield* monitor.recordTokenUsage({
          scopeKey: `scope:${i}`,
          inputTokens: 100,
          outputTokens: 20,
        });
      }
      const evicted = yield* monitor.getSnapshot("scope:0");
      assert.strictEqual(evicted.inputTokens, 0);
      const retained = yield* monitor.getSnapshot("scope:259");
      assert.strictEqual(retained.inputTokens, 100);
    }),
  );

  it.effect(
    "observeAdaptiveCounters binds watermarks to monitor generation across eviction, reset, overlapping/delayed settlements, and noop",
    () =>
      Effect.gen(function* () {
        const monitor = yield* makeExecutionTelemetryMonitor();
        const scopeKey = "scope:watermark";

        // Absent scope produces zero observation without polluting LRU.
        const emptyObs = yield* monitor.observeAdaptiveCounters(scopeKey);
        assert.strictEqual(emptyObs.generation, null);
        assert.strictEqual(emptyObs.verificationFailDelta, 0);
        assert.strictEqual(emptyObs.repeatedFileReadDelta, 0);

        // Record (3, 2) and take two overlapping observations.
        yield* monitor.recordFileRead({ scopeKey, path: "f.ts" });
        for (let i = 0; i < 3; i += 1) {
          yield* monitor.recordFileRead({ scopeKey, path: "f.ts" });
        }
        for (let i = 0; i < 2; i += 1) {
          yield* monitor.recordVerification({ scopeKey, passed: false, kind: "test" });
        }

        const obs1 = yield* monitor.observeAdaptiveCounters(scopeKey);
        assert.isNotNull(obs1.generation);
        assert.strictEqual(obs1.repeatedFileReadDelta, 3);
        assert.strictEqual(obs1.verificationFailDelta, 2);

        // Another event arrives while obs1 is in flight -> obs2 captures (4, 3).
        yield* monitor.recordFileRead({ scopeKey, path: "f.ts" });
        yield* monitor.recordVerification({ scopeKey, passed: false, kind: "test" });
        const obs2 = yield* monitor.observeAdaptiveCounters(scopeKey);
        assert.strictEqual(obs2.generation, obs1.generation);
        assert.strictEqual(obs2.repeatedFileReadDelta, 4);
        assert.strictEqual(obs2.verificationFailDelta, 3);

        // Out-of-order: obs2 acknowledges first -> obs1 pending deltas drop to (0, 0) and ack never regresses watermark.
        assert.deepStrictEqual(yield* obs2.readPendingDeltas(), {
          repeatedFileReadCount: 4,
          verificationFailCount: 3,
        });
        yield* obs2.acknowledge();
        yield* obs2.acknowledge(); // duplicate settlement is idempotent
        assert.deepStrictEqual(yield* obs1.readPendingDeltas(), {
          repeatedFileReadCount: 0,
          verificationFailCount: 0,
        });
        yield* obs1.acknowledge();

        const quietObs = yield* monitor.observeAdaptiveCounters(scopeKey);
        assert.strictEqual(quietObs.repeatedFileReadDelta, 0);
        assert.strictEqual(quietObs.verificationFailDelta, 0);

        // Evict with 257 other scopes -> replacement generation starts at watermark 0 even for equal (4, 3).
        for (let i = 0; i < 257; i += 1) {
          yield* monitor.recordTokenUsage({ scopeKey: `evict:${i}`, inputTokens: 1 });
        }
        yield* monitor.recordFileRead({ scopeKey, path: "g.ts" });
        for (let i = 0; i < 4; i += 1) {
          yield* monitor.recordFileRead({ scopeKey, path: "g.ts" });
        }
        for (let i = 0; i < 3; i += 1) {
          yield* monitor.recordVerification({ scopeKey, passed: false, kind: "test" });
        }
        // Old obs1 ack cannot affect replacement generation.
        yield* obs1.acknowledge();
        const afterEvictObs = yield* monitor.observeAdaptiveCounters(scopeKey);
        assert.notStrictEqual(afterEvictObs.generation, obs1.generation);
        assert.strictEqual(afterEvictObs.repeatedFileReadDelta, 4);
        assert.strictEqual(afterEvictObs.verificationFailDelta, 3);
        yield* afterEvictObs.acknowledge();

        // Noop monitor returns zero-valued equivalent.
        const noop = makeNoopExecutionTelemetryMonitor();
        const noopObs = yield* noop.observeAdaptiveCounters(scopeKey);
        assert.strictEqual(noopObs.generation, null);
        assert.strictEqual(noopObs.repeatedFileReadDelta, 0);
        assert.strictEqual(noopObs.verificationFailDelta, 0);
        assert.deepStrictEqual(yield* noopObs.readPendingDeltas(), {
          repeatedFileReadCount: 0,
          verificationFailCount: 0,
        });
        yield* noopObs.acknowledge();
      }),
  );
});

describe("SubagentTokenBudgetGuard Usage Saver integration & resumedFromTaskId carryover", () => {
  it("resolves effective budgets across Usage Saver presets, explicit overrides, and verification roles", () => {
    const eff = resolveEffectiveSubagentBudget({
      usageSaver: { mode: "efficiency-first", preserveVerificationQuality: true },
    });
    assert.strictEqual(eff.source, "usage_saver");
    assert.deepStrictEqual(eff.tokenBudget, { soft: 48_000, hard: 80_000 });
    assert.strictEqual(eff.durationLimitMs, 240_000);

    const custom = resolveEffectiveSubagentBudget({
      usageSaver: {
        mode: "custom",
        customBudget: { maxTotalTokens: 10_000, maxDurationMs: 45_000 },
        preserveVerificationQuality: true,
      },
    });
    assert.strictEqual(custom.source, "usage_saver");
    assert.deepStrictEqual(custom.tokenBudget, { soft: 8_000, hard: 10_000 });
    assert.strictEqual(custom.durationLimitMs, 45_000);

    // Explicit budget always wins over derived token limits.
    const explicit = resolveEffectiveSubagentBudget({
      explicitBudget: { soft: 5_000, hard: 9_000 },
      usageSaver: { mode: "efficiency-first", preserveVerificationQuality: true },
    });
    assert.strictEqual(explicit.source, "explicit");
    assert.deepStrictEqual(explicit.tokenBudget, { soft: 5_000, hard: 9_000 });
    assert.strictEqual(explicit.durationLimitMs, 240_000);

    // Verification roles with preserveVerificationQuality keep advisory soft warning only.
    const verifier = resolveEffectiveSubagentBudget({
      usageSaver: { mode: "efficiency-first", preserveVerificationQuality: true },
      isVerificationRole: true,
    });
    assert.deepStrictEqual(verifier.tokenBudget, { soft: 48_000 });
    assert.strictEqual(verifier.durationLimitMs, undefined);
  });

  it("carries over resumedFromTaskId tokens under identical Usage Saver presets and resets on preset change", () => {
    const effSettings: UsageSaverSettings = {
      mode: "efficiency-first",
      preserveVerificationQuality: true,
    };
    const qualitySettings: UsageSaverSettings = {
      mode: "quality-first",
      preserveVerificationQuality: true,
    };
    const priorTask = {
      tokenBudget: undefined,
      tokenBudgetState: {
        usedTokens: 18_000,
        softWarningIssued: false,
        hardLimitTriggered: false,
      },
    };

    assert.strictEqual(
      carriedSubagentTokens(undefined, priorTask, { usageSaver: effSettings }),
      18_000,
    );
    assert.deepStrictEqual(
      initialSubagentTokenBudgetState(undefined, priorTask, { usageSaver: effSettings }),
      {
        usedTokens: 18_000,
        softWarningIssued: false,
        hardLimitTriggered: false,
      },
    );

    // Switching Usage Saver presets changes the derived ceiling, resetting carryover to 0.
    assert.strictEqual(
      carriedSubagentTokens(undefined, priorTask, {
        usageSaver: qualitySettings,
        sourceUsageSaver: effSettings,
      }),
      0,
    );

    // Explicit override with a different ceiling also resets carryover.
    assert.strictEqual(
      carriedSubagentTokens({ soft: 50_000, hard: 80_000 }, priorTask, {
        usageSaver: effSettings,
      }),
      0,
    );
  });

  it.effect(
    "makeSubagentTokenBudgetGuard enforces derived Usage Saver limits, resumed carryover, and duration ceilings",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:parent:usage-saver");
        const childThreadId = ThreadId.make("thread:child:usage-saver");
        const priorTaskId = NodeId.make("node:task:prior");
        const resumedTaskId = NodeId.make("node:task:resumed");
        const runId = RunId.make("run:child:resumed");
        const attemptId = RunAttemptId.make("attempt:child:resumed");
        const turnId = ProviderTurnId.make("turn:child:resumed:1");

        const usageSaver: UsageSaverSettings = {
          mode: "custom",
          customBudget: { maxTotalTokens: 10_000, maxDurationMs: 60_000 },
          preserveVerificationQuality: true,
        };

        const startedAt = DateTime.makeUnsafe(0);
        const priorTask = makeSubagentRecord({
          id: priorTaskId,
          threadId: parentThreadId,
          childThreadId: ThreadId.make("thread:child:prior"),
          status: "completed",
          tokenBudget: undefined,
          tokenBudgetState: {
            usedTokens: 7_500,
            softWarningIssued: false,
            hardLimitTriggered: false,
          },
          startedAt,
          updatedAt: startedAt,
        });

        const taskRef = yield* Ref.make<OrchestrationV2Subagent>(
          makeSubagentRecord({
            id: resumedTaskId,
            threadId: parentThreadId,
            childThreadId,
            resumedFromTaskId: priorTaskId,
            tokenBudget: undefined,
            tokenBudgetState: initialSubagentTokenBudgetState(undefined, priorTask, { usageSaver }),
            startedAt,
            updatedAt: startedAt,
          }),
        );

        const softWarningsRef = yield* Ref.make<Array<SubagentTokenBudgetSoftWarning>>([]);
        const interruptsRef = yield* Ref.make<Array<SubagentTokenBudgetHardInterrupt>>([]);
        const durationEventsRef = yield* Ref.make<Array<SubagentDurationBudgetExceeded>>([]);

        const childRecords: SubagentTokenBudgetChildRecords = {
          thread: { forkedFrom: { type: "node", nodeId: resumedTaskId } },
          runs: [
            {
              id: runId,
              threadId: childThreadId,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              providerThreadId: null,
              userMessageId: null,
              rootNodeId: resumedTaskId,
              activeAttemptId: attemptId,
              delegatedTaskId: resumedTaskId,
              status: "running",
              queuePosition: null,
              requestedAt: startedAt,
              startedAt,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            } as unknown as OrchestrationV2Run,
          ],
          messages: [],
          attempts: [{ id: attemptId, runId, providerTurnId: turnId }],
          providerTurns: [],
        };

        const guard = makeSubagentTokenBudgetGuard({
          appOwnedSubagentParentThreadId: () => Effect.succeed(parentThreadId),
          withParentLock: (_parentId, effect) => effect,
          loadParentSubagents: () => Ref.get(taskRef).pipe(Effect.map((task) => [task])),
          loadChildTokenRecords: () => Effect.succeed(childRecords),
          loadResumeSourceTask: (_parentId, taskId) =>
            Effect.succeed(taskId === priorTaskId ? priorTask : undefined),
          resolveUsageSaverSettings: () => Effect.succeed(usageSaver),
          writeSubagentUpdated: (_parentId, updated) => Ref.set(taskRef, updated),
          interruptChild: (event) => Ref.update(interruptsRef, (items) => [...items, event]),
          onSoftWarning: (event) => Ref.update(softWarningsRef, (items) => [...items, event]),
          onDurationLimit: (event) => Ref.update(durationEventsRef, (items) => [...items, event]),
        });

        const emitTurn = (usedTokens: number) =>
          guard.handleProviderTurnUpdated({
            sequence: 1,
            commandId: null,
            event: {
              type: "provider-turn.updated",
              id: EventId.make(`event:turn:${usedTokens}`),
              threadId: childThreadId,
              occurredAt: startedAt,
              payload: {
                id: turnId,
                runAttemptId: attemptId,
                nodeId: resumedTaskId,
                status: "running",
                tokenUsage: {
                  usedTokens,
                  inputTokens: usedTokens,
                  outputTokens: 0,
                  updatedAt: "2026-11-22T17:00:05.000Z",
                },
              } as unknown as OrchestrationV2ProviderTurn,
            },
          });

        // 7,500 carried + 1,000 new = 8,500 >= derived soft limit 8,000 (custom 10,000 * 0.8).
        yield* TestClock.adjust(Duration.seconds(10));
        yield* emitTurn(1_000);
        const softWarnings = yield* Ref.get(softWarningsRef);
        assert.strictEqual(softWarnings.length, 1);
        assert.strictEqual(softWarnings[0]?.usedTokens, 8_500);
        assert.strictEqual(softWarnings[0]?.softLimit, 8_000);
        assert.strictEqual(softWarnings[0]?.hardLimit, 10_000);
        assert.strictEqual((yield* Ref.get(interruptsRef)).length, 0);

        // Advance TestClock past the 60,000ms custom maxDurationMs ceiling while still under 10,000 tokens.
        yield* TestClock.adjust(Duration.seconds(55));
        yield* emitTurn(1_200);

        const interrupts = yield* Ref.get(interruptsRef);
        const durationEvents = yield* Ref.get(durationEventsRef);
        assert.strictEqual(interrupts.length, 1);
        assert.include(interrupts[0]?.reason ?? "", "duration budget hard limit exceeded");
        assert.strictEqual(durationEvents.length, 1);
        assert.strictEqual(durationEvents[0]?.elapsedDurationMs, 65_000);
        assert.strictEqual(durationEvents[0]?.durationLimitMs, 60_000);

        const directEval = evaluateSubagentTokenBudget({
          budget: { soft: 8_000, hard: 10_000 },
          previousState: undefined,
          usedTokens: 2_000,
          isActive: true,
          elapsedDurationMs: 65_000,
          durationLimitMs: 60_000,
        });
        assert.isTrue(directEval.durationExceeded);
        assert.isTrue(directEval.shouldTriggerHardLimit);
      }),
  );
});

describe("RunMetrics adaptive telemetry forwarding", () => {
  it.effect(
    "forwards run outcomes and turn metrics to ExecutionTelemetryMonitor and adaptive counters",
    () =>
      Effect.gen(function* () {
        const monitor = yield* makeExecutionTelemetryMonitor();
        const forwardedRef = yield* Ref.make<
          Array<{ readonly scopeKey: string; readonly mode?: string }>
        >([]);
        const threadId = ThreadId.make("thread:adaptive:metrics");
        const scopeKey = "team:adaptive:metrics";
        const provider = ProviderInstanceId.make("p-adaptive-1");

        const recorder = makeRunOutcomeRecorder(() => Effect.succeed(true), {
          resolveAdaptiveMetadata: () =>
            Effect.succeed({
              executionMode: "team",
              usageSaverMode: "balanced",
              scopeKey,
              agentId: "agent:coder-metrics",
              role: "coder",
              directTokens: 3_500,
              coordinationOverheadTokens: 500,
            }),
          telemetryMonitor: monitor,
          onAdaptiveTelemetry: (event) =>
            Ref.update(forwardedRef, (items) => [
              ...items,
              {
                scopeKey: event.scopeKey,
                ...(event.executionMode !== undefined ? { mode: event.executionMode } : {}),
              },
            ]),
        });

        const storedEvent: OrchestrationV2StoredEvent = {
          sequence: 1,
          commandId: null,
          event: {
            type: "run.updated",
            id: EventId.make("event:adaptive:run:1"),
            threadId,
            occurredAt: at("2026-11-22T17:01:00.000Z"),
            payload: {
              id: RunId.make("run:adaptive:1"),
              threadId,
              ordinal: 1,
              providerInstanceId: provider,
              modelSelection: { instanceId: provider, model: "claude-sonnet-4-5" },
              requestedAt: at("2026-11-22T17:00:00.000Z"),
              startedAt: at("2026-11-22T17:00:05.000Z"),
              completedAt: at("2026-11-22T17:00:25.000Z"),
              status: "completed",
            } as OrchestrationV2Run,
          },
        };

        const prepared = yield* recorder.prepare([storedEvent]);
        yield* recorder.record(prepared);
        // Duplicate delivery is ignored cleanly.
        yield* recorder.record(prepared);

        yield* recordAdaptiveTurnMetrics({
          scopeKey,
          provider,
          executionMode: "team",
          usageSaverMode: "balanced",
          agentId: "agent:planner-metrics",
          role: "planner",
          telemetryMonitor: monitor,
          turn: {
            id: ProviderTurnId.make("turn:adaptive:1"),
            status: "completed",
            startedAt: at("2026-11-22T17:00:05.000Z"),
            completedAt: at("2026-11-22T17:00:10.000Z"),
            model: "claude-sonnet-4-5",
            tokenUsage: undefined,
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 1_200,
              outputTokens: 300,
              hasSubagents: false,
            },
          },
        });

        const snapshot = yield* monitor.getSnapshot(scopeKey);
        assert.strictEqual(snapshot.durationMs, 25_000);
        assert.strictEqual(snapshot.directTokens, 3_500);
        assert.strictEqual(snapshot.coordinationOverheadTokens, 2_000);

        const forwarded = yield* Ref.get(forwardedRef);
        assert.strictEqual(forwarded.length, 1);
        assert.deepStrictEqual(forwarded[0], { scopeKey, mode: "team" });

        const metrics = yield* Metric.snapshot;
        const adaptiveRunCounter = metrics.find(
          (item) =>
            item.id === "ec_adaptive_runs_total" && item.attributes?.["provider"] === provider,
        );
        assert.strictEqual(
          adaptiveRunCounter?.type === "Counter" ? adaptiveRunCounter.state.count : undefined,
          1,
        );
        assert.strictEqual(adaptiveRunCounter?.attributes?.["mode"], "team");

        const adaptiveTurnCounter = metrics.find(
          (item) =>
            item.id === "ec_adaptive_turns_total" && item.attributes?.["provider"] === provider,
        );
        assert.strictEqual(
          adaptiveTurnCounter?.type === "Counter" ? adaptiveTurnCounter.state.count : undefined,
          1,
        );
      }),
  );
});
