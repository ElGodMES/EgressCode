import { providerClients } from "@egresscode/client-runtime/provider-clients";
import {
  officialAcpRegistryIconUrlForAgentId,
  type EnvironmentId,
  type UsageLimitsReport,
} from "@egresscode/contracts";
import { DEVIN_RATE_LIMIT_WINDOW_ID } from "@egresscode/shared/usageLimits";
import { T, useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { AccountLimits, ResetCredits } from "../usage/UsageLimitsSection";
import { PROVIDER_LABEL } from "../usage/usageProviders";

function isDevinReportAccount(account: UsageLimitsReport["accounts"][number]): boolean {
  return (
    account.driver === "acpRegistry" &&
    (account.limits.windows.some((window) => window.id === DEVIN_RATE_LIMIT_WINDOW_ID) ||
      account.instanceId === "acpRegistry_devin" ||
      Boolean(account.instanceId?.startsWith("acpRegistry_devin_")))
  );
}

export function ComposerUsageLimits({
  report,
  environmentId,
  maxHeight,
  onClose,
}: {
  readonly report: UsageLimitsReport;
  readonly environmentId: EnvironmentId;
  readonly maxHeight: number;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const now = Date.parse(report.createdAt);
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
          const isDevin = isDevinReportAccount(account);
          const driverLabel = isDevin
            ? PROVIDER_LABEL.devin
            : (providerClients.get(account.driver)?.label ?? account.driver);
          const isDefaultInstance =
            String(account.instanceId) === String(account.driver) ||
            (isDevin && String(account.instanceId) === "acpRegistry_devin");
          return (
            <AccountLimits
              key={account.id}
              dense
              first={index === 0}
              driver={account.driver}
              iconUrl={isDevin ? officialAcpRegistryIconUrlForAgentId("devin") : undefined}
              accentColor={account.accentColor}
              label={driverLabel}
              instanceLabel={
                account.instanceId
                  ? account.displayName?.trim() ||
                    (isDefaultInstance ? driverLabel : account.instanceId)
                  : account.label
              }
              detail={account.plan}
              limits={account.limits}
              now={now}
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
        {report.notices.map((notice) => (
          <Text
            key={notice}
            className={
              report.accounts.length === 0
                ? "px-4 py-3 text-xs text-foreground-muted"
                : "border-t border-border-subtle px-4 py-3 text-xs text-foreground-muted"
            }
          >
            {notice}
          </Text>
        ))}
      </ScrollView>
    </View>
  );
}
