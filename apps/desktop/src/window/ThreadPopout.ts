import type * as Electron from "electron";

export const THREAD_POPOUT_FRAME_NAME_PREFIX = "ec-thread-popout-";
export const THREAD_POPOUT_AUTHORIZATION_TTL_MS = 5_000;
export const MAX_PENDING_THREAD_POPOUTS = 8;
export const DEFAULT_THREAD_POPOUT_SIZE = { width: 960, height: 720 } as const;
export const MIN_THREAD_POPOUT_SIZE = { width: 480, height: 360 } as const;

const THREAD_POPOUT_FRAME_NAME_PATTERN = /^ec-thread-popout-[0-9a-f]{32}$/;
const FEATURE_NUMBER_PATTERN = /^-?\d+(?:\.\d+)?$/;
const ABOUT_BLANK_URL = "about:blank";

export interface ThreadPopoutDisplayBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ThreadPopoutWindowFeatures {
  readonly width?: number;
  readonly height?: number;
  readonly x?: number;
  readonly y?: number;
}

export interface ResolvedThreadPopoutBounds {
  readonly width: number;
  readonly height: number;
  readonly x?: number;
  readonly y?: number;
}

export interface ThreadPopoutWindowOpenDetails {
  readonly url: string;
  readonly frameName: string;
  readonly features: string;
  readonly disposition?: Electron.HandlerDetails["disposition"];
  readonly postBody?: Electron.PostBody;
}

export interface ThreadPopoutControllerDeps {
  readonly displayName: string;
  readonly icon?: string;
  readonly ttlMs?: number;
  readonly maxPending?: number;
  readonly now?: () => number;
  readonly generateFrameName?: () => string;
  readonly isAllowed: () => boolean;
  readonly getDisplays: () => readonly ThreadPopoutDisplayBounds[];
  readonly getOwnerBounds: () => ThreadPopoutDisplayBounds | undefined;
  readonly getShouldUseDarkColors: () => boolean;
  readonly markAuxiliary: (window: Electron.BrowserWindow) => void;
  readonly openExternal: (url: string) => void;
}

export interface ThreadPopoutController {
  readonly prepare: () => string | null;
  readonly handleWindowOpen: (
    details: ThreadPopoutWindowOpenDetails,
  ) => Electron.WindowOpenHandlerResponse | null;
  readonly attachChildWindow: (
    popup: Electron.BrowserWindow,
    details: { readonly url: string; readonly frameName: string },
  ) => boolean;
  readonly reveal: (frameName: string) => boolean;
  readonly closeAll: () => void;
  readonly openCount: () => number;
}

export function isValidThreadPopoutFrameName(frameName: string): boolean {
  return THREAD_POPOUT_FRAME_NAME_PATTERN.test(frameName);
}

