import type {
  CompletionReceiptCheckSource,
  CompletionReceiptSummary,
  ThreadId,
  TimestampFormat,
} from "@egresscode/contracts";
import { useGT } from "gt-react";
import { isHistoricalReceiptCheck } from "@egresscode/client-runtime/mission-control";
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  ShieldCheckIcon,
} from "lucide-react";

import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { formatShortTimestamp } from "~/timestampFormat";
import { DiffStatLabel } from "../chat/DiffStatLabel";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { ScrollArea } from "../ui/scroll-area";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface CompletionReceiptDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly receipt: CompletionReceiptSummary | null;
  readonly taskLabel?: string | null;
  readonly currentHeadSha?: string | null;
  readonly isWorkspaceChanged?: boolean;
  readonly timestampFormat?: TimestampFormat;
  readonly canReverify?: boolean;
  readonly isReverifying?: boolean;
  readonly onOpenFile?: (filePath: string) => void;
  readonly onOpenChildThread?: (childThreadId: ThreadId) => void;
  readonly onReverify?: () => void;
}

function formatCheckDuration(durationMs: number | undefined): string {
  if (durationMs === undefined) return "-";
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export function CompletionReceiptDrawer({
  open,
  onOpenChange,
  receipt,
  taskLabel,
  currentHeadSha,
  isWorkspaceChanged = false,
  timestampFormat = "locale",
  canReverify = true,
  isReverifying = false,
  onOpenFile,
  onOpenChildThread,
  onReverify,
}: CompletionReceiptDrawerProps) {
  const gt = useGT();
  const finalEditEpoch = receipt?.finalEditEpoch ?? 0;
  const checkLabel = (source: string, historical: boolean) =>
    historical ? gt("{check} · Historical", { check: source }) : source;
  const { copyToClipboard: copyBaseSha, isCopied: isBaseShaCopied } = useCopyToClipboard({
    target: namedClipboardTarget("base SHA"),
  });

  const sourceLabel = (source: CompletionReceiptCheckSource): string => {
    switch (source) {
      case "typecheck":
        return gt("Typecheck");
      case "lint":
        return gt("Lint");
      case "test":
        return gt("Tests");
      case "cargo":
        return gt("Cargo");
      case "verify_cmd":
        return gt("Task cmd");
    }
  };

  const statusLabel = (status: CompletionReceiptSummary["status"]): string => {
    switch (status) {
      case "passed":
        return gt("Passed");
      case "failed":
        return gt("Failed");
      case "partial":
        return gt("Partial");
    }
  };

  const isStale =
    receipt !== null &&
    Boolean(
      isWorkspaceChanged ||
      (currentHeadSha && receipt.headSha && currentHeadSha !== receipt.headSha),
    );
  const titleText = taskLabel || receipt?.checklistItemId || gt("Completion receipt");

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="right">
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-1.5 pe-8">
            {receipt ? (
              <Badge
                size="sm"
                variant={
                  receipt.status === "passed"
                    ? "success"
                    : receipt.status === "failed"
                      ? "error"
                      : "warning"
                }
              >
                {statusLabel(receipt.status)}
              </Badge>
            ) : null}
            {receipt?.ownerRole ? (
              <Badge size="sm" variant="secondary">
                {receipt.ownerRole}
              </Badge>
            ) : null}
            {isStale ? (
              <Badge size="sm" variant="warning">
                <AlertTriangleIcon aria-hidden="true" />
                {gt("Workspace changed since receipt")}
              </Badge>
            ) : null}
          </div>
          <SheetTitle>{titleText}</SheetTitle>
          {receipt ? (
            <SheetDescription>
              <span className="inline-flex flex-wrap items-center gap-2 text-xs">
                <span className="tabular-nums">
                  {gt("Completed {time}", {
                    time: formatShortTimestamp(receipt.completedAt, timestampFormat),
                  })}
                </span>
                {receipt.childThreadId && onOpenChildThread ? (
                  <Button
                    variant="link"
                    size="micro"
                    onClick={() => onOpenChildThread(receipt.childThreadId!)}
                  >
                    <ExternalLinkIcon aria-hidden="true" />
                    {gt("Open run thread")}
                  </Button>
                ) : null}
              </span>
            </SheetDescription>
          ) : null}
        </SheetHeader>

        {receipt ? (
          <ScrollArea className="min-h-0 flex-1">
            <div className="space-y-4 px-6 pb-6 text-xs">
              <div className="space-y-2 rounded-md border border-border/70 bg-muted/20 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{gt("Git snapshot")}</span>
                  <DiffStatLabel
                    additions={receipt.additions}
                    deletions={receipt.deletions}
                    layout="inline"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {receipt.baseSha ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant="outline"
                            size="micro"
                            aria-label={gt("Copy base SHA {sha}", {
                              sha: receipt.baseSha.slice(0, 7),
                            })}
                            onClick={() => copyBaseSha(receipt.baseSha!, undefined)}
                          />
                        }
                      >
                        <span className="font-mono">
                          {gt("base {sha}", { sha: receipt.baseSha.slice(0, 7) })}
                        </span>
                        {isBaseShaCopied ? (
                          <CheckIcon aria-hidden="true" />
                        ) : (
                          <CopyIcon aria-hidden="true" />
                        )}
                      </TooltipTrigger>
                      <TooltipPopup side="top">
                        {isBaseShaCopied
                          ? gt("Copied base SHA")
                          : gt("Base SHA {sha}", { sha: receipt.baseSha })}
                      </TooltipPopup>
                    </Tooltip>
                  ) : null}
                  {receipt.headSha ? (
                    <Badge size="sm" variant="outline">
                      <span className="font-mono">
                        {gt("head {sha}", { sha: receipt.headSha.slice(0, 7) })}
                      </span>
                    </Badge>
                  ) : null}
                </div>

                {receipt.files.length > 0 ? (
                  <div className="space-y-1 pt-1">
                    <span className="text-2xs font-medium text-muted-foreground">
                      {gt("Changed files ({count})", { count: String(receipt.files.length) })}
                    </span>
                    <ul className="max-h-40 space-y-0.5 overflow-y-auto">
                      {receipt.files.map((filePath) => (
                        <li key={filePath}>
                          <button
                            type="button"
                            disabled={!onOpenFile}
                            onClick={() => onOpenFile?.(filePath)}
                            className="flex w-full cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-1 text-left font-mono text-2xs text-foreground hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent"
                          >
                            <FileCodeIcon
                              className="size-3 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <MiddleTruncate value={filePath} showTitle={false} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="text-2xs text-muted-foreground">
                    {gt("No files recorded on this receipt.")}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{gt("Verification checks")}</span>
                  {onReverify ? (
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={!canReverify || isReverifying}
                      onClick={onReverify}
                    >
                      <ShieldCheckIcon aria-hidden="true" />
                      {gt("Re-verify now")}
                    </Button>
                  ) : null}
                </div>

                {finalEditEpoch > 0 &&
                receipt.checks.every((check) => isHistoricalReceiptCheck(check, finalEditEpoch)) ? (
                  <p className="text-muted-foreground">
                    {gt("No checks recorded after the final edit.")}
                  </p>
                ) : null}
                {receipt.checks.length > 0 ? (
                  <div className="overflow-hidden rounded-md border border-border/70">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{gt("Check")}</TableHead>
                          <TableHead>{gt("Exit")}</TableHead>
                          <TableHead>{gt("Diagnostics")}</TableHead>
                          <TableHead>{gt("Duration")}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {receipt.checks.map((check) => {
                          const historical = isHistoricalReceiptCheck(check, finalEditEpoch);
                          return (
                            <TableRow
                              key={`${check.source}:${check.editEpoch ?? ""}:${check.exitCode}:${check.errorCount}:${check.warningCount}:${check.durationMs ?? ""}:${check.summary ?? ""}`}
                            >
                              <TableCell className="whitespace-normal">
                                {checkLabel(sourceLabel(check.source), historical)}
                              </TableCell>
                              <TableCell>
                                <Badge
                                  size="sm"
                                  variant={
                                    historical
                                      ? "outline"
                                      : check.exitCode === 0
                                        ? "success"
                                        : "error"
                                  }
                                >
                                  <span className="font-mono">
                                    {gt("exit {code}", { code: String(check.exitCode) })}
                                  </span>
                                </Badge>
                              </TableCell>
                              <TableCell>
                                <span className="tabular-nums text-muted-foreground">
                                  {gt("{errors} errors, {warnings} warnings", {
                                    errors: String(check.errorCount),
                                    warnings: String(check.warningCount),
                                  })}
                                </span>
                              </TableCell>
                              <TableCell>
                                <span className="font-mono tabular-nums text-muted-foreground">
                                  {formatCheckDuration(check.durationMs)}
                                </span>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                ) : (
                  <p className="text-muted-foreground">
                    {gt("No check exit codes recorded on this receipt.")}
                  </p>
                )}

                {receipt.checks.some((check) => Boolean(check.summary)) ? (
                  <div className="space-y-1.5 pt-1">
                    {receipt.checks.map((check) =>
                      check.summary ? (
                        <div
                          key={`${check.source}:summary:${check.editEpoch ?? ""}:${check.exitCode}:${check.summary}`}
                          className="rounded-md border border-border/60 bg-muted/20 p-2"
                        >
                          <div className="mb-1 text-2xs font-medium text-foreground">
                            {checkLabel(
                              sourceLabel(check.source),
                              isHistoricalReceiptCheck(check, finalEditEpoch),
                            )}
                          </div>
                          <pre className="max-h-28 overflow-auto font-mono text-2xs whitespace-pre-wrap break-words text-muted-foreground">
                            {check.summary}
                          </pre>
                        </div>
                      ) : null,
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          </ScrollArea>
        ) : null}
      </SheetPopup>
    </Sheet>
  );
}
