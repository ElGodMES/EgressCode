import type {
  EnvironmentId,
  UsageLimitSourceSnapshots,
  UsageLimitsReport,
} from "@egresscode/contracts";
import type { TimestampFormat } from "@egresscode/contracts/settings";
import { usageLimitProviderKind } from "@egresscode/shared/usageLimits";
import {
  type DevinComposerSummary,
  type DevinComposerSummarySegment,
  devinComposerSummaries,
  devinComposerSummarySegments,
  devinLimitsPresentation,
  devinReportNoticeSanitizer,
  keyedUsageLimitNotices,
  limitsNotice,
} from "@egresscode/shared/usageLimitsCopy";
import { msg, T, useGT, useMessages } from "gt-react";
import { Fragment } from "react";
import { GaugeIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { m, type MessageResolver } from "../../i18n/messages";
import { ensureLocalApi } from "../../localApi";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { LimitWindows, ResetCredits, useDevinStopEvaluationNow } from "../usage/UsageLimits";
import { PROVIDER_PRESENTATION } from "../usage/usageProviders";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

function accountUsageKind(account: UsageLimitsReport["accounts"][number]) {
  return usageLimitProviderKind(
    account.driver,
    account.limits.windows,
    account.instanceId,
    account.usageProviderKind,
  );
}

function isDevinReportAccount(account: UsageLimitsReport["accounts"][number]): boolean {
  return accountUsageKind(account) === "devin";
}

function accountSummaryParts(
  account: UsageLimitsReport["accounts"][number],
  summary?: DevinComposerSummary | undefined,
): {
  readonly primary: string;
  readonly secondarySegments: ReadonlyArray<DevinComposerSummarySegment>;
  readonly suffix: string | null;
} {
  const isDevin = isDevinReportAccount(account);
  const driver = isDevin
    ? PROVIDER_PRESENTATION.devin.label
    : (providerClients.get(account.driver)?.label ?? String(account.driver));
  if (isDevin) {
    return {
      primary: driver,
      secondarySegments: summary ? summary.segments : devinComposerSummarySegments(account),
      suffix: summary?.suffix ?? null,
    };
  }
  if (!account.instanceId) {
    const sourceLabel = account.label.trim();
    return { primary: sourceLabel || driver, secondarySegments: [], suffix: null };
  }
  const isDefaultInstance = String(account.instanceId) === String(account.driver);
  const instance = account.displayName?.trim() || (isDefaultInstance ? "" : account.instanceId);
  return {
    primary: driver,
    secondarySegments:
      instance && instance.toLowerCase() !== driver.toLowerCase()
        ? [{ key: instance, text: instance, redacted: instance.includes("@") }]
        : [],
    suffix: null,
  };
}

function MaybeRedactedLabel({
  value,
  redacted,
  identityKey,
}: {
  readonly value: string;
  readonly redacted?: boolean;
  readonly identityKey?: string;
}) {
  const shouldRedact = redacted ?? value.includes("@");
  const gt = useGT();
  if (!shouldRedact) return value;
  return (
    <RedactedSensitiveText
      key={identityKey ? `${identityKey}\0${value}` : value}
      value={value}
      ariaLabel={gt("Toggle account label visibility")}
      revealTooltip={gt("Click to reveal account")}
      hideTooltip={gt("Click to hide account")}
      className="max-w-full truncate align-bottom font-sans text-xs leading-normal"
    />
  );
}

function AccountSummary({
  account,
  summary,
}: {
  readonly account: UsageLimitsReport["accounts"][number];
  readonly summary?: DevinComposerSummary | undefined;
}) {
  const { primary, secondarySegments, suffix } = accountSummaryParts(account, summary);
  return (
    <span className="inline-flex max-w-full min-w-0 items-baseline">
      <span className="min-w-0 truncate">
        <MaybeRedactedLabel value={primary} identityKey={account.id} />
        {secondarySegments.map((segment) => (
          <Fragment key={segment.key}>
            {" · "}
            <MaybeRedactedLabel
              value={segment.text}
              redacted={segment.redacted}
              identityKey={account.id}
            />
          </Fragment>
        ))}
      </span>
      {suffix ? <span className="shrink-0 whitespace-pre tabular-nums">{` ${suffix}`}</span> : null}
      {account.plan ? (
        <span className="shrink-0 whitespace-pre">{` · ${account.plan}`}</span>
      ) : null}
    </span>
  );
}

export function usageLimitsBannerItem(
  id: string,
  report: UsageLimitsReport,
  environmentId: EnvironmentId,
  onDismiss: () => void,
  resolve: MessageResolver = m,
  sources?: UsageLimitSourceSnapshots,
): ComposerBannerStackItem {
  const [first] = report.accounts;
  const single = report.accounts.length === 1 && first ? first : null;
  const devinSummaries = devinComposerSummaries(report, sources);
  const summary = single ? (
    <AccountSummary account={single} summary={devinSummaries.get(single.id)} />
  ) : (
    resolve(
      msg("{count, plural, one {{count} account} other {{count} accounts}}", {
        count: report.accounts.length,
      }),
    )
  );
  return {
    id,
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg("Usage limits")),
    description: summary,
    dismissLabel: resolve(msg("Dismiss usage limits")),
    onDismiss,
    children: (
      <UsageLimitsBannerBody
        report={report}
        environmentId={environmentId}
        sources={sources}
        devinSummaries={devinSummaries}
      />
    ),
  };
}

