import { useAtomValue } from "@effect/atom-react";
import { checkoutVerificationStatus } from "@egresscode/client-runtime/mission-control";
import type {
  EnvironmentId,
  ReviewDiagnosticSource,
  ReviewVerifyCheckResult,
  ReviewVerifyDiffResult,
} from "@egresscode/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { AlertTriangleIcon, ChevronDownIcon, ChevronUpIcon, ShieldCheckIcon } from "lucide-react";

import { reviewEnvironment } from "~/state/review";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export type VerifyDiffRunStatus = "idle" | "running" | "passed" | "failed" | "cancelled" | "error";

export interface VerifyDiffActionBarProps {
  readonly environmentId: EnvironmentId | null;
  readonly status: VerifyDiffRunStatus;
  readonly result: ReviewVerifyDiffResult | null;
  readonly error: string | null;
  readonly isStale: boolean;
  readonly isCancelling: boolean;
  readonly taskScope: "scoped" | "destination" | null;
  readonly hasVerifyCmd: boolean;
  readonly disabled?: boolean;
  readonly diagnosticsOpen: boolean;
  readonly activeSourceFilter: ReviewDiagnosticSource | null;
  readonly onVerify: () => void;
  readonly onCancel: () => void;
  readonly onSelectSource: (source: ReviewDiagnosticSource) => void;
  readonly onToggleDiagnostics: () => void;
}

const VERIFY_DISABLED_ATOM = Atom.make(false);

const BASE_GATE_SOURCES: ReadonlyArray<ReviewDiagnosticSource> = ["typecheck", "lint", "test"];

