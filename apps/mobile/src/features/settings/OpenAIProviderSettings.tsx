import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_OPENAI_API_BUDGET_SETTINGS,
  OPENAI_MAX_CONCURRENT_REQUESTS,
  OPENAI_MAX_MAX_OUTPUT_TOKENS,
  OPENAI_MIN_CONCURRENT_REQUESTS,
  OPENAI_MIN_MAX_OUTPUT_TOKENS,
  type ServerProvider,
} from "@egresscode/contracts";
import {
  formatMicroUsdInput,
  parseBoundedIntInput,
  parseUsdInputToMicroUsd,
} from "@egresscode/client-runtime/openai-provider";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { OpenAIBudget } from "../usage/OpenAIBudget";
import type { SettingsTarget } from "./settings-environment-filter";

export interface OpenAIProviderSettingsProps {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}

interface MobileBudgetDraftState {
  readonly key: string;
  readonly limitUsd: string;
  readonly anchorDay: string;
  readonly maxConcurrent: string;
  readonly maxOutputTokens: string;
}

async function runWithFinalizer<T>(
  run: () => Promise<T>,
  onSuccess: (result: T) => void,
  onError: () => void,
  onFinally: () => void,
): Promise<void> {
  try {
    onSuccess(await run());
  } catch {
    onError();
  } finally {
    onFinally();
  }
}

export function OpenAIProviderSettings({ environment, providers }: OpenAIProviderSettingsProps) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const budget =
    environment.serverConfig.settings.openaiApiBudget ?? DEFAULT_OPENAI_API_BUDGET_SETTINGS;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
    reportDefect: false,
  });
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );

  const settingsKey = `${environmentId}:${budget.monthlySpendLimitMicroUsd}:${budget.billingPeriodAnchorDay}:${budget.maxConcurrentRequests}:${budget.maxOutputTokens}`;
  const serverDraft: MobileBudgetDraftState = {
    key: settingsKey,
    limitUsd: formatMicroUsdInput(budget.monthlySpendLimitMicroUsd),
    anchorDay: String(budget.billingPeriodAnchorDay),
    maxConcurrent: String(budget.maxConcurrentRequests),
    maxOutputTokens: String(budget.maxOutputTokens),
  };
  const [draftState, setDraftState] = useState<MobileBudgetDraftState>(serverDraft);
  const draft = draftState.key === settingsKey ? draftState : serverDraft;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);

  function updateDraft(patch: Partial<Omit<MobileBudgetDraftState, "key">>) {
    setDraftState({ ...draft, ...patch, key: settingsKey });
    setSavedMessage(null);
    setError(null);
  }

  const controlsDisabled = !canUpdateSettings || saving;

  async function handleSave() {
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

    setSaving(true);
    setError(null);
    setSavedMessage(null);
    await runWithFinalizer(
      () =>
        updateSettings({
          environmentId,
          input: {
            patch: {
              openaiApiBudget: {
                monthlySpendLimitMicroUsd: parsedLimit,
                billingPeriodAnchorDay: parsedAnchorDay,
                maxConcurrentRequests: parsedConcurrency,
                maxOutputTokens: parsedMaxOutput,
              },
            },
          },
        }),
      (result) => {
        if (result._tag === "Success") {
          setSavedMessage(gt("Saved OpenAI API budget settings."));
        } else {
          setError(gt("Could not save OpenAI API budget settings."));
        }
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
    <View testID="openai-provider-settings" className="border-t border-border-subtle">
      <OpenAIBudget providers={providers} environmentLabel={environment.label} />
      <View className="gap-3 px-4 py-3">
        <View className="gap-1">
          <Text className="text-sm font-ec-semibold text-foreground">
            <T>OpenAI API budget & limits</T>
          </Text>
          <Text className="text-xs text-foreground-muted">
            <T>
              Applies to all OpenAI API accounts on this server. A $0 monthly limit blocks
              generation until increased.
            </T>
          </Text>
        </View>

        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">
            <T>Monthly spend limit (USD)</T>
          </Text>
          <TextInput
            accessibilityLabel={gt("Monthly spend limit (USD)")}
            className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
            keyboardType="decimal-pad"
            editable={!controlsDisabled}
            value={draft.limitUsd}
            onChangeText={(value) => updateDraft({ limitUsd: value })}
          />
        </View>

        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">
            <T>Billing reset day (UTC, 1-31)</T>
          </Text>
          <TextInput
            accessibilityLabel={gt("Billing reset day (UTC)")}
            className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
            keyboardType="number-pad"
            editable={!controlsDisabled}
            value={draft.anchorDay}
            onChangeText={(value) => updateDraft({ anchorDay: value })}
          />
        </View>

        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">
            <T>Max concurrent requests</T>
          </Text>
          <TextInput
            accessibilityLabel={gt("Max concurrent requests")}
            className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
            keyboardType="number-pad"
            editable={!controlsDisabled}
            value={draft.maxConcurrent}
            onChangeText={(value) => updateDraft({ maxConcurrent: value })}
          />
        </View>

        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">
            <T>Max output tokens</T>
          </Text>
          <TextInput
            accessibilityLabel={gt("Max output tokens")}
            className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
            keyboardType="number-pad"
            editable={!controlsDisabled}
            value={draft.maxOutputTokens}
            onChangeText={(value) => updateDraft({ maxOutputTokens: value })}
          />
        </View>

        {error ? (
          <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
            {error}
          </Text>
        ) : savedMessage ? (
          <Text className="text-xs text-foreground-muted">{savedMessage}</Text>
        ) : null}

        <View className="flex-row items-center justify-end">
          <ControlPill
            variant="primary"
            label={saving ? gt("Saving...") : gt("Save budget")}
            accessibilityLabel={gt("Save OpenAI API budget")}
            disabled={controlsDisabled}
            onPress={() => void handleSave()}
          />
        </View>
      </View>
    </View>
  );
}
