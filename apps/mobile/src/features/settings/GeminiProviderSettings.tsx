import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@egresscode/client-runtime/errors";
import {
  assessOpenAIKeyTransport,
  classifyGeminiAuthError,
  extractGeminiAdcLoginGuidance,
  extractGeminiAuthMode,
  extractGeminiProjectId,
  formatGeminiInstallStatus,
  formatMicroUsdInput,
  GEMINI_API_KEY_MAX_LENGTH,
  GEMINI_API_KEY_METHOD_ID,
  GEMINI_API_KEYS_DOCS_URL,
  GEMINI_DEVELOPER_BENEFITS_URL,
  GEMINI_DRIVER_KIND,
  GEMINI_FREE_CLOUD_FEATURES_URL,
  geminiAuthErrorMessage,
  geminiProviderStatusMessage,
  openAIActiveConnectionKey,
  parseBoundedIntInput,
  parseUsdInputToMicroUsd,
  planGeminiAccountSave,
  resolveGeminiProviderStatus,
  resolveGeminiRefreshStatus,
  validateGeminiApiKeyInput,
  type GeminiAccountDraft,
  type GeminiAuthErrorCode,
} from "@egresscode/client-runtime/openai-provider";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@egresscode/client-runtime/state/runtime";
import {
  DEFAULT_GEMINI_API_BUDGET_SETTINGS,
  GEMINI_MAX_CONCURRENT_REQUESTS,
  GEMINI_MAX_MAX_OUTPUT_TOKENS,
  GEMINI_MIN_CONCURRENT_REQUESTS,
  GEMINI_MIN_MAX_OUTPUT_TOKENS,
  isManagedSettingPath,
  resolveProviderInstanceEnabled,
  type GeminiAuthMode,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerProvider,
} from "@egresscode/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Linking, TextInput, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { m } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { usePreparedConnection } from "../../state/session";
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

