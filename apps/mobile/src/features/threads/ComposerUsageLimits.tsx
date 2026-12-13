import { providerClients } from "@egresscode/client-runtime/provider-clients";
import {
  officialAcpRegistryIconUrlForAgentId,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type UsageLimitSourceSnapshots,
  type UsageLimitsReport,
} from "@egresscode/contracts";
import {
  collectProviderUsageLimits,
  nextProviderUsageLimitsDeadlineMs,
  usageLimitProviderKind,
} from "@egresscode/shared/usageLimits";
import {
  devinComposerSummaries,
  devinReportNoticeSanitizer,
  keyedUsageLimitNotices,
} from "@egresscode/shared/usageLimitsCopy";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { AccountLimits, ResetCredits, useDevinDeadlineNow } from "../usage/UsageLimitsSection";
import { PROVIDER_LABEL } from "../usage/usageProviders";

export function useComposerUsageLimitsPanel(input: {
  readonly panelKey: string;
  readonly threadKey: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
}) {
  const { panelKey, threadKey, providerInstanceId, providers, sources } = input;
  const [panel, setPanel] = useState<{
    readonly key: string;
    readonly threadKey: string;
    readonly now: number;
  } | null>(null);
  if (panel !== null && panel.key !== panelKey) {
    setPanel(null);
  }
  const activePanel = panel !== null && panel.key === panelKey ? panel : null;
  const evaluationNow = useDevinDeadlineNow(
    (currentNow) =>
      activePanel !== null
        ? nextProviderUsageLimitsDeadlineMs(providerInstanceId, providers, sources, currentNow)
        : null,
    activePanel?.now ?? 0,
  );
  const report =
    activePanel !== null
      ? collectProviderUsageLimits(
          providerInstanceId,
          providers,
          sources,
          activePanel.now,
          evaluationNow,
        )
      : null;
  const show = (next: Pick<UsageLimitsReport, "createdAt"> | null) =>
    setPanel(
      next === null
        ? null
        : {
            key: panelKey,
            threadKey,
            now: Date.parse(next.createdAt),
          },
    );
  const dismiss = () => setPanel(null);
  // Late sends clear only their originating thread's limits panel.
  const clearFor = (originThreadKey: string) =>
    setPanel((current) =>
      current !== null && current.threadKey === originThreadKey ? null : current,
    );
  return { report, show, dismiss, clearFor };
}

function accountUsageKind(account: UsageLimitsReport["accounts"][number]) {
  return usageLimitProviderKind(
    account.driver,
    account.limits.windows,
    account.instanceId,
    account.usageProviderKind,
  );
}

export function ComposerUsageLimits({
  report,
  sources,
  environmentId,
  maxHeight,
  onClose,
}: {
  readonly report: UsageLimitsReport;
  readonly sources?: UsageLimitSourceSnapshots | undefined;
  readonly environmentId: EnvironmentId;
  readonly maxHeight: number;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const minuteNow = useNowMinuteMs();
  const reportNow = Date.parse(report.createdAt);
  const now = Number.isFinite(reportNow) ? Math.max(reportNow, minuteNow) : minuteNow;
  const devinNoticeSanitizer = devinReportNoticeSanitizer(report, sources);
  const devinSummaries = devinComposerSummaries(report, sources);
  const close = (
    <Pressable
      accessibilityLabel={gt("Dismiss usage limits")}
      accessibilityRole="button"
      hitSlop={12}
      onPress={onClose}
      className="-me-1 p-1 active:opacity-60"
    >
      <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" type="monochrome" />
    </Pressable>
  );
  return (
    <View className="overflow-hidden rounded-[20px] border-continuous bg-card">
      <ScrollView bounces={false} showsVerticalScrollIndicator={false} style={{ maxHeight }}>
        {report.accounts.map((account, index) => {
          const resetCreditInput =
            account.resetCreditInput ??
            (account.instanceId ? { instanceId: account.instanceId } : undefined);
          const resolvedKind = accountUsageKind(account);
          const isDevin = resolvedKind === "devin";
          const devinSummary = isDevin ? devinSummaries.get(account.id) : undefined;
          const driverLabel = isDevin
            ? PROVIDER_LABEL.devin
            : (providerClients.get(account.driver)?.label ?? account.driver);
          const isDefaultInstance = String(account.instanceId) === String(account.driver);
          return (
            <AccountLimits
              key={account.id}
              dense
              first={index === 0}
              driver={account.driver}
              usageProviderKind={resolvedKind}
              iconUrl={isDevin ? officialAcpRegistryIconUrlForAgentId("devin") : undefined}
              accentColor={account.accentColor}
              label={driverLabel}
              instanceLabel={
                account.instanceId
                  ? account.displayName?.trim() ||
                    (isDefaultInstance ? driverLabel : account.instanceId)
                  : account.label
              }
              instanceSegments={devinSummary?.segments}
              instanceSuffix={devinSummary?.suffix}
              detail={account.plan}
              limits={account.limits}
              now={now}
              sanitizeNotice={devinNoticeSanitizer}
              trailing={index === 0 ? close : undefined}
              footer={
                resetCreditInput && account.limits.resetCredits ? (
                  <ResetCredits
                    dense
                    environmentId={environmentId}
                    input={resetCreditInput}
                    credits={account.limits.resetCredits}
                    now={now}
                  />
                ) : undefined
              }
            />
          );
        })}
        {report.accounts.length === 0 ? (
          <View className="flex-row items-center gap-3 px-4 pt-3">
            <Text className="min-w-0 flex-1 text-base text-foreground">
              <T>Usage limits</T>
            </Text>
            {close}
          </View>
        ) : null}
        {keyedUsageLimitNotices(report.notices, devinNoticeSanitizer).map((notice) => (
          <Text
            key={notice.key}
            className={
              report.accounts.length === 0
                ? "px-4 py-3 text-xs text-foreground-muted"
                : "border-t border-border-subtle px-4 py-3 text-xs text-foreground-muted"
            }
          >
            {notice.text}
          </Text>
        ))}
      </ScrollView>
    </View>
  );
}
