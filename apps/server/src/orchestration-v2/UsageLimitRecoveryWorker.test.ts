import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2UsageLimitAlternate,
  type ServerProvider,
} from "@egresscode/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand, usageLimitChoiceCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            }),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (
  failedAgoMs: number,
  resetAgoMs: number,
  overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate> = {},
): ProjectionStore.ProjectionLimitRecoveryCandidate => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  return {
    id: ThreadId.make("thread:limited"),
    projectId: ProjectId.make("project:limited"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
    ...overrides,
  };
};

const sampleAlternate: OrchestrationV2UsageLimitAlternate = {
  selection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-4-6",
  },
  label: "Claude · Sonnet 4.6",
  description: "Switch to Claude Sonnet 4.6",
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });

  it("does not block arming or resuming when only a usage_limit_choice card is pending", () => {
    const choicePending = {
      id: RuntimeRequestId.make("req:choice"),
      kind: "usage_limit_choice" as const,
      createdAt: DateTime.makeUnsafe(nowMs - 60_000),
      blocking: false,
      userOnly: true,
    };
    const futureThread = failedThread(5 * 60_000, -HOUR_MS, {
      pendingRuntimeRequest: choicePending,
    });
    assert.equal(limitRecoveryCommand(futureThread, true, nowMs)?.type, "thread.metadata.update");

    const resetThread = failedThread(2 * HOUR_MS, 1000, {
      pendingRuntimeRequest: choicePending,
      limitRecovery: {
        runId: RunId.make("run:limited"),
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 1000)),
        autoResume: true,
        snooze: false,
        requestId: CommandId.make("arm:1"),
      },
    });
    assert.equal(limitRecoveryCommand(resetThread, true, nowMs)?.type, "message.dispatch");

    const userInputPending = {
      ...choicePending,
      kind: "user_input" as const,
      blocking: true,
    };
    assert.isNull(
      limitRecoveryCommand(
        failedThread(5 * 60_000, -HOUR_MS, { pendingRuntimeRequest: userInputPending }),
        true,
        nowMs,
      ),
    );
  });
});

describe("usageLimitChoiceCommand", () => {
  it("offers alternates only for a fresh, unarmed, future-reset failure with no pending request", () => {
    const fresh = failedThread(5 * 60_000, -HOUR_MS);
    const offer = usageLimitChoiceCommand(fresh, [sampleAlternate], nowMs);
    assert.isNotNull(offer);
    assert.equal(offer?.type, "thread.usage-limit-choice.offer");
    assert.equal(offer?.runId, fresh.latestRunId);
    assert.equal(offer?.resetAt, fresh.usageLimitResetAt);
    assert.deepEqual(offer?.alternates, [sampleAlternate]);

    // Empty alternates, overdue reset, already armed, settled, archived, or pending request are skipped.
    assert.isNull(usageLimitChoiceCommand(fresh, [], nowMs));
    assert.isNull(
      usageLimitChoiceCommand(failedThread(2 * HOUR_MS, 1000), [sampleAlternate], nowMs),
    );
    assert.isNull(
      usageLimitChoiceCommand(
        failedThread(5 * 60_000, -HOUR_MS, {
          limitRecovery: {
            runId: fresh.latestRunId!,
            resetAt: fresh.usageLimitResetAt!,
            autoResume: true,
          },
        }),
        [sampleAlternate],
        nowMs,
      ),
    );
    assert.isNull(
      usageLimitChoiceCommand(
        failedThread(5 * 60_000, -HOUR_MS, { settledOverride: "settled" }),
        [sampleAlternate],
        nowMs,
      ),
    );
    assert.isNull(
      usageLimitChoiceCommand(
        failedThread(5 * 60_000, -HOUR_MS, {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req:choice"),
            kind: "usage_limit_choice",
            createdAt: DateTime.makeUnsafe(nowMs),
            blocking: false,
            userOnly: true,
          },
        }),
        [sampleAlternate],
        nowMs,
      ),
    );
  });
});

describe("UsageLimitRecoveryWorker choice sweep", () => {
  const alternateProvider: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T11:55:00.000Z",
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Sonnet 4.6",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };

  it.effect(
    "offers a usage-limit choice card once under default settings and parks on replayed offers",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const sweeps = yield* Ref.make(0);
        const candidate = failedThread(5 * 60_000, -HOUR_MS);
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () =>
                  Ref.updateAndGet(sweeps, (count) => count + 1).pipe(
                    Effect.map((count) => (count === 1 ? [candidate] : [])),
                  ),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Ref.update(dispatched, (list) => [...list, command]).pipe(
                    Effect.as({ sequence: 1, replayed: false } as never),
                  ),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([alternateProvider]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  autoResumeLimitedThreads: false,
                  snoozeLimitedThreads: false,
                }),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("5 seconds");
          yield* TestClock.adjust("30 seconds");
          const sent = yield* Ref.get(dispatched);
          assert.equal(sent.length, 1);
          assert.equal(sent[0]?.type, "thread.usage-limit-choice.offer");
          // One sweep acted, the next observed empty candidates and parked the DueHint.
          assert.equal(yield* Ref.get(sweeps), 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "offers alternates alongside auto-arming and stops sweeping when an offer replays",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const armed = yield* Ref.make<ReadonlyArray<string>>([]);
        const sweeps = yield* Ref.make(0);
        const candidate = failedThread(5 * 60_000, -HOUR_MS);
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () =>
                  Ref.updateAndGet(sweeps, (count) => count + 1).pipe(
                    Effect.map((count) =>
                      count === 1
                        ? [candidate]
                        : [
                            {
                              ...candidate,
                              limitRecovery: {
                                runId: candidate.latestRunId!,
                                resetAt: candidate.usageLimitResetAt!,
                                autoResume: true,
                                snooze: false,
                                requestId: CommandId.make("arm:1"),
                              },
                            },
                          ],
                    ),
                  ),
                getLimitRecoveryWakeAt: () => Effect.succeed(nowMs + HOUR_MS),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Ref.update(dispatched, (list) => [...list, command]).pipe(
                    Effect.as({ sequence: 1, replayed: true } as never),
                  ),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
                autoArmLimitRecovery: (input) =>
                  Ref.update(armed, (list) => [...list, input.commandId]).pipe(Effect.asVoid),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([alternateProvider]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  autoResumeLimitedThreads: true,
                  snoozeLimitedThreads: false,
                }),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("5 seconds");
          yield* TestClock.adjust("30 seconds");
          const sent = yield* Ref.get(dispatched);
          assert.equal(sent.length, 1);
          assert.equal(sent[0]?.type, "thread.usage-limit-choice.offer");
          assert.equal((yield* Ref.get(armed)).length, 1);
          assert.equal(yield* Ref.get(sweeps), 2);
        }).pipe(Effect.provide(layer));
      }),
  );
});
