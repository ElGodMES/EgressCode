import type {
  ScopedThreadRef,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@egresscode/contracts";
import {
  collectProviderUsageLimits,
  type LimitPace,
  paceOf,
  paceRemainingPercent,
  parseUsageLimitResetAtMs,
  remainingPercent,
  usageLimitProviderKind,
} from "@egresscode/shared/usageLimits";
import {
  devinLimitsPresentation,
  devinSourcesNoticeSanitizer,
  devinUsageWindowDetails,
  formatResetsIn,
  limitsNotice,
} from "@egresscode/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import { createThreadUsageAtom } from "@egresscode/client-runtime/state/orchestration";
import { formatThreadUsageMetrics } from "@egresscode/client-runtime/state/usage";
import {
  computeOpenAIBudgetSummary,
  formatMicroUsd,
  formatOpenAIBudgetResetUtc,
  geminiBudgetNotices,
  openAIBudgetNotices,
} from "@egresscode/client-runtime/openai-provider";
import { formatDuration as formatTurnDuration } from "@egresscode/shared/orchestrationTimingCopy";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { ContextWindowSnapshot } from "@egresscode/client-runtime/state/context-window";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentThreadDetails } from "../../state/threads";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useDevinStopEvaluationNow } from "../usage/UsageLimits";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
}

type UsageTone = "error" | "warning" | null;

