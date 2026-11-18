import type { ThreadId } from "@t3tools/contracts";

import {
  inferReviewCommentFenceLanguage,
  type ReviewCommentContext,
} from "~/reviewCommentContext";
import { randomUUID } from "~/lib/utils";

import { selectionLineRangeInText } from "./panelTextSelection";

const UI_SELECTION_DIFF_MAX = 32_000;

export type UiSelectionSurface =
  | { readonly kind: "chat-hero" }
  | { readonly kind: "chat-timeline"; readonly threadId: ThreadId }
  | { readonly kind: "thread-details"; readonly threadId: ThreadId }
  | { readonly kind: "checklist"; readonly threadId: ThreadId }
  | { readonly kind: "scratchpad"; readonly threadId: ThreadId };

function surfaceFilePath(surface: UiSelectionSurface): string {
  switch (surface.kind) {
    case "chat-hero":
      return "t3://chat/hero";
    case "chat-timeline":
      return `t3://thread/${surface.threadId}/chat`;
    case "thread-details":
      return `t3://thread/${surface.threadId}/details`;
    case "checklist":
      return `t3://thread/${surface.threadId}/checklist`;
    case "scratchpad":
      return `t3://thread/${surface.threadId}/scratchpad`;
  }
}

function surfaceSectionTitle(surface: UiSelectionSurface): string {
  switch (surface.kind) {
    case "chat-hero":
      return "Chat";
    case "chat-timeline":
      return "Chat";
    case "thread-details":
      return "Thread details";
    case "checklist":
      return "Checklist";
    case "scratchpad":
      return "Scratchpad";
  }
}

function surfaceSectionId(surface: UiSelectionSurface): string {
  return `ui:${surfaceFilePath(surface)}`;
}

function formatRangeLabel(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
}

export function buildUiSelectionReviewComment(input: {
  surface: UiSelectionSurface;
  selectedText: string;
  sourceText?: string | undefined;
  id?: string | undefined;
}): ReviewCommentContext {
  const normalized = input.selectedText.replace(/\r\n/g, "\n").trimEnd();
  const filePath = surfaceFilePath(input.surface);
  const lineRange =
    input.sourceText !== undefined
      ? selectionLineRangeInText(input.sourceText, normalized)
      : selectionLineRangeInText(normalized, normalized);
  const startLine = lineRange?.startLine ?? 1;
  const endLine = lineRange?.endLine ?? Math.max(1, normalized.split("\n").length);
  const sliced =
    input.sourceText !== undefined && lineRange !== null
      ? input.sourceText
          .replace(/\r\n/g, "\n")
          .split("\n")
          .slice(startLine - 1, endLine)
          .join("\n")
      : normalized;
  const diffText = (sliced.trim().length > 0 ? sliced : normalized).slice(0, UI_SELECTION_DIFF_MAX);

  return {
    id: input.id ?? randomUUID(),
    sectionId: surfaceSectionId(input.surface),
    sectionTitle: surfaceSectionTitle(input.surface),
    filePath,
    startIndex: startLine - 1,
    endIndex: endLine - 1,
    rangeLabel: formatRangeLabel(startLine, endLine),
    text: "",
    diff: diffText,
    fenceLanguage: inferReviewCommentFenceLanguage(
      input.surface.kind === "scratchpad" ? "notes.md" : "selection.txt",
    ),
  };
}