import { assert, describe, it } from "@effect/vitest";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

import {
  DEFAULT_THREAD_POPOUT_SIZE,
  MAX_PENDING_THREAD_POPOUTS,
  MIN_THREAD_POPOUT_SIZE,
  THREAD_POPOUT_AUTHORIZATION_TTL_MS,
  THREAD_POPOUT_FRAME_NAME_PREFIX,
  buildThreadPopoutWindowOptions,
  createThreadPopoutController,
  isValidThreadPopoutFrameName,
  parseThreadPopoutFeatures,
  resolveThreadPopoutBounds,
} from "./ThreadPopout.ts";

function makeFakePopupWindow(options?: { readonly minimized?: boolean }) {
  const windowListeners = new Map<string, Array<(...args: readonly unknown[]) => void>>();
  const webContentsListeners = new Map<string, Array<(...args: readonly unknown[]) => void>>();
  let openHandler: ((details: { url: string }) => Electron.WindowOpenHandlerResponse) | undefined;
  let destroyed = false;
  let minimized = options?.minimized ?? false;
  const calls: string[] = [];

  const addListener = (
    map: Map<string, Array<(...args: readonly unknown[]) => void>>,
    event: string,
    listener: (...args: readonly unknown[]) => void,
  ) => {
    const list = map.get(event) ?? [];
    list.push(listener);
    map.set(event, list);
  };
  const emit = (
    map: Map<string, Array<(...args: readonly unknown[]) => void>>,
    event: string,
    ...args: readonly unknown[]
  ) => {
    for (const listener of (map.get(event) ?? []).slice()) {
      listener(...args);
    }
  };

  const window = {
    isDestroyed: vi.fn(() => destroyed),
    isMinimized: vi.fn(() => minimized),
    restore: vi.fn(() => {
      calls.push("restore");
      minimized = false;
    }),
    show: vi.fn(() => {
      calls.push("show");
    }),
    focus: vi.fn(() => {
      calls.push("focus");
    }),
    destroy: vi.fn(() => {
      destroyed = true;
      emit(windowListeners, "closed");
    }),
    setTitle: vi.fn(),
    on: vi.fn((event: string, listener: (...args: readonly unknown[]) => void) => {
      addListener(windowListeners, event, listener);
    }),
    once: vi.fn((event: string, listener: (...args: readonly unknown[]) => void) => {
      const wrapped = (...args: readonly unknown[]) => {
        const list = windowListeners.get(event);
        if (list) {
          const index = list.indexOf(wrapped);
          if (index >= 0) list.splice(index, 1);
        }
        listener(...args);
      };
      addListener(windowListeners, event, wrapped);
    }),
    webContents: {
      setWindowOpenHandler: vi.fn(
        (handler: (details: { url: string }) => Electron.WindowOpenHandlerResponse) => {
          openHandler = handler;
        },
      ),
      on: vi.fn((event: string, listener: (...args: readonly unknown[]) => void) => {
        addListener(webContentsListeners, event, listener);
      }),
    },
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    destroy: window.destroy,
    isMinimized: window.isMinimized,
    restore: window.restore,
    show: window.show,
    focus: window.focus,
    setTitle: window.setTitle,
    calls,
    setMinimized: (value: boolean) => {
      minimized = value;
    },
    emitWindow: (event: string, ...args: readonly unknown[]) =>
      emit(windowListeners, event, ...args),
    emitWebContents: (event: string, ...args: readonly unknown[]) =>
      emit(webContentsListeners, event, ...args),
    openWindow: (url: string) => openHandler?.({ url }),
  };
}

function makeHarness(overrides: Partial<Parameters<typeof createThreadPopoutController>[0]> = {}) {
  let time = 1_000;
  let allowed = true;
  let dark = false;
  const markAuxiliary = vi.fn();
  const openExternal = vi.fn();
  let counter = 0;

  const controller = createThreadPopoutController({
    displayName: "Egress Code",
    now: () => time,
    generateFrameName: () =>
      `${THREAD_POPOUT_FRAME_NAME_PREFIX}${(++counter).toString(16).padStart(32, "0")}`,
    isAllowed: () => allowed,
    getDisplays: () => [{ x: 0, y: 0, width: 1920, height: 1040 }],
    getOwnerBounds: () => ({ x: 100, y: 80, width: 1200, height: 800 }),
    getShouldUseDarkColors: () => dark,
    markAuxiliary,
    openExternal,
    ...overrides,
  });

  return {
    controller,
    markAuxiliary,
    openExternal,
    advance: (ms: number) => {
      time += ms;
    },
    setAllowed: (value: boolean) => {
      allowed = value;
    },
    setDark: (value: boolean) => {
      dark = value;
    },
  };
}

