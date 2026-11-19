const PANEL_SELECTION_INPUT_SELECTOR = "input, textarea, [contenteditable]";

function collectShadowRoots(root: HTMLElement): ShadowRoot[] {
  const shadowRoots: ShadowRoot[] = [];
  root.querySelectorAll("*").forEach((element) => {
    if (element.shadowRoot) shadowRoots.push(element.shadowRoot);
  });
  return shadowRoots;
}

function liftComposedRange(staticRange: StaticRange): Range | undefined {
  const lifted = document.createRange();
  try {
    lifted.setStart(staticRange.startContainer, staticRange.startOffset);
    lifted.setEnd(staticRange.endContainer, staticRange.endOffset);
    return lifted.collapsed ? undefined : lifted;
  } catch {
    return undefined;
  }
}

function rangeFromShadowRoots(shadowRoots: ReadonlyArray<ShadowRoot>): Range | undefined {
  for (const shadowRoot of shadowRoots) {
    const rootSelection = (
      shadowRoot as ShadowRoot & { getSelection?: () => Selection | null }
    ).getSelection?.();
    if (rootSelection == null || rootSelection.isCollapsed || rootSelection.rangeCount === 0) {
      continue;
    }
    const candidate = rootSelection.getRangeAt(0);
    if (!candidate.collapsed) return candidate;
  }
  return undefined;
}

function selectionAnchorInRoot(root: HTMLElement, range: Range): boolean {
  const anchorNode = range.commonAncestorContainer;
  const anchor =
    anchorNode instanceof ShadowRoot
      ? anchorNode.host
      : anchorNode instanceof Element
        ? anchorNode
        : (anchorNode?.parentElement ?? null);
  if (anchor === null) return false;
  let anchorScope: Node | null = anchor;
  while (anchorScope !== null && !root.contains(anchorScope)) {
    const scopeRoot = anchorScope.getRootNode();
    anchorScope = scopeRoot instanceof ShadowRoot ? scopeRoot.host : null;
  }
  if (anchorScope === null) return false;
  return anchor.closest(PANEL_SELECTION_INPUT_SELECTOR) === null;
}

/** Non-collapsed text selected inside `root`, including shadow-DOM previews. */
export function readPanelTextSelection(
  root: HTMLElement,
): { text: string; rect: DOMRect; range: Range } | null {
  const selection = document.getSelection();
  if (selection === null) return null;

  let range: Range | undefined;
  if (!selection.isCollapsed && selection.rangeCount > 0) {
    const candidate = selection.getRangeAt(0);
    if (!candidate.collapsed) range = candidate;
  }

  if (range === undefined) {
    const shadowRoots = collectShadowRoots(root);
    const staticRange = selection.getComposedRanges?.({ shadowRoots })[0];
    if (staticRange !== undefined) {
      range = liftComposedRange(staticRange);
    }
    if (range === undefined) {
      range = rangeFromShadowRoots(shadowRoots);
    }
  }

  if (range === undefined || range.collapsed || !selectionAnchorInRoot(root, range)) {
    return null;
  }

  const text = range.toString();
  if (text.trim().length === 0) return null;
  return { text, rect: range.getBoundingClientRect(), range };
}

export function selectionLineRangeInText(
  fullText: string,
  selectedText: string,
): { startLine: number; endLine: number } | null {
  const needle = selectedText.replace(/\r\n/g, "\n").trim();
  if (needle.length === 0) return null;
  const haystack = fullText.replace(/\r\n/g, "\n");
  const at = haystack.indexOf(needle);
  if (at < 0) return null;
  const startLine = haystack.slice(0, at).split("\n").length;
  return { startLine, endLine: startLine + needle.split("\n").length - 1 };
}
