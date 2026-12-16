import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_OPENAI_API_BUDGET_SETTINGS,
  OPENAI_MAX_CONCURRENT_REQUESTS,
  OPENAI_MAX_MAX_OUTPUT_TOKENS,
  OPENAI_MIN_CONCURRENT_REQUESTS,
  OPENAI_MIN_MAX_OUTPUT_TOKENS,
  type EnvironmentId,
  type ServerProvider,
} from "@egresscode/contracts";
import {
  formatMicroUsdInput,
  OPENAI_GRANTS_URL,
  OPENAI_SPEND_CONTROLS_URL,
  openAIGrantDraft,
  openAIGrantPatch,
  selectEnvironmentOpenAILocalBudget,
  parseBoundedIntInput,
  parseUsdInputToMicroUsd,
} from "@egresscode/client-runtime/openai-provider";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentProviders } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { OpenAIBudget } from "../usage/OpenAIBudget";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export interface OpenAIProviderSettingsProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly readOnly?: boolean;
}

interface BudgetDraftState extends ReturnType<typeof openAIGrantDraft> {
  readonly key: string;
  readonly limitUsd: string;
  readonly anchorDay: string;
  readonly maxConcurrent: string;
  readonly maxOutputTokens: string;
}

async function runWithFinalizer(
  run: () => void | PromiseLike<unknown>,
  onSuccess: () => void,
  onError: () => void,
  onFinally: () => void,
): Promise<void> {
  try {
    await run();
    onSuccess();
  } catch {
    onError();
  } finally {
    onFinally();
  }
}

