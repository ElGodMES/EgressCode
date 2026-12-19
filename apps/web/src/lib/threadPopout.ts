import { scopedThreadKey } from "@egresscode/client-runtime/environment";
import type { ScopedThreadRef } from "@egresscode/contracts";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

export const THREAD_POPOUT_URL = "about:blank";
export const THREAD_POPOUT_WINDOW_FEATURES = "popup,width=960,height=720";

export interface ThreadPopoutHostBridge {
  readonly prepareThreadPopout?: (() => string | null) | undefined;
  readonly revealThreadPopout?: ((frameName: string) => boolean) | undefined;
}

export interface ThreadPopoutEntry {
  readonly key: string;
  readonly threadRef: ScopedThreadRef;
  readonly window: Window;
  readonly container: HTMLDivElement;
}

export type ThreadPopoutDenialReason = "unavailable" | "popup-blocked" | "inaccessible";

export type OpenThreadPopoutResult =
  | {
      readonly status: "opened";
      readonly key: string;
      readonly window: Window;
    }
  | {
      readonly status: "focused";
      readonly key: string;
    }
  | {
      readonly status: "unsupported";
    }
  | {
      readonly status: "denied";
      readonly reason: ThreadPopoutDenialReason;
    };

export interface OpenThreadPopoutDeps {
  readonly mainWindow?: Window;
  readonly bridge?: ThreadPopoutHostBridge | null;
}

type WindowWithPopoutBridge = Window & {
  readonly desktopBridge?: ThreadPopoutHostBridge;
};

interface StoredThreadPopout {
  readonly entry: ThreadPopoutEntry;
  readonly frameName: string;
  readonly detachListeners: () => void;
}

const popouts = new Map<string, StoredThreadPopout>();
const listeners = new Set<() => void>();
let snapshot: readonly ThreadPopoutEntry[] = [];
let detachMainFocusListener: (() => void) | null = null;
let mainFocusWindow: Window | null = null;

function notify(): void {
  snapshot = Array.from(popouts.values(), (stored) => stored.entry);
  for (const listener of listeners) {
    listener();
  }
}

function isWindowClosed(popup: Window): boolean {
  try {
    return popup.closed;
  } catch {
    return true;
  }
}

function closeWindowSafely(popup: Window): void {
  try {
    if (!popup.closed) {
      popup.close();
    }
  } catch {
    // Closing can race native window destruction during reload or shutdown.
  }
}

