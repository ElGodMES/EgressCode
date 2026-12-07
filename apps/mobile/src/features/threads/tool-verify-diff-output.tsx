import type { ReviewDiagnosticSource, ReviewVerifyCheckResult } from "@egresscode/contracts";
import type { ToolDiffHeaderFlag } from "@egresscode/client-runtime/work-log/tool-diff";
import {
  verifyDiffBaseRefLabel,
  withUniqueKeys,
  type ParsedToolVerifyDiff,
  type VerifyDiffStatus,
} from "@egresscode/client-runtime/work-log/tool-verify-diff";
import { formatDuration } from "@egresscode/shared/orchestrationTiming";
import { workspaceRelativeFilePath } from "@egresscode/shared/path";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, Text as RNText, View, type TextStyle } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ToolHeaderFlagsView } from "./tool-diff-output";

const mono = "font-mono text-2xs leading-normal";
const muted = "text-foreground-muted";
const tabular: TextStyle = { fontVariant: ["tabular-nums"] };
const statusTone: Record<VerifyDiffStatus | ReviewVerifyCheckResult["status"], string> = {
  passed: "text-adaptive-emerald-700-300",
  failed: "text-adaptive-rose-700-300",
  cancelled: "text-warning-foreground",
  incomplete: "text-warning-foreground",
  skipped: muted,
};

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

function StatusLabel(props: { readonly status: keyof typeof statusTone; readonly label: string }) {
  return (
    <Text
      className={
        mono +
        " rounded bg-adaptive-neutral-500-a10-a16 px-1.5 py-px font-medium " +
        statusTone[props.status]
      }
    >
      {props.label}
    </Text>
  );
}

function Toggle(props: {
  readonly label: string;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: props.open }}
      hitSlop={8}
      onPress={props.onToggle}
    >
      <Text className={mono + " " + muted}>
        {props.open ? "▾ " : "▸ "}
        {props.label}
      </Text>
    </Pressable>
  );
}

function LogText({ text }: { readonly text: string }) {
  return (
    <Text selectable className={mono + " border-t border-border-subtle px-2 py-1 " + muted}>
      {text}
    </Text>
  );
}

function CheckRow(props: {
  readonly check: ReviewVerifyCheckResult;
  readonly defaultOpen: boolean;
  readonly first: boolean;
}) {
  const { check } = props;
  const copy = useVerifyCopy();
  const gt = useGT();
  const [open, setOpen] = useState(props.defaultOpen);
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
    <View className={props.first ? "" : "border-t border-border-subtle"}>
      <View className="flex-row flex-wrap items-baseline gap-x-2 gap-y-0.5 px-2 py-1">
        <StatusLabel status={check.status} label={copy.status(check.status)} />
        <Text className={mono + " font-medium text-foreground"}>{copy.source(check.source)}</Text>
        {metrics.length > 0 ? (
          <Text className={mono + " " + muted} style={tabular}>
            {metrics.join(" · ")}
          </Text>
        ) : null}
        {log ? (
          <Toggle label={gt("Log")} open={open} onToggle={() => setOpen((value) => !value)} />
        ) : null}
      </View>
      {log && open ? <LogText text={log} /> : null}
    </View>
  );
}

function PartialLog(props: { readonly text: string }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <View>
      <View className="px-2 py-1">
        <Toggle
          label={gt("Log from an earlier check")}
          open={open}
          onToggle={() => setOpen((value) => !value)}
        />
      </View>
      {open ? <LogText text={props.text} /> : null}
    </View>
  );
}

function displayPath(path: string, workspaceRoot: string | null | undefined): string {
  const relative = workspaceRelativeFilePath(path, workspaceRoot);
  return relative && relative !== "." ? relative : path;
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

export function ToolVerifyDiffOutputView({
  result,
  workspaceRoot,
}: {
  readonly result: ParsedToolVerifyDiff;
  readonly workspaceRoot?: string | null | undefined;
}) {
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
  const showSource = new Set(result.diagnostics.map((diagnostic) => diagnostic.source)).size > 1;
  return (
    <View className="overflow-hidden rounded-md border border-border-subtle bg-subtle">
      <View className="flex-row flex-wrap items-baseline gap-x-2 gap-y-1 border-b border-border-subtle px-2 py-1.5">
        <StatusLabel status={result.status} label={copy.status(result.status)} />
        {result.checks.length > 0 ? (
          <Text className={mono + " text-foreground"} style={tabular}>
            {gt("{passed}/{total} checks passed", { passed, total: result.checks.length })}
          </Text>
        ) : null}
        {result.durationMs !== null ? (
          <Text className={mono + " " + muted} style={tabular}>
            {formatDuration(result.durationMs)}
          </Text>
        ) : null}
        <ToolHeaderFlagsView flags={flags} />
      </View>
      {result.earlierOutputTruncated ? (
        <Text
          selectable
          className={mono + " border-b border-border-subtle px-2 py-1 text-warning-foreground"}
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
        </Text>
      ) : null}
      {result.partialLog ? <PartialLog text={result.partialLog} /> : null}
      {withUniqueKeys(result.checks, (check) => check.source).map(({ key, item: check }, index) => (
        <CheckRow
          key={key}
          check={check}
          defaultOpen={opensLog(check, result)}
          first={index === 0 && !result.partialLog}
        />
      ))}
      {empty && !result.partialLog ? (
        <Text className={mono + " px-2 py-1 italic " + muted}>{gt("No checks ran.")}</Text>
      ) : null}
      {result.diagnostics.length > 0 ? (
        <>
          <Text className={mono + " border-y border-border-subtle px-2 py-1 font-medium " + muted}>
            {gt("Diagnostics ({count})", { count: result.diagnostics.length })}
          </Text>
          {withUniqueKeys(result.diagnostics, (diagnostic) => diagnostic.id).map(
            ({ key, item: diagnostic }) => (
              <Text key={key} selectable className={mono + " px-2 py-0.5 text-foreground"}>
                {displayPath(diagnostic.file, workspaceRoot)}
                {diagnostic.line !== undefined ? (
                  <RNText className={muted} style={tabular}>
                    :{diagnostic.line}
                    {diagnostic.column !== undefined ? `:${diagnostic.column}` : ""}
                  </RNText>
                ) : null}{" "}
                <RNText
                  className={
                    diagnostic.severity === "error"
                      ? "text-danger-foreground"
                      : diagnostic.severity === "warning"
                        ? "text-warning-foreground"
                        : muted
                  }
                >
                  {diagnostic.code
                    ? `${diagnostic.code}/${diagnostic.severity}`
                    : diagnostic.severity}
                </RNText>{" "}
                {showSource ? (
                  <RNText className={muted}>{copy.source(diagnostic.source)} </RNText>
                ) : null}
                {diagnostic.message}
              </Text>
            ),
          )}
        </>
      ) : null}
    </View>
  );
}
