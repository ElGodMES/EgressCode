import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_GEMINI_API_BUDGET_SETTINGS,
  GEMINI_MAX_CONCURRENT_REQUESTS,
  GEMINI_MAX_MAX_OUTPUT_TOKENS,
  GEMINI_MIN_CONCURRENT_REQUESTS,
  GEMINI_MIN_MAX_OUTPUT_TOKENS,
  type EnvironmentId,
  type ServerProvider,
} from "@egresscode/contracts";
import {
  formatMicroUsdInput,
  GEMINI_DEVELOPER_BENEFITS_URL,
  GEMINI_FREE_CLOUD_FEATURES_URL,
  parseBoundedIntInput,
  parseUsdInputToMicroUsd,
} from "@egresscode/client-runtime/openai-provider";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentProviders } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { GeminiBudget } from "../usage/GeminiBudget";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export interface GeminiProviderSettingsProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly readOnly?: boolean;
}

interface BudgetDraftState {
  readonly key: string;
  readonly limitUsd: string;
  readonly anchorDay: string;
  readonly maxConcurrent: string;
  readonly maxOutputTokens: string;
}

interface PendingSaveState {
  readonly id: number;
  readonly token: number;
}

interface SaveFeedbackState {
  readonly token: number;
  readonly kind: "saved" | "error";
  readonly text: string;
}

