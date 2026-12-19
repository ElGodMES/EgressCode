import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@egresscode/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  canOpenThreadPopouts,
  closeAllThreadPopouts,
  closeThreadPopout,
  getThreadPopoutsSnapshot,
  isThreadPoppedOut,
  openThreadPopout,
  reconcileClosedThreadPopouts,
  subscribeThreadPopouts,
  THREAD_POPOUT_URL,
  THREAD_POPOUT_WINDOW_FEATURES,
} from "./threadPopout";

function createFakePopup(options?: { readonly href?: string; readonly foreignView?: boolean }) {
  const listeners = new Map<string, Set<() => void>>();
  let closed = false;
  const focus = vi.fn();
  const close = vi.fn(() => {
    closed = true;
  });
  const fakeWindow = {
    get closed() {
      return closed;
    },
    focus,
    close,
    document: {
      head: {},
      body: {
        appendChild: vi.fn(),
      },
      createElement: vi.fn(() => ({
        setAttribute: vi.fn(),
        remove: vi.fn(),
        className: "",
      })),
      location: { href: options?.href ?? THREAD_POPOUT_URL },
      get defaultView() {
        return options?.foreignView ? {} : fakeWindow;
      },
    },
    addEventListener: vi.fn((type: string, handler: () => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(handler);
      listeners.set(type, set);
    }),
    removeEventListener: vi.fn((type: string, handler: () => void) => {
      listeners.get(type)?.delete(handler);
    }),
    emit(type: string) {
      for (const handler of listeners.get(type) ?? []) handler();
    },
    markClosed() {
      closed = true;
    },
  };
  return fakeWindow as unknown as Window & {
    readonly focus: ReturnType<typeof vi.fn>;
    readonly close: ReturnType<typeof vi.fn>;
    readonly emit: (type: string) => void;
    readonly markClosed: () => void;
  };
}

function createFakeMainWindow(openImpl: Window["open"]) {
  const listeners = new Map<string, Set<() => void>>();
  return {
    open: vi.fn(openImpl),
    addEventListener: vi.fn((type: string, handler: () => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(handler);
      listeners.set(type, set);
    }),
    removeEventListener: vi.fn((type: string, handler: () => void) => {
      listeners.get(type)?.delete(handler);
    }),
    emit(type: string) {
      for (const handler of listeners.get(type) ?? []) handler();
    },
  } as unknown as Window & {
    readonly open: ReturnType<typeof vi.fn>;
    readonly emit: (type: string) => void;
  };
}

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const thread1 = ThreadId.make("secret-thread-1");
const thread2 = ThreadId.make("secret-thread-2");