describe("ThreadPopout", () => {
  it("validates only opaque generated frame names", () => {
    const valid = `${THREAD_POPOUT_FRAME_NAME_PREFIX}${"a0".repeat(16)}`;
    assert.isTrue(isValidThreadPopoutFrameName(valid));
    for (const candidate of [
      "",
      "_blank",
      "thread-1",
      `${THREAD_POPOUT_FRAME_NAME_PREFIX}${"a".repeat(31)}`,
      `${THREAD_POPOUT_FRAME_NAME_PREFIX}${"A".repeat(32)}`,
      `${THREAD_POPOUT_FRAME_NAME_PREFIX}${"g".repeat(32)}`,
      `${valid}-extra`,
    ]) {
      assert.isFalse(isValidThreadPopoutFrameName(candidate), candidate);
    }
  });

  it("parses numeric window features strictly", () => {
    assert.deepEqual(
      parseThreadPopoutFeatures("popup, width=1024,height=768,left=40,top=60,noopener"),
      { width: 1024, height: 768, x: 40, y: 60 },
    );
    assert.deepEqual(parseThreadPopoutFeatures("width=900px,height=NaN,x=12.6,y=bad"), { x: 13 });
  });

  it("clamps popout bounds safely into the target display work area", () => {
    const displays = [
      { x: 0, y: 24, width: 1920, height: 1056 },
      { x: 1920, y: 0, width: 1280, height: 720 },
    ];

    assert.deepEqual(
      resolveThreadPopoutBounds({
        features: "popup,width=900,height=700",
        displays,
        ownerBounds: { x: 100, y: 100, width: 1200, height: 800 },
      }),
      { x: 250, y: 150, width: 900, height: 700 },
    );

    assert.deepEqual(
      resolveThreadPopoutBounds({
        features: "popup,width=3000,height=2000,left=3100,top=-50",
        displays,
      }),
      { x: 1920, y: 0, width: 1280, height: 720 },
    );

    assert.deepEqual(
      resolveThreadPopoutBounds({
        features: "popup,width=200,height=100",
        displays: [{ x: 0, y: 0, width: 400, height: 300 }],
      }),
      { x: 0, y: 0, width: 400, height: 300 },
    );

    assert.deepEqual(
      resolveThreadPopoutBounds({
        features: "popup",
        displays: [],
      }),
      { width: DEFAULT_THREAD_POPOUT_SIZE.width, height: DEFAULT_THREAD_POPOUT_SIZE.height },
    );
  });

  it("builds hardened independent window options without preload or parent coupling", () => {
    const options = buildThreadPopoutWindowOptions({
      bounds: { x: 120, y: 80, width: 960, height: 720 },
      backgroundColor: "#000000",
      title: "Egress Code",
    });

    assert.equal(options.parent, undefined);
    assert.equal(options.modal, false);
    assert.equal(options.frame, true);
    assert.equal(options.show, true);
    assert.equal(options.minimizable, true);
    assert.equal(options.maximizable, true);
    assert.equal(options.closable, true);
    assert.equal(options.focusable, true);
    assert.equal(options.minWidth, MIN_THREAD_POPOUT_SIZE.width);
    assert.equal(options.minHeight, MIN_THREAD_POPOUT_SIZE.height);
    assert.equal(options.backgroundColor, "#000000");
    assert.equal(options.webPreferences?.preload, undefined);
    assert.equal(options.webPreferences?.contextIsolation, true);
    assert.equal(options.webPreferences?.nodeIntegration, false);
    assert.equal(options.webPreferences?.nodeIntegrationInSubFrames, false);
    assert.equal(options.webPreferences?.nodeIntegrationInWorker, false);
    assert.equal(options.webPreferences?.sandbox, true);
    assert.equal(options.webPreferences?.webviewTag, false);
    assert.equal(options.webPreferences?.backgroundThrottling, true);
  });

  it("authorizes a single blank popup and rejects reuse, expiry, bad targets and cap overflow", () => {
    const harness = makeHarness();
    const frameName = harness.controller.prepare();
    assert.isString(frameName);
    harness.setDark(true);

    const allowed = harness.controller.handleWindowOpen({
      url: "about:blank",
      frameName: frameName!,
      features: "popup,width=900,height=680",
      disposition: "new-window",
    });
    assert.isNotNull(allowed);
    assert.equal(allowed?.action, "allow");
    if (allowed?.action === "allow") {
      assert.equal(allowed.overrideBrowserWindowOptions?.backgroundColor, "#000000");
      assert.equal(allowed.overrideBrowserWindowOptions?.webPreferences?.preload, undefined);
    }

    assert.isNull(
      harness.controller.handleWindowOpen({
        url: "about:blank",
        frameName: frameName!,
        features: "popup,width=900,height=680",
        disposition: "new-window",
      }),
    );

    const expired = harness.controller.prepare()!;
    harness.advance(THREAD_POPOUT_AUTHORIZATION_TTL_MS);
    assert.isNull(
      harness.controller.handleWindowOpen({
        url: "about:blank",
        frameName: expired,
        features: "popup",
        disposition: "new-window",
      }),
    );

    const wrongUrl = harness.controller.prepare()!;
    assert.deepEqual(
      harness.controller.handleWindowOpen({
        url: "https://example.com/",
        frameName: wrongUrl,
        features: "popup",
        disposition: "new-window",
      }),
      { action: "deny" },
    );
    assert.isNull(
      harness.controller.handleWindowOpen({
        url: "about:blank",
        frameName: wrongUrl,
        features: "popup",
        disposition: "new-window",
      }),
    );

    const wrongDisposition = harness.controller.prepare()!;
    assert.deepEqual(
      harness.controller.handleWindowOpen({
        url: "about:blank",
        frameName: wrongDisposition,
        features: "popup",
        disposition: "foreground-tab",
      }),
      { action: "deny" },
    );

    const prepared: string[] = [];
    for (let index = 0; index < MAX_PENDING_THREAD_POPOUTS + 1; index++) {
      prepared.push(harness.controller.prepare()!);
    }
    assert.isNull(
      harness.controller.handleWindowOpen({
        url: "about:blank",
        frameName: prepared[0]!,
        features: "popup",
        disposition: "new-window",
      }),
    );
    assert.equal(
      harness.controller.handleWindowOpen({
        url: "about:blank",
        frameName: prepared.at(-1)!,
        features: "popup",
        disposition: "new-window",
      })?.action,
      "allow",
    );

    harness.setAllowed(false);
    assert.isNull(harness.controller.prepare());
  });

  it("hardens attached children, preserves external links, and cleans up orphans", () => {
    const harness = makeHarness();
    const frameOne = harness.controller.prepare()!;
    const frameTwo = harness.controller.prepare()!;
    assert.equal(
      harness.controller.handleWindowOpen({
        url: "about:blank",
        frameName: frameOne,
        features: "popup",
      })?.action,
      "allow",
    );
    assert.equal(
      harness.controller.handleWindowOpen({
        url: "about:blank",
        frameName: frameTwo,
        features: "popup",
      })?.action,
      "allow",
    );

    const popupOne = makeFakePopupWindow();
    const popupTwo = makeFakePopupWindow();
    const roguePopup = makeFakePopupWindow();

    assert.isFalse(
      harness.controller.attachChildWindow(roguePopup.window, {
        url: "about:blank",
        frameName: "unprepared",
      }),
    );
    assert.equal(roguePopup.destroy.mock.calls.length, 0);
    assert.isTrue(
      harness.controller.attachChildWindow(popupOne.window, {
        url: "about:blank",
        frameName: frameOne,
      }),
    );
    assert.isTrue(
      harness.controller.attachChildWindow(popupTwo.window, {
        url: "about:blank",
        frameName: frameTwo,
      }),
    );
    assert.deepEqual(harness.markAuxiliary.mock.calls, [[popupOne.window], [popupTwo.window]]);
    assert.equal(harness.controller.openCount(), 2);

    assert.deepEqual(popupOne.openWindow("https://example.com/docs"), { action: "deny" });
    assert.deepEqual(harness.openExternal.mock.calls, [["https://example.com/docs"]]);

    let prevented = false;
    popupOne.emitWebContents(
      "will-navigate",
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      "https://example.com/next",
    );
    assert.isTrue(prevented);

    prevented = false;
    popupOne.emitWebContents(
      "will-redirect",
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      "eccode://app/",
    );
    assert.isTrue(prevented);

    prevented = false;
    popupOne.emitWebContents("will-attach-webview", {
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.isTrue(prevented);

    prevented = false;
    popupOne.emitWindow(
      "page-title-updated",
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      "   ",
    );
    assert.isTrue(prevented);
    assert.deepEqual(popupOne.setTitle.mock.calls, [["Egress Code"]]);

    popupOne.emitWindow("closed");
    assert.equal(harness.controller.openCount(), 1);

    harness.controller.closeAll();
    assert.equal(harness.controller.openCount(), 0);
    assert.equal(popupTwo.destroy.mock.calls.length, 1);
  });

  it("destroys a newly created popout when disallowed before attachment", () => {
    const harness = makeHarness();
    const frameName = harness.controller.prepare()!;
    assert.equal(
      harness.controller.handleWindowOpen({
        url: "about:blank",
        frameName,
        features: "popup",
      })?.action,
      "allow",
    );
    harness.setAllowed(false);

    const popup = makeFakePopupWindow();
    assert.isFalse(
      harness.controller.attachChildWindow(popup.window, {
        url: "about:blank",
        frameName,
      }),
    );
    assert.equal(popup.destroy.mock.calls.length, 1);
    assert.equal(harness.markAuxiliary.mock.calls.length, 0);
    assert.equal(harness.controller.openCount(), 0);
  });

  it("destroys a popout whose authorization expired before attachment", () => {
    const harness = makeHarness();
    const frameName = harness.controller.prepare()!;
    assert.equal(
      harness.controller.handleWindowOpen({
        url: "about:blank",
        frameName,
        features: "popup",
      })?.action,
      "allow",
    );
    harness.advance(6_000);

    const popup = makeFakePopupWindow();
    assert.isFalse(
      harness.controller.attachChildWindow(popup.window, {
        url: "about:blank",
        frameName,
      }),
    );
    assert.equal(popup.destroy.mock.calls.length, 1);
    assert.equal(harness.markAuxiliary.mock.calls.length, 0);
    assert.equal(harness.controller.openCount(), 0);
    harness.controller.closeAll();
    assert.isTrue(popup.window.isDestroyed());
  });

  it("restores, shows, and focuses only live registered popouts and clears mappings on close", () => {
    const harness = makeHarness();
    const otherHarness = makeHarness({
      generateFrameName: () => `${THREAD_POPOUT_FRAME_NAME_PREFIX}${"f".repeat(32)}`,
    });
    const frameOne = harness.controller.prepare()!;
    const frameTwo = harness.controller.prepare()!;
    const otherFrame = otherHarness.controller.prepare()!;
    for (const [controller, frameName] of [
      [harness.controller, frameOne],
      [harness.controller, frameTwo],
      [otherHarness.controller, otherFrame],
    ] as const) {
      assert.equal(
        controller.handleWindowOpen({
          url: "about:blank",
          frameName,
          features: "popup",
        })?.action,
        "allow",
      );
    }

    const popupOne = makeFakePopupWindow({ minimized: true });
    const popupTwo = makeFakePopupWindow();
    const otherPopup = makeFakePopupWindow({ minimized: true });
    assert.isTrue(
      harness.controller.attachChildWindow(popupOne.window, {
        url: "about:blank",
        frameName: frameOne,
      }),
    );
    assert.isTrue(
      harness.controller.attachChildWindow(popupTwo.window, {
        url: "about:blank",
        frameName: frameTwo,
      }),
    );
    assert.isTrue(
      otherHarness.controller.attachChildWindow(otherPopup.window, {
        url: "about:blank",
        frameName: otherFrame,
      }),
    );

    assert.isFalse(harness.controller.reveal("unprepared"));
    assert.isFalse(harness.controller.reveal(otherFrame));
    assert.equal(otherPopup.restore.mock.calls.length, 0);

    assert.isTrue(harness.controller.reveal(frameOne));
    assert.deepEqual(popupOne.calls, ["restore", "show", "focus"]);
    assert.isFalse(popupOne.window.isMinimized());

    assert.isTrue(harness.controller.reveal(frameTwo));
    assert.deepEqual(popupTwo.calls, ["show", "focus"]);

    popupTwo.focus.mockImplementationOnce(() => {
      throw new Error("focus denied");
    });
    assert.isFalse(harness.controller.reveal(frameTwo));

    popupOne.emitWindow("closed");
    assert.isFalse(harness.controller.reveal(frameOne));
    assert.isTrue(harness.controller.reveal(frameTwo));

    harness.setAllowed(false);
    assert.isFalse(harness.controller.reveal(frameTwo));
    harness.setAllowed(true);

    harness.controller.closeAll();
    assert.isFalse(harness.controller.reveal(frameTwo));
  });
});
