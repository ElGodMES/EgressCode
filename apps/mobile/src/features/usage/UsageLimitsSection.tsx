import { errorDisplayMessage } from "@egresscode/client-runtime/errors";
import * as Dialog from "../../components/ui/Dialog";
import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import { normalizeProviderAccentColor } from "@egresscode/client-runtime/state/provider-instance-display";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderConsumeResetCreditOutcome,
  type ProviderConsumeResetCreditInput,
  type ServerProvider,
  type ServerProviderResetCredits,
  type ServerProviderUsageWindow,
  type UsageProviderKind,
} from "@egresscode/contracts";
import {
  type ResetCreditChoice,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  resetCountdown,
  usageLimitProviderKind,
} from "@egresscode/shared/usageLimits";
import {
  devinLimitsPresentation,
  devinPlanWindowForDisplay,
  devinUsageWindowDetails,
  formatDuration,
  limitsNotice,
  nextDevinLimitDeadlineMs,
  resetCreditChoices,
  sanitizeDevinLabelPart,
} from "@egresscode/shared/usageLimitsCopy";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { type ReactNode, useContext, useRef, useState } from "react";
import { Atom } from "effect/reactivity";
import { Linking, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { m as resolveNow, type MessageResolver } from "../../i18n/messages";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useDeadlinePassed, useNowMinuteMs } from "../../lib/clock";
import {
  environmentIdsKey,
  limitsAutoRefreshSetAtom,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
} from "./usageLimitsRefresh";
import { useProviderColors } from "./usageProviders";

const PACE_LABEL = {
  ahead: msg("ahead of pace"),
  on: msg("on pace"),
  under: msg("under pace"),
} as const;

type Driver = ServerProvider["driver"];

function useBarColor(driver: Driver, kindOverride?: UsageProviderKind | null): string | null {
  const colors = useProviderColors();
  const kind = usageLimitProviderKind(driver, undefined, undefined, kindOverride);
  return kind ? colors[kind] : null;
}

function WindowRow(props: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string | null;
  readonly now: number;
  readonly isDevin?: boolean;
}) {
  const { now, isDevin = false } = props;
  const window = isDevin ? devinPlanWindowForDisplay(props.window, now) : props.window;
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const pace = paceOf(window, now);
  const m = useMessages();
  const resetsIn = resetLabels(window, now, m)?.full;
  const details = isDevin ? devinUsageWindowDetails(window, m) : undefined;
  const [barWidth, setBarWidth] = useState(0);
  const tickX =
    timeLeft === null || barWidth < 6
      ? null
      : Math.min(Math.max((barWidth * timeLeft) / 100, 3), barWidth - 3);
  const bar = (
    <View
      className="h-1.5 flex-row overflow-hidden rounded-full bg-subtle"
      style={barWidth > 0 ? { width: barWidth } : undefined}
    >
      <View
        className={
          remaining <= 10
            ? "h-full rounded-full bg-red-500"
            : remaining <= 30
              ? "h-full rounded-full bg-amber-500"
              : "h-full rounded-full bg-foreground"
        }
        style={[
          { flex: remaining },
          remaining > 30 && props.color ? { backgroundColor: props.color } : null,
        ]}
      />
      <View style={{ flex: 100 - remaining }} />
    </View>
  );
  return (
    <View className="gap-1">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="text-sm text-foreground">{details?.label ?? window.label}</Text>
        <Text className="text-sm font-ec-medium tabular-nums text-foreground">
          <T>
            <Var>{remaining}</Var>% left
          </T>
        </Text>
      </View>
      <View
        className="h-3 justify-center"
        onLayout={(event) => setBarWidth(event.nativeEvent.layout.width)}
      >
        {tickX === null ? (
          bar
        ) : (
          <View className="h-1.5">
            {/* Clip the same full-width bar so neither fill proportions nor corner radii change. */}
            {(
              [
                [0, tickX - 3],
                [tickX + 3, barWidth],
              ] as const
            ).map(([start, end]) => (
              <View
                key={start}
                className="absolute top-0 bottom-0 overflow-hidden"
                style={{ left: start, width: end - start }}
              >
                <View style={{ marginLeft: -start }}>{bar}</View>
              </View>
            ))}
          </View>
        )}
        {tickX !== null ? (
          <View
            className="absolute top-px bottom-px w-0.5 rounded-full bg-foreground"
            style={{ left: tickX - 1 }}
          />
        ) : null}
      </View>
      {details?.description ? (
        <Text className="text-xs text-foreground-muted">{details.description}</Text>
      ) : null}
      {pace || resetsIn ? (
        <View className="flex-row justify-between gap-3">
          <Text className="text-xs text-foreground-tertiary">
            {pace ? m(PACE_LABEL[pace]) : ""}
          </Text>
          <Text className="text-xs tabular-nums text-foreground-tertiary">{resetsIn ?? ""}</Text>
        </View>
      ) : null}
    </View>
  );
}

