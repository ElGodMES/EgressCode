import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectReadFileSliceResult,
  type ScopedThreadRef,
} from "@egresscode/contracts";
import type { ParsedEcWsReadSlice } from "@egresscode/client-runtime/work-log/ec-ws-read-slices";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon, FileCode2Icon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { openInEditorMenuLabel } from "../../editorLabels";
import { useOpenInPreferredEditor, usePreferredEditor } from "../../editorPreferences";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { useInitialOutputReady } from "./timelineRowContext";

const MAX_VISIBLE_CHIPS = 6;

function stopRowToggle(event: { stopPropagation: () => void }) {
  event.stopPropagation();
}

function splitChipDisplayPath(displayPath: string): {
  readonly dirPrefix: string;
  readonly fileName: string;
} {
  const lastSlash = displayPath.lastIndexOf("/");
  if (lastSlash < 0) {
    return { dirPrefix: "", fileName: displayPath };
  }
  return {
    dirPrefix: displayPath.slice(0, lastSlash + 1),
    fileName: displayPath.slice(lastSlash + 1),
  };
}

function joinWorkspaceTargetPath(cwd: string, relativePath: string): string {
  const normalizedRel = relativePath.replace(/^[/\\]+/, "");
  if (!normalizedRel) return cwd;
  const useBackslash = cwd.includes("\\") && !cwd.includes("/");
  const separator = useBackslash ? "\\" : "/";
  const trimmedCwd = cwd.replace(/[/\\]+$/, "");
  const formattedRel = useBackslash
    ? normalizedRel.replaceAll("/", "\\")
    : normalizedRel.replaceAll("\\", "/");
  return `${trimmedCwd}${separator}${formattedRel}`;
}

function normalizeWorkspaceRoot(value: string): string {
  let normalized = value.trim().replaceAll("\\", "/");
  if (!normalized) return "";
  while (normalized.length > 1 && normalized.endsWith("/") && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  if (/^[A-Za-z]:(?:\/|$)/.test(normalized)) {
    normalized = `${normalized[0]!.toLowerCase()}${normalized.slice(1)}`;
  }
  return normalized;
}

function workspaceRootsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const normalizedA = normalizeWorkspaceRoot(a);
  const normalizedB = normalizeWorkspaceRoot(b);
  return normalizedA.length > 0 && normalizedA === normalizedB;
}

interface EcWsReadSlicePreviewProps {
  readonly slices: ReadonlyArray<ParsedEcWsReadSlice>;
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly workspaceRoot?: string | null | undefined;
  readonly resolvedTheme: "light" | "dark";
  readonly toolCallTimestampMs: number | undefined;
  readonly isGuestView?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly onContentReady?: (() => void) | undefined;
}

