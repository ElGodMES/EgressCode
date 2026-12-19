import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@egresscode/client-runtime/environment";
import { parseThreadKey, threadKey } from "@egresscode/client-runtime/state/entities";
import { visibilityParentKey } from "@egresscode/client-runtime/state/threads";
import type { ScopedThreadRef } from "@egresscode/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { msg, T } from "gt-react";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { APP_DISPLAY_NAME } from "../branding";
import { ComposerHandleContext } from "../composerHandleContext";
import { useBroadcastMode } from "../hooks/useBroadcastMode";
import { m } from "../i18n/messages";
import {
  closeAllThreadPopouts,
  closeThreadPopout,
  getThreadPopoutsSnapshot,
  openThreadPopout,
  subscribeThreadPopouts,
  threadPopoutDenialDescription,
  type ThreadPopoutEntry,
} from "../lib/threadPopout";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useAnyEnvironmentHiding, useQuietThreadShell } from "../state/entities";
import { useEnvironmentShellStatus } from "../state/shell";
import { environmentThreadShells, threadFamilies, useEnvironmentThread } from "../state/threads";
import {
  buildThreadRouteParams,
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../threadRoutes";
import ChatView from "./ChatView";
import { BackgroundThreadContext, HiddenThreadContext } from "./chat/backgroundThread";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";

const POPOUT_SYNCED_STYLE_ATTR = "data-ec-popout-synced-style";

function useThreadPopouts(): readonly ThreadPopoutEntry[] {
  return useSyncExternalStore(
    subscribeThreadPopouts,
    getThreadPopoutsSnapshot,
    getThreadPopoutsSnapshot,
  );
}

export function useIsThreadPoppedOut(threadRef: ScopedThreadRef | null): boolean {
  const targetKey = threadRef === null ? null : scopedThreadKey(threadRef);
  return useSyncExternalStore(
    subscribeThreadPopouts,
    () => {
      if (targetKey === null) return false;
      return getThreadPopoutsSnapshot().some((entry) => {
        if (entry.key !== targetKey) return false;
        try {
          return !entry.window.closed;
        } catch {
          return false;
        }
      });
    },
    () => false,
  );
}

export function openThreadPopoutOrToast(threadRef: ScopedThreadRef): void {
  const result = openThreadPopout(threadRef);
  if (result.status !== "denied") return;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Could not open thread window")),
      description: threadPopoutDenialDescription(result.reason),
    }),
  );
}

function syncRootAttributes(sourceRoot: HTMLElement, targetRoot: HTMLElement): void {
  targetRoot.className = sourceRoot.className;
  targetRoot.lang = sourceRoot.lang;
  targetRoot.dir = sourceRoot.dir;
  targetRoot.style.cssText = sourceRoot.style.cssText;

  for (const attr of Array.from(targetRoot.attributes)) {
    if (attr.name.startsWith("data-") && !sourceRoot.hasAttribute(attr.name)) {
      targetRoot.removeAttribute(attr.name);
    }
  }
  for (const attr of Array.from(sourceRoot.attributes)) {
    if (attr.name.startsWith("data-")) {
      targetRoot.setAttribute(attr.name, attr.value);
    }
  }
}

function syncBodyAppearance(sourceBody: HTMLElement, targetBody: HTMLElement): void {
  targetBody.className = sourceBody.className;
  targetBody.style.backgroundColor = sourceBody.style.backgroundColor;
  targetBody.style.margin = "0";
  targetBody.style.overflow = "hidden";
}