function AccountInstanceLabel({
  value,
  redacted,
}: {
  readonly value: string;
  readonly redacted?: boolean;
}) {
  const shouldRedact = redacted ?? value.includes("@");
  const [revealed, setRevealed] = useState(false);
  const gt = useGT();
  if (!shouldRedact) {
    return (
      <Text className="shrink text-xs text-foreground-tertiary" numberOfLines={1}>
        · {value}
      </Text>
    );
  }
  return (
    <Pressable
      className="shrink active:opacity-60"
      accessibilityRole="button"
      accessibilityLabel={revealed ? gt("Hide account label") : gt("Reveal account label")}
      onPress={() => setRevealed((current) => !current)}
    >
      <Text className="text-xs text-foreground-tertiary" numberOfLines={1}>
        · {revealed ? value : "••••••@••••••"}
      </Text>
    </Pressable>
  );
}

export function useDevinDeadlineNow(
  nextDeadlineFrom: (currentNow: number) => number | null,
  baseNow: number,
): number {
  const [lastPassedAt, setLastPassedAt] = useState<number | null>(null);
  const currentNow = lastPassedAt !== null ? Math.max(baseNow, lastPassedAt) : baseNow;
  const nextDeadline = nextDeadlineFrom(currentNow);
  const passed = useDeadlinePassed(nextDeadline);
  if (passed && nextDeadline !== null) {
    const nextNow = Math.max(currentNow, nextDeadline);
    if (lastPassedAt !== nextNow) setLastPassedAt(nextNow);
    return nextNow;
  }
  return currentNow;
}

export function useDevinStopEvaluationNow(
  windows: ReadonlyArray<ServerProviderUsageWindow> | null,
  baseNow: number,
): number {
  return useDevinDeadlineNow(
    (currentNow) => (windows ? nextDevinLimitDeadlineMs(windows, currentNow) : null),
    baseNow,
  );
}

