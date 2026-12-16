import { errorDisplayMessage } from "@egresscode/client-runtime/errors";
import {
  assessOpenAIKeyTransport,
  canLogoutProviderAccount,
  classifyOpenAIAuthError,
  classifyOpenAIProviderStatus,
  extractOpenAIConnectionTarget,
  formatOpenAITargetScope,
  GEMINI_DRIVER_KIND,
  openAIActiveConnectionKey,
  openAIAuthErrorMessage,
  openAIProviderStatusMessage,
  validateOpenAIApiKeyInput,
  type OpenAIAuthErrorCode,
} from "@egresscode/client-runtime/openai-provider";
import { T, useGT, useMessages, Var } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@egresscode/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  type ProviderAuthResponse,
  type ServerProvider,
} from "@egresscode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Linking, Pressable, ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { m } from "../../i18n/messages";

import type { MenuAction } from "@react-native-menu/menu";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { AddClaudeAccount, ClaudeAccount } from "./ClaudeAccounts";
import { CLAUDE_DRIVER } from "./claude-accounts";
import { AddGeminiAccount, GeminiAccount, GeminiProviderSettings } from "./GeminiProviderSettings";
import { OpenAIProviderSettings } from "./OpenAIProviderSettings";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

export function SettingsProviderAccountsRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const permittedEnvironments = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt("Providers")} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <SettingsSection key={environment.environmentId} title={environment.label}>
              {!permittedEnvironments.has(environment.environmentId) ? (
                <View className="gap-1 p-4">
                  <Text className="text-base text-foreground">
                    <T>Limited permissions</T>
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {gt(
                      "This session can view {environment}''s providers but can't change their settings.",
                      { environment: environment.label },
                    )}
                  </Text>
                </View>
              ) : (
                <EnvironmentProviders
                  environment={environment}
                  providers={managedProviders(environment, providersByEnvironment)}
                />
              )}
            </SettingsSection>
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentProviders({
  environment,
  providers,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const accounts = providers.filter(canManageProvider);
  // Claude has no in-app sign-in; each account is its own instance on a signed-in config folder.
  const claudeAccounts = providers.filter(
    (provider) => provider.driver === CLAUDE_DRIVER && !canManageProvider(provider),
  );
  const canAddClaude = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    CLAUDE_DRIVER,
  );
  const geminiAccounts = providers.filter((provider) => provider.driver === "gemini");
  const canAddGemini = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    GEMINI_DRIVER_KIND,
  );
  const hasOpenAIProvider = providers.some((provider) => provider.driver === "openai");
  const hasGeminiProvider = geminiAccounts.length > 0;
  return (
    <>
      {accounts.map((provider, index) => (
        <ProviderAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          divider={index > 0}
        />
      ))}
      {accounts.length === 0 && geminiAccounts.length === 0 ? (
        <Text className="p-4 text-foreground-muted">
          <T>Configure a provider with in-app sign-in in web or desktop Settings.</T>
        </Text>
      ) : null}
      {hasOpenAIProvider ? (
        <OpenAIProviderSettings environment={environment} providers={providers} />
      ) : null}
      {geminiAccounts.map((provider, index) => (
        <GeminiAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          divider={index > 0 || accounts.length > 0 || hasOpenAIProvider}
        />
      ))}
      {hasGeminiProvider ? (
        <GeminiProviderSettings environment={environment} providers={providers} />
      ) : null}
      {canAddGemini ? <AddGeminiAccount environment={environment} /> : null}
      {claudeAccounts.map((provider) => (
        <ClaudeAccount key={provider.instanceId} environment={environment} provider={provider} />
      ))}
      {canAddClaude ? <AddClaudeAccount environment={environment} /> : null}
    </>
  );
}

/** Providers the environment's managed policy allows; the rest cannot run or sign in. */
function managedProviders(
  environment: SettingsTarget,
  providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>,
) {
  return (providersByEnvironment.get(environment.environmentId) ?? []).filter((provider) =>
    isManagedDriverAllowed(environment.serverConfig.managedPolicy, provider.driver),
  );
}

function canManageProvider(provider: ServerProvider) {
  if (provider.driver === GEMINI_DRIVER_KIND) return false;
  return Boolean(
    provider.setup?.canAuthenticate ||
    provider.driver === "openai" ||
    (provider.driver === "acpRegistry" && provider.installed),
  );
}

