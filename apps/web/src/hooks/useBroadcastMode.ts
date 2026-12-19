import broadcastCss from "./broadcast.css?inline";
import { useLayoutEffect } from "react";
import { useClientSettings, useClientSettingsHydrated } from "./useSettings";

const textBlock = "p, .line, [data-line], li, td, th, h1, h2, h3, h4, h5, h6, blockquote";

function isElementNode(node: Node | EventTarget | null): node is Element {
  return (
    node !== null &&
    typeof node === "object" &&
    "nodeType" in node &&
    node.nodeType === Node.ELEMENT_NODE
  );
}

function inlineText(root: Node) {
  const block = isElementNode(root) && root.matches(textBlock);
  const parts: Array<{ node: Node; start: number; end: number }> = [];
  let text = "";
  function collect(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const start = text.length;
      text += node.nodeValue;
      parts.push({ node, start, end: text.length });
    } else if (node !== root && isElementNode(node) && (!block || node.matches(textBlock))) {
      // Outside rich text, join only adjacent text siblings. Nested blocks own their ranges.
      text += "\n";
    } else {
      for (let child = node.firstChild; child; child = child.nextSibling) collect(child);
    }
  }
  collect(root);
  return { text, parts };
}

const sensitive = new RegExp(
  [
    /[\w.+%-]{1,64}@[\w.-]+\.[a-z]{2,}/,
    /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
    /(?:[\da-f]{0,4}:){3,7}[\da-f]{0,4}|[\da-f]{0,4}::[\da-f]{1,4}\b/,
    /\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|npm_|hf_)[\w-]{8,}/,
    /\b(?:bearer\s+|[\w-]{0,64}(?:api[_-]?key|token|password|secret)\b["']?\s*[:=]\s*["']?)[\w.+/%=~-]{6,}/,
    /(?:US\$|[$€£])\s?\d[\d,.\u00a0\u202f]*|\b\d[\d,.\u00a0\u202f]{0,32}\s?(?:US\$|\$US\b|[$€£]|USD\b)/,
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "gi",
);

type ShadowAttachListener = (shadow: ShadowRoot) => void;
type ShadowAttachPatch = {
  original: Element["attachShadow"];
  wrapper: Element["attachShadow"];
  listeners: Set<ShadowAttachListener>;
};

// Share one attachShadow hook per Window so overlapping masks restore cleanly.
const shadowAttachPatches = new WeakMap<Window, ShadowAttachPatch>();

function observeAttachedShadowRoots(
  view: Window & typeof globalThis,
  listener: ShadowAttachListener,
) {
  let patch = shadowAttachPatches.get(view);
  if (!patch) {
    const original = view.Element.prototype.attachShadow;
    const listeners = new Set<ShadowAttachListener>();
    const wrapper: Element["attachShadow"] = function attachShadow(
      this: Element,
      init: ShadowRootInit,
    ) {
      const shadow = original.call(this, init);
      if (shadow.mode === "open") {
        for (const notify of Array.from(listeners)) notify(shadow);
      }
      return shadow;
    };
    patch = { original, wrapper, listeners };
    shadowAttachPatches.set(view, patch);
    view.Element.prototype.attachShadow = wrapper;
  }
  patch.listeners.add(listener);
  return () => {
    if (!patch.listeners.delete(listener)) return;
    if (patch.listeners.size === 0) {
      shadowAttachPatches.delete(view);
      if (view.Element.prototype.attachShadow === patch.wrapper) {
        view.Element.prototype.attachShadow = patch.original;
      }
    }
  };
}

export function maskBroadcastText(doc: Document) {
  const view = doc.defaultView;
  if (!view) return;
  const { ShadowRoot, StaticRange } = view;
  const registry = view.CSS?.highlights;
  const mask = registry && view.Highlight ? new view.Highlight() : undefined;
  if (mask && registry) {
    mask.priority = 2147483647;
    registry.set("broadcast", mask);
  }
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(broadcastCss);
  const observers = new Map<Document | ShadowRoot, MutationObserver>();
  type MaskedRange = { range: StaticRange; owner: Element | null };
  const ranges = new Map<Node, MaskedRange[]>();
  const fallbackTargets = new Map<Node, Element>();
  const fallbackSources = new Map<Element, Set<Node>>();

  // Rich text and syntax highlighting can split a single credential across inline spans.
  const dirty = new Set<Node>();
  function queue(container: Node | null) {
    if (!container) return;
    const block = isElementNode(container) && container.closest(textBlock);
    dirty.add(block || container);
  }

  function clearFallback(root: Node) {
    const target = fallbackTargets.get(root);
    if (!target) return;
    fallbackTargets.delete(root);
    const sources = fallbackSources.get(target);
    if (!sources) return;
    sources.delete(root);
    if (sources.size === 0) {
      fallbackSources.delete(target);
      target.removeAttribute("data-broadcast-mask");
    }
  }

  function setFallback(root: Node, target: Element) {
    fallbackTargets.set(root, target);
    let sources = fallbackSources.get(target);
    if (!sources) {
      sources = new Set();
      fallbackSources.set(target, sources);
    }
    sources.add(root);
    target.setAttribute("data-broadcast-mask", "");
  }

  function clearRanges(root: Node) {
    for (const { range, owner } of ranges.get(root) ?? []) {
      mask?.delete(range);
      owner?.removeAttribute("data-broadcast-highlight");
    }
    ranges.delete(root);
    clearFallback(root);
  }

  function flush() {
    for (const root of dirty) clearRanges(root);
    for (const root of dirty) {
      if (!root.isConnected) continue;
      const { text, parts } = inlineText(root);
      if (!mask) {
        const target = root instanceof ShadowRoot ? root.host : isElementNode(root) ? root : null;
        if (target && !target.matches("input, textarea") && text.search(sensitive) >= 0) {
          setFallback(root, target);
        }
        continue;
      }
      const painted: MaskedRange[] = [];
      let index = 0;
      for (const match of text.matchAll(sensitive)) {
        const end = match.index + match[0].length;
        while (index < parts.length) {
          const part = parts[index]!;
          if (part.start >= end) break;
          if (part.end > match.index && part.end > part.start) {
            const range = new StaticRange({
              startContainer: part.node,
              startOffset: Math.max(0, match.index - part.start),
              endContainer: part.node,
              endOffset: Math.min(part.end, end) - part.start,
            });
            mask.add(range);
            const owner =
              part.node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
            owner?.toggleAttribute("data-broadcast-highlight", true);
            painted.push({ range, owner });
          }
          if (part.end >= end) break;
          index++;
        }
      }
      if (painted.length) ranges.set(root, painted);
    }
    dirty.clear();
  }

  function scanField(node: Node) {
    if (
      isElementNode(node) &&
      (node.localName === "input" || node.localName === "textarea") &&
      "value" in node &&
      typeof node.value === "string"
    ) {
      node.toggleAttribute("data-broadcast-mask", node.value.search(sensitive) >= 0);
    }
  }
  function visit(root: Node) {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let node: Node | null = root;
    while (node) {
      if (node.nodeType === Node.TEXT_NODE) queue(node.parentNode);
      else if (isElementNode(node)) {
        if (ranges.has(node) || fallbackTargets.has(node)) dirty.add(node);
        scanField(node);
        const shadow = node.shadowRoot;
        if (shadow && node.isConnected && !observers.has(shadow)) observe(shadow);
        if (shadow && !node.isConnected && observers.has(shadow)) {
          disconnect(shadow);
          visit(shadow);
        }
      }
      node = walker.nextNode();
    }
  }
  function input(event: Event) {
    if (isElementNode(event.target)) scanField(event.target);
  }

  function onChanges(changes: MutationRecord[]) {
    for (const change of changes) {
      if (change.type === "characterData") queue(change.target.parentNode);
      else if (change.type === "attributes") scanField(change.target);
      else {
        queue(change.target);
        change.removedNodes.forEach(visit);
        change.addedNodes.forEach(visit);
        scanField(change.target);
      }
    }
    flush();
  }

  function observe(root: Document | ShadowRoot) {
    const observer = new MutationObserver(onChanges);
    observers.set(root, observer);
    root.adoptedStyleSheets.push(sheet);
    const container = root === doc ? doc.body : root;
    visit(container);
    observer.observe(container, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ["value", "type"],
    });
    root.addEventListener("input", input, true);
    // React blur handlers may restore an uncontrolled input's value without an input event.
    root.addEventListener("focusout", input);
  }

  function isObservedShadowHost(host: Element) {
    if (!host.isConnected || host.ownerDocument !== doc) return false;
    const root = host.getRootNode();
    return root instanceof ShadowRoot ? observers.has(root) : Boolean(doc.body?.contains(host));
  }

  function disconnect(root: Document | ShadowRoot) {
    observers.get(root)?.disconnect();
    observers.delete(root);
    clearFallback(root);
    root.adoptedStyleSheets = root.adoptedStyleSheets.filter((value) => value !== sheet);
    root.removeEventListener("input", input, true);
    root.removeEventListener("focusout", input);
    for (const field of root.querySelectorAll("[data-broadcast-mask]"))
      field.removeAttribute("data-broadcast-mask");
  }

  const stopShadowAttach = observeAttachedShadowRoots(view, (shadow) => {
    if (!observers.has(shadow) && isObservedShadowHost(shadow.host)) {
      observe(shadow);
      if (dirty.size) flush();
    }
  });
  observe(doc);
  flush();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    stopShadowAttach();
    for (const root of observers.keys()) disconnect(root);
    for (const root of ranges.keys()) clearRanges(root);
    for (const root of fallbackTargets.keys()) clearFallback(root);
    registry?.delete("broadcast");
  };
}

export function useBroadcastModeEnabled() {
  const hydrated = useClientSettingsHydrated();
  const enabled = useClientSettings((settings) => settings.broadcastMode);
  return !hydrated || enabled;
}

export function useBroadcastMode(view: Window) {
  const enabled = useBroadcastModeEnabled();
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- register highlights in each window before it paints
  useLayoutEffect(() => (enabled ? maskBroadcastText(view.document) : undefined), [enabled, view]);
  return enabled;
}
