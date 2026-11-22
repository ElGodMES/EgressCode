import { formatDiagnosticLocation } from "@egresscode/client-runtime/mission-control";
import type {
  ReviewDiagnosticItem,
  ReviewDiagnosticSeverity,
  ReviewDiagnosticSource,
} from "@egresscode/contracts";
import { useGT } from "gt-react";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ChevronUpIcon,
  FileCodeIcon,
  InfoIcon,
} from "lucide-react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { ScrollArea } from "../ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export type DiagnosticSeverityFilter = "all" | ReviewDiagnosticSeverity;

export interface DiffDiagnosticsDrawerProps {
  readonly diagnostics: ReadonlyArray<ReviewDiagnosticItem>;
  readonly truncated?: boolean;
  readonly severityFilter: DiagnosticSeverityFilter;
  readonly sourceFilter: ReviewDiagnosticSource | null;
  readonly diffFilePaths: ReadonlySet<string>;
  readonly onSeverityFilterChange: (severity: DiagnosticSeverityFilter) => void;
  readonly onSourceFilterChange: (source: ReviewDiagnosticSource | null) => void;
  readonly onOpenFile: (filePath: string, line?: number) => void;
  readonly onShowInDiff?: (filePath: string) => void;
  readonly onClose: () => void;
}

const DEFAULT_SOURCES: ReadonlyArray<ReviewDiagnosticSource> = ["typecheck", "lint", "test"];

