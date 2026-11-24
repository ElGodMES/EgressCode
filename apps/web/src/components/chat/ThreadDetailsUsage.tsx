import type {
  OrchestrationV2ProviderTurn,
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
import { DateTime } from "effect";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { ContextWindowSnapshot } from "@egresscode/client-runtime/state/context-window";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { formatTurnUsage, formatUsd, summarizeTurnUsage } from "./turnUsage";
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
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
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

/** The thread's lifetime token spend and agent time, summed over provider turns. */
export function ThreadDetailsTokenUsage({
  turns,
}: {
  readonly turns: ReadonlyArray<OrchestrationV2ProviderTurn>;
}) {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let reasoningTokens = 0;
  let otherTokens = 0;
  let countedTurns = 0;
  let durationMs = 0;
  for (const turn of turns) {
    const usage = turn.turnTokenUsage;
    if (usage !== undefined && usage.usageStatus === "complete") {
      countedTurns += 1;
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
      cachedInputTokens += usage.cachedInputTokens ?? 0;
      reasoningTokens += usage.reasoningTokens ?? 0;
      otherTokens += usage.otherUsage
        ? usage.otherUsage.inputTokens + usage.otherUsage.outputTokens
        : 0;
    }
    if (turn.startedAt !== null && turn.completedAt !== null) {
      durationMs += Math.max(
        0,
        DateTime.toEpochMillis(turn.completedAt) - DateTime.toEpochMillis(turn.startedAt),
      );
    }
  }
  if (turns.length === 0) return null;
  const priced = summarizeTurnUsage(turns);
  return (
    <ThreadDetailsSection
      headingId="thread-details-token-usage-heading"
      title="Thread usage"
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label="Turns"
          fill={null}
          tone={null}
          value={
            durationMs > 0 ? `${turns.length} · ${formatDuration(durationMs)}` : `${turns.length}`
          }
          tooltip={
            <>
              <span className="text-foreground">
                {turns.length} agent {turns.length === 1 ? "turn" : "turns"}
                {durationMs > 0 ? ` over ${formatDuration(durationMs)}` : ""}
              </span>
              <span className="text-muted-foreground">
                {countedTurns} with complete token counts
              </span>
            </>
          }
        />
        <UsageRow
          label="Tokens"
          fill={null}
          tone={null}
          muted
          value={`${formatContextWindowTokens(inputTokens)} in / ${formatContextWindowTokens(outputTokens)} out`}
          tooltip={
            <>
              <span className="text-foreground">
                {inputTokens.toLocaleString("en-US")} in · {outputTokens.toLocaleString("en-US")}{" "}
                out
              </span>
              {cachedInputTokens > 0 ? (
                <span className="text-muted-foreground">
                  {cachedInputTokens.toLocaleString("en-US")} cached input
                </span>
              ) : null}
              {reasoningTokens > 0 ? (
                <span className="text-muted-foreground">
                  {reasoningTokens.toLocaleString("en-US")} reasoning
                </span>
              ) : null}
              {otherTokens > 0 ? (
                <span className="text-muted-foreground">
                  {otherTokens.toLocaleString("en-US")} subagent/other
                </span>
              ) : null}
            </>
          }
        />
        {priced?.costAmount != null && priced.costCurrency != null ? (
          <UsageRow
            label="Cost"
            fill={null}
            tone={null}
            muted
            value={
              priced.costCurrency === "USD"
                ? formatUsd(priced.costAmount)
                : `${priced.costAmount.toLocaleString("en-US")} ${priced.costCurrency}`
            }
            tooltip={
              <span className="text-foreground">
                {formatTurnUsage(priced)} reported by the provider
              </span>
            }
          />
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
