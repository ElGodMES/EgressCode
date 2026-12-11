import {
  ThreadId,
  type SurfaceReportInput,
  type SurfaceReportResult,
  type SurfaceSharingState,
  type SurfaceView,
} from "@egresscode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { acquireSurfaceViewController, createSurfaceViewController } from "./surfaceView.ts";

const threadId = ThreadId.make("thread");
const closed: SurfaceView = { state: "closed" };
const empty: SurfaceView = { state: "open", active: null };
const sideChat: SurfaceView = { state: "open", active: { kind: "side-chat" } };
const accepted = { status: "accepted", generation: "lease" } as const;

function setup() {
  const report = vi
    .fn<(input: SurfaceReportInput) => Promise<SurfaceReportResult>>()
    .mockResolvedValue(accepted);
  const clear = vi.fn().mockResolvedValue({ cleared: true });
  return { report, clear, controller: createSurfaceViewController({ threadId, report, clear }) };
}

function whenIdle(controller: ReturnType<typeof createSurfaceViewController>) {
  if (!controller.getSnapshot().pending) return Promise.resolve();
  const idle = Promise.withResolvers<void>();
  const unsubscribe = controller.subscribe(() => {
    if (controller.getSnapshot().pending) return;
    unsubscribe();
    idle.resolve();
  });
  return idle.promise;
}

it("coalesces changes behind one report and advances the acknowledged generation's sequence", async () => {
  const { controller, report } = setup();
  await controller.claim(null, closed);
  const first = Promise.withResolvers<SurfaceReportResult>();
  report.mockReturnValueOnce(first.promise);
  controller.update(empty);
  controller.update(closed);
  controller.update(sideChat);
  expect(report).toHaveBeenCalledTimes(2);
  first.resolve(accepted);
  await whenIdle(controller);
  expect(report).toHaveBeenNthCalledWith(3, {
    action: "update",
    threadId,
    view: sideChat,
    generation: "lease",
    sequence: 2,
  });
  expect(report).toHaveBeenNthCalledWith(2, {
    action: "update",
    threadId,
    view: empty,
    generation: "lease",
    sequence: 1,
  });
  controller.update(sideChat);
  await Promise.resolve();
  expect(report).toHaveBeenCalledTimes(3);
});

it("drops queued views and clears its acknowledged generation on stop", async () => {
  const { controller, report, clear } = setup();
  await controller.claim(null, closed);
  const first = Promise.withResolvers<SurfaceReportResult>();
  report.mockReturnValueOnce(first.promise);
  controller.update(empty);
  controller.update(sideChat);
  const stopping = controller.stop();
  expect(controller.getSnapshot().generation).toBe("lease");
  expect(clear).not.toHaveBeenCalled();
  first.resolve(accepted);
  await stopping;
  expect(controller.getSnapshot().generation).toBeNull();
  expect(report).toHaveBeenCalledTimes(2);
  expect(clear).toHaveBeenCalledExactlyOnceWith({ threadId, generation: "lease" });
});

it("awaits release when stop follows a duplicate update in the same turn", async () => {
  const { controller, clear } = setup();
  await controller.claim(null, closed);
  const reply = Promise.withResolvers<{ cleared: boolean }>();
  clear.mockReturnValueOnce(reply.promise);
  controller.update(closed);
  const stopped = vi.fn();
  const stop = controller.stop().then(stopped);
  await Promise.resolve();
  expect(clear).toHaveBeenCalledExactlyOnceWith({ threadId, generation: "lease" });
  expect(stopped).not.toHaveBeenCalled();
  reply.resolve({ cleared: true });
  await stop;
  expect(stopped).toHaveBeenCalledOnce();
});

