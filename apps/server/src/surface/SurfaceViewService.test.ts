import {
  AuthTerminalReadScope,
  DeviceHostId,
  EnvironmentId,
  GuestShareId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type SurfaceReportResult,
  type SurfaceView,
} from "@egresscode/contracts";
import { it, expect } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as SurfaceViewService from "./SurfaceViewService.ts";

const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("surface-thread");
const projectId = ProjectId.make("project");
const caller: McpInvocationScope = {
  environmentId,
  requestNamespace: "surface",
  issuedAt: 0,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId,
    providerInstanceId: ProviderInstanceId.make("replay"),
    providerSessionId: "surface",
  },
};
const a = { connectionId: "socket-a", scopes: [AuthTerminalReadScope] };
const b = { connectionId: "socket-b", scopes: [AuthTerminalReadScope] };
const closed = { state: "closed" } satisfies SurfaceView;
const terminal = (terminalId: string): SurfaceView => ({
  state: "open",
  active: { kind: "terminal", terminalId, outputShared: true },
});

type TestThread = Pick<
  OrchestrationV2AppThread,
  "projectId" | "archivedAt" | "deletedAt" | "guestShare" | "linkOrigin"
>;

const setup = Effect.gen(function* () {
  const thread = yield* Ref.make<TestThread | null>({
    projectId,
    archivedAt: null,
    deletedAt: null,
  });
  const deviceActive = yield* Ref.make(false);
  const sequence = yield* Ref.make(0);
  const invalidations = yield* Queue.unbounded<{ threadId: ThreadId; sequence: number } | Error>();
  const service = yield* SurfaceViewService.make({
    environmentId,
    lifecycle: {
      sequence: Ref.get(sequence),
      changedSince: (_, since) => Ref.get(sequence).pipe(Effect.map((latest) => latest > since)),
      invalidations: (onSubscribed) =>
        Stream.fromQueue(invalidations).pipe(
          Stream.onStart(onSubscribed),
          Stream.mapEffect((event) =>
            event instanceof Error ? Effect.fail(event) : Effect.succeed(event),
          ),
        ),
    },
    findThread: () => Ref.get(thread),
    isThreadDevice: () => Ref.get(deviceActive),
  });
  const transition = (record: TestThread | null) =>
    Effect.gen(function* () {
      yield* Ref.set(thread, record);
      const latest = yield* Ref.updateAndGet(sequence, (value) => value + 1);
      return Queue.offer(invalidations, { threadId, sequence: latest });
    });
  const failListener = Queue.offer(invalidations, new Error("Transient lifecycle error"));
  return { service, thread, deviceActive, transition, failListener };
}).pipe(Effect.provide(NodeCrypto.layer));

function accepted(result: SurfaceReportResult) {
  if (result.status !== "accepted") throw new Error("Expected an accepted surface report");
  return result.generation;
}

it.effect("omits device identifiers after the shared device session ends", () =>
  Effect.gen(function* () {
    const { service, deviceActive } = yield* setup;
    const active = {
      kind: "device",
      target: { hostId: DeviceHostId.make("host"), deviceId: "phone" },
    } as const;
    const deviceCaller = {
      ...caller,
      capabilities: new Set(["orchestration", "device"] as const),
    };
    yield* Ref.set(deviceActive, true);
    const claim = yield* service.report(a, {
      threadId,
      action: "claim",
      expectedGeneration: null,
      view: { state: "open", active },
    });
    expect(claim.status).toBe("accepted");
    expect(yield* service.readStatus(deviceCaller)).toEqual({ state: "open", active });

    yield* Ref.set(deviceActive, false);
    expect(yield* service.readStatus(deviceCaller)).toEqual({
      state: "open",
      active: { kind: "device" },
    });
  }),
);