function defaultGenerateFrameName(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${THREAD_POPOUT_FRAME_NAME_PREFIX}${hex}`;
}

function parseFiniteFeatureNumber(raw: string): number | undefined {
  if (!FEATURE_NUMBER_PATTERN.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.round(value) : undefined;
}

export function parseThreadPopoutFeatures(features: string): ThreadPopoutWindowFeatures {
  let width: number | undefined;
  let height: number | undefined;
  let x: number | undefined;
  let y: number | undefined;

  for (const token of features.split(/[\s,]+/)) {
    if (token === "") continue;
    const eqIndex = token.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = token.slice(0, eqIndex).toLowerCase();
    const rawValue = token.slice(eqIndex + 1);
    const parsed = parseFiniteFeatureNumber(rawValue);
    if (parsed === undefined) continue;
    if (key === "width") width = parsed;
    else if (key === "height") height = parsed;
    else if (key === "left" || key === "x") x = parsed;
    else if (key === "top" || key === "y") y = parsed;
  }

  return {
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(x === undefined ? {} : { x }),
    ...(y === undefined ? {} : { y }),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function overlapArea(left: ThreadPopoutDisplayBounds, right: ThreadPopoutDisplayBounds): number {
  const width = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const height = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function findBestDisplay(
  bounds: ThreadPopoutDisplayBounds,
  displays: readonly ThreadPopoutDisplayBounds[],
): ThreadPopoutDisplayBounds | undefined {
  let best: ThreadPopoutDisplayBounds | undefined;
  let bestArea = 0;
  for (const display of displays) {
    const area = overlapArea(bounds, display);
    if (area > bestArea) {
      best = display;
      bestArea = area;
    }
  }
  return best;
}

export function resolveThreadPopoutBounds(input: {
  readonly features: string;
  readonly displays: readonly ThreadPopoutDisplayBounds[];
  readonly ownerBounds?: ThreadPopoutDisplayBounds;
}): ResolvedThreadPopoutBounds {
  const parsed = parseThreadPopoutFeatures(input.features);
  const requestedWidth =
    parsed.width !== undefined && parsed.width > 0
      ? parsed.width
      : DEFAULT_THREAD_POPOUT_SIZE.width;
  const requestedHeight =
    parsed.height !== undefined && parsed.height > 0
      ? parsed.height
      : DEFAULT_THREAD_POPOUT_SIZE.height;

  const usableDisplays = input.displays.filter(
    (display) => display.width > 0 && display.height > 0,
  );
  if (usableDisplays.length === 0) {
    return {
      width: Math.max(MIN_THREAD_POPOUT_SIZE.width, requestedWidth),
      height: Math.max(MIN_THREAD_POPOUT_SIZE.height, requestedHeight),
    };
  }

  const hasExplicitPosition = parsed.x !== undefined && parsed.y !== undefined;
  const requestedRect = hasExplicitPosition
    ? { x: parsed.x!, y: parsed.y!, width: requestedWidth, height: requestedHeight }
    : undefined;
  const target =
    (requestedRect !== undefined ? findBestDisplay(requestedRect, usableDisplays) : undefined) ??
    (input.ownerBounds !== undefined
      ? findBestDisplay(input.ownerBounds, usableDisplays)
      : undefined) ??
    usableDisplays[0]!;

  const maxWidth = Math.max(1, Math.round(target.width));
  const maxHeight = Math.max(1, Math.round(target.height));
  const width = clamp(requestedWidth, Math.min(MIN_THREAD_POPOUT_SIZE.width, maxWidth), maxWidth);
  const height = clamp(
    requestedHeight,
    Math.min(MIN_THREAD_POPOUT_SIZE.height, maxHeight),
    maxHeight,
  );

  const rawX =
    parsed.x !== undefined
      ? parsed.x
      : input.ownerBounds !== undefined
        ? Math.round(input.ownerBounds.x + (input.ownerBounds.width - width) / 2)
        : Math.round(target.x + (target.width - width) / 2);
  const rawY =
    parsed.y !== undefined
      ? parsed.y
      : input.ownerBounds !== undefined
        ? Math.round(input.ownerBounds.y + (input.ownerBounds.height - height) / 2)
        : Math.round(target.y + (target.height - height) / 2);

  return {
    x: clamp(rawX, Math.round(target.x), Math.round(target.x) + maxWidth - width),
    y: clamp(rawY, Math.round(target.y), Math.round(target.y) + maxHeight - height),
    width,
    height,
  };
}

export function buildThreadPopoutWindowOptions(input: {
  readonly bounds: ResolvedThreadPopoutBounds;
  readonly backgroundColor: string;
  readonly title: string;
  readonly icon?: string;
}): Electron.BrowserWindowConstructorOptions {
  const { bounds, backgroundColor, title, icon } = input;
  return {
    width: bounds.width,
    height: bounds.height,
    ...(bounds.x === undefined ? {} : { x: bounds.x }),
    ...(bounds.y === undefined ? {} : { y: bounds.y }),
    minWidth: Math.min(MIN_THREAD_POPOUT_SIZE.width, bounds.width),
    minHeight: Math.min(MIN_THREAD_POPOUT_SIZE.height, bounds.height),
    show: true,
    frame: true,
    modal: false,
    resizable: true,
    movable: true,
    minimizable: true,
    maximizable: true,
    closable: true,
    focusable: true,
    fullscreenable: true,
    autoHideMenuBar: true,
    backgroundColor,
    title,
    ...(icon === undefined ? {} : { icon }),
    // Omit preload and keep sandboxed prefs so the portal child never gains privileged IPC or guests.
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webviewTag: false,
      disableHtmlFullscreenWindowResize: true,
      backgroundThrottling: true,
    },
  };
}

function destroyWindowSafely(window: Electron.BrowserWindow): void {
  try {
    if (!window.isDestroyed()) {
      window.destroy();
    }
  } catch {
    // Window teardown can race native destruction during reload or shutdown.
  }
}

export function createThreadPopoutController(
  deps: ThreadPopoutControllerDeps,
): ThreadPopoutController {
  const ttlMs = deps.ttlMs ?? THREAD_POPOUT_AUTHORIZATION_TTL_MS;
  const maxPending = deps.maxPending ?? MAX_PENDING_THREAD_POPOUTS;
  const now = deps.now ?? Date.now;
  const generateFrameName = deps.generateFrameName ?? defaultGenerateFrameName;
  const pending = new Map<string, number>();
  const creating = new Map<string, number>();
  const openPopouts = new Set<Electron.BrowserWindow>();
  const openPopoutsByFrameName = new Map<string, Electron.BrowserWindow>();

  const removeTrackedPopup = (popup: Electron.BrowserWindow, frameName: string): void => {
    openPopouts.delete(popup);
    if (openPopoutsByFrameName.get(frameName) === popup) {
      openPopoutsByFrameName.delete(frameName);
    }
  };

  const pruneExpired = (map: Map<string, number>, currentTime: number): void => {
    for (const [key, expiresAt] of map) {
      if (expiresAt <= currentTime) map.delete(key);
    }
  };

  const enforceCap = (map: Map<string, number>): void => {
    while (map.size >= maxPending) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  return {
    prepare: () => {
      if (!deps.isAllowed()) return null;
      const currentTime = now();
      pruneExpired(pending, currentTime);
      pruneExpired(creating, currentTime);
      const frameName = generateFrameName();
      if (
        !isValidThreadPopoutFrameName(frameName) ||
        pending.has(frameName) ||
        creating.has(frameName) ||
        openPopoutsByFrameName.has(frameName)
      ) {
        return null;
      }
      enforceCap(pending);
      pending.set(frameName, currentTime + ttlMs);
      return frameName;
    },

    handleWindowOpen: (details) => {
      const currentTime = now();
      pruneExpired(pending, currentTime);
      pruneExpired(creating, currentTime);
      if (!pending.has(details.frameName)) return null;

      // Consume before validation so a rejected attempt cannot replay the frame token.
      pending.delete(details.frameName);
      if (
        !deps.isAllowed() ||
        !isValidThreadPopoutFrameName(details.frameName) ||
        details.url !== ABOUT_BLANK_URL ||
        details.postBody !== undefined ||
        (details.disposition !== undefined && details.disposition !== "new-window")
      ) {
        return { action: "deny" };
      }

      const ownerBounds = deps.getOwnerBounds();
      const bounds = resolveThreadPopoutBounds({
        features: details.features,
        displays: deps.getDisplays(),
        ...(ownerBounds === undefined ? {} : { ownerBounds }),
      });
      const backgroundColor = deps.getShouldUseDarkColors() ? "#000000" : "#ffffff";
      enforceCap(creating);
      creating.set(details.frameName, currentTime + ttlMs);
      return {
        action: "allow",
        overrideBrowserWindowOptions: buildThreadPopoutWindowOptions({
          bounds,
          backgroundColor,
          title: deps.displayName,
          ...(deps.icon === undefined ? {} : { icon: deps.icon }),
        }),
      };
    },

    attachChildWindow: (popup, details) => {
      const currentTime = now();
      pruneExpired(creating, currentTime);
      if (!creating.delete(details.frameName)) {
        // Destroy rejected popouts carrying a popout frame name so expired or invalidated opens never leak.
        if (isValidThreadPopoutFrameName(details.frameName)) {
          destroyWindowSafely(popup);
        }
        return false;
      }

      if (
        !deps.isAllowed() ||
        (details.url !== ABOUT_BLANK_URL && details.url !== "") ||
        popup.isDestroyed()
      ) {
        destroyWindowSafely(popup);
        return false;
      }

      // Mark auxiliary synchronously so main-window fallbacks can never select this popout.
      deps.markAuxiliary(popup);
      openPopouts.add(popup);
      openPopoutsByFrameName.set(details.frameName, popup);

      const handleExternalOrDeny = (event: Electron.Event, url: string) => {
        event.preventDefault();
        deps.openExternal(url);
      };
      popup.webContents.setWindowOpenHandler(({ url }) => {
        deps.openExternal(url);
        return { action: "deny" };
      });
      popup.webContents.on("will-navigate", handleExternalOrDeny);
      popup.webContents.on("will-redirect", handleExternalOrDeny);
      popup.webContents.on("will-attach-webview", (event) => {
        event.preventDefault();
      });
      popup.on("page-title-updated", (event, title) => {
        if (title.trim() !== "") return;
        event.preventDefault();
        if (!popup.isDestroyed()) popup.setTitle(deps.displayName);
      });
      popup.once("closed", () => {
        removeTrackedPopup(popup, details.frameName);
      });
      return true;
    },

    reveal: (frameName) => {
      if (!deps.isAllowed() || !isValidThreadPopoutFrameName(frameName)) return false;
      const popup = openPopoutsByFrameName.get(frameName);
      if (!popup) return false;
      try {
        if (popup.isDestroyed()) {
          removeTrackedPopup(popup, frameName);
          return false;
        }
        if (popup.isMinimized()) {
          popup.restore();
        }
        if (popup.isDestroyed()) {
          removeTrackedPopup(popup, frameName);
          return false;
        }
        popup.show();
        popup.focus();
        return !popup.isDestroyed();
      } catch {
        try {
          if (popup.isDestroyed()) removeTrackedPopup(popup, frameName);
        } catch {
          removeTrackedPopup(popup, frameName);
        }
        return false;
      }
    },

    closeAll: () => {
      pending.clear();
      creating.clear();
      const popouts = Array.from(openPopouts);
      openPopouts.clear();
      openPopoutsByFrameName.clear();
      for (const popup of popouts) {
        destroyWindowSafely(popup);
      }
    },

    openCount: () => openPopouts.size,
  };
}
