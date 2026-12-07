import type { ReviewDiagnosticSource, ReviewVerifyCheckResult } from "@egresscode/contracts";
import type { ToolDiffHeaderFlag } from "@egresscode/client-runtime/work-log/tool-diff";
import {
  verifyDiffBaseRefLabel,
  withUniqueKeys,
  type ParsedToolVerifyDiff,
  type VerifyDiffStatus,
} from "@egresscode/client-runtime/work-log/tool-verify-diff";
import { formatDuration } from "@egresscode/shared/orchestrationTiming";
import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { cn } from "../../lib/utils";
import { ToolHeaderFlags } from "./ToolDiffOutput";

const wrap = "[overflow-wrap:anywhere]";
const statusTone: Record<VerifyDiffStatus | ReviewVerifyCheckResult["status"], string> = {
  passed: "bg-diff-addition/15 text-diff-addition-foreground",
  failed: "bg-destructive/12 text-destructive",
  cancelled: "bg-warning/15 text-warning-foreground",
  incomplete: "bg-warning/15 text-warning-foreground",
  skipped: "bg-muted/70 text-muted-foreground",
};
const toggleClassName =
  "inline-flex items-center gap-0.5 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset";

function useVerifyCopy() {
  const gt = useGT();
  return {
    source: (source: ReviewDiagnosticSource): string => {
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
    },
    status: (status: VerifyDiffStatus | ReviewVerifyCheckResult["status"]): string => {
      switch (status) {
        case "passed":
          return gt("Passed");
        case "failed":
          return gt("Failed");
        case "cancelled":
          return gt("Cancelled");
        case "incomplete":
          return gt("Incomplete");
        case "skipped":
          return gt("Skipped");
      }
    },
  };
}

function StatusPill(props: { readonly status: keyof typeof statusTone; readonly label: string }) {
  return (
    <span
      className={cn("rounded px-1.5 py-px font-medium", statusTone[props.status])}
      data-verify-status={props.status}
    >
      {props.label}
    </span>
  );
}

function Disclosure(props: {
  readonly label: ReactNode;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly controls: string;
}) {
  return (
    <button
      type="button"
      className={toggleClassName}
      aria-expanded={props.open}
      aria-controls={props.controls}
      onClick={props.onToggle}
    >
      <ChevronRightIcon
        aria-hidden
        className={cn("size-3 shrink-0 transition-transform", props.open && "rotate-90")}
      />
      {props.label}
    </button>
  );
}

function LogText(props: { readonly id: string; readonly text: string }) {
  return (
    <pre
      id={props.id}
      className={cn(
        "max-h-48 overflow-auto border-t border-border/40 bg-muted/20 px-2.5 py-1 whitespace-pre-wrap text-muted-foreground",
        wrap,
      )}
      data-tool-verify-log
    >
      {props.text}
    </pre>
  );
}

function CheckRow(props: {
  readonly check: ReviewVerifyCheckResult;
  readonly defaultOpen: boolean;
}) {
  const { check } = props;
  const copy = useVerifyCopy();
  const gt = useGT();
  const [open, setOpen] = useState(props.defaultOpen);
  const logId = useId();
  const log = check.logTail?.trim() ? check.logTail : null;
  const metrics = [
    check.errorCount > 0 &&
      gt("{count, plural, one {{count} error} other {{count} errors}}", {
        count: check.errorCount,
      }),
    check.warningCount > 0 &&
      gt("{count, plural, one {{count} warning} other {{count} warnings}}", {
        count: check.warningCount,
      }),
    (check.outOfScopeErrorCount ?? 0) > 0 &&
      gt("{count} out of scope", { count: check.outOfScopeErrorCount ?? 0 }),
    check.exitCode !== null && check.exitCode !== 0 && gt("exit {code}", { code: check.exitCode }),
    check.status !== "skipped" && formatDuration(check.durationMs),
  ].filter((metric) => typeof metric === "string");
  return (
    <div
      className="border-t border-border/40 first:border-t-0"
      data-tool-verify-check={check.source}
    >
      <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-0.5 px-2.5 py-1", wrap)}>
        <StatusPill status={check.status} label={copy.status(check.status)} />
        <span className="font-medium text-foreground/90">{copy.source(check.source)}</span>
        {metrics.length > 0 ? (
          <span className="tabular-nums text-muted-foreground">{metrics.join(" · ")}</span>
        ) : null}
        {log ? (
          <span className="ml-auto">
            <Disclosure
              label={gt("Log")}
              open={open}
              onToggle={() => setOpen((value) => !value)}
              controls={logId}
            />
          </span>
        ) : null}
      </div>
      {log && open ? <LogText id={logId} text={log} /> : null}
    </div>
  );
}

function PartialLog(props: { readonly text: string }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const logId = useId();
  return (
    <div className="border-t border-border/40 first:border-t-0" data-tool-verify-partial-log>
      <div className="px-2.5 py-1">
        <Disclosure
          label={gt("Log from an earlier check")}
          open={open}
          onToggle={() => setOpen((value) => !value)}
          controls={logId}
        />
      </div>
      {open ? <LogText id={logId} text={props.text} /> : null}
    </div>
  );
}