export function AccountLimits(props: {
  readonly driver: Driver;
  readonly usageProviderKind?: UsageProviderKind | null | undefined;
  readonly iconUrl?: string | null | undefined;
  readonly accentColor?: string | undefined;
  readonly label: string;
  readonly instanceLabel: string;
  readonly instanceSegments?: ReadonlyArray<{
    readonly key: string;
    readonly text: string;
    readonly redacted: boolean;
  }>;
  readonly instanceSuffix?: string | null | undefined;
  readonly detail: string | undefined;
  readonly limits: ServerProvider["usageLimits"];
  readonly now: number;
  readonly first: boolean;
  readonly dense?: boolean;
  readonly sanitizeNotice?: ((text: string) => string) | undefined;
  readonly trailing?: ReactNode;
  readonly footer?: ReactNode;
}) {
  const { limits, now, dense = false } = props;
  const resolvedKind = usageLimitProviderKind(
    props.driver,
    limits?.windows,
    undefined,
    props.usageProviderKind,
  );
  const isDevin = resolvedKind === "devin";
  const providerColor = useBarColor(props.driver, resolvedKind);
  const color = normalizeProviderAccentColor(props.accentColor) ?? providerColor;
  const m = useMessages();
  const devinNow = useDevinStopEvaluationNow(isDevin && limits ? limits.windows : null, now);
  if (!limits) return null;
  const devin = isDevin ? devinLimitsPresentation(limits, devinNow, m, props.sanitizeNotice) : null;
  const rawGenericNotice = devin ? null : limitsNotice(limits, m);
  const notice = devin
    ? devin.notice
    : rawGenericNotice !== null && props.sanitizeNotice
      ? props.sanitizeNotice(rawGenericNotice)
      : rawGenericNotice;
  const windows = devin ? devin.windows : notice ? [] : limits.windows;
  const status = devin?.status ?? null;
  const statusResetsIn = status ? resetLabels(status.window, devinNow, m)?.full : null;
  const externalUsage = limits.externalUsage;
  const padding = dense ? "px-4 py-3" : "p-4";
  return (
    <View
      className={
        props.first ? `gap-3 ${padding}` : `gap-3 border-t border-border-subtle ${padding}`
      }
    >
      <View className="flex-row items-center gap-2">
        <ProviderIcon provider={props.driver} iconUrl={props.iconUrl} size={16} />
        <View className="min-w-0 flex-1 flex-row items-baseline gap-2">
          <Text className="text-base font-ec-medium text-foreground">{props.label}</Text>
          {props.instanceSegments !== undefined ? (
            props.instanceSegments.map((segment) => (
              <AccountInstanceLabel
                key={segment.key}
                value={segment.text}
                redacted={segment.redacted}
              />
            ))
          ) : props.instanceLabel !== props.label ? (
            <AccountInstanceLabel key={props.instanceLabel} value={props.instanceLabel} />
          ) : null}
          {props.instanceSuffix ? (
            <Text className="shrink-0 text-xs tabular-nums text-foreground-tertiary">
              {props.instanceSuffix}
            </Text>
          ) : null}
          {props.detail ? (
            <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
              · {props.detail}
            </Text>
          ) : null}
        </View>
        {props.trailing}
      </View>
      {notice ? <Text className="text-sm text-foreground-muted">{notice}</Text> : null}
      {windows.length > 0 ? (
        <View className="gap-3">
          {windows.map((window) => (
            <WindowRow
              key={window.id}
              window={window}
              color={color}
              now={isDevin ? devinNow : now}
              isDevin={isDevin}
            />
          ))}
        </View>
      ) : null}
      {status ? (
        <View className="gap-0.5">
          <Text className="text-xs font-ec-medium text-foreground">{status.label}</Text>
          <Text className="text-xs text-foreground-muted">{status.description}</Text>
          {statusResetsIn ? (
            <Text className="text-xs tabular-nums text-foreground-tertiary">{statusResetsIn}</Text>
          ) : null}
        </View>
      ) : null}
      {externalUsage ? (
        <Pressable
          accessibilityRole="link"
          className="min-h-11 justify-center"
          onPress={() => void Linking.openURL(externalUsage.url).catch(() => undefined)}
        >
          <Text className="text-sm font-ec-medium text-primary">
            <T>Manage usage</T>
          </Text>
        </Pressable>
      ) : null}
      {props.footer}
    </View>
  );
}

const OUTCOME_TEXT: Record<ProviderConsumeResetCreditOutcome, string> = {
  reset: msg("Reset applied. Your windows have cleared."),
  nothingToReset: msg("Nothing to reset right now."),
  noCredit: msg("No reset credit left."),
  alreadyRedeemed: msg("That credit was already redeemed."),
};