async function runWithFinalizer<TResult, TOutput>(
  run: () => Promise<TResult>,
  onSuccess: (result: TResult) => TOutput,
  onError: (error: unknown) => TOutput,
  onFinally: () => void,
): Promise<TOutput> {
  try {
    return onSuccess(await run());
  } catch (error) {
    return onError(error);
  } finally {
    onFinally();
  }
}

function OpenAIProviderAccount({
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
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, options);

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
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));

  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const [testing, setTesting] = useState(false);
  const [errorCode, setErrorCode] = useState<OpenAIAuthErrorCode | null>(null);
  const [testFeedback, setTestFeedback] = useState<{
    readonly tone: "status" | "alert";
    readonly text: string;
  } | null>(null);

  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const sessionEpochRef = useRef(0);
  const promptedInteractionRef = useRef<string | null>(null);

  const state = auth.data;
  const interaction = state?.interaction;
  const activeFlowId = state?.flowId ?? null;
  const activeInteractionId = interaction?.id ?? null;
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");

  const prepared = usePreparedConnection(environmentId);
  const isConnected = environment.connection.phase === "connected";
  const activeConnection = isConnected && prepared._tag === "Some" ? prepared.value : null;
  const transport = assessOpenAIKeyTransport(environment.entry, activeConnection, {
    connected: isConnected,
  });
  const activeConnectionKey = openAIActiveConnectionKey(isConnected, activeConnection);
  const credentialsKey = `${activeFlowId ?? ""}:${activeInteractionId ?? ""}`;
  const instanceConfig = environment.serverConfig.settings.providerInstances?.[instanceId]?.config;
  const targetScope = formatOpenAITargetScope(extractOpenAIConnectionTarget(instanceConfig));
  const destinationSummary = targetScope
    ? gt("{environment} ({scope})", { environment: environment.label, scope: targetScope })
    : environment.label;

  const name = provider.displayName ?? provider.driver;
  const statusKind = classifyOpenAIProviderStatus(provider, state);
  const statusText = openAIProviderStatusMessage(
    statusKind,
    { environmentLabel: environment.label, modelCount: provider.models.length },
    messages,
  );
  const controlsDisabled = pending || testing || auth.error !== null;
  const canRemoveKey =
    !active &&
    canLogoutPermission &&
    canLogoutProviderAccount(provider, signedIn) &&
    state !== null;
  const canTestConnection =
    !active && !pending && !testing && canRefresh && provider.enabled && signedIn;

  const latestSnapshot = {
    environmentId,
    instanceId,
    providerEnabled: provider.enabled,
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
    hasState: state !== null,
  };
  const latestRef = useRef(latestSnapshot);
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- keeps latest render snapshot available to delayed native prompt and confirm callbacks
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

  const sessionBoundaryKey = `${environmentId}:${instanceId}:${credentialsKey}:${activeConnectionKey}`;
  const lastBoundaryKeyRef = useRef<string | null>(null);

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- tracks mount lifecycle and invalidates delayed native prompt callbacks on route, destination, or interaction changes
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
    setTestFeedback(null);
    return runWithFinalizer(
      command,
      (result) => {
        if (!mountedRef.current || epoch !== sessionEpochRef.current) return false;
        if (result._tag === "Success") {
          return true;
        }
        if (isAtomCommandInterrupted(result)) {
          setErrorCode("interrupted");
        } else {
          setErrorCode(classifyOpenAIAuthError(squashAtomCommandFailure(result)));
        }
        return false;
      },
      (err) => {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setErrorCode(classifyOpenAIAuthError(err));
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

  function openNativeSecureKeyPrompt(flowId: string, interactionId: string) {
    const initial = latestRef.current;
    if (!assessLatestTransport().allowed) {
      setErrorCode("unprotected_transport");
      return;
    }
    if (!initial.canRespond) {
      setErrorCode("permission_denied");
      return;
    }
    const promptEpoch = sessionEpochRef.current;
    const promptEnvironmentId = initial.environmentId;
    const promptInstanceId = initial.instanceId;
    const promptRouteKey = initial.activeConnectionKey;
    Dialog.prompt({
      title: signedIn ? gt("Change OpenAI API key") : gt("Add OpenAI API key"),
      message: gt(
        "Destination: {destination}. Stored per instance on the target server and verified before saving.",
        { destination: destinationSummary },
      ),
      initialValue: "",
      secureTextEntry: true,
      confirmText: gt("Verify and save"),
      onCancel: () => {
        if (!mountedRef.current) return;
        const current = latestRef.current;
        if (
          promptEpoch !== sessionEpochRef.current ||
          current.environmentId !== promptEnvironmentId ||
          current.instanceId !== promptInstanceId ||
          current.activeFlowId !== flowId
        ) {
          return;
        }
        if (current.canCancel) {
          void runGuarded(() =>
            cancel({
              environmentId: current.environmentId,
              input: { instanceId: current.instanceId, flowId },
            }),
          );
        }
      },
      onConfirm: (rawValue) => {
        if (!mountedRef.current) return;
        const current = latestRef.current;
        if (!assessLatestTransport().allowed) {
          setErrorCode("unprotected_transport");
          return;
        }
        if (
          promptEpoch !== sessionEpochRef.current ||
          current.environmentId !== promptEnvironmentId ||
          current.instanceId !== promptInstanceId ||
          current.activeConnectionKey !== promptRouteKey ||
          current.activeFlowId !== flowId ||
          current.activeInteractionId !== interactionId ||
          current.interactionType !== "credentials"
        ) {
          setErrorCode("stale_session");
          return;
        }
        if (!current.canRespond) {
          setErrorCode("permission_denied");
          return;
        }
        if (current.controlsDisabled) return;
        const validated = validateOpenAIApiKeyInput(rawValue);
        if (!validated.ok) {
          setErrorCode("invalid_key_format");
          return;
        }
        const apiKey = validated.apiKey;
        void runGuarded(() =>
          respond({
            environmentId: current.environmentId,
            input: {
              instanceId: current.instanceId,
              flowId,
              interactionId,
              response: { type: "credentials", values: { apiKey } },
            },
          }),
        );
      },
    });
  }

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- opens native iOS Alert.prompt once per active credentials interaction on a protected active route
  useEffect(() => {
    if (
      interaction?.type !== "credentials" ||
      !activeFlowId ||
      !activeInteractionId ||
      controlsDisabled ||
      !transport.allowed ||
      !canRespond
    ) {
      return;
    }
    const key = `${activeFlowId}:${activeInteractionId}:${activeConnectionKey}`;
    if (promptedInteractionRef.current === key) return;
    promptedInteractionRef.current = key;
    openNativeSecureKeyPrompt(activeFlowId, activeInteractionId);
  }, [
    interaction?.type,
    activeFlowId,
    activeInteractionId,
    controlsDisabled,
    transport.allowed,
    canRespond,
    activeConnectionKey,
    openNativeSecureKeyPrompt,
  ]);

  function startOrChangeKey() {
    const initial = latestRef.current;
    if (
      !initial.canStart ||
      initial.controlsDisabled ||
      !initial.providerEnabled ||
      !initial.hasState
    ) {
      return;
    }
    if (!assessLatestTransport().allowed) {
      setErrorCode("unprotected_transport");
      return;
    }
    const startEpoch = sessionEpochRef.current;
    const startEnvironmentId = initial.environmentId;
    const startInstanceId = initial.instanceId;
    const startRouteKey = initial.activeConnectionKey;
    if (signedIn) {
      Dialog.confirm({
        title: gt("Replace OpenAI API key?"),
        message: gt(
          "Running OpenAI sessions on {destination} stop immediately. Your current key stays saved if verification of the new key fails.",
          { destination: destinationSummary },
        ),
        confirmText: gt("Replace key"),
        destructive: true,
        onConfirm: () => {
          if (!mountedRef.current) return;
          const current = latestRef.current;
          if (!assessLatestTransport().allowed) {
            setErrorCode("unprotected_transport");
            return;
          }
          if (
            startEpoch !== sessionEpochRef.current ||
            current.environmentId !== startEnvironmentId ||
            current.instanceId !== startInstanceId ||
            current.activeConnectionKey !== startRouteKey
          ) {
            setErrorCode("stale_session");
            return;
          }
          if (current.controlsDisabled || !current.providerEnabled || !current.hasState) return;
          if (!current.canStart) {
            setErrorCode("permission_denied");
            return;
          }
          void runGuarded(() =>
            start({
              environmentId: current.environmentId,
              input: { instanceId: current.instanceId },
            }),
          );
        },
      });
      return;
    }
    void runGuarded(() =>
      start({ environmentId: initial.environmentId, input: { instanceId: initial.instanceId } }),
    );
  }

  function removeKey() {
    const initial = latestRef.current;
    if (!initial.canRemoveKey || initial.controlsDisabled) return;
    const removeEpoch = sessionEpochRef.current;
    const removeEnvironmentId = initial.environmentId;
    const removeInstanceId = initial.instanceId;
    Dialog.confirm({
      title: gt("Remove OpenAI API key?"),
      message: gt(
        "Remove the OpenAI API key for {provider} on {destination}? Running OpenAI sessions stop and discovered models clear. Thread history is kept.",
        { provider: name, destination: destinationSummary },
      ),
      confirmText: gt("Remove key"),
      destructive: true,
      onConfirm: () => {
        if (!mountedRef.current) return;
        const current = latestRef.current;
        if (
          removeEpoch !== sessionEpochRef.current ||
          current.environmentId !== removeEnvironmentId ||
          current.instanceId !== removeInstanceId
        ) {
          setErrorCode("stale_session");
          return;
        }
        if (!current.canRemoveKey || current.controlsDisabled) return;
        void runGuarded(() =>
          logout({
            environmentId: current.environmentId,
            input: { instanceId: current.instanceId },
          }),
        );
      },
    });
  }

  async function testConnection() {
    if (!canTestConnection || pendingRef.current) return;
    pendingRef.current = true;
    const epoch = sessionEpochRef.current;
    setTesting(true);
    setErrorCode(null);
    setTestFeedback(null);
    await runWithFinalizer(
      () => refreshProviders({ environmentId, input: { instanceId } }),
      (result) => {
        if (!mountedRef.current || epoch !== sessionEpochRef.current) return;
        if (result._tag !== "Success") {
          setErrorCode(classifyOpenAIAuthError(squashAtomCommandFailure(result)));
          return;
        }
        const updated = result.value.providers.find((entry) => entry.instanceId === instanceId);
        const nextStatus = updated ? classifyOpenAIProviderStatus(updated, state) : statusKind;
        if (nextStatus === "ready") {
          const count = updated?.models.length ?? provider.models.length;
          setTestFeedback({
            tone: "status",
            text: gt(
              "Connection verified on {destination} ({count, plural, one {# model} other {# models}}).",
              { destination: destinationSummary, count },
            ),
          });
        } else {
          setTestFeedback({
            tone: "alert",
            text: openAIProviderStatusMessage(
              nextStatus,
              { environmentLabel: environment.label, modelCount: updated?.models.length ?? 0 },
              messages,
            ),
          });
        }
      },
      (err) => {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setErrorCode(classifyOpenAIAuthError(err));
        }
      },
      () => {
        pendingRef.current = false;
        if (mountedRef.current) {
          setTesting(false);
        }
      },
    );
  }

  const displayedError =
    errorCode !== null
      ? openAIAuthErrorMessage(errorCode, messages)
      : auth.error !== null
        ? openAIAuthErrorMessage("unreachable", messages)
        : state?.phase === "failed"
          ? openAIAuthErrorMessage(classifyOpenAIAuthError(state.message ?? ""), messages)
          : null;

  const accountActions: MenuAction[] = [
    ...(canTestConnection
      ? [{ id: "test", title: gt("Test connection"), image: "checkmark.circle" }]
      : []),
    ...(canStart && provider.enabled
      ? [
          {
            id: "change",
            title: gt("Change API key"),
            image: "key",
            attributes: { disabled: controlsDisabled || state === null || !transport.allowed },
          },
        ]
      : []),
    ...(canRemoveKey
      ? [
          {
            id: "remove",
            title: gt("Remove key"),
            image: "trash",
            attributes: { destructive: true, disabled: controlsDisabled },
          },
        ]
      : []),
  ];

  function onMenuAction(id: string) {
    if (id === "test") void testConnection();
    else if (id === "change") startOrChangeKey();
    else if (id === "remove") removeKey();
  }

  const trailing =
    pending || testing ? (
      <View className="h-11 w-11 items-center justify-center">
        <AppActivityIndicator colorClassName="accent-icon" />
      </View>
    ) : active && activeFlowId ? (
      <ControlPill
        variant="pill"
        label={gt("Cancel")}
        accessibilityLabel={gt("Cancel {provider} API key entry", { provider: name })}
        disabled={controlsDisabled || !canCancel}
        onPress={() => {
          void runGuarded(() =>
            cancel({ environmentId, input: { instanceId, flowId: activeFlowId } }),
          );
        }}
      />
    ) : signedIn && accountActions.length > 0 ? (
      <Menu
        accessible
        accessibilityRole="button"
        accessibilityLabel={gt("{provider} account options", { provider: name })}
        title={name}
        actions={accountActions}
        onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
      >
        <ControlPill
          icon="ellipsis"
          accessibilityLabel={gt("{provider} account options", { provider: name })}
        />
      </Menu>
    ) : (
      <View className="flex-row items-center gap-2">
        {provider.enabled && canStart ? (
          <ControlPill
            variant="primary"
            label={gt("Add API key")}
            accessibilityLabel={gt("Add API key for {provider}", { provider: name })}
            disabled={controlsDisabled || state === null || !transport.allowed}
            onPress={startOrChangeKey}
          />
        ) : null}
        {canRemoveKey ? (
          <ControlPill
            variant="pill"
            label={gt("Remove key")}
            accessibilityLabel={gt("Remove API key for {provider}", { provider: name })}
            disabled={controlsDisabled}
            onPress={removeKey}
          />
        ) : null}
      </View>
    );

  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View
        className={
          stacked
            ? "min-h-16 items-start gap-3 px-4 py-3"
            : "min-h-16 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <View className="min-w-0 flex-1">
          <Text className="text-base text-foreground">{name}</Text>
          <Text className="text-sm text-foreground-muted">{statusText}</Text>
          <Text className="text-xs text-foreground-muted">
            {gt("Destination: {destination}", { destination: destinationSummary })}
          </Text>
        </View>
        {trailing}
      </View>
      {interaction?.type === "credentials" &&
      activeFlowId &&
      activeInteractionId &&
      transport.allowed ? (
        <View className="px-4 pb-2">
          <ControlPill
            variant="primary"
            label={gt("Enter API key")}
            accessibilityLabel={gt("Enter API key for {provider}", { provider: name })}
            disabled={controlsDisabled || !canRespond}
            onPress={() => openNativeSecureKeyPrompt(activeFlowId, activeInteractionId)}
          />
        </View>
      ) : null}
      {!transport.allowed ? (
        <View className="px-4 pb-2">
          <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
            {openAIAuthErrorMessage("unprotected_transport", messages)}
          </Text>
        </View>
      ) : null}
      {testFeedback ? (
        <View className="px-4 pb-2">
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
        </View>
      ) : null}
      {displayedError ? (
        <View className="px-4 pb-3">
          <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
            {displayedError}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function ProviderAccount({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  if (provider.driver === "openai") {
    return (
      <OpenAIProviderAccount environment={environment} provider={provider} divider={divider} />
    );
  }
  return (
    <StandardProviderAccount environment={environment} provider={provider} divider={divider} />
  );
}

function StandardProviderAccount({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const removeMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  // Matches ListRowLayout: large text stacks the action below instead of squeezing the status.
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const state = auth.data;
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !auth.error &&
    state?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl;
  const disabled = pending || auth.error !== null || isDiscovering;
  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await command();
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt("Could not update provider sign-in."),
      );
    }
    return false;
  }
  function send(response: ProviderAuthResponse) {
    if (!state?.flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: state.flowId!, interactionId: interaction.id, response },
      }),
    );
  }
  function field(name: string, label: string, secret: boolean) {
    return (
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={label}
        secureTextEntry={secret}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        maxLength={secret && interaction?.type === "terminal" ? 4_095 : 16_384}
        value={values[name] ?? ""}
        onChangeText={(value) => setDraft({ id: draftId, values: { ...values, [name]: value } })}
      />
    );
  }
  const name = provider.displayName ?? provider.driver;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const methods = state?.methods ?? [];
  // The status line says why a provider that is missing or turned off can't sign in.
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed;
  const signInDisabled = disabled || state === null;
  const canSignOut = !active && canLogoutProviderAccount(provider, signedIn);
  const showCallback =
    Boolean(url) && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const status =
    active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message
      : !provider.enabled
        ? gt("Turned off")
        : signedIn
          ? gt("Signed in")
          : isDiscovering
            ? gt("Discovering sign-in methods…")
            : needsExternalSetup
              ? gt("No in-app sign-in advertised. Follow the provider's docs to finish setup.")
              : !provider.installed
                ? gt("Not installed")
                : usesCredentials
                  ? gt("Connect to load models")
                  : gt("Not signed in");
  // A provider with several sign-in methods picks one from a menu on the same control.
  const methodActions: MenuAction[] = methods.map((method) => ({
    id: `method:${method.id}`,
    title: method.name,
  }));
  const removableMethods = methods.filter((method) => method.canRemove);
  const removeActions: MenuAction[] = removableMethods.length
    ? [
        {
          id: "remove",
          title: gt("Remove incomplete connection"),
          attributes: { disabled: disabled || active || !canRemoveMethod },
          subactions: removableMethods.map((method) => ({
            id: `remove:${method.id}`,
            title: method.name,
            attributes: { destructive: true, disabled: disabled || active || !canRemoveMethod },
          })),
        },
      ]
    : [];
  function startSignIn(methodId?: string) {
    void run(() => start(methodId ? { environmentId, input: { instanceId, methodId } } : target));
  }
  function signOut() {
    Dialog.alert(
      gt("Sign out?"),
      gt(
        "Running threads sharing this sign-in on {environment} will stop. Thread history is kept.",
        { environment: environment.label },
      ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Sign out"),
          style: "destructive",
          onPress: () => {
            void run(() => logout(target));
          },
        },
      ],
    );
  }
  function onMenuAction(id: string) {
    if (id === "signOut") signOut();
    // iOS keeps a disabled submenu's children selectable, so sign-in guards here too.
    else if (signInDisabled) return;
    else if (id.startsWith("remove:")) {
      if (active || !canRemoveMethod) return;
      const methodId = id.slice("remove:".length);
      if (!removableMethods.some((method) => method.id === methodId)) return;
      void run(() => removeMethod({ environmentId, input: { instanceId, methodId } }));
    } else if (id.startsWith("method:")) startSignIn(id.slice("method:".length));
    else if (id === "change") startSignIn();
  }
  const accountActions: MenuAction[] = [
    ...removeActions,
    ...(canSignIn
      ? [
          {
            id: "change",
            title: gt("Change account"),
            image: "person.crop.circle",
            attributes: { disabled: signInDisabled },
            ...(methodActions.length > 1
              ? {
                  subactions: methodActions.map((action) => ({
                    ...action,
                    attributes: { disabled: signInDisabled },
                  })),
                }
              : {}),
          },
        ]
      : []),
    ...(canSignOut
      ? [
          {
            id: "signOut",
            title: gt("Sign out"),
            image: "rectangle.portrait.and.arrow.right",
            attributes: { destructive: true, disabled: disabled || state === null },
          },
        ]
      : []),
  ];
  const trailing = pending ? (
    <View className="h-11 w-11 items-center justify-center">
      <AppActivityIndicator colorClassName="accent-icon" />
    </View>
  ) : needsExternalSetup && provider.setup?.documentationUrl ? (
    <ControlPill
      variant="pill"
      label={gt("Docs")}
      onPress={() => {
        void Linking.openURL(provider.setup!.documentationUrl!).catch(() =>
          setError(gt("Could not open the provider docs.")),
        );
      }}
    />
  ) : active && state?.flowId ? (
    <ControlPill
      variant="pill"
      label={gt("Cancel")}
      accessibilityLabel={gt("Cancel {provider} sign-in", { provider: name })}
      disabled={disabled}
      onPress={() => {
        void run(() => cancel({ environmentId, input: { instanceId, flowId: state.flowId! } }));
      }}
    />
  ) : signedIn && !active && accountActions.length > 0 ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt("{provider} account options", { provider: name })}
      title={name}
      actions={accountActions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill
        icon="ellipsis"
        accessibilityLabel={gt("{provider} account options", { provider: name })}
      />
    </Menu>
  ) : canSignIn && !signedIn && methodActions.length > 1 && !signInDisabled ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt("Sign in to {provider}", { provider: name })}
      title={gt("Sign in with")}
      actions={[...methodActions, ...removeActions]}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill
        variant="primary"
        label={gt("Sign in")}
        accessibilityLabel={gt("Sign in to {provider}", { provider: name })}
      />
    </Menu>
  ) : canSignIn && !signedIn ? (
    <ControlPill
      variant="primary"
      label={usesCredentials ? gt("Connect") : gt("Sign in")}
      accessibilityLabel={
        usesCredentials
          ? gt("Connect to {provider}", { provider: name })
          : gt("Sign in to {provider}", { provider: name })
      }
      disabled={signInDisabled}
      onPress={() => startSignIn()}
    />
  ) : null;
  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View
        className={
          stacked
            ? "min-h-16 items-start gap-3 px-4 py-3"
            : "min-h-16 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <ProviderAccountSummary key={email} name={name} status={status} email={email} />
        {trailing}
      </View>
      {interaction?.type === "deviceCode" ||
      interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      showCallback ||
      error ||
      auth.error ? (
        <View className="gap-2 px-4 pb-3">
          {interaction?.type === "deviceCode" ? (
            <Text selectable className="text-foreground">
              <T>
                Enter code <Var>{interaction.userCode}</Var> on the sign-in page.
              </T>
            </Text>
          ) : null}
          {interaction?.type === "terminal" ? (
            <>
              <ScrollView className="max-h-64" nestedScrollEnabled>
                <Text selectable className="font-mono text-sm text-foreground">
                  {interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")}
                </Text>
              </ScrollView>
              {field("input", gt("Terminal response"), true)}
              <SettingsActionRow
                icon="arrow.up"
                label={gt("Send response")}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "terminal", data: `${values.input ?? ""}\r` }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {interaction?.type === "credentials" ? (
            <>
              {interaction.fields.map((entry) => (
                <View key={entry.name}>{field(entry.name, entry.label, entry.secret)}</View>
              ))}
              <SettingsActionRow
                icon="person.crop.circle"
                label={gt("Connect")}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "credentials", values }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {showCallback ? (
            <>
              {field("callback", gt("Final localhost URL"), false)}
              <SettingsActionRow
                icon="arrow.right"
                label={gt("Continue")}
                disabled={disabled || !values.callback?.trim()}
                onPress={() => {
                  if (!state?.flowId) return;
                  void run(() =>
                    complete({
                      environmentId,
                      input: { instanceId, flowId: state.flowId!, callbackUrl: values.callback! },
                    }),
                  ).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {error || auth.error ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {error ?? auth.error}
            </Text>
          ) : null}
        </View>
      ) : null}
      {url ? (
        <SettingsActionRow
          icon="globe"
          label={gt("Open sign-in page")}
          disabled={disabled}
          onPress={() => {
            void (async () => {
              if (
                interaction?.type === "browser" &&
                interaction.requiresConsent &&
                !(await send({ type: "browser", action: "accept" }))
              )
                return;
              await Linking.openURL(url);
            })().catch(() => setError(gt("Could not open the sign-in page.")));
          }}
        />
      ) : null}
    </View>
  );
}

function ProviderAccountSummary({
  name,
  status,
  email,
}: {
  readonly name: string;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const content = (
    <>
      <Text textRole="body" className="text-foreground" numberOfLines={1}>
        {name}
      </Text>
      <Text accessibilityLiveRegion="polite" textRole="footnote" className="text-foreground-muted">
        {email ? `${status} · ${revealed ? email : "••••••@••••••"}` : status}
      </Text>
    </>
  );
  if (!email) {
    return (
      <View
        accessible
        accessibilityLabel={[name, status].filter(Boolean).join(", ")}
        className="min-w-0 shrink grow gap-0.5"
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, status, revealed ? email : null].filter(Boolean).join(", ")}
      accessibilityHint={revealed ? gt("Hides the account email") : gt("Reveals the account email")}
      onPress={() => setRevealed((value) => !value)}
      className="min-w-0 shrink grow gap-0.5"
    >
      {content}
    </Pressable>
  );
}