function syncHeadStyles(sourceHead: HTMLHeadElement, targetHead: HTMLHeadElement): void {
  for (const stale of Array.from(targetHead.querySelectorAll(`[${POPOUT_SYNCED_STYLE_ATTR}]`))) {
    stale.remove();
  }
  const doc = targetHead.ownerDocument;
  for (const node of Array.from(sourceHead.querySelectorAll('style, link[rel="stylesheet"]'))) {
    if (node.tagName === "STYLE") {
      const style = doc.createElement("style");
      for (const attr of Array.from(node.attributes)) {
        if (attr.name === "media" || attr.name === "nonce" || attr.name.startsWith("data-")) {
          style.setAttribute(attr.name, attr.value);
        }
      }
      style.setAttribute(POPOUT_SYNCED_STYLE_ATTR, "true");
      style.textContent = node.textContent;
      targetHead.appendChild(style);
      continue;
    }
    const sourceLink = node as HTMLLinkElement;
    if (!sourceLink.href) continue;
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = sourceLink.href;
    if (sourceLink.media) link.media = sourceLink.media;
    if (sourceLink.crossOrigin) link.crossOrigin = sourceLink.crossOrigin;
    if (sourceLink.integrity) link.integrity = sourceLink.integrity;
    if (sourceLink.referrerPolicy) link.referrerPolicy = sourceLink.referrerPolicy;
    link.disabled = sourceLink.disabled;
    link.setAttribute(POPOUT_SYNCED_STYLE_ATTR, "true");
    targetHead.appendChild(link);
  }
}

function syncPopoutDocument(mainWindow: Window, popup: Window): () => void {
  const sourceDoc = mainWindow.document;
  const targetDoc = popup.document;

  const applyTitle = () => {
    // Keep the native window title generic so private thread titles never leak.
    if (targetDoc.title !== APP_DISPLAY_NAME) {
      targetDoc.title = APP_DISPLAY_NAME;
    }
  };
  const applyRoot = () => {
    syncRootAttributes(sourceDoc.documentElement, targetDoc.documentElement);
    applyTitle();
  };
  const applyBody = () => {
    if (sourceDoc.body && targetDoc.body) {
      syncBodyAppearance(sourceDoc.body, targetDoc.body);
    }
  };
  const applyHead = () => {
    syncHeadStyles(sourceDoc.head, targetDoc.head);
  };

  applyRoot();
  applyBody();
  applyHead();

  const rootObserver = new MutationObserver(applyRoot);
  rootObserver.observe(sourceDoc.documentElement, { attributes: true });

  const bodyObserver = new MutationObserver(applyBody);
  if (sourceDoc.body) {
    bodyObserver.observe(sourceDoc.body, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
  }

  const headObserver = new MutationObserver(applyHead);
  headObserver.observe(sourceDoc.head, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
  });

  return () => {
    rootObserver.disconnect();
    bodyObserver.disconnect();
    headObserver.disconnect();
    try {
      for (const stale of Array.from(
        targetDoc.head.querySelectorAll(`[${POPOUT_SYNCED_STYLE_ATTR}]`),
      )) {
        stale.remove();
      }
    } catch {
      // Closed popup documents ignore cleanup mutations.
    }
  };
}

function usePopoutThreadFamily(threadRef: ScopedThreadRef, missing: boolean) {
  const key = scopedThreadKey(threadRef);
  const [mountedKey, setMountedKey] = useState<string | null>(null);
  const nextKey = missing || mountedKey === key ? key : null;
  if (nextKey !== mountedKey) setMountedKey(nextKey);
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- holds the popped-out thread's family while the popout stays open
  useEffect(() => {
    const ref = mountedKey === null ? null : parseScopedThreadKey(mountedKey);
    if (ref === null) return;
    return threadFamilies.mount(appAtomRegistry, ref.environmentId, ref.threadId);
  }, [mountedKey]);
}

