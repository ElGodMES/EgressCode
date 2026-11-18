import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useComposerDraftStore } from "~/composerDraftStore";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { readLocalApi } from "~/localApi";
import { toastManager } from "~/components/ui/toast";

import { readPanelTextSelection } from "./panelTextSelection";
import {
  buildUiSelectionReviewComment,
  type UiSelectionSurface,
} from "./uiSelectionReviewComment";

export async function showSelectionAddToChatContextMenu(options: {
  x: number;
  y: number;
  selectedText: string;
  onAddToChat: () => void;
}): Promise<void> {
  const api = readLocalApi();
  if (!api) return;
  const clicked = await api.contextMenu.show(
    [
      { id: "add-to-chat", label: "Add to chat" },
      { id: "copy", label: "Copy", detail: "Ctrl+C" },
    ],
    { x: options.x, y: options.y },
  );
  if (clicked === "add-to-chat") options.onAddToChat();
  else if (clicked === "copy") void writeTextToClipboard(options.selectedText);
}

export function addUiSelectionReviewCommentToComposer(input: {
  composerDraftTarget: ComposerThreadTarget;
  surface: UiSelectionSurface;
  selectedText: string;
  sourceText?: string | undefined;
}): boolean {
  const comment = buildUiSelectionReviewComment({
    surface: input.surface,
    selectedText: input.selectedText,
    sourceText: input.sourceText,
  });
  useComposerDraftStore.getState().addReviewComment(input.composerDraftTarget, comment);
  toastManager.add({
    type: "success",
    title: "Added to the composer",
    description: "The selection is in the composer. Read it over, then send.",
  });
  return true;
}

export function handlePanelSelectionContextMenu(event: {
  currentTarget: HTMLElement;
  clientX: number;
  clientY: number;
  target: EventTarget | null;
  preventDefault: () => void;
  composerDraftTarget: ComposerThreadTarget;
  surface: UiSelectionSurface;
  sourceText?: string | undefined;
  disabled?: boolean | undefined;
}): boolean {
  if (event.disabled) return false;
  if (
    event.target instanceof Element &&
    event.target.closest("input, textarea, [contenteditable], a[href]")
  ) {
    return false;
  }
  const selected = readPanelTextSelection(event.currentTarget);
  if (selected === null || selected.text.trim().length === 0) return false;
  event.preventDefault();
  void showSelectionAddToChatContextMenu({
    x: event.clientX,
    y: event.clientY,
    selectedText: selected.text,
    onAddToChat: () => {
      addUiSelectionReviewCommentToComposer({
        composerDraftTarget: event.composerDraftTarget,
        surface: event.surface,
        selectedText: selected.text,
        sourceText: event.sourceText,
      });
      window.getSelection()?.removeAllRanges();
    },
  });
  return true;
}