function verifySameOriginBlankDocument(popup: Window): boolean {
  try {
    const doc = popup.document;
    if (!doc?.head || !doc?.body) return false;
    if (doc.defaultView !== popup) return false;
    const href = doc.location?.href;
    if (typeof href === "string" && href !== "" && href !== THREAD_POPOUT_URL) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function syncMainFocusListener(mainWindow: Window | null): void {
  if (popouts.size === 0) {
    detachMainFocusListener?.();
    detachMainFocusListener = null;
    mainFocusWindow = null;
    return;
  }
  if (!mainWindow || mainFocusWindow === mainWindow) return;
  detachMainFocusListener?.();
  const onFocus = () => {
    reconcileClosedThreadPopouts();
  };
  mainWindow.addEventListener("focus", onFocus);
  mainFocusWindow = mainWindow;
  detachMainFocusListener = () => {
    mainWindow.removeEventListener("focus", onFocus);
  };
}

function deleteEntry(key: string, closeWindow: boolean): boolean {
  const stored = popouts.get(key);
  if (!stored) return false;
  popouts.delete(key);
  stored.detachListeners();
  try {
    stored.entry.container.remove();
  } catch {
    // Closed popup documents ignore cleanup mutations.
  }
  syncMainFocusListener(mainFocusWindow);
  if (closeWindow) {
    closeWindowSafely(stored.entry.window);
  }
  notify();
  return true;
}

export function canOpenThreadPopouts(
  win?: { readonly desktopBridge?: ThreadPopoutHostBridge | null } | null,
): boolean {
  const candidate =
    win !== undefined
      ? win
      : typeof window === "undefined"
        ? null
        : (window as WindowWithPopoutBridge);
  return typeof candidate?.desktopBridge?.prepareThreadPopout === "function";
}

export function subscribeThreadPopouts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getThreadPopoutsSnapshot(): readonly ThreadPopoutEntry[] {
  return snapshot;
}

export function isThreadPoppedOut(threadRef: ScopedThreadRef | null): boolean {
  if (threadRef === null) return false;
  const stored = popouts.get(scopedThreadKey(threadRef));
  return stored !== undefined && !isWindowClosed(stored.entry.window);
}

export function reconcileClosedThreadPopouts(): number {
  const closedKeys: string[] = [];
  for (const [key, stored] of popouts) {
    if (isWindowClosed(stored.entry.window)) {
      closedKeys.push(key);
    }
  }
  if (closedKeys.length === 0) return 0;
  for (const key of closedKeys) {
    const stored = popouts.get(key);
    if (!stored) continue;
    popouts.delete(key);
    stored.detachListeners();
  }
  syncMainFocusListener(mainFocusWindow);
  notify();
  return closedKeys.length;
}

export function openThreadPopout(
  threadRef: ScopedThreadRef,
  deps?: OpenThreadPopoutDeps,
): OpenThreadPopoutResult {
  const mainWindow = deps?.mainWindow ?? (typeof window === "undefined" ? undefined : window);
  if (!mainWindow) return { status: "unsupported" };

  const bridge =
    deps?.bridge !== undefined ? deps.bridge : (mainWindow as WindowWithPopoutBridge).desktopBridge;
  const key = scopedThreadKey(threadRef);
  const existing = popouts.get(key);
  if (existing) {
    if (!isWindowClosed(existing.entry.window)) {
      const revealThreadPopout = bridge?.revealThreadPopout;
      if (typeof revealThreadPopout === "function") {
        let revealed = false;
        try {
          revealed = revealThreadPopout(existing.frameName) === true;
        } catch {
          return { status: "denied", reason: "unavailable" };
        }
        return revealed ? { status: "focused", key } : { status: "denied", reason: "unavailable" };
      }
      try {
        existing.entry.window.focus();
      } catch {
        return { status: "denied", reason: "unavailable" };
      }
      return { status: "focused", key };
    }
    deleteEntry(key, false);
  }

  const prepareThreadPopout = bridge?.prepareThreadPopout;
  if (typeof prepareThreadPopout !== "function") {
    return { status: "unsupported" };
  }

  // Keep prepare and window.open synchronous inside the initiating user gesture.
  let frameName: string | null;
  try {
    frameName = prepareThreadPopout();
  } catch {
    return { status: "denied", reason: "unavailable" };
  }
  if (typeof frameName !== "string" || frameName.trim() === "") {
    return { status: "denied", reason: "unavailable" };
  }

  let popup: Window | null;
  try {
    popup = mainWindow.open(THREAD_POPOUT_URL, frameName, THREAD_POPOUT_WINDOW_FEATURES);
  } catch {
    return { status: "denied", reason: "popup-blocked" };
  }
  if (!popup || isWindowClosed(popup)) {
    return { status: "denied", reason: "popup-blocked" };
  }
  if (!verifySameOriginBlankDocument(popup)) {
    closeWindowSafely(popup);
    return { status: "denied", reason: "inaccessible" };
  }

  let container: HTMLDivElement;
  try {
    const doc = popup.document;
    container = doc.createElement("div");
    container.setAttribute("data-thread-popout-root", "true");
    container.className =
      "flex h-dvh w-screen flex-col overflow-hidden bg-background text-foreground";
    doc.body.appendChild(container);
  } catch {
    closeWindowSafely(popup);
    return { status: "denied", reason: "inaccessible" };
  }

  const entry: ThreadPopoutEntry = { key, threadRef, window: popup, container };
  const handleClose = () => {
    if (popouts.get(key)?.entry.window === popup) {
      deleteEntry(key, false);
    }
  };
  popup.addEventListener("pagehide", handleClose);
  popup.addEventListener("beforeunload", handleClose);
  popup.addEventListener("unload", handleClose);

  popouts.set(key, {
    entry,
    frameName,
    detachListeners: () => {
      try {
        popup.removeEventListener("pagehide", handleClose);
        popup.removeEventListener("beforeunload", handleClose);
        popup.removeEventListener("unload", handleClose);
      } catch {
        // Closed popup windows can reject listener removal on teardown.
      }
    },
  });
  syncMainFocusListener(mainWindow);
  notify();
  return { status: "opened", key, window: popup };
}

export function closeThreadPopout(
  target: string | ScopedThreadRef,
  options?: { readonly closeWindow?: boolean },
): boolean {
  const key = typeof target === "string" ? target : scopedThreadKey(target);
  return deleteEntry(key, options?.closeWindow !== false);
}

export function closeAllThreadPopouts(): void {
  if (popouts.size === 0) {
    syncMainFocusListener(null);
    return;
  }
  const storedEntries = Array.from(popouts.values());
  popouts.clear();
  for (const stored of storedEntries) {
    stored.detachListeners();
  }
  syncMainFocusListener(null);
  for (const stored of storedEntries) {
    try {
      stored.entry.container.remove();
    } catch {
      // Closed popup documents ignore cleanup mutations.
    }
    closeWindowSafely(stored.entry.window);
  }
  notify();
}

export function threadPopoutDenialDescription(reason: ThreadPopoutDenialReason): string {
  switch (reason) {
    case "popup-blocked":
      return m(msg("The window was blocked or closed before it opened."));
    case "inaccessible":
      return m(msg("The new window could not be initialized."));
    case "unavailable":
      return m(msg("Opening a new window is unavailable right now."));
  }
}
