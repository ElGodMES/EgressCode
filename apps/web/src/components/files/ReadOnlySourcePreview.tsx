import { File, type FileOptions, Virtualizer } from "@pierre/diffs/react";
import { type ClipboardEvent, useEffect, useRef, useState } from "react";

import { DiffWorkerPoolProvider } from "~/components/DiffWorkerPoolProvider";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useClientSettings } from "~/hooks/useSettings";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";

import { normalizeFileCommentRange } from "./fileCommentAnnotations";
import { FILE_LINK_REVEAL_UNSAFE_CSS } from "./fileSurfaceChrome";
import { SourceSelection } from "./sourceSelection";
import type { SelectedLineRange } from "@pierre/diffs";

export default function ReadOnlySourcePreview(props: {
  readonly name: string;
  readonly text: string;
  readonly cacheKey?: string;
  readonly onPostRender?: FileOptions<unknown, undefined>["onPostRender"];
  /** The file's text selection, reported as line numbers and selected text. */
  readonly onSelectionChange?: (
    selection: { startLine: number; endLine: number; text: string } | null,
  ) => void;
  /** A preview's own wrap toggle; omitted follows the word wrap setting. */
  readonly wordWrap?: boolean;
}) {
  const resolvedTheme = useRenderedAppearance();
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const wordWrap = props.wordWrap ?? defaultWordWrap;
  const { text, onPostRender } = props;
  const wrapper = useRef<HTMLDivElement>(null);
  const onSelectionChangeStable = useStableCallback(
    (sel: { startLine: number; endLine: number; text: string } | null) => {
      props.onSelectionChange?.(sel);
    },
  );
  const [selection] = useState(() => new SourceSelection());
  // Engines whose Selection APIs can't see inside shadow roots still get line-level
  // reporting: pointer positions map to rows through their data-line attributes.
  const dragAnchorRef = useRef<{ line: number; x: number; y: number } | null>(null);
  const lineAtPoint = (x: number, y: number): number | null => {
    const root = wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const el =
      (
        root as
          | (ShadowRoot & { elementFromPoint?: (x: number, y: number) => Element | null })
          | null
      )?.elementFromPoint?.(x, y) ?? document.elementFromPoint(x, y);
    const row = el?.closest?.("[data-line]");
    const line = row ? Number(row.getAttribute("data-line")) : NaN;
    return Number.isFinite(line) ? line : null;
  };
  const trackDragStart = (x: number, y: number) => {
    const line = lineAtPoint(x, y);
    dragAnchorRef.current = line === null ? null : { line, x, y };
  };
  const trackDragEnd = useStableCallback((x: number, y: number) => {
    const anchor = dragAnchorRef.current;
    dragAnchorRef.current = null;
    if (anchor === null) return;
    const focus = lineAtPoint(x, y);
    const moved = Math.hypot(x - anchor.x, y - anchor.y) > 4;
    if (focus === null || (!moved && focus === anchor.line)) return;
    const startLine = Math.min(anchor.line, focus);
    const endLine = Math.max(anchor.line, focus);
    const lines = text.split("\n");
    onSelectionChangeStable({
      startLine,
      endLine,
      text: lines.slice(startLine - 1, endLine).join("\n"),
    });
  });
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- follows the document's selection, which only it reports
  useEffect(() => {
    const root = () => wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const report = () => {
      const range = selection.current(text);
      // A blind channel must not clear selections reported through other channels.
      if (range === undefined) return;
      if (range === null) {
        onSelectionChangeStable(null);
        return;
      }
      const startLine = text.slice(0, range.start).split("\n").length;
      const endLine = startLine + text.slice(range.start, range.end).split("\n").length - 1;
      onSelectionChangeStable({
        startLine,
        endLine,
        text: text.slice(range.start, range.end),
      });
    };
    const sync = () => {
      const shadowRoot = root();
      if (shadowRoot) selection.sync(shadowRoot, text);
      report();
    };
    // A drag that autoscrolls is usually released outside the preview.
    const release = (event: PointerEvent) => {
      const shadowRoot = root();
      if (shadowRoot) selection.release(shadowRoot, text);
      report();
      trackDragEnd(event.clientX, event.clientY);
    };
    document.addEventListener("selectionchange", sync);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    return () => {
      document.removeEventListener("selectionchange", sync);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
    };
  }, [selection, text, onSelectionChangeStable, trackDragEnd]);
  const reportLineSelection = (range: SelectedLineRange | null) => {
    if (range === null) {
      onSelectionChangeStable(null);
      return;
    }
    const { startLine, endLine } = normalizeFileCommentRange(range);
    const lines = text.split("\n");
    onSelectionChangeStable({
      startLine,
      endLine,
      text: lines.slice(startLine - 1, endLine).join("\n"),
    });
  };
  const copySelection = (event: ClipboardEvent<HTMLDivElement>) => {
    const root = event.currentTarget.querySelector("diffs-container")?.shadowRoot;
    const copied = root ? selection.copy(root, text) : undefined;
    if (copied === undefined) return;
    event.clipboardData.setData("text/plain", copied);
    event.preventDefault();
  };
  const drawSelection: NonNullable<typeof onPostRender> = (node, instance, phase) => {
    if (phase !== "unmount" && node.shadowRoot) selection.render(node.shadowRoot, text);
    return onPostRender?.(node, instance, phase);
  };
  return (
    <DiffWorkerPoolProvider>
      <div
        ref={wrapper}
        className="contents"
        onCopy={copySelection}
        onPointerDown={(event) => {
          selection.press(event.button !== 0 || event.shiftKey);
          trackDragStart(event.clientX, event.clientY);
        }}
        // Scrolling unmounts rows, and a selection made in the same task has not been reported yet.
        onScrollCapture={(event) => {
          const root = event.currentTarget.querySelector("diffs-container")?.shadowRoot;
          if (root) selection.sync(root, text);
        }}
      >
        <Virtualizer
          key={`${props.name}:${resolvedTheme}:${props.text.length}`}
          className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
          config={{ overscrollSize: 600, intersectionObserverMargin: 1200 }}
        >
          <File
            file={{
              name: props.name,
              contents: props.text,
              ...(props.cacheKey ? { cacheKey: props.cacheKey } : {}),
            }}
            options={{
              disableFileHeader: true,
              enableLineSelection: true,
              onLineSelectionChange: reportLineSelection,
              onLineSelectionEnd: reportLineSelection,
              overflow: wordWrap ? "wrap" : "scroll",
              theme: resolveDiffThemeName(resolvedTheme),
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              themeType: resolvedTheme,
              unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
              onPostRender: drawSelection,
            }}
            className="min-h-full"
          />
        </Virtualizer>
      </div>
    </DiffWorkerPoolProvider>
  );
}