/** The selected provider's limit windows. Each row reads as room left and opens the usage page. */
export function ThreadDetailsUsage({
  providerInstanceId,
  providers,
  sources,
}: Omit<ThreadDetailsUsageInput, "contextWindow">) {
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const report =
    providerInstanceId !== null
      ? collectProviderUsageLimits(providerInstanceId, providers, sources, now)
      : null;
  const selectedProvider =
    providerInstanceId !== null
      ? providers.find((provider) => provider.instanceId === providerInstanceId)
      : undefined;
  const reportAccount = report?.accounts.find((entry) => entry.instanceId === providerInstanceId);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const limits = reportAccount?.limits ?? selectedProvider?.usageLimits ?? null;
  const resolvedKind =
    limits === null
      ? null
      : selectedProvider
        ? usageLimitProviderKind(
            selectedProvider.driver,
            limits.windows,
            selectedProvider.instanceId,
            reportAccount?.usageProviderKind ?? selectedProvider.usageProviderKind,
          )
        : reportAccount
          ? usageLimitProviderKind(
              reportAccount.driver,
              limits.windows,
              reportAccount.instanceId,
              reportAccount.usageProviderKind,
            )
          : null;
  const isDevin = resolvedKind === "devin";
  const devinNow = useDevinStopEvaluationNow(isDevin && limits ? limits.windows : null, now);
  if (!limits) return null;
  const devin = isDevin
    ? devinLimitsPresentation(limits, devinNow, m, devinSourcesNoticeSanitizer(sources, report))
    : null;
  const rawNotice = devin ? null : limitsNotice(limits, m);
  const notice = devin
    ? devin.notice
    : rawNotice
      ? devinSourcesNoticeSanitizer(sources, report)(rawNotice)
      : null;
  const windows = devin ? devin.windows : notice ? [] : limits.windows;
  const status = devin?.status ?? null;
  const statusResetsAtMs = parseUsageLimitResetAtMs(status?.resetsAt);
  const statusResetsAt =
    status?.resetsAt && statusResetsAtMs !== null && statusResetsAtMs > devinNow
      ? formatUpcomingTimestamp(status.resetsAt, timestampFormat, devinNow, undefined, m)
      : null;

  const localBudget = limits.localBudget ? computeOpenAIBudgetSummary(limits.localBudget) : null;
  const localBudgetDriver = selectedProvider?.driver ?? reportAccount?.driver ?? null;
  const isGeminiLocalBudget = localBudgetDriver === "gemini";
  const localBudgetLeftPercent =
    localBudget !== null &&
    !localBudget.blockedByZeroCap &&
    localBudget.monthlySpendLimitMicroUsd > 0
      ? Math.max(0, 100 - localBudget.usedPercent)
      : null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt("Usage limits")}
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {localBudget ? (
          <UsageRow
            label={gt("API budget")}
            fill={localBudget.blockedByZeroCap ? null : localBudgetLeftPercent}
            tone={
              localBudget.blockedByZeroCap || localBudget.isOverCap
                ? "error"
                : localBudget.usedPercent >= 85
                  ? "warning"
                  : null
            }
            value={
              localBudget.blockedByZeroCap
                ? gt("$0 cap")
                : formatMicroUsd(localBudget.remainingMicroUsd, locale)
            }
            ariaValue={
              localBudget.blockedByZeroCap
                ? isGeminiLocalBudget
                  ? gt("$0 monthly cap blocks Gemini API generation")
                  : gt("$0 monthly cap blocks OpenAI API generation")
                : gt("{remaining} remaining of {limit} local budget", {
                    remaining: formatMicroUsd(localBudget.remainingMicroUsd, locale),
                    limit: formatMicroUsd(localBudget.monthlySpendLimitMicroUsd, locale),
                  })
            }
            tooltip={
              <>
                <span className="text-foreground">
                  {localBudget.blockedByZeroCap
                    ? isGeminiLocalBudget
                      ? gt("$0 monthly cap blocks Gemini API generation")
                      : gt("$0 monthly cap blocks OpenAI API generation")
                    : gt("Local API budget: {committed} / {limit}", {
                        committed: formatMicroUsd(localBudget.totalCommittedMicroUsd, locale),
                        limit: formatMicroUsd(localBudget.monthlySpendLimitMicroUsd, locale),
                      })}
                </span>
                <span className="text-muted-foreground">
                  {gt("Settled: {settled} · Reserved: {reserved} · Holds: {holds}", {
                    settled: formatMicroUsd(localBudget.settledSpendMicroUsd, locale),
                    reserved: formatMicroUsd(localBudget.activeReservedMicroUsd, locale),
                    holds: formatMicroUsd(localBudget.unresolvedHoldMicroUsd, locale),
                  })}
                </span>
                <span className="text-muted-foreground">
                  {gt("Concurrency: {active}/{max} · Resets {resetAt}", {
                    active: localBudget.activeConcurrentRequests,
                    max: localBudget.maxConcurrentRequests,
                    resetAt: formatOpenAIBudgetResetUtc(localBudget.periodEndAt, locale),
                  })}
                </span>
                <span className="text-muted-foreground">
                  {isGeminiLocalBudget
                    ? gt("Local USD estimate shared across Gemini API accounts on this server.")
                    : gt("Local estimate shared across OpenAI API accounts on this server.")}
                </span>
              </>
            }
            opensUsage
          />
        ) : null}
        {limits.localBudget &&
          (isGeminiLocalBudget
            ? geminiBudgetNotices(limits.localBudget, m)
            : openAIBudgetNotices(limits.localBudget, locale, m)
          ).map((message) => (
            <span
              key={message}
              role="status"
              className="col-span-full text-xs text-muted-foreground"
            >
              {message}
            </span>
          ))}
        {notice && !localBudget ? (
          <UsageRow
            label={gt("Limits")}
            fill={null}
            tone={null}
            value={gt("Unavailable")}
            ariaValue={notice}
            tooltip={<span className="text-foreground">{notice}</span>}
            opensUsage
          />
        ) : null}
        {localBudget
          ? null
          : windows.map((window) => (
              <LimitRow
                key={window.id}
                window={window}
                now={isDevin ? devinNow : now}
                isDevin={isDevin}
              />
            ))}
        {status ? (
          <UsageRow
            label={status.label}
            fill={null}
            tone="error"
            value={status.resetsIn ?? gt("Blocked")}
            ariaValue={
              status.resetsIn ? `${status.description}, ${status.resetsIn}` : status.description
            }
            tooltip={
              <>
                <span className="text-foreground">{status.description}</span>
                {statusResetsAt ? (
                  <span className="text-muted-foreground">
                    {status.resetsIn
                      ? gt("Resets {resetsAt} · {resetsIn}", {
                          resetsAt: statusResetsAt,
                          resetsIn: status.resetsIn,
                        })
                      : gt("Resets {resetsAt}", { resetsAt: statusResetsAt })}
                  </span>
                ) : null}
              </>
            }
            opensUsage
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

/** The thread's context window. The bar fills as context is used; the tick marks auto-compaction. */
export function ThreadDetailsContext({ usage }: { readonly usage: ContextWindowSnapshot }) {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const usedTokens = formatContextWindowTokens(usage.usedTokens);
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title="Context window"
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label="Context"
          fill={used}
          tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
          tick={tick}
          muted
          value={
            maxTokens !== null
              ? `${usedTokens} / ${formatContextWindowTokens(maxTokens)}`
              : usedTokens
          }
          ariaValue={used !== null ? `${used}% used` : `${usedTokens} tokens used`}
          tooltip={
            <>
              <span className="text-foreground">
                {used !== null ? `Context: ${used}% used` : `Context: ${usedTokens} tokens used`}
              </span>
              {maxTokens !== null ? (
                <span className="text-muted-foreground">
                  {usage.usedTokens.toLocaleString("en-US")} of {maxTokens.toLocaleString("en-US")}{" "}
                  tokens
                </span>
              ) : null}
              {threshold !== null && threshold > 0 ? (
                <span className="text-muted-foreground">
                  {formatContextWindowCompactionMessage(threshold)}
                </span>
              ) : null}
            </>
          }
        />
      </div>
    </ThreadDetailsSection>
  );
}

const threadUsageAtom = createThreadUsageAtom(
  connectionAtomRuntime,
  environmentThreadDetails.threadAtom,
);

export function ThreadDetailsTokenUsage({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const result = useAtomValue(threadUsageAtom(threadRef));
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const number = new Intl.NumberFormat(locale);
  const usage = AsyncResult.isSuccess(result) ? result.value : null;
  const unavailable = AsyncResult.isInitial(result)
    ? gt("Loading thread usage…")
    : usage === null
      ? gt("Unavailable")
      : gt("Not recorded");
  const input = usage?.inputTokens ?? null;
  const output = usage?.outputTokens ?? null;
  const total = input !== null && output !== null ? input + output : null;
  const duration = usage?.durationMs ?? null;
  const tokenCoverage = usage
    ? gt("Turns with token counts: {count} / {total}", {
        count: number.format(usage.countedTurns),
        total: number.format(usage.turnCount),
      })
    : null;
  const timeCoverage = usage
    ? gt("Turns with timing: {count} / {total}", {
        count: number.format(usage.timedTurns),
        total: number.format(usage.turnCount),
      })
    : null;
  const metrics = usage && usage.countedTurns > 0 ? formatThreadUsageMetrics(usage, locale) : null;
  const cachedInput = metrics?.cachedTokens
    ? gt("{count} cached input (included in input)", { count: metrics.cachedTokens })
    : null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-token-usage-heading"
      title={gt("Thread usage")}
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt("Input")}
          fill={null}
          tone={null}
          value={input === null ? unavailable : number.format(input)}
          tooltip={tokenCoverage ?? unavailable}
        />
        <UsageRow
          label={gt("Output")}
          fill={null}
          tone={null}
          value={output === null ? unavailable : number.format(output)}
          tooltip={tokenCoverage ?? unavailable}
        />
        {total !== null && usage ? (
          <UsageRow
            label={gt("Total tokens")}
            fill={null}
            tone={null}
            value={number.format(total)}
            tooltip={
              <>
                <span>{tokenCoverage}</span>
                {cachedInput ? <span className="text-muted-foreground">{cachedInput}</span> : null}
                {usage.reasoningTokens > 0 ? (
                  <span className="text-muted-foreground">
                    {gt("{count} reasoning (included in output)", {
                      count: number.format(usage.reasoningTokens),
                    })}
                  </span>
                ) : null}
                {usage.otherTokens > 0 ? (
                  <span className="text-muted-foreground">
                    {gt("{count} other tokens reported by the provider", {
                      count: number.format(usage.otherTokens),
                    })}
                  </span>
                ) : null}
              </>
            }
          />
        ) : null}
        <UsageRow
          label={gt("Turn time")}
          fill={null}
          tone={null}
          value={
            duration === null
              ? unavailable
              : duration === 0
                ? gt("{ms}ms", { ms: 0 })
                : formatTurnDuration(duration, m)
          }
          tooltip={timeCoverage ?? unavailable}
        />
        {metrics ? (
          <>
            <UsageRow
              label={gt("Cost")}
              fill={null}
              tone={null}
              value={metrics.cost ?? gt("Unavailable")}
              tooltip={
                metrics.cost === null
                  ? gt("Unavailable")
                  : usage?.costEstimated
                    ? gt("Estimated API cost after cache discounts. Your bill may differ.")
                    : gt("Cost reported by the provider")
              }
            />
            <UsageRow
              label={gt("Cached tokens")}
              fill={null}
              tone={null}
              value={metrics.cachedTokens ?? unavailable}
              tooltip={cachedInput ?? unavailable}
            />
            <UsageRow
              label={gt("Cache savings")}
              fill={null}
              tone={null}
              value={metrics.savings ?? gt("Unavailable")}
              tooltip={gt("Estimated savings from cache reads compared with full input prices.")}
            />
          </>
        ) : null}
        {usage && usage.countedTurns < usage.turnCount ? (
          <p className="col-span-3 px-2.5 pt-1 text-muted-foreground">{tokenCoverage}</p>
        ) : null}
        {usage && usage.timedTurns < usage.turnCount ? (
          <p className="col-span-3 px-2.5 pt-1 text-muted-foreground">{timeCoverage}</p>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

function LimitRow({
  window,
  now,
  isDevin = false,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
  readonly isDevin?: boolean;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const label = isDevin
    ? (devinUsageWindowDetails(window, m)?.label ?? window.label)
    : window.label;
  const left = remainingPercent(window);
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsAtMs = parseUsageLimitResetAtMs(window.resetsAt);
  const hasFutureReset = resetsAtMs !== null && resetsAtMs > now;
  const resetsIn = hasFutureReset ? formatResetsIn(window, now, m) : null;
  const resetsAt =
    hasFutureReset && window.resetsAt
      ? formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)
      : null;
  return (
    <UsageRow
      label={label}
      fill={left}
      tone={left <= 10 ? "error" : left <= 20 ? "warning" : null}
      tick={timeLeft}
      value={`${left}%`}
      ariaValue={gt("{remaining}% left", { remaining: left })}
      opensUsage
      tooltip={
        <>
          <span className="text-foreground">
            {gt("{label}: {remaining}% left", { label, remaining: left })}
          </span>
          {pace && timeLeft !== null ? (
            <span className="text-muted-foreground">
              {m(PACE_LABEL[pace])} · {gt("{timeLeft}% of the window left", { timeLeft })}
            </span>
          ) : null}
          {resetsAt ? (
            <span className="text-muted-foreground">
              {resetsIn
                ? gt("Resets {resetsAt} · {resetsIn}", { resetsAt, resetsIn })
                : gt("Resets {resetsAt}", { resetsAt })}
            </span>
          ) : null}
        </>
      }
    />
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page. */
function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  tooltip,
  muted = false,
  opensUsage = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
  readonly opensUsage?: boolean;
}) {
  const gt = useGT();
  const rowProps = {
    "aria-label": `${label}: ${ariaValue}`,
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      opensUsage
        ? "group cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.12]"
        : "cursor-default",
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opensUsage ? <Link to="/usage" {...rowProps} /> : <div tabIndex={0} {...rowProps} />
        }
      >
        <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
          {label}
        </span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt("Open usage")}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
