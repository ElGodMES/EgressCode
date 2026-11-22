import {
  deriveChecklistDagState,
  type ChecklistDagReadiness,
  type DerivedChecklistDagItem,
} from "@egresscode/client-runtime/mission-control";
import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import type {
  CompletionReceiptSummary,
  EnvironmentId,
  OrchestrationV2ThreadScratchpadItem,
  ThreadId,
  TimestampFormat,
} from "@egresscode/contracts";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  CircleDotIcon,
  CircleIcon,
  CopyIcon,
  FileCodeIcon,
  FolderIcon,
  ReceiptTextIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { useDiffPanelSessionStore, useDiffPanelStore } from "~/diffPanelStore";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { CompletionReceiptDrawer } from "../../diffs/CompletionReceiptDrawer";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { MiddleTruncate } from "../../ui/middle-truncate";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

export interface MissionControlChecklistDagProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly checklist: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>;
  readonly receipts: ReadonlyArray<CompletionReceiptSummary>;
  readonly timestampFormat?: TimestampFormat;
  readonly onOpenFile?: (filePath: string) => void;
  readonly onOpenThread?: (childThreadId: ThreadId) => void;
}

function CopyableBaseShaChip({ baseSha }: { readonly baseSha: string }) {
  const gt = useGT();
  const shortSha = baseSha.slice(0, 7);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget("base SHA"),
  });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="outline"
            size="micro"
            aria-label={gt("Copy base SHA {sha}", { sha: shortSha })}
            onClick={() => copyToClipboard(baseSha, undefined)}
          />
        }
      >
        <span className="font-mono">{shortSha}</span>
        {isCopied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
      </TooltipTrigger>
      <TooltipPopup side="top">
        {isCopied ? gt("Copied base SHA") : gt("Base SHA {sha}", { sha: baseSha })}
      </TooltipPopup>
    </Tooltip>
  );
}