async function runWithFinalizer<T, R = void>(
  run: () => Promise<T>,
  onSuccess: (result: T) => R,
  onError: () => R,
  onFinally: () => void,
): Promise<R> {
  try {
    return onSuccess(await run());
  } catch {
    return onError();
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
  onSaved,
  onDone,
}: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId | null;
  readonly initial: GeminiAccountDraft;
  readonly onDraftChange?:
    | ((draft: {
        readonly authMode: GeminiAuthMode;
        readonly gcpProjectId: string;
        readonly enabled?: boolean;
      }) => void)
    | undefined;
  readonly onSaved?:
    | ((saved: {
        readonly instanceId: ProviderInstanceId;
        readonly authMode: GeminiAuthMode;
        readonly enabled: boolean;
      }) => void)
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
    authMode: initial.authMode ?? (instanceId === null ? ("api-key" as const) : ("adc" as const)),
    gcpProjectId: initial.gcpProjectId,
  });
  const [enabledOverride, setEnabledOverride] = useState<{
    readonly base: boolean;
    readonly value: boolean;
  } | null>(null);
  const defaultNewEnabled = instanceId === null ? draft.authMode === "api-key" : liveEnabled;
  const effectiveEnabled =
    enabledOverride !== null && enabledOverride.base === liveEnabled
      ? enabledOverride.value
      : defaultNewEnabled;
  const { run, canMutate, pending, error, setError } = useGeminiInstanceMutation(environment);
  const controlsDisabled = !canMutate || pending;

  function emitDraft(next: {
    readonly authMode: GeminiAuthMode;
    readonly gcpProjectId: string;
    readonly enabled?: boolean;
  }) {
    onDraftChange?.(next);
  }

  function handleSelectAuthMode(authMode: GeminiAuthMode) {
    if (controlsDisabled || draft.authMode === authMode) return;
    setError(null);
    setDraft((current) => ({ ...current, authMode }));
    emitDraft({
      authMode,
      gcpProjectId: draft.gcpProjectId,
      ...(enabledOverride !== null && enabledOverride.base === liveEnabled
        ? { enabled: enabledOverride.value }
        : instanceId === null
          ? { enabled: authMode === "api-key" }
          : {}),
    });
  }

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
    const savedInstanceId = plan.mutation.instanceId;
    const savedAuthMode = draft.authMode;
    const savedEnabled = effectiveEnabled;
    void run(plan.mutation).then((saved) => {
      if (!saved) return;
      if (onSaved) {
        onSaved({ instanceId: savedInstanceId, authMode: savedAuthMode, enabled: savedEnabled });
      } else {
        onDone();
      }
    });
  }

  return (
    <View className="gap-2.5 px-4 py-3">
      <View className="gap-1.5">
        <Text className="text-xs text-foreground-muted">
          <T>Authentication mode</T>
        </Text>
        <View className="flex-row flex-wrap gap-2">
          <ControlPill
            variant={draft.authMode === "api-key" ? "primary" : "pill"}
            label={gt("Google Cloud API key")}
            accessibilityLabel={gt("Google Cloud API key")}
            disabled={controlsDisabled}
            onPress={() => handleSelectAuthMode("api-key")}
          />
          <ControlPill
            variant={draft.authMode === "adc" ? "primary" : "pill"}
            label={gt("Google Cloud ADC")}
            accessibilityLabel={gt("Google Cloud ADC")}
            disabled={controlsDisabled}
            onPress={() => handleSelectAuthMode("adc")}
          />
        </View>
      </View>
      <Text textRole="footnote" className="text-foreground-muted">
        {draft.authMode === "api-key"
          ? gt(
              "Uses Google Cloud Vertex AI express mode on {environment} with no project ID or CLI required. The API key is stored encrypted on the host.",
              { environment: environment.label },
            )
          : gt(
              "Uses fixed global Google Cloud Vertex AI and server-side Application Default Credentials on {environment}. Enabling ADC automatically ensures Google Cloud CLI on the host.",
              { environment: environment.label },
            )}
      </Text>
      {draft.authMode === "api-key" ? (
        <View className="flex-row flex-wrap gap-2">
          <ControlPill
            variant="pill"
            label={gt("Google Cloud API key docs")}
            accessibilityLabel={gt("Open Google Cloud API key docs")}
            onPress={() => void Linking.openURL(GEMINI_API_KEYS_DOCS_URL)}
          />
        </View>
      ) : null}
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
      {draft.authMode === "adc" ? (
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
              emitDraft({
                authMode: draft.authMode,
                gcpProjectId,
                ...(enabledOverride !== null && enabledOverride.base === liveEnabled
                  ? { enabled: enabledOverride.value }
                  : {}),
              });
            }}
          />
        </View>
      ) : null}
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
            emitDraft({ authMode: draft.authMode, gcpProjectId: draft.gcpProjectId, enabled });
          }}
        />
      </View>
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap items-center justify-end gap-2">
        {draft.authMode === "adc" && draft.gcpProjectId.trim().length > 0 ? (
          <ControlPill
            variant="pill"
            label={gt("Clear project")}
            accessibilityLabel={gt("Clear project")}
            disabled={controlsDisabled}
            onPress={() => {
              setError(null);
              setDraft((current) => ({ ...current, gcpProjectId: "" }));
              emitDraft({
                authMode: draft.authMode,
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

function GeminiMobileApiKeyAuth({
  environment,
  instanceId,
  provider,
  enabled,
  readOnly,
  autoStart = false,
  onDone,
}: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly provider?: ServerProvider | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  readonly autoStart?: boolean | undefined;
  readonly onDone?: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const environmentId = environment.environmentId;
  const target = { environmentId, input: { instanceId } };
  const authQuery = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);

  const canStart = useAtomValue(serverEnvironment.startProviderAuth.permissionAtom(environmentId));
  const canRespond = useAtomValue(
    serverEnvironment.respondProviderAuth.permissionAtom(environmentId),
  );
  const canCancel = useAtomValue(
    serverEnvironment.cancelProviderAuth.permissionAtom(environmentId),
  );
  const canLogoutPermission = useAtomValue(
    serverEnvironment.logoutProviderAuth.permissionAtom(environmentId),
  );

  const [pending, setPending] = useState(false);
  const [errorState, setErrorState] = useState<{
    readonly boundary: string;
    readonly code: GeminiAuthErrorCode;
  } | null>(null);
  const [draftEntry, setDraftEntry] = useState<{ readonly key: string; readonly value: string }>({
    key: "",
    value: "",
  });

  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const sessionEpochRef = useRef(0);
  const autoStartedTargetRef = useRef<string | null>(null);

  const state = authQuery.data;
  const interaction = state?.interaction;
  const activeFlowId = state?.flowId ?? null;
  const activeInteractionId = interaction?.id ?? null;
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const signedIn =
    (provider?.auth.status === "authenticated" && provider.auth.type === "api-key") ||
    (provider?.auth.status === "unknown" && state?.phase === "succeeded") ||
    (provider === undefined && state?.phase === "succeeded");
  const hasRemovableKey = provider?.auth.canLogout === true || signedIn;

  const prepared = usePreparedConnection(environmentId);
  const isConnected = environment.connection.phase === "connected";
  const activeConnection = isConnected && prepared._tag === "Some" ? prepared.value : null;
  const transport = assessOpenAIKeyTransport(environment.entry, activeConnection, {
    connected: isConnected,
  });
  const activeConnectionKey = openAIActiveConnectionKey(isConnected, activeConnection);
  const credentialsKey = `${activeFlowId ?? ""}:${activeInteractionId ?? ""}`;
  const sessionBoundaryKey = `${environmentId}:${instanceId}:${credentialsKey}:${activeConnectionKey}:${transport.allowed ? "1" : "0"}`;
  const lastBoundaryKeyRef = useRef<string | null>(null);
  const keyDraft = draftEntry.key === sessionBoundaryKey ? draftEntry.value : "";
  const errorCode = errorState?.boundary === sessionBoundaryKey ? errorState.code : null;
  const setErrorCode = (code: GeminiAuthErrorCode | null) =>
    setErrorState(code === null ? null : { boundary: sessionBoundaryKey, code });

  const canRemoveKey =
    !readOnly && !active && canLogoutPermission && hasRemovableKey && state !== null;
  const controlsDisabled = readOnly || pending || authQuery.error !== null;

  const latestSnapshot = {
    environmentId,
    instanceId,
    enabled,
    readOnly,
    canStart,
    canRespond,
    canCancel,
    canRemoveKey,
    controlsDisabled,
    isConnected,
    entry: environment.entry,
    activeConnection,
    activeConnectionKey,
    activeFlowId,
    activeInteractionId,
    interactionType: interaction?.type ?? null,
    hasAuth: state !== null,
  };
  const latestRef = useRef(latestSnapshot);
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- keeps latest render snapshot available to async confirm and submit handlers
  useLayoutEffect(() => {
    latestRef.current = latestSnapshot;
  });

  function assessLatestTransport() {
    const latest = latestRef.current;
    return assessOpenAIKeyTransport(
      latest.entry,
      latest.isConnected ? latest.activeConnection : null,
      { connected: latest.isConnected },
    );
  }

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- bumps session epoch and clears mounted flag on boundary change or unmount
  useEffect(() => {
    mountedRef.current = true;
    lastBoundaryKeyRef.current = sessionBoundaryKey;
    sessionEpochRef.current += 1;
    return () => {
      mountedRef.current = false;
      sessionEpochRef.current += 1;
    };
  }, [sessionBoundaryKey]);

  async function runGuarded(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    const epoch = sessionEpochRef.current;
    setPending(true);
    setErrorCode(null);
    return await runWithFinalizer(
      command,
      (result) => {
        if (!mountedRef.current || epoch !== sessionEpochRef.current) return false;
        if (result._tag === "Success") {
          return true;
        }
        if (isAtomCommandInterrupted(result)) {
          setErrorCode("interrupted");
        } else {
          setErrorCode(classifyGeminiAuthError(squashAtomCommandFailure(result)));
        }
        return false;
      },
      () => {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setErrorCode("unknown");
        }
        return false;
      },
      () => {
        pendingRef.current = false;
        if (mountedRef.current) {
          setPending(false);
        }
      },
    );
  }

  const autoStartKey = `${environmentId}:${instanceId}`;
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- starts credentials entry once after creating a key-mode Gemini account
  useEffect(() => {
    if (
      !autoStart ||
      autoStartedTargetRef.current === autoStartKey ||
      readOnly ||
      !canStart ||
      !canRespond ||
      !enabled ||
      !state ||
      state.phase !== "idle" ||
      signedIn ||
      !transport.allowed ||
      authQuery.error !== null ||
      pendingRef.current
    ) {
      return;
    }
    autoStartedTargetRef.current = autoStartKey;
    pendingRef.current = true;
    const epoch = sessionEpochRef.current;
    void start({
      environmentId,
      input: { instanceId, methodId: GEMINI_API_KEY_METHOD_ID },
    })
      .then((result) => {
        if (!mountedRef.current || epoch !== sessionEpochRef.current) return;
        if (result._tag !== "Success") {
          setErrorState({
            boundary: sessionBoundaryKey,
            code: isAtomCommandInterrupted(result)
              ? "interrupted"
              : classifyGeminiAuthError(squashAtomCommandFailure(result)),
          });
        }
      })
      .catch(() => {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setErrorState({ boundary: sessionBoundaryKey, code: "unknown" });
        }
      })
      .finally(() => {
        pendingRef.current = false;
      });
  }, [
    autoStart,
    autoStartKey,
    readOnly,
    canStart,
    canRespond,
    enabled,
    state,
    signedIn,
    transport.allowed,
    authQuery.error,
    environmentId,
    instanceId,
    sessionBoundaryKey,
    start,
  ]);

  function startFlow() {
    const current = latestRef.current;
    if (!current.canStart || current.controlsDisabled || !current.enabled || !current.hasAuth) {
      return;
    }
    if (!assessLatestTransport().allowed) {
      setErrorCode("unprotected_transport");
      return;
    }
    const startEpoch = sessionEpochRef.current;
    const startEnvironmentId = current.environmentId;
    const startInstanceId = current.instanceId;
    const startRouteKey = current.activeConnectionKey;
    const launch = () => {
      const next = latestRef.current;
      if (!assessLatestTransport().allowed) {
        setErrorCode("unprotected_transport");
        return;
      }
      if (
        sessionEpochRef.current !== startEpoch ||
        next.environmentId !== startEnvironmentId ||
        next.instanceId !== startInstanceId ||
        next.activeConnectionKey !== startRouteKey
      ) {
        setErrorCode("stale_session");
        return;
      }
      if (!next.canStart || next.controlsDisabled || !next.enabled || !next.hasAuth) return;
      void runGuarded(() =>
        start({
          environmentId: next.environmentId,
          input: { instanceId: next.instanceId, methodId: GEMINI_API_KEY_METHOD_ID },
        }),
      );
    };
    if (signedIn) {
      Dialog.alert(
        gt("Replace Google Cloud API key?"),
        gt(
          "Replace the Google Cloud API key on {environment}? Your current key stays saved if verification of the new key fails.",
          { environment: environment.label },
        ),
        [
          { text: gt("Cancel"), style: "cancel" },
          { text: gt("Replace"), onPress: launch },
        ],
      );
      return;
    }
    launch();
  }

  async function handleSubmitKey() {
    const rawValue = keyDraft;
    setDraftEntry({ key: sessionBoundaryKey, value: "" });
    const current = latestRef.current;
    if (!mountedRef.current || pendingRef.current || current.controlsDisabled) return;
    if (!current.canRespond || current.readOnly) {
      setErrorCode("permission_denied");
      return;
    }
    if (!assessLatestTransport().allowed) {
      setErrorCode("unprotected_transport");
      return;
    }
    if (
      current.environmentId !== environmentId ||
      current.instanceId !== instanceId ||
      current.activeFlowId !== activeFlowId ||
      current.activeInteractionId !== activeInteractionId ||
      current.activeConnectionKey !== activeConnectionKey ||
      !current.activeFlowId ||
      !current.activeInteractionId ||
      current.interactionType !== "credentials"
    ) {
      setErrorCode("stale_session");
      return;
    }
    const validated = validateGeminiApiKeyInput(rawValue);
    if (!validated.ok) {
      setErrorCode("invalid_key_format");
      return;
    }
    const flowId = current.activeFlowId;
    const interactionId = current.activeInteractionId;
    const ok = await runGuarded(() =>
      respond({
        environmentId: current.environmentId,
        input: {
          instanceId: current.instanceId,
          flowId,
          interactionId,
          response: { type: "credentials", values: { apiKey: validated.apiKey } },
        },
      }),
    );
    if (ok && onDone) {
      onDone();
    }
  }

  async function handleCancel() {
    setDraftEntry({ key: sessionBoundaryKey, value: "" });
    const current = latestRef.current;
    if (!current.activeFlowId || !current.canCancel) return;
    const flowId = current.activeFlowId;
    await runGuarded(() =>
      cancel({
        environmentId: current.environmentId,
        input: { instanceId: current.instanceId, flowId },
      }),
    );
  }

  function handleRemoveKey() {
    const initial = latestRef.current;
    if (!initial.canRemoveKey || initial.controlsDisabled) return;
    const removeEpoch = sessionEpochRef.current;
    const removeEnvironmentId = initial.environmentId;
    const removeInstanceId = initial.instanceId;
    Dialog.alert(
      gt("Remove Google Cloud API key?"),
      gt(
        "Remove the Google Cloud API key on {environment}? Verified express models will clear. Thread history is kept.",
        { environment: environment.label },
      ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Remove key"),
          style: "destructive",
          onPress: () => {
            const current = latestRef.current;
            if (
              sessionEpochRef.current !== removeEpoch ||
              current.environmentId !== removeEnvironmentId ||
              current.instanceId !== removeInstanceId
            ) {
              setErrorCode("stale_session");
              return;
            }
            if (!current.canRemoveKey || current.controlsDisabled) return;
            setDraftEntry({ key: sessionBoundaryKey, value: "" });
            void runGuarded(() =>
              logout({
                environmentId: current.environmentId,
                input: { instanceId: current.instanceId },
              }),
            );
          },
        },
      ],
    );
  }

  const displayedError =
    errorCode !== null
      ? geminiAuthErrorMessage(errorCode, messages)
      : authQuery.error !== null
        ? geminiAuthErrorMessage("unreachable", messages)
        : state?.phase === "failed"
          ? geminiAuthErrorMessage(classifyGeminiAuthError(state.message ?? ""), messages)
          : null;

  return (
    <View className="gap-2">
      {!transport.allowed ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {geminiAuthErrorMessage("unprotected_transport", messages)}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap items-center gap-2">
        {active && activeFlowId ? (
          <ControlPill
            variant="pill"
            label={gt("Cancel")}
            accessibilityLabel={gt("Cancel API key entry")}
            disabled={controlsDisabled || !canCancel}
            onPress={() => void handleCancel()}
          />
        ) : (
          <ControlPill
            variant="pill"
            label={signedIn ? gt("Change API key") : gt("Add API key")}
            accessibilityLabel={signedIn ? gt("Change API key") : gt("Add API key")}
            disabled={controlsDisabled || !canStart || !enabled || !state || !transport.allowed}
            onPress={startFlow}
          />
        )}
        {canRemoveKey ? (
          <ControlPill
            variant="danger"
            label={gt("Remove key")}
            accessibilityLabel={gt("Remove Google Cloud API key")}
            disabled={controlsDisabled}
            onPress={handleRemoveKey}
          />
        ) : null}
        {onDone ? (
          <ControlPill
            variant="pill"
            label={signedIn ? gt("Done") : gt("Skip for now")}
            accessibilityLabel={signedIn ? gt("Done") : gt("Skip for now")}
            disabled={pending || state?.phase === "verifying"}
            onPress={() => {
              setDraftEntry({ key: sessionBoundaryKey, value: "" });
              if (active && activeFlowId && canCancel) {
                void handleCancel().finally(() => onDone());
              } else {
                onDone();
              }
            }}
          />
        ) : null}
      </View>
      {interaction?.type === "credentials" && transport.allowed ? (
        <View className="gap-2 rounded-lg border border-border-subtle p-3">
          <Text textRole="footnote" className="text-foreground-muted">
            {gt(
              "Paste a Google Cloud API key for Vertex AI express mode on {environment}. Verified before saving and never kept in settings or drafts.",
              { environment: environment.label },
            )}
          </Text>
          <TextInput
            accessibilityLabel={gt("Google Cloud API key")}
            className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
            placeholder={gt("Paste Google Cloud API key")}
            secureTextEntry
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect={false}
            editable={!controlsDisabled && canRespond}
            maxLength={GEMINI_API_KEY_MAX_LENGTH}
            value={keyDraft}
            onChangeText={(value) => setDraftEntry({ key: sessionBoundaryKey, value })}
          />
          <View className="flex-row flex-wrap items-center gap-2">
            <ControlPill
              variant="primary"
              label={pending ? gt("Verifying...") : gt("Verify and save")}
              accessibilityLabel={gt("Verify and save Google Cloud API key")}
              disabled={controlsDisabled || !canRespond}
              onPress={() => void handleSubmitKey()}
            />
            <ControlPill
              variant="pill"
              label={gt("Cancel")}
              accessibilityLabel={gt("Cancel API key entry")}
              disabled={controlsDisabled || !canCancel}
              onPress={() => void handleCancel()}
            />
          </View>
        </View>
      ) : null}
      {displayedError ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {displayedError}
        </Text>
      ) : null}
    </View>
  );
}

function GeminiMobileAdcCliSetup({
  environment,
  instanceId,
  enabled,
  readOnly,
}: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const environmentId = environment.environmentId;
  const target = { environmentId, input: { instanceId } };
  const installQuery = useEnvironmentQuery(serverEnvironment.providerInstallState(target));
  const installation = installQuery.data;
  const options = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, options);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, options);
  const removeInstall = useAtomCommand(serverEnvironment.removeProviderInstallation, options);

  const canStartInstall = useAtomValue(
    serverEnvironment.startProviderInstall.permissionAtom(environmentId),
  );
  const canCancelInstall = useAtomValue(
    serverEnvironment.cancelProviderInstall.permissionAtom(environmentId),
  );
  const canRemoveInstall = useAtomValue(
    serverEnvironment.removeProviderInstallation.permissionAtom(environmentId),
  );

  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  const installActive =
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying";
  const statusText = formatGeminiInstallStatus(installation, environment.label, messages);
  const loginGuidance = extractGeminiAdcLoginGuidance(installation);
  const actionsDisabled = readOnly || pending || installQuery.error !== null;

  async function runInstallCommand<A, E>(request: () => Promise<AtomCommandResult<A, E>>) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setInstallError(null);
    await runWithFinalizer(
      request,
      (result) => {
        if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
          const failure = squashAtomCommandFailure(result);
          setInstallError(
            failure instanceof Error
              ? (errorDisplayMessage(failure, m) ?? failure.message)
              : gt("Google Cloud CLI setup failed."),
          );
        }
      },
      () => {
        setInstallError(gt("Google Cloud CLI setup failed. Try again."));
      },
      () => {
        pendingRef.current = false;
        setPending(false);
      },
    );
  }

  function handleRemoveCli() {
    if (actionsDisabled || !canRemoveInstall || !installation?.canRemove || installActive) return;
    Dialog.alert(
      gt("Remove managed Google Cloud CLI?"),
      gt(
        "Remove the managed Google Cloud CLI from {environment}? Existing Google Cloud sign-in credentials and thread history are kept.",
        { environment: environment.label },
      ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Remove"),
          style: "destructive",
          onPress: () => {
            void runInstallCommand(() => removeInstall(target));
          },
        },
      ],
    );
  }

  return (
    <View testID={`gemini-adc-cli-${instanceId}`} className="gap-1.5">
      <Text textRole="footnote" className="text-foreground-muted">
        {statusText}
      </Text>
      {loginGuidance ? (
        <Text textRole="footnote" className="font-mono text-foreground">
          {loginGuidance}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap items-center gap-2">
        {installActive && installation?.operationId ? (
          <ControlPill
            variant="pill"
            label={gt("Cancel installation")}
            accessibilityLabel={gt("Cancel Google Cloud CLI installation")}
            disabled={actionsDisabled || !canCancelInstall}
            onPress={() => {
              const operationId = installation.operationId;
              if (!operationId) return;
              void runInstallCommand(() =>
                cancelInstall({ environmentId, input: { instanceId, operationId } }),
              );
            }}
          />
        ) : !readOnly && canStartInstall ? (
          <ControlPill
            variant="pill"
            label={
              installation?.phase === "failed" || installation?.phase === "cancelled"
                ? gt("Retry installation")
                : installation?.installedVersion
                  ? gt("Check CLI")
                  : gt("Install Google Cloud CLI")
            }
            accessibilityLabel={gt("Install or retry Google Cloud CLI")}
            disabled={actionsDisabled || !enabled}
            onPress={() => void runInstallCommand(() => startInstall(target))}
          />
        ) : null}
        {installation?.canRemove && !installActive && !readOnly && canRemoveInstall ? (
          <ControlPill
            variant="danger"
            label={gt("Remove CLI")}
            accessibilityLabel={gt("Remove managed Google Cloud CLI")}
            disabled={actionsDisabled}
            onPress={handleRemoveCli}
          />
        ) : null}
      </View>
      {installError || installQuery.error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {installError ?? installQuery.error}
        </Text>
      ) : null}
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
    readonly authMode: GeminiAuthMode;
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
  const configuredAuthMode: GeminiAuthMode =
    instance !== undefined && instance.driver === GEMINI_DRIVER_KIND
      ? extractGeminiAuthMode(instance.config)
      : provider.auth.type === "api-key" || provider.setup?.canAuthenticate === true
        ? "api-key"
        : "adc";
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
            authMode: activePendingDraft.authMode,
            gcpProjectId: activePendingDraft.gcpProjectId,
            ...(activePendingDraft.enabled !== undefined
              ? { enabled: activePendingDraft.enabled }
              : {}),
          },
        }
      : {}),
  });
  const authMode = resolvedStatus.authMode;
  const projectId = resolvedStatus.projectId;
  const liveEnabled = resolvedStatus.enabled;
  const verificationScopeKey = JSON.stringify([
    environment.environmentId,
    provider.instanceId,
    instance !== undefined,
    instance?.driver ?? "",
    configuredAuthMode,
    configuredProjectId,
    savedInstanceEnabled,
    activePendingDraft !== null,
    activePendingDraft?.authMode ?? "",
    activePendingDraft?.gcpProjectId.trim() ?? "",
    activePendingDraft?.enabled ?? null,
    authMode,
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
      authMode,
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
          authMode: configuredAuthMode,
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
              authMode: updatedStatus.authMode,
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
      authMode === "api-key"
        ? gt(
            "It leaves the model picker on {environment}. Remove any stored API key first if you want it cleared. Thread history is kept.",
            { environment: environment.label },
          )
        : gt(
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
            {authMode === "adc" && projectId ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {gt("Project: {project} · Global Vertex AI", { project: projectId })}
              </Text>
            ) : authMode === "api-key" ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {gt("Mode: Google Cloud API key · Vertex AI express")}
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
        {!editing && configuredAuthMode === "api-key" ? (
          <GeminiMobileApiKeyAuth
            environment={environment}
            instanceId={provider.instanceId}
            provider={provider}
            enabled={liveEnabled}
            readOnly={managedLocked}
          />
        ) : null}
        {!editing && configuredAuthMode === "adc" ? (
          <GeminiMobileAdcCliSetup
            environment={environment}
            instanceId={provider.instanceId}
            enabled={liveEnabled}
            readOnly={managedLocked}
          />
        ) : null}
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
              label={gt("Edit settings")}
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
            authMode: configuredAuthMode,
            gcpProjectId: configuredProjectId,
            enabled: savedEnabled,
          }}
          onDraftChange={(nextDraft) =>
            setPendingEditDraft({
              key: accountKey,
              authMode: nextDraft.authMode,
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
  const [createdKeyInstanceId, setCreatedKeyInstanceId] = useState<ProviderInstanceId | null>(null);
  const canMutate = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environment.environmentId),
  );
  if (!canMutate) return null;

  return (
    <View testID="add-gemini-account" className="border-t border-border-subtle">
      {createdKeyInstanceId ? (
        <View className="gap-2 px-4 py-3">
          <Text className="text-sm font-ec-semibold text-foreground">
            <T>Connect Google Cloud API key</T>
          </Text>
          <GeminiMobileApiKeyAuth
            environment={environment}
            instanceId={createdKeyInstanceId}
            enabled
            readOnly={false}
            autoStart
            onDone={() => {
              setCreatedKeyInstanceId(null);
              setAdding(false);
            }}
          />
        </View>
      ) : adding ? (
        <GeminiAccountForm
          environment={environment}
          instanceId={null}
          initial={{ name: "Gemini API", authMode: "api-key", gcpProjectId: "", enabled: true }}
          onSaved={({ instanceId, authMode, enabled }) => {
            if (authMode === "api-key" && enabled) {
              setCreatedKeyInstanceId(instanceId);
            } else {
              setAdding(false);
            }
          }}
          onDone={() => setAdding(false)}
        />
      ) : (
        <ListActionRow
          icon="plus"
          label={gt("Add Gemini API account")}
          description={gt(
            "Connect Gemini API with a Google Cloud API key (Vertex AI express) or Google Cloud ADC on this server.",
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