export function ResetCredits(props: {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly credits: ServerProviderResetCredits;
  readonly now: number;
  readonly dense?: boolean;
}) {
  const { environmentId, input, credits, now, dense = false } = props;
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const gt = useGT();
  const m = useMessages();
  if (dense && credits.availableCount === 0 && status === null) return null;

  const redeem = async (choice: ResetCreditChoice) => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    setBusy(true);
    setStatus(null);
    const result = await consume({ environmentId, input: choice.input });
    setBusy(false);
    if (result._tag === "Success") {
      setStatus(result.value.warning ?? resolveNow(OUTCOME_TEXT[result.value.outcome]));
      return;
    }
    setStatus(
      "error" in result.cause && result.cause.error instanceof Error
        ? (errorDisplayMessage(result.cause.error, resolveNow) ?? result.cause.error.message)
        : resolveNow(msg("Could not use the reset credit.")),
    );
  };

  const confirm = (choice: ResetCreditChoice) => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    Dialog.alert(resolveNow(msg("Use a reset credit?")), choice.confirmDescription, [
      { text: resolveNow(msg("Cancel")), style: "cancel" },
      { text: resolveNow(msg("Use credit")), onPress: () => void redeem(choice) },
    ]);
  };

  return (
    <View className="gap-1">
      {resetCreditChoices(credits, input, now, false, m).map((choice) => (
        <View key={choice.key} className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
          <Text className="text-xs tabular-nums text-foreground-tertiary">{choice.summary}</Text>
          {choice.availableCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: busy || !canManageProviders }}
              disabled={busy || !canManageProviders}
              onPress={() => confirm(choice)}
              className={
                dense
                  ? "rounded-full bg-subtle-strong px-2.5 py-1 disabled:opacity-[0.45]"
                  : "min-h-[44px] justify-center rounded-full bg-subtle-strong px-3 py-1.5 disabled:opacity-[0.45]"
              }
            >
              <Text
                className={
                  dense
                    ? "text-xs font-ec-medium text-foreground"
                    : "text-sm font-ec-medium text-foreground"
                }
              >
                {busy
                  ? gt("Using…", { $context: "reset credit is being used" })
                  : choice.actionLabel}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ))}
      {!canManageProviders ? (
        <Text className="text-xs text-foreground-tertiary">
          <T>This connection cannot manage provider accounts.</T>
        </Text>
      ) : null}
      {status ? <Text className="text-sm text-foreground">{status}</Text> : null}
    </View>
  );
}

const IDLE_ATOM = Atom.make(undefined);

export function useRefreshLimits(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  active = false,
) {
  const registry = useContext(RegistryContext);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const now = useNowMinuteMs();
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const selected = [...presentations].filter(
    ([environmentId]) =>
      selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId),
  );
  const connectedIds = selected
    .filter(([, presentation]) => presentation.connection.phase === "connected")
    .map(([environmentId]) => environmentId);
  const connectedKey = environmentIdsKey(connectedIds);
  useAtomMount(active && connectedKey !== "" ? limitsAutoRefreshSetAtom(connectedKey) : IDLE_ATOM);
  const failedIds = new Set(
    useAtomValue(limitsRefreshFailuresAtom(environmentIdsKey(selected.map(([id]) => id)))),
  );
  const failedLabels = selected
    .filter(([environmentId]) => failedIds.has(environmentId))
    .map(([, presentation]) =>
      sanitizeDevinLabelPart(presentation.entry.target.label, presentation.entry.target.label),
    );

  const refresh = () =>
    Promise.all(
      connectedIds.map((environmentId) => refreshEnvironmentLimits(registry, environmentId)),
    );
  // Android RefreshControl needs a true-to-false cycle to stop, even with nothing to probe.
  const refreshManually = async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    await refresh().finally(() => {
      refreshingRef.current = false;
      setRefreshing(false);
    });
  };
  return {
    now,
    refreshing,
    failedLabels,
    refresh: refreshManually,
  };
}

export function resetLabels(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: MessageResolver,
): { readonly full: string; readonly compact: string } | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") {
    const full = resolve(msg("resets now", { $context: "usage limit" }));
    return { full, compact: full };
  }
  if (countdown.kind === "momentarily") {
    const momentarily = resolve(msg("Resets momentarily"));
    return { full: momentarily, compact: momentarily };
  }
  const duration = formatDuration(countdown.ms, resolve);
  return { full: resolve(msg("resets in {duration}", { duration })), compact: duration };
}

export function refillLabel(
  window: ServerProviderUsageWindow,
  now: number,
  percent: number,
  resolve: MessageResolver,
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") {
    return resolve(msg("↻ +{percent}% now", { percent, $context: "usage limit refill" }));
  }
  if (countdown.kind === "momentarily") {
    return resolve(msg("↻ +{percent}% Resets momentarily", { percent }));
  }
  return resolve(
    msg("↻ +{percent}% in {duration}", {
      percent,
      duration: formatDuration(countdown.ms, resolve),
      $context: "usage limit refill",
    }),
  );
}