describe("threadPopout", () => {
  afterEach(() => {
    closeAllThreadPopouts();
  });

  it("detects bridge capability only when prepareThreadPopout is a function", () => {
    expect(canOpenThreadPopouts(null)).toBe(false);
    expect(canOpenThreadPopouts({})).toBe(false);
    expect(canOpenThreadPopouts({ desktopBridge: {} })).toBe(false);
    expect(
      canOpenThreadPopouts({ desktopBridge: { prepareThreadPopout: () => "ec-thread-popout-a" } }),
    ).toBe(true);
  });

  it("synchronously prepares an opaque frame name and opens about:blank without identifiers", () => {
    const order: string[] = [];
    const popup = createFakePopup();
    const frameName = "ec-thread-popout-0123456789abcdef0123456789abcdef";
    const prepareThreadPopout = vi.fn(() => {
      order.push("prepare");
      return frameName;
    });
    const mainWindow = createFakeMainWindow((url, target, features) => {
      order.push(`open:${String(url)}:${String(target)}:${String(features)}`);
      return popup;
    });
    const ref = scopeThreadRef(envA, thread1);

    const result = openThreadPopout(ref, { mainWindow, bridge: { prepareThreadPopout } });

    expect(result.status).toBe("opened");
    expect(order).toEqual([
      "prepare",
      `open:${THREAD_POPOUT_URL}:${frameName}:${THREAD_POPOUT_WINDOW_FEATURES}`,
    ]);
    expect(frameName).not.toContain(envA);
    expect(frameName).not.toContain(thread1);
    expect(isThreadPoppedOut(ref)).toBe(true);
    expect(getThreadPopoutsSnapshot()).toHaveLength(1);
  });

  it("focuses an existing popout for the same scoped thread and lets different targets coexist", () => {
    let seq = 0;
    const popups: ReturnType<typeof createFakePopup>[] = [];
    const prepareThreadPopout = vi.fn(() => `ec-thread-popout-${String(++seq).padStart(32, "0")}`);
    const mainWindow = createFakeMainWindow(() => {
      const popup = createFakePopup();
      popups.push(popup);
      return popup;
    });
    const refA1 = scopeThreadRef(envA, thread1);
    const refB1 = scopeThreadRef(envB, thread1);
    const refA2 = scopeThreadRef(envA, thread2);

    expect(openThreadPopout(refA1, { mainWindow, bridge: { prepareThreadPopout } }).status).toBe(
      "opened",
    );
    expect(openThreadPopout(refA1, { mainWindow, bridge: { prepareThreadPopout } }).status).toBe(
      "focused",
    );
    expect(prepareThreadPopout).toHaveBeenCalledTimes(1);
    expect(mainWindow.open).toHaveBeenCalledTimes(1);
    expect(popups[0]?.focus).toHaveBeenCalledTimes(1);

    expect(openThreadPopout(refB1, { mainWindow, bridge: { prepareThreadPopout } }).status).toBe(
      "opened",
    );
    expect(openThreadPopout(refA2, { mainWindow, bridge: { prepareThreadPopout } }).status).toBe(
      "opened",
    );
    expect(getThreadPopoutsSnapshot()).toHaveLength(3);
  });

  it("handles unsupported bridges, denied/throwing prepares, blocked opens, and inaccessible popups", () => {
    const ref = scopeThreadRef(envA, thread1);
    const mainWindow = createFakeMainWindow(() => null);

    expect(openThreadPopout(ref, { mainWindow, bridge: null })).toEqual({ status: "unsupported" });
    expect(
      openThreadPopout(ref, { mainWindow, bridge: { prepareThreadPopout: () => null } }),
    ).toEqual({ status: "denied", reason: "unavailable" });
    expect(
      openThreadPopout(ref, {
        mainWindow,
        bridge: {
          prepareThreadPopout: () => {
            throw new Error("denied");
          },
        },
      }),
    ).toEqual({ status: "denied", reason: "unavailable" });
    expect(
      openThreadPopout(ref, {
        mainWindow,
        bridge: { prepareThreadPopout: () => "ec-thread-popout-0123456789abcdef0123456789abcdef" },
      }),
    ).toEqual({ status: "denied", reason: "popup-blocked" });

    const foreignPopup = createFakePopup({ href: "https://example.com/" });
    const foreignMain = createFakeMainWindow(() => foreignPopup);
    expect(
      openThreadPopout(ref, {
        mainWindow: foreignMain,
        bridge: { prepareThreadPopout: () => "ec-thread-popout-0123456789abcdef0123456789abcdef" },
      }),
    ).toEqual({ status: "denied", reason: "inaccessible" });
    expect(foreignPopup.close).toHaveBeenCalledTimes(1);
    expect(getThreadPopoutsSnapshot()).toHaveLength(0);
  });

  it("removes closed popouts on pagehide, main window focus reconciliation, close, and closeAll", () => {
    let seq = 0;
    const popups: ReturnType<typeof createFakePopup>[] = [];
    const prepareThreadPopout = vi.fn(() => `ec-thread-popout-${String(++seq).padStart(32, "0")}`);
    const mainWindow = createFakeMainWindow(() => {
      const popup = createFakePopup();
      popups.push(popup);
      return popup;
    });
    const listener = vi.fn();
    const unsubscribe = subscribeThreadPopouts(listener);

    const ref1 = scopeThreadRef(envA, thread1);
    const ref2 = scopeThreadRef(envA, thread2);
    openThreadPopout(ref1, { mainWindow, bridge: { prepareThreadPopout } });
    popups[0]?.emit("pagehide");
    expect(isThreadPoppedOut(ref1)).toBe(false);

    // A destroyed native window can skip pagehide; focusing main reconciles it.
    openThreadPopout(ref1, { mainWindow, bridge: { prepareThreadPopout } });
    openThreadPopout(ref2, { mainWindow, bridge: { prepareThreadPopout } });
    popups[1]?.markClosed();
    mainWindow.emit("focus");
    expect(reconcileClosedThreadPopouts()).toBe(0);
    expect(isThreadPoppedOut(ref1)).toBe(false);
    expect(isThreadPoppedOut(ref2)).toBe(true);

    expect(closeThreadPopout(ref2)).toBe(true);
    expect(popups[2]?.close).toHaveBeenCalledTimes(1);
    expect(getThreadPopoutsSnapshot()).toHaveLength(0);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });

  it("reveals an existing popout via bridge without exposing frameName or duplicating, and fails closed on refusal or throw", () => {
    const ref = scopeThreadRef(envA, thread1);
    const frameName = "ec-thread-popout-0123456789abcdef0123456789abcdef";
    const popup = createFakePopup();
    const mainWindow = createFakeMainWindow(() => popup);
    const prepareThreadPopout = vi.fn(() => frameName);
    const revealThreadPopout = vi.fn(() => true);

    expect(
      openThreadPopout(ref, {
        mainWindow,
        bridge: { prepareThreadPopout, revealThreadPopout },
      }).status,
    ).toBe("opened");
    expect(Object.keys(getThreadPopoutsSnapshot()[0]!)).not.toContain("frameName");
    expect(JSON.stringify(getThreadPopoutsSnapshot()[0]!.key)).not.toContain(frameName);

    expect(
      openThreadPopout(ref, {
        mainWindow,
        bridge: { prepareThreadPopout, revealThreadPopout },
      }),
    ).toEqual({ status: "focused", key: `${envA}:${thread1}` });
    expect(revealThreadPopout).toHaveBeenCalledWith(frameName);
    expect(prepareThreadPopout).toHaveBeenCalledTimes(1);
    expect(mainWindow.open).toHaveBeenCalledTimes(1);
    expect(popup.focus).not.toHaveBeenCalled();

    revealThreadPopout.mockReturnValueOnce(false);
    expect(
      openThreadPopout(ref, {
        mainWindow,
        bridge: { prepareThreadPopout, revealThreadPopout },
      }),
    ).toEqual({ status: "denied", reason: "unavailable" });
    expect(prepareThreadPopout).toHaveBeenCalledTimes(1);
    expect(mainWindow.open).toHaveBeenCalledTimes(1);
    expect(getThreadPopoutsSnapshot()).toHaveLength(1);

    revealThreadPopout.mockImplementationOnce(() => {
      throw new Error("reveal failed");
    });
    expect(
      openThreadPopout(ref, {
        mainWindow,
        bridge: { prepareThreadPopout, revealThreadPopout },
      }),
    ).toEqual({ status: "denied", reason: "unavailable" });
    expect(prepareThreadPopout).toHaveBeenCalledTimes(1);
    expect(mainWindow.open).toHaveBeenCalledTimes(1);
    expect(getThreadPopoutsSnapshot()).toHaveLength(1);

    popup.focus.mockImplementationOnce(() => {
      throw new Error("focus failed");
    });
    expect(
      openThreadPopout(ref, {
        mainWindow,
        bridge: { prepareThreadPopout },
      }),
    ).toEqual({ status: "denied", reason: "unavailable" });
  });
});
