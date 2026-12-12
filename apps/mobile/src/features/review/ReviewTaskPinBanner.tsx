import {
  checkoutVerificationStatus,
  formatDiagnosticLocation,
} from "@egresscode/client-runtime/mission-control";
import type {
  CheckoutEvidence,
  CompletionReceiptSummary,
  ReviewDiagnosticItem,
  ReviewDiagnosticSource,
  ReviewVerifyDiffResult,
} from "@egresscode/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { StatusPill } from "../../components/StatusPill";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import type { ReviewTaskPin, reviewVerificationAction } from "./reviewState";

export interface ReviewTaskPinBannerProps {
  readonly taskPin: ReviewTaskPin | null;
  readonly receipt: CompletionReceiptSummary | null;
  readonly totalUnscopedFiles: number | null;
  readonly diagnostics: ReadonlyArray<ReviewDiagnosticItem>;
  readonly diagnosticsTruncated: boolean;
  readonly checkoutEvidence: CheckoutEvidence | null;
  readonly verificationStatus: ReviewVerifyDiffResult["status"] | null;
  readonly isVerifying: boolean;
  readonly verificationAction: ReturnType<typeof reviewVerificationAction>;
  readonly onToggleIncludeAllFiles: (includeAll: boolean) => void;
  readonly onClearTaskPin: () => void;
  readonly onVerifyDiff: () => void;
  readonly onCancelVerifyDiff: () => void;
  readonly onOpenDiagnostic: (diagnostic: ReviewDiagnosticItem) => void;
  readonly isDiagnosticNavigable: (diagnostic: ReviewDiagnosticItem) => boolean;
}