it.each(["self", "other", "none"] as const)(
  "reconciles %s observed before or after the claim reply",
  async (owner) => {
    for (const observeFirst of [true, false]) {
      const { controller, report } = setup();
      const reply = Promise.withResolvers<SurfaceReportResult>();
      report.mockReturnValueOnce(reply.promise);
      controller.observe({ owner: "other", generation: "original" });
      const claim = controller.claim("original", closed);
      const observe = () => {
        if (owner === "none") controller.observe({ owner, generation: null });
        else controller.observe({ owner, generation: owner === "self" ? "lease" : "replacement" });
      };
      if (observeFirst) observe();
      reply.resolve(accepted);
      await claim;
      if (!observeFirst) observe();
      expect(controller.getSnapshot()).toMatchObject({
        generation: owner === "self" ? "lease" : null,
        pending: false,
      });
    }
  },
);

it("retains acknowledged output through a delayed and failed revocation", async () => {
  const { controller, report } = setup();
  const output: SurfaceView = {
    state: "open",
    active: { kind: "terminal", terminalId: "pane", outputShared: true },
  };
  await controller.claim(null, output);
  const revoked: SurfaceView = {
    state: "open",
    active: { kind: "terminal", terminalId: "pane", outputShared: false },
  };
  const reply = Promise.withResolvers<SurfaceReportResult>();
  report.mockReturnValueOnce(reply.promise);
  controller.update(revoked);
  expect(controller.getSnapshot()).toMatchObject({ acknowledgedView: output, pending: true });
  reply.reject(new Error("offline"));
  await whenIdle(controller);
  expect(controller.getSnapshot().acknowledgedView).toEqual(output);
  controller.update(revoked);
  await whenIdle(controller);
  expect(controller.getSnapshot().acknowledgedView).toEqual(revoked);
});

it("keeps consent visible after failed clear and can retry", async () => {
  const { controller, clear } = setup();
  await controller.claim(null, closed);
  const reply = Promise.withResolvers<{ cleared: boolean }>();
  clear.mockReturnValueOnce(reply.promise);
  const stopping = controller.stop();
  expect(controller.getSnapshot()).toMatchObject({ generation: "lease", pending: true });
  reply.reject(new Error("offline"));
  await stopping;
  expect(controller.getSnapshot()).toMatchObject({ generation: "lease", pending: false });
  await controller.stop();
  expect(controller.getSnapshot()).toMatchObject({ generation: null, releasedGeneration: "lease" });
});

it("recovers a failed automatic pane update without another sync", async () => {
  const { controller, report } = setup();
  const output: SurfaceView = {
    state: "open",
    active: { kind: "terminal", terminalId: "a", outputShared: true },
  };
  const next: SurfaceView = {
    state: "open",
    active: { kind: "terminal", terminalId: "b", outputShared: false },
  };
  await controller.claim(null, output);
  const retry = Promise.withResolvers<SurfaceReportResult>();
  report.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(retry.promise);
  controller.syncView(next, JSON.stringify(next));
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(3));
  expect(controller.getSnapshot()).toMatchObject({ acknowledgedView: output, pending: true });
  retry.resolve(accepted);
  await whenIdle(controller);
  expect(controller.getSnapshot().acknowledgedView).toEqual(next);
});

