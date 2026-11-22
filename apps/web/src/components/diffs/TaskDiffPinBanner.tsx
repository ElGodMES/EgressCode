import { useGT } from "gt-react";
import { CheckIcon, CopyIcon, PinIcon, PinOffIcon, ReceiptTextIcon } from "lucide-react";

import type { TaskPinDiffSelection } from "~/diffPanelStore";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Toggle } from "../ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface TaskDiffPinBannerProps {
  readonly selection: TaskPinDiffSelection;
  readonly totalUnscopedFiles?: number | null;
  readonly hasReceipt?: boolean;
  readonly onToggleIncludeAllFiles: (includeAll: boolean) => void;
  readonly onClearTaskPin: () => void;
  readonly onOpenReceipt?: () => void;
}

export function TaskDiffPinBanner({
  selection,
  totalUnscopedFiles,
  hasReceipt = false,
  onToggleIncludeAllFiles,
  onClearTaskPin,
  onOpenReceipt,
}: TaskDiffPinBannerProps) {
  const gt = useGT();
  const shortSha = selection.baseSha.slice(0, 7);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget("base SHA"),
  });
  const hiddenUnrelatedCount =
    !selection.includeAllWorkspaceFiles &&
    typeof totalUnscopedFiles === "number" &&
    totalUnscopedFiles > 0
      ? totalUnscopedFiles
      : 0;
  const scopedCountLabel =
    selection.files.length === 1
      ? gt("{count} scoped file", { count: "1" })
      : gt("{count} scoped files", { count: String(selection.files.length) });

  return (
    <div
      data-slot="task-diff-pin-banner"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/30 px-3 py-1.5 text-xs [-webkit-app-region:no-drag]"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <PinIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        <Badge size="sm" variant="info">
          {gt("Pinned task")}
        </Badge>
        {selection.taskLabel.length > 0 ? (
          <Tooltip>
            <TooltipTrigger
              render={<span className="max-w-56 truncate font-medium text-foreground" />}
            >
              {selection.taskLabel}
            </TooltipTrigger>
            <TooltipPopup side="top">{selection.taskLabel}</TooltipPopup>
          </Tooltip>
        ) : null}
        {selection.baseSha.length > 0 ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="outline"
                  size="micro"
                  aria-label={gt("Copy base SHA {sha}", { sha: shortSha })}
                  onClick={() => copyToClipboard(selection.baseSha, undefined)}
                />
              }
            >
              <span className="font-mono">{shortSha}</span>
              {isCopied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
            </TooltipTrigger>
            <TooltipPopup side="top">
              {isCopied ? gt("Copied base SHA") : gt("Pinned to {sha}", { sha: selection.baseSha })}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        <Badge size="sm" variant="secondary">
          {scopedCountLabel}
        </Badge>
        {hiddenUnrelatedCount > 0 ? (
          <span className="text-muted-foreground">
            {gt("{count} unrelated dirty hidden", { count: String(hiddenUnrelatedCount) })}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {hasReceipt && onOpenReceipt ? (
          <Button variant="ghost-muted" size="xs" onClick={onOpenReceipt}>
            <ReceiptTextIcon aria-hidden="true" />
            {gt("View receipt")}
          </Button>
        ) : null}
        <Toggle
          size="compact"
          variant="outline"
          pressed={selection.includeAllWorkspaceFiles}
          onPressedChange={(pressed) => onToggleIncludeAllFiles(Boolean(pressed))}
          aria-label={
            selection.includeAllWorkspaceFiles
              ? gt("Switch to scoped files only")
              : gt("Include all workspace files")
          }
        >
          <span className="px-1">
            {selection.includeAllWorkspaceFiles ? gt("All files") : gt("Scoped only")}
          </span>
        </Toggle>
        <Button variant="ghost-muted" size="xs" onClick={onClearTaskPin}>
          <PinOffIcon aria-hidden="true" />
          {gt("Show full workspace diff")}
        </Button>
      </div>
    </div>
  );
}
