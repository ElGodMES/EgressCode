import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, officialAcpRegistryIconUrlForAgentId } from "@egresscode/contracts";
import { providerClients } from "@egresscode/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@egresscode/client-runtime/state/provider-instance-display";
import {
  collectLimitAccounts,
  collectLimitPools,
  DEVIN_RATE_LIMIT_WINDOW_ID,
  displayLimitWindows,
  paceRemainingPercent,
  remainingPercent,
  usageLimitProviderKind,
  type LimitAccount,
  type LimitPool,
  type LimitPoolWindow,
} from "@egresscode/shared/usageLimits";
import {
  collectDevinDisplayIdentities,
  collectExternalUsageLinks,
  cursorUsageWindowDetails,
  devinAccountsForDisplay,
  devinLimitsPresentation,
  devinPlanWindowForDisplay,
  devinPresentationNoticeSanitizer,
  devinUsageWindowDetails,
  emailInitials,
  keyedUsageLimitNotices,
  nextDevinPresentationsDeadlineMs,
  sanitizeDevinContextLabel,
  sanitizeDevinLabelPart,
} from "@egresscode/shared/usageLimitsCopy";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { Fragment, type ReactNode, useId, useState } from "react";
import { Linking, Pressable, View } from "react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Defs, Path, Pattern, Rect, Svg } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import type { MessageResolver } from "../../i18n/messages";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { useNowMinuteMs } from "../../lib/clock";
import { environmentPresentations } from "../../state/presentation";
import {
  refillLabel,
  ResetCredits,
  resetLabels,
  useDevinDeadlineNow,
  useDevinStopEvaluationNow,
} from "./UsageLimitsSection";
import { PROVIDER_LABEL, useProviderColors } from "./usageProviders";

const PACE_LABEL = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
} as const;

function accountUsageKind(account: LimitAccount) {
  return usageLimitProviderKind(
    account.driver,
    account.limits.windows,
    undefined,
    account.usageProviderKind,
  );
}

function isDevinAccount(account: LimitAccount): boolean {
  return accountUsageKind(account) === "devin";
}

function poolUsageKind(pool: LimitPool) {
  return pool.usageProviderKind ?? usageLimitProviderKind(pool.driver, pool.windows);
}

function accountDriverLabel(account: LimitAccount): string {
  if (isDevinAccount(account)) return PROVIDER_LABEL.devin;
  return providerClients.get(account.driver)?.label ?? account.driver;
}

function accountIconUrl(account: LimitAccount): string | null | undefined {
  return (
    account.iconUrl ??
    (isDevinAccount(account) ? officialAcpRegistryIconUrlForAgentId("devin") : undefined)
  );
}

function accountEmail(account: LimitAccount): string | undefined {
  if (account.email) return account.email;
  const displayName = account.displayName?.trim();
  return displayName && displayName.includes("@") ? displayName : undefined;
}

function accountDisplayName(account: LimitAccount): string | null {
  const displayName = account.displayName?.trim();
  if (!displayName || displayName.includes("@")) return null;
  if (isDevinAccount(account)) {
    if (account.environments.length === 0) return null;
    if (
      account.redeem &&
      "instanceId" in account.redeem.input &&
      displayName === String(account.redeem.input.instanceId)
    ) {
      return null;
    }
  }
  return displayName;
}

function accountName(account: LimitAccount, resolve: MessageResolver) {
  const displayName = accountDisplayName(account);
  if (displayName) return displayName;
  const email = accountEmail(account);
  if (!email) return accountDriverLabel(account);
  return emailInitials(email) || resolve(msg("Account", { $context: "fallback account name" }));
}

function accountLabelParts(
  account: LimitAccount,
  resolve: MessageResolver,
  labelOverride?: string,
): { readonly base: string; readonly suffix: string | null; readonly full: string } {
  const base = accountName(account, resolve);
  if (labelOverride && labelOverride !== base && labelOverride.startsWith(`${base} (`)) {
    const suffix = labelOverride.slice(base.length + 1);
    return { base, suffix, full: labelOverride };
  }
  const full = labelOverride ?? base;
  return { base: full, suffix: null, full };
}