it("retries Stop after it interrupts a failed automatic pane revocation", async () => {
  vi.useFakeTimers();
  try {
    const { controller, report, clear } = setup();
    await controller.claim(null, {
      state: "open",
      active: { kind: "terminal", terminalId: "a", outputShared: true },
    });
    const next: SurfaceView = {
      state: "open",
      active: { kind: "terminal", terminalId: "b", outputShared: false },
    };
    report.mockRejectedValueOnce(new Error("offline"));
    controller.syncView(next, JSON.stringify(next));
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    clear.mockRejectedValue(new Error("offline"));
    const stopping = controller.stop();
    await vi.advanceTimersByTimeAsync(0);
    const release = { threadId, generation: "lease" };
    expect(clear).toHaveBeenCalledExactlyOnceWith(release);

    clear.mockResolvedValue({ cleared: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(clear.mock.calls).toEqual([[release], [release]]);
    await stopping;
    expect(report).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot()).toMatchObject({
      generation: null,
      releasedGeneration: "lease",
      stopping: false,
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["lost reply", "conflict"] as const)(
  "handles a terminal grant with a %s on the same pane",
  async (outcome) => {
    const { controller, report, clear } = setup();
    const terminal: SurfaceView = {
      state: "open",
      active: { kind: "terminal", terminalId: "a", outputShared: false },
    };
    const output: SurfaceView = {
      state: "open",
      active: { kind: "terminal", terminalId: "a", outputShared: true },
    };
    await controller.claim(null, terminal);
    if (outcome === "conflict") {
      report.mockResolvedValueOnce({ status: "conflict" });
      const revoking = vi.fn();
      const unsubscribe = controller.subscribe(() => {
        if (controller.getSnapshot().outputRevoking) revoking();
      });
      controller.update(output);
      await whenIdle(controller);
      controller.syncView(terminal, JSON.stringify(terminal));
      await whenIdle(controller);
      unsubscribe();
      expect(report).toHaveBeenCalledTimes(2);
      expect(revoking).not.toHaveBeenCalled();
      return;
    }

    const revoke = Promise.withResolvers<SurfaceReportResult>();
    report.mockRejectedValueOnce(new Error("lost grant reply")).mockReturnValueOnce(revoke.promise);
    controller.update(output);
    await Promise.resolve();
    await Promise.resolve();
    expect(report).toHaveBeenCalledTimes(3);
    expect(report).toHaveBeenLastCalledWith({
      action: "update",
      threadId,
      generation: "lease",
      sequence: 2,
      view: terminal,
    });
    expect(controller.getSnapshot()).toMatchObject({
      acknowledgedView: terminal,
      outputRevoking: true,
      outputTerminalId: null,
      pending: true,
    });
    revoke.resolve(accepted);
    await whenIdle(controller);
    expect(controller.getSnapshot()).toMatchObject({
      acknowledgedView: terminal,
      outputRevoking: false,
      outputTerminalId: null,
    });
    expect(clear).not.toHaveBeenCalled();
  },
);

it.each(["acknowledged", "unacknowledged"] as const)(
  "clears the lease after six failed automatic revocations of %s output",
  async (grant) => {
    vi.useFakeTimers();
    try {
      const { controller, report, clear } = setup();
      const output: SurfaceView = {
        state: "open",
        active: { kind: "terminal", terminalId: "a", outputShared: true },
      };
      const terminal = {
        state: "open",
        active: { kind: "terminal", terminalId: "a", outputShared: false },
      } satisfies SurfaceView;
      await controller.claim(null, grant === "acknowledged" ? output : terminal);
      report.mockRejectedValue(new Error("offline"));
      clear.mockRejectedValue(new Error("offline"));
      const reportsBeforeRevocation = grant === "unacknowledged" ? 2 : 1;
      const revokedView = grant === "unacknowledged" ? terminal : closed;
      if (grant === "unacknowledged") {
        report.mockRejectedValueOnce(new Error("lost grant reply"));
        controller.update(output);
      } else {
        controller.syncView(closed, JSON.stringify(closed));
      }

      await vi.advanceTimersByTimeAsync(3850);
      expect(report).toHaveBeenCalledTimes(reportsBeforeRevocation + 6);
      expect(report.mock.calls.slice(reportsBeforeRevocation).map(([input]) => input.view)).toEqual(
        Array.from({ length: 6 }, () => revokedView),
      );
      const release = { threadId, generation: "lease" };
      expect(clear).toHaveBeenCalledExactlyOnceWith(release);
      expect(controller.getSnapshot()).toMatchObject({ generation: "lease", stopping: true });

      await vi.advanceTimersByTimeAsync(7850);
      expect(clear).toHaveBeenCalledTimes(8);
      expect(clear.mock.calls).toEqual(Array.from({ length: 8 }, () => [release]));
      report.mockResolvedValue(accepted);
      clear.mockResolvedValue({ cleared: true });
      await vi.advanceTimersByTimeAsync(1999);
      expect(clear).toHaveBeenCalledTimes(8);
      await vi.advanceTimersByTimeAsync(1);
      expect(clear).toHaveBeenLastCalledWith(release);
      expect(report).toHaveBeenCalledTimes(reportsBeforeRevocation + 6);
      expect(controller.getSnapshot()).toMatchObject({
        generation: null,
        acknowledgedView: undefined,
        releasedGeneration: "lease",
        stopping: false,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["before", "after"] as const)(
  "releases a detached thread when self ownership arrives %s the lost claim reply",
  async (order) => {
    const { report, clear } = setup();
    const unsubscribe = vi.fn();
    const watchRelease = vi
      .fn<(observe: (ownership: SurfaceSharingState | null) => void) => () => void>()
      .mockReturnValue(unsubscribe);
    const controller = createSurfaceViewController({ threadId, report, clear, watchRelease });
    const otherThread = ThreadId.make("other");
    const other = createSurfaceViewController({
      threadId: otherThread,
      report: async () => ({ status: "accepted", generation: "other-lease" }),
      clear,
    });
    const reply = Promise.withResolvers<SurfaceReportResult>();
    report.mockReturnValueOnce(reply.promise);
    const claim = controller.claim(null, closed);
    clear.mockRejectedValueOnce(new Error("offline"));
    controller.bindLifetime({})?.();
    expect(watchRelease).toHaveBeenCalledOnce();
    const observeSelf = () =>
      watchRelease.mock.lastCall?.[0]({ owner: "self", generation: "lease" });
    if (order === "before") observeSelf();
    expect(clear).not.toHaveBeenCalled();
    reply.reject(new Error("lost claim reply"));
    await claim;
    await other.claim(null, sideChat);
    if (order === "after") {
      expect(unsubscribe).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      observeSelf();
    }

    expect(clear).toHaveBeenCalledExactlyOnceWith({ threadId, generation: "lease" });

    await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(2));
    await whenIdle(controller);
    const original = { threadId, generation: "lease" };
    expect(clear.mock.calls).toEqual([[original], [original]]);
    expect(controller.getSnapshot().releasedGeneration).toBe("lease");
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(other.getSnapshot()).toMatchObject({
      generation: "other-lease",
      acknowledgedView: sideChat,
    });
  },
);

it.each(["self", "other"] as const)(
  "ignores the previous owner replay after a lost takeover reply until %s arrives",
  async (owner) => {
    const { report, clear } = setup();
    const released = Promise.withResolvers<void>();
    const unsubscribe = vi.fn(() => released.resolve());
    const watchRelease = vi.fn((observe: (ownership: SurfaceSharingState | null) => void) => {
      observe({ owner: "other", generation: "previous" });
      return unsubscribe;
    });
    const controller = createSurfaceViewController({ threadId, report, clear, watchRelease });
    const detach = controller.bindLifetime({});
    controller.observe({ owner: "other", generation: "previous" });
    report.mockRejectedValueOnce(new Error("lost takeover reply"));
    await controller.claim("previous", closed);
    detach?.();

    expect(watchRelease).toHaveBeenCalledOnce();
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();

    const generation = owner === "self" ? "lease" : "third-window";
    watchRelease.mock.lastCall?.[0]({ owner, generation });
    await released.promise;
    if (owner === "self") {
      expect(clear).toHaveBeenCalledExactlyOnceWith({ threadId, generation });
    } else {
      expect(clear).not.toHaveBeenCalled();
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
  },
);

it.each(["disconnect", "other owner", "remount", "conflict"] as const)(
  "unsubscribes a generationless detached release on %s",
  async (outcome) => {
    vi.useFakeTimers();
    try {
      const { report, clear } = setup();
      const reply = Promise.withResolvers<SurfaceReportResult>();
      report.mockReturnValueOnce(reply.promise);
      const unsubscribe = vi.fn();
      const watchRelease = vi
        .fn<(observe: (ownership: SurfaceSharingState | null) => void) => () => void>()
        .mockReturnValue(unsubscribe);
      const controller = createSurfaceViewController({ threadId, report, clear, watchRelease });
      controller.observe({ owner: "none", generation: null });
      const claim = controller.claim(null, closed);
      controller.bindLifetime({})?.();
      expect(watchRelease).toHaveBeenCalledOnce();

      if (outcome === "conflict") reply.resolve({ status: "conflict" });
      else reply.reject(new Error("lost claim reply"));
      await claim;

      if (outcome !== "conflict") {
        expect(unsubscribe).not.toHaveBeenCalled();
        expect(controller.getSnapshot()).toMatchObject({ pending: false, stopping: true });
      }
      if (outcome === "disconnect") watchRelease.mock.lastCall?.[0](null);
      if (outcome === "other owner") {
        watchRelease.mock.lastCall?.[0]({ owner: "other", generation: "replacement" });
      }
      if (outcome === "remount") controller.bindLifetime({});

      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(controller.getSnapshot()).toMatchObject({ pending: false, stopping: false });
      expect(clear).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      if (outcome === "remount") {
        await controller.claim(null, sideChat);
        expect(controller.getSnapshot().acknowledgedView).toEqual(sideChat);
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it("reuses the detached controller on return and evicts it once idle", async () => {
  const { report, clear } = setup();
  const registry = {};
  const reply = Promise.withResolvers<SurfaceReportResult>();
  report.mockReturnValueOnce(reply.promise);
  const unsubscribe = vi.fn();
  const watchRelease = vi.fn().mockReturnValue(unsubscribe);
  const commands = { report, clear, watchRelease };
  const controller = acquireSurfaceViewController(registry, "local", threadId, commands);
  const detach = controller.bindLifetime({});
  const claim = controller.claim(null, closed);
  detach?.();

  const other = acquireSurfaceViewController(registry, "local", ThreadId.make("other"), commands);
  const detachOther = other.bindLifetime({});
  reply.reject(new Error("lost claim reply"));
  await claim;
  expect(watchRelease).toHaveBeenCalledOnce();
  expect(unsubscribe).not.toHaveBeenCalled();
  detachOther?.();

  const nextReport = vi.fn().mockResolvedValue({ status: "accepted", generation: "new-lease" });
  const nextCommands = { ...commands, report: nextReport };
  const remounted = acquireSurfaceViewController(registry, "local", threadId, nextCommands);
  expect(remounted).toBe(controller);
  const detachAgain = remounted.bindLifetime({}, nextCommands);
  expect(unsubscribe).toHaveBeenCalledOnce();
  await remounted.claim(null, sideChat);
  remounted.observe({ owner: "self", generation: "new-lease" });
  expect(nextReport).toHaveBeenCalledOnce();
  expect(clear).not.toHaveBeenCalled();
  expect(remounted.getSnapshot().generation).toBe("new-lease");

  await remounted.stop();
  detachAgain?.();
  expect(acquireSurfaceViewController(registry, "local", threadId, commands)).not.toBe(remounted);
});

it.each(["fail before detach", "replacement before failure"] as const)(
  "reconciles a detached claim with %s",
  async (sequence) => {
    const { report, clear } = setup();
    const reply = Promise.withResolvers<SurfaceReportResult>();
    report.mockReturnValueOnce(reply.promise);
    const unsubscribe = vi.fn();
    const watchRelease = vi
      .fn<(observe: (ownership: SurfaceSharingState | null) => void) => () => void>()
      .mockReturnValue(unsubscribe);
    const controller = createSurfaceViewController({ threadId, report, clear, watchRelease });
    const detach = controller.bindLifetime({});
    const claim = controller.claim(null, closed);

    if (sequence === "fail before detach") {
      reply.reject(new Error("lost claim reply"));
      await claim;
      detach?.();
      const nextThread = createSurfaceViewController({
        threadId: ThreadId.make("next"),
        report: async () => ({ status: "accepted", generation: "next-lease" }),
        clear,
      });
      await nextThread.claim(null, sideChat);
      watchRelease.mock.lastCall?.[0]({ owner: "self", generation: "late-lease" });
      await controller.stop();
      expect(clear).toHaveBeenCalledExactlyOnceWith({ threadId, generation: "late-lease" });
      expect(nextThread.getSnapshot().generation).toBe("next-lease");
    } else {
      detach?.();
      watchRelease.mock.lastCall?.[0]({ owner: "other", generation: "replacement" });
      reply.reject(new Error("lost claim reply"));
      await claim;
      expect(clear).not.toHaveBeenCalled();
    }
    expect(watchRelease).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(controller.getSnapshot()).toMatchObject({ pending: false, stopping: false });
  },
);

it("releases only the detached generation after a failed clear", async () => {
  const { controller, clear } = setup();
  const otherThread = ThreadId.make("other");
  const other = createSurfaceViewController({
    threadId: otherThread,
    report: async () => ({ status: "accepted", generation: "other-lease" }),
    clear,
  });
  await controller.claim(null, {
    state: "open",
    active: { kind: "terminal", terminalId: "a", outputShared: true },
  });
  clear.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ cleared: false });
  controller.bindLifetime({})?.();
  await other.claim(null, closed);

  await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(2));
  await whenIdle(controller);
  const original = { threadId, generation: "lease" };
  expect(clear.mock.calls).toEqual([[original], [original]]);
  expect(controller.getSnapshot().generation).toBeNull();
  expect(other.getSnapshot().generation).toBe("other-lease");
});

it.each([null, { owner: "self", generation: "replacement" }] as const)(
  "cancels a detached release when ownership changes to %j",
  async (next) => {
    vi.useFakeTimers();
    try {
      const unsubscribe = vi.fn();
      let observe: ((state: SurfaceSharingState | null) => void) | undefined;
      const failure = Promise.withResolvers<never>();
      const clear = vi.fn().mockReturnValue(failure.promise);
      const controller = createSurfaceViewController({
        threadId,
        report: async () => accepted,
        clear,
        watchRelease: (listener) => {
          observe = listener;
          return unsubscribe;
        },
      });
      controller.observe({ owner: "self", generation: "lease" });
      await controller.claim(null, closed);
      controller.bindLifetime({})?.();
      failure.reject(new Error("offline"));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);

      observe?.(next);
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(controller.getSnapshot()).toMatchObject({ generation: null, pending: false });
      expect(clear).toHaveBeenCalledExactlyOnceWith({ threadId, generation: "lease" });
    } finally {
      vi.useRealTimers();
    }
  },
);

it("never reclaims on reconnect or adopts an ownership event", async () => {
  const { controller, report } = setup();
  await controller.claim(null, closed);
  controller.observe(null);
  controller.observe({ owner: "none", generation: null });
  controller.observe({ owner: "self", generation: "unrequested" });
  controller.update(empty);
  expect(controller.getSnapshot().generation).toBeNull();
  expect(report).toHaveBeenCalledTimes(1);
});

it("publishes a newly active pane before requesting output access to it", async () => {
  const { controller, report } = setup();
  await controller.claim(null, closed);
  const output: SurfaceView = {
    state: "open",
    active: { kind: "terminal", terminalId: "pane", outputShared: true },
  };
  controller.update(output);
  await whenIdle(controller);
  expect(report.mock.calls.map(([input]) => input.view)).toEqual([
    closed,
    { state: "open", active: { kind: "terminal", terminalId: "pane", outputShared: false } },
    output,
  ]);
});