export function DiffDiagnosticsDrawer({
  diagnostics,
  truncated = false,
  severityFilter,
  sourceFilter,
  diffFilePaths,
  onSeverityFilterChange,
  onSourceFilterChange,
  onOpenFile,
  onShowInDiff,
  onClose,
}: DiffDiagnosticsDrawerProps) {
  const gt = useGT();

  const sourceLabel = (source: ReviewDiagnosticSource): string => {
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

  const errorCount = diagnostics.filter((item) => item.severity === "error").length;
  const warningCount = diagnostics.filter((item) => item.severity === "warning").length;

  const availableSources: Array<ReviewDiagnosticSource> = [...DEFAULT_SOURCES];
  for (const item of diagnostics) {
    if (!availableSources.includes(item.source)) {
      availableSources.push(item.source);
    }
  }
  if (sourceFilter !== null && !availableSources.includes(sourceFilter)) {
    availableSources.push(sourceFilter);
  }

  const filteredDiagnostics = diagnostics.filter((item) => {
    if (severityFilter !== "all" && item.severity !== severityFilter) return false;
    if (sourceFilter !== null && item.source !== sourceFilter) return false;
    return true;
  });

  const hasActiveFilter = severityFilter !== "all" || sourceFilter !== null;

  return (
    <section
      data-slot="diff-diagnostics-drawer"
      aria-label={gt("Verification diagnostics")}
      className="flex shrink-0 flex-col border-b border-border/70 bg-muted/15 text-xs [-webkit-app-region:no-drag]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium tabular-nums text-foreground">
            {gt("{errors} errors, {warnings} warnings", {
              errors: String(errorCount),
              warnings: String(warningCount),
            })}
          </span>
          {truncated ? (
            <Badge size="sm" variant="warning">
              {gt("Truncated")}
            </Badge>
          ) : null}
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label={gt("Filter diagnostics by severity")}
          >
            <Button
              size="micro"
              variant={severityFilter === "all" ? "secondary" : "ghost-muted"}
              aria-pressed={severityFilter === "all"}
              onClick={() => onSeverityFilterChange("all")}
            >
              {gt("All")}
            </Button>
            <Button
              size="micro"
              variant={severityFilter === "error" ? "secondary" : "ghost-muted"}
              aria-pressed={severityFilter === "error"}
              onClick={() => onSeverityFilterChange("error")}
            >
              {gt("Errors")}
            </Button>
            <Button
              size="micro"
              variant={severityFilter === "warning" ? "secondary" : "ghost-muted"}
              aria-pressed={severityFilter === "warning"}
              onClick={() => onSeverityFilterChange("warning")}
            >
              {gt("Warnings")}
            </Button>
          </div>
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label={gt("Filter diagnostics by source")}
          >
            <Button
              size="micro"
              variant={sourceFilter === null ? "secondary" : "ghost-muted"}
              aria-pressed={sourceFilter === null}
              onClick={() => onSourceFilterChange(null)}
            >
              {gt("All sources")}
            </Button>
            {availableSources.map((source) => (
              <Button
                key={source}
                size="micro"
                variant={sourceFilter === source ? "secondary" : "ghost-muted"}
                aria-pressed={sourceFilter === source}
                onClick={() => onSourceFilterChange(sourceFilter === source ? null : source)}
              >
                {sourceLabel(source)}
              </Button>
            ))}
          </div>
          {hasActiveFilter ? (
            <Button
              variant="ghost-muted"
              size="micro"
              onClick={() => {
                onSeverityFilterChange("all");
                onSourceFilterChange(null);
              }}
            >
              {gt("Reset filters")}
            </Button>
          ) : null}
        </div>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt("Collapse diagnostics")}
                onClick={onClose}
              />
            }
          >
            <ChevronUpIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipPopup side="top">{gt("Collapse diagnostics")}</TooltipPopup>
        </Tooltip>
      </div>

      <ScrollArea className="max-h-56">
        {diagnostics.length === 0 ? (
          <p className="px-3 py-2.5 text-xs text-muted-foreground">
            {gt("All verification checks passed with no diagnostics.")}
          </p>
        ) : filteredDiagnostics.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
            <p className="text-xs text-muted-foreground">
              {gt("No diagnostics match the current filter.")}
            </p>
            {hasActiveFilter ? (
              <Button
                variant="ghost-muted"
                size="xs"
                onClick={() => {
                  onSeverityFilterChange("all");
                  onSourceFilterChange(null);
                }}
              >
                {gt("Reset filters")}
              </Button>
            ) : null}
          </div>
        ) : (
          <ul className="divide-y divide-border/50" aria-label={gt("Diagnostics list")}>
            {filteredDiagnostics.map((diagnostic) => {
              const location = formatDiagnosticLocation(diagnostic);
              const hasFile = diagnostic.file.length > 0;
              const isInDiff = hasFile && diffFilePaths.has(diagnostic.file);

              return (
                <li
                  key={diagnostic.id}
                  className="flex items-start gap-2 px-2 py-1 hover:bg-muted/40"
                >
                  <button
                    type="button"
                    disabled={!hasFile}
                    aria-label={
                      hasFile
                        ? gt("Open {location}: {message}", {
                            location,
                            message: diagnostic.message,
                          })
                        : diagnostic.message
                    }
                    onClick={() => {
                      if (!hasFile) return;
                      onOpenFile(diagnostic.file, diagnostic.line);
                    }}
                    className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-sm px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-80"
                  >
                    {diagnostic.severity === "error" ? (
                      <AlertCircleIcon
                        className="mt-0.5 size-3.5 shrink-0 text-destructive"
                        aria-hidden="true"
                      />
                    ) : diagnostic.severity === "warning" ? (
                      <AlertTriangleIcon
                        className="mt-0.5 size-3.5 shrink-0 text-warning"
                        aria-hidden="true"
                      />
                    ) : (
                      <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-info" aria-hidden="true" />
                    )}
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {diagnostic.code ? (
                          <Badge size="sm" variant="outline">
                            <span className="font-mono">{diagnostic.code}</span>
                          </Badge>
                        ) : null}
                        {hasFile ? (
                          <span className="min-w-0 font-mono text-2xs text-foreground">
                            <MiddleTruncate value={location} showTitle={false} />
                          </span>
                        ) : (
                          <span className="font-mono text-2xs text-muted-foreground">
                            {sourceLabel(diagnostic.source)}
                          </span>
                        )}
                      </div>
                      <p className="line-clamp-2 text-xs text-muted-foreground break-words">
                        {diagnostic.message}
                      </p>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1 pt-0.5">
                    {isInDiff && onShowInDiff ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              variant="ghost-muted"
                              size="micro"
                              onClick={() => onShowInDiff(diagnostic.file)}
                            />
                          }
                        >
                          {gt("Show in diff")}
                        </TooltipTrigger>
                        <TooltipPopup side="top">{gt("Reveal file in diff viewer")}</TooltipPopup>
                      </Tooltip>
                    ) : null}
                    {hasFile ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              variant="ghost-muted"
                              size="icon-tiny"
                              aria-label={gt("Open file at line")}
                              onClick={() => onOpenFile(diagnostic.file, diagnostic.line)}
                            />
                          }
                        >
                          <FileCodeIcon aria-hidden="true" />
                        </TooltipTrigger>
                        <TooltipPopup side="top">{gt("Open file at line")}</TooltipPopup>
                      </Tooltip>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </ScrollArea>
    </section>
  );
}