function ThreadPopoutPortal({ entry }: { readonly entry: ThreadPopoutEntry }) {
  const navigate = useNavigate();
  useBroadcastMode(entry.window);

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- mirrors main document styles, theme, lang, and generic title into the popout window
  useLayoutEffect(() => syncPopoutDocument(window, entry.window), [entry.window]);

  const threadShell = useQuietThreadShell(entry.threadRef);
  const shellStatus = useEnvironmentShellStatus(entry.threadRef.environmentId);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(shellStatus);
  const unlistedThreadRef = threadShell === null ? entry.threadRef : null;
  const unlistedThreadDetail = useEnvironmentThread(
    unlistedThreadRef?.environmentId ?? null,
    unlistedThreadRef?.threadId ?? null,
  );
  usePopoutThreadFamily(entry.threadRef, bootstrapComplete && unlistedThreadRef !== null);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const unlistedThread = Option.getOrNull(Option.map(unlistedThreadDetail.data, (p) => p.thread));
  const unlistedParentKey =
    unlistedThreadRef === null || unlistedThread === null
      ? null
      : visibilityParentKey(unlistedThreadRef.environmentId, unlistedThread);
  const unlistedParentShell = useQuietThreadShell(
    unlistedParentKey === null ? null : parseThreadKey(unlistedParentKey),
  );
  const hidingAnywhere = useAnyEnvironmentHiding();
  const hiddenByTagFilter = hiddenKeys.has(threadKey(entry.threadRef));
  const offShellBlocked =
    hidingAnywhere &&
    unlistedThreadRef !== null &&
    !(
      unlistedParentKey !== null &&
      unlistedParentShell !== null &&
      !hiddenKeys.has(unlistedParentKey)
    );
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: threadShell !== null,
    serverThreadDeleted: threadShell?.deletedAt != null,
    unlistedThreadDetail,
    draftThreadExists: false,
  });
  const isBlocked =
    hiddenByTagFilter || (offShellBlocked && bootstrapComplete && unlistedThread !== null);
  const isMissing = bootstrapComplete && renderState === "missing";
  const canNavigateMain =
    !isBlocked && !isMissing && threadShell !== null && threadShell.deletedAt == null;

  const returnToMain = () => {
    if (!canNavigateMain) return;
    closeThreadPopout(entry.key);
    try {
      window.focus();
    } catch {
      // Main window focus can fail in embedded or headless contexts.
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(entry.threadRef),
    });
  };

  return createPortal(
    <>
      <div
        data-testid="thread-popout-bar"
        className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3 text-xs text-muted-foreground"
      >
        <span className="truncate font-medium text-foreground">
          <T>Thread window</T>
        </span>
        <div className="flex items-center gap-1">
          <Button
            data-testid="thread-popout-return"
            variant="ghost"
            size="xs"
            disabled={!canNavigateMain}
            onClick={returnToMain}
          >
            <T>Return to main window</T>
          </Button>
          <Button
            data-testid="thread-popout-close"
            variant="ghost"
            size="xs"
            onClick={() => closeThreadPopout(entry.key)}
          >
            <T>Close window</T>
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {isBlocked ? (
          <div
            data-testid="thread-popout-unavailable"
            className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground"
          >
            <T>This thread is hidden by your current filter.</T>
          </div>
        ) : isMissing ? (
          <div
            data-testid="thread-popout-unavailable"
            className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground"
          >
            <T>This thread is no longer available.</T>
          </div>
        ) : renderState === "ready" || (renderState === "loading" && threadShell !== null) ? (
          // Keep background context on so the popout never binds listeners onto the main window.
          <BackgroundThreadContext value>
            <HiddenThreadContext value={false}>
              <ComposerHandleContext value={null}>
                <ChatView
                  environmentId={entry.threadRef.environmentId}
                  threadId={entry.threadRef.threadId}
                  routeKind="server"
                  ownerWindow={entry.window}
                  reserveTitleBarControlInset={false}
                />
              </ComposerHandleContext>
            </HiddenThreadContext>
          </BackgroundThreadContext>
        ) : null}
      </div>
    </>,
    entry.container,
    entry.key,
  );
}

export function ThreadPopoutHost() {
  const entries = useThreadPopouts();

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- closes any open popout portals when the main window unloads or this host unmounts
  useEffect(() => {
    const closeAll = () => {
      closeAllThreadPopouts();
    };
    window.addEventListener("pagehide", closeAll);
    window.addEventListener("beforeunload", closeAll);
    return () => {
      window.removeEventListener("pagehide", closeAll);
      window.removeEventListener("beforeunload", closeAll);
      closeAllThreadPopouts();
    };
  }, []);

  if (entries.length === 0) return null;
  return (
    <>
      {entries.map((entry) => (
        <ThreadPopoutPortal key={entry.key} entry={entry} />
      ))}
    </>
  );
}