it.effect("claims by CAS and releases only the owning socket", () =>
  Effect.gen(function* () {
    const { service } = yield* setup;
    expect(yield* service.readStatus(caller)).toEqual({ state: "unavailable" });
    const current = (connection: typeof a) =>
      service.observeOwnership(connection, threadId).pipe(Effect.flatMap(Stream.runHead));
    const claims = yield* Effect.all(
      [
        service.report(a, {
          threadId,
          action: "claim",
          expectedGeneration: null,
          view: terminal("one"),
        }),
        service.report(b, {
          threadId,
          action: "claim",
          expectedGeneration: null,
          view: terminal("one"),
        }),
      ],
      { concurrency: "unbounded" },
    );
    const firstWon = claims[0].status === "accepted";
    const old = firstWon ? a : b;
    const next = firstWon ? b : a;
    const oldGeneration = accepted(claims[firstWon ? 0 : 1]);
    expect(claims[firstWon ? 1 : 0]).toEqual({ status: "conflict" });
    expect(yield* current(old)).toMatchObject({
      value: { owner: "self", generation: oldGeneration },
    });

    const generation = accepted(
      yield* service.report(next, {
        threadId,
        action: "claim",
        expectedGeneration: oldGeneration,
        view: terminal("one"),
      }),
    );
    expect(generation).not.toBe(oldGeneration);
    expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
    expect(
      yield* service.report(old, {
        threadId,
        action: "update",
        generation,
        sequence: 1,
        view: closed,
      }),
    ).toEqual({ status: "conflict" });
    expect(yield* service.clear(next, { threadId, generation: oldGeneration })).toEqual({
      cleared: false,
    });
    yield* service.disconnect(old);
    expect(yield* current(next)).toMatchObject({ value: { owner: "self", generation } });
    expect(yield* current(old)).toMatchObject({ value: { owner: "other", generation } });
    yield* service.disconnect(next);
    expect(yield* current(old)).toMatchObject({ value: { owner: "none", generation: null } });
    expect(yield* service.readStatus(caller)).toEqual({ state: "unavailable" });
  }),
);

it.effect("requires fresh terminal consent after a pane switch or a close", () =>
  Effect.gen(function* () {
    const { service } = yield* setup;
    const generation = accepted(
      yield* service.report(a, {
        threadId,
        action: "claim",
        expectedGeneration: null,
        view: terminal("one"),
      }),
    );
    const firstGrant = yield* service.resolveTerminalGrant(caller, "one");
    if (!firstGrant) return yield* Effect.die("Expected a terminal grant");
    expect(yield* service.isTerminalGrantCurrent(caller, firstGrant)).toBe(true);
    expect(yield* service.resolveTerminalGrant(caller, "two")).toBeUndefined();
    const update = (sequence: number, view: SurfaceView) =>
      service.report(a, { threadId, action: "update", generation, sequence, view });
    yield* update(2, terminal("two"));
    expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
    expect(yield* update(1, terminal("one"))).toEqual({ status: "conflict" });
    yield* update(3, terminal("two"));
    expect(yield* service.resolveTerminalGrant(caller)).toEqual({ generation, terminalId: "two" });
    yield* update(4, closed);
    expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
    yield* update(5, terminal("one"));
    expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
    yield* update(6, terminal("one"));
    expect(yield* service.resolveTerminalGrant(caller)).toEqual(firstGrant);
    expect(yield* service.isTerminalGrantCurrent(caller, firstGrant)).toBe(false);
  }),
);

it.effect("does not expose saved metadata to another destination or during a guest share", () =>
  Effect.gen(function* () {
    const { service, thread } = yield* setup;
    const otherInstance = (yield* setup).service;
    const claim = {
      threadId,
      action: "claim",
      expectedGeneration: null,
      view: terminal("one"),
    } as const;
    const generation = accepted(yield* service.report(a, claim));
    expect(yield* otherInstance.readStatus(caller)).toEqual({ state: "unavailable" });
    expect(
      yield* service.readStatus({ ...caller, environmentId: EnvironmentId.make("foreign") }),
    ).toEqual({ state: "unavailable" });
    const date = "2026-12-11T13:00:00.000Z";
    yield* Ref.set(thread, {
      projectId,
      archivedAt: null,
      deletedAt: null,
      guestShare: {
        id: GuestShareId.make("guest"),
        host: "guest.example",
        createdAt: date,
        expiresAt: date,
        guestName: null,
        messages: [],
      },
    });
    expect(yield* service.readStatus(caller)).toEqual({ state: "unavailable" });
    expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
    for (const record of [
      null,
      { projectId, archivedAt: DateTime.makeUnsafe(date), deletedAt: null },
    ]) {
      yield* Ref.set(thread, record);
      expect(yield* service.report(a, { ...claim, expectedGeneration: generation })).toEqual({
        status: "conflict",
      });
      expect(yield* service.readStatus(caller)).toEqual({ state: "unavailable" });
    }
  }),
);

