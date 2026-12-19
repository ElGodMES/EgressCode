import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import { threadKey } from "@egresscode/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@egresscode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@egresscode/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { APP_DISPLAY_NAME } from "../branding";
import { useComposerDraftStore } from "../composerDraftStore";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import {
  closeAllThreadPopouts,
  getThreadPopoutsSnapshot,
  openThreadPopout,
} from "../lib/threadPopout";
import { ThreadPopoutHost } from "./ThreadPopouts";
import { ThreadRouteView } from "./ThreadRouteView";
import { toastManager } from "./ui/toast";

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  hiddenKeys: new Set<string>(),
  missingKeys: new Set<string>(),
  deletedKeys: new Set<string>(),
  mountedChatViews: [] as string[],
  version: 0,
  listeners: new Set<() => void>(),
  notify() {
    this.version += 1;
    for (const listener of this.listeners) listener();
  },
}));

vi.mock("@tanstack/react-router", async (original) => {
  const actual = await original<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => state.navigate,
    Navigate: ({ to }: { readonly to: string }) => {
      state.navigate({ to, replace: true });
      return null;
    },
  };
});

vi.mock("@effect/atom-react", async (original) => {
  const actual = await original<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: () => state.hiddenKeys,
  };
});

vi.mock("../state/entities", () => ({
  useAnyEnvironmentHiding: () => state.hiddenKeys.size > 0,
  useEnvironmentThreadRefs: () => [
    scopeThreadRef(EnvironmentId.make("env-a"), ThreadId.make("thread-1")),
  ],
  useQuietThreadShell: (
    ref: { readonly environmentId: string; readonly threadId: string } | null,
  ) => {
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => {
          state.listeners.delete(listener);
        };
      },
      () => state.version,
    );
    if (!ref) return null;
    const key = `${ref.environmentId}:${ref.threadId}`;
    if (state.missingKeys.has(key)) return null;
    return {
      environmentId: ref.environmentId,
      id: ref.threadId,
      projectId: "proj-1",
      title: `Private title ${ref.threadId}`,
      deletedAt: state.deletedKeys.has(key) ? "2026-12-19T00:00:00.000Z" : null,
      runtime: { state: "running" },
    };
  },
}));

vi.mock("../state/shell", () => ({
  useEnvironmentShellStatus: () => "live" as const,
}));

vi.mock("../state/threads", () => ({
  environmentThreadShells: { hiddenThreadKeysAtom: {} },
  threadFamilies: { mount: () => () => {} },
  useEnvironmentThread: (environmentId: string | null, threadId: string | null) => {
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => {
          state.listeners.delete(listener);
        };
      },
      () => state.version,
    );
    return {
      data: { _tag: "None" },
      status:
        environmentId !== null &&
        threadId !== null &&
        state.missingKeys.has(`${environmentId}:${threadId}`)
          ? "deleted"
          : "idle",
      result: AsyncResult.initial(),
    };
  },
}));

vi.mock("./ChatView", async () => {
  const React = await import("react");
  const { BackgroundThreadContext } = await import("./chat/backgroundThread");
  const { useComposerHandleContext } = await import("../composerHandleContext");
  const { useComposerDraftStore: useDrafts } = await import("../composerDraftStore");
  return {
    default: function MockChatView(props: {
      readonly environmentId: string;
      readonly threadId: string;
    }) {
      const background = React.use(BackgroundThreadContext);
      const handleCtx = useComposerHandleContext();
      const key = `${props.environmentId}:${props.threadId}`;
      const draft = useDrafts((store) => store.draftsByThreadKey[key]?.prompt ?? "");
      React.useEffect(() => {
        state.mountedChatViews.push(key);
        return () => {
          state.mountedChatViews = state.mountedChatViews.filter((item) => item !== key);
        };
      }, [key]);
      return (
        <div
          data-testid={`mock-chat-${key}`}
          data-background={String(background)}
          data-has-handle-context={String(handleCtx !== null)}
        >
          <p>Contact alice@example.com with sk-1234567890abcdef</p>
          <textarea
            data-testid={`composer-${key}`}
            defaultValue={draft}
            aria-label={`Composer ${key}`}
          />
        </div>
      );
    },
  };
});

async function flushMacrotask(): Promise<void> {
  await new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve();
    channel.port2.postMessage(null);
  });
}

async function settleEffects(): Promise<void> {
  await Promise.resolve();
  await flushMacrotask();
  await flushMacrotask();
}

function setup() {
  state.navigate.mockReset();
  state.hiddenKeys = new Set<string>();
  state.missingKeys.clear();
  state.deletedKeys.clear();
  state.mountedChatViews = [];
  state.version = 0;
  state.listeners.clear();
  closeAllThreadPopouts();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, broadcastMode: true });
}