function accountHue(email: string) {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

// Same hashed hue as the web account chip, so an account keeps its color across clients.
function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  return (
    <View
      className="size-5 items-center justify-center rounded-full"
      style={{ backgroundColor: `hsl(${hue}, 45%, 82%)` }}
    >
      <Text className="text-[9px] font-ec-bold" style={{ color: `hsl(${hue}, 45%, 28%)` }}>
        {emailInitials(email)}
      </Text>
    </View>
  );
}

// Same gap-and-tick as the Limits rows: two clipped copies of the segment leave a see-through gap.
function PaceGap({
  timeLeft,
  children,
}: {
  readonly timeLeft: number | null;
  readonly children: ReactNode;
}) {
  const [width, setWidth] = useState(0);
  const tickX =
    timeLeft === null || width < 6
      ? null
      : Math.min(Math.max((width * timeLeft) / 100, 3), width - 3);
  return (
    <View
      pointerEvents="none"
      className="absolute inset-0"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {tickX === null
        ? children
        : (
            [
              [0, tickX - 3],
              [tickX + 3, width],
            ] as const
          ).map(([start, end]) => (
            <View
              key={start}
              className="absolute top-0 bottom-0 overflow-hidden"
              style={{ left: start, width: end - start }}
            >
              <View className="absolute top-0 bottom-0" style={{ left: -start, width }}>
                {children}
              </View>
            </View>
          ))}
      {tickX !== null ? (
        <View
          className="absolute top-0.5 bottom-0.5 w-0.5 rounded-full bg-foreground"
          style={{ left: tickX - 1 }}
        />
      ) : null}
    </View>
  );
}

function AccountSegment({
  remaining,
  color,
  refillPercent,
}: {
  readonly remaining: number;
  readonly color: string;
  readonly refillPercent: number;
}) {
  const patternId = useId().replace(/:/g, "");
  const [size, setSize] = useState({ width: 0, height: 0 });
  return (
    <View
      pointerEvents="none"
      className="absolute inset-0"
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        setSize((previous) =>
          previous.width === width && previous.height === height ? previous : { width, height },
        );
      }}
    >
      {size.width > 0 && size.height > 0 ? (
        // Numeric canvas dimensions clear Android SVG geometry cached before a segment resized.
        <Svg width={size.width} height={size.height} accessible={false}>
          <Defs>
            <Pattern id={patternId} width={6} height={6} patternUnits="userSpaceOnUse">
              <Path d="M-1 1L1 -1M0 6L6 0M5 7L7 5" stroke={color} strokeWidth={1} opacity={0.22} />
            </Pattern>
          </Defs>
          {refillPercent > 0 ? (
            <Rect
              x={`${100 - Math.min(100 - remaining, refillPercent)}%`}
              width={`${Math.min(100 - remaining, refillPercent)}%`}
              height="100%"
              fill={`url(#${patternId})`}
            />
          ) : null}
          <Rect width={`${remaining}%`} height="100%" fill={color} opacity={0.35} />
        </Svg>
      ) : null}
    </View>
  );
}