function ChecklistDagItemRow({
  dagItem,
  isHighlighted,
  registerRow,
  onJumpToDependency,
  onOpenFile,
  onVerifyDiff,
  onOpenReceipt,
}: {
  readonly dagItem: DerivedChecklistDagItem;
  readonly isHighlighted: boolean;
  readonly registerRow: (id: string, node: HTMLLIElement | null) => void;
  readonly onJumpToDependency: (dependencyId: string) => void;
  readonly onOpenFile: (filePath: string) => void;
  readonly onVerifyDiff: (dagItem: DerivedChecklistDagItem) => void;
  readonly onOpenReceipt: (dagItem: DerivedChecklistDagItem) => void;
}) {
  const gt = useGT();
  const [filesExpanded, setFilesExpanded] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const { item, readiness, blockingIds, receipt } = dagItem;
  const blockingSet = new Set(blockingIds);
  const files = item.files ?? [];
  const dependsOn = item.dependsOn ?? [];
  const hasDetails = Boolean(item.verifyCmd || item.acceptanceCriteria);
  const pinnableBaseSha = receipt?.baseSha ?? item.baseSha ?? null;

  const readinessLabel = (value: ChecklistDagReadiness): string => {
    switch (value) {
      case "ready":
        return gt("Ready");
      case "blocked":
        return gt("Blocked");
      case "in_progress":
        return gt("In progress");
      case "completed":
        return gt("Completed");
    }
  };

  const readinessVariant = (
    value: ChecklistDagReadiness,
  ): "info" | "warning" | "secondary" | "success" => {
    switch (value) {
      case "ready":
        return "info";
      case "blocked":
        return "warning";
      case "in_progress":
        return "secondary";
      case "completed":
        return "success";
    }
  };

  const receiptStatusLabel = (status: CompletionReceiptSummary["status"]): string => {
    switch (status) {
      case "passed":
        return gt("Passed");
      case "failed":
        return gt("Failed");
      case "partial":
        return gt("Partial");
    }
  };

  const receiptVariant = (
    status: CompletionReceiptSummary["status"],
  ): "success" | "error" | "warning" => {
    switch (status) {
      case "passed":
        return "success";
      case "failed":
        return "error";
      case "partial":
        return "warning";
    }
  };

  return (
    <li
      ref={(node) => registerRow(item.id, node)}
      data-checklist-item-id={item.id}
      data-highlighted={isHighlighted ? "true" : undefined}
      className={cn(
        "min-w-0 max-w-full rounded-md border border-transparent px-1.5 py-1 transition-colors motion-reduce:transition-none",
        isHighlighted && "border-primary/50 bg-primary/8 ring-1 ring-inset ring-primary/40",
      )}
    >
      <div className="flex min-w-0 items-start gap-1.5 text-xs leading-snug">
        {item.status === "completed" ? (
          <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
        ) : item.status === "in_progress" ? (
          <CircleDotIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
        ) : (
          <CircleIcon
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/70"
            aria-hidden="true"
          />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <Badge size="sm" variant={readinessVariant(readiness)}>
              {readinessLabel(readiness)}
            </Badge>
            {item.owner ? (
              <Badge size="sm" variant="secondary">
                {item.owner}
              </Badge>
            ) : null}
          </div>

          <span
            className={cn(
              "block min-w-0 break-words [overflow-wrap:anywhere]",
              item.status === "completed" && "text-foreground/80",
              item.status === "in_progress" && "font-medium text-foreground",
            )}
          >
            <span className="sr-only">{readinessLabel(readiness)}: </span>
            {item.text}
          </span>

          {dependsOn.length > 0 ? (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
              {dependsOn.map((depId) => {
                const isBlocking = blockingSet.has(depId);
                return (
                  <Tooltip key={depId}>
                    <TooltipTrigger
                      render={
                        <Badge
                          size="sm"
                          variant={isBlocking ? "warning" : "outline"}
                          render={
                            <button
                              type="button"
                              aria-label={gt("Jump to dependency {depId}", { depId })}
                              onClick={() => onJumpToDependency(depId)}
                            />
                          }
                        />
                      }
                    >
                      <ArrowLeftIcon aria-hidden="true" />
                      <span className="font-mono">{depId}</span>
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      {isBlocking
                        ? gt("Blocked by {depId}. Click to highlight.", { depId })
                        : gt("Depends on {depId} (completed). Click to highlight.", { depId })}
                    </TooltipPopup>
                  </Tooltip>
                );
              })}
            </div>
          ) : null}

          {item.root || item.baseSha || files.length > 0 || hasDetails ? (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
              {item.root ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground" />
                    }
                  >
                    <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
                    <MiddleTruncate value={item.root} showTitle={false} className="min-w-0" />
                  </TooltipTrigger>
                  <TooltipPopup side="top">{item.root}</TooltipPopup>
                </Tooltip>
              ) : null}

              {item.baseSha ? <CopyableBaseShaChip baseSha={item.baseSha} /> : null}

              {files.length > 0 ? (
                <Button
                  variant="ghost-muted"
                  size="micro"
                  aria-expanded={filesExpanded}
                  onClick={() => setFilesExpanded(!filesExpanded)}
                >
                  <FileCodeIcon aria-hidden="true" />
                  <span>{gt("Files ({count})", { count: String(files.length) })}</span>
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={cn(
                      "transition-transform motion-reduce:transition-none",
                      !filesExpanded && "-rotate-90",
                    )}
                  />
                </Button>
              ) : null}

              {hasDetails ? (
                <Button
                  variant="ghost-muted"
                  size="micro"
                  aria-expanded={detailsExpanded}
                  onClick={() => setDetailsExpanded(!detailsExpanded)}
                >
                  <span>{gt("Criteria")}</span>
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={cn(
                      "transition-transform motion-reduce:transition-none",
                      !detailsExpanded && "-rotate-90",
                    )}
                  />
                </Button>
              ) : null}
            </div>
          ) : null}

          {filesExpanded && files.length > 0 ? (
            <div className="flex min-w-0 max-w-full flex-wrap gap-1 pt-0.5">
              {files.map((filePath) => (
                <Tooltip key={filePath}>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        onClick={() => onOpenFile(filePath)}
                        className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded border border-border/60 bg-background/70 px-1.5 py-0.5 font-mono text-2xs text-foreground hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      />
                    }
                  >
                    <FileCodeIcon
                      className="size-3 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <MiddleTruncate value={filePath} showTitle={false} className="min-w-0" />
                  </TooltipTrigger>
                  <TooltipPopup side="top">{filePath}</TooltipPopup>
                </Tooltip>
              ))}
            </div>
          ) : null}

          {detailsExpanded && hasDetails ? (
            <div className="min-w-0 max-w-full space-y-1 rounded border border-border/60 bg-muted/25 p-1.5 text-2xs">
              {item.verifyCmd ? (
                <div className="min-w-0 space-y-0.5">
                  <div className="font-medium text-muted-foreground">{gt("Verify command")}</div>
                  <code className="block max-w-full font-mono text-2xs break-words [overflow-wrap:anywhere] whitespace-pre-wrap text-foreground">
                    {item.verifyCmd}
                  </code>
                </div>
              ) : null}
              {item.acceptanceCriteria ? (
                <div className="min-w-0 space-y-0.5">
                  <div className="font-medium text-muted-foreground">
                    {gt("Acceptance criteria")}
                  </div>
                  <p className="max-w-full break-words whitespace-pre-wrap text-foreground">
                    {item.acceptanceCriteria}
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}

          {receipt !== null ? (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 pt-0.5">
              <Badge size="sm" variant={receiptVariant(receipt.status)}>
                {gt("Receipt: {status}", { status: receiptStatusLabel(receipt.status) })}
              </Badge>
              {pinnableBaseSha !== null ? (
                <Button variant="outline" size="micro" onClick={() => onVerifyDiff(dagItem)}>
                  <ShieldCheckIcon aria-hidden="true" />
                  <span>{gt("Verify This Diff")}</span>
                </Button>
              ) : null}
              <Button variant="ghost-muted" size="micro" onClick={() => onOpenReceipt(dagItem)}>
                <ReceiptTextIcon aria-hidden="true" />
                <span>{gt("Receipt")}</span>
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </li>
  );
}

export function MissionControlChecklistDag({
  environmentId,
  threadId,
  checklist,
  receipts,
  timestampFormat = "locale",
  onOpenFile,
  onOpenThread,
}: MissionControlChecklistDagProps) {
  const gt = useGT();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [activeReceiptItem, setActiveReceiptItem] = useState<DerivedChecklistDagItem | null>(null);

  if (checklist.length === 0) return null;

  const dagItems = deriveChecklistDagState(checklist, receipts);
  const completedCount = checklist.filter((item) => item.status === "completed").length;

  const registerRow = (id: string, node: HTMLLIElement | null) => {
    if (node) {
      rowRefs.current.set(id, node);
    } else {
      rowRefs.current.delete(id);
    }
  };

  const handleJumpToDependency = (dependencyId: string) => {
    const target = rowRefs.current.get(dependencyId);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    setHighlightedId(dependencyId);
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedId((current) => (current === dependencyId ? null : current));
      highlightTimerRef.current = null;
    }, 2000);
  };

  const handleOpenFile = (filePath: string) => {
    if (onOpenFile) {
      onOpenFile(filePath);
      return;
    }
    useRightPanelStore.getState().openFile(threadRef, filePath);
  };

  const handleVerifyDiff = (dagItem: DerivedChecklistDagItem) => {
    const baseSha = dagItem.receipt?.baseSha ?? dagItem.item.baseSha;
    if (!baseSha) return;
    const files =
      dagItem.receipt && dagItem.receipt.files.length > 0
        ? [...dagItem.receipt.files]
        : [...(dagItem.item.files ?? [])];
    useDiffPanelStore.getState().selectTaskPin(threadRef, {
      checklistItemId: dagItem.item.id,
      taskLabel: dagItem.item.text,
      baseSha,
      files,
      ...(dagItem.item.root ? { root: dagItem.item.root } : {}),
      ...(dagItem.item.verifyCmd ? { verifyCmd: dagItem.item.verifyCmd } : {}),
      ...(dagItem.receipt ? { receiptId: dagItem.receipt.id } : {}),
    });
    useDiffPanelSessionStore.getState().requestVerifyDiff(threadRef);
    useRightPanelStore.getState().open(threadRef, "diff");
  };

  return (
    <div data-slot="mission-control-checklist-dag" className="min-w-0 max-w-full space-y-1">
      <div className="flex min-w-0 items-center justify-between gap-1 text-xs font-medium text-foreground/90">
        <span className="truncate">{gt("Checklist")}</span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {completedCount}/{checklist.length}
        </span>
      </div>

      <ul aria-label={gt("Thread checklist")} className="min-w-0 max-w-full space-y-1">
        {dagItems.map((dagItem) => (
          <ChecklistDagItemRow
            key={dagItem.item.id}
            dagItem={dagItem}
            isHighlighted={highlightedId === dagItem.item.id}
            registerRow={registerRow}
            onJumpToDependency={handleJumpToDependency}
            onOpenFile={handleOpenFile}
            onVerifyDiff={handleVerifyDiff}
            onOpenReceipt={setActiveReceiptItem}
          />
        ))}
      </ul>

      <CompletionReceiptDrawer
        open={activeReceiptItem !== null && activeReceiptItem.receipt !== null}
        onOpenChange={(open) => {
          if (!open) setActiveReceiptItem(null);
        }}
        receipt={activeReceiptItem?.receipt ?? null}
        taskLabel={activeReceiptItem?.item.text ?? null}
        timestampFormat={timestampFormat}
        onOpenFile={handleOpenFile}
        {...(onOpenThread ? { onOpenChildThread: onOpenThread } : {})}
        {...(activeReceiptItem &&
        (activeReceiptItem.receipt?.baseSha ?? activeReceiptItem.item.baseSha)
          ? {
              onReverify: () => {
                const target = activeReceiptItem;
                setActiveReceiptItem(null);
                handleVerifyDiff(target);
              },
            }
          : {})}
      />
    </div>
  );
}