it("opens a same-origin popout with theme, lang, broadcast masking, and generic title without competing composers", async () => {
  setup();
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const refA1 = scopeThreadRef(envA, ThreadId.make("thread-1"));
  const refB1 = scopeThreadRef(envB, ThreadId.make("thread-1"));
  const refA2 = scopeThreadRef(envA, ThreadId.make("thread-2"));

  document.documentElement.classList.add("dark");
  document.documentElement.dataset.themeId = "custom-theme";
  document.documentElement.lang = "fr";
  document.documentElement.style.setProperty("--app-theme-accent", "rgb(10, 20, 30)");
  const themeStyle = document.head.appendChild(document.createElement("style"));
  themeStyle.textContent = ".popout-sync-marker { color: rgb(1, 2, 3); }";

  let seq = 0;
  const openedWindows: Window[] = [];
  const originalPrepare = (
    window as Window & { desktopBridge?: { prepareThreadPopout?: () => string | null } }
  ).desktopBridge;
  const prepareThreadPopout = vi.fn(() => `ec-thread-popout-${String(++seq).padStart(32, "0")}`);
  const originalOpen = window.open.bind(window);
  const openSpy = vi.spyOn(window, "open").mockImplementation((url, target, features) => {
    const popup = originalOpen(url, target, features);
    if (popup) openedWindows.push(popup);
    return popup;
  });
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: { prepareThreadPopout },
  });

  const draftPrompt = "Keep this unsent draft";
  useComposerDraftStore.getState().setPrompt(refA1, draftPrompt);

  try {
    await using screen = await render(
      <>
        <ThreadRouteView target={{ kind: "server", threadRef: refA1 }} />
        <ThreadPopoutHost />
        <button data-testid="open-a1" onClick={() => openThreadPopout(refA1)}>
          Open A1
        </button>
        <button data-testid="open-b1" onClick={() => openThreadPopout(refB1)}>
          Open B1
        </button>
        <button data-testid="open-a2" onClick={() => openThreadPopout(refA2)}>
          Open A2
        </button>
      </>,
      { router: false },
    );

    await expect.element(screen.getByTestId("mock-chat-env-a:thread-1")).toBeVisible();
    await userEvent.click(screen.getByTestId("open-a1"));

    await expect.element(screen.getByTestId("thread-popped-out-placeholder")).toBeVisible();
    expect(openedWindows).toHaveLength(1);
    const popup = openedWindows[0]!;
    expect(popup.document.title).toBe(APP_DISPLAY_NAME);
    expect(popup.document.title).not.toContain("Private title");
    expect(popup.document.documentElement.classList.contains("dark")).toBe(true);
    expect(popup.document.documentElement.dataset.themeId).toBe("custom-theme");
    expect(popup.document.documentElement.lang).toBe("fr");
    expect(popup.document.documentElement.style.getPropertyValue("--app-theme-accent")).toBe(
      "rgb(10, 20, 30)",
    );
    expect(
      Array.from(popup.document.head.querySelectorAll("style[data-ec-popout-synced-style]")).some(
        (style) => style.textContent?.includes("popout-sync-marker"),
      ),
    ).toBe(true);

    await expect
      .poll(() => popup.document.querySelector('[data-testid="mock-chat-env-a:thread-1"]'))
      .toBeTruthy();
    const popoutChat = popup.document.querySelector<HTMLElement>(
      '[data-testid="mock-chat-env-a:thread-1"]',
    )!;
    expect(popoutChat.dataset.background).toBe("true");
    expect(popoutChat.dataset.hasHandleContext).toBe("false");
    expect(state.mountedChatViews).toEqual(["env-a:thread-1"]);

    // Verify broadcast masking attached to the popup document.
    await expect
      .poll(
        () =>
          (popup as Window & { CSS?: typeof CSS }).CSS?.highlights?.get("broadcast")?.size ??
          popup.document.querySelectorAll("[data-broadcast-mask]").length,
      )
      .toBeGreaterThan(0);

    // Focus isolation inside the popup composer.
    const popoutComposer = popup.document.querySelector<HTMLTextAreaElement>(
      '[data-testid="composer-env-a:thread-1"]',
    )!;
    expect(popoutComposer.value).toBe(draftPrompt);
    popoutComposer.focus();
    expect(popup.document.activeElement).toBe(popoutComposer);
    expect(document.activeElement).not.toBe(popoutComposer);

    // Live theme/lang updates propagate to open popouts.
    document.documentElement.classList.remove("dark");
    document.documentElement.lang = "de";
    await expect.poll(() => popup.document.documentElement.classList.contains("dark")).toBe(false);
    await expect.poll(() => popup.document.documentElement.lang).toBe("de");

    // Reopen deduplicates and focuses instead of opening another window.
    const focusSpy = vi.spyOn(popup, "focus");
    await userEvent.click(screen.getByTestId("open-a1"));
    expect(prepareThreadPopout).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // Different environment and different thread coexist independently.
    await userEvent.click(screen.getByTestId("open-b1"));
    await userEvent.click(screen.getByTestId("open-a2"));
    expect(getThreadPopoutsSnapshot()).toHaveLength(3);

    // Return-to-main button restores main's ChatView and keeps drafts intact.
    await userEvent.click(screen.getByTestId("thread-popped-out-return"));
    await expect.element(screen.getByTestId("mock-chat-env-a:thread-1")).toBeVisible();
    await expect.element(screen.getByTestId("composer-env-a:thread-1")).toHaveValue(draftPrompt);
    expect(getThreadPopoutsSnapshot()).toHaveLength(2);
    expect(state.navigate).not.toHaveBeenCalled();

    // Missing/hidden/deleted targets never redirect main while popped out.
    await userEvent.click(screen.getByTestId("open-a1"));
    await expect.element(screen.getByTestId("thread-popped-out-placeholder")).toBeVisible();
    state.missingKeys.add("env-a:thread-1");
    state.notify();
    await screen.rerender(
      <>
        <ThreadRouteView target={{ kind: "server", threadRef: refA1 }} />
        <ThreadPopoutHost />
        <button data-testid="open-a1" onClick={() => openThreadPopout(refA1)}>
          Open A1
        </button>
      </>,
    );
    expect(state.navigate).not.toHaveBeenCalled();
    const reopenedPopup = getThreadPopoutsSnapshot().find(
      (entry) => entry.key === "env-a:thread-1",
    )?.window;
    await expect
      .poll(() =>
        reopenedPopup?.document.querySelector('[data-testid="thread-popout-unavailable"]'),
      )
      .toBeTruthy();
    const staleMainReturnButton = document.querySelector<HTMLButtonElement>(
      '[data-testid="thread-popped-out-return"]',
    )!;
    expect(staleMainReturnButton).toBeTruthy();
    expect(staleMainReturnButton.disabled).toBe(true);
    staleMainReturnButton.click();
    await settleEffects();
    expect(state.navigate).not.toHaveBeenCalled();
    expect(getThreadPopoutsSnapshot().some((entry) => entry.key === "env-a:thread-1")).toBe(true);

    reopenedPopup?.document
      .querySelector<HTMLButtonElement>('[data-testid="thread-popout-return"]')
      ?.click();
    await settleEffects();
    expect(state.navigate).not.toHaveBeenCalled();
    expect(getThreadPopoutsSnapshot().some((entry) => entry.key === "env-a:thread-1")).toBe(true);
  } finally {
    closeAllThreadPopouts();
    openSpy.mockRestore();
    themeStyle.remove();
    document.documentElement.classList.remove("dark");
    delete document.documentElement.dataset.themeId;
    document.documentElement.lang = "";
    document.documentElement.style.removeProperty("--app-theme-accent");
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: originalPrepare,
    });
  }
});