export function OpenAIProviderSettings({
  environmentId,
  environmentLabel,
  providers,
  readOnly = false,
}: OpenAIProviderSettingsProps) {
  const gt = useGT();
  const budget =
    useEnvironmentSettings(environmentId, (settings) => settings.openaiApiBudget) ??
    DEFAULT_OPENAI_API_BUDGET_SETTINGS;
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const providersByEnv = useEnvironmentProviders();
  const environmentProviders = providers ?? providersByEnv.get(environmentId) ?? [];

  const feed = selectEnvironmentOpenAILocalBudget(environmentProviders)?.grant?.source === "feed";
  const settingsKey = JSON.stringify([environmentId, budget, feed]);
  const serverDraft: BudgetDraftState = {
    ...openAIGrantDraft(budget),
    key: settingsKey,
    limitUsd: formatMicroUsdInput(budget.monthlySpendLimitMicroUsd),
    anchorDay: String(budget.billingPeriodAnchorDay),
    maxConcurrent: String(budget.maxConcurrentRequests),
    maxOutputTokens: String(budget.maxOutputTokens),
  };
  const [draftState, setDraftState] = useState<BudgetDraftState>(serverDraft);
  const draft = draftState.key === settingsKey ? draftState : serverDraft;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);

  function updateDraft(patch: Partial<Omit<BudgetDraftState, "key">>) {
    setDraftState({ ...draft, ...patch, key: settingsKey });
    setSavedMessage(null);
    setError(null);
  }

  const controlsDisabled = readOnly || !canUpdateSettings || saving;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (controlsDisabled) return;

    const parsedLimit = parseUsdInputToMicroUsd(draft.limitUsd);
    if (parsedLimit === null) {
      setError(gt("Enter a valid monthly USD limit (0 or greater, up to 6 decimal places)."));
      setSavedMessage(null);
      return;
    }
    const parsedAnchorDay = parseBoundedIntInput(draft.anchorDay, 1, 31);
    if (parsedAnchorDay === null) {
      setError(gt("Enter a UTC reset day between 1 and 31."));
      setSavedMessage(null);
      return;
    }
    const parsedConcurrency = parseBoundedIntInput(
      draft.maxConcurrent,
      OPENAI_MIN_CONCURRENT_REQUESTS,
      OPENAI_MAX_CONCURRENT_REQUESTS,
    );
    if (parsedConcurrency === null) {
      setError(
        gt("Enter max concurrent requests between {min} and {max}.", {
          min: OPENAI_MIN_CONCURRENT_REQUESTS,
          max: OPENAI_MAX_CONCURRENT_REQUESTS,
        }),
      );
      setSavedMessage(null);
      return;
    }
    const parsedMaxOutput = parseBoundedIntInput(
      draft.maxOutputTokens,
      OPENAI_MIN_MAX_OUTPUT_TOKENS,
      OPENAI_MAX_MAX_OUTPUT_TOKENS,
    );
    if (parsedMaxOutput === null) {
      setError(
        gt("Enter max output tokens between {min} and {max}.", {
          min: OPENAI_MIN_MAX_OUTPUT_TOKENS,
          max: OPENAI_MAX_MAX_OUTPUT_TOKENS,
        }),
      );
      setSavedMessage(null);
      return;
    }

    const grantPatch = openAIGrantPatch(budget, draft, feed, Date.now(), parsedLimit);
    if (!grantPatch) {
      setError(
        gt("Check the grant organization, balance and future UTC expiry, then confirm billing."),
      );
      setSavedMessage(null);
      return;
    }
    setSaving(true);
    setError(null);
    setSavedMessage(null);
    await runWithFinalizer(
      () =>
        updateSettings({
          openaiApiBudget: {
            ...grantPatch,
            monthlySpendLimitMicroUsd: parsedLimit,
            billingPeriodAnchorDay: parsedAnchorDay,
            maxConcurrentRequests: parsedConcurrency,
            maxOutputTokens: parsedMaxOutput,
          },
        }),
      () => {
        setSavedMessage(gt("Saved OpenAI API budget settings."));
      },
      () => {
        setError(gt("Could not save OpenAI API budget settings."));
      },
      () => {
        setSaving(false);
      },
    );
  }

  return (
    <SettingsSection title={gt("OpenAI API budget & limits")}>
      <form onSubmit={(event) => void handleSubmit(event)}>
        <div className="px-3 pt-3 sm:px-4">
          <OpenAIBudget
            providers={environmentProviders}
            {...(environmentLabel !== undefined ? { environmentLabel } : {})}
          />
        </div>

        <SettingsRow
          title={
            <label htmlFor={`openai-budget-limit-${environmentId}`}>
              <T>Monthly spend limit (USD)</T>
            </label>
          }
          description={
            <T>
              Shared across all OpenAI API accounts on this server. A $0 limit blocks OpenAI API
              generation until increased.
            </T>
          }
          control={
            <Input
              id={`openai-budget-limit-${environmentId}`}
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
            <label htmlFor={`openai-budget-anchor-${environmentId}`}>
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
              id={`openai-budget-anchor-${environmentId}`}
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
            <label htmlFor={`openai-budget-concurrency-${environmentId}`}>
              <T>Max concurrent requests</T>
            </label>
          }
          description={gt("Maximum simultaneous direct OpenAI API requests ({min} to {max}).", {
            min: OPENAI_MIN_CONCURRENT_REQUESTS,
            max: OPENAI_MAX_CONCURRENT_REQUESTS,
          })}
          control={
            <Input
              id={`openai-budget-concurrency-${environmentId}`}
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
            <label htmlFor={`openai-budget-max-output-${environmentId}`}>
              <T>Max output tokens</T>
            </label>
          }
          description={gt("Per-request output token cap ({min} to {max}).", {
            min: OPENAI_MIN_MAX_OUTPUT_TOKENS,
            max: OPENAI_MAX_MAX_OUTPUT_TOKENS,
          })}
          control={
            <Input
              id={`openai-budget-max-output-${environmentId}`}
              size="sm"
              inputMode="numeric"
              className="w-full @min-[32rem]/settings-row:w-40"
              value={draft.maxOutputTokens}
              disabled={controlsDisabled}
              onChange={(event) => updateDraft({ maxOutputTokens: event.target.value })}
            />
          }
        />

        <SettingsRow
          title={gt("Promotional credits only")}
          description={gt(
            "Use a dedicated organization without paid credits or auto recharge. Egress Code estimates usage and cannot verify OpenAI billing.",
          )}
          control={
            <Switch
              aria-label={gt("Promotional credits only")}
              checked={draft.promotionalOnly}
              disabled={controlsDisabled}
              onCheckedChange={(checked) =>
                updateDraft({ promotionalOnly: Boolean(checked), confirm: false })
              }
            />
          }
        />
        {draft.promotionalOnly &&
          (feed ? (
            <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
              {gt("Grant data comes from the server’s balance feed.")}
            </p>
          ) : (
            <>
              {(
                [
                  ["organizationId", gt("Grant organization ID"), "org-…"],
                  ["balance", gt("Remaining grant (USD)"), "0.00"],
                  ["expiry", gt("Expires (UTC, YYYY-MM-DD HH:mm)"), "YYYY-MM-DD HH:mm"],
                ] as const
              ).map(([field, label, placeholder]) => (
                <SettingsRow
                  key={field}
                  title={label}
                  control={
                    <Input
                      size="sm"
                      aria-label={label}
                      placeholder={placeholder}
                      inputMode={field === "balance" ? "decimal" : "text"}
                      className="w-full @min-[32rem]/settings-row:w-48"
                      disabled={controlsDisabled}
                      value={draft[field]}
                      onChange={(event) =>
                        updateDraft({ [field]: event.target.value, confirm: false })
                      }
                    />
                  }
                />
              ))}
              <SettingsRow
                title={gt(
                  "I checked the balance and confirmed no paid billing or auto recharge. Valid for 24 hours.",
                )}
                control={
                  <Switch
                    aria-label={gt(
                      "I checked the balance and confirmed no paid billing or auto recharge. Valid for 24 hours.",
                    )}
                    checked={draft.confirm}
                    disabled={controlsDisabled}
                    onCheckedChange={(checked) => updateDraft({ confirm: Boolean(checked) })}
                  />
                }
              />
            </>
          ))}
        <div className="grid gap-1 px-3 pt-3 text-xs text-muted-foreground sm:px-4">
          <p>{gt("Turn off auto recharge and set alerts at 50%, 75% and 90% in OpenAI.")}</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <a
              className="underline underline-offset-2 hover:text-foreground"
              href={OPENAI_GRANTS_URL}
              target="_blank"
              rel="noreferrer"
            >
              {gt("OpenAI credit grants")}
            </a>
            <a
              className="underline underline-offset-2 hover:text-foreground"
              href={OPENAI_SPEND_CONTROLS_URL}
              target="_blank"
              rel="noreferrer"
            >
              {gt("Set project and key limits")}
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
                  Direct API usage uses eligible OpenAI API credit grants before purchased credits
                  (not Codex). Budgets are local per-server estimates: uncertain spend stays counted
                  as an unresolved hold until settlement or UTC period expiry, and startup recovery
                  can extend orphan holds through the current period.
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
