import type {
  ScopedThreadRef,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@egresscode/contracts";
import {
  collectProviderUsageLimits,
  formatDuration,
  type LimitPace,
  limitsNotice,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
} from "@egresscode/shared/usageLimits";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT, useLocale, useMessages } from "gt-react";
import { createThreadUsageAtom } from "@egresscode/client-runtime/state/orchestration";
import { formatDuration as formatTurnDuration } from "@egresscode/shared/orchestrationTimingCopy";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { ContextWindowSnapshot } from "@egresscode/client-runtime/state/context-window";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { formatUsd } from "./turnUsage";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentThreadDetails } from "../../state/threads";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: "Ahead of pace",
  on: "On pace",
  under: "Under pace",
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
  const report =
    providerInstanceId !== null
      ? collectProviderUsageLimits(providerInstanceId, providers, sources, now)
      : null;
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const limits =
    report?.accounts.find((entry) => entry.instanceId === providerInstanceId)?.limits ??
    providers.find((provider) => provider.instanceId === providerInstanceId)?.usageLimits;
  if (!limits) return null;
  const notice = limitsNotice(limits);

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title="Usage limits"
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {notice ? (
          <UsageRow
            label="Limits"
            fill={null}
            tone={null}
            value="Unavailable"
            tooltip={<span className="text-foreground">{notice}</span>}
            opensUsage
          />
        ) : (
          limits.windows.map((window) => <LimitRow key={window.id} window={window} now={now} />)
        )}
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
  const cost =
    usage?.costAmount != null && usage.costCurrency !== null
      ? usage.costCurrency === "USD"
        ? formatUsd(usage.costAmount)
        : `${number.format(usage.costAmount)} ${usage.costCurrency}`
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
                {usage.cachedInputTokens > 0 ? (
                  <span className="text-muted-foreground">
                    {gt("{count} cached input", { count: number.format(usage.cachedInputTokens) })}
                  </span>
                ) : null}
                {usage.reasoningTokens > 0 ? (
                  <span className="text-muted-foreground">
                    {gt("{count} reasoning", { count: number.format(usage.reasoningTokens) })}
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
        {cost !== null ? (
          <UsageRow
            label={gt("Cost")}
            fill={null}
            tone={null}
            value={cost}
            tooltip={gt("Cost reported by the provider")}
          />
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
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return (
    <UsageRow
      label={window.label}
      fill={left}
      tone={left <= 10 ? "error" : left <= 20 ? "warning" : null}
      tick={timeLeft}
      value={`${left}%`}
      ariaValue={`${left}% left`}
      opensUsage
      tooltip={
        <>
          <span className="text-foreground">
            {window.label}: {left}% left
          </span>
          {pace && timeLeft !== null ? (
            <span className="text-muted-foreground">
              {PACE_LABEL[pace]} · {timeLeft}% of the window left
            </span>
          ) : null}
          {window.resetsAt && resetsAt > now ? (
            <span className="text-muted-foreground">
              Resets in {formatDuration(resetsAt - now)} ·{" "}
              {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now)}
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
          {opensUsage ? <span className="text-muted-foreground">Open usage</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