export function EcWsReadSlicePreview({
  slices,
  environmentId,
  threadRef,
  workspaceRoot,
  resolvedTheme,
  toolCallTimestampMs,
  isGuestView = false,
  onOpenChange,
  onContentReady,
}: EcWsReadSlicePreviewProps) {
  const gt = useGT();
  const previewPanelId = useId();
  const [activeSliceKey, setActiveSliceKey] = useState<string | null>(null);
  const [showAllChips, setShowAllChips] = useState(false);

  const activeSlice =
    activeSliceKey === null ? null : (slices.find((slice) => slice.key === activeSliceKey) ?? null);
  const visibleSlices =
    showAllChips || slices.length <= MAX_VISIBLE_CHIPS
      ? slices
      : slices.slice(0, MAX_VISIBLE_CHIPS);
  const hiddenChipCount = slices.length - visibleSlices.length;

  const toggleSlice = (sliceKey: string) => {
    const nextKey = activeSliceKey === sliceKey ? null : sliceKey;
    const wasOpen = activeSlice !== null;
    const willBeOpen = nextKey !== null;
    setActiveSliceKey(nextKey);
    if (wasOpen !== willBeOpen) {
      onOpenChange?.(willBeOpen);
    }
  };

  return (
    <div
      className="ms-7 mt-1 cursor-auto space-y-1.5"
      onClick={stopRowToggle}
      onPointerDown={stopRowToggle}
    >
      <div className="flex flex-wrap items-center gap-1">
        {visibleSlices.map((slice) => {
          const isSelected = activeSlice?.key === slice.key;
          const { dirPrefix, fileName } = splitChipDisplayPath(slice.displayPath);
          return (
            <Tooltip key={slice.key}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    dir="ltr"
                    aria-expanded={isSelected}
                    aria-controls={previewPanelId}
                    aria-label={gt("Preview {label}", { label: slice.chipLabel })}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleSlice(slice.key);
                    }}
                    onKeyDown={stopRowToggle}
                    className={cn(
                      "inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      isSelected
                        ? "border-primary/45 bg-primary/10 text-foreground"
                        : "border-border/70 bg-secondary/50 text-secondary-label hover:border-border hover:bg-secondary/80 dark:bg-input/25 dark:hover:bg-input/40",
                    )}
                  />
                }
              >
                <PierreEntryIcon
                  pathValue={slice.displayPath}
                  kind="file"
                  theme={resolvedTheme}
                  className="size-3 shrink-0"
                />
                <span className="flex min-w-0 items-baseline overflow-hidden font-mono text-2xs leading-tight">
                  {dirPrefix ? (
                    <span className="min-w-0 shrink truncate text-muted-foreground/80">
                      {dirPrefix}
                    </span>
                  ) : null}
                  <span className="max-w-[min(16rem,65%)] shrink-0 truncate font-medium text-foreground/90">
                    {fileName}
                  </span>
                  {slice.chipSuffix ? (
                    <span className="shrink-0 text-muted-foreground">{slice.chipSuffix}</span>
                  ) : null}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top" variant="code">
                <span dir="ltr">{slice.chipLabel}</span>
              </TooltipPopup>
            </Tooltip>
          );
        })}
        {hiddenChipCount > 0 ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setShowAllChips(true);
            }}
            onKeyDown={stopRowToggle}
            className="inline-flex shrink-0 cursor-pointer items-center rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 font-mono text-2xs leading-tight text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {gt("+{count} more", { count: hiddenChipCount })}
          </button>
        ) : null}
      </div>

      {activeSlice !== null ? (
        <EcWsReadSlicePanel
          key={activeSlice.key}
          panelId={previewPanelId}
          slice={activeSlice}
          environmentId={environmentId}
          threadRef={threadRef}
          workspaceRoot={workspaceRoot}
          resolvedTheme={resolvedTheme}
          toolCallTimestampMs={toolCallTimestampMs}
          isGuestView={isGuestView}
          onContentReady={onContentReady}
        />
      ) : null}
    </div>
  );
}

interface EcWsReadSlicePanelProps {
  readonly panelId: string;
  readonly slice: ParsedEcWsReadSlice;
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly workspaceRoot?: string | null | undefined;
  readonly resolvedTheme: "light" | "dark";
  readonly toolCallTimestampMs: number | undefined;
  readonly isGuestView: boolean;
  readonly onContentReady?: (() => void) | undefined;
}

