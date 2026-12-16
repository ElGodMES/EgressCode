import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@egresscode/client-runtime/errors";
import {
  extractGeminiProjectId,
  formatMicroUsdInput,
  GEMINI_DEVELOPER_BENEFITS_URL,
  GEMINI_DRIVER_KIND,
  GEMINI_FREE_CLOUD_FEATURES_URL,
  geminiProviderStatusMessage,
  parseBoundedIntInput,
  parseUsdInputToMicroUsd,
  planGeminiAccountSave,
  resolveGeminiProviderStatus,
  resolveGeminiRefreshStatus,
  type GeminiAccountDraft,
} from "@egresscode/client-runtime/openai-provider";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@egresscode/client-runtime/state/runtime";
import {
  DEFAULT_GEMINI_API_BUDGET_SETTINGS,
  GEMINI_MAX_CONCURRENT_REQUESTS,
  GEMINI_MAX_MAX_OUTPUT_TOKENS,
  GEMINI_MIN_CONCURRENT_REQUESTS,
  GEMINI_MIN_MAX_OUTPUT_TOKENS,
  isManagedSettingPath,
  resolveProviderInstanceEnabled,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerProvider,
} from "@egresscode/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Linking, TextInput, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { m } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { GeminiBudget } from "../usage/GeminiBudget";
import type { SettingsTarget } from "./settings-environment-filter";

export interface GeminiProviderSettingsProps {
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

function useGeminiInstanceMutation(environment: SettingsTarget) {
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const canMutate = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environment.environmentId),
  );
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(providerInstanceMutation: ProviderInstanceMutation) {
    if (pendingRef.current || !canMutate) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId: environment.environmentId,
      input: { patch: {}, providerInstanceMutation },
    });
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt("Could not save the Gemini API account."),
      );
    }
    return false;
  }

  return { run, canMutate, pending, error, setError };
}

