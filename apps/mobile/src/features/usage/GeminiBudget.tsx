import type { ServerProvider, ServerProviderLocalBudgetSnapshot } from "@egresscode/contracts";
import {
  computeOpenAIBudgetSummary,
  formatMicroUsd,
  formatOpenAIBudgetResetUtc,
  geminiBudgetNotices,
  selectEnvironmentGeminiLocalBudget,
} from "@egresscode/client-runtime/openai-provider";
import { T, useGT, useLocale, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

export interface GeminiBudgetProps {
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly localBudget?: ServerProviderLocalBudgetSnapshot | null;
  readonly environmentLabel?: string;
}

export function GeminiBudget({ providers, localBudget, environmentLabel }: GeminiBudgetProps) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const snapshot =
    localBudget !== undefined
      ? localBudget
      : providers
        ? selectEnvironmentGeminiLocalBudget(providers)
        : null;

  if (!snapshot) return null;

  const summary = computeOpenAIBudgetSummary(snapshot);
  const limitLabel = formatMicroUsd(summary.monthlySpendLimitMicroUsd, locale);
  const settledLabel = formatMicroUsd(summary.settledSpendMicroUsd, locale);
  const reservedLabel = formatMicroUsd(summary.activeReservedMicroUsd, locale);
  const holdsLabel = formatMicroUsd(summary.unresolvedHoldMicroUsd, locale);
  const committedLabel = formatMicroUsd(summary.totalCommittedMicroUsd, locale);
  const remainingLabel = formatMicroUsd(summary.remainingMicroUsd, locale);
  const overCapLabel = formatMicroUsd(summary.overCapMicroUsd, locale);
  const resetUtcLabel = formatOpenAIBudgetResetUtc(summary.periodEndAt, locale);

  const rows = [
    { id: "limit", label: gt("Monthly limit"), value: limitLabel },
    { id: "settled", label: gt("Settled estimate"), value: settledLabel },
    { id: "reserved", label: gt("Active reservations"), value: reservedLabel },
    {
      id: "holds",
      label: gt("Unresolved holds"),
      value:
        summary.unresolvedRequestCount > 0
          ? gt("{amount} ({count})", {
              amount: holdsLabel,
              count: summary.unresolvedRequestCount,
            })
          : holdsLabel,
    },
    { id: "committed", label: gt("Total committed"), value: committedLabel },
    { id: "remaining", label: gt("Remaining"), value: remainingLabel },
    {
      id: "concurrency",
      label: gt("Concurrency"),
      value: `${summary.activeConcurrentRequests}/${summary.maxConcurrentRequests}`,
    },
    {
      id: "reset",
      label: gt("Resets (UTC)"),
      value: resetUtcLabel,
    },
  ];

  return (
    <View testID="gemini-local-budget" className="gap-2 border-t border-border-subtle px-4 py-3">
      <View className="gap-0.5">
        <Text className="text-sm font-ec-semibold text-foreground">
          {environmentLabel
            ? gt("Gemini API local budget ({environment})", { environment: environmentLabel })
            : gt("Gemini API local budget")}
        </Text>
        <Text className="text-xs text-foreground-muted">
          <T>
            Shared across all Gemini API accounts on this server. Local USD estimate only,
            independent from Google Cloud billing currency, OpenAI API, and Antigravity.
          </T>
        </Text>
      </View>

      {geminiBudgetNotices(snapshot, messages).map((notice) => (
        <Text key={notice} accessibilityLiveRegion="polite" className="text-xs text-foreground">
          {notice}
        </Text>
      ))}
      {summary.blockedByZeroCap ? (
        <Text accessibilityRole="alert" className="text-xs font-ec-semibold text-danger-foreground">
          <T>$0 cap blocks Gemini API generation until increased.</T>
        </Text>
      ) : summary.isOverCap ? (
        <Text
          accessibilityRole="alert"
          className="text-xs font-ec-semibold text-warning-foreground"
        >
          {gt("Over cap by {amount}", { amount: overCapLabel })}
        </Text>
      ) : null}

      <View className="gap-1.5">
        {rows.map(({ id, label, value }) => (
          <View key={id} className="flex-row items-center justify-between gap-3">
            <Text className="shrink text-xs text-foreground-muted">{label}</Text>
            <Text className="text-xs tabular-nums text-foreground">{value}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}