function EcWsReadSlicePanel({
  panelId,
  slice,
  environmentId,
  threadRef,
  workspaceRoot,
  resolvedTheme,
  toolCallTimestampMs,
  isGuestView,
  onContentReady,
}: EcWsReadSlicePanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const fileAccess = useFilesystemReadAccess(isGuestView ? null : environmentId, messages);

  if (isGuestView || (!fileAccess.isPending && !fileAccess.canReadFiles)) {
    return (
      <SlicePreviewCardShell
        panelId={panelId}
        headerPath={slice.displayPath}
        headerLabel={slice.chipLabel}
        resolvedTheme={resolvedTheme}
      >
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {fileAccess.error ?? gt("Connect with file access to preview current disk contents.")}
        </p>
      </SlicePreviewCardShell>
    );
  }

  if (fileAccess.isPending) {
    return (
      <SlicePreviewCardShell
        panelId={panelId}
        headerPath={slice.displayPath}
        headerLabel={slice.chipLabel}
        resolvedTheme={resolvedTheme}
        busy
      >
        <p className="px-3 py-2 text-xs text-muted-foreground">
          <T>Loading preview...</T>
        </p>
      </SlicePreviewCardShell>
    );
  }

  if (slice.cwd === null) {
    return (
      <SlicePreviewCardShell
        panelId={panelId}
        headerPath={slice.displayPath}
        headerLabel={slice.chipLabel}
        resolvedTheme={resolvedTheme}
      >
        <p className="px-3 py-2 text-xs text-muted-foreground">
          <T>Source worktree or file is no longer available on disk.</T>
        </p>
      </SlicePreviewCardShell>
    );
  }

  return (
    <EcWsReadSliceQueryBody
      panelId={panelId}
      slice={slice}
      cwd={slice.cwd}
      environmentId={environmentId}
      threadRef={threadRef}
      workspaceRoot={workspaceRoot}
      resolvedTheme={resolvedTheme}
      toolCallTimestampMs={toolCallTimestampMs}
      onContentReady={onContentReady}
    />
  );
}

interface EcWsReadSliceQueryBodyProps {
  readonly panelId: string;
  readonly slice: ParsedEcWsReadSlice;
  readonly cwd: string;
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly workspaceRoot?: string | null | undefined;
  readonly resolvedTheme: "light" | "dark";
  readonly toolCallTimestampMs: number | undefined;
  readonly onContentReady?: (() => void) | undefined;
}

