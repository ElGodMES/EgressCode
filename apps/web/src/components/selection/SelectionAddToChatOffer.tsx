import { MessageSquarePlusIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { ComposerThreadTarget } from "~/composerDraftStore";
import { readPanelTextSelection } from "~/lib/panelTextSelection";
import { addUiSelectionReviewCommentToComposer } from "~/lib/selectionAddToChat";
import type { UiSelectionSurface } from "~/lib/uiSelectionReviewComment";
import { useStableCallback } from "~/hooks/useStableCallback";

import { Button } from "../ui/button";

/**
 * Floating "Add to chat" affordance while a non-collapsed selection lives inside `rootRef`.
 * Mirrors the file preview selection pill; context menus are handled separately.
 */
export function SelectionAddToChatOffer({
  rootRef,
  composerDraftTarget,
  surface,
  getSourceText,
  enabled = true,
}: {
  readonly rootRef: React.RefObject<HTMLElement | null>;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly surface: UiSelectionSurface;
  readonly getSourceText?: (() => string | undefined) | undefined;
  readonly enabled?: boolean;
}) {
  const [offer, setOffer] = useState<{ top: number; left: number; text: string } | null>(null);
  const lastSelectionRef = useRef<string>("");

  const updateOffer = useStableCallback(() => {
    const root = rootRef.current;
    const clear = () => setOffer((current) => (current === null ? current : null));
    if (!enabled || root === null) {
      clear();
      return;
    }
    const selected = readPanelTextSelection(root);
    if (selected === null) {
      clear();
      return;
    }
    lastSelectionRef.current = selected.text;
    const rootRect = root.getBoundingClientRect();
    const rect = selected.rect;
    setOffer({
      top: rect.top - 36,
      left: Math.min(
        Math.max(rect.left + rect.width / 2 - 48, rootRect.left + 4),
        rootRect.right - 100,
      ),
      text: selected.text,
    });
  });

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- tracks document selection for the floating affordance
  useEffect(() => {
    if (!enabled) return;
    document.addEventListener("selectionchange", updateOffer);
    return () => document.removeEventListener("selectionchange", updateOffer);
  }, [enabled, updateOffer]);

  if (!offer) return null;

  const add = () => {
    addUiSelectionReviewCommentToComposer({
      composerDraftTarget,
      surface,
      selectedText: offer.text || lastSelectionRef.current,
      sourceText: getSourceText?.(),
    });
    window.getSelection()?.removeAllRanges();
    setOffer(null);
  };

  return createPortal(
    <div
      className="pointer-events-none fixed z-50"
      style={{ left: offer.left, top: Math.max(8, offer.top) }}
    >
      <Button
        type="button"
        size="xs"
        variant="glass"
        className="pointer-events-auto"
        onPointerDown={(event) => event.preventDefault()}
        onClick={add}
      >
        <MessageSquarePlusIcon aria-hidden className="size-3.5" />
        Add to chat
      </Button>
    </div>,
    document.body,
  );
}