it.each(["missing", "hidden", "deleted"] as const)(
  "keeps a %s popout open without redirecting main when return is clicked, while allowing explicit close",
  async (staleKind) => {
    setup();
    const ref = scopeThreadRef(EnvironmentId.make("env-a"), ThreadId.make("thread-1"));
    const key = "env-a:thread-1";
    const originalBridge = (window as Window & { desktopBridge?: unknown }).desktopBridge;
    const openedWindows: Window[] = [];
    const originalOpen = window.open.bind(window);
    const openSpy = vi.spyOn(window, "open").mockImplementation((url, target, features) => {
      const popup = originalOpen(url, target, features);
      if (popup) openedWindows.push(popup);
      return popup;
    });
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { prepareThreadPopout: () => `ec-thread-popout-stale-${staleKind}` },
    });

    try {
      await using screen = await render(
        <>
          <ThreadRouteView target={{ kind: "server", threadRef: ref }} />
          <ThreadPopoutHost />
          <button data-testid="open-stale" onClick={() => openThreadPopout(ref)}>
            Open
          </button>
        </>,
        { router: false },
      );

      await userEvent.click(screen.getByTestId("open-stale"));
      await expect.element(screen.getByTestId("thread-popped-out-placeholder")).toBeVisible();
      const popup = openedWindows[0]!;
      await expect
        .poll(() => popup.document.querySelector('[data-testid="mock-chat-env-a:thread-1"]'))
        .toBeTruthy();

      if (staleKind === "missing") state.missingKeys.add(key);
      if (staleKind === "hidden") state.hiddenKeys = new Set([...state.hiddenKeys, threadKey(ref)]);
      if (staleKind === "deleted") state.deletedKeys.add(key);
      state.notify();

      await expect
        .poll(() => popup.document.querySelector('[data-testid="thread-popout-unavailable"]'))
        .toBeTruthy();
      const mainReturnButton = document.querySelector<HTMLButtonElement>(
        '[data-testid="thread-popped-out-return"]',
      )!;
      expect(mainReturnButton).toBeTruthy();
      expect(mainReturnButton.disabled).toBe(true);
      mainReturnButton.click();
      await settleEffects();

      expect(state.navigate).not.toHaveBeenCalled();
      expect(getThreadPopoutsSnapshot().some((entry) => entry.key === key)).toBe(true);

      const returnButton = popup.document.querySelector<HTMLButtonElement>(
        '[data-testid="thread-popout-return"]',
      )!;
      expect(returnButton.disabled).toBe(true);
      returnButton.click();
      await settleEffects();

      expect(state.navigate).not.toHaveBeenCalled();
      expect(getThreadPopoutsSnapshot().some((entry) => entry.key === key)).toBe(true);
      expect(
        popup.document.querySelector('[data-testid="thread-popout-unavailable"]'),
      ).toBeTruthy();

      popup.document
        .querySelector<HTMLButtonElement>('[data-testid="thread-popout-close"]')
        ?.click();
      await settleEffects();
      expect(getThreadPopoutsSnapshot().some((entry) => entry.key === key)).toBe(false);
    } finally {
      closeAllThreadPopouts();
      openSpy.mockRestore();
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        value: originalBridge,
      });
    }
  },
);