function EcWsReadSliceQueryBody({
  panelId,
  slice,
  cwd,
  environmentId,
  threadRef,
  workspaceRoot,
  resolvedTheme,
  toolCallTimestampMs,
  onContentReady,
}: EcWsReadSliceQueryBodyProps) {
  const gt = useGT();
  const messages = useMessages();
  const queryAtom = projectEnvironment.readFileSlice({
    environmentId,
    input: {
      cwd,
      path: slice.rawPath,
      ...(slice.startLine !== undefined ? { startLine: slice.startLine } : {}),
      ...(slice.endLine !== undefined ? { endLine: slice.endLine } : {}),
      ...(slice.maxLines !== undefined ? { maxLines: slice.maxLines } : {}),
      ...(slice.symbol !== undefined ? { symbol: slice.symbol } : {}),
      ...(slice.contextLines !== undefined ? { contextLines: slice.contextLines } : {}),
      ...(toolCallTimestampMs !== undefined ? { toolCallTimestampMs } : {}),
    },
  });
  const query = useEnvironmentQuery(queryAtom, messages);
  useInitialOutputReady(query.isPending, onContentReady);

  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const availableEditors = serverConfig?.availableEditors ?? [];
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [preferredEditor] = usePreferredEditor(availableEditors);
  const openInPreferredEditor = useOpenInPreferredEditor(environmentId, availableEditors, cwd);
  const { copyToClipboard, isCopied } = useCopyToClipboard({ timeout: 1200 });

  const result: ProjectReadFileSliceResult | null = query.data;
  const isLoading = query.isPending && result === null;
  const headerPath = result?.resolvedRelativePath || slice.displayPath;
  const hasContentRange =
    result !== null && result.endLine >= result.startLine && result.endLine > 0;
  const headerLabel =
    result === null
      ? slice.chipLabel
      : hasContentRange
        ? `${headerPath}:${result.startLine}-${result.endLine}`
        : result.status === "ok" && result.totalLines > 0
          ? `${headerPath}:${result.startLine}`
          : headerPath;
  const canCopy = result !== null && result.status === "ok" && hasContentRange;
  const canOpenTarget = result !== null && result.exists && result.resolvedRelativePath.length > 0;
  const targetLine = result?.status === "ok" ? result.startLine : 1;
  const hasHostEditor = canOperateHost && availableEditors.length > 0;
  const canOpenInFiles = threadRef !== null && workspaceRootsMatch(cwd, workspaceRoot);
  const showFreshnessBadge = result !== null && result.exists;
  const showModifiedBadge =
    result !== null && (result.modifiedSinceRead || result.status === "past_eof");
  const clampedLine =
    result !== null && result.clampedToEof
      ? result.endLine > 0
        ? result.endLine
        : result.totalLines
      : null;

  const handleOpenInEditor = () => {
    if (!canOpenTarget || !result) return;
    const fullTargetPath = joinWorkspaceTargetPath(cwd, result.resolvedRelativePath);
    void openInPreferredEditor(`${fullTargetPath}:${targetLine}`);
  };

  const handleOpenInFiles = () => {
    if (!canOpenTarget || !canOpenInFiles || !result || !threadRef) return;
    useRightPanelStore.getState().openFile(threadRef, result.resolvedRelativePath, targetLine);
  };

  const badges = (
    <>
      {showFreshnessBadge ? (
        showModifiedBadge ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning" />
              }
            >
              <T>Modified since read</T>
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>This file changed on disk after the agent read it.</T>
            </TooltipPopup>
          </Tooltip>
        ) : (
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
            <T>Current file on disk</T>
          </span>
        )
      ) : null}
      {clampedLine !== null ? (
        <span className="shrink-0 text-2xs text-muted-foreground">
          {gt("Clamped to line {line}", { line: clampedLine })}
        </span>
      ) : null}
    </>
  );

  const actions = (
    <div className="flex shrink-0 items-center gap-1">
      {canCopy && result ? (
        <Button
          type="button"
          variant="ghost-muted"
          size="micro"
          onClick={(event) => {
            event.stopPropagation();
            copyToClipboard(result.contents, undefined);
          }}
          onKeyDown={stopRowToggle}
        >
          {isCopied ? (
            <>
              <CheckIcon className="size-3" aria-hidden />
              <T>Copied</T>
            </>
          ) : (
            <>
              <CopyIcon className="size-3" aria-hidden />
              <T>Copy</T>
            </>
          )}
        </Button>
      ) : null}
      {canOpenTarget && hasHostEditor ? (
        <Button
          type="button"
          variant="ghost-muted"
          size="micro"
          onClick={(event) => {
            event.stopPropagation();
            handleOpenInEditor();
          }}
          onKeyDown={stopRowToggle}
        >
          <ExternalLinkIcon className="size-3" aria-hidden />
          {openInEditorMenuLabel(preferredEditor, messages)}
        </Button>
      ) : null}
      {canOpenTarget && !hasHostEditor && canOpenInFiles ? (
        <Button
          type="button"
          variant="ghost-muted"
          size="micro"
          onClick={(event) => {
            event.stopPropagation();
            handleOpenInFiles();
          }}
          onKeyDown={stopRowToggle}
        >
          <FileCode2Icon className="size-3" aria-hidden />
          <T>Open file</T>
        </Button>
      ) : null}
      {canOpenTarget && hasHostEditor && canOpenInFiles ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-micro"
                aria-label={gt("Open in Files")}
                onClick={(event) => {
                  event.stopPropagation();
                  handleOpenInFiles();
                }}
                onKeyDown={stopRowToggle}
              />
            }
          >
            <FileCode2Icon className="size-3" aria-hidden />
          </TooltipTrigger>
          <TooltipPopup side="top">{gt("Open in Files")}</TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );

  return (
    <SlicePreviewCardShell
      panelId={panelId}
      headerPath={headerPath}
      headerLabel={headerLabel}
      resolvedTheme={resolvedTheme}
      badges={badges}
      actions={actions}
      busy={isLoading}
    >
      {isLoading ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          <T>Loading preview...</T>
        </p>
      ) : query.error !== null && result === null ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">{query.error}</p>
      ) : result === null ? null : (
        <SliceResultBody result={result} slice={slice} />
      )}
    </SlicePreviewCardShell>
  );
}