function GeminiAccountForm({
  environment,
  instanceId,
  initial,
  onDraftChange,
  onDone,
}: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId | null;
  readonly initial: GeminiAccountDraft;
  readonly onDraftChange?:
    | ((draft: { readonly gcpProjectId: string; readonly enabled?: boolean }) => void)
    | undefined;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const providerInstances = environment.serverConfig.settings.providerInstances;
  const currentInstance =
    instanceId !== null && Object.hasOwn(providerInstances, instanceId)
      ? providerInstances[instanceId]
      : undefined;
  const liveEnabled =
    instanceId !== null
      ? currentInstance !== undefined && currentInstance.driver === GEMINI_DRIVER_KIND
        ? resolveProviderInstanceEnabled(currentInstance) && initial.enabled
        : false
      : initial.enabled;
  const [draft, setDraft] = useState({
    name: initial.name,
    gcpProjectId: initial.gcpProjectId,
  });
  const [enabledOverride, setEnabledOverride] = useState<{
    readonly base: boolean;
    readonly value: boolean;
  } | null>(null);
  const effectiveEnabled =
    enabledOverride !== null && enabledOverride.base === liveEnabled
      ? enabledOverride.value
      : liveEnabled;
  const { run, canMutate, pending, error, setError } = useGeminiInstanceMutation(environment);
  const controlsDisabled = !canMutate || pending;

  function handleSave() {
    if (controlsDisabled) return;
    const plan = planGeminiAccountSave(
      {
        providerInstances: environment.serverConfig.settings.providerInstances,
        policy: environment.serverConfig.managedPolicy,
        instanceId,
        draft: {
          ...draft,
          enabled: effectiveEnabled,
        },
      },
      messages,
    );
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    void run(plan.mutation).then((saved) => {
      if (saved) onDone();
    });
  }

  return (
    <View className="gap-2.5 px-4 py-3">
      <Text textRole="footnote" className="text-foreground-muted">
        {gt(
          "Uses fixed global Google Cloud Vertex AI and server-side Application Default Credentials on {environment}. No credentials are entered on this device.",
          { environment: environment.label },
        )}
      </Text>
      <View className="gap-1">
        <Text className="text-xs text-foreground-muted">
          <T>Account name</T>
        </Text>
        <TextInput
          accessibilityLabel={gt("Account name")}
          className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
          placeholder={gt("Gemini API")}
          autoCorrect={false}
          editable={!controlsDisabled}
          value={draft.name}
          onChangeText={(name) => setDraft((current) => ({ ...current, name }))}
        />
      </View>
      <View className="gap-1">
        <Text className="text-xs text-foreground-muted">
          <T>Google Cloud project ID</T>
        </Text>
        <TextInput
          accessibilityLabel={gt("Google Cloud project ID")}
          className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
          placeholder="my-gcp-project"
          autoCapitalize="none"
          autoCorrect={false}
          editable={!controlsDisabled}
          value={draft.gcpProjectId}
          onChangeText={(gcpProjectId) => {
            setError(null);
            setDraft((current) => ({ ...current, gcpProjectId }));
            onDraftChange?.({
              gcpProjectId,
              ...(enabledOverride !== null && enabledOverride.base === liveEnabled
                ? { enabled: enabledOverride.value }
                : {}),
            });
          }}
        />
      </View>
      <View className="flex-row items-center gap-2">
        <Text className="flex-1 text-sm font-ec-semibold text-foreground">
          {gt("Enable Gemini API")}
        </Text>
        <ThemedSwitch
          accessibilityLabel={gt("Enable Gemini API")}
          disabled={controlsDisabled}
          value={effectiveEnabled}
          onValueChange={(enabled) => {
            setEnabledOverride({ base: liveEnabled, value: enabled });
            onDraftChange?.({ gcpProjectId: draft.gcpProjectId, enabled });
          }}
        />
      </View>
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap items-center justify-end gap-2">
        {draft.gcpProjectId.trim().length > 0 ? (
          <ControlPill
            variant="pill"
            label={gt("Clear project")}
            accessibilityLabel={gt("Clear project")}
            disabled={controlsDisabled}
            onPress={() => {
              setError(null);
              setDraft((current) => ({ ...current, gcpProjectId: "" }));
              onDraftChange?.({
                gcpProjectId: "",
                ...(enabledOverride !== null && enabledOverride.base === liveEnabled
                  ? { enabled: enabledOverride.value }
                  : {}),
              });
            }}
          />
        ) : null}
        <ControlPill
          variant="pill"
          label={gt("Cancel")}
          accessibilityLabel={gt("Cancel")}
          disabled={pending}
          onPress={onDone}
        />
        <ControlPill
          variant="primary"
          label={pending ? gt("Saving...") : gt("Save")}
          accessibilityLabel={
            instanceId === null ? gt("Add Gemini API account") : gt("Save Gemini API account")
          }
          disabled={controlsDisabled}
          onPress={handleSave}
        />
      </View>
    </View>
  );
}