function formatGateDuration(durationMs: number): string {
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export function useVerifyDiffPermission(environmentId: EnvironmentId | null) {
  const atom =
    environmentId !== null && typeof reviewEnvironment.verifyDiff?.permissionAtom === "function"
      ? reviewEnvironment.verifyDiff.permissionAtom(environmentId)
      : VERIFY_DISABLED_ATOM;
  return useAtomValue(atom);
}

export function VerifyDiffActionBar({
  environmentId,
  status,
  result,
  error,
  isStale,
  isCancelling,
  taskScope,
  hasVerifyCmd,
  disabled = false,
  diagnosticsOpen,
  activeSourceFilter,
  onVerify,
  onCancel,
  onSelectSource,
  onToggleDiagnostics,
}: VerifyDiffActionBarProps) {
  const gt = useGT();
  const canVerify = useVerifyDiffPermission(environmentId);
  const checkout =
    status === "passed" || status === "failed" ? result?.checkoutEvidence : undefined;
  const checkoutStatus = checkout
    ? isStale
      ? "stale"
      : checkoutVerificationStatus(checkout)
    : null;
  const checkoutLabel =
    checkoutStatus === "passed"
      ? gt("Passed")
      : checkoutStatus === "failed"
        ? gt("Failed")
        : checkoutStatus === "stale"
          ? gt("Stale")
          : gt("Freshness unknown");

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

  const checksBySource = new Map<ReviewDiagnosticSource, ReviewVerifyCheckResult>();
  for (const check of result?.checks ?? []) {
    checksBySource.set(check.source, check);
  }

  const gateSources: Array<ReviewDiagnosticSource> = [...BASE_GATE_SOURCES];
  if (checksBySource.has("cargo")) gateSources.push("cargo");
  if (hasVerifyCmd || checksBySource.has("verify_cmd")) gateSources.push("verify_cmd");

  const errorCount = result?.diagnostics.filter((item) => item.severity === "error").length ?? 0;
  const warningCount =
    result?.diagnostics.filter((item) => item.severity === "warning").length ?? 0;

  return (
    <div
      data-slot="verify-diff-action-bar"
      className="flex flex-col gap-1.5 border-b border-border/70 bg-background px-3 py-1.5 text-xs [-webkit-app-region:no-drag]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {status === "running" ? (
            <Button
              variant="ghost-destructive"
              size="xs"
              disabled={isCancelling}
              onClick={onCancel}
            >
              <Spinner size="xs" aria-hidden="true" />
              {gt("Cancel verification")}
            </Button>
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={!canVerify || disabled}
                    onClick={onVerify}
                  />
                }
              >
                <ShieldCheckIcon aria-hidden="true" />
                {gt("Verify This Diff")}
              </TooltipTrigger>
              <TooltipPopup side="top">
                {!canVerify
                  ? gt("Verification is not permitted on this connection.")
                  : taskScope === "scoped"
                    ? gt("Run scoped typecheck, lint, and focused tests on pinned files.")
                    : gt("Run affected typecheck, lint, and focused tests on workspace changes.")}
              </TooltipPopup>
            </Tooltip>
          )}

          {taskScope !== null ? (
            <span className="text-muted-foreground">
              {taskScope === "scoped"
                ? gt("Scoped verification")
                : gt("Full destination verification")}
            </span>
          ) : null}
          {checkoutStatus !== null ? (
            <Badge
              size="sm"
              variant={
                checkoutStatus === "passed"
                  ? "success"
                  : checkoutStatus === "failed"
                    ? "error"
                    : "outline"
              }
            >
              {gt("Integrated checkout · {status}", { status: checkoutLabel })}
            </Badge>
          ) : null}

          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label={gt("Verification check gates")}
          >
            {gateSources.map((source) => {
              const check = checksBySource.get(source);
              const label = sourceLabel(source);
              const badgeVariant =
                status === "running"
                  ? "info"
                  : !check
                    ? "outline"
                    : check.status === "passed"
                      ? "success"
                      : check.status === "failed"
                        ? "error"
                        : check.status === "cancelled"
                          ? "warning"
                          : "secondary";

              const badgeText =
                status === "running" || !check
                  ? label
                  : check.status === "passed"
                    ? gt("{label} exit {code}", {
                        label,
                        code: String(check.exitCode ?? 0),
                      })
                    : check.status === "failed"
                      ? check.errorCount > 0
                        ? gt("{label} exit {code} ({errors})", {
                            label,
                            code: String(check.exitCode ?? 1),
                            errors: String(check.errorCount),
                          })
                        : gt("{label} exit {code}", {
                            label,
                            code: String(check.exitCode ?? 1),
                          })
                      : check.status === "cancelled"
                        ? gt("{label} cancelled", { label })
                        : gt("{label} skipped", { label });

              const tooltipText = !check
                ? status === "running"
                  ? gt("Running {label}...", { label })
                  : gt("{label} has not run yet.", { label })
                : gt("{label}: {status} in {duration} ({errors} errors, {warnings} warnings)", {
                    label,
                    status: check.status,
                    duration: formatGateDuration(check.durationMs),
                    errors: String(check.errorCount),
                    warnings: String(check.warningCount),
                  });

              return (
                <Tooltip key={source}>
                  <TooltipTrigger
                    render={
                      <Badge
                        size="sm"
                        variant={badgeVariant}
                        render={
                          <button
                            type="button"
                            aria-pressed={activeSourceFilter === source}
                            onClick={() => onSelectSource(source)}
                          />
                        }
                      />
                    }
                  >
                    <span>{badgeText}</span>
                  </TooltipTrigger>
                  <TooltipPopup side="top">{tooltipText}</TooltipPopup>
                </Tooltip>
              );
            })}
          </div>

          {isStale ? (
            <Tooltip>
              <TooltipTrigger render={<Badge size="sm" variant="warning" />}>
                <AlertTriangleIcon aria-hidden="true" />
                {gt("Stale")}
              </TooltipTrigger>
              <TooltipPopup side="top">
                {gt("Workspace files changed after this verification run. Re-run to refresh.")}
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>

        {result !== null ? (
          <Button
            variant="ghost-muted"
            size="xs"
            aria-expanded={diagnosticsOpen}
            onClick={onToggleDiagnostics}
          >
            <span className="tabular-nums">
              {gt("{errors} errors, {warnings} warnings", {
                errors: String(errorCount),
                warnings: String(warningCount),
              })}
            </span>
            {diagnosticsOpen ? (
              <ChevronUpIcon aria-hidden="true" />
            ) : (
              <ChevronDownIcon aria-hidden="true" />
            )}
          </Button>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className="text-2xs text-destructive break-words">
          {error}
        </p>
      ) : null}
    </div>
  );
}
