import type { ServerProvider, ServerProviderLocalBudgetSnapshot } from "@egresscode/contracts";
import {
  computeOpenAIBudgetSummary,
  formatMicroUsd,
  formatOpenAIBudgetResetUtc,
  geminiBudgetNotices,
  selectEnvironmentGeminiLocalBudget,
} from "@egresscode/client-runtime/openai-provider";
import { T, useGT, useLocale, useMessages } from "gt-react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";

export interface GeminiBudgetProps {
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly localBudget?: ServerProviderLocalBudgetSnapshot | null;
  readonly environmentLabel?: string;
  readonly compact?: boolean;
  readonly className?: string;
}

export function GeminiBudget({
  providers,
  localBudget,
  environmentLabel,
  compact = false,
  className,
}: GeminiBudgetProps) {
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

  return (
    <div
      data-testid="gemini-local-budget"
      className={cn(
        "grid gap-2.5 rounded-lg border border-border/70 bg-muted/20 p-3 text-xs",
        compact && "gap-2 p-2.5",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="font-medium text-foreground">
            {environmentLabel
              ? gt("Gemini API local budget ({environment})", { environment: environmentLabel })
              : gt("Gemini API local budget")}
          </div>
          <p className="text-muted-foreground">
            <T>
              Shared across all Gemini API accounts on this server. Local USD estimate only,
              independent from Google Cloud billing currency, OpenAI API, and Antigravity.
            </T>
          </p>
        </div>
        {summary.blockedByZeroCap ? (
          <Badge variant="error" size="sm">
            <T>$0 cap blocks generation</T>
          </Badge>
        ) : summary.isOverCap ? (
          <Badge variant="warning" size="sm">
            {gt("Over cap by {amount}", { amount: overCapLabel })}
          </Badge>
        ) : (
          <Badge variant="outline" size="sm">
            {gt("{remaining} remaining", { remaining: remainingLabel })}
          </Badge>
        )}
      </div>

      {geminiBudgetNotices(snapshot, messages).map((notice) => (
        <p key={notice} role="status" className="break-words text-foreground">
          {notice}
        </p>
      ))}
      <div
        role="progressbar"
        aria-label={gt("Gemini API monthly budget committed")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={summary.usedPercent}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn(
            "h-full rounded-full transition-all",
            summary.blockedByZeroCap || summary.isOverCap
              ? "bg-destructive"
              : summary.usedPercent >= 85
                ? "bg-warning"
                : "bg-foreground/80",
          )}
          style={{ width: `${summary.usedPercent}%` }}
        />
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-3">
        <div>
          <dt className="text-muted-foreground">
            <T>Monthly limit</T>
          </dt>
          <dd className="font-medium tabular-nums text-foreground">{limitLabel}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            <T>Settled estimate</T>
          </dt>
          <dd className="font-medium tabular-nums text-foreground">{settledLabel}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            <T>Remaining</T>
          </dt>
          <dd className="font-medium tabular-nums text-foreground">{remainingLabel}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            <T>Active reservations</T>
          </dt>
          <dd className="font-medium tabular-nums text-foreground">{reservedLabel}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            <T>Unresolved holds</T>
          </dt>
          <dd className="font-medium tabular-nums text-foreground">
            {summary.unresolvedRequestCount > 0
              ? gt("{amount} ({count})", {
                  amount: holdsLabel,
                  count: summary.unresolvedRequestCount,
                })
              : holdsLabel}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            <T>Total committed</T>
          </dt>
          <dd className="font-medium tabular-nums text-foreground">{committedLabel}</dd>
        </div>
      </dl>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2 text-muted-foreground">
        <span>
          {gt("Concurrency: {active}/{max} · Max output: {tokens} tokens", {
            active: summary.activeConcurrentRequests,
            max: summary.maxConcurrentRequests,
            tokens: summary.maxOutputTokens.toLocaleString(locale),
          })}
        </span>
        <span>
          {gt("Resets {resetAt} (day {day} UTC)", {
            resetAt: resetUtcLabel,
            day: summary.anchorDay,
          })}
        </span>
      </div>
    </div>
  );
}