function Diagnostics(props: {
  readonly result: ParsedToolVerifyDiff;
  readonly workspaceRoot?: string | undefined;
}) {
  const copy = useVerifyCopy();
  const gt = useGT();
  const { diagnostics } = props.result;
  const showSource = new Set(diagnostics.map((diagnostic) => diagnostic.source)).size > 1;
  return (
    <div data-tool-verify-diagnostics>
      <div className="border-y border-border/50 bg-muted/35 px-2.5 py-1 font-medium text-muted-foreground">
        {gt("Diagnostics ({count})", { count: diagnostics.length })}
      </div>
      {withUniqueKeys(diagnostics, (diagnostic) => diagnostic.id).map(
        ({ key, item: diagnostic }) => (
          <div
            key={key}
            className={cn("px-2.5 py-0.5", wrap)}
            data-tool-verify-diagnostic={diagnostic.severity}
          >
            <span className="text-foreground/90">
              {formatWorkspaceRelativePath(diagnostic.file, props.workspaceRoot)}
            </span>
            {diagnostic.line !== undefined ? (
              <span className="tabular-nums text-muted-foreground">
                :{diagnostic.line}
                {diagnostic.column !== undefined ? `:${diagnostic.column}` : ""}
              </span>
            ) : null}{" "}
            <span
              className={cn(
                "rounded px-1 py-px",
                diagnostic.severity === "error"
                  ? "bg-destructive/10 text-destructive"
                  : diagnostic.severity === "warning"
                    ? "bg-warning/15 text-warning-foreground"
                    : "bg-muted/70 text-muted-foreground",
              )}
            >
              {diagnostic.code ? `${diagnostic.code}/${diagnostic.severity}` : diagnostic.severity}
            </span>{" "}
            {showSource ? (
              <span className="text-muted-foreground">{copy.source(diagnostic.source)} </span>
            ) : null}
            <span className="whitespace-pre-wrap text-foreground/85">{diagnostic.message}</span>
          </div>
        ),
      )}
    </div>
  );
}

/** Opens a failed check's log only when no error diagnostic already explains the failure. */
function opensLog(check: ReviewVerifyCheckResult, result: ParsedToolVerifyDiff): boolean {
  return (
    (check.status === "failed" || check.status === "cancelled") &&
    !result.diagnostics.some(
      (diagnostic) => diagnostic.source === check.source && diagnostic.severity === "error",
    )
  );
}

export function ToolVerifyDiffOutput(props: {
  readonly result: ParsedToolVerifyDiff;
  readonly workspaceRoot?: string | undefined;
}) {
  const { result } = props;
  const copy = useVerifyCopy();
  const gt = useGT();
  const passed = result.checks.filter((check) => check.status === "passed").length;
  const flags: ToolDiffHeaderFlag[] = [
    ...(result.baseRef
      ? [{ key: "base", value: verifyDiffBaseRefLabel(result.baseRef), kind: "ref" } as const]
      : []),
    ...(result.statusKnown
      ? []
      : [{ key: null, value: gt("status cut off"), kind: "warning" } as const]),
    ...(result.scopedOnly ? [{ key: null, value: gt("scoped"), kind: "muted" } as const] : []),
    ...(result.receiptId
      ? [{ key: "receipt", value: result.receiptId.slice(0, 8), kind: "ref" } as const]
      : []),
    ...(result.truncated ? [{ key: null, value: gt("truncated"), kind: "warning" } as const] : []),
  ];
  const empty = result.checks.length === 0 && result.diagnostics.length === 0;
  return (
    <div
      className="max-h-80 overflow-x-hidden overflow-y-auto rounded-md border border-border/60 bg-code/75 font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text"
      data-tool-verify-diff-output={result.status}
    >
      <div
        className={cn(
          "flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border/50 bg-muted/35 px-2.5 py-1.5",
          wrap,
        )}
        data-tool-verify-header
      >
        <StatusPill status={result.status} label={copy.status(result.status)} />
        {result.checks.length > 0 ? (
          <span className="tabular-nums text-foreground/90">
            {gt("{passed}/{total} checks passed", { passed, total: result.checks.length })}
          </span>
        ) : null}
        {result.durationMs !== null ? (
          <span className="tabular-nums text-muted-foreground">
            {formatDuration(result.durationMs)}
          </span>
        ) : null}
        <ToolHeaderFlags flags={flags} />
      </div>
      {result.earlierOutputTruncated ? (
        <div
          className={cn(
            "border-b border-border/40 bg-warning/8 px-2.5 py-1 text-warning-foreground",
            wrap,
          )}
          data-tool-verify-notice
        >
          {result.statusKnown
            ? gt("Earlier output was cut off. Some checks may be missing.")
            : result.status === "incomplete"
              ? gt(
                  "Earlier output was cut off, so the overall result is unknown. Showing the checks that survived.",
                )
              : gt(
                  "Earlier output was cut off, including the overall status. The result shown comes from the checks that survived.",
                )}
        </div>
      ) : null}
      {result.partialLog ? <PartialLog text={result.partialLog} /> : null}
      {withUniqueKeys(result.checks, (check) => check.source).map(({ key, item: check }) => (
        <CheckRow key={key} check={check} defaultOpen={opensLog(check, result)} />
      ))}
      {empty && !result.partialLog ? (
        <div className="px-2.5 py-1 text-muted-foreground italic">{gt("No checks ran.")}</div>
      ) : null}
      {result.diagnostics.length > 0 ? (
        <Diagnostics result={result} workspaceRoot={props.workspaceRoot} />
      ) : null}
    </div>
  );
}
