import {
  CHATGPT_USAGE_URL,
  collectLimitAccounts,
  collectLimitPools,
  DEVIN_RATE_LIMIT_WINDOW_ID,
  displayLimitWindows,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceRemainingPercent,
  remainingPercent,
  type ResetCreditChoice,
  usageLimitProviderKind,
} from "@egresscode/shared/usageLimits";
import { T, useGT, useMessages } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@egresscode/client-runtime/state/provider-instance-display";
import { AlertTriangleIcon, ExternalLinkIcon, TicketIcon } from "lucide-react";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ensureLocalApi } from "../../localApi";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  PaceIcon,
  ResetCreditDialog,
  barColor,
  resetCreditRouteKey,
  useDevinDeadlineNow,
  useDevinStopEvaluationNow,
  usePaceMark,
  useResetCredit,
} from "./UsageLimits";
import {
  collectDevinDisplayIdentities,
  collectExternalUsageLinks,
  cursorUsageWindowDetails,
  devinAccountsForDisplay,
  devinLimitsPresentation,
  devinPresentationNoticeSanitizer,
  devinUsageWindowDetails,
  emailInitials,
  formatResetsIn,
  keyedUsageLimitNotices,
  nextDevinPresentationsDeadlineMs,
  resetCreditChoices,
  sanitizeDevinContextLabel,
  sanitizeDevinLabelPart,
} from "@egresscode/shared/usageLimitsCopy";
import { PROVIDER_PRESENTATION } from "./usageProviders";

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
  if (isDevinAccount(account)) return PROVIDER_PRESENTATION.devin.label;
  return providerClients.get(account.driver)?.label ?? String(account.driver);
}

function accountInitials(email: string): string {
  return emailInitials(email) || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt("Account {initials}", { initials: accountInitials(email) })}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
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

function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  const displayName = accountDisplayName(account);
  const email = accountEmail(account);
  if (account.redeem) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={displayName ?? accountDriverLabel(account)}
        accentColor={account.accentColor}
        acpRegistryAgentId={
          isDevinAccount(account) ? PROVIDER_PRESENTATION.devin.acpRegistryAgentId : undefined
        }
        acpRegistryIconUrl={account.iconUrl}
        showBadge={Boolean(displayName)}
        indicatorBackground="var(--popover)"
        className={cn("size-5", className)}
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  return email ? <AccountChip email={email} /> : null;
}

function accountLabelParts(
  account: LimitAccount,
  labelOverride?: string,
): { readonly base: string; readonly suffix: string | null } {
  const displayName = accountDisplayName(account);
  const email = accountEmail(account);
  const base = displayName ?? (email ? accountInitials(email) : accountDriverLabel(account));
  if (labelOverride && labelOverride !== base && labelOverride.startsWith(`${base} (`)) {
    return { base, suffix: labelOverride.slice(base.length + 1) };
  }
  return { base: labelOverride ?? base, suffix: null };
}

function AccountName({
  account,
  label,
  className,
}: {
  readonly account: LimitAccount;
  readonly label?: string | undefined;
  readonly className?: string;
}) {
  const displayName = accountDisplayName(account);
  const email = accountEmail(account);
  const { base, suffix } = accountLabelParts(account, label);
  if (!displayName && email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center gap-1", className)}>
        <AccountChip email={email} />
        {suffix ? <span className="shrink-0 tabular-nums"> {suffix}</span> : null}
      </span>
    );
  }
  if (suffix) {
    return (
      <span className={cn("inline-flex min-w-0 items-baseline gap-1", className)}>
        <span className="min-w-0 truncate">{base}</span>
        <span className="shrink-0 tabular-nums"> {suffix}</span>
      </span>
    );
  }
  return <span className={cn("truncate", className)}>{base}</span>;
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