it("returns a valid popout to main and allows closing without navigating", async () => {
  setup();
  const ref = scopeThreadRef(EnvironmentId.make("env-a"), ThreadId.make("thread-1"));
  const originalBridge = (window as Window & { desktopBridge?: unknown }).desktopBridge;
  const openedWindows: Window[] = [];
  const originalOpen = window.open.bind(window);
  const openSpy = vi.spyOn(window, "open").mockImplementation((url, target, features) => {
    const popup = originalOpen(url, target, features);
    if (popup) openedWindows.push(popup);
    return popup;
  });
  let seq = 0;
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: { prepareThreadPopout: () => `ec-thread-popout-valid-${String(++seq)}` },
  });

  try {
    await using screen = await render(
      <>
        <ThreadRouteView target={{ kind: "server", threadRef: ref }} />
        <ThreadPopoutHost />
        <button data-testid="open-valid" onClick={() => openThreadPopout(ref)}>
          Open
        </button>
      </>,
      { router: false },
    );

    await userEvent.click(screen.getByTestId("open-valid"));
    const firstPopup = openedWindows[0]!;
    await expect
      .poll(() => firstPopup.document.querySelector('[data-testid="thread-popout-return"]'))
      .toBeTruthy();
    const returnButton = firstPopup.document.querySelector<HTMLButtonElement>(
      '[data-testid="thread-popout-return"]',
    )!;
    expect(returnButton.disabled).toBe(false);
    returnButton.click();
    await settleEffects();
    expect(getThreadPopoutsSnapshot()).toHaveLength(0);
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-a", threadId: "thread-1" },
    });

    state.navigate.mockReset();
    await userEvent.click(screen.getByTestId("open-valid"));
    const secondPopup = openedWindows[1]!;
    await expect
      .poll(() => secondPopup.document.querySelector('[data-testid="thread-popout-close"]'))
      .toBeTruthy();
    secondPopup.document
      .querySelector<HTMLButtonElement>('[data-testid="thread-popout-close"]')
      ?.click();
    await settleEffects();
    expect(getThreadPopoutsSnapshot()).toHaveLength(0);
    expect(state.navigate).not.toHaveBeenCalled();
  } finally {
    closeAllThreadPopouts();
    openSpy.mockRestore();
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: originalBridge,
    });
  }
});

it("reports denied popout opens without leaking identifiers", async () => {
  setup();
  const ref = scopeThreadRef(EnvironmentId.make("env-secret"), ThreadId.make("thread-secret"));
  const addToast = vi.spyOn(toastManager, "add");
  const originalBridge = (window as Window & { desktopBridge?: unknown }).desktopBridge;
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: { prepareThreadPopout: () => null },
  });

  try {
    const { openThreadPopoutOrToast } = await import("./ThreadPopouts");
    openThreadPopoutOrToast(ref);
    expect(addToast).toHaveBeenCalledTimes(1);
    const payload = JSON.stringify(addToast.mock.calls[0]?.[0]);
    expect(payload).not.toContain("env-secret");
    expect(payload).not.toContain("thread-secret");
    expect(getThreadPopoutsSnapshot()).toHaveLength(0);
  } finally {
    addToast.mockRestore();
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: originalBridge,
    });
  }
});