export function GeminiAccount({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const accountKey = JSON.stringify([environment.environmentId, provider.instanceId]);
  const [editingAccountKey, setEditingAccountKey] = useState<string | null>(null);
  const [pendingEditDraft, setPendingEditDraft] = useState<{
    readonly key: string;
    readonly gcpProjectId: string;
    readonly enabled?: boolean;
  } | null>(null);
  const editing = editingAccountKey === accountKey;
  const activePendingDraft =
    editing && pendingEditDraft !== null && pendingEditDraft.key === accountKey
      ? pendingEditDraft
      : null;
  const { run, canMutate, pending, error, setError } = useGeminiInstanceMutation(environment);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
    reportDefect: false,
  });
  const canRefresh = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(environment.environmentId),
  );

  const providerInstances = environment.serverConfig.settings.providerInstances;
  const instance = Object.hasOwn(providerInstances, provider.instanceId)
    ? providerInstances[provider.instanceId]
    : undefined;
  const configuredProjectId =
    instance !== undefined && instance.driver === GEMINI_DRIVER_KIND
      ? extractGeminiProjectId(instance.config)
      : "";
  const savedInstanceEnabled =
    instance !== undefined && instance.driver === GEMINI_DRIVER_KIND
      ? resolveProviderInstanceEnabled(instance)
      : false;
  const savedEnabled = savedInstanceEnabled && provider.enabled;
  const resolvedStatus = resolveGeminiProviderStatus({
    provider,
    expectedInstanceId: provider.instanceId,
    configuredInstance: instance ?? null,
    ...(activePendingDraft
      ? {
          pendingDraft: {
            gcpProjectId: activePendingDraft.gcpProjectId,
            ...(activePendingDraft.enabled !== undefined
              ? { enabled: activePendingDraft.enabled }
              : {}),
          },
        }
      : {}),
  });
  const projectId = resolvedStatus.projectId;
  const liveEnabled = resolvedStatus.enabled;
  const verificationScopeKey = JSON.stringify([
    environment.environmentId,
    provider.instanceId,
    instance !== undefined,
    instance?.driver ?? "",
    configuredProjectId,
    savedInstanceEnabled,
    activePendingDraft !== null,
    activePendingDraft?.gcpProjectId.trim() ?? "",
    activePendingDraft?.enabled ?? null,
    projectId,
    liveEnabled,
    provider.driver,
    provider.enabled,
  ]);
  const [verificationScope, setVerificationScope] = useState({
    key: verificationScopeKey,
    token: 0,
  });
  let activeVerificationScope = verificationScope;
  if (verificationScope.key !== verificationScopeKey) {
    activeVerificationScope = {
      key: verificationScopeKey,
      token: verificationScope.token + 1,
    };
    setVerificationScope(activeVerificationScope);
  }
  const [pendingTest, setPendingTest] = useState<{
    readonly id: number;
    readonly token: number;
  } | null>(null);
  const [testFeedbackState, setTestFeedbackState] = useState<{
    readonly token: number;
    readonly tone: "status" | "alert";
    readonly text: string;
    readonly providerAtPublish: ServerProvider;
  } | null>(null);
  const testSeqRef = useRef(0);
  const pendingTestRef = useRef<{ readonly id: number; readonly token: number } | null>(null);

  const testing = pendingTest !== null && pendingTest.token === activeVerificationScope.token;
  const testFeedback =
    testFeedbackState !== null &&
    testFeedbackState.token === activeVerificationScope.token &&
    (testFeedbackState.providerAtPublish === provider ||
      (testFeedbackState.tone === "status"
        ? resolvedStatus.isVerified
        : !resolvedStatus.isVerified))
      ? testFeedbackState
      : null;

  const name = provider.displayName ?? "Gemini API";
  const managedLocked = isManagedSettingPath(
    environment.serverConfig.managedPolicy ?? undefined,
    `providerInstances.${provider.instanceId}`,
  );
  const statusKind = resolvedStatus.kind;
  const statusText = geminiProviderStatusMessage(
    statusKind,
    {
      environmentLabel: environment.label,
      projectId,
      modelCount: resolvedStatus.verifiedModels.length,
    },
    messages,
  );
  const verifiedModels = resolvedStatus.verifiedModels;

  async function handleToggleEnabled(enabled: boolean) {
    if (!canMutate || pending || managedLocked || editing) return;
    const plan = planGeminiAccountSave(
      {
        providerInstances: environment.serverConfig.settings.providerInstances,
        policy: environment.serverConfig.managedPolicy,
        instanceId: provider.instanceId,
        draft: {
          name: instance?.displayName ?? name,
          gcpProjectId: configuredProjectId,
          enabled,
        },
      },
      messages,
    );
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    await run(plan.mutation);
  }

  async function handleTestAccess() {
    if (
      !canRefresh ||
      testing ||
      pending ||
      !liveEnabled ||
      pendingTestRef.current?.token === activeVerificationScope.token
    ) {
      return;
    }
    const requestToken = activeVerificationScope.token;
    const requestId = testSeqRef.current + 1;
    testSeqRef.current = requestId;
    const pendingEntry = { id: requestId, token: requestToken };
    pendingTestRef.current = pendingEntry;
    setPendingTest(pendingEntry);
    setTestFeedbackState(null);
    const publishFeedback = (tone: "status" | "alert", text: string) => {
      setTestFeedbackState((current) =>
        testSeqRef.current === requestId
          ? { token: requestToken, tone, text, providerAtPublish: provider }
          : current,
      );
    };
    await runWithFinalizer(
      () =>
        refreshProviders({
          environmentId: environment.environmentId,
          input: { instanceId: provider.instanceId },
        }),
      (result) => {
        if (testSeqRef.current !== requestId) return;
        if (result._tag !== "Success") {
          if (!isAtomCommandInterrupted(result)) {
            publishFeedback(
              "alert",
              gt("Could not verify Vertex AI access on {environment}.", {
                environment: environment.label,
              }),
            );
          }
          return;
        }
        const updated = result.value.providers.find(
          (entry) => entry.instanceId === provider.instanceId,
        );
        const updatedStatus = resolveGeminiRefreshStatus({
          provider: updated,
          expectedInstanceId: provider.instanceId,
          configuredInstance: instance ?? null,
        });
        publishFeedback(
          updatedStatus.kind === "ready" ? "status" : "alert",
          geminiProviderStatusMessage(
            updatedStatus.kind,
            {
              environmentLabel: environment.label,
              projectId: updatedStatus.projectId,
              modelCount: updatedStatus.verifiedModels.length,
            },
            messages,
          ),
        );
      },
      () => {
        publishFeedback(
          "alert",
          gt("Could not verify Vertex AI access on {environment}.", {
            environment: environment.label,
          }),
        );
      },
      () => {
        if (pendingTestRef.current?.id === requestId) {
          pendingTestRef.current = null;
        }
        setPendingTest((current) => (current?.id === requestId ? null : current));
      },
    );
  }

  function handleRemove() {
    if (!canMutate || pending || managedLocked) return;
    Dialog.alert(
      gt("Remove {account}?", { account: name }),
      gt(
        "It leaves the model picker on {environment}. Server-side Application Default Credentials stay on the host and thread history is kept.",
        { environment: environment.label },
      ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Remove"),
          style: "destructive",
          onPress: () => {
            void run({ operation: "remove", instanceId: provider.instanceId });
          },
        },
      ],
    );
  }

  return (
    <View
      testID={`gemini-account-${provider.instanceId}`}
      className={divider ? "border-t border-border-subtle" : undefined}
    >
      <View className="gap-2 px-4 py-3">
        <View className="flex-row items-center gap-3">
          <View className="min-w-0 shrink grow gap-0.5">
            <Text textRole="body" className="text-foreground" numberOfLines={1}>
              {name}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {statusText}
            </Text>
            {projectId ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {gt("Project: {project} · Global Vertex AI", { project: projectId })}
              </Text>
            ) : null}
            {verifiedModels.length > 0 ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {gt("Verified models: {models}", { models: verifiedModels.join(", ") })}
              </Text>
            ) : null}
          </View>
          <ThemedSwitch
            accessibilityLabel={gt("Enable {provider}", { provider: name })}
            disabled={!canMutate || pending || managedLocked || editing}
            value={liveEnabled}
            onValueChange={(enabled) => void handleToggleEnabled(enabled)}
          />
        </View>
        {!editing ? (
          <View className="flex-row flex-wrap items-center gap-2">
            <ControlPill
              variant="pill"
              label={testing ? gt("Testing...") : gt("Test access")}
              accessibilityLabel={gt("Test access for {provider}", { provider: name })}
              disabled={!canRefresh || testing || pending || !liveEnabled}
              onPress={() => void handleTestAccess()}
            />
            <ControlPill
              variant="pill"
              label={gt("Edit project")}
              accessibilityLabel={gt("Edit {provider}", { provider: name })}
              disabled={!canMutate || pending || managedLocked}
              onPress={() => {
                if (!canMutate || pending || managedLocked) return;
                setEditingAccountKey(accountKey);
              }}
            />
            {!managedLocked ? (
              <ControlPill
                variant="danger"
                label={gt("Remove")}
                accessibilityLabel={gt("Remove {provider}", { provider: name })}
                disabled={!canMutate || pending}
                onPress={handleRemove}
              />
            ) : null}
          </View>
        ) : null}
        {testFeedback ? (
          <Text
            accessibilityRole={testFeedback.tone === "alert" ? "alert" : undefined}
            className={
              testFeedback.tone === "alert"
                ? "text-xs text-danger-foreground"
                : "text-xs text-foreground-muted"
            }
          >
            {testFeedback.text}
          </Text>
        ) : null}
        {error ? (
          <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
            {error}
          </Text>
        ) : null}
      </View>
      {editing ? (
        <GeminiAccountForm
          key={accountKey}
          environment={environment}
          instanceId={provider.instanceId}
          initial={{
            name: instance?.displayName ?? name,
            gcpProjectId: configuredProjectId,
            enabled: savedEnabled,
          }}
          onDraftChange={(nextDraft) =>
            setPendingEditDraft({
              key: accountKey,
              gcpProjectId: nextDraft.gcpProjectId,
              ...(nextDraft.enabled !== undefined ? { enabled: nextDraft.enabled } : {}),
            })
          }
          onDone={() => {
            setEditingAccountKey(null);
            setPendingEditDraft(null);
          }}
        />
      ) : null}
    </View>
  );
}