function SliceResultBody({
  result,
  slice,
}: {
  readonly result: ProjectReadFileSliceResult;
  readonly slice: ParsedEcWsReadSlice;
}) {
  const gt = useGT();

  if (result.status === "missing_root" || result.status === "missing_file") {
    return (
      <p className="px-3 py-2 text-xs text-muted-foreground">
        <T>Source worktree or file is no longer available on disk.</T>
      </p>
    );
  }
  if (result.status === "binary_file") {
    return (
      <p className="px-3 py-2 text-xs text-muted-foreground">
        <T>Binary file: text preview unavailable.</T>
      </p>
    );
  }
  if (result.status === "too_large") {
    return (
      <p className="px-3 py-2 text-xs text-muted-foreground">
        <T>File exceeds the inline preview size limit.</T>
      </p>
    );
  }
  if (result.status === "symbol_not_found") {
    return (
      <p className="px-3 py-2 text-xs text-muted-foreground">
        {gt('Symbol "{symbol}" was not found in the current file.', {
          symbol: slice.symbol ?? "",
        })}
      </p>
    );
  }
  if (result.status === "past_eof") {
    return (
      <p className="px-3 py-2 text-xs text-muted-foreground">
        {gt("Requested lines are past the end of the current file ({total} lines).", {
          total: result.totalLines,
        })}
      </p>
    );
  }
  if (result.totalLines === 0) {
    return (
      <p className="px-3 py-2 text-xs text-muted-foreground">
        <T>File is empty.</T>
      </p>
    );
  }
  if (result.endLine < result.startLine || result.endLine === 0) {
    return null;
  }

  const lines = result.contents.split("\n");
  return (
    <>
      <div
        dir="ltr"
        className="max-h-72 overflow-auto font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed"
      >
        <table className="w-full border-collapse">
          <tbody>
            {lines.map((lineText, index) => {
              const lineNumber = result.startLine + index;
              return (
                <tr key={lineNumber} className="align-top">
                  <td
                    aria-hidden="true"
                    className="w-[1%] select-none whitespace-nowrap border-r border-border/40 px-2.5 py-0 text-right tabular-nums text-muted-foreground/70"
                  >
                    {lineNumber}
                  </td>
                  <td className="select-text whitespace-pre px-2.5 py-0 text-foreground/90">
                    {lineText.length > 0 ? lineText : "\u00A0"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {result.truncated ? (
        <p className="border-t border-border/50 px-2.5 py-1 text-2xs text-muted-foreground">
          <T>Preview truncated to fit inline size limit.</T>
        </p>
      ) : null}
    </>
  );
}

function SlicePreviewCardShell({
  panelId,
  headerPath,
  headerLabel,
  resolvedTheme,
  badges,
  actions,
  busy = false,
  children,
}: {
  readonly panelId: string;
  readonly headerPath: string;
  readonly headerLabel: string;
  readonly resolvedTheme: "light" | "dark";
  readonly badges?: ReactNode;
  readonly actions?: ReactNode;
  readonly busy?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div
      id={panelId}
      dir="ltr"
      aria-busy={busy || undefined}
      className="overflow-hidden rounded-lg border border-border/70 bg-secondary/70 text-start dark:bg-input/32"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-2.5 py-1.5 select-none">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <PierreEntryIcon
            pathValue={headerPath}
            kind="file"
            theme={resolvedTheme}
            className="size-3.5 shrink-0"
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  dir="ltr"
                  className="min-w-0 truncate font-mono text-2xs font-medium text-foreground/90"
                />
              }
            >
              {headerLabel}
            </TooltipTrigger>
            <TooltipPopup side="top" variant="code">
              <span dir="ltr">{headerLabel}</span>
            </TooltipPopup>
          </Tooltip>
          {badges}
        </div>
        {actions}
      </div>
      {children}
    </div>
  );
}