function SegmentPopover({
  account,
  accountLabel,
  window,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly accountLabel?: string | undefined;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const isDevin = isDevinAccount(account);
  const devinDetails = isDevin ? devinUsageWindowDetails(window, m) : undefined;
  const where =
    account.environments.length > 0
      ? account.environments
          .map((environment) =>
            isDevin
              ? sanitizeDevinLabelPart(environment.label, environment.label)
              : environment.label,
          )
          .join(", ")
      : isDevin
        ? sanitizeDevinContextLabel(account.sourceLabel)
        : account.sourceLabel;
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  const displayName = accountDisplayName(account);
  const email = accountEmail(account);
  const { base: labelBase, suffix: labelSuffix } = accountLabelParts(account, accountLabel);
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} />
          {labelSuffix ? (
            <span className="inline-flex min-w-0 items-baseline gap-1">
              <span className="min-w-0 truncate">{labelBase}</span>
              <span className="shrink-0 tabular-nums"> {labelSuffix}</span>
            </span>
          ) : (
            <span className="truncate">{displayName ?? accountDriverLabel(account)}</span>
          )}
        </span>
        {email ? (
          <RedactedSensitiveText
            key={`${account.key}\0${email}`}
            value={email}
            ariaLabel={gt("Toggle account email visibility")}
            revealTooltip={gt("Click to reveal email")}
            hideTooltip={gt("Click to hide email")}
            className="w-fit"
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? (
          <Row label={gt("Plan", { $context: "subscription plan" })}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt("Signed in")
                : gt("Via", { $context: "signed in through a source" })
            }
          >
            {where}
          </Row>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row label={gt("Left", { $context: "remaining usage" })}>{remaining}%</Row>
        {window.resetsAt ? (
          <Row label={gt("Resets", { $context: "when the usage window resets" })}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {devinDetails?.description ? (
          <p className="text-muted-foreground">{devinDetails.description}</p>
        ) : null}
        {timeLeft !== null ? (
          <Row label={gt("Even pace")}>{gt("{timeLeft}% left by now", { timeLeft })}</Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={gt("Restores", { $context: "a reset credit restores part of the pool" })}>
            {gt("+{percent}% of pool", { percent: reset.restoresPercent })}
          </Row>
        ) : null}
      </div>
      {choices.length > 0 && redeem ? (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground">
          {choices.map((choice) => (
            <span key={choice.key} className="flex items-center gap-3">
              <span className="tabular-nums">{choice.summary}</span>
              {choice.availableCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={redeem.busy || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busy ? gt("Using…") : choice.actionLabel}
                </Button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Every segment on the page shares one popover, so hovering or clicking another
 * segment moves it instead of opening a second one. The payload is the segment
 * it currently describes.
 */
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  devinAccountLabels,
  now,
  devinNow,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly devinAccountLabels: ReadonlyMap<string, string>;
  readonly now: number;
  readonly devinNow: number;
}) {
  const payloadRouteKey = payload.account.redeem
    ? resetCreditRouteKey(payload.account.redeem.environmentId, payload.account.redeem.input)
    : null;
  let current: {
    readonly account: LimitAccount;
    readonly accountLabel: string | undefined;
    readonly window: LimitPoolMember["window"];
    readonly reset: LimitPoolWindow["resets"][number] | undefined;
    readonly isDevin: boolean;
  } | null = null;
  for (const pool of pools) {
    const poolIsDevin = poolUsageKind(pool) === "devin";
    for (const poolWindow of displayLimitWindows(pool)) {
      if (poolWindow.id !== payload.window.id || poolWindow.kind !== payload.window.kind) continue;
      const member = poolWindow.members.find((candidate) => {
        if (candidate.account.key !== payload.account.key) return false;
        const candidateRouteKey = candidate.account.redeem
          ? resetCreditRouteKey(
              candidate.account.redeem.environmentId,
              candidate.account.redeem.input,
            )
          : null;
        return candidateRouteKey === payloadRouteKey;
      });
      if (member) {
        current = {
          account: member.account,
          accountLabel: poolIsDevin ? devinAccountLabels.get(member.account.key) : undefined,
          window: member.window,
          reset: poolWindow.resets.find(
            (candidate) => candidate.member.account.key === member.account.key,
          ),
          isDevin: poolIsDevin,
        };
        break;
      }
    }
    if (current) break;
  }
  const available = current !== null;
  // The trigger is gone, so the popup has nothing to anchor to: an exit transition would
  // slide it to the viewport origin. Unmount it outright, which also clears Base UI's
  // active-trigger bookkeeping so the segment can open again when it comes back.
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        account={current?.account ?? payload.account}
        accountLabel={current ? current.accountLabel : payload.accountLabel}
        window={current?.window ?? payload.window}
        reset={current ? current.reset : payload.reset}
        redeem={payload.redeem}
        now={current?.isDevin ? devinNow : now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
      />
    </PopoverPopup>
  );
}

/**
 * The confirm is a sibling of the popover, not a child: dialogs stack under
 * popovers, and the popover closes as the confirm opens.
 */
function PoolSegment({
  account,
  ...props
}: {
  readonly account: LimitAccount;
  readonly accountLabel?: string | undefined;
  readonly showCompetingAccountName?: boolean | undefined;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly columnCount: number;
  readonly legendIndex: number;
  readonly reportingCount: number;
}) {
  return account.redeem ? (
    <RedeemableSegment
      key={resetCreditRouteKey(account.redeem.environmentId, account.redeem.input)}
      account={account}
      redeemAt={account.redeem}
      {...props}
    />
  ) : (
    <SegmentTriggers account={account} redeem={null} {...props} />
  );
}

function RedeemableSegment({
  redeemAt,
  ...props
}: Omit<Parameters<typeof SegmentTriggers>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId, redeemAt.input);
  const gt = useGT();
  return (
    <>
      <SegmentTriggers redeem={redeem} {...props} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {/* The popover closed before the confirm, so progress and the outcome need a home outside it. */}
      {redeem.busy || redeem.status ? (
        <span role="status" className="col-span-full text-xs text-muted-foreground">
          <AccountName
            account={props.account}
            label={props.accountLabel}
            className="font-medium text-foreground"
          />{" "}
          {redeem.busy ? gt("Using reset credit…") : redeem.status}
        </span>
      ) : null}
    </>
  );
}

function SegmentTriggers({
  account,
  accountLabel,
  showCompetingAccountName,
  window,
  reset,
  redeem,
  refillPercent,
  color,
  now,
  index,
  columnCount,
  legendIndex,
  reportingCount,
}: SegmentPayload & {
  readonly showCompetingAccountName?: boolean | undefined;
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly columnCount: number;
  readonly legendIndex: number;
  readonly reportingCount: number;
}) {
  const showAccountName = columnCount > 1 || Boolean(showCompetingAccountName);
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = { account, accountLabel, window, reset, redeem };
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const [segmentRef, paceMark] = usePaceMark(timeLeft);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m);
  const refillIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  const displayName = accountDisplayName(account);
  const email = accountEmail(account);
  const devinWindowLabel = isDevinAccount(account)
    ? devinUsageWindowDetails(window, m)?.label
    : undefined;
  const segmentLabel = [
    gt("{name}: {remaining}% left", {
      name:
        accountLabel ??
        displayName ??
        (email ? accountInitials(email) : accountDriverLabel(account)),
      remaining,
    }),
    resetsIn,
    timeLeft === null ? null : gt("{timeLeft}% of the window left", { timeLeft }),
    credits
      ? gt(
          "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
          { count: credits },
        )
      : null,
    devinWindowLabel,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <>
      <PopoverTrigger
        handle={popover}
        payload={payload}
        openOnHover
        render={
          <button
            ref={segmentRef}
            type="button"
            style={{
              gridColumn: `${index * 2 - 1} / span 2`,
              gridRow: 1,
              ...paceMark?.gappedTrack,
            }}
            aria-label={segmentLabel}
            className="relative h-4 min-w-0 cursor-pointer rounded-md bg-muted text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[popup-open]:ring-1 data-[popup-open]:ring-inset data-[popup-open]:ring-border @2xl/pool:h-6"
          />
        }
      >
        <div aria-hidden className="absolute inset-0 overflow-hidden rounded-md">
          {/* Clipped inside the rounded clip so the bar's own corners keep their antialiasing. */}
          <div className="absolute inset-0" style={paceMark?.gap}>
            <div
              aria-hidden
              className="absolute inset-y-0 left-0 rounded-md opacity-35"
              style={{ width: `${remaining}%`, backgroundColor: color }}
            />
            {remaining < 100 && reset && refillPercent > 0 ? (
              <div
                aria-hidden
                className="absolute inset-y-0 right-0 opacity-20"
                style={{
                  width: `${Math.min(100 - remaining, refillPercent)}%`,
                  backgroundImage: `repeating-linear-gradient(135deg, ${color} 0 1px, transparent 1px 5px)`,
                }}
              />
            ) : null}
          </div>
        </div>
        {paceMark ? (
          <span
            aria-hidden
            className="absolute inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={paceMark.tick}
          />
        ) : null}
        <span
          aria-hidden
          className="absolute inset-0 flex items-center justify-center overflow-hidden rounded-md text-3xs leading-none font-semibold text-foreground/80 tabular-nums @2xl/pool:hidden"
        >
          {index}
        </span>
        <div className="relative hidden h-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 text-xs @2xl/pool:flex">
          {showAccountName ? (
            <AccountName
              account={account}
              label={accountLabel}
              className="min-w-0 font-medium text-foreground"
            />
          ) : null}
          {/* A single-account bar repeats the headline percentage. */}
          {columnCount > 1 ? (
            <span className="shrink-0 font-semibold text-foreground tabular-nums">
              {remaining}%
            </span>
          ) : null}
          {resetsIn || credits ? (
            <span className="ms-auto flex min-w-0 items-center gap-1.5 overflow-hidden rounded-sm bg-background/85 px-1.5 py-0.5 text-2xs whitespace-nowrap text-foreground tabular-nums">
              {refillIn ?? ""}
              {credits ? (
                <>
                  {resetsIn ? (
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                  ) : null}
                  <span aria-hidden className="inline-flex items-center gap-0.5 font-semibold">
                    <TicketIcon className="size-3" aria-hidden />
                    {credits}
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
        </div>
      </PopoverTrigger>
      <LegendRow
        payload={payload}
        color={color}
        now={now}
        index={index}
        columnCount={columnCount}
        legendIndex={legendIndex}
        reportingCount={reportingCount}
      />
    </>
  );
}

function LegendRow({
  payload,
  color,
  now,
  index,
  columnCount,
  legendIndex,
  reportingCount,
}: {
  readonly payload: SegmentPayload;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly columnCount: number;
  readonly legendIndex: number;
  readonly reportingCount: number;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const { account, window } = payload;
  const remaining = remainingPercent(window);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  const devinWindowLabel = isDevinAccount(account)
    ? devinUsageWindowDetails(window, m)?.label
    : undefined;
  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      style={{
        gridColumn:
          reportingCount === 1
            ? "1 / -1"
            : `${legendIndex % 2 === 1 ? 1 : columnCount + 1} / span ${columnCount}`,
        gridRow: Math.ceil(legendIndex / 2) + 1,
      }}
      render={<Button variant="ghost" size="compact" />}
      className="min-w-0 @2xl/pool:hidden"
    >
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-3xs leading-none font-semibold text-foreground/80 tabular-nums">
        <span
          aria-hidden
          className="absolute inset-0 rounded-sm opacity-35"
          style={{ backgroundColor: color }}
        />
        <span className="sr-only">{`${gt("Segment")} `}</span>
        <span className="relative">{index}</span>
      </span>
      <AccountName
        account={account}
        label={payload.accountLabel}
        className="min-w-0 font-medium text-foreground"
      />
      <span className="shrink-0 font-semibold text-foreground tabular-nums">{remaining}%</span>
      <span
        className={cn(
          "ms-auto flex min-w-0 shrink-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums",
          reportingCount > 1 && "max-w-1/2",
        )}
      >
        {resetsIn ? <span className="truncate">{resetsIn}</span> : null}
        {credits ? (
          <>
            {resetsIn ? <span aria-hidden>·</span> : null}
            <span
              aria-hidden
              className="inline-flex shrink-0 items-center gap-0.5 font-semibold text-foreground"
            >
              <TicketIcon className="size-3" aria-hidden />
              {credits}
            </span>
            <span className="sr-only">
              {gt(
                "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
                { count: credits },
              )}
            </span>
          </>
        ) : null}
      </span>
      {devinWindowLabel ? <span className="sr-only">{`, ${devinWindowLabel}`}</span> : null}
    </PopoverTrigger>
  );
}

function PoolBar({
  pool,
  color,
  now,
  accountLabels,
  competingAccountKeys,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly accountLabels?: ReadonlyMap<string, string> | undefined;
  readonly competingAccountKeys?: ReadonlySet<string> | undefined;
}) {
  const restores = new Map(pool.resets.map((reset) => [reset.member.account.key, reset]));
  const legendIndexes = new Map(
    pool.members.map((member, index) => [member.account.key, index + 1]),
  );
  const gt = useGT();
  return (
    <div className="@container/pool min-w-0">
      <div
        className="grid gap-x-1 gap-y-1"
        style={{ gridTemplateColumns: `repeat(${pool.columns.length * 2}, minmax(0, 1fr))` }}
      >
        {pool.columns.map((member, position) =>
          member.window ? (
            <PoolSegment
              key={member.account.key}
              account={member.account}
              accountLabel={accountLabels?.get(member.account.key)}
              showCompetingAccountName={competingAccountKeys?.has(member.account.key)}
              window={member.window}
              reset={restores.get(member.account.key)}
              refillPercent={member.refillPercent}
              color={normalizeProviderAccentColor(member.account.accentColor) ?? color}
              now={now}
              index={position + 1}
              columnCount={pool.columns.length}
              legendIndex={legendIndexes.get(member.account.key)!}
              reportingCount={pool.members.length}
            />
          ) : pool.kind === "monthly" && member.account.limits.zeroSpendCap ? (
            <div
              key={member.account.key}
              style={{ gridColumn: `${position * 2 + 1} / span 2`, gridRow: 1 }}
              className="flex h-4 min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-md border border-dashed border-border text-3xs whitespace-nowrap text-muted-foreground @2xl/pool:h-6 @2xl/pool:justify-start @2xl/pool:px-2 @2xl/pool:text-xs"
            >
              <AccountName
                account={member.account}
                label={accountLabels?.get(member.account.key)}
                className="hidden min-w-0 @2xl/pool:inline-flex"
              />
              {gt("$0 cap")}
            </div>
          ) : null,
        )}
      </div>
    </div>
  );
}

function PoolWindowCard({
  pool,
  color,
  now,
  label,
  description,
  accountLabels,
  competingAccountKeys,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly label?: string | null | undefined;
  readonly description?: string | undefined;
  readonly accountLabels?: ReadonlyMap<string, string> | undefined;
  readonly competingAccountKeys?: ReadonlySet<string> | undefined;
}) {
  const nextRefill = pool.resets.find((reset) => reset.restoresPercent > 0);
  // At 60rem list width, the 15rem summary keeps PoolBar >= 42rem (@2xl/pool) so inline labels stay active.
  return (
    <div className="grid items-center gap-x-6 gap-y-2 rounded-lg border border-border/60 px-4 py-2 @xl/limits:grid-cols-[11rem_minmax(0,1fr)] @[60rem]/limits:grid-cols-[15rem_minmax(0,1fr)] @[60rem]/limits:gap-x-4 @[60rem]/limits:gap-y-0.5 @[60rem]/limits:px-3 @[60rem]/limits:py-1.5">
      <div className="flex min-w-0 flex-col gap-0.5 @[60rem]/limits:grid @[60rem]/limits:grid-cols-[minmax(0,1fr)_auto] @[60rem]/limits:items-center @[60rem]/limits:gap-x-2 @[60rem]/limits:gap-y-0.5">
        {label !== null ? (
          <span className="min-w-0 text-sm font-medium wrap-anywhere text-foreground @[60rem]/limits:leading-tight">
            {label ?? pool.label}
          </span>
        ) : null}
        <span className="flex items-baseline gap-2 @[60rem]/limits:col-start-2 @[60rem]/limits:justify-end @[60rem]/limits:gap-1.5">
          <span className="text-2xl leading-tight font-semibold text-foreground tabular-nums @[60rem]/limits:text-xl @[60rem]/limits:leading-none">
            {pool.remainingPercent}%
          </span>
          <span className="inline-flex items-center gap-2 text-sm text-muted-foreground @[60rem]/limits:gap-1 @[60rem]/limits:text-xs">
            <span>
              <T context="remaining usage percentage">left</T>
            </span>
            {pool.pace ? (
              <PaceIcon pace={pool.pace} />
            ) : (
              <span aria-hidden className="hidden size-3.5 shrink-0 @[60rem]/limits:inline-block" />
            )}
          </span>
        </span>
        {nextRefill && pool.columns.length > 1 ? (
          <span className="text-xs font-medium text-foreground tabular-nums @[60rem]/limits:col-span-full">
            ↻ +{nextRefill.restoresPercent}%
          </span>
        ) : null}
      </div>
      <PoolBar
        pool={pool}
        color={color}
        now={now}
        accountLabels={accountLabels}
        competingAccountKeys={competingAccountKeys}
      />
      {description ? (
        <p className="text-xs text-muted-foreground @xl/limits:col-span-2">{description}</p>
      ) : null}
    </div>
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
  const accountPrefix = showAccountName ? (
    <span className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground">
      <AccountName account={account} label={accountLabel} className="min-w-0" />
      <span aria-hidden>·</span>
    </span>
  ) : null;
  return (
    <>
      {notice ? (
        <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs leading-snug text-muted-foreground">
          {accountPrefix}
          <span>{notice}</span>
        </p>
      ) : null}
      {status ? (
        <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs leading-snug text-muted-foreground">
          {accountPrefix}
          <span className="font-medium text-foreground">{status.label}</span>
          <span>{status.description}</span>
          {status.resetsIn ? <span className="tabular-nums">· {status.resetsIn}</span> : null}
        </p>
      ) : null}
    </>
  );
}

function PoolSection({
  pool,
  now,
  devinAccountLabels,
  competingDevinAccountKeys,
  devinNoticeSanitizer,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly devinAccountLabels: ReadonlyMap<string, string>;
  readonly competingDevinAccountKeys: ReadonlySet<string>;
  readonly devinNoticeSanitizer: (text: string) => string;
}) {
  const poolKind = poolUsageKind(pool);
  const color = barColor(pool.driver, poolKind);
  const isDevin = poolKind === "devin";
  const label = isDevin
    ? PROVIDER_PRESENTATION.devin.label
    : (providerClients.get(pool.driver)?.label ?? String(pool.driver));
  const poolIconUrl = pool.accounts.find((account) => account.iconUrl)?.iconUrl;
  const windows = displayLimitWindows(pool).filter(
    (window) => !isDevin || window.id !== DEVIN_RATE_LIMIT_WINDOW_ID,
  );
  const m = useMessages();
  const devinLabels = isDevin ? devinAccountLabels : undefined;
  const devinStatusAccounts = isDevin
    ? pool.accounts.filter((account) => {
        const presentation = devinLimitsPresentation(account.limits, now, m, devinNoticeSanitizer);
        return presentation.notice !== null || presentation.status !== null;
      })
    : [];
  return (
    <section className="flex flex-col gap-2 @[60rem]/limits:gap-1.5">
      <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
        <ProviderInstanceIcon
          driverKind={pool.driver}
          displayName={label}
          acpRegistryAgentId={isDevin ? PROVIDER_PRESENTATION.devin.acpRegistryAgentId : undefined}
          acpRegistryIconUrl={poolIconUrl}
          indicatorBackground="var(--background)"
          className="size-5"
          iconClassName="size-4 text-foreground/80"
        />
        {label}
      </h2>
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
            color={color}
            now={now}
            label={details?.label}
            description={details?.description}
            accountLabels={devinLabels}
            competingAccountKeys={isDevin ? competingDevinAccountKeys : undefined}
          />
        );
      })}
      {devinStatusAccounts.map((account) => (
        <DevinPoolAccountStatus
          key={account.key}
          account={account}
          accountLabel={devinLabels?.get(account.key)}
          now={now}
          showAccountName={pool.accounts.length > 1 || competingDevinAccountKeys.has(account.key)}
          sanitizeNotice={devinNoticeSanitizer}
        />
      ))}
    </section>
  );
}

export function UsageLimitsPooled({
  presentations,
  now,
  sanitizeNotice,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
  readonly sanitizeNotice?: ((text: string) => string) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const devinNow = useDevinDeadlineNow(
    (currentNow) => nextDevinPresentationsDeadlineMs(presentations, currentNow),
    now,
    true,
  );
  const accounts = devinAccountsForDisplay(collectLimitAccounts(presentations, devinNow), devinNow);
  const pools = collectLimitPools(accounts, now).map((pool) =>
    poolUsageKind(pool) === "devin"
      ? (collectLimitPools(pool.accounts, devinNow)[0] ?? pool)
      : pool,
  );
  const devinNoticeSanitizer = sanitizeNotice ?? devinPresentationNoticeSanitizer(presentations);
  const {
    accountLabels: devinAccountLabels,
    competingAccountKeys: competingDevinAccountKeys,
    notices,
  } = collectDevinDisplayIdentities(presentations, m, devinNow, accounts, devinNoticeSanitizer);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  return (
    <div className="@container/limits min-w-0">
      <div className="flex flex-col gap-5 @[60rem]/limits:gap-3">
        {pools.length === 0 && notices.length === 0 && externalLinks.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>No provider on the selected environments reports subscription limits.</T>
          </p>
        ) : null}
        <SegmentPopoverContext value={segmentPopover}>
          {pools.map((pool) => {
            const poolKind = poolUsageKind(pool);
            return (
              <Fragment key={JSON.stringify([pool.driver, poolKind ?? pool.driver])}>
                <PoolSection
                  pool={pool}
                  now={poolKind === "devin" ? devinNow : now}
                  devinAccountLabels={devinAccountLabels}
                  competingDevinAccountKeys={competingDevinAccountKeys}
                  devinNoticeSanitizer={devinNoticeSanitizer}
                />
              </Fragment>
            );
          })}
        </SegmentPopoverContext>
        <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
          {({ payload }) =>
            payload ? (
              <ActiveSegmentPopover
                handle={segmentPopover}
                actions={segmentPopoverActions}
                payload={payload}
                pools={pools}
                devinAccountLabels={devinAccountLabels}
                now={now}
                devinNow={devinNow}
              />
            ) : null
          }
        </Popover>
        {externalLinks.map((link) => (
          <section
            key={link.url}
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
          >
            <div className="flex min-w-0 flex-1 items-center gap-3">
              {link.url === CHATGPT_USAGE_URL ? (
                <OpenAI className="size-5 shrink-0" aria-hidden="true" />
              ) : null}
              <div className="min-w-0 space-y-1">
                <h2 className="text-sm font-medium">{link.label}</h2>
                <p className="text-xs break-words text-muted-foreground">
                  {link.accounts.join(", ")}
                </p>
                {link.url === CHATGPT_USAGE_URL ? (
                  <p className="text-xs text-muted-foreground">
                    <T>View usage in ChatGPT with your connected account.</T>
                  </p>
                ) : link.message ? (
                  <p className="max-w-xl text-xs text-muted-foreground">
                    {devinNoticeSanitizer(link.message)}
                  </p>
                ) : null}
              </div>
            </div>
            <Button
              variant="ghost-muted"
              size="xs"
              onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
            >
              {gt("Manage usage")}
              <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
            </Button>
          </section>
        ))}
        <LimitNotices notices={notices} />
      </div>
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {keyedUsageLimitNotices(notices).map((notice) => (
        <AlertTitle key={notice.key} className="break-words">
          {notice.text}
        </AlertTitle>
      ))}
    </Alert>
  );
}