const activeThread = { projectId, archivedAt: null, deletedAt: null };
const transitionAt = "2026-12-11T13:00:00.000Z";
const ineligibleThreads = [
  {
    name: "guest shared",
    thread: {
      ...activeThread,
      guestShare: {
        id: GuestShareId.make("guest"),
        host: "guest.example",
        createdAt: transitionAt,
        expiresAt: transitionAt,
        guestName: null,
        messages: [],
      },
    },
  },
  { name: "archived", thread: { ...activeThread, archivedAt: DateTime.makeUnsafe(transitionAt) } },
  { name: "deleted", thread: { ...activeThread, deletedAt: DateTime.makeUnsafe(transitionAt) } },
];

it.effect.each(ineligibleThreads)(
  "does not revive consent after a $name thread is restored",
  ({ thread: ineligible }) =>
    Effect.gen(function* () {
      const { service, thread } = yield* setup;
      const claim = {
        threadId,
        action: "claim",
        expectedGeneration: null,
        view: terminal("one"),
      } as const;
      for (const action of ["close", "output-off", "clear", "status", "grant"] as const) {
        const generation = accepted(yield* service.report(a, claim));
        expect(yield* service.resolveTerminalGrant(caller)).toEqual({
          generation,
          terminalId: "one",
        });
        yield* Ref.set(thread, ineligible);
        switch (action) {
          case "close":
          case "output-off":
            yield* service.report(a, {
              threadId,
              action: "update",
              generation,
              sequence: 1,
              view:
                action === "close"
                  ? closed
                  : {
                      state: "open",
                      active: { kind: "terminal", terminalId: "one", outputShared: false },
                    },
            });
            break;
          case "clear":
            yield* service.clear(a, { threadId, generation });
            break;
          case "status":
            expect(yield* service.readStatus(caller)).toEqual({ state: "unavailable" });
            break;
          case "grant":
            expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
            break;
        }
        yield* Ref.set(thread, activeThread);
        expect(yield* service.readStatus(caller)).toEqual({ state: "unavailable" });
        expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
      }
      const generation = accepted(yield* service.report(a, { ...claim, view: closed }));
      expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
      for (const sequence of [1, 2]) {
        yield* service.report(a, {
          threadId,
          action: "update",
          generation,
          sequence,
          view: terminal("one"),
        });
      }
      expect(yield* service.resolveTerminalGrant(caller)).toEqual({
        generation,
        terminalId: "one",
      });
    }),
);

it.effect.each(ineligibleThreads)(
  "hides ownership from a new subscriber when $name",
  ({ thread: ineligible }) =>
    Effect.gen(function* () {
      const { service, thread } = yield* setup;
      accepted(
        yield* service.report(a, {
          threadId,
          action: "claim",
          expectedGeneration: null,
          view: terminal("one"),
        }),
      );
      yield* Ref.set(thread, ineligible);
      const states = yield* service.observeOwnership(b, threadId);
      expect(yield* Stream.runHead(states)).toMatchObject({
        value: { owner: "none", generation: null },
      });
    }),
);

it.effect.each(ineligibleThreads)(
  "notifies existing subscribers when $name without a client update",
  ({ thread: ineligible }) =>
    Effect.gen(function* () {
      const { service, thread, transition } = yield* setup;
      const generation = accepted(
        yield* service.report(a, {
          threadId,
          action: "claim",
          expectedGeneration: null,
          view: terminal("one"),
        }),
      );
      const states = yield* service.observeOwnership(a, threadId);
      const updates = yield* Queue.unbounded<Stream.Success<typeof states>>();
      yield* states.pipe(
        Stream.take(2),
        Stream.runForEach((state) => Queue.offer(updates, state)),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(updates)).toEqual({ owner: "self", generation });
      const publish = yield* transition(ineligible);
      yield* publish;
      expect(yield* Queue.take(updates)).toEqual({ owner: "none", generation: null });

      const later = yield* service.observeOwnership(b, threadId);
      expect(yield* Stream.runHead(later)).toMatchObject({
        value: { owner: "none", generation: null },
      });
      yield* Ref.set(thread, activeThread);
      expect(yield* service.readStatus(caller)).toEqual({ state: "unavailable" });
      expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
    }),
);