export function GeminiProviderSettings({
  environmentId,
  environmentLabel,
  providers,
  readOnly = false,
}: GeminiProviderSettingsProps) {
  const gt = useGT();
  const budget =
    useEnvironmentSettings(environmentId, (settings) => settings.geminiApiBudget) ??
    DEFAULT_GEMINI_API_BUDGET_SETTINGS;
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const providersByEnv = useEnvironmentProviders();
  const environmentProviders = providers ?? providersByEnv.get(environmentId) ?? [];

  const [scope, setScope] = useState({ environmentId, token: 0 });
  let activeScope = scope;
  if (scope.environmentId !== environmentId) {
    activeScope = { environmentId, token: scope.token + 1 };
    setScope(activeScope);
  }

  const settingsKey = JSON.stringify([environmentId, budget]);
  const serverDraft: BudgetDraftState = {
    key: settingsKey,
    limitUsd: formatMicroUsdInput(budget.monthlySpendLimitMicroUsd),
    anchorDay: String(budget.billingPeriodAnchorDay),
    maxConcurrent: String(budget.maxConcurrentRequests),
    maxOutputTokens: String(budget.maxOutputTokens),
  };
  const [draftState, setDraftState] = useState<BudgetDraftState>(serverDraft);
  const draft = draftState.key === settingsKey ? draftState : serverDraft;
  const [pendingSave, setPendingSave] = useState<PendingSaveState | null>(null);
  const [feedback, setFeedback] = useState<SaveFeedbackState | null>(null);
  const saveSeqRef = useRef(0);
  const pendingSaveRef = useRef<PendingSaveState | null>(null);

  const saving = pendingSave !== null && pendingSave.token === activeScope.token;
  const activeFeedback =
    feedback !== null && feedback.token === activeScope.token ? feedback : null;
  const error = activeFeedback?.kind === "error" ? activeFeedback.text : null;
  const savedMessage = activeFeedback?.kind === "saved" ? activeFeedback.text : null;

  function updateDraft(patch: Partial<Omit<BudgetDraftState, "key">>) {
    setDraftState({ ...draft, ...patch, key: settingsKey });
    setFeedback(null);
  }

  const controlsDisabled = readOnly || !canUpdateSettings || saving;

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (controlsDisabled || pendingSaveRef.current?.token === activeScope.token) return;

    const submitToken = activeScope.token;
    const parsedLimit = parseUsdInputToMicroUsd(draft.limitUsd);
    if (parsedLimit === null) {
      setFeedback({
        token: submitToken,
        kind: "error",
        text: gt("Enter a valid monthly USD limit (0 or greater, up to 6 decimal places)."),
      });
      return;
    }
    const parsedAnchorDay = parseBoundedIntInput(draft.anchorDay, 1, 31);
    if (parsedAnchorDay === null) {
      setFeedback({
        token: submitToken,
        kind: "error",
        text: gt("Enter a UTC reset day between 1 and 31."),
      });
      return;
    }
    const parsedConcurrency = parseBoundedIntInput(
      draft.maxConcurrent,
      GEMINI_MIN_CONCURRENT_REQUESTS,
      GEMINI_MAX_CONCURRENT_REQUESTS,
    );
    if (parsedConcurrency === null) {
      setFeedback({
        token: submitToken,
        kind: "error",
        text: gt("Enter max concurrent requests between {min} and {max}.", {
          min: GEMINI_MIN_CONCURRENT_REQUESTS,
          max: GEMINI_MAX_CONCURRENT_REQUESTS,
        }),
      });
      return;
    }
    const parsedMaxOutput = parseBoundedIntInput(
      draft.maxOutputTokens,
      GEMINI_MIN_MAX_OUTPUT_TOKENS,
      GEMINI_MAX_MAX_OUTPUT_TOKENS,
    );
    if (parsedMaxOutput === null) {
      setFeedback({
        token: submitToken,
        kind: "error",
        text: gt("Enter max output tokens between {min} and {max}.", {
          min: GEMINI_MIN_MAX_OUTPUT_TOKENS,
          max: GEMINI_MAX_MAX_OUTPUT_TOKENS,
        }),
      });
      return;
    }

    const saveId = saveSeqRef.current + 1;
    saveSeqRef.current = saveId;
    const pendingEntry: PendingSaveState = { id: saveId, token: submitToken };
    let settled = false;

    const settle = (kind: "saved" | "error", text: string) => {
      if (settled) return;
      settled = true;
      if (pendingSaveRef.current?.id === saveId) {
        pendingSaveRef.current = null;
      }
      setPendingSave((current) => (current?.id === saveId ? null : current));
      setFeedback((current) =>
        saveSeqRef.current === saveId ? { token: submitToken, kind, text } : current,
      );
    };

    pendingSaveRef.current = pendingEntry;
    setPendingSave(pendingEntry);
    setFeedback(null);

    try {
      updateSettings(
        {
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: parsedLimit,
            billingPeriodAnchorDay: parsedAnchorDay,
            maxConcurrentRequests: parsedConcurrency,
            maxOutputTokens: parsedMaxOutput,
          },
        },
        {
          onSaved: () => {
            settle("saved", gt("Saved Gemini API budget settings."));
          },
          onFailed: () => {
            settle("error", gt("Could not save Gemini API budget settings."));
          },
        },
      );
    } catch {
      settle("error", gt("Could not save Gemini API budget settings."));
    }
  }

  return (
    <SettingsSection title={gt("Gemini API budget & limits")}>
      <form onSubmit={handleSubmit}>
        <div className="px-3 pt-3 sm:px-4">
          <GeminiBudget
            providers={environmentProviders}
            {...(environmentLabel !== undefined ? { environmentLabel } : {})}
          />
        </div>

        <SettingsRow
          title={
            <label htmlFor={`gemini-budget-limit-${environmentId}`}>
              <T>Monthly spend limit (USD)</T>
            </label>
          }
          description={
            <T>
              Shared across all Gemini API accounts on this server and separate from OpenAI API. A
              $0 limit blocks Gemini API generation until increased.
            </T>
          }
          control={
            <Input
              id={`gemini-budget-limit-${environmentId}`}
              size="sm"
              inputMode="decimal"
              className="w-full @min-[32rem]/settings-row:w-40"
              value={draft.limitUsd}
              disabled={controlsDisabled}
              onChange={(event) => updateDraft({ limitUsd: event.target.value })}
            />
          }
        />

        <SettingsRow
          title={
            <label htmlFor={`gemini-budget-anchor-${environmentId}`}>
              <T>Billing reset day (UTC)</T>
            </label>
          }
          description={
            <T>
              Day of month in UTC (1 to 31; shorter months clamp to the final day of the month).
            </T>
          }
          control={
            <Input
              id={`gemini-budget-anchor-${environmentId}`}
              size="sm"
              inputMode="numeric"
              className="w-full @min-[32rem]/settings-row:w-40"
              value={draft.anchorDay}
              disabled={controlsDisabled}
              onChange={(event) => updateDraft({ anchorDay: event.target.value })}
            />
          }
        />

        <SettingsRow
          title={
            <label htmlFor={`gemini-budget-concurrency-${environmentId}`}>
              <T>Max concurrent requests</T>
            </label>
          }
          description={gt("Maximum simultaneous direct Gemini API requests ({min} to {max}).", {
            min: GEMINI_MIN_CONCURRENT_REQUESTS,
            max: GEMINI_MAX_CONCURRENT_REQUESTS,
          })}
          control={
            <Input
              id={`gemini-budget-concurrency-${environmentId}`}
              size="sm"
              inputMode="numeric"
              className="w-full @min-[32rem]/settings-row:w-40"
              value={draft.maxConcurrent}
              disabled={controlsDisabled}
              onChange={(event) => updateDraft({ maxConcurrent: event.target.value })}
            />
          }
        />

        <SettingsRow
          title={
            <label htmlFor={`gemini-budget-max-output-${environmentId}`}>
              <T>Max output tokens</T>
            </label>
          }
          description={gt("Per-request output token cap ({min} to {max}).", {
            min: GEMINI_MIN_MAX_OUTPUT_TOKENS,
            max: GEMINI_MAX_MAX_OUTPUT_TOKENS,
          })}
          control={
            <Input
              id={`gemini-budget-max-output-${environmentId}`}
              size="sm"
              inputMode="numeric"
              className="w-full @min-[32rem]/settings-row:w-40"
              value={draft.maxOutputTokens}
              disabled={controlsDisabled}
              onChange={(event) => updateDraft({ maxOutputTokens: event.target.value })}
            />
          }
        />

        <div className="grid gap-1 px-3 pt-3 text-xs text-muted-foreground sm:px-4">
          <p>
            <T>
              Egress Code estimates USD spend locally using global Vertex AI standard text rates. It
              is independent of your Google Cloud billing currency and cannot verify Google Cloud
              billing accounts, payment methods, or Developer Program or free-tier credit coverage.
              Set Google Cloud Billing budgets and alerts as well.
            </T>
          </p>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <a
              className="underline underline-offset-2 hover:text-foreground"
              href={GEMINI_DEVELOPER_BENEFITS_URL}
              target="_blank"
              rel="noreferrer"
            >
              {gt("Google Developer Program benefits")}
            </a>
            <a
              className="underline underline-offset-2 hover:text-foreground"
              href={GEMINI_FREE_CLOUD_FEATURES_URL}
              target="_blank"
              rel="noreferrer"
            >
              {gt("Google Cloud Free features")}
            </a>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3 sm:px-4">
          <div className="min-w-0 text-xs">
            {error ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : savedMessage ? (
              <p role="status" className="text-muted-foreground">
                {savedMessage}
              </p>
            ) : (
              <p className="text-muted-foreground">
                <T>
                  Uncertain spend stays counted as an unresolved hold until settlement or UTC period
                  expiry, and startup recovery can extend orphan holds through the current period.
                </T>
              </p>
            )}
          </div>
          <Button type="submit" size="sm" variant="outline" disabled={controlsDisabled}>
            {saving ? gt("Saving...") : gt("Save budget")}
          </Button>
        </div>
      </form>
    </SettingsSection>
  );
}