export function modelFallbackBannerItem(
  {
    fallbackModelName,
    defaultProviderName,
    defaultModelName,
    resetsAt,
    timestampFormat,
    onUseDefault,
    onDismiss,
  }: {
    readonly fallbackModelName: string;
    readonly defaultProviderName: string;
    readonly defaultModelName: string;
    readonly resetsAt: string | null;
    readonly timestampFormat: TimestampFormat;
    readonly onUseDefault: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = m,
): ComposerBannerStackItem {
  return {
    id: "fallback-model",
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg("Using {model}", { model: fallbackModelName })),
    description: resetsAt
      ? resolve(
          msg("{provider} is out of usage · resets {time}", {
            provider: defaultProviderName,
            time: formatUpcomingTimestamp(
              resetsAt,
              timestampFormat,
              Date.now(),
              undefined,
              resolve,
            ),
          }),
        )
      : resolve(msg("{provider} is out of usage", { provider: defaultProviderName })),
    actions: (
      <Button size="xs" variant="ghost" onClick={onUseDefault}>
        {resolve(msg("Use {model}", { model: defaultModelName }))}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss fallback model notice")),
    onDismiss,
  };
}

function UsageLimitsBannerAccount({
  account,
  summary,
  environmentId,
  showSummary,
  baseNow,
  sanitizeNotice,
}: {
  readonly account: UsageLimitsReport["accounts"][number];
  readonly summary?: DevinComposerSummary | undefined;
  readonly environmentId: EnvironmentId;
  readonly showSummary: boolean;
  readonly baseNow: number;
  readonly sanitizeNotice: (text: string) => string;
}) {
  const messages = useMessages();
  const resetCreditInput =
    account.resetCreditInput ??
    (account.instanceId ? { instanceId: account.instanceId } : undefined);
  const resolvedKind = accountUsageKind(account);
  const isDevin = resolvedKind === "devin";
  const devinNow = useDevinStopEvaluationNow(isDevin ? account.limits.windows : null, baseNow);
  const devin = isDevin
    ? devinLimitsPresentation(account.limits, devinNow, messages, sanitizeNotice)
    : null;
  const rawGenericNotice = devin ? null : limitsNotice(account.limits, messages);
  const notice = devin
    ? devin.notice
    : rawGenericNotice !== null
      ? sanitizeNotice(rawGenericNotice)
      : null;
  const windows = devin ? devin.windows : notice ? [] : account.limits.windows;
  const status = devin?.status ?? null;
  const externalUsage = account.limits.externalUsage;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {showSummary ? (
        <span className="flex min-w-0 items-baseline text-xs text-muted-foreground">
          <AccountSummary account={account} summary={summary} />
        </span>
      ) : null}
      {notice ? <span className="text-xs text-muted-foreground">{notice}</span> : null}
      {windows.length > 0 ? (
        <LimitWindows
          compact
          driver={account.driver}
          usageProviderKind={resolvedKind}
          accentColor={account.accentColor}
          windows={windows}
          now={isDevin ? devinNow : baseNow}
        />
      ) : null}
      {status ? (
        <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{status.label}</span>
          <span>{status.description}</span>
          {status.resetsIn ? <span className="tabular-nums">· {status.resetsIn}</span> : null}
        </div>
      ) : null}
      {externalUsage ? (
        <Button
          size="sm"
          variant="link"
          className="self-start"
          onClick={() => void ensureLocalApi().shell.openExternal(externalUsage.url)}
        >
          <T>Manage usage</T>
        </Button>
      ) : null}
      {resetCreditInput && account.limits.resetCredits ? (
        <ResetCredits
          environmentId={environmentId}
          input={resetCreditInput}
          credits={account.limits.resetCredits}
          now={baseNow}
        />
      ) : null}
    </div>
  );
}

function UsageLimitsBannerBody({
  report,
  environmentId,
  sources,
  devinSummaries,
}: {
  readonly report: UsageLimitsReport;
  readonly environmentId: EnvironmentId;
  readonly sources?: UsageLimitSourceSnapshots | undefined;
  readonly devinSummaries: ReadonlyMap<string, DevinComposerSummary>;
}) {
  const nowMinute = useNowMinute();
  const reportNow = Date.parse(report.createdAt);
  const minuteNow = Date.parse(`${nowMinute}:00Z`);
  const baseNow = Number.isFinite(reportNow) ? Math.max(reportNow, minuteNow) : minuteNow;
  const devinNoticeSanitizer = devinReportNoticeSanitizer(report, sources);
  return (
    <ComposerBanner.Scroll>
      <ComposerBanner.Body className="flex flex-col gap-2 pt-1 pb-1.5 pe-2">
        {report.accounts.map((account) => (
          <UsageLimitsBannerAccount
            key={account.id}
            account={account}
            summary={devinSummaries.get(account.id)}
            environmentId={environmentId}
            showSummary={report.accounts.length > 1}
            baseNow={baseNow}
            sanitizeNotice={devinNoticeSanitizer}
          />
        ))}
        {keyedUsageLimitNotices(report.notices, devinNoticeSanitizer).map((notice) => (
          <span key={notice.key} className="text-xs text-muted-foreground">
            {notice.text}
          </span>
        ))}
      </ComposerBanner.Body>
    </ComposerBanner.Scroll>
  );
}