it.effect("revokes sharing on a lifecycle failure and recovers", () =>
  Effect.gen(function* () {
    const { service, transition, failListener } = yield* setup;
    const claim = {
      threadId,
      action: "claim",
      expectedGeneration: null,
      view: terminal("one"),
    } as const;
    const generation = accepted(yield* service.report(a, claim));
    const grant = yield* service.resolveTerminalGrant(caller);
    if (!grant) throw new Error("Expected the original terminal grant");

    const states = yield* service.observeOwnership(a, threadId);
    const updates = yield* Queue.unbounded<Stream.Success<typeof states>>();
    yield* states.pipe(
      Stream.runForEach((state) => Queue.offer(updates, state)),
      Effect.forkScoped,
    );
    const noOwner = { owner: "none", generation: null };
    expect(yield* Queue.take(updates)).toEqual({ owner: "self", generation });

    yield* failListener;
    expect(yield* Queue.take(updates)).toEqual(noOwner);
    expect(yield* service.isTerminalGrantCurrent(caller, grant)).toBe(false);
    expect(yield* service.report(a, claim)).toEqual({ status: "conflict" });

    yield* TestClock.adjust("1 second");
    const result = yield* service.report(a, claim);
    expect(result.status).toBe("accepted");
    const freshGeneration = accepted(result);
    expect(freshGeneration).not.toBe(generation);
    expect(yield* Queue.take(updates)).toEqual({ owner: "self", generation: freshGeneration });
    const freshGrant = yield* service.resolveTerminalGrant(caller);
    expect(freshGrant).toEqual({ generation: freshGeneration, terminalId: "one" });
    expect(
      yield* service.report(a, {
        threadId,
        action: "update",
        generation,
        sequence: 1,
        view: closed,
      }),
    ).toEqual({ status: "conflict" });
    expect(yield* service.isTerminalGrantCurrent(caller, grant)).toBe(false);

    const publish = yield* transition({
      ...activeThread,
      archivedAt: DateTime.makeUnsafe(transitionAt),
    });
    yield* publish;
    expect(yield* Queue.take(updates)).toEqual(noOwner);
    expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
    expect(yield* service.isTerminalGrantCurrent(caller, grant)).toBe(false);
  }),
);

it.effect.each(ineligibleThreads)(
  "does not revive a $name lease before the listener catches up",
  ({ thread: ineligible }) =>
    Effect.gen(function* () {
      const { service, thread, transition } = yield* setup;
      const claim = {
        threadId,
        action: "claim",
        expectedGeneration: null,
        view: terminal("one"),
      } as const;
      const oldGeneration = accepted(yield* service.report(a, claim));
      const publish = yield* transition(ineligible);
      yield* Ref.set(thread, activeThread);
      expect(yield* service.readStatus(caller)).toEqual({ state: "unavailable" });
      expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
      const freshGeneration = accepted(yield* service.report(a, claim));
      expect(freshGeneration).not.toBe(oldGeneration);
      yield* publish;
      expect(yield* service.resolveTerminalGrant(caller)).toEqual({
        generation: freshGeneration,
        terminalId: "one",
      });
    }),
);

it.effect("removes file and terminal details without matching reporter grants", () =>
  Effect.gen(function* () {
    const { service } = yield* setup;
    const reporter = { ...a, scopes: [] };
    const generation = accepted(
      yield* service.report(reporter, {
        threadId,
        action: "claim",
        expectedGeneration: null,
        view: {
          state: "open",
          active: { kind: "file", path: "private.ts", lines: { start: 1, end: 2 } },
        },
      }),
    );
    expect(yield* service.readStatus(caller)).toEqual({ state: "open", active: { kind: "file" } });
    yield* service.report(reporter, {
      threadId,
      action: "update",
      generation,
      sequence: 1,
      view: terminal("one"),
    });
    expect(yield* service.readStatus(caller)).toEqual({
      state: "open",
      active: { kind: "terminal", outputShared: false },
    });
    expect(yield* service.resolveTerminalGrant(caller)).toBeUndefined();
  }),
);