function PoolWindowCard({
  pool,
  color,
  now,
  routeNow = now,
  environmentIds,
  label,
  description,
  accountLabels,
  wide,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly routeNow?: number;
  readonly environmentIds: readonly string[] | null;
  readonly label?: string | null;
  readonly description?: string;
  readonly accountLabels?: ReadonlyMap<string, string> | undefined;
  readonly wide: boolean;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const [barWidth, setBarWidth] = useState(0);
  // Each segment needs room for its account, percent and reset to label itself.
  const segmentWidth = barWidth / Math.max(pool.columns.length, 1);
  const inlineName = wide && segmentWidth >= 220;
  // Keep numbered segments and legend until named allocated accounts with email fit inline.
  const requiresInlineName =
    accountLabels !== undefined &&
    pool.columns.some(
      (member) =>
        member.window !== null &&
        Boolean(accountLabels.get(member.account.key)) &&
        Boolean(accountEmail(member.account)) &&
        Boolean(accountDisplayName(member.account)),
    );
  const inlineLabels = wide && (requiresInlineName ? inlineName : segmentWidth >= 96);
  const inlineReset = wide && segmentWidth >= 150;
  const nextRefill = pool.resets.find((reset) => reset.restoresPercent > 0);
  const openAccount = (account: LimitAccount) =>
    navigation.navigate("SettingsUsageAccount", {
      accountKey: account.key,
      windowId: pool.id,
      windowKind: pool.kind,
      environmentIds,
      now: routeNow,
    });
  const summary = (
    <View className={wide ? "w-44 gap-0.5" : "gap-0.5"}>
      <View className={wide ? "gap-0.5" : "flex-row items-start justify-between gap-3"}>
        <View className="gap-0.5">
          {label !== null ? (
            <Text className="text-sm font-ec-medium text-foreground">{label ?? pool.label}</Text>
          ) : null}
          <View className="flex-row items-baseline gap-1.5">
            <Text className="text-sm text-foreground-muted">
              <T>
                <Text className="text-2xl font-ec-bold tabular-nums text-foreground">
                  <Var>{pool.remainingPercent}</Var>%
                </Text>{" "}
                left
              </T>
            </Text>
          </View>
        </View>
        {pool.pace ? (
          <Text className="text-xs text-foreground-tertiary">{m(PACE_LABEL[pool.pace])}</Text>
        ) : null}
      </View>
      {description ? <Text className="text-xs text-foreground-muted">{description}</Text> : null}
      {nextRefill ? (
        <Text className="text-xs tabular-nums text-foreground-muted">
          {refillLabel(nextRefill.member.window, now, nextRefill.restoresPercent, m)}
        </Text>
      ) : null}
    </View>
  );
  const barHeight = wide ? "h-7" : "h-5";
  const bar = (
    <View
      // Only expand the bar's hit area when no legend action is available.
      className={`flex-row items-center gap-1 ${inlineLabels ? "min-h-[44px]" : barHeight}`}
      onLayout={(event) => setBarWidth(event.nativeEvent.layout.width)}
    >
      {pool.columns.map((member, index) => {
        if (!member.window) return <View key={member.account.key} className="min-w-0 flex-1" />;
        const { account, window } = member;
        const labelParts = accountLabelParts(account, m, accountLabels?.get(account.key));
        const timeLeft = paceRemainingPercent(window, now);
        const credits = account.limits.resetCredits?.availableCount ?? 0;
        const resetsIn = resetLabels(window, now, m)?.compact;
        const devinWindowLabel = isDevinAccount(account)
          ? devinUsageWindowDetails(window, m)?.label
          : undefined;
        const baseSegmentLabel =
          timeLeft === null
            ? gt("Segment {index}, {account}, {remaining}% left", {
                index: index + 1,
                account: labelParts.full,
                remaining: remainingPercent(window),
              })
            : gt("Segment {index}, {account}, {remaining}% left, {timeLeft}% of the window left", {
                index: index + 1,
                account: labelParts.full,
                remaining: remainingPercent(window),
                timeLeft,
              });
        return (
          <Pressable
            key={account.key}
            accessibilityRole="button"
            accessibilityLabel={
              devinWindowLabel ? `${baseSegmentLabel}, ${devinWindowLabel}` : baseSegmentLabel
            }
            accessibilityHint={gt("Show account details")}
            onPress={() => openAccount(account)}
            hitSlop={inlineLabels ? { top: 8, bottom: 8 } : undefined}
            className={`min-w-0 flex-1 rounded-md ${barHeight}`}
          >
            <PaceGap timeLeft={timeLeft}>
              <View className="absolute inset-0 rounded-md bg-subtle" />
              <View className="absolute inset-0 overflow-hidden rounded-md">
                <AccountSegment
                  remaining={remainingPercent(window)}
                  color={normalizeProviderAccentColor(account.accentColor) ?? color}
                  refillPercent={window.resetsAt ? member.refillPercent : 0}
                />
              </View>
            </PaceGap>
            {inlineLabels ? (
              <View
                pointerEvents="none"
                className="absolute inset-0 flex-row items-center justify-between gap-2 overflow-hidden rounded-md px-2"
              >
                <View className="min-w-0 shrink flex-row items-center gap-1.5">
                  {accountEmail(account) ? <AccountChip email={accountEmail(account)!} /> : null}
                  {accountEmail(account) && !(accountDisplayName(account) && inlineName) ? (
                    labelParts.suffix ? (
                      <Text className="shrink-0 text-xs font-ec-medium tabular-nums text-foreground">
                        {" "}
                        {labelParts.suffix}
                      </Text>
                    ) : null
                  ) : labelParts.suffix ? (
                    <View className="min-w-0 shrink flex-row items-baseline">
                      <Text
                        numberOfLines={1}
                        className="min-w-0 shrink text-xs font-ec-medium text-foreground"
                      >
                        {labelParts.base}
                      </Text>
                      <Text className="shrink-0 text-xs font-ec-medium tabular-nums text-foreground">
                        {" "}
                        {labelParts.suffix}
                      </Text>
                    </View>
                  ) : (
                    <Text
                      numberOfLines={1}
                      className="min-w-0 shrink text-xs font-ec-medium text-foreground"
                    >
                      {labelParts.base}
                    </Text>
                  )}
                  <Text className="text-sm font-ec-bold tabular-nums text-foreground">
                    {remainingPercent(window)}%
                  </Text>
                </View>
                {inlineReset && (resetsIn || credits) ? (
                  <View className="shrink-0 flex-row items-center gap-1 rounded bg-grouped-card/85 px-1.5 py-0.5">
                    {resetsIn ? (
                      <>
                        <SymbolView
                          name="arrow.clockwise"
                          size={11}
                          tintColorClassName="accent-foreground-muted"
                        />
                        <Text className="text-xs tabular-nums text-foreground-muted">
                          {resetsIn}
                        </Text>
                      </>
                    ) : null}
                    {credits ? (
                      <>
                        <SymbolView name="ticket" size={12} tintColorClassName="accent-icon" />
                        <Text className="text-xs font-ec-medium tabular-nums text-foreground">
                          {credits}
                        </Text>
                      </>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : (
              <View
                pointerEvents="none"
                className="absolute inset-0 items-center justify-center overflow-hidden rounded-md"
              >
                <Text
                  numberOfLines={1}
                  className="max-w-full shrink text-xs font-ec-medium tabular-nums text-foreground"
                >
                  {index + 1}
                </Text>
              </View>
            )}
          </Pressable>
        );
      })}
    </View>
  );
  const twoColumnLegend = pool.columns.filter((member) => member.window).length > 1;
  const legend = (
    <View className={twoColumnLegend ? "flex-row flex-wrap" : undefined}>
      {pool.columns.map(({ account, window }, index) => {
        if (!window) return null;
        const labelParts = accountLabelParts(account, m, accountLabels?.get(account.key));
        const segmentColor = normalizeProviderAccentColor(account.accentColor) ?? color;
        const credits = account.limits.resetCredits?.availableCount ?? 0;
        const reset = resetLabels(window, now, m);
        const resetsIn = reset?.full;
        const devinWindowLabel = isDevinAccount(account)
          ? devinUsageWindowDetails(window, m)?.label
          : undefined;
        const baseLegendLabel =
          resetsIn && credits
            ? gt(
                "Segment {index}, {account}, {remaining}% left, {resetsIn}, {credits, plural, other {{credits} reset credits banked}}",
                {
                  index: index + 1,
                  account: labelParts.full,
                  remaining: remainingPercent(window),
                  resetsIn,
                  credits,
                },
              )
            : resetsIn
              ? gt("Segment {index}, {account}, {remaining}% left, {resetsIn}", {
                  index: index + 1,
                  account: labelParts.full,
                  remaining: remainingPercent(window),
                  resetsIn,
                })
              : credits
                ? gt(
                    "Segment {index}, {account}, {remaining}% left, {credits, plural, other {{credits} reset credits banked}}",
                    {
                      index: index + 1,
                      account: labelParts.full,
                      remaining: remainingPercent(window),
                      credits,
                    },
                  )
                : gt("Segment {index}, {account}, {remaining}% left", {
                    index: index + 1,
                    account: labelParts.full,
                    remaining: remainingPercent(window),
                  });
        return (
          <Pressable
            key={account.key}
            accessibilityRole="button"
            accessibilityLabel={
              devinWindowLabel ? `${baseLegendLabel}, ${devinWindowLabel}` : baseLegendLabel
            }
            accessibilityHint={gt("Show account details")}
            onPress={() => openAccount(account)}
            className={`min-h-[44px] min-w-0 flex-row items-center gap-1.5 active:opacity-60${twoColumnLegend ? " w-1/2 pe-2" : ""}`}
          >
            <View className="relative size-5 items-center justify-center overflow-hidden rounded-md bg-subtle-strong">
              <View
                pointerEvents="none"
                className="absolute inset-0"
                style={{ backgroundColor: segmentColor, opacity: 0.35 }}
              />
              <Text className="text-xs font-ec-medium tabular-nums text-foreground">
                {index + 1}
              </Text>
            </View>
            {labelParts.suffix ? (
              <View className="min-w-0 flex-1 flex-row items-baseline">
                <Text
                  numberOfLines={1}
                  className="min-w-0 shrink text-sm font-ec-medium text-foreground"
                >
                  {labelParts.base}
                </Text>
                <Text className="shrink-0 text-sm font-ec-medium tabular-nums text-foreground">
                  {" "}
                  {labelParts.suffix}
                </Text>
              </View>
            ) : (
              <Text
                numberOfLines={1}
                className="min-w-0 flex-1 text-sm font-ec-medium text-foreground"
              >
                {labelParts.base}
              </Text>
            )}
            <Text className="text-sm font-ec-medium tabular-nums text-foreground">
              {remainingPercent(window)}%
            </Text>
            <View className="min-w-0 shrink flex-row items-center gap-1">
              {resetsIn ? (
                <>
                  <SymbolView
                    name="arrow.clockwise"
                    size={12}
                    tintColorClassName="accent-foreground-muted"
                  />
                  <Text
                    numberOfLines={1}
                    className="shrink text-xs tabular-nums text-foreground-muted"
                  >
                    {reset?.compact}
                  </Text>
                </>
              ) : null}
              {credits ? (
                <>
                  {resetsIn ? <Text className="text-xs text-foreground-tertiary">·</Text> : null}
                  <SymbolView name="ticket" size={13} tintColorClassName="accent-icon" />
                  <Text className="text-xs font-ec-medium tabular-nums text-foreground">
                    {credits}
                  </Text>
                </>
              ) : null}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
  if (wide) {
    return (
      <View className="flex-row items-center gap-6 rounded-[24px] border-continuous bg-grouped-card px-4 py-2.5">
        {summary}
        <View className="min-w-0 flex-1">
          {bar}
          {inlineLabels ? null : legend}
        </View>
      </View>
    );
  }
  return (
    <View className="gap-1.5 rounded-[24px] border-continuous bg-grouped-card px-4 py-2">
      {summary}
      {bar}
      {legend}
    </View>
  );
}

function DevinPoolAccountStatus({
  account,
  accountLabel,
  now,
  showAccountName,
  sanitizeNotice,
}: {
  readonly account: LimitAccount;
  readonly accountLabel?: string | undefined;
  readonly now: number;
  readonly showAccountName: boolean;
  readonly sanitizeNotice: (text: string) => string;
}) {
  const m = useMessages();
  const devinNow = useDevinStopEvaluationNow(account.limits.windows, now);
  const { notice, status } = devinLimitsPresentation(account.limits, devinNow, m, sanitizeNotice);
  if (!notice && !status) return null;
  const label = accountLabel ?? accountName(account, m);
  const prefix = showAccountName ? (
    <Text className="font-ec-medium text-foreground">{label} · </Text>
  ) : null;
  const statusResetsIn = status ? resetLabels(status.window, devinNow, m)?.full : null;
  return (
    <View className="gap-0.5 px-1">
      {notice ? (
        <Text className="text-xs text-foreground-muted">
          {prefix}
          {notice}
        </Text>
      ) : null}
      {status ? (
        <Text className="text-xs text-foreground-muted">
          {prefix}
          <Text className="font-ec-medium text-foreground">{status.label}</Text>{" "}
          {status.description}
          {statusResetsIn ? ` · ${statusResetsIn}` : ""}
        </Text>
      ) : null}
    </View>
  );
}

export function UsageLimitsSection({
  now,
  failedLabels,
  selectedEnvironmentIds,
  wide = false,
}: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly wide?: boolean;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const selected =
    selectedEnvironmentIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));
  const devinNow = useDevinDeadlineNow(
    (currentNow) => nextDevinPresentationsDeadlineMs(selected, currentNow),
    now,
  );
  const accounts = devinAccountsForDisplay(collectLimitAccounts(selected, devinNow), devinNow);
  const pools = collectLimitPools(accounts, now).map((pool) =>
    poolUsageKind(pool) === "devin"
      ? (collectLimitPools(pool.accounts, devinNow)[0] ?? pool)
      : pool,
  );
  const m = useMessages();
  const devinNoticeSanitizer = devinPresentationNoticeSanitizer(selected);
  const {
    accountLabels: devinAccountLabels,
    competingAccountKeys: competingDevinAccountKeys,
    notices,
  } = collectDevinDisplayIdentities(selected, m, devinNow, accounts, devinNoticeSanitizer);
  const safeFailedLabels = failedLabels.map((label) => sanitizeDevinLabelPart(label, label));
  const externalLinks = collectExternalUsageLinks(selected, m);
  const colors = useProviderColors();
  const gt = useGT();
  return (
    <View className="gap-4">
      {pools.length === 0 &&
      notices.length === 0 &&
      safeFailedLabels.length === 0 &&
      externalLinks.length === 0 ? (
        <Text className="py-12 text-center text-base text-foreground-muted">
          {selected.size === 0
            ? gt("Select an environment to see limits.")
            : gt("No provider on the selected environments reports subscription limits.")}
        </Text>
      ) : null}
      {pools.map((pool) => {
        const poolKind = poolUsageKind(pool);
        const isDevin = poolKind === "devin";
        const sectionNow = isDevin ? devinNow : now;
        const windows = displayLimitWindows(pool).filter(
          (window) => !isDevin || window.id !== DEVIN_RATE_LIMIT_WINDOW_ID,
        );
        const poolLabel = isDevin
          ? PROVIDER_LABEL.devin
          : (providerClients.get(pool.driver)?.label ?? pool.driver);
        const poolIconUrl =
          pool.accounts.find((account) => account.iconUrl)?.iconUrl ??
          (isDevin ? officialAcpRegistryIconUrlForAgentId("devin") : undefined);
        const devinLabels = isDevin ? devinAccountLabels : undefined;
        const devinStatusAccounts = isDevin
          ? pool.accounts.filter((account) => {
              const presentation = devinLimitsPresentation(
                account.limits,
                sectionNow,
                m,
                devinNoticeSanitizer,
              );
              return presentation.notice !== null || presentation.status !== null;
            })
          : [];
        return (
          <Fragment key={JSON.stringify([pool.driver, poolKind ?? pool.driver])}>
            <View className="gap-2">
              <View className="flex-row items-center gap-2 px-1">
                <ProviderIcon provider={pool.driver} iconUrl={poolIconUrl} size={18} />
                <Text className="text-base font-ec-medium text-foreground">{poolLabel}</Text>
              </View>
              {windows.map((window) => {
                const details =
                  pool.driver === "cursor"
                    ? cursorUsageWindowDetails(window.id, pool, m)
                    : isDevin
                      ? devinUsageWindowDetails(window, m)
                      : undefined;
                return (
                  <PoolWindowCard
                    key={`${window.kind}:${window.id}`}
                    pool={window}
                    color={colors[poolKind ?? "codex"]}
                    now={sectionNow}
                    routeNow={now}
                    environmentIds={
                      selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds]
                    }
                    label={details?.label}
                    description={details?.description}
                    accountLabels={devinLabels}
                    wide={wide}
                  />
                );
              })}
              {devinStatusAccounts.map((account) => (
                <DevinPoolAccountStatus
                  key={account.key}
                  account={account}
                  accountLabel={devinLabels?.get(account.key)}
                  now={sectionNow}
                  showAccountName={
                    pool.accounts.length > 1 || competingDevinAccountKeys.has(account.key)
                  }
                  sanitizeNotice={devinNoticeSanitizer}
                />
              ))}
            </View>
          </Fragment>
        );
      })}
      {externalLinks.map((link) => (
        <View key={link.url} className="gap-3 rounded-xl border border-border-subtle p-4">
          <Text className="text-base font-ec-medium text-foreground">{link.label}</Text>
          <Text className="text-xs text-foreground-muted">{link.accounts.join(", ")}</Text>
          {link.message ? (
            <Text className="text-sm text-foreground-muted">
              {devinNoticeSanitizer(link.message)}
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="link"
            className="min-h-11 justify-center"
            onPress={() => void Linking.openURL(link.url).catch(() => undefined)}
          >
            <Text className="text-sm font-ec-medium text-primary">
              <T>Manage usage</T>
            </Text>
          </Pressable>
        </View>
      ))}
      {notices.length > 0 || safeFailedLabels.length > 0 ? (
        <View
          accessible
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="flex-row items-start gap-2 rounded-xl border border-warning-border bg-warning px-3.5 py-3"
        >
          <SymbolView
            name="exclamationmark.triangle"
            size={16}
            tintColorClassName="accent-warning-foreground"
          />
          <View className="min-w-0 flex-1 gap-0.5">
            {keyedUsageLimitNotices(notices).map((notice) => (
              <Text key={notice.key} className="text-sm font-ec-medium text-warning-foreground">
                {notice.text}
              </Text>
            ))}
            {safeFailedLabels.length > 0 ? (
              <Text className="text-sm font-ec-medium text-warning-foreground">
                <T>
                  <Var>{safeFailedLabels.join(", ")}</Var> could not refresh limits. Showing the
                  last known values.
                </T>
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

type AccountScreenProps = StaticScreenProps<{
  accountKey: string;
  windowId: string;
  windowKind: LimitPoolWindow["kind"];
  environmentIds: readonly string[] | null;
  now: number;
}>;

function RedactedAccountEmail({ email }: { readonly email: string }) {
  const [revealed, setRevealed] = useState(false);
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={revealed ? gt("Hide account email") : gt("Reveal account email")}
      onPress={() => setRevealed((value) => !value)}
      className="min-h-[44px] justify-center"
    >
      <Text className="text-sm text-foreground-muted">{revealed ? email : "••••••@••••••"}</Text>
    </Pressable>
  );
}

export function UsageLimitAccountScreen({ route }: AccountScreenProps) {
  const insets = useSafeAreaInsets();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const minuteNow = useNowMinuteMs();
  const { accountKey, windowId, windowKind, environmentIds, now } = route.params;
  const evaluationNow = Math.max(now, minuteNow);
  const selectedIds =
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id)));
  const selected =
    selectedIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedIds.has(id)));
  const devinNow = useDevinDeadlineNow(
    (currentNow) => nextDevinPresentationsDeadlineMs(selected, currentNow),
    evaluationNow,
  );
  const accounts = devinAccountsForDisplay(collectLimitAccounts(selected, devinNow), devinNow);
  const account = accounts.find((candidate) => candidate.key === accountKey);
  const isDevin = account ? isDevinAccount(account) : false;
  const effectiveNow = isDevin ? devinNow : evaluationNow;
  const poolGroup = collectLimitPools(accounts, isDevin ? devinNow : now).find((candidate) =>
    candidate.accounts.some((member) => member.key === accountKey),
  );
  const pool = poolGroup?.windows.find(
    (candidate) => candidate.id === windowId && candidate.kind === windowKind,
  );
  const rawWindow = pool?.members.find((member) => member.account.key === accountKey)?.window;
  const window = rawWindow && isDevin ? devinPlanWindowForDisplay(rawWindow, devinNow) : rawWindow;
  const evenPace = window ? paceRemainingPercent(window, effectiveNow) : null;
  const reset = pool?.resets.find((candidate) => candidate.member.account.key === accountKey);
  const gt = useGT();
  const m = useMessages();
  const devinDetails = isDevin && window ? devinUsageWindowDetails(window, m) : undefined;
  const devinNoticeSanitizer = isDevin ? devinPresentationNoticeSanitizer(selected) : undefined;
  const devinStatus =
    isDevin && account
      ? devinLimitsPresentation(account.limits, devinNow, m, devinNoticeSanitizer).status
      : null;
  const devinStatusResetsIn = devinStatus
    ? resetLabels(devinStatus.window, devinNow, m)?.full
    : null;
  const devinLabels = isDevin
    ? collectDevinDisplayIdentities(selected, m, devinNow, accounts, devinNoticeSanitizer)
        .accountLabels
    : undefined;
  const labelParts = account ? accountLabelParts(account, m, devinLabels?.get(account.key)) : null;
  const displayName = account ? accountDisplayName(account) : null;
  const email = account ? accountEmail(account) : undefined;
  const sourceText =
    account && isDevin
      ? sanitizeDevinContextLabel(account.sourceLabel)
      : (account?.sourceLabel ?? null);
  return (
    <SettingsScreen title={gt("Account", { $context: "screen title" })}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {!account || !window ? (
          <Text className="text-base text-foreground-muted">
            <T>This account is no longer reporting limits on the selected environments.</T>
          </Text>
        ) : (
          <>
            <View className="gap-2">
              <View className="flex-row items-center gap-2">
                <ProviderIcon
                  provider={account.driver}
                  iconUrl={accountIconUrl(account)}
                  size={24}
                />
                {labelParts?.suffix ? (
                  <View className="min-w-0 flex-1 flex-row items-baseline">
                    <Text
                      numberOfLines={1}
                      className="min-w-0 shrink text-xl font-ec-bold text-foreground"
                    >
                      {labelParts.base}
                    </Text>
                    <Text className="shrink-0 text-xl font-ec-bold tabular-nums text-foreground">
                      {" "}
                      {labelParts.suffix}
                    </Text>
                  </View>
                ) : (
                  <Text className="flex-1 text-xl font-ec-bold text-foreground">
                    {displayName ?? accountDriverLabel(account)}
                  </Text>
                )}
              </View>
              {email ? (
                <RedactedAccountEmail key={`${account.key}\0${email}`} email={email} />
              ) : null}
              {account.plan ? (
                <Text selectable className="text-sm text-foreground-muted">
                  {account.plan}
                </Text>
              ) : null}
            </View>
            <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-ec-medium text-foreground">
                {devinDetails?.label ?? window.label}
              </Text>
              <Text className="text-3xl font-ec-bold tabular-nums text-foreground">
                <T>
                  <Var>{remainingPercent(window)}</Var>% left
                </T>
              </Text>
              {devinDetails?.description ? (
                <Text className="text-sm text-foreground-muted">{devinDetails.description}</Text>
              ) : null}
              {window.resetsAt ? (
                <Text selectable className="text-sm text-foreground-muted">
                  <T>
                    Resets{" "}
                    <Var>
                      {new Date(window.resetsAt).toLocaleString(undefined, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </Var>
                  </T>
                </Text>
              ) : null}
              {evenPace !== null ? (
                <Text className="text-sm text-foreground-muted">
                  <T>
                    Even pace: <Var>{evenPace}</Var>% left by now
                  </T>
                </Text>
              ) : null}
              {reset && reset.restoresPercent > 0 ? (
                <Text className="text-sm text-foreground-muted">
                  <T>
                    Restores <Var>{reset.restoresPercent}</Var>% of the pool
                  </T>
                </Text>
              ) : null}
            </View>
            {devinStatus ? (
              <View className="gap-1.5 rounded-[24px] border-continuous bg-grouped-card p-4">
                <Text className="text-sm font-ec-medium text-foreground">{devinStatus.label}</Text>
                <Text className="text-sm text-foreground-muted">{devinStatus.description}</Text>
                {devinStatusResetsIn ? (
                  <Text className="text-sm tabular-nums text-foreground-muted">
                    {devinStatusResetsIn}
                  </Text>
                ) : null}
              </View>
            ) : null}
            <View className="gap-2 rounded-[24px] border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-ec-medium text-foreground">
                {account.environments.length
                  ? gt("Signed in", {
                      $context: "heading for environments signed in to the account",
                    })
                  : gt("Source", { $context: "heading for where account limits come from" })}
              </Text>
              {account.environments.length ? (
                account.environments.map((environment) => (
                  <Text key={environment.environmentId} className="text-sm text-foreground-muted">
                    {isDevin
                      ? sanitizeDevinLabelPart(environment.label, environment.label)
                      : environment.label}
                  </Text>
                ))
              ) : (
                <Text className="text-sm text-foreground-muted">{sourceText}</Text>
              )}
            </View>
            {account.redeem && account.limits.resetCredits ? (
              <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
                <Text className="text-sm font-ec-medium text-foreground">
                  <T>Reset credits</T>
                </Text>
                <ResetCredits
                  key={account.key}
                  environmentId={account.redeem.environmentId}
                  input={account.redeem.input}
                  credits={account.limits.resetCredits}
                  now={now}
                />
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