export function AddGeminiAccount({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  const canMutate = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environment.environmentId),
  );
  if (!canMutate) return null;

  return (
    <View testID="add-gemini-account" className="border-t border-border-subtle">
      {adding ? (
        <GeminiAccountForm
          environment={environment}
          instanceId={null}
          initial={{ name: "Gemini API", gcpProjectId: "", enabled: false }}
          onDone={() => setAdding(false)}
        />
      ) : (
        <ListActionRow
          icon="plus"
          label={gt("Add Gemini API account")}
          description={gt(
            "Connect a Google Cloud project on this server using global Vertex AI and server-side Application Default Credentials.",
          )}
          onPress={() => setAdding(true)}
        />
      )}
    </View>
  );
}

export function GeminiProviderSettings({ environment, providers }: GeminiProviderSettingsProps) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const budget =
    environment.serverConfig.settings.geminiApiBudget ?? DEFAULT_GEMINI_API_BUDGET_SETTINGS;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
    reportDefect: false,
  });
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );

  const settingsKey = JSON.stringify([environmentId, budget]);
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
      GEMINI_MIN_CONCURRENT_REQUESTS,
      GEMINI_MAX_CONCURRENT_REQUESTS,
    );
    if (parsedConcurrency === null) {
      setError(
        gt("Enter max concurrent requests between {min} and {max}.", {
          min: GEMINI_MIN_CONCURRENT_REQUESTS,
          max: GEMINI_MAX_CONCURRENT_REQUESTS,
        }),
      );
      setSavedMessage(null);
      return;
    }
    const parsedMaxOutput = parseBoundedIntInput(
      draft.maxOutputTokens,
      GEMINI_MIN_MAX_OUTPUT_TOKENS,
      GEMINI_MAX_MAX_OUTPUT_TOKENS,
    );
    if (parsedMaxOutput === null) {
      setError(
        gt("Enter max output tokens between {min} and {max}.", {
          min: GEMINI_MIN_MAX_OUTPUT_TOKENS,
          max: GEMINI_MAX_MAX_OUTPUT_TOKENS,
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
              geminiApiBudget: {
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
          setSavedMessage(gt("Saved Gemini API budget settings."));
        } else {
          setError(gt("Could not save Gemini API budget settings."));
        }
      },
      () => {
        setError(gt("Could not save Gemini API budget settings."));
      },
      () => {
        setSaving(false);
      },
    );
  }

  return (
    <View testID="gemini-provider-settings" className="border-t border-border-subtle">
      <GeminiBudget providers={providers} environmentLabel={environment.label} />
      <View className="gap-3 px-4 py-3">
        <View className="gap-1">
          <Text className="text-sm font-ec-semibold text-foreground">
            <T>Gemini API budget & limits</T>
          </Text>
          <Text className="text-xs text-foreground-muted">
            <T>
              Applies to all Gemini API accounts on this server and is independent from OpenAI API.
              A $0 monthly limit blocks Gemini API generation until increased.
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

        <Text className="text-xs text-foreground-muted">
          {gt(
            "Egress Code estimates USD spend locally using global Vertex AI standard text rates. It is independent of your Google Cloud billing currency and cannot verify Google Cloud billing accounts or Developer Program or free-tier credit coverage. Set Google Cloud Billing budgets and alerts as well.",
          )}
        </Text>
        <View className="flex-row flex-wrap gap-3">
          {(
            [
              [GEMINI_DEVELOPER_BENEFITS_URL, gt("Google Developer Program benefits")],
              [GEMINI_FREE_CLOUD_FEATURES_URL, gt("Google Cloud Free features")],
            ] as const
          ).map(([url, label]) => (
            <Text
              key={url}
              accessibilityRole="link"
              className="text-xs text-foreground underline"
              onPress={() => void Linking.openURL(url).catch(() => undefined)}
            >
              {label}
            </Text>
          ))}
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
            accessibilityLabel={gt("Save Gemini API budget")}
            disabled={controlsDisabled}
            onPress={() => void handleSave()}
          />
        </View>
      </View>
    </View>
  );
}