export function ReviewTaskPinBanner(props: ReviewTaskPinBannerProps) {
  const {
    taskPin,
    receipt,
    totalUnscopedFiles,
    diagnostics,
    diagnosticsTruncated,
    checkoutEvidence,
    verificationStatus,
    isVerifying,
    verificationAction,
    onToggleIncludeAllFiles,
    onClearTaskPin,
    onVerifyDiff,
    onCancelVerifyDiff,
    onOpenDiagnostic,
    isDiagnosticNavigable,
  } = props;
  const gt = useGT();
  const [diagnosticsCollapsed, setDiagnosticsCollapsed] = useState(false);

  const hasDiagnosticsSection =
    diagnostics.length > 0 || verificationStatus !== null || isVerifying;
  if (taskPin === null && !hasDiagnosticsSection) {
    return null;
  }

  const checkoutStatus =
    checkoutEvidence !== null && !isVerifying ? checkoutVerificationStatus(checkoutEvidence) : null;

  const shortSha = taskPin ? taskPin.baseSha.slice(0, 7) : "";
  const hiddenUnscopedCount =
    taskPin !== null &&
    !taskPin.includeAllWorkspaceFiles &&
    typeof totalUnscopedFiles === "number" &&
    totalUnscopedFiles > 0
      ? totalUnscopedFiles
      : 0;

  const receiptTone =
    receipt === null
      ? null
      : receipt.status === "passed"
        ? {
            label: gt("Passed", { $context: "completion receipt status" }),
            pillClassName: "bg-subtle",
            textClassName: "text-adaptive-emerald-600-400",
          }
        : receipt.status === "failed"
          ? {
              label: gt("Failed", { $context: "completion receipt status" }),
              pillClassName: "bg-subtle",
              textClassName: "text-adaptive-rose-600-400",
            }
          : {
              label: gt("Partial", { $context: "completion receipt status" }),
              pillClassName: "bg-warning",
              textClassName: "text-warning-foreground",
            };

  const errorCount = diagnostics.filter((item) => item.severity === "error").length;
  const warningCount = diagnostics.filter((item) => item.severity === "warning").length;

  const scopeMetaParts =
    taskPin === null
      ? []
      : [
          gt("{count, plural, one {{count} scoped file} other {{count} scoped files}}", {
            count: taskPin.files.length,
          }),
          hiddenUnscopedCount > 0
            ? gt(
                "{count, plural, one {{count} unrelated file hidden} other {{count} unrelated files hidden}}",
                { count: hiddenUnscopedCount },
              )
            : null,
        ].filter((part): part is string => part !== null);

  return (
    <View testID="review-task-pin-banner" className="border-b border-border bg-card">
      {taskPin !== null ? (
        <View className="gap-2 px-4 py-3">
          <View className="flex-row flex-wrap items-center gap-2">
            <SymbolView name="pin" size={14} tintColorClassName="accent-primary" />
            <Text className="text-xs font-ec-bold uppercase text-primary-text">
              <T>Pinned task</T>
            </Text>
            {shortSha.length > 0 ? (
              <View className="rounded bg-subtle px-1.5 py-0.5">
                <Text className="font-mono text-2xs text-foreground-muted">{shortSha}</Text>
              </View>
            ) : null}
            {receiptTone !== null ? (
              <StatusPill
                size="compact"
                label={receiptTone.label}
                pillClassName={receiptTone.pillClassName}
                textClassName={receiptTone.textClassName}
              />
            ) : null}
          </View>

          {taskPin.taskLabel.length > 0 ? (
            <Text numberOfLines={2} className="text-xs font-ec-medium text-foreground">
              {taskPin.taskLabel}
            </Text>
          ) : null}

          {scopeMetaParts.length > 0 ? (
            <Text className="text-2xs text-foreground-muted">{scopeMetaParts.join(" · ")}</Text>
          ) : null}

          <Text allowFontScaling className="text-2xs text-foreground-muted">
            {taskPin.includeAllWorkspaceFiles
              ? gt("Full destination verification")
              : gt("Scoped verification")}
          </Text>
          {checkoutStatus !== null ? (
            <Text
              allowFontScaling
              accessibilityLiveRegion="polite"
              className="text-2xs text-foreground-secondary"
            >
              {gt("Integrated checkout · {status}", {
                status:
                  checkoutStatus === "passed"
                    ? gt("Passed")
                    : checkoutStatus === "failed"
                      ? gt("Failed")
                      : checkoutStatus === "stale"
                        ? gt("Stale")
                        : gt("Freshness unknown"),
              })}
            </Text>
          ) : null}
          {verificationAction === "denied" ? (
            <Text allowFontScaling className="text-2xs text-foreground-muted">
              {gt("Verification is not permitted on this connection.")}
            </Text>
          ) : null}
          <View className="flex-row flex-wrap items-center gap-1.5 pt-0.5">
            <Chip
              size="small"
              selected={!taskPin.includeAllWorkspaceFiles}
              label={gt("Scoped only")}
              onPress={() => onToggleIncludeAllFiles(false)}
            />
            <Chip
              size="small"
              selected={taskPin.includeAllWorkspaceFiles}
              label={gt("All files")}
              onPress={() => onToggleIncludeAllFiles(true)}
            />
            {verificationAction !== "denied" ? (
              isVerifying ? (
                <Chip
                  size="small"
                  icon="xmark"
                  label={gt("Cancel verification")}
                  onPress={onCancelVerifyDiff}
                />
              ) : (
                <Chip
                  size="small"
                  icon="checkmark.circle"
                  label={gt("Verify diff")}
                  disabled={verificationAction === "unavailable"}
                  onPress={onVerifyDiff}
                />
              )
            ) : null}
            <Chip
              size="small"
              icon="pin.slash"
              label={gt("Show full workspace diff")}
              onPress={onClearTaskPin}
            />
          </View>
        </View>
      ) : null}

      {hasDiagnosticsSection ? (
        <View className={taskPin !== null ? "border-t border-border" : undefined}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: !diagnosticsCollapsed }}
            accessibilityLabel={
              diagnosticsCollapsed ? gt("Show diagnostics") : gt("Hide diagnostics")
            }
            onPress={() => setDiagnosticsCollapsed(!diagnosticsCollapsed)}
            className="flex-row items-center justify-between px-4 py-2.5 active:bg-subtle"
          >
            <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
              <Text className="text-xs font-ec-bold text-foreground">
                {isVerifying
                  ? gt("Verifying diff…")
                  : diagnostics.length > 0
                    ? gt("{errors} errors, {warnings} warnings", {
                        errors: String(errorCount),
                        warnings: String(warningCount),
                      })
                    : verificationStatus === "cancelled"
                      ? gt("Verification cancelled")
                      : verificationStatus === "failed"
                        ? gt("Verification failed")
                        : gt("All checks passed")}
              </Text>
              {diagnosticsTruncated ? (
                <StatusPill
                  size="compact"
                  label={gt("Truncated")}
                  pillClassName="bg-warning"
                  textClassName="text-warning-foreground"
                />
              ) : null}
            </View>
            {diagnostics.length > 0 ? (
              <Text className="text-2xs font-ec-medium text-foreground-muted">
                {diagnosticsCollapsed ? gt("Show") : gt("Hide")}
              </Text>
            ) : null}
          </Pressable>

          {!diagnosticsCollapsed && diagnostics.length > 0 ? (
            <ScrollView
              nestedScrollEnabled
              style={{ maxHeight: 176 }}
              className="border-t border-border"
            >
              {diagnostics.map((diagnostic) => (
                <ReviewDiagnosticRow
                  key={diagnostic.id}
                  diagnostic={diagnostic}
                  navigable={isDiagnosticNavigable(diagnostic)}
                  onOpen={onOpenDiagnostic}
                />
              ))}
            </ScrollView>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ReviewDiagnosticRow(props: {
  readonly diagnostic: ReviewDiagnosticItem;
  readonly navigable: boolean;
  readonly onOpen: (diagnostic: ReviewDiagnosticItem) => void;
}) {
  const { diagnostic, navigable, onOpen } = props;
  const gt = useGT();
  const hasFile = diagnostic.file.trim().length > 0;
  const location = hasFile ? formatDiagnosticLocation(diagnostic) : "";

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
        return gt("Task command");
    }
  };

  const severityIcon =
    diagnostic.severity === "error"
      ? "exclamationmark.circle"
      : diagnostic.severity === "warning"
        ? "exclamationmark.triangle"
        : "info.circle";
  const severityTint =
    diagnostic.severity === "error"
      ? "accent-adaptive-rose-600-400"
      : diagnostic.severity === "warning"
        ? "accent-warning-foreground"
        : "accent-adaptive-sky-600-400";

  const rowBody = (
    <View className="flex-row items-start gap-2.5 border-b border-border px-4 py-2.5">
      <View className="pt-0.5">
        <SymbolView name={severityIcon} size={14} tintColorClassName={severityTint} />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="flex-row flex-wrap items-center gap-1.5">
          {diagnostic.code ? (
            <View className="rounded bg-subtle px-1 py-0.5">
              <Text className="font-mono text-2xs text-foreground-secondary">
                {diagnostic.code}
              </Text>
            </View>
          ) : null}
          <Text
            numberOfLines={1}
            className="min-w-0 shrink font-mono text-2xs text-foreground-secondary"
          >
            {hasFile ? location : sourceLabel(diagnostic.source)}
          </Text>
        </View>
        <Text numberOfLines={2} className="text-xs leading-normal text-foreground-muted">
          {diagnostic.message}
        </Text>
      </View>
      {navigable ? (
        <View className="pt-1">
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
        </View>
      ) : null}
    </View>
  );

  if (!navigable) {
    return <View accessible>{rowBody}</View>;
  }

  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={gt("Open {location}: {message}", {
        location,
        message: diagnostic.message,
      })}
      onPress={() => onOpen(diagnostic)}
      className="active:bg-subtle"
    >
      {rowBody}
    </Pressable>
  );
}